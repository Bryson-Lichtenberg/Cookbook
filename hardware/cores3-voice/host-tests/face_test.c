/* Host checks for the chef face renderer. Prints PASS/FAIL per test. */

#include "chef_face.h"
#include "chef_face_config.h"
#include "png.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static int g_fails = 0;

static void check(const char *name, int ok) {
    printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) g_fails++;
    fflush(stdout);
}

static void settle(chef_face_t *f, chef_face_state_t st, uint8_t level, const char *msg) {
    memset(f, 0, sizeof(*f));
    chef_face_reset(f, 0);
    chef_face_input_t in;
    in.state = st;
    in.now_ms = 8000;
    in.speech_level = level;
    in.message = msg;
    chef_face_update(f, &in);
}

static int count_diff(const uint16_t *a, const uint16_t *b, int n) {
    int c = 0;
    for (int i = 0; i < n; i++)
        if (a[i] != b[i]) c++;
    return c;
}

static int clip_matches(const uint16_t *full, const chef_rect_t *clip, const uint16_t *part) {
    for (int row = 0; row < clip->h; row++) {
        const uint16_t *a = full + ((size_t)(clip->y + row) * CHEF_LCD_W + (size_t)clip->x);
        const uint16_t *b = part + (size_t)row * (size_t)clip->w;
        if (memcmp(a, b, (size_t)clip->w * sizeof(uint16_t)) != 0) return 0;
    }
    return 1;
}

static int outside_is_bg(const uint16_t *px, chef_rect_t d) {
    for (int y = 0; y < CHEF_LCD_H; y++) {
        for (int x = 0; x < CHEF_LCD_W; x++) {
            int inside = x >= d.x && y >= d.y && x < d.x + d.w && y < d.y + d.h;
            if (!inside && px[(size_t)y * CHEF_LCD_W + (size_t)x] != CHEF_COLOR_BG) return 0;
        }
    }
    return 1;
}

static int mouth_pixels(const uint16_t *px) {
    int c = 0;
    for (int y = 156; y <= 184; y++) {
        for (int x = 130; x <= 190; x++) {
            if (px[(size_t)y * CHEF_LCD_W + (size_t)x] != CHEF_COLOR_BG) c++;
        }
    }
    return c;
}

static void test_determinism(void) {
    static uint16_t a[CHEF_LCD_W * CHEF_LCD_H];
    static uint16_t b[CHEF_LCD_W * CHEF_LCD_H];
    chef_face_t fa, fb;
    settle(&fa, CHEF_FACE_IDLE, 0, NULL);
    settle(&fb, CHEF_FACE_IDLE, 0, NULL);
    chef_rect_t screen = {0, 0, CHEF_LCD_W, CHEF_LCD_H};
    chef_face_render(&fa, &screen, a);
    chef_face_render(&fa, &screen, b);
    int ok = memcmp(a, b, sizeof a) == 0 && fa.pose_hash == fb.pose_hash;
    for (uint32_t t = 8000; t <= 12000 && ok; t += 50) {
        chef_face_input_t in = {CHEF_FACE_SPEAKING, t, (uint8_t)((t / 50u) & 255u), "same"};
        chef_face_update(&fa, &in);
        chef_face_update(&fb, &in);
        if (fa.pose_hash != fb.pose_hash) ok = 0;
    }
    chef_face_render(&fa, &screen, a);
    chef_face_render(&fb, &screen, b);
    ok = ok && memcmp(a, b, sizeof a) == 0;
    chef_face_t z1, z2;
    memset(&z1, 0, sizeof z1);
    memset(&z2, 0, sizeof z2);
    chef_face_input_t once = {CHEF_FACE_CONNECTING, 500, 0, NULL};
    chef_face_update(&z1, &once);
    chef_face_update(&z2, &once);
    ok = ok && z1.pose_hash == z2.pose_hash;
    check("determinism", ok);
}

