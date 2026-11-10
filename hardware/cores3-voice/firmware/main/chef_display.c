/* Chef display

   Core 1 UI task, below the wake listener. It never runs on the audio
   thread. One internal DMA bounce buffer is allocated once; pixels go out
   on a polling SPI device. Recipe cards live in PSRAM. The first frame
   clears the panel so init itself does not draw or block on app_main.
   Backlight and LCD power are already on: esp_board_device_init(display_lcd)
   sequences them.
*/

#include <inttypes.h>
#include <math.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "driver/spi_master.h"
#include "esp_heap_caps.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_log.h"
#include "esp_private/gpio.h"
#include "esp_timer.h"
#include "esp_board_manager.h"
#include "esp_board_manager_defs.h"
#include "soc/io_mux_reg.h"
#include "dev_display_lcd.h"
#include "chef_display.h"
#include "chef_display_link.h"

#define TAG "DISPLAY"

#define CHEF_STRIP_ROWS 4
#define CHEF_STRIP_BYTES (CHEF_LCD_W * CHEF_STRIP_ROWS * 2)
#define CHEF_FRAME_MS 50
#define CHEF_CALL_FRAME_MS 80
#define CHEF_PEAK_FRESH_MS 120
#define CHEF_GOODBYE_MS 1200
#define CHEF_ERROR_MS 2500
#define CHEF_DEMO_MS 2000
#define UI_STACK_PSRAM 8192
#define UI_STACK_INTERNAL 4096
#define UI_PRIORITY 4

_Static_assert(CHEF_STRIP_BYTES == 2560, "bounce strip must be 2560 bytes");
_Static_assert(CHEF_STRIP_BYTES <= 3600, "bounce strip must fit one SPI transfer");
_Static_assert(CHEF_CARD_BYTES == CHEF_LCD_W * CHEF_LCD_H * 2, "card buffer size");

typedef enum {
    VIEW_FACE = 0,
    VIEW_CARD,
    VIEW_TEST,
} view_t;

static _Atomic int s_ready;
static _Atomic int s_init_once;
static int s_init_result = -1;
static _Atomic uint32_t s_peak_word;
static _Atomic uint32_t s_live_gen;
static _Atomic uint32_t s_until;
static _Atomic int s_transient = CHEF_FACE_GOODBYE;
static _Atomic int s_force = CHEF_FACE_STATE_COUNT;
static _Atomic int s_demo_on;
static _Atomic uint32_t s_demo_epoch;
static _Atomic int s_test_on;

static spi_device_handle_t s_spi;
static uint16_t *s_bounce;
static size_t s_max_trans;
static bool s_spi_failed;
static int s_sent;

static TaskHandle_t s_ui;
static chef_face_t s_face;
static uint8_t s_level;
static uint32_t s_level_ms;
static bool s_level_ready;
static view_t s_view;
static bool s_need_clear = true;
static uint32_t s_drawn_hash;
static uint32_t s_drawn_part[CHEF_FACE_PART_COUNT];
static chef_ui_phase_t s_phase;
static _Atomic uint32_t s_ui_done_ms;
static int s_painted_seq = -1;
static int s_counted_seq = -1;
static uint32_t s_count_gen;
static bool s_test_painted;
static uint16_t *s_test_px;
static bool s_test_logged;

static bool s_demo_run;
static int s_demo_i;
static uint32_t s_demo_t;
static uint32_t s_demo_seen;
static uint32_t s_log_at;

static portMUX_TYPE s_stats_mux = portMUX_INITIALIZER_UNLOCKED;
static uint32_t s_total;
static uint32_t s_win;
static uint64_t s_sum;
static uint32_t s_max;
static uint32_t s_cards;

