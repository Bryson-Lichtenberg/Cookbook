/* Wake-word conversation control

   One control task owns the state machine. The wake listener and the
   OpenAI call never hold the microphone at the same time: the listener
   closes the codec before the call starts and reopens it after hang-up.
*/

#include <inttypes.h>
#include <math.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_afe_sr_iface.h"
#include "esp_afe_sr_models.h"
#include "esp_wn_iface.h"
#include "model_path.h"
#include "esp_lcd_touch.h"
#include "esp_board_manager.h"
#include "esp_board_manager_defs.h"
#include "dev_lcd_touch.h"
#include "av_render.h"
#include "common.h"
#include "conversation.h"

#define TAG "CONVERSATION"

#define SAMPLE_RATE        16000
#define SILENCE_TIMEOUT_MS 20000
#define STALE_STATE_MS     60000
#define TOOL_HOLD_MS       45000
#define GOODBYE_MAX_MS     10000
#define GOODBYE_TAIL_MS    700
#define CONTROL_PERIOD_MS  100

typedef enum {
    STATE_OFF,
    STATE_LISTENING,
    STATE_IN_CALL,
} conv_state_t;

typedef enum {
    CMD_NET_UP,
    CMD_NET_DOWN,
    CMD_WAKE,
    CMD_START,
    CMD_END,
    CMD_DROPPED,
} conv_cmd_t;

typedef struct {
    conv_cmd_t cmd;
    uint32_t   gen;
} conv_msg_t;

static QueueHandle_t cmd_q;
static conv_state_t state = STATE_OFF;
static volatile uint32_t call_gen;

static const esp_afe_sr_iface_t *afe_handle;
static esp_afe_sr_data_t *afe_data;
static esp_codec_dev_handle_t rec_dev;
static SemaphoreHandle_t rec_lock;
static volatile bool listen_enabled;
static bool rec_open;

static volatile int64_t last_activity_ms;
static volatile bool user_speaking;
static volatile bool response_active;
static volatile bool audio_playing;
static volatile bool end_requested;
static volatile bool goodbye_started;
static volatile int64_t end_requested_ms;
static volatile bool tool_pending;
static volatile int64_t tool_pending_since;

static SemaphoreHandle_t play_lock;
static volatile bool interrupt_drop;
static volatile int64_t interrupt_release_ms;
static int64_t response_started_ms;
static bool latency_logged;
static bool hold_logged;

static esp_lcd_touch_handle_t touch;
static bool touch_down;

static int64_t now_ms(void)
{
    return esp_timer_get_time() / 1000;
}

static void post(conv_cmd_t cmd)
{
    if (cmd_q == NULL) {
        return;
    }
    conv_msg_t msg = { .cmd = cmd, .gen = call_gen };
    xQueueSend(cmd_q, &msg, 0);
}

static int wake_engine_init(void)
{
    srmodel_list_t *models = esp_srmodel_init("model");
    if (models == NULL || esp_srmodel_filter(models, ESP_WN_PREFIX, NULL) == NULL) {
        ESP_LOGE(TAG, "No wake word model in the model partition");
        return -1;
    }
    afe_config_t *cfg = afe_config_init("M", models, AFE_TYPE_SR, AFE_MODE_LOW_COST);
    if (cfg == NULL) {
        return -1;
    }
    cfg->aec_init = false;
    cfg->vad_init = false;
    cfg->memory_alloc_mode = AFE_MEMORY_ALLOC_MORE_PSRAM;
    afe_handle = esp_afe_handle_from_config(cfg);
    afe_data = afe_handle ? afe_handle->create_from_config(cfg) : NULL;
    if (afe_data) {
        ESP_LOGI(TAG, "Wake word model: %s", cfg->wakenet_model_name ? cfg->wakenet_model_name : "?");
    }
    afe_config_free(cfg);
    return afe_data ? 0 : -1;
}

static void wake_feed_task(void *arg)
{
    int size = afe_handle->get_feed_chunksize(afe_data) * afe_handle->get_feed_channel_num(afe_data) * sizeof(int16_t);
    int16_t *buf = malloc(size);
    while (buf) {
        if (!listen_enabled) {
            vTaskDelay(pdMS_TO_TICKS(20));
            continue;
        }
        xSemaphoreTake(rec_lock, portMAX_DELAY);
        int ret = listen_enabled ? esp_codec_dev_read(rec_dev, buf, size) : -1;
        if (ret == ESP_CODEC_DEV_OK) {
            afe_handle->feed(afe_data, buf);
        }
        xSemaphoreGive(rec_lock);
        if (ret != ESP_CODEC_DEV_OK) {
            vTaskDelay(pdMS_TO_TICKS(20));
        }
    }
    vTaskDelete(NULL);
}