static void test_strips(void) {
    static uint16_t full[CHEF_LCD_W * CHEF_LCD_H];
    static uint16_t part[CHEF_LCD_W * CHEF_LCD_H];
    chef_rect_t screen = {0, 0, CHEF_LCD_W, CHEF_LCD_H};
    chef_rect_t odds[3] = {
        {13, 17, 37, 13},
        {241, 201, 37, 13},
        {1, 221, 37, 13},
    };
    int ok = 1;
    for (int s = 0; s < CHEF_FACE_STATE_COUNT; s++) {
        chef_face_t face;
        const char *msg = NULL;
        uint8_t level = 0;
        if (s == CHEF_FACE_OFFLINE) msg = "no wifi";
        if (s == CHEF_FACE_ERROR) msg = "error";
        if (s == CHEF_FACE_SPEAKING) level = 180;
        settle(&face, (chef_face_state_t)s, level, msg);
        chef_face_render(&face, &screen, full);
        for (int y = 0; y < CHEF_LCD_H; y += 5) {
            chef_rect_t strip = {0, (int16_t)y, CHEF_LCD_W, 5};
            chef_face_render(&face, &strip, part);
            if (!clip_matches(full, &strip, part)) ok = 0;
        }
        for (int i = 0; i < 3; i++) {
            chef_face_render(&face, &odds[i], part);
            if (!clip_matches(full, &odds[i], part)) ok = 0;
        }
    }
    check("strip consistency", ok);
}

static void test_states_differ(uint16_t *frames) {
    const char *msg[CHEF_FACE_STATE_COUNT] = {0};
    uint8_t level[CHEF_FACE_STATE_COUNT] = {0};
    msg[CHEF_FACE_OFFLINE] = "no wifi";
    msg[CHEF_FACE_ERROR] = "error";
    level[CHEF_FACE_SPEAKING] = 200;
    chef_rect_t screen = {0, 0, CHEF_LCD_W, CHEF_LCD_H};
    int min_d = 1000000;
    const char *min_a = "";
    const char *min_b = "";
    int ok = 1;
    for (int s = 0; s < CHEF_FACE_STATE_COUNT; s++) {
        chef_face_t face;
        settle(&face, (chef_face_state_t)s, level[s], msg[s]);
        if (s == CHEF_FACE_IDLE && (face.eye_open < 0.9f || face.gaze_x != 0.f || face.gaze_y != 0.f))
            ok = 0;
        chef_face_render(&face, &screen, frames + (size_t)s * CHEF_LCD_W * CHEF_LCD_H);
    }
    int n = CHEF_LCD_W * CHEF_LCD_H;
    for (int a = 0; a < CHEF_FACE_STATE_COUNT; a++) {
        for (int b = a + 1; b < CHEF_FACE_STATE_COUNT; b++) {
            int d = count_diff(frames + (size_t)a * n, frames + (size_t)b * n, n);
            if (d < min_d) {
                min_d = d;
                min_a = chef_face_state_name((chef_face_state_t)a);
                min_b = chef_face_state_name((chef_face_state_t)b);
            }
            if (d <= 300) ok = 0;
        }
    }
    char label[96];
    snprintf(label, sizeof label, "settled states differ (min %s/%s %d)", min_a, min_b, min_d);
    check(label, ok);
}

static void test_outside(void) {
    static uint16_t frame[CHEF_LCD_W * CHEF_LCD_H];
    chef_rect_t screen = {0, 0, CHEF_LCD_W, CHEF_LCD_H};
    chef_rect_t dirty = chef_face_dirty_rect();
    int ok = 1;
    for (int s = 0; s < CHEF_FACE_STATE_COUNT && ok; s++) {
        chef_face_t face;
        memset(&face, 0, sizeof face);
        chef_face_reset(&face, 0);
        const char *msg = NULL;
        if (s == CHEF_FACE_OFFLINE || s == CHEF_FACE_ERROR) msg = "0123456789abcdefXXXX";
        for (uint32_t t = 0; t <= 10000 && ok; t += 50) {
            chef_face_input_t in;
            in.state = (chef_face_state_t)s;
            in.now_ms = t;
            in.speech_level = (uint8_t)((t / 30u) & 255u);
            in.message = msg;
            chef_face_update(&face, &in);
            chef_face_render(&face, &screen, frame);
            if (!outside_is_bg(frame, dirty)) ok = 0;
        }
    }
    check("outside dirty rect", ok);
}