static uint32_t now_ms(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

static bool display_ready(void)
{
    return atomic_load_explicit(&s_ready, memory_order_acquire) != 0;
}

static bool valid_call_id(const char *id)
{
    size_t n;
    if (id == NULL) {
        return false;
    }
    n = strlen(id);
    if (n < 8 || n > 32) {
        return false;
    }
    for (size_t i = 0; i < n; i++) {
        char c = id[i];
        bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-';
        if (!ok) {
            return false;
        }
    }
    return true;
}

static uint16_t sine_peak(uint32_t now)
{
    float angle = (float)(now % 500) * (6.2831853f / 500.0f);
    float amp = (sinf(angle) * 0.5f + 0.5f) * 30000.0f;
    if (amp < 0.0f) {
        amp = 0.0f;
    }
    if (amp > 30000.0f) {
        amp = 30000.0f;
    }
    return (uint16_t)amp;
}

static uint16_t fresh_peak(uint32_t now)
{
    uint32_t word = atomic_load_explicit(&s_peak_word, memory_order_relaxed);
    uint16_t ts = (uint16_t)(word >> 16);
    if ((uint16_t)((uint16_t)now - ts) >= CHEF_PEAK_FRESH_MS) {
        return 0;
    }
    return (uint16_t)word;
}

static bool spi_send(int dc, const void *data, size_t len, bool keep_cs)
{
    static spi_transaction_t t;
    esp_err_t err;

    if (s_spi_failed || data == NULL || len == 0 || s_spi == NULL) {
        return false;
    }
    gpio_set_level(35, dc);
    memset(&t, 0, sizeof(t));
    t.length = len * 8;
    if (len <= 4) {
        t.flags = SPI_TRANS_USE_TXDATA;
        memcpy(t.tx_data, data, len);
    } else {
        t.tx_buffer = data;
    }
    if (keep_cs) {
        t.flags |= SPI_TRANS_CS_KEEP_ACTIVE;
    }
    err = spi_device_polling_start(s_spi, &t, portMAX_DELAY);
    /* polling_end can report a timeout when this low-priority task is preempted
       mid-wait, though the transfer finished. Each retry checks completion first. */
    if (err == ESP_OK) {
        int tries = 0;
        do {
            err = spi_device_polling_end(s_spi, pdMS_TO_TICKS(100));
        } while (err == ESP_ERR_TIMEOUT && ++tries < 20);
    }
    if (err != ESP_OK) {
        if (!s_spi_failed) {
            ESP_LOGW(TAG, "display disabled");
            s_spi_failed = true;
        }
        return false;
    }
    return true;
}

static bool begin_region(int x, int y, int w, int h)
{
    uint8_t cmd;
    uint8_t axis[4];
    int x1 = x + w - 1;
    int y1 = y + h - 1;

    cmd = 0x2A;
    if (!spi_send(0, &cmd, 1, true)) {
        return false;
    }
    axis[0] = (uint8_t)(x >> 8);
    axis[1] = (uint8_t)(x & 0xff);
    axis[2] = (uint8_t)(x1 >> 8);
    axis[3] = (uint8_t)(x1 & 0xff);
    if (!spi_send(1, axis, 4, true)) {
        return false;
    }
    cmd = 0x2B;
    if (!spi_send(0, &cmd, 1, true)) {
        return false;
    }
    axis[0] = (uint8_t)(y >> 8);
    axis[1] = (uint8_t)(y & 0xff);
    axis[2] = (uint8_t)(y1 >> 8);
    axis[3] = (uint8_t)(y1 & 0xff);
    if (!spi_send(1, axis, 4, true)) {
        return false;
    }
    cmd = 0x2C;
    return spi_send(0, &cmd, 1, true);
}

static int rows_for(int w)
{
    size_t limit = s_max_trans;
    int bytes;
    int rows;
    if (limit == 0 || limit > CHEF_STRIP_BYTES) {
        limit = CHEF_STRIP_BYTES;
    }
    if (w < 1) {
        return 1;
    }
    bytes = w * 2;
    if ((size_t)bytes > limit) {
        return 1;
    }
    rows = (int)(limit / (size_t)bytes);
    if (rows > CHEF_STRIP_ROWS) {
        rows = CHEF_STRIP_ROWS;
    }
    if (rows < 1) {
        rows = 1;
    }
    return rows;
}

static void copy_strip(uint16_t *dst, const uint16_t *src, int x, int y, int w, int h)
{
    for (int row = 0; row < h; row++) {
        memcpy(dst + row * w, src + (y + row) * CHEF_LCD_W + x, (size_t)w * sizeof(uint16_t));
    }
}

static bool overlap(int x, int y, int w, int h, chef_rect_t b)
{
    return w > 0 && h > 0 && b.w > 0 && b.h > 0 && x < b.x + b.w && b.x < x + w && y < b.y + b.h && b.y < y + h;
}

static bool paint_strips(int x, int y, int w, int h, const uint16_t *src, bool composite, bool guard, uint32_t gen, int seq)
{
    chef_rect_t badge;
    int rows;
    if (w <= 0 || h <= 0) {
        return true;
    }
    if (s_bounce == NULL || s_spi_failed) {
        return false;
    }
    if (guard && !chef_display_link_card_ok(gen, seq)) {
        return false;
    }
    badge = chef_face_badge_rect();
    rows = rows_for(w);
    if (!begin_region(x, y, w, h)) {
        return false;
    }
    for (int off = 0; off < h;) {
        int rh = h - off;
        chef_rect_t clip;
        bool last;
        bool abort;
        size_t bytes;
        if (rh > rows) {
            rh = rows;
        }
        last = off + rh >= h;
        clip.x = (int16_t)x;
        clip.y = (int16_t)(y + off);
        clip.w = (int16_t)w;
        clip.h = (int16_t)rh;
        if (src != NULL) {
            copy_strip(s_bounce, src, x, y + off, w, rh);
            if (composite && overlap(x, y + off, w, rh, badge)) {
                chef_face_render_badge(&s_face, &clip, s_bounce);
            }
        } else {
            chef_face_render(&s_face, &clip, s_bounce);
        }
        abort = guard && !chef_display_link_card_ok(gen, seq);
        bytes = (size_t)w * (size_t)rh * 2;
        if (!spi_send(1, s_bounce, bytes, !(last || abort))) {
            return false;
        }
        s_sent++;
        if (abort) {
            return false;
        }
        off += rh;
    }
    return true;
}

static bool fill_screen(uint16_t color)
{
    int rows = rows_for(CHEF_LCD_W);
    if (s_bounce == NULL || s_spi_failed) {
        return false;
    }
    if (!begin_region(0, 0, CHEF_LCD_W, CHEF_LCD_H)) {
        return false;
    }
    for (int y = 0; y < CHEF_LCD_H;) {
        int rh = CHEF_LCD_H - y;
        int n;
        bool last;
        if (rh > rows) {
            rh = rows;
        }
        n = CHEF_LCD_W * rh;
        for (int i = 0; i < n; i++) {
            s_bounce[i] = color;
        }
        last = y + rh >= CHEF_LCD_H;
        if (!spi_send(1, s_bounce, (size_t)n * 2, !last)) {
            return false;
        }
        s_sent++;
        y += rh;
    }
    return true;
}

static chef_rect_t clip_lcd(chef_rect_t r)
{
    if (r.w <= 0 || r.h <= 0) {
        r.w = 0;
        r.h = 0;
        return r;
    }
    if (r.x < 0) {
        r.w = (int16_t)(r.w + r.x);
        r.x = 0;
    }
    if (r.y < 0) {
        r.h = (int16_t)(r.h + r.y);
        r.y = 0;
    }
    if (r.x >= CHEF_LCD_W || r.y >= CHEF_LCD_H || r.w <= 0 || r.h <= 0) {
        r.w = 0;
        r.h = 0;
        return r;
    }
    if (r.x + r.w > CHEF_LCD_W) {
        r.w = (int16_t)(CHEF_LCD_W - r.x);
    }
    if (r.y + r.h > CHEF_LCD_H) {
        r.h = (int16_t)(CHEF_LCD_H - r.y);
    }
    if (r.w < 0) {
        r.w = 0;
    }
    if (r.h < 0) {
        r.h = 0;
    }
    return r;
}

static uint16_t sample_bg(chef_rect_t dirty)
{
    chef_rect_t clip = {.x = 0, .y = 0, .w = 1, .h = 1};
    uint16_t px = 0;
    if (dirty.y > 0) {
        clip.y = 0;
    } else if (dirty.y + dirty.h < CHEF_LCD_H) {
        clip.y = (int16_t)(dirty.y + dirty.h);
    } else if (dirty.x > 0) {
        clip.x = 0;
    } else if (dirty.x + dirty.w < CHEF_LCD_W) {
        clip.x = (int16_t)(dirty.x + dirty.w);
    }
    chef_face_render(&s_face, &clip, &px);
    return px;
}

static bool draw_one_part(int part)
{
    chef_rect_t r = clip_lcd(chef_face_part_rect((chef_face_part_t)part));
    if (r.w <= 0 || r.h <= 0) {
        s_drawn_part[part] = s_face.part_hash[part];
        return true;
    }
    if (!paint_strips(r.x, r.y, r.w, r.h, NULL, false, false, 0, 0)) {
        return false;
    }
    s_drawn_part[part] = s_face.part_hash[part];
    return true;
}

static bool draw_face(bool clear)
{
    if (clear) {
        if (!fill_screen(sample_bg(clip_lcd(chef_face_dirty_rect())))) {
            return false;
        }
        for (int i = 0; i < CHEF_FACE_PART_COUNT; i++) {
            if (!draw_one_part(i)) {
                return false;
            }
        }
        return true;
    }
    for (int i = 0; i < CHEF_FACE_PART_COUNT; i++) {
        if (s_face.part_hash[i] == s_drawn_part[i]) {
            continue;
        }
        if (!draw_one_part(i)) {
            return false;
        }
    }
    return true;
}

static bool face_parts_dirty(void)
{
    for (int i = 0; i < CHEF_FACE_PART_COUNT; i++) {
        if (s_face.part_hash[i] != s_drawn_part[i]) {
            return true;
        }
    }
    return false;
}

/* Panel byte order is big-endian RGB565. Swapping the native word makes a
   little-endian store emit those bytes. Red is memory F8 00. */
static uint16_t rgb565_be(uint8_t r, uint8_t g, uint8_t b)
{
    uint16_t native = (uint16_t)(((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3));
    return __builtin_bswap16(native);
}

static void mark_corner(uint16_t *px, int x, int y, uint16_t color, uint16_t black)
{
    for (int dy = 0; dy < 10; dy++) {
        for (int dx = 0; dx < 10; dx++) {
            bool edge = dx == 0 || dy == 0 || dx == 9 || dy == 9;
            px[(y + dy) * CHEF_LCD_W + (x + dx)] = edge ? black : color;
        }
    }
}

static void paint_test(uint16_t *px)
{
    uint16_t bars[8];
    uint16_t white = rgb565_be(255, 255, 255);
    uint16_t black = rgb565_be(0, 0, 0);
    bars[0] = black;
    bars[1] = rgb565_be(255, 0, 0);
    bars[2] = rgb565_be(0, 255, 0);
    bars[3] = rgb565_be(0, 0, 255);
    bars[4] = rgb565_be(255, 255, 0);
    bars[5] = rgb565_be(0, 255, 255);
    bars[6] = rgb565_be(255, 0, 255);
    bars[7] = white;
    for (int y = 0; y < CHEF_LCD_H; y++) {
        for (int x = 0; x < CHEF_LCD_W; x++) {
            px[y * CHEF_LCD_W + x] = bars[x / 40];
        }
    }
    mark_corner(px, 2, 2, bars[1], black);
    mark_corner(px, CHEF_LCD_W - 12, 2, bars[2], black);
    mark_corner(px, 2, CHEF_LCD_H - 12, bars[3], black);
    mark_corner(px, CHEF_LCD_W - 12, CHEF_LCD_H - 12, bars[4], black);
    for (int y = 0; y < CHEF_LCD_H; y++) {
        px[y * CHEF_LCD_W] = white;
        px[y * CHEF_LCD_W + CHEF_LCD_W - 1] = white;
    }
    for (int x = 0; x < CHEF_LCD_W; x++) {
        px[x] = white;
        px[(CHEF_LCD_H - 1) * CHEF_LCD_W + x] = white;
    }
}

static bool ensure_test(void)
{
    if (s_test_px != NULL) {
        return true;
    }
    s_test_px = heap_caps_malloc(CHEF_CARD_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (s_test_px == NULL) {
        if (!s_test_logged) {
            ESP_LOGW(TAG, "test card alloc failed");
            s_test_logged = true;
        }
        return false;
    }
    paint_test(s_test_px);
    return true;
}

static void stats_frame(uint32_t us)
{
    taskENTER_CRITICAL(&s_stats_mux);
    s_total++;
    s_win++;
    s_sum += us;
    if (us > s_max) {
        s_max = us;
    }
    taskEXIT_CRITICAL(&s_stats_mux);
}

static void stats_card(void)
{
    taskENTER_CRITICAL(&s_stats_mux);
    s_cards++;
    taskEXIT_CRITICAL(&s_stats_mux);
}

static bool take_demo(uint32_t now, chef_face_state_t *state)
{
    uint32_t epoch = atomic_load_explicit(&s_demo_epoch, memory_order_relaxed);
    int on = atomic_load_explicit(&s_demo_on, memory_order_relaxed);
    if (!on) {
        s_demo_run = false;
        s_demo_seen = epoch;
        return false;
    }
    if (epoch != s_demo_seen) {
        s_demo_seen = epoch;
        s_demo_run = true;
        s_demo_i = 0;
        s_demo_t = now;
    }
    if (!s_demo_run) {
        return false;
    }
    if (now - s_demo_t >= CHEF_DEMO_MS) {
        s_demo_i++;
        s_demo_t = now;
    }
    if (s_demo_i >= CHEF_FACE_STATE_COUNT) {
        atomic_store_explicit(&s_demo_on, 0, memory_order_relaxed);
        s_demo_run = false;
        return false;
    }
    *state = (chef_face_state_t)s_demo_i;
    return true;
}

static chef_face_state_t choose_state(uint32_t now, const chef_ui_snapshot_t *snap)
{
    chef_face_state_t demo;
    int force;
    uint32_t until;
    int transient;
    if (take_demo(now, &demo)) {
        return demo;
    }
    force = atomic_load_explicit(&s_force, memory_order_relaxed);
    if (force >= 0 && force < CHEF_FACE_STATE_COUNT) {
        return (chef_face_state_t)force;
    }
    until = atomic_load_explicit(&s_until, memory_order_acquire);
    transient = atomic_load_explicit(&s_transient, memory_order_relaxed);
    if (until != 0 && now < until && transient >= 0 && transient < CHEF_FACE_STATE_COUNT) {
        return (chef_face_state_t)transient;
    }
    return chef_face_state_for(snap);
}

static bool synthetic_speech(chef_face_state_t state)
{
    int force;
    if (state != CHEF_FACE_SPEAKING) {
        return false;
    }
    if (s_demo_run) {
        return true;
    }
    force = atomic_load_explicit(&s_force, memory_order_relaxed);
    return force == CHEF_FACE_SPEAKING;
}

static bool paint_badge(const uint16_t *src, bool guard, uint32_t gen, int seq)
{
    chef_rect_t badge = clip_lcd(chef_face_badge_rect());
    if (badge.w <= 0 || badge.h <= 0) {
        return true;
    }
    return paint_strips(badge.x, badge.y, badge.w, badge.h, src, true, guard, gen, seq);
}

static bool ui_frame(uint32_t now)
{
    chef_ui_snapshot_t snap = {0};
    chef_face_state_t state;
    chef_face_input_t in;
    const char *message = NULL;
    uint16_t peak = 0;
    uint32_t dt;
    uint32_t gen;
    int seq = 0;
    bool full = false;
    uint16_t *card;
    bool testing;
    view_t view;
    bool pose;

    if (s_spi_failed) {
        return false;
    }
    s_sent = 0;
    conversation_ui_snapshot(&snap);
    s_phase = snap.phase;
    state = choose_state(now, &snap);
    if (state == CHEF_FACE_OFFLINE) {
        message = "No Wi-Fi";
    } else if (state == CHEF_FACE_ERROR) {
        message = "Chef unavailable";
    }
    if (!s_level_ready) {
        s_level_ms = now;
        s_level_ready = true;
    }
    dt = now - s_level_ms;
    s_level_ms = now;
    if (dt > 500) {
        dt = 500;
    }
    if (synthetic_speech(state)) {
        peak = sine_peak(now);
    } else if (state == CHEF_FACE_SPEAKING) {
        peak = fresh_peak(now);
    }
    s_level = chef_face_smooth_level(s_level, peak, dt);
    in.state = state;
    in.now_ms = now;
    in.speech_level = s_level;
    in.message = message;
    chef_face_update(&s_face, &in);

    gen = atomic_load_explicit(&s_live_gen, memory_order_acquire);
    if (gen != s_count_gen) {
        s_count_gen = gen;
        s_counted_seq = -1;
    }
    testing = atomic_load_explicit(&s_test_on, memory_order_relaxed) != 0 && ensure_test();
    card = chef_display_link_card(gen, &seq, &full);
    if (testing) {
        view = VIEW_TEST;
    } else if (card != NULL) {
        view = VIEW_CARD;
    } else {
        view = VIEW_FACE;
    }
    if (view == VIEW_FACE && s_view != VIEW_FACE) {
        s_need_clear = true;
    }
    if (view != VIEW_CARD) {
        s_painted_seq = -1;
    }
    if (view != VIEW_TEST) {
        s_test_painted = false;
    }
    pose = s_face.pose_hash != s_drawn_hash;

    if (view == VIEW_TEST) {
        if (!s_test_painted) {
            if (paint_strips(0, 0, CHEF_LCD_W, CHEF_LCD_H, s_test_px, true, false, 0, 0)) {
                s_test_painted = true;
                s_drawn_hash = s_face.pose_hash;
            }
        } else if (pose) {
            if (paint_badge(s_test_px, false, 0, 0)) {
                s_drawn_hash = s_face.pose_hash;
            }
        }
    } else if (view == VIEW_CARD) {
        if (s_view != VIEW_CARD) {
            full = true;
        }
        if (full || seq != s_painted_seq) {
            if (paint_strips(0, 0, CHEF_LCD_W, CHEF_LCD_H, card, true, true, gen, seq)) {
                if (seq != s_counted_seq) {
                    stats_card();
                    s_counted_seq = seq;
                }
                s_painted_seq = seq;
                s_drawn_hash = s_face.pose_hash;
            } else {
                s_painted_seq = -1;
                s_need_clear = true;
            }
        } else if (pose) {
            if (paint_badge(card, true, gen, seq)) {
                s_drawn_hash = s_face.pose_hash;
            }
        }
    } else if (s_need_clear || face_parts_dirty()) {
        if (draw_face(s_need_clear)) {
            s_need_clear = false;
            s_drawn_hash = s_face.pose_hash;
        }
    }
    s_view = view;
    return s_sent > 0;
}

static void delay_frame(TickType_t *last)
{
    uint32_t ms = CHEF_FRAME_MS;
    TickType_t period;
    TickType_t now;
    if (s_phase == CHEF_UI_PHASE_CONNECTING || s_phase == CHEF_UI_PHASE_IN_CALL) {
        ms = CHEF_CALL_FRAME_MS;
    }
    period = pdMS_TO_TICKS(ms);
    now = xTaskGetTickCount();
    if ((TickType_t)(now - *last) >= period) {
        *last = now;
    }
    vTaskDelayUntil(last, period);
}

static void maybe_log(uint32_t now)
{
    uint32_t live = atomic_load_explicit(&s_live_gen, memory_order_relaxed);
    if (live == 0) {
        s_log_at = 0;
        return;
    }
    if (s_log_at == 0) {
        s_log_at = now;
        return;
    }
    if (now - s_log_at >= 60000) {
        chef_display_log_stats();
        s_log_at = now;
    }
}

static void ui_task(void *arg)
{
    TickType_t last;
    (void)arg;
    chef_face_reset(&s_face, now_ms());
    last = xTaskGetTickCount();
    while (true) {
        uint32_t now = now_ms();
        int64_t t0 = esp_timer_get_time();
        bool drew = ui_frame(now);
        if (drew) {
            uint32_t us = (uint32_t)(esp_timer_get_time() - t0);
            stats_frame(us);
        }
        maybe_log(now);
        delay_frame(&last);
        atomic_store_explicit(&s_ui_done_ms, now_ms(), memory_order_relaxed);
    }
}

static TaskHandle_t spawn_task(TaskFunction_t fn, const char *name, uint32_t psram_stack, uint32_t internal_stack, UBaseType_t prio)
{
    TaskHandle_t handle = NULL;
    if (xTaskCreatePinnedToCoreWithCaps(fn, name, psram_stack, NULL, prio, &handle, 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) == pdPASS) {
        ESP_LOGI(TAG, "%s core=1 pri=%u stack=%u psram", name, (unsigned)prio, (unsigned)psram_stack);
        return handle;
    }
    ESP_LOGW(TAG, "%s PSRAM stack failed, internal %u", name, (unsigned)internal_stack);
    if (xTaskCreatePinnedToCore(fn, name, internal_stack, NULL, prio, &handle, 1) != pdPASS) {
        return NULL;
    }
    ESP_LOGI(TAG, "%s core=1 pri=%u stack=%u internal", name, (unsigned)prio, (unsigned)internal_stack);
    return handle;
}

static int fail_init(const char *why)
{
    ESP_LOGW(TAG, "%s", why);
    if (s_bounce != NULL) {
        heap_caps_free(s_bounce);
        s_bounce = NULL;
    }
    return -1;
}

static int panel_up(void)
{
    void *raw = NULL;
    dev_display_lcd_handles_t *handles;
    spi_device_interface_config_t cfg = {
        .flags = SPI_DEVICE_HALFDUPLEX | SPI_DEVICE_3WIRE,
        .mode = 0,
        .clock_speed_hz = 40 * 1000 * 1000,
        .spics_io_num = 3,
        .queue_size = 1,
    };
    size_t max_len = 0;
    esp_err_t err;

    err = esp_board_device_get_handle(ESP_BOARD_DEVICE_NAME_DISPLAY_LCD, &raw);
    handles = raw;
    if (err != ESP_OK || handles == NULL || handles->panel_handle == NULL || handles->io_handle == NULL) {
        return fail_init("LCD handle unavailable");
    }
    raw = NULL;
    if (esp_board_device_get_config(ESP_BOARD_DEVICE_NAME_DISPLAY_LCD, &raw) == ESP_OK && raw != NULL) {
        dev_display_lcd_config_t *lcd_cfg = raw;
        if (lcd_cfg->frame_format != DEV_DISPLAY_LCD_FRAME_FORMAT_RGB565_BE) {
            ESP_LOGW(TAG, "LCD frame format %d", (int)lcd_cfg->frame_format);
        }
    }
    err = esp_lcd_panel_disp_on_off(handles->panel_handle, true);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "lcd disp_on %s", esp_err_to_name(err));
    }
    err = esp_lcd_panel_io_del(handles->io_handle);
    /* The board LCD device must not be deinitialized after this. */
    if (err != ESP_OK) {
        return fail_init("lcd io del failed");
    }
    err = spi_bus_add_device(SPI2_HOST, &cfg, &s_spi);
    if (err != ESP_OK) {
        return fail_init("spi device failed");
    }
    gpio_set_level(35, 0);
    gpio_func_sel(35, PIN_FUNC_GPIO);
    gpio_output_enable(35);
    err = spi_device_acquire_bus(s_spi, portMAX_DELAY);
    if (err != ESP_OK) {
        return fail_init("spi acquire failed");
    }
    if (spi_bus_get_max_transaction_len(SPI2_HOST, &max_len) != ESP_OK || max_len < 2) {
        return fail_init("spi max len failed");
    }
    s_max_trans = max_len;
    s_bounce = heap_caps_malloc(CHEF_STRIP_BYTES, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    if (s_bounce == NULL) {
        return fail_init("bounce alloc failed");
    }
    return 0;
}

void chef_display_note_audio_peak(uint16_t peak)
{
    uint32_t ms;
    uint32_t word;
    if (!display_ready()) {
        return;
    }
    ms = now_ms();
    word = (ms << 16) | peak;
    atomic_store_explicit(&s_peak_word, word, memory_order_relaxed);
}

void chef_display_call_begin(uint32_t gen, const char *call_id)
{
    if (!display_ready() || gen == 0) {
        return;
    }
    atomic_store_explicit(&s_until, 0, memory_order_release);
    atomic_store_explicit(&s_live_gen, gen, memory_order_release);
    if (!valid_call_id(call_id)) {
        ESP_LOGW(TAG, "link ignore bad call id");
        return;
    }
    chef_display_link_call_begin(gen, call_id);
}

void chef_display_call_end(uint32_t gen, bool failed)
{
    uint32_t live;
    uint32_t now;
    if (!display_ready() || gen == 0) {
        return;
    }
    live = atomic_load_explicit(&s_live_gen, memory_order_acquire);
    if (live != gen) {
        return;
    }
    chef_display_link_call_end(gen);
    atomic_store_explicit(&s_live_gen, 0, memory_order_release);
    atomic_store_explicit(&s_transient, failed ? CHEF_FACE_ERROR : CHEF_FACE_GOODBYE, memory_order_relaxed);
    now = now_ms();
    atomic_store_explicit(&s_until, now + (failed ? CHEF_ERROR_MS : CHEF_GOODBYE_MS), memory_order_release);
}

void chef_display_force_state(chef_face_state_t state)
{
    if (!display_ready()) {
        return;
    }
    if ((int)state < 0 || (int)state > CHEF_FACE_STATE_COUNT) {
        return;
    }
    atomic_store_explicit(&s_demo_on, 0, memory_order_relaxed);
    atomic_store_explicit(&s_force, (int)state, memory_order_relaxed);
}

void chef_display_demo(void)
{
    if (!display_ready()) {
        return;
    }
    atomic_store_explicit(&s_force, CHEF_FACE_STATE_COUNT, memory_order_relaxed);
    atomic_store_explicit(&s_demo_on, 1, memory_order_relaxed);
    atomic_fetch_add_explicit(&s_demo_epoch, 1, memory_order_relaxed);
}

void chef_display_test_card(bool on)
{
    if (!display_ready()) {
        return;
    }
    atomic_store_explicit(&s_test_on, on ? 1 : 0, memory_order_relaxed);
}

void chef_display_log_stats(void)
{
    uint32_t total;
    uint32_t win;
    uint64_t sum;
    uint32_t maxus;
    uint32_t cards;
    uint32_t avg;
    uint32_t fails;
    uint32_t done;
    uint32_t ui_age_ms;
    unsigned free_i;
    unsigned free_p;
    unsigned min_i;
    unsigned ui_stk;
    unsigned link_stk;
    TaskHandle_t link;
    if (!display_ready()) {
        ESP_LOGI(TAG, "stats off");
        return;
    }
    taskENTER_CRITICAL(&s_stats_mux);
    total = s_total;
    win = s_win;
    sum = s_sum;
    maxus = s_max;
    cards = s_cards;
    s_win = 0;
    s_sum = 0;
    s_max = 0;
    taskEXIT_CRITICAL(&s_stats_mux);
    avg = win ? (uint32_t)(sum / win) : 0;
    fails = chef_display_link_failures();
    free_i = (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL);
    free_p = (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM);
    min_i = (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL);
    ui_stk = s_ui ? (unsigned)uxTaskGetStackHighWaterMark(s_ui) : 0;
    link = chef_display_link_task();
    link_stk = link ? (unsigned)uxTaskGetStackHighWaterMark(link) : 0;
    done = atomic_load_explicit(&s_ui_done_ms, memory_order_relaxed);
    ui_age_ms = done ? now_ms() - done : 0;
    ESP_LOGI(TAG, "stats frames=%" PRIu32 " win=%" PRIu32 " avg_us=%" PRIu32 " max_us=%" PRIu32 " cards=%" PRIu32 " link_fail=%" PRIu32 " free_int=%u free_psram=%u min_int=%u ui_stk=%u link_stk=%u ui_age_ms=%" PRIu32, total, win, avg, maxus, cards, fails, free_i, free_p, min_i, ui_stk, link_stk, ui_age_ms);
}

int chef_display_init(void)
{
    int expected = 0;
    if (!atomic_compare_exchange_strong_explicit(&s_init_once, &expected, 1, memory_order_acq_rel, memory_order_acquire)) {
        return s_init_result;
    }
    atomic_store_explicit(&s_force, CHEF_FACE_STATE_COUNT, memory_order_relaxed);
    if (panel_up() != 0) {
        s_init_result = -1;
        return -1;
    }
    s_ui = spawn_task(ui_task, "disp_ui", UI_STACK_PSRAM, UI_STACK_INTERNAL, UI_PRIORITY);
    if (s_ui == NULL) {
        s_init_result = fail_init("ui task failed");
        return s_init_result;
    }
    if (chef_display_link_start() != 0) {
        ESP_LOGW(TAG, "link unavailable, face only");
    }
    ESP_LOGI(TAG, "lcd ready %dx%d bounce=%d", CHEF_LCD_W, CHEF_LCD_H, CHEF_STRIP_BYTES);
    s_init_result = 0;
    atomic_store_explicit(&s_ready, 1, memory_order_release);
    return 0;
}