static void wake_fetch_task(void *arg)
{
    while (true) {
        if (!listen_enabled) {
            vTaskDelay(pdMS_TO_TICKS(50));
            continue;
        }
        afe_fetch_result_t *res = afe_handle->fetch_with_delay(afe_data, pdMS_TO_TICKS(100));
        if (res && res->wakeup_state == WAKENET_DETECTED && listen_enabled) {
            ESP_LOGI(TAG, "Wake word detected");
            post(CMD_WAKE);
        }
    }
}

static int listen_start(void)
{
    if (afe_data == NULL || rec_open) {
        return 0;
    }
    // Mic 1 only, read from the 4-slot TDM frame
    esp_codec_dev_sample_info_t fs = {
        .sample_rate = SAMPLE_RATE,
        .bits_per_sample = 16,
        .channel = 4,
        .channel_mask = 0x1,
        .mclk_multiple = 256,
    };
    if (esp_codec_dev_open(rec_dev, &fs) != ESP_CODEC_DEV_OK) {
        ESP_LOGE(TAG, "Failed to open the microphone for wake word listening");
        return -1;
    }
    rec_open = true;
    afe_handle->reset_buffer(afe_data);
    listen_enabled = true;
    return 0;
}

static void listen_stop(void)
{
    listen_enabled = false;
    if (!rec_open) {
        return;
    }
    xSemaphoreTake(rec_lock, portMAX_DELAY);
    esp_codec_dev_close(rec_dev);
    rec_open = false;
    xSemaphoreGive(rec_lock);
}

// Plays only while the mic is open, so the shared I2S bus keeps the 64 BCLK frame the AW88298 expects
static void play_tone(float freq_start, float freq_end, int ms)
{
    esp_codec_dev_handle_t play = media_sys_get_playback_handle();
    esp_codec_dev_sample_info_t fs = {
        .sample_rate = SAMPLE_RATE,
        .bits_per_sample = 16,
        .channel = 2,
        .channel_mask = 0x3,
        .mclk_multiple = 256,
    };
    if (play == NULL || esp_codec_dev_open(play, &fs) != ESP_CODEC_DEV_OK) {
        ESP_LOGW(TAG, "Speaker busy, skipping tone");
        return;
    }
    enum { BLOCK = 256 };
    int16_t buf[BLOCK * 2];
    int frames = SAMPLE_RATE * ms / 1000;
    int fade = SAMPLE_RATE / 200;
    float phase = 0;
    for (int i = 0; i < frames; i += BLOCK) {
        int n = frames - i < BLOCK ? frames - i : BLOCK;
        for (int j = 0; j < n; j++) {
            int k = i + j;
            float freq = freq_start + (freq_end - freq_start) * k / frames;
            phase += 2 * (float)M_PI * freq / SAMPLE_RATE;
            float env = 1.0f;
            if (k < fade) {
                env = (float)k / fade;
            } else if (frames - k < fade) {
                env = (float)(frames - k) / fade;
            }
            int16_t s = (int16_t)(sinf(phase) * 9000 * env);
            buf[2 * j] = s;
            buf[2 * j + 1] = s;
        }
        esp_codec_dev_write(play, buf, n * 2 * sizeof(int16_t));
    }
    memset(buf, 0, sizeof(buf));
    for (int i = 0; i < 4; i++) {
        esp_codec_dev_write(play, buf, sizeof(buf));
    }
    esp_codec_dev_close(play);
}

static void touch_init(void)
{
    dev_lcd_touch_handles_t *handles = NULL;
    if (esp_board_device_get_handle(ESP_BOARD_DEVICE_NAME_LCD_TOUCH, (void **)&handles) == ESP_OK && handles) {
        touch = handles->touch_handle;
    }
}

static bool touch_tapped(void)
{
    if (touch == NULL || esp_lcd_touch_read_data(touch) != ESP_OK) {
        return false;
    }
    esp_lcd_touch_point_data_t point;
    uint8_t count = 0;
    esp_lcd_touch_get_data(touch, &point, &count, 1);
    bool down = count > 0;
    bool tapped = down && !touch_down;
    touch_down = down;
    return tapped;
}

static bool assistant_output_pending(void)
{
    if (response_active || audio_playing || interrupt_drop) {
        return true;
    }
    esp_webrtc_media_provider_t provider = { 0 };
    media_sys_get_provider(&provider);
    if (provider.player == NULL) {
        return false;
    }
    av_render_fifo_stat_t stat = { 0 };
    if (av_render_get_audio_fifo_level(provider.player, &stat) != 0) {
        return false;
    }
    return stat.q_num > 0 || stat.data_size > 0 || stat.render_q_num > 0 || stat.render_data_size > 0;
}