static void test_mouth(void) {
    static uint16_t frame[CHEF_LCD_W * CHEF_LCD_H];
    chef_rect_t screen = {0, 0, CHEF_LCD_W, CHEF_LCD_H};
    const uint8_t levels[4] = {0, 64, 128, 255};
    int counts[4];
    for (int i = 0; i < 4; i++) {
        chef_face_t face;
        settle(&face, CHEF_FACE_SPEAKING, levels[i], NULL);
        chef_face_render(&face, &screen, frame);
        counts[i] = mouth_pixels(frame);
    }
    int mono = counts[0] < counts[1] && counts[1] < counts[2] && counts[2] < counts[3];

    chef_face_t listen_a, listen_b;
    settle(&listen_a, CHEF_FACE_LISTENING, 0, NULL);
    settle(&listen_b, CHEF_FACE_LISTENING, 255, NULL);
    chef_face_render(&listen_a, &screen, frame);
    static uint16_t other[CHEF_LCD_W * CHEF_LCD_H];
    chef_face_render(&listen_b, &screen, other);
    int same = memcmp(frame, other, sizeof frame) == 0;

    chef_face_t face;
    settle(&face, CHEF_FACE_SPEAKING, 255, NULL);
    chef_face_render(&face, &screen, frame);
    int open_n = mouth_pixels(frame);
    chef_face_input_t in = {CHEF_FACE_LISTENING, 8050, 255, NULL};
    chef_face_update(&face, &in);
    chef_face_render(&face, &screen, frame);
    int closed_n = mouth_pixels(frame);
    int barge = closed_n < open_n && face.mouth_open == 0.f;

    char label[80];
    snprintf(label, sizeof label, "mouth levels %d<%d<%d<%d barge %d->%d", counts[0], counts[1],
             counts[2], counts[3], open_n, closed_n);
    check(label, mono && same && barge);
}

static chef_face_t g_blink_pose;
static int g_have_blink = 0;

static void test_idle(void) {
    chef_face_t face;
    chef_face_reset(&face, 0);
    int frames = 0, dirty = 0, blinks = 0, in_blink = 0;
    float min_open = 2.f;
    for (uint32_t t = 50; t <= 60000; t += 50) {
        frames++;
        chef_face_input_t in = {CHEF_FACE_IDLE, t, 40, NULL};
        if (chef_face_update(&face, &in)) dirty++;
        if (face.eye_open < min_open) {
            min_open = face.eye_open;
            g_blink_pose = face;
            g_have_blink = 1;
        }
        if (face.eye_open < 0.45f) {
            if (!in_blink) {
                blinks++;
                in_blink = 1;
            }
        } else if (face.eye_open > 0.92f) {
            in_blink = 0;
        }
    }
    int pct_ok = dirty * 100 <= frames * 15;
    char label[96];
    snprintf(label, sizeof label, "idle blinks=%d dirty=%d/%d (%.1f%%) min_open=%.2f", blinks, dirty,
             frames, frames ? (100.0 * dirty / frames) : 0.0, min_open);
    check(label, frames == 1200 && blinks >= 1 && pct_ok);
}

