/* Chef face renderer. Span fills only; a clip is a window onto the same
   screen-space geometry, so strips match a full-frame render. */

#include "chef_face.h"
#include "chef_face_config.h"
#include "chef_font.h"

#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

static const char *const k_state_name[CHEF_FACE_STATE_COUNT] = {
    "boot", "offline", "idle", "connecting", "ready",
    "listening", "thinking", "speaking", "goodbye", "error",
};

static int iround(float v) {
    return (int)floorf(v + 0.5f);
}

static float clampf(float v, float lo, float hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static float qstep(float v, float steps) {
    v = clampf(v, 0.f, 1.f);
    return (float)iround(v * steps) / steps;
}

static uint32_t mix(uint32_t h, uint32_t v) {
    h ^= v + 0x9E3779B9u + (h << 6) + (h >> 2);
    return h;
}

static uint32_t pose_hash(const chef_face_t *f) {
    uintptr_t mp = (uintptr_t)f->message;
    uint32_t h = 2166136261u;
    h = mix(h, (uint32_t)f->state);
    h = mix(h, (uint32_t)iround(f->eye_open * 64.f));
    h = mix(h, (uint32_t)iround(f->eye_w));
    h = mix(h, (uint32_t)iround(f->eye_h));
    h = mix(h, (uint32_t)iround(f->gaze_x));
    h = mix(h, (uint32_t)iround(f->gaze_y));
    h = mix(h, (uint32_t)iround(f->mouth_open * 32.f));
    h = mix(h, (uint32_t)iround(f->mouth_w));
    h = mix(h, (uint32_t)iround(f->accent * 16.f));
    h = mix(h, f->dots);
    h = mix(h, (uint32_t)mp);
    h = mix(h, (uint32_t)((mp >> 16) >> 16));
    return h;
}

static uint32_t hash_ptr(uint32_t h, const char *message) {
    uintptr_t mp = (uintptr_t)message;
    h = mix(h, (uint32_t)mp);
    h = mix(h, (uint32_t)((mp >> 16) >> 16));
    return h;
}

/* Each part hashes only the fields that can change pixels inside its rect. */
static uint32_t hash_eyes(const chef_face_t *f) {
    uint32_t h = 2166136261u;
    h = mix(h, (uint32_t)f->state);
    h = mix(h, (uint32_t)iround(f->eye_open * 64.f));
    h = mix(h, (uint32_t)iround(f->eye_w));
    h = mix(h, (uint32_t)iround(f->eye_h));
    h = mix(h, (uint32_t)iround(f->gaze_x));
    h = mix(h, (uint32_t)iround(f->gaze_y));
    return h;
}

static uint32_t hash_mouth(const chef_face_t *f) {
    uint32_t h = 2166136261u;
    h = mix(h, (uint32_t)f->state);
    h = mix(h, (uint32_t)iround(f->mouth_open * 32.f));
    h = mix(h, (uint32_t)iround(f->mouth_w));
    return h;
}

static uint32_t hash_label(const chef_face_t *f) {
    uint32_t h = 2166136261u;
    h = mix(h, (uint32_t)f->state);
    if (f->state == CHEF_FACE_BOOT || f->state == CHEF_FACE_CONNECTING ||
        f->state == CHEF_FACE_LISTENING)
        h = mix(h, (uint32_t)iround(f->accent * 16.f));
    if (f->state == CHEF_FACE_THINKING)
        h = mix(h, f->dots);
    if (f->state == CHEF_FACE_OFFLINE || f->state == CHEF_FACE_ERROR)
        h = hash_ptr(h, f->message);
    return h;
}

static void store_hashes(chef_face_t *f) {
    f->part_hash[CHEF_FACE_PART_EYES] = hash_eyes(f);
    f->part_hash[CHEF_FACE_PART_MOUTH] = hash_mouth(f);
    f->part_hash[CHEF_FACE_PART_LABEL] = hash_label(f);
    f->pose_hash = pose_hash(f);
}

static void quantize(chef_face_t *f) {
    f->eye_open = qstep(f->eye_open, 64.f);
    f->eye_w = (float)iround(clampf(f->eye_w, 8.f, 70.f));
    f->eye_h = (float)iround(clampf(f->eye_h, 8.f, 90.f));
    f->gaze_x = (float)iround(clampf(f->gaze_x, -10.f, 10.f));
    f->gaze_y = (float)iround(clampf(f->gaze_y, -10.f, 10.f));
    f->mouth_open = qstep(f->mouth_open, 32.f);
    f->mouth_w = (float)iround(clampf(f->mouth_w, 8.f, 64.f));
    f->accent = qstep(f->accent, 16.f);
}

static void ease(float *v, float target, uint32_t dt) {
    if (dt == 0u) return;
    float a = 1.f - expf(-(float)dt / CHEF_TAU_MS);
    *v += (target - *v) * a;
    if (fabsf(*v - target) < 0.20f) *v = target;
}

static uint32_t bh(uint32_t i, uint32_t salt) {
    uint32_t x = (i + 1u) * 0x9E3779B9u ^ salt;
    x ^= x >> 16;
    x *= 0x7FEB352Du;
    x ^= x >> 15;
    return x;
}

/* Blink i starts at 2000+i*4500 plus a hash jitter in [-750, 750], so the
   gap to the next blink is always inside 3..6 s. */
static uint32_t blink_start(uint32_t i) {
    int32_t j = (int32_t)(bh(i, 0xB11Cu) % 1501u) - 750;
    int32_t t = 2000 + (int32_t)i * 4500 + j;
    return t > 0 ? (uint32_t)t : 0u;
}

static float blink_closed(uint32_t now) {
    uint32_t approx = now / 4500u;
    uint32_t begin = approx > 3u ? approx - 3u : 0u;
    for (uint32_t i = begin; i <= approx + 3u; i++) {
        uint32_t s = blink_start(i);
        if (now < s || now - s >= CHEF_BLINK_MS) continue;
        float u = (float)(now - s) / (float)CHEF_BLINK_MS;
        return sinf(u * 3.14159265f);
    }
    return 0.f;
}

static float exp_ease(float u) {
    if (u <= 0.f) return 0.f;
    if (u >= 1.f) return 1.f;
    const float k = 4.f;
    return (1.f - expf(-k * u)) / (1.f - expf(-k));
}

/* Glance gaps land in 9..14 s. The offset itself eases over 200 ms. */
static uint32_t glance_start(uint32_t i) {
    int32_t j = (int32_t)(bh(i, 0x6A1Cu) % 5001u) - 2500;
    int32_t t = 4000 + (int32_t)i * 11500 + j;
    return t > 0 ? (uint32_t)t : 0u;
}

static void glance_at(uint32_t now, float *gx, float *gy) {
    *gx = 0.f;
    *gy = 0.f;
    uint32_t approx = now / 11500u;
    uint32_t begin = approx > 3u ? approx - 3u : 0u;
    uint32_t total = CHEF_GLANCE_OUT_MS + CHEF_GLANCE_HOLD_MS + CHEF_GLANCE_OUT_MS;
    for (uint32_t i = begin; i <= approx + 3u; i++) {
        uint32_t s = glance_start(i);
        if (now < s || now - s >= total) continue;
        uint32_t dt = now - s;
        float phase;
        if (dt < CHEF_GLANCE_OUT_MS)
            phase = exp_ease((float)dt / (float)CHEF_GLANCE_OUT_MS);
        else if (dt < CHEF_GLANCE_OUT_MS + CHEF_GLANCE_HOLD_MS)
            phase = 1.f;
        else {
            uint32_t back = dt - CHEF_GLANCE_OUT_MS - CHEF_GLANCE_HOLD_MS;
            phase = 1.f - exp_ease((float)back / (float)CHEF_GLANCE_OUT_MS);
        }
        uint32_t h = bh(i, 0x0A7Eu);
        *gx = ((h & 1u) ? CHEF_GLANCE_PX : -CHEF_GLANCE_PX) * phase;
        *gy = (h & 2u) ? -4.f * phase : 0.f;
        return;
    }
}

static float pulse(uint32_t now) {
    float u = (float)(now % 1000u) / 1000.f;
    return 0.5f + 0.5f * sinf(u * 6.2831853f);
}

static void pose_targets(chef_face_state_t st, uint32_t now, uint8_t level,
                         float *open, float *ew, float *eh, float *gx, float *gy,
                         float *mo, float *mw, float *ac) {
    *open = 1.f;
    *ew = CHEF_EYE_W;
    *eh = CHEF_EYE_H;
    *gx = 0.f;
    *gy = 0.f;
    *mo = 0.f;
    *mw = CHEF_MOUTH_W;
    *ac = 0.f;
    float p = pulse(now);
    switch (st) {
    case CHEF_FACE_BOOT:
        *open = 0.f;
        *ac = p;
        break;
    case CHEF_FACE_OFFLINE:
        *open = CHEF_OFFLINE_OPEN;
        break;
    case CHEF_FACE_IDLE: {
        float glx, gly;
        glance_at(now, &glx, &gly);
        *open = 1.f - blink_closed(now);
        *gx = glx;
        *gy = gly;
        break;
    }
    case CHEF_FACE_CONNECTING:
        *ew = CHEF_EYE_W * CHEF_CONN_SCALE;
        *eh = CHEF_EYE_H * CHEF_CONN_SCALE;
        *ac = p;
        break;
    case CHEF_FACE_READY:
        *ac = 1.f;
        break;
    case CHEF_FACE_LISTENING:
        *ew = CHEF_EYE_W * CHEF_LISTEN_SX;
        *eh = CHEF_EYE_H * CHEF_LISTEN_SY;
        *ac = 0.55f + 0.45f * p;
        break;
    case CHEF_FACE_THINKING:
        *gx = CHEF_THINK_GX;
        *gy = CHEF_THINK_GY;
        break;
    case CHEF_FACE_SPEAKING: {
        float lv = (float)level / 255.f;
        *mo = lv;
        *mw = CHEF_MOUTH_W + lv * (CHEF_MOUTH_W_MAX - CHEF_MOUTH_W);
        *ac = 0.35f + 0.65f * lv;
        break;
    }
    case CHEF_FACE_GOODBYE:
        break;
    case CHEF_FACE_ERROR:
        *open = CHEF_ERROR_OPEN;
        *ac = 1.f;
        break;
    default:
        break;
    }
}

void chef_face_reset(chef_face_t *face, uint32_t now_ms) {
    if (!face) return;
    memset(face, 0, sizeof(*face));
    face->state = CHEF_FACE_IDLE;
    face->state_since_ms = now_ms;
    face->last_ms = now_ms;
    face->eye_open = 1.f;
    face->eye_w = CHEF_EYE_W;
    face->eye_h = CHEF_EYE_H;
    face->mouth_w = CHEF_MOUTH_W;
    store_hashes(face);
}

chef_face_state_t chef_face_state_for(const chef_ui_snapshot_t *snap) {
    if (!snap) return CHEF_FACE_BOOT;
    if (snap->phase == CHEF_UI_PHASE_OFF)
        return snap->network_seen ? CHEF_FACE_OFFLINE : CHEF_FACE_BOOT;
    if (!snap->network_up) return CHEF_FACE_OFFLINE;
    if (snap->phase == CHEF_UI_PHASE_LISTENING) return CHEF_FACE_IDLE;
    if (snap->phase == CHEF_UI_PHASE_CONNECTING) return CHEF_FACE_CONNECTING;
    if (snap->interrupted || snap->user_speaking) return CHEF_FACE_LISTENING;
    if (snap->audio_playing) return CHEF_FACE_SPEAKING;
    if (snap->tool_pending || snap->response_active) return CHEF_FACE_THINKING;
    return CHEF_FACE_READY;
}

bool chef_face_update(chef_face_t *face, const chef_face_input_t *in) {
    if (!face || !in) return false;
    bool snap = false;
    if (face->eye_w < 1.f) {
        chef_face_reset(face, in->now_ms);
        snap = true;
    }
    uint32_t now = in->now_ms;
    uint32_t dt = now - face->last_ms;
    if (dt > CHEF_SNAP_MS) snap = true;
    face->last_ms = now;

    if (in->state != face->state) {
        face->state = in->state;
        face->state_since_ms = now;
        if (in->state != CHEF_FACE_SPEAKING) face->mouth_open = 0.f;
    }
    face->message = in->message;

    float open, ew, eh, gx, gy, mo, mw, ac;
    pose_targets(face->state, now, in->speech_level, &open, &ew, &eh, &gx, &gy, &mo, &mw, &ac);
    if (snap) {
        face->eye_open = open;
        face->eye_w = ew;
        face->eye_h = eh;
        face->gaze_x = gx;
        face->gaze_y = gy;
        face->mouth_open = mo;
        face->mouth_w = mw;
    } else if (face->state == CHEF_FACE_IDLE) {
        face->eye_open = open;
        face->gaze_x = gx;
        face->gaze_y = gy;
        ease(&face->eye_w, ew, dt);
        ease(&face->eye_h, eh, dt);
        ease(&face->mouth_w, mw, dt);
    } else {
        ease(&face->eye_open, open, dt);
        ease(&face->eye_w, ew, dt);
        ease(&face->eye_h, eh, dt);
        ease(&face->gaze_x, gx, dt);
        ease(&face->gaze_y, gy, dt);
        ease(&face->mouth_w, mw, dt);
        if (face->state == CHEF_FACE_SPEAKING) ease(&face->mouth_open, mo, dt);
    }
    /* Leaving speech closes the mouth on this frame (barge-in). */
    if (face->state != CHEF_FACE_SPEAKING) face->mouth_open = 0.f;
    face->accent = ac;
    if (face->state == CHEF_FACE_THINKING)
        face->dots = (uint8_t)(((now - face->state_since_ms) / 220u) % 3u);
    else
        face->dots = 0;
    quantize(face);
    uint32_t prev = face->pose_hash;
    store_hashes(face);
    return face->pose_hash != prev;
}

const char *chef_face_state_name(chef_face_state_t state) {
    if ((unsigned)state >= CHEF_FACE_STATE_COUNT) return "";
    return k_state_name[state];
}

uint8_t chef_face_smooth_level(uint8_t prev, uint16_t peak, uint32_t dt_ms) {
    float target = 0.f;
    if (peak >= CHEF_LEVEL_SILENCE) {
        float x = ((float)peak - (float)CHEF_LEVEL_SILENCE) /
                  (CHEF_LEVEL_FULL - (float)CHEF_LEVEL_SILENCE);
        if (x > 1.f) x = 1.f;
        target = sqrtf(x) * 255.f;
    }
    float a = 0.f;
    if (dt_ms > 0u) {
        float tau = (target > (float)prev) ? CHEF_LEVEL_ATTACK_MS : CHEF_LEVEL_RELEASE_MS;
        a = 1.f - expf(-(float)dt_ms / tau);
        if (a > 1.f) a = 1.f;
    }
    float v = (float)prev + (target - (float)prev) * a;
    v = clampf(v, 0.f, 255.f);
    return (uint8_t)floorf(v + 0.5f);
}

chef_rect_t chef_face_dirty_rect(void) {
    chef_rect_t r;
    r.x = CHEF_DIRTY_X;
    r.y = CHEF_DIRTY_Y;
    r.w = CHEF_DIRTY_W;
    r.h = CHEF_DIRTY_H;
    return r;
}

chef_rect_t chef_face_part_rect(chef_face_part_t part) {
    chef_rect_t r = {0, 0, 0, 0};
    switch (part) {
    case CHEF_FACE_PART_EYES:
        r.x = CHEF_PART_EYES_X;
        r.y = CHEF_PART_EYES_Y;
        r.w = CHEF_PART_EYES_W;
        r.h = CHEF_PART_EYES_H;
        break;
    case CHEF_FACE_PART_MOUTH:
        r.x = CHEF_PART_MOUTH_X;
        r.y = CHEF_PART_MOUTH_Y;
        r.w = CHEF_PART_MOUTH_W;
        r.h = CHEF_PART_MOUTH_H;
        break;
    case CHEF_FACE_PART_LABEL:
        r.x = CHEF_PART_LABEL_X;
        r.y = CHEF_PART_LABEL_Y;
        r.w = CHEF_PART_LABEL_W;
        r.h = CHEF_PART_LABEL_H;
        break;
    default:
        break;
    }
    return r;
}

chef_rect_t chef_face_badge_rect(void) {
    chef_rect_t r;
    r.x = CHEF_BADGE_X;
    r.y = CHEF_BADGE_Y;
    r.w = CHEF_BADGE_W;
    r.h = CHEF_BADGE_H;
    return r;
}

/* --- scanline spans ----------------------------------------------------- */

typedef struct {
    int x0, x1;
} span_t;

typedef struct {
    int n;
    span_t s[6];
} spans_t;

static void span_add(spans_t *o, int x0, int x1) {
    if (x1 <= x0 || o->n >= 6) return;
    o->s[o->n].x0 = x0;
    o->s[o->n].x1 = x1;
    o->n++;
}

static void cov_to_span(float left, float right, int *x0, int *x1) {
    if (!(right > left)) {
        *x0 = *x1 = 0;
        return;
    }
    *x0 = (int)ceilf(left - 0.5f);
    *x1 = (int)floorf(right - 0.5f) + 1;
    if (*x1 < *x0) *x1 = *x0;
}

static int disk_edges(float cx, float cy, float r, int y, float *left, float *right) {
    if (r <= 0.f) return 0;
    float dy = ((float)y + 0.5f) - cy;
    float d2 = r * r - dy * dy;
    if (d2 <= 0.f) return 0;
    float s = sqrtf(d2);
    *left = cx - s;
    *right = cx + s;
    return 1;
}

static void fill_span(uint16_t *line, int clip_x, int clip_w, int x0, int x1, uint16_t color) {
    if (x0 < clip_x) x0 = clip_x;
    if (x1 > clip_x + clip_w) x1 = clip_x + clip_w;
    if (x0 >= x1) return;
    uint16_t *p = line + (x0 - clip_x);
    for (int n = x1 - x0; n > 0; n--) *p++ = color;
}

static void fill_dirty(uint16_t *line, int clip_x, int clip_w, int x0, int x1, uint16_t color) {
    if (x0 < CHEF_DIRTY_X) x0 = CHEF_DIRTY_X;
    if (x1 > CHEF_DIRTY_X + CHEF_DIRTY_W) x1 = CHEF_DIRTY_X + CHEF_DIRTY_W;
    fill_span(line, clip_x, clip_w, x0, x1, color);
}

static void fill_spans(uint16_t *line, int clip_x, int clip_w, const spans_t *o, uint16_t color) {
    for (int i = 0; i < o->n; i++)
        fill_dirty(line, clip_x, clip_w, o->s[i].x0, o->s[i].x1, color);
}

static void rrect_span(float cx, float cy, float w, float h, float rad, int y, int *x0, int *x1) {
    *x0 = *x1 = 0;
    if (w <= 0.5f || h <= 0.5f) return;
    if (rad < 0.f) rad = 0.f;
    float maxr = 0.5f * ((w < h) ? w : h);
    if (rad > maxr) rad = maxr;
    float top = cy - 0.5f * h;
    float bot = cy + 0.5f * h;
    float py = (float)y + 0.5f;
    if (py < top || py > bot) return;
    float inset = 0.f;
    if (py < top + rad) {
        float dy = (top + rad) - py;
        float inside = rad * rad - dy * dy;
        if (inside <= 0.f) return;
        inset = rad - sqrtf(inside);
    } else if (py > bot - rad) {
        float dy = py - (bot - rad);
        float inside = rad * rad - dy * dy;
        if (inside <= 0.f) return;
        inset = rad - sqrtf(inside);
    }
    cov_to_span(cx - 0.5f * w + inset, cx + 0.5f * w - inset, x0, x1);
}

static void paint_rrect(float cx, float cy, float w, float h, float rad, int y,
                        uint16_t *line, int clip_x, int clip_w, uint16_t color) {
    int x0, x1;
    rrect_span(cx, cy, w, h, rad, y, &x0, &x1);
    fill_dirty(line, clip_x, clip_w, x0, x1, color);
}

static void paint_disk(float cx, float cy, float r, int y, uint16_t *line, int clip_x, int clip_w,
                       uint16_t color) {
    float left, right;
    if (!disk_edges(cx, cy, r, y, &left, &right)) return;
    int x0, x1;
    cov_to_span(left, right, &x0, &x1);
    fill_dirty(line, clip_x, clip_w, x0, x1, color);
}

/* half: 0 full ring, 1 upper, 2 lower, 3 left/right arcs (drop the middle). */
static void ring_spans(float cx, float cy, float ro, float ri, int y, int half, spans_t *o) {
    float py = (float)y + 0.5f;
    if (half == 1 && py > cy) return;
    if (half == 2 && py < cy) return;
    float ol, orr;
    if (!disk_edges(cx, cy, ro, y, &ol, &orr)) return;
    int x0, x1, i0 = 0, i1 = 0, has = 0;
    cov_to_span(ol, orr, &x0, &x1);
    if (ri > 0.4f) {
        float il, ir;
        if (disk_edges(cx, cy, ri, y, &il, &ir)) {
            cov_to_span(il, ir, &i0, &i1);
            has = 1;
        }
    }
    spans_t tmp;
    tmp.n = 0;
    if (!has) span_add(&tmp, x0, x1);
    else {
        span_add(&tmp, x0, i0);
        span_add(&tmp, i1, x1);
    }
    if (half == 3) {
        float lim = fabsf(py - cy);
        int rlo = (int)floorf(cx - lim - 0.5f) + 1;
        int rhi = (int)ceilf(cx + lim - 0.5f);
        spans_t cut;
        cut.n = 0;
        for (int i = 0; i < tmp.n; i++) {
            int a = tmp.s[i].x0;
            int b = tmp.s[i].x1;
            int left_end = rlo < b ? rlo : b;
            if (left_end > a) span_add(&cut, a, left_end);
            int right_beg = rhi > a ? rhi : a;
            if (b > right_beg) span_add(&cut, right_beg, b);
        }
        tmp = cut;
    }
    for (int i = 0; i < tmp.n; i++) span_add(o, tmp.s[i].x0, tmp.s[i].x1);
}

static void paint_ring(float cx, float cy, float ro, float ri, int y, int half,
                       uint16_t *line, int clip_x, int clip_w, uint16_t color) {
    spans_t o;
    o.n = 0;
    ring_spans(cx, cy, ro, ri, y, half, &o);
    fill_spans(line, clip_x, clip_w, &o, color);
}

static void paint_capsule(float ax, float ay, float bx, float by, float r, int y,
                          uint16_t *line, int clip_x, int clip_w, uint16_t color) {
    float py = (float)y + 0.5f;
    float miny = (ay < by ? ay : by) - r - 2.f;
    float maxy = (ay > by ? ay : by) + r + 2.f;
    if (py < miny || py > maxy) return;
    spans_t o;
    o.n = 0;
    float left, right;
    if (disk_edges(ax, ay, r, y, &left, &right)) {
        int x0, x1;
        cov_to_span(left, right, &x0, &x1);
        span_add(&o, x0, x1);
    }
    if (disk_edges(bx, by, r, y, &left, &right)) {
        int x0, x1;
        cov_to_span(left, right, &x0, &x1);
        span_add(&o, x0, x1);
    }
    float dx = bx - ax;
    float dy = by - ay;
    float len2 = dx * dx + dy * dy;
    if (len2 > 0.01f) {
        float len = sqrtf(len2);
        float rhs = r * len;
        float base = (py - ay) * dx;
        float xs0, xs1;
        if (fabsf(dy) < 0.001f) {
            xs0 = -400.f;
            xs1 = 800.f;
            if (fabsf(py - ay) > r) {
                xs0 = 1.f;
                xs1 = 0.f;
            }
        } else {
            float xa = ax + (base - rhs) / dy;
            float xb = ax + (base + rhs) / dy;
            xs0 = xa < xb ? xa : xb;
            xs1 = xa < xb ? xb : xa;
        }
        float pad = 1.5f * len;
        float p0 = -(py - ay) * dy - pad;
        float p1 = -(py - ay) * dy + len2 + pad;
        float xp0, xp1;
        if (fabsf(dx) < 0.001f) {
            float tnum = (py - ay) * dy;
            xp0 = -400.f;
            xp1 = 800.f;
            if (tnum < -pad || tnum > len2 + pad) {
                xp0 = 1.f;
                xp1 = 0.f;
            }
        } else {
            float xa = ax + p0 / dx;
            float xb = ax + p1 / dx;
            xp0 = xa < xb ? xa : xb;
            xp1 = xa < xb ? xb : xa;
        }
        float lo = xs0 > xp0 ? xs0 : xp0;
        float hi = xs1 < xp1 ? xs1 : xp1;
        float box0 = (ax < bx ? ax : bx) - r - 2.f;
        float box1 = (ax > bx ? ax : bx) + r + 2.f;
        if (lo < box0) lo = box0;
        if (hi > box1) hi = box1;
        if (hi > lo) {
            int x0, x1;
            cov_to_span(lo, hi, &x0, &x1);
            span_add(&o, x0, x1);
        }
    }
    fill_spans(line, clip_x, clip_w, &o, color);
}

static void paint_text(const char *msg, int y, uint16_t *line, int clip_x, int clip_w) {
    if (!msg || !msg[0]) return;
    int rel = y - CHEF_TEXT_Y;
    if (rel < 0 || rel >= 8 * CHEF_TEXT_SCALE) return;
    int grow = rel / CHEF_TEXT_SCALE;
    int n = 0;
    while (msg[n] && n < CHEF_TEXT_MAX) n++;
    int origin = (CHEF_LCD_W - n * 8 * CHEF_TEXT_SCALE) / 2;
    for (int i = 0; i < n; i++) {
        unsigned char ch = (unsigned char)msg[i];
        if (ch < 0x20u || ch > 0x7Eu) ch = '?';
        uint8_t bits = chef_font_8x8[ch - 0x20u][grow];
        int run = -1;
        int base = origin + i * 8 * CHEF_TEXT_SCALE;
        for (int col = 0; col <= 8; col++) {
            int on = col < 8 && (bits & (1u << col)) != 0;
            if (on && run < 0) run = col;
            if (!on && run >= 0) {
                fill_dirty(line, clip_x, clip_w, base + run * CHEF_TEXT_SCALE,
                           base + col * CHEF_TEXT_SCALE, CHEF_COLOR_TEXT);
                run = -1;
            }
        }
    }
}

static void paint_eyes(const chef_face_t *face, int y, uint16_t *line, int clip_x, int clip_w) {
    float cy = CHEF_EYE_Y + face->gaze_y;
    float xs[2] = {CHEF_EYE_LX, CHEF_EYE_RX};
    for (int i = 0; i < 2; i++) {
        float cx = xs[i] + face->gaze_x;
        if (face->state == CHEF_FACE_GOODBYE) {
            float ro = face->eye_w * 0.56f;
            paint_ring(cx, cy + 12.f, ro, ro - 9.f, y, 1, line, clip_x, clip_w, CHEF_COLOR_EYE);
            continue;
        }
        float h = CHEF_EYE_SHUT + (face->eye_h - CHEF_EYE_SHUT) * face->eye_open;
        uint16_t col = (face->state == CHEF_FACE_OFFLINE) ? CHEF_COLOR_DIM : CHEF_COLOR_EYE;
        paint_rrect(cx, cy, face->eye_w, h, CHEF_EYE_RAD, y, line, clip_x, clip_w, col);
    }
}

static void paint_mouth(const chef_face_t *face, int y, uint16_t *line, int clip_x, int clip_w) {
    if (face->state == CHEF_FACE_BOOT || face->state == CHEF_FACE_OFFLINE ||
        face->state == CHEF_FACE_ERROR)
        return;
    if (face->state == CHEF_FACE_GOODBYE) {
        paint_ring(160.f, 166.f, 18.f, 12.f, y, 2, line, clip_x, clip_w, CHEF_COLOR_EYE);
        return;
    }
    float mh = CHEF_MOUTH_H + face->mouth_open * (CHEF_MOUTH_H_MAX - CHEF_MOUTH_H);
    float mw = face->mouth_w;
    float rad = mh * 0.5f;
    if (rad > CHEF_MOUTH_RAD) rad = CHEF_MOUTH_RAD;
    paint_rrect(160.f, CHEF_MOUTH_Y, mw, mh, rad, y, line, clip_x, clip_w, CHEF_COLOR_EYE);
    if (mh >= 16.f && mw >= 20.f) {
        float ir = rad - 3.f;
        if (ir < 2.f) ir = 2.f;
        paint_rrect(160.f, CHEF_MOUTH_Y, mw - 8.f, mh - 8.f, ir, y, line, clip_x, clip_w,
                    CHEF_COLOR_CAVITY);
    }
}

static void paint_wifi(int y, uint16_t *line, int clip_x, int clip_w) {
    float cx = 160.f;
    float cy = CHEF_WIFI_Y;
    const float rad[3] = {5.f, 8.f, 11.f};
    for (int i = 0; i < 3; i++)
        paint_ring(cx, cy, rad[i], rad[i] - 2.2f, y, 1, line, clip_x, clip_w, CHEF_COLOR_ICON);
    paint_disk(cx, cy, 2.4f, y, line, clip_x, clip_w, CHEF_COLOR_ICON);
    paint_capsule(cx - 10.f, cy - 7.f, cx + 10.f, cy + 6.f, 1.4f, y, line, clip_x, clip_w,
                  CHEF_COLOR_ACCENT);
}

static void paint_mark(const chef_face_t *face, int y, uint16_t *line, int clip_x, int clip_w) {
    float cx = 160.f;
    switch (face->state) {
    case CHEF_FACE_BOOT:
        paint_disk(cx, CHEF_BOOT_Y, 3.f + face->accent * 5.f, y, line, clip_x, clip_w,
                   CHEF_COLOR_ACCENT);
        break;
    case CHEF_FACE_OFFLINE:
        paint_wifi(y, line, clip_x, clip_w);
        paint_text(face->message, y, line, clip_x, clip_w);
        break;
    case CHEF_FACE_CONNECTING: {
        float ro = 8.f + face->accent * 8.f;
        paint_ring(cx, CHEF_MARK_Y, ro, ro - 3.f, y, 0, line, clip_x, clip_w, CHEF_COLOR_ACCENT);
        break;
    }
    case CHEF_FACE_READY:
        paint_disk(cx, CHEF_MARK_Y, CHEF_READY_R, y, line, clip_x, clip_w, CHEF_COLOR_ACCENT);
        break;
    case CHEF_FACE_LISTENING: {
        float wob = (face->accent - 0.55f) * 4.f;
        if (wob < 0.f) wob = 0.f;
        float r1 = 10.f + wob;
        float r2 = 15.f + wob;
        paint_ring(cx, CHEF_WAVE_Y, r1, r1 - 2.2f, y, 3, line, clip_x, clip_w, CHEF_COLOR_ACCENT);
        paint_ring(cx, CHEF_WAVE_Y, r2, r2 - 2.2f, y, 3, line, clip_x, clip_w, CHEF_COLOR_ACCENT);
        paint_disk(cx, CHEF_WAVE_Y, 4.f, y, line, clip_x, clip_w, CHEF_COLOR_ACCENT);
        break;
    }
    case CHEF_FACE_THINKING:
        for (int i = 0; i < 3; i++) {
            uint16_t col = ((uint8_t)i == face->dots) ? CHEF_COLOR_ACCENT : CHEF_COLOR_DIMAC;
            paint_disk(cx + (float)(i - 1) * 20.f, CHEF_MARK_Y, 5.f, y, line, clip_x, clip_w, col);
        }
        break;
    case CHEF_FACE_ERROR:
        paint_disk(cx, CHEF_ERROR_Y, CHEF_ERROR_R, y, line, clip_x, clip_w, CHEF_COLOR_ACCENT);
        paint_rrect(cx, CHEF_ERROR_Y - 1.2f, 3.f, 9.f, 1.4f, y, line, clip_x, clip_w, CHEF_COLOR_EYE);
        paint_disk(cx, CHEF_ERROR_Y + 5.5f, 1.6f, y, line, clip_x, clip_w, CHEF_COLOR_EYE);
        paint_text(face->message, y, line, clip_x, clip_w);
        break;
    default:
        break;
    }
}

static int rect_hits_clip(chef_rect_t r, int x, int y, int w, int h) {
    if (r.w <= 0 || r.h <= 0 || w <= 0 || h <= 0) return 0;
    return x < (int)r.x + r.w && x + w > (int)r.x && y < (int)r.y + r.h && y + h > (int)r.y;
}

static int row_in_rect(int y, chef_rect_t r) {
    return y >= (int)r.y && y < (int)r.y + r.h;
}

void chef_face_render(const chef_face_t *face, const chef_rect_t *clip, uint16_t *buf) {
    if (!face || !clip || !buf || clip->w <= 0 || clip->h <= 0) return;
    int clip_x = clip->x;
    int clip_y = clip->y;
    int cw = clip->w;
    int ch = clip->h;
    int y1 = CHEF_DIRTY_Y + CHEF_DIRTY_H;
    chef_rect_t eyes_r = chef_face_part_rect(CHEF_FACE_PART_EYES);
    chef_rect_t mouth_r = chef_face_part_rect(CHEF_FACE_PART_MOUTH);
    chef_rect_t label_r = chef_face_part_rect(CHEF_FACE_PART_LABEL);
    int do_eyes = rect_hits_clip(eyes_r, clip_x, clip_y, cw, ch);
    int do_mouth = rect_hits_clip(mouth_r, clip_x, clip_y, cw, ch);
    int do_label = rect_hits_clip(label_r, clip_x, clip_y, cw, ch);
    for (int row = 0; row < ch; row++) {
        int y = clip_y + row;
        uint16_t *line = buf + (size_t)row * (size_t)cw;
        for (int i = 0; i < cw; i++) line[i] = CHEF_COLOR_BG;
        if (y < CHEF_DIRTY_Y || y >= y1 || y < 0 || y >= CHEF_LCD_H) continue;
        if (do_eyes && row_in_rect(y, eyes_r)) paint_eyes(face, y, line, clip_x, cw);
        if (do_mouth && row_in_rect(y, mouth_r)) paint_mouth(face, y, line, clip_x, cw);
        if (do_label && row_in_rect(y, label_r)) paint_mark(face, y, line, clip_x, cw);
    }
}

static uint16_t mix_rgb(unsigned r0, unsigned g0, unsigned b0, unsigned r1, unsigned g1,
                        unsigned b1, float t) {
    t = clampf(t, 0.f, 1.f);
    unsigned r = (unsigned)((float)r0 + ((float)r1 - (float)r0) * t + 0.5f);
    unsigned g = (unsigned)((float)g0 + ((float)g1 - (float)g0) * t + 0.5f);
    unsigned b = (unsigned)((float)b0 + ((float)b1 - (float)b0) * t + 0.5f);
    return CHEF_RGB565(r, g, b);
}

void chef_face_render_badge(const chef_face_t *face, const chef_rect_t *clip, uint16_t *buf) {
    if (!face || !clip || !buf || clip->w <= 0 || clip->h <= 0) return;
    chef_rect_t b = chef_face_badge_rect();
    float cx = (float)b.x + (float)b.w * 0.5f;
    float cy = (float)b.y + (float)b.h * 0.5f;
    float inner = CHEF_BADGE_R - 3.5f;
    uint16_t fill = CHEF_COLOR_BADGE;
    float k = clampf(face->mouth_open, 0.f, 1.f);
    switch (face->state) {
    case CHEF_FACE_SPEAKING:
        inner = 3.5f + k * 6.5f;
        fill = mix_rgb(80, 36, 18, 255, 138, 61, 0.35f + 0.65f * k);
        break;
    case CHEF_FACE_LISTENING:
    case CHEF_FACE_READY:
        fill = CHEF_COLOR_GREEN;
        break;
    case CHEF_FACE_THINKING:
        fill = CHEF_COLOR_THINK;
        break;
    case CHEF_FACE_ERROR:
        fill = CHEF_COLOR_ACCENT;
        break;
    case CHEF_FACE_CONNECTING:
        fill = mix_rgb(80, 36, 18, 255, 138, 61, 0.35f + 0.65f * face->accent);
        break;
    default:
        break;
    }
    if (inner > CHEF_BADGE_R - 1.5f) inner = CHEF_BADGE_R - 1.5f;
    int clip_x = clip->x;
    int cw = clip->w;
    for (int row = 0; row < clip->h; row++) {
        int y = clip->y + row;
        float ol, orr, il, ir;
        if (!disk_edges(cx, cy, CHEF_BADGE_R, y, &ol, &orr)) continue;
        int x0, x1, i0 = 0, i1 = 0;
        cov_to_span(ol, orr, &x0, &x1);
        uint16_t *line = buf + (size_t)row * (size_t)cw;
        if (!disk_edges(cx, cy, inner, y, &il, &ir)) {
            fill_span(line, clip_x, cw, x0, x1, fill);
            continue;
        }
        cov_to_span(il, ir, &i0, &i1);
        fill_span(line, clip_x, cw, x0, i0, CHEF_COLOR_RING);
        fill_span(line, clip_x, cw, i0, i1, fill);
        fill_span(line, clip_x, cw, i1, x1, CHEF_COLOR_RING);
    }
}
