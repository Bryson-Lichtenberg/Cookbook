/* Wake-word conversation control

   One control task owns the state machine: OFF, LISTENING, CONNECTING,
   IN_CALL. The wake listener and the OpenAI call never hold the microphone
   at the same time. Idle timers run only in IN_CALL. The ready chime is
   the signal that the user may speak.
*/

#include <inttypes.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_system.h"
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
#include "chef_display.h"

#define TAG "CONVERSATION"

#define SAMPLE_RATE         16000
#define SILENCE_TIMEOUT_MS  20000
#define STALE_STATE_MS      60000
#define TOOL_HOLD_MS        45000
#define GOODBYE_MAX_MS      10000
#define GOODBYE_TAIL_MS     700
#define CONNECT_TIMEOUT_MS  15000
#define CONTROL_PERIOD_MS   100
#define TONE_AMP            9000
#define TICK_AMP            3500
#define CALL_RTC_MAGIC      0x43484546u

typedef enum {
    STATE_OFF,
    STATE_LISTENING,
    STATE_CONNECTING,
    STATE_IN_CALL,
} conv_state_t;

typedef enum {
    CMD_NET_UP,
    CMD_NET_DOWN,
    CMD_WAKE,
    CMD_START,
    CMD_END,
    CMD_READY,
    CMD_CONNECT_FAILED,
    CMD_PEER_DISCONNECTED,
    CMD_DC_CLOSED,
} conv_cmd_t;

typedef struct {
    conv_cmd_t cmd;
    uint32_t   gen;
} conv_msg_t;

typedef struct {
    uint32_t magic;
    uint32_t in_call;
    char     call_id[9];
} call_rtc_rec_t;

static RTC_NOINIT_ATTR call_rtc_rec_t call_rtc;

static QueueHandle_t cmd_q;
static volatile conv_state_t state = STATE_OFF;
static volatile bool net_up;
static volatile bool net_seen;
static volatile uint32_t call_gen;
static char call_id[9];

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

static int64_t connect_started_ms;
static int64_t connect_ms;
static int64_t ready_at_ms;
static bool call_ready;
static volatile int user_turns;
static volatile int responses;
static volatile int cancelled;
static volatile int interrupts;
static char last_event[64];
static int64_t last_event_ms;
static char last_error[48];

static char boot_reason[16] = "unknown";
static char prev_call_saved[9];
static bool have_prev;
static bool boot_pending = true;

static esp_lcd_touch_handle_t touch;
static bool touch_down;

static int64_t now_ms(void)
{
    return esp_timer_get_time() / 1000;
}

static const char *cid(void)
{
    return call_id[0] ? call_id : "-";
}

static int ms_clamp(int64_t ms)
{
    if (ms < 0) {
        return 0;
    }
    if (ms > 2000000000) {
        return 2000000000;
    }
    return (int)ms;
}

static bool call_id_ok(const char *id)
{
    if (id == NULL) {
        return false;
    }
    for (int i = 0; i < 8; i++) {
        char c = id[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) {
            return false;
        }
    }
    return id[8] == '\0';
}

static const char *reset_token(esp_reset_reason_t reason)
{
    switch (reason) {
        case ESP_RST_POWERON:
            return "poweron";
        case ESP_RST_SW:
            return "sw";
        case ESP_RST_PANIC:
            return "panic";
        case ESP_RST_INT_WDT:
            return "int_wdt";
        case ESP_RST_TASK_WDT:
            return "task_wdt";
        case ESP_RST_WDT:
            return "wdt";
        case ESP_RST_BROWNOUT:
            return "brownout";
        case ESP_RST_DEEPSLEEP:
            return "deepsleep";
        case ESP_RST_EXT:
            return "ext";
        case ESP_RST_USB:
            return "usb";
        case ESP_RST_JTAG:
            return "jtag";
        default:
            return "unknown";
    }
}

static void note_boot(void)
{
    snprintf(boot_reason, sizeof(boot_reason), "%s", reset_token(esp_reset_reason()));
    if (call_rtc.magic == CALL_RTC_MAGIC && call_rtc.in_call == 1 && call_id_ok(call_rtc.call_id)) {
        memcpy(prev_call_saved, call_rtc.call_id, sizeof(prev_call_saved));
        have_prev = true;
        ESP_LOGI(TAG, "CALL previous call=%s ended by reset reason=%s", prev_call_saved, boot_reason);
    }
    call_rtc.magic = CALL_RTC_MAGIC;
    call_rtc.in_call = 0;
    memset(call_rtc.call_id, 0, sizeof(call_rtc.call_id));
}

static void mark_call_active(void)
{
    call_rtc.magic = CALL_RTC_MAGIC;
    call_rtc.in_call = 1;
    memcpy(call_rtc.call_id, call_id, sizeof(call_rtc.call_id));
}