static void test_state_for(void) {
    typedef struct {
        chef_ui_phase_t phase;
        int up, seen, user, response, audio, tool, interrupted;
        chef_face_state_t expect;
    } row_t;
    const row_t rows[] = {
        {CHEF_UI_PHASE_OFF, 0, 0, 0, 0, 0, 0, 0, CHEF_FACE_BOOT},
        {CHEF_UI_PHASE_OFF, 1, 0, 1, 1, 1, 1, 1, CHEF_FACE_BOOT},
        {CHEF_UI_PHASE_OFF, 0, 1, 0, 0, 0, 0, 0, CHEF_FACE_OFFLINE},
        {CHEF_UI_PHASE_OFF, 1, 1, 0, 0, 0, 0, 0, CHEF_FACE_OFFLINE},
        {CHEF_UI_PHASE_LISTENING, 1, 1, 1, 1, 1, 1, 1, CHEF_FACE_IDLE},
        {CHEF_UI_PHASE_LISTENING, 0, 1, 0, 0, 0, 0, 0, CHEF_FACE_OFFLINE},
        {CHEF_UI_PHASE_LISTENING, 1, 0, 0, 0, 0, 0, 0, CHEF_FACE_IDLE},
        {CHEF_UI_PHASE_CONNECTING, 1, 1, 0, 0, 0, 0, 0, CHEF_FACE_CONNECTING},
        {CHEF_UI_PHASE_CONNECTING, 0, 1, 0, 0, 0, 0, 0, CHEF_FACE_OFFLINE},
        {CHEF_UI_PHASE_IN_CALL, 1, 1, 0, 0, 0, 0, 0, CHEF_FACE_READY},
        {CHEF_UI_PHASE_IN_CALL, 1, 1, 1, 1, 1, 1, 0, CHEF_FACE_LISTENING},
        {CHEF_UI_PHASE_IN_CALL, 1, 1, 0, 1, 1, 1, 1, CHEF_FACE_LISTENING},
        {CHEF_UI_PHASE_IN_CALL, 1, 1, 0, 1, 1, 1, 0, CHEF_FACE_SPEAKING},
        {CHEF_UI_PHASE_IN_CALL, 1, 1, 0, 1, 0, 0, 0, CHEF_FACE_THINKING},
        {CHEF_UI_PHASE_IN_CALL, 1, 1, 0, 0, 0, 1, 0, CHEF_FACE_THINKING},
        {CHEF_UI_PHASE_IN_CALL, 0, 1, 1, 1, 1, 1, 1, CHEF_FACE_OFFLINE},
    };
    const char *names[] = {"boot", "offline", "idle", "connecting", "ready",
                           "listening", "thinking", "speaking", "goodbye", "error"};
    int ok = 1;
    for (size_t i = 0; i < sizeof rows / sizeof rows[0]; i++) {
        chef_ui_snapshot_t snap;
        memset(&snap, 0, sizeof snap);
        snap.phase = rows[i].phase;
        snap.network_up = rows[i].up;
        snap.network_seen = rows[i].seen;
        snap.user_speaking = rows[i].user;
        snap.response_active = rows[i].response;
        snap.audio_playing = rows[i].audio;
        snap.tool_pending = rows[i].tool;
        snap.interrupted = rows[i].interrupted;
        if (chef_face_state_for(&snap) != rows[i].expect) ok = 0;
    }
    for (int s = 0; s < CHEF_FACE_STATE_COUNT; s++) {
        if (strcmp(chef_face_state_name((chef_face_state_t)s), names[s]) != 0) ok = 0;
    }
    if (chef_face_state_name(CHEF_FACE_STATE_COUNT)[0] != '\0') ok = 0;
    check("state_for table", ok);
}

static void test_smooth(void) {
    int ok = 1;
    if (chef_face_smooth_level(42, 32767, 0) != 42) ok = 0;
    if (chef_face_smooth_level(200, 0, 5000) != 0) ok = 0;
    if (chef_face_smooth_level(180, 599, 4000) != 0) ok = 0;
    if (chef_face_smooth_level(0, 32767, 5000) != 255) ok = 0;
    if (chef_face_smooth_level(0, 40000, 5000) != 255) ok = 0;
    uint8_t attack = chef_face_smooth_level(0, 32767, 40);
    uint8_t release = chef_face_smooth_level(255, 0, 40);
    uint8_t attack_slow = chef_face_smooth_level(0, 32767, 160);
    uint8_t release_slow = chef_face_smooth_level(255, 0, 160);
    if (!(attack > 140 && attack < 190)) ok = 0;
    if (!(release > 170 && release < 230)) ok = 0;
    if (!((255 - release) + 40 < attack)) ok = 0;
    if (!(attack_slow > attack && release_slow < release && release_slow > 0)) ok = 0;
    uint8_t lo = chef_face_smooth_level(0, 2500, 4000);
    uint8_t mid = chef_face_smooth_level(0, 8642, 4000);
    uint8_t hi = chef_face_smooth_level(0, 32767, 4000);
    /* sqrt compression: a quarter of the range is still about half the level. */
    if (!(lo < mid && mid < hi && mid > 110 && mid < 160)) ok = 0;
    uint8_t quiet = chef_face_smooth_level(0, 2000, 80);
    uint8_t loud = chef_face_smooth_level(0, 20000, 80);
    if (!(loud > quiet)) ok = 0;
    char label[64];
    snprintf(label, sizeof label, "smooth_level attack=%u release=%u mid=%u", attack, release, mid);
    check(label, ok);
}