static void interrupt_clear(void)
{
    if (play_lock) {
        xSemaphoreTake(play_lock, portMAX_DELAY);
    }
    interrupt_drop = false;
    interrupt_release_ms = 0;
    media_sys_set_playback_mute(false);
    if (play_lock) {
        xSemaphoreGive(play_lock);
    }
}

/* Local half of a barge-in. The server cancels generation itself when
 * interrupt_response is set, so this does not send response.cancel. */
static void interrupt_begin(void)
{
    if (play_lock == NULL) {
        return;
    }
    xSemaphoreTake(play_lock, portMAX_DELAY);
    bool fresh = !interrupt_drop;
    interrupt_drop = true;
    if (fresh) {
        interrupt_release_ms = 0;
    }
    int ret = media_sys_drop_playback();
    ESP_LOGI(TAG, "Dropped local playback on speech_started (flush %d)", ret);
    xSemaphoreGive(play_lock);
}

static void interrupt_note_server_done(void)
{
    if (play_lock == NULL) {
        return;
    }
    xSemaphoreTake(play_lock, portMAX_DELAY);
    if (interrupt_drop && interrupt_release_ms == 0) {
        media_sys_drop_playback();
        interrupt_release_ms = now_ms() + 250;
        ESP_LOGI(TAG, "Server finished the interrupted response; speaker stays muted 250 ms");
    }
    xSemaphoreGive(play_lock);
}

static void interrupt_release_for_new_response(void)
{
    if (play_lock == NULL) {
        return;
    }
    xSemaphoreTake(play_lock, portMAX_DELAY);
    if (interrupt_drop) {
        media_sys_drop_playback();
        interrupt_drop = false;
        interrupt_release_ms = 0;
        media_sys_set_playback_mute(false);
        ESP_LOGI(TAG, "Local playback resumed for the new response");
    }
    xSemaphoreGive(play_lock);
}

static void interrupt_poll(void)
{
    if (play_lock == NULL || xSemaphoreTake(play_lock, pdMS_TO_TICKS(20)) != pdTRUE) {
        return;
    }
    if (interrupt_drop && interrupt_release_ms != 0 && now_ms() >= interrupt_release_ms) {
        media_sys_drop_playback();
        interrupt_drop = false;
        interrupt_release_ms = 0;
        media_sys_set_playback_mute(false);
        ESP_LOGI(TAG, "Local playback resumed after interrupt");
    }
    xSemaphoreGive(play_lock);
}

static void call_finish(const char *reason, bool resume_listening)
{
    if (state != STATE_IN_CALL) {
        return;
    }
    interrupt_clear();
    ESP_LOGI(TAG, "Ending conversation: %s", reason);
    stop_webrtc();
    state = STATE_OFF;
    if (resume_listening && network_is_connected() && listen_start() == 0) {
        state = STATE_LISTENING;
        play_tone(660, 440, 200);
        ESP_LOGI(TAG, "Listening for the wake word");
    }
}

static void call_begin(void)
{
    if (state == STATE_IN_CALL) {
        return;
    }
    interrupt_clear();
    if (state == STATE_LISTENING) {
        play_tone(660, 990, 150);
        listen_stop();
    }
    call_gen++;
    user_speaking = false;
    response_active = false;
    audio_playing = false;
    end_requested = false;
    goodbye_started = false;
    tool_pending = false;
    hold_logged = false;
    last_activity_ms = now_ms();
    state = STATE_IN_CALL;
    ESP_LOGI(TAG, "Starting conversation");
    if (start_webrtc() != 0) {
        call_finish("could not connect", true);
    }
}

static void check_call(bool tapped)
{
    int64_t now = now_ms();
    int64_t quiet = now - last_activity_ms;
    if (tapped) {
        call_finish("screen tapped", true);
        return;
    }
    if (end_requested) {
        bool idle = !response_active && !audio_playing;
        if ((goodbye_started && idle && quiet >= GOODBYE_TAIL_MS) || now - end_requested_ms >= GOODBYE_MAX_MS) {
            call_finish("user wrapped up", true);
        }
        return;
    }
    if (tool_pending && now - tool_pending_since >= TOOL_HOLD_MS) {
        tool_pending = false;
    }
    bool busy = user_speaking || response_active || audio_playing || tool_pending;
    if (busy && quiet >= 15000 && !hold_logged) {
        hold_logged = true;
        ESP_LOGW(TAG, "Call still open after %" PRId64 " ms quiet (user=%d response=%d audio=%d)",
                 (int64_t)quiet, user_speaking, response_active, audio_playing);
    }
    if ((!busy && quiet >= SILENCE_TIMEOUT_MS) || quiet >= STALE_STATE_MS) {
        call_finish("silence", true);
    }
}