static void mark_call_inactive(void)
{
    call_rtc.magic = CALL_RTC_MAGIC;
    call_rtc.in_call = 0;
    memset(call_rtc.call_id, 0, sizeof(call_rtc.call_id));
}

static void post(conv_cmd_t cmd)
{
    if (cmd_q == NULL) {
        return;
    }
    conv_msg_t msg = { .cmd = cmd, .gen = call_gen };
    if (xQueueSend(cmd_q, &msg, 0) != pdTRUE) {
        ESP_LOGW(TAG, "CALL control queue full cmd=%d call=%s", (int)cmd, cid());
    }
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
    (void)arg;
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
    (void)arg;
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
static void play_tone(float freq_start, float freq_end, int ms, int amplitude)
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
            int16_t s = (int16_t)(sinf(phase) * (float)amplitude * env);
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

static bool touch_tapped(uint16_t *x, uint16_t *y)
{
    if (touch == NULL || esp_lcd_touch_read_data(touch) != ESP_OK) {
        return false;
    }
    esp_lcd_touch_point_data_t point = { 0 };
    uint8_t count = 0;
    esp_lcd_touch_get_data(touch, &point, &count, 1);
    bool down = count > 0;
    bool tapped = down && !touch_down;
    touch_down = down;
    if (tapped) {
        if (x) {
            *x = point.x;
        }
        if (y) {
            *y = point.y;
        }
    }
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
    interrupts++;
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
    ESP_LOGI(TAG, "Dropped local playback on speech_started (flush %d) call=%s", ret, cid());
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
        ESP_LOGI(TAG, "Server finished the interrupted response; speaker stays muted 250 ms call=%s", cid());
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
        ESP_LOGI(TAG, "Local playback resumed for the new response call=%s", cid());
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
        ESP_LOGI(TAG, "Local playback resumed after interrupt call=%s", cid());
    }
    xSemaphoreGive(play_lock);
}

static void reset_call_stats(void)
{
    user_speaking = false;
    response_active = false;
    audio_playing = false;
    end_requested = false;
    goodbye_started = false;
    end_requested_ms = 0;
    tool_pending = false;
    tool_pending_since = 0;
    hold_logged = false;
    latency_logged = false;
    response_started_ms = 0;
    user_turns = 0;
    responses = 0;
    cancelled = 0;
    interrupts = 0;
    last_event[0] = 0;
    last_event_ms = 0;
    last_error[0] = 0;
    connect_ms = 0;
    ready_at_ms = 0;
    call_ready = false;
}

static bool call_ended_normally(const char *reason)
{
    static const char *const normal[] = { "touch", "spoken_goodbye", "goodbye_timeout", "idle", "console_stop" };
    for (size_t i = 0; i < sizeof(normal) / sizeof(normal[0]); i++) {
        if (strcmp(reason, normal[i]) == 0) {
            return true;
        }
    }
    return false;
}

static void call_finish(const char *reason, bool resume_listening, bool log_touch, uint16_t touch_x, uint16_t touch_y)
{
    if (state != STATE_CONNECTING && state != STATE_IN_CALL) {
        return;
    }
    chef_display_call_end(call_gen, !call_ended_normally(reason));
    interrupt_clear();
    stop_webrtc();

    int64_t now = now_ms();
    int64_t dur = 0;
    if (call_ready) {
        dur = now - ready_at_ms;
    }
    int64_t ago = 0;
    if (last_event[0]) {
        ago = now - last_event_ms;
    }
    if (log_touch) {
        ESP_LOGI(TAG, "CALL touch call=%s x=%u y=%u", cid(), (unsigned)touch_x, (unsigned)touch_y);
    }
    ESP_LOGI(TAG,
             "CALL end call=%s reason=%s dur_ms=%" PRId64 " connect_ms=%" PRId64
             " user_turns=%d responses=%d cancelled=%d interrupts=%d last_event=%s last_event_ago_ms=%" PRId64
             " tool_pending=%d err=%s",
             cid(), reason, dur < 0 ? (int64_t)0 : dur, connect_ms < 0 ? (int64_t)0 : connect_ms,
             (int)user_turns, (int)responses, (int)cancelled, (int)interrupts,
             last_event[0] ? last_event : "-", ago < 0 ? (int64_t)0 : ago,
             tool_pending ? 1 : 0, last_error[0] ? last_error : "-");

    chef_call_report_t report = { 0 };
    snprintf(report.session, sizeof(report.session), "%s", call_id);
    snprintf(report.reason, sizeof(report.reason), "%s", reason);
    snprintf(report.last_event, sizeof(report.last_event), "%s", last_event[0] ? last_event : "-");
    report.duration_ms = ms_clamp(dur);
    report.connect_ms = ms_clamp(connect_ms);
    report.last_event_ago_ms = ms_clamp(ago);
    report.user_turns = (int)user_turns;
    report.responses = (int)responses;
    report.interrupts = (int)interrupts;
    report.cancelled = (int)cancelled;
    report.tool_pending = tool_pending ? 1 : 0;
    snprintf(report.err, sizeof(report.err), "%s", last_error[0] ? last_error : "-");

    mark_call_inactive();
    state = STATE_OFF;
    chef_report_call_end(&report);

    if (resume_listening && network_is_connected() && listen_start() == 0) {
        state = STATE_LISTENING;
        play_tone(660, 440, 200, TONE_AMP);
        ESP_LOGI(TAG, "Listening for the wake word");
    }
}