static int badge_circle_only(const chef_face_t *face) {
    enum { W = 48, H = 40 };
    uint16_t buf[W * H];
    for (int i = 0; i < W * H; i++) buf[i] = 0x0001;
    chef_rect_t b = chef_face_badge_rect();
    chef_rect_t clip = {(int16_t)(b.x - 4), (int16_t)(b.y - 4), W, H};
    chef_face_render_badge(face, &clip, buf);
    float cx = (float)b.x + (float)b.w * 0.5f;
    float cy = (float)b.y + (float)b.h * 0.5f;
    float limit = (CHEF_BADGE_R + 0.75f) * (CHEF_BADGE_R + 0.75f);
    int wrote = 0;
    int center_wrote = 0;
    for (int row = 0; row < H; row++) {
        for (int col = 0; col < W; col++) {
            int x = clip.x + col;
            int y = clip.y + row;
            float dx = ((float)x + 0.5f) - cx;
            float dy = ((float)y + 0.5f) - cy;
            int changed = buf[row * W + col] != 0x0001;
            if (changed) {
                wrote++;
                if (dx * dx + dy * dy > limit) return 0;
            }
            if (x == (int)cx && y == (int)cy && changed) center_wrote = 1;
        }
    }
    /* Corners of the badge rect are outside the circle and must stay put. */
    int corners[4][2] = {{b.x, b.y}, {b.x + b.w - 1, b.y}, {b.x, b.y + b.h - 1},
                         {b.x + b.w - 1, b.y + b.h - 1}};
    for (int i = 0; i < 4; i++) {
        int col = corners[i][0] - clip.x;
        int row = corners[i][1] - clip.y;
        if (buf[row * W + col] != 0x0001) return 0;
    }
    return wrote > 200 && center_wrote;
}

static void test_badge(void) {
    int ok = 1;
    chef_rect_t b = chef_face_badge_rect();
    if (b.x != 286 || b.y != 8 || b.w != 26 || b.h != 26) ok = 0;
    const chef_face_state_t states[] = {
        CHEF_FACE_IDLE, CHEF_FACE_READY, CHEF_FACE_LISTENING, CHEF_FACE_THINKING,
        CHEF_FACE_SPEAKING, CHEF_FACE_ERROR, CHEF_FACE_CONNECTING};
    for (size_t i = 0; i < sizeof states / sizeof states[0]; i++) {
        chef_face_t face;
        uint8_t level = states[i] == CHEF_FACE_SPEAKING ? 255 : 0;
        settle(&face, states[i], level, NULL);
        if (!badge_circle_only(&face)) ok = 0;
    }
    chef_face_t quiet;
    settle(&quiet, CHEF_FACE_SPEAKING, 0, NULL);
    if (!badge_circle_only(&quiet)) ok = 0;
    check("badge circle", ok);
}

static void test_speed(void) {
    static uint16_t buf[CHEF_LCD_W * CHEF_LCD_H];
    chef_face_t face;
    settle(&face, CHEF_FACE_LISTENING, 0, NULL);
    chef_rect_t dirty = chef_face_dirty_rect();
    enum { N = 30 };
    struct timespec a, b;
    clock_gettime(CLOCK_MONOTONIC, &a);
    uint32_t sum = 0;
    for (int i = 0; i < N; i++) {
        chef_face_render(&face, &dirty, buf);
        sum += buf[(i * 17) % (dirty.w * dirty.h)];
    }
    clock_gettime(CLOCK_MONOTONIC, &b);
    uint64_t us = (uint64_t)(b.tv_sec - a.tv_sec) * 1000000ull +
                  (uint64_t)(b.tv_nsec - a.tv_nsec) / 1000ull;
    uint64_t each = us / N;
    printf("host microseconds per full dirty-rect render: %llu\n", (unsigned long long)each);
    if (sum == 0xFFFFFFFFu) printf("checksum\n");
    check("render timing", each > 0);
}

static int blit_tile(uint16_t *grid, int gw, int tile, const uint16_t *frame) {
    int col = tile % 5;
    int row = tile / 5;
    int tx = col * (CHEF_LCD_W + 4);
    int ty = row * (CHEF_LCD_H + 4);
    for (int y = 0; y < CHEF_LCD_H; y++) {
        memcpy(grid + ((size_t)(ty + y) * (size_t)gw + (size_t)tx),
               frame + (size_t)y * CHEF_LCD_W, CHEF_LCD_W * sizeof(uint16_t));
    }
    return 1;
}