static void control_task(void *arg)
{
    conv_msg_t msg;
    while (true) {
        if (xQueueReceive(cmd_q, &msg, pdMS_TO_TICKS(CONTROL_PERIOD_MS)) == pdTRUE) {
            switch (msg.cmd) {
                case CMD_NET_UP:
                    if (state == STATE_OFF && listen_start() == 0) {
                        state = STATE_LISTENING;
                        ESP_LOGI(TAG, "Listening for the wake word");
                    }
                    break;
                case CMD_NET_DOWN:
                    call_finish("Wi-Fi lost", false);
                    listen_stop();
                    state = STATE_OFF;
                    break;
                case CMD_WAKE:
                    if (state == STATE_LISTENING) {
                        call_begin();
                    }
                    break;
                case CMD_START:
                    call_begin();
                    break;
                case CMD_END:
                    call_finish("stop requested", true);
                    break;
                case CMD_DROPPED:
                    if (msg.gen == call_gen) {
                        call_finish("connection closed", true);
                    }
                    break;
            }
        }
        bool tapped = touch_tapped();
        if (state == STATE_IN_CALL) {
            interrupt_poll();
            check_call(tapped);
        }
    }
}

int conversation_init(void)
{
    rec_dev = media_sys_get_record_handle();
    rec_lock = xSemaphoreCreateMutex();
    play_lock = xSemaphoreCreateMutex();
    cmd_q = xQueueCreate(8, sizeof(conv_msg_t));
    if (rec_dev == NULL || rec_lock == NULL || play_lock == NULL || cmd_q == NULL) {
        ESP_LOGE(TAG, "Failed to init conversation control");
        return -1;
    }
    touch_init();
    if (touch == NULL) {
        ESP_LOGW(TAG, "No touch screen, tap-to-end is disabled");
    }
    if (wake_engine_init() == 0) {
        xTaskCreatePinnedToCore(wake_feed_task, "wake_feed", 4096, NULL, 5, NULL, 1);
        xTaskCreatePinnedToCore(wake_fetch_task, "wake_fetch", 6144, NULL, 5, NULL, 1);
    } else {
        ESP_LOGW(TAG, "Wake word unavailable, use the console start command");
    }
    /* Core 0 stays busy with capture, decode, and render. The hang-up timers have to
     * run on core 1, where the idle task still gets time during a call. */
    xTaskCreatePinnedToCore(control_task, "conv_ctrl", 8192, NULL, 8, NULL, 1);
    return 0;
}

void conversation_on_network(bool connected)
{
    post(connected ? CMD_NET_UP : CMD_NET_DOWN);
}

void conversation_start_call(void)
{
    post(CMD_START);
}

void conversation_end_call(void)
{
    post(CMD_END);
}

void conversation_request_end(void)
{
    end_requested_ms = now_ms();
    goodbye_started = false;
    end_requested = true;
}

void conversation_note_backend_tool(void)
{
    tool_pending = true;
    tool_pending_since = now_ms();
    last_activity_ms = now_ms();
}

void conversation_on_server_event(const char *type)
{
    last_activity_ms = now_ms();
    if (strcmp(type, "input_audio_buffer.speech_started") == 0) {
        user_speaking = true;
        if (assistant_output_pending()) {
            interrupt_begin();
        }
    } else if (strcmp(type, "input_audio_buffer.speech_stopped") == 0) {
        user_speaking = false;
    } else if (strcmp(type, "response.created") == 0) {
        if (tool_pending) {
            tool_pending = false;
        }
        interrupt_release_for_new_response();
        response_active = true;
        response_started_ms = now_ms();
        latency_logged = false;
        if (end_requested) {
            goodbye_started = true;
        }
    } else if (strcmp(type, "response.done") == 0 || strcmp(type, "response.cancelled") == 0) {
        response_active = false;
        if (interrupt_drop) {
            interrupt_note_server_done();
        }
    } else if (strcmp(type, "output_audio_buffer.started") == 0) {
        audio_playing = true;
        if (!latency_logged && response_started_ms != 0) {
            ESP_LOGI(TAG, "Response audio started after %" PRId64 " ms", (int64_t)(now_ms() - response_started_ms));
            latency_logged = true;
        }
    } else if (strcmp(type, "output_audio_buffer.stopped") == 0 || strcmp(type, "output_audio_buffer.cleared") == 0) {
        audio_playing = false;
        if (interrupt_drop) {
            interrupt_note_server_done();
        }
    }
}

void conversation_on_call_dropped(void)
{
    post(CMD_DROPPED);
}