static void begin_call(bool tick)
{
    if (state != STATE_LISTENING && state != STATE_OFF) {
        return;
    }
    if (tick && state == STATE_LISTENING) {
        play_tone(520, 520, 60, TICK_AMP);
    }
    if (state == STATE_LISTENING) {
        listen_stop();
    }
    reset_call_stats();
    interrupt_clear();
    call_gen++;
    if (call_gen == 0) {
        call_gen = 1;
    }
    snprintf(call_id, sizeof(call_id), "%08" PRIx32, esp_random());
    connect_started_ms = now_ms();
    mark_call_active();
    state = STATE_CONNECTING;
    ESP_LOGI(TAG, "CALL start call=%s", cid());
    if (start_webrtc() != 0) {
        call_finish("start_failed", true, false, 0, 0);
    }
}

static void fail_call(uint32_t gen, const char *in_call_reason)
{
    if (gen != call_gen) {
        return;
    }
    if (state == STATE_CONNECTING) {
        call_finish("connect_failed", true, false, 0, 0);
    } else if (state == STATE_IN_CALL) {
        call_finish(in_call_reason, true, false, 0, 0);
    }
}

static void check_call(bool tapped, uint16_t touch_x, uint16_t touch_y)
{
    int64_t now = now_ms();
    int64_t quiet = now - last_activity_ms;
    if (tapped) {
        call_finish("touch", true, true, touch_x, touch_y);
        return;
    }
    if (end_requested) {
        bool idle = !response_active && !audio_playing;
        bool spoken = goodbye_started && idle && quiet >= GOODBYE_TAIL_MS;
        bool capped = now - end_requested_ms >= GOODBYE_MAX_MS;
        if (spoken) {
            call_finish("spoken_goodbye", true, false, 0, 0);
        } else if (capped) {
            call_finish("goodbye_timeout", true, false, 0, 0);
        }
        return;
    }
    if (tool_pending && now - tool_pending_since >= TOOL_HOLD_MS) {
        tool_pending = false;
    }
    bool busy = user_speaking || response_active || audio_playing || tool_pending;
    if (busy && quiet >= 15000 && !hold_logged) {
        hold_logged = true;
        ESP_LOGW(TAG, "Call still open after %" PRId64 " ms quiet (user=%d response=%d audio=%d) call=%s",
                 (int64_t)quiet, user_speaking, response_active, audio_playing, cid());
    }
    if (!busy && quiet >= SILENCE_TIMEOUT_MS) {
        call_finish("idle", true, false, 0, 0);
        return;
    }
    if (quiet >= STALE_STATE_MS) {
        call_finish("stale", true, false, 0, 0);
    }
}

static void on_ready(uint32_t gen)
{
    if (gen != call_gen || state != STATE_CONNECTING) {
        return;
    }
    interrupt_clear();
    int chime = media_sys_play_ready_chime();
    int64_t now = now_ms();
    connect_ms = now - connect_started_ms;
    if (connect_ms < 0) {
        connect_ms = 0;
    }
    ready_at_ms = now;
    call_ready = true;
    last_activity_ms = now;
    hold_logged = false;
    state = STATE_IN_CALL;
    ESP_LOGI(TAG, "CALL ready call=%s connect_ms=%" PRId64 " chime=%d", cid(), connect_ms, chime);
    chef_display_call_begin(call_gen, call_id);
}