static int write_pngs(const char *dir, const uint16_t *settled) {
    static uint16_t frame[CHEF_LCD_W * CHEF_LCD_H];
    chef_rect_t screen = {0, 0, CHEF_LCD_W, CHEF_LCD_H};
    const int cols = 5, rows = 3, gap = 4;
    int gw = cols * CHEF_LCD_W + (cols - 1) * gap;
    int gh = rows * CHEF_LCD_H + (rows - 1) * gap;
    uint16_t *grid = calloc((size_t)gw * (size_t)gh, sizeof(uint16_t));
    if (!grid) return 0;
    int tile = 0;
    char path[512];
    int ok = 1;
    for (int s = 0; s < CHEF_FACE_STATE_COUNT; s++) {
        const uint16_t *src = settled + (size_t)s * CHEF_LCD_W * CHEF_LCD_H;
        blit_tile(grid, gw, tile++, src);
        snprintf(path, sizeof path, "%s/%s.png", dir, chef_face_state_name((chef_face_state_t)s));
        if (png_write_rgb565(path, src, CHEF_LCD_W, CHEF_LCD_H) != 0) ok = 0;
    }
    const uint8_t levels[3] = {0, 128, 255};
    for (int i = 0; i < 3; i++) {
        chef_face_t face;
        settle(&face, CHEF_FACE_SPEAKING, levels[i], NULL);
        chef_face_render(&face, &screen, frame);
        blit_tile(grid, gw, tile++, frame);
    }
    if (g_have_blink) {
        chef_face_render(&g_blink_pose, &screen, frame);
        blit_tile(grid, gw, tile++, frame);
    }
    snprintf(path, sizeof path, "%s/faces.png", dir);
    if (png_write_rgb565(path, grid, gw, gh) != 0) ok = 0;
    free(grid);
    return ok;
}

static int rects_overlap(chef_rect_t a, chef_rect_t b) {
    return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

static int rect_inside(chef_rect_t r, chef_rect_t d) {
    return r.w > 0 && r.h > 0 && r.x >= d.x && r.y >= d.y &&
           (int)r.x + r.w <= (int)d.x + d.w && (int)r.y + r.h <= (int)d.y + d.h;
}

static int in_rect(chef_rect_t r, int x, int y) {
    return x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h;
}

static void test_part_rects(void) {
    chef_rect_t dirty = chef_face_dirty_rect();
    chef_rect_t p[CHEF_FACE_PART_COUNT];
    int ok = 1;
    for (int i = 0; i < CHEF_FACE_PART_COUNT; i++) {
        p[i] = chef_face_part_rect((chef_face_part_t)i);
        if (!rect_inside(p[i], dirty)) ok = 0;
    }
    for (int i = 0; i < CHEF_FACE_PART_COUNT && ok; i++) {
        for (int j = i + 1; j < CHEF_FACE_PART_COUNT; j++)
            if (rects_overlap(p[i], p[j])) ok = 0;
    }
    if (p[CHEF_FACE_PART_MOUTH].w > 128 || p[CHEF_FACE_PART_MOUTH].h > 48) ok = 0;
    check("part rects", ok);
}

static uint32_t rng_next(uint32_t *s) {
    *s = *s * 1664525u + 1013904223u;
    return *s;
}

static void test_part_frames(void) {
    enum { N = CHEF_DIRTY_W * CHEF_DIRTY_H };
    static uint16_t buf_a[N];
    static uint16_t buf_b[N];
    chef_rect_t dirty = chef_face_dirty_rect();
    chef_rect_t parts[CHEF_FACE_PART_COUNT];
    for (int i = 0; i < CHEF_FACE_PART_COUNT; i++)
        parts[i] = chef_face_part_rect((chef_face_part_t)i);
    const char *msgs[] = {NULL, "no wifi", "error", "0123456789abcdefXXXX"};
    int hash_ok = 1;
    int gap_ok = 1;
    int noted = 0;
    for (int s0 = 0; s0 < CHEF_FACE_STATE_COUNT && (hash_ok || gap_ok); s0++) {
        chef_face_t face;
        memset(&face, 0, sizeof face);
        chef_face_reset(&face, 0);
        uint16_t *cur = buf_a;
        uint16_t *nxt = buf_b;
        chef_face_render(&face, &dirty, cur);
        uint32_t rng = 0xC0FFEEU ^ (uint32_t)(s0 * 97 + 1);
        uint32_t now = 0;
        chef_face_state_t st = (chef_face_state_t)s0;
        for (int step = 0; step < 200 && (hash_ok || gap_ok); step++) {
            uint32_t r = rng_next(&rng);
            uint32_t dt = 16u + (r % 105u);
            r = rng_next(&rng);
            uint8_t level = (uint8_t)(r & 255u);
            r = rng_next(&rng);
            if ((r % 17u) == 0u)
                st = (chef_face_state_t)(rng_next(&rng) % (uint32_t)CHEF_FACE_STATE_COUNT);
            r = rng_next(&rng);
            const char *msg = NULL;
            if (st == CHEF_FACE_OFFLINE || st == CHEF_FACE_ERROR)
                msg = msgs[r % 4u];
            now += dt;
            uint32_t prev[CHEF_FACE_PART_COUNT];
            memcpy(prev, face.part_hash, sizeof prev);
            chef_face_input_t in;
            in.state = st;
            in.now_ms = now;
            in.speech_level = level;
            in.message = msg;
            chef_face_update(&face, &in);
            chef_face_render(&face, &dirty, nxt);
            int changed_part[CHEF_FACE_PART_COUNT];
            for (int i = 0; i < CHEF_FACE_PART_COUNT; i++)
                changed_part[i] = prev[i] != face.part_hash[i];
            int mouth_empty = face.state == CHEF_FACE_BOOT || face.state == CHEF_FACE_OFFLINE ||
                              face.state == CHEF_FACE_ERROR;
            for (int y = 0; y < dirty.h && (hash_ok || gap_ok); y++) {
                for (int x = 0; x < dirty.w; x++) {
                    int sx = dirty.x + x;
                    int sy = dirty.y + y;
                    uint16_t a = cur[(size_t)y * dirty.w + (size_t)x];
                    uint16_t b = nxt[(size_t)y * dirty.w + (size_t)x];
                    int covered = 0;
                    int stable_diff = 0;
                    int inside = 0;
                    for (int i = 0; i < CHEF_FACE_PART_COUNT; i++) {
                        if (!in_rect(parts[i], sx, sy)) continue;
                        inside = 1;
                        if (changed_part[i]) covered = 1;
                        else if (a != b) stable_diff = 1;
                    }
                    if (!inside && (a != CHEF_COLOR_BG || b != CHEF_COLOR_BG)) {
                        gap_ok = 0;
                        if (!noted) {
                            printf("part gap at %d,%d step %d state %s\n", sx, sy, step,
                                   chef_face_state_name(face.state));
                            noted = 1;
                        }
                    }
                    if ((a != b && !covered) || stable_diff) {
                        hash_ok = 0;
                        if (!noted) {
                            printf("part hash at %d,%d step %d state %s parts %d%d%d\n", sx, sy, step,
                                   chef_face_state_name(face.state), changed_part[0], changed_part[1],
                                   changed_part[2]);
                            noted = 1;
                        }
                    }
                    if (mouth_empty && in_rect(parts[CHEF_FACE_PART_MOUTH], sx, sy) &&
                        b != CHEF_COLOR_BG) {
                        hash_ok = 0;
                        if (!noted) {
                            printf("mouth leak at %d,%d step %d state %s\n", sx, sy, step,
                                   chef_face_state_name(face.state));
                            noted = 1;
                        }
                    }
                    if (!hash_ok && !gap_ok) break;
                }
            }
            uint16_t *swap = cur;
            cur = nxt;
            nxt = swap;
        }
    }
    check("part hashes track pixels", hash_ok);
    check("part gaps stay background", gap_ok);
}

int main(int argc, char **argv) {
    const char *dir = argc > 1 ? argv[1] : ".";
    test_determinism();
    test_strips();
    size_t frame_n = (size_t)CHEF_FACE_STATE_COUNT * CHEF_LCD_W * CHEF_LCD_H;
    uint16_t *frames = malloc(frame_n * sizeof(uint16_t));
    if (!frames) {
        check("settled states differ", 0);
        return 1;
    }
    test_states_differ(frames);
    test_outside();
    test_mouth();
    test_idle();
    test_state_for();
    test_smooth();
    test_badge();
    test_speed();
    test_part_rects();
    test_part_frames();
    int png_ok = write_pngs(dir, frames);
    check("write pngs", png_ok);
    free(frames);
    return g_fails ? 1 : 0;
}