static void control_task(void *arg)
{
    (void)arg;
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
                    if (state == STATE_CONNECTING || state == STATE_IN_CALL) {
                        call_finish("wifi_lost", false, false, 0, 0);
                    }
                    listen_stop();
                    state = STATE_OFF;
                    break;
                case CMD_WAKE:
                    if (state == STATE_LISTENING) {
                        begin_call(true);
                    }
                    break;
                case CMD_START:
                    begin_call(false);
                    break;
                case CMD_END:
                    call_finish("console_stop", true, false, 0, 0);
                    break;
                case CMD_READY:
                    on_ready(msg.gen);
                    break;
                case CMD_CONNECT_FAILED:
                    fail_call(msg.gen, "connect_failed");
                    break;
                case CMD_PEER_DISCONNECTED:
                    fail_call(msg.gen, "peer_disconnected");
                    break;
                case CMD_DC_CLOSED:
                    fail_call(msg.gen, "data_channel_closed");
                    break;
            }
        }
        uint16_t tx = 0;
        uint16_t ty = 0;
        bool tapped = touch_tapped(&tx, &ty);
        if (state == STATE_CONNECTING) {
            if (tapped) {
                call_finish("touch", true, true, tx, ty);
            } else if (now_ms() - connect_started_ms >= CONNECT_TIMEOUT_MS) {
                call_finish("connect_timeout", true, false, 0, 0);
            }
        } else if (state == STATE_IN_CALL) {
            interrupt_poll();
            check_call(tapped, tx, ty);
        }
    }
}

int conversation_init(void)
{
    note_boot();
    rec_dev = media_sys_get_record_handle();
    rec_lock = xSemaphoreCreateMutex();
    play_lock = xSemaphoreCreateMutex();
    cmd_q = xQueueCreate(16, sizeof(conv_msg_t));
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
    net_up = connected;
    if (connected) {
        net_seen = true;
    }
    post(connected ? CMD_NET_UP : CMD_NET_DOWN);
}

void conversation_ui_snapshot(chef_ui_snapshot_t *out)
{
    if (out == NULL) {
        return;
    }
    conv_state_t now_state = state;
    switch (now_state) {
        case STATE_LISTENING:
            out->phase = CHEF_UI_PHASE_LISTENING;
            break;
        case STATE_CONNECTING:
            out->phase = CHEF_UI_PHASE_CONNECTING;
            break;
        case STATE_IN_CALL:
            out->phase = CHEF_UI_PHASE_IN_CALL;
            break;
        default:
            out->phase = CHEF_UI_PHASE_OFF;
            break;
    }
    out->network_up = net_up;
    out->network_seen = net_seen;
    out->user_speaking = user_speaking;
    out->response_active = response_active;
    out->audio_playing = audio_playing;
    out->tool_pending = tool_pending;
    out->interrupted = interrupt_drop;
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
    if (state != STATE_IN_CALL) {
        return;
    }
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
    if (type == NULL) {
        return;
    }
    last_activity_ms = now_ms();
    last_event_ms = last_activity_ms;
    snprintf(last_event, sizeof(last_event), "%s", type);
    if (strcmp(type, "input_audio_buffer.speech_started") == 0) {
        user_turns++;
        user_speaking = true;
        if (end_requested) {
            end_requested = false;
            goodbye_started = false;
            ESP_LOGI(TAG, "CALL hangup cancelled call=%s speech_started", cid());
        }
        if (assistant_output_pending()) {
            interrupt_begin();
        }
    } else if (strcmp(type, "input_audio_buffer.speech_stopped") == 0) {
        user_speaking = false;
    } else if (strcmp(type, "response.created") == 0) {
        responses++;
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
            ESP_LOGI(TAG, "Response audio started after %" PRId64 " ms call=%s",
                     (int64_t)(now_ms() - response_started_ms), cid());
            latency_logged = true;
        }
    } else if (strcmp(type, "output_audio_buffer.stopped") == 0 || strcmp(type, "output_audio_buffer.cleared") == 0) {
        audio_playing = false;
        if (interrupt_drop) {
            interrupt_note_server_done();
        }
    }
}

void conversation_on_call_ready(void)
{
    post(CMD_READY);
}

void conversation_on_connect_failed(void)
{
    post(CMD_CONNECT_FAILED);
}

void conversation_on_peer_disconnected(void)
{
    post(CMD_PEER_DISCONNECTED);
}

void conversation_on_data_channel_closed(void)
{
    post(CMD_DC_CLOSED);
}

void conversation_note_cancelled(void)
{
    cancelled++;
}

void conversation_note_realtime_error(const char *code)
{
    if (code == NULL || code[0] == '\0') {
        code = "?";
    }
    snprintf(last_error, sizeof(last_error), "%s", code);
}

const char *conversation_call_id(void)
{
    return cid();
}

void conversation_boot_headers(const char **reason, const char **prev_call)
{
    if (reason == NULL || prev_call == NULL) {
        return;
    }
    if (!boot_pending) {
        *reason = NULL;
        *prev_call = NULL;
        return;
    }
    *reason = boot_reason;
    *prev_call = have_prev ? prev_call_saved : NULL;
}

void conversation_boot_consume(void)
{
    boot_pending = false;
}
