/* Chef face renderer

   Pure C with no ESP-IDF headers, so the same code renders on the CoreS3
   and in host snapshot tests. The caller owns all memory. Nothing here
   allocates, blocks, or keeps global state.

   Pixels are RGB565 in panel byte order (big-endian), row-major.
*/

#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define CHEF_LCD_W 320
#define CHEF_LCD_H 240

typedef enum {
    CHEF_FACE_BOOT,        /* Before Wi-Fi first comes up */
    CHEF_FACE_OFFLINE,     /* Wi-Fi down, or wake word unavailable */
    CHEF_FACE_IDLE,        /* Listening for the wake word */
    CHEF_FACE_CONNECTING,  /* Wake heard, call starting */
    CHEF_FACE_READY,       /* In a call, waiting for the user */
    CHEF_FACE_LISTENING,   /* User is speaking, including a barge-in */
    CHEF_FACE_THINKING,    /* Response or companion tool pending, no audio yet */
    CHEF_FACE_SPEAKING,    /* Assistant audio is playing */
    CHEF_FACE_GOODBYE,     /* Brief transition after a call ends normally */
    CHEF_FACE_ERROR,       /* Brief transition after a failed call */
    CHEF_FACE_STATE_COUNT,
} chef_face_state_t;

typedef enum {
    CHEF_UI_PHASE_OFF,
    CHEF_UI_PHASE_LISTENING,
    CHEF_UI_PHASE_CONNECTING,
    CHEF_UI_PHASE_IN_CALL,
} chef_ui_phase_t;

/* Lock-free copy of the conversation flags, read once per frame. */
typedef struct {
    chef_ui_phase_t phase;
    bool network_up;
    bool network_seen;     /* Wi-Fi has been up at least once since boot */
    bool user_speaking;
    bool response_active;
    bool audio_playing;
    bool tool_pending;
    bool interrupted;      /* Local playback dropped for a barge-in */
} chef_ui_snapshot_t;

typedef struct {
    int16_t x;
    int16_t y;
    int16_t w;
    int16_t h;
} chef_rect_t;

/* Independently redrawn regions. During a call the device has almost no spare CPU,
   so a speaking frame redraws only the mouth and a blink only the eyes.
   Part rects never overlap, and together they cover every pixel the face can change. */
typedef enum {
    CHEF_FACE_PART_EYES,   /* Eyes, lids and gaze */
    CHEF_FACE_PART_MOUTH,  /* Mouth only; at most 128 x 48 pixels */
    CHEF_FACE_PART_LABEL,  /* Thinking dots, state accent and the OFFLINE/ERROR message */
    CHEF_FACE_PART_COUNT,
} chef_face_part_t;

typedef struct {
    chef_face_state_t state;
    uint32_t now_ms;        /* Monotonic. Drives blinks, glances and pulses deterministically. */
    uint8_t  speech_level;  /* 0..255 smoothed speaker level. Used only in SPEAKING. */
    const char *message;    /* Short label for OFFLINE and ERROR, or NULL */
} chef_face_input_t;

/* Animation state carried between frames. Treat as opaque; zero-init then call chef_face_reset. */
typedef struct {
    chef_face_state_t state;
    uint32_t state_since_ms;
    uint32_t last_ms;
    float eye_open;         /* 0 closed .. 1 open */
    float eye_w;
    float eye_h;
    float gaze_x;
    float gaze_y;
    float mouth_open;       /* 0 .. 1 */
    float mouth_w;
    float accent;           /* 0 .. 1 pulse or indicator intensity */
    uint8_t  dots;          /* Thinking dots phase */
    const char *message;
    uint32_t pose_hash;     /* Changes whenever the rendered output would change */
    uint32_t part_hash[CHEF_FACE_PART_COUNT]; /* Each changes only when pixels inside that part's rect would change */
} chef_face_t;

void chef_face_reset(chef_face_t *face, uint32_t now_ms);

/* Which face the conversation flags call for. Transient GOODBYE and ERROR are chosen by the caller. */
chef_face_state_t chef_face_state_for(const chef_ui_snapshot_t *snap);

/* Advance the animation to in->now_ms with eased transitions. Returns true when pose_hash changed. */
bool chef_face_update(chef_face_t *face, const chef_face_input_t *in);

/* Area that can differ between any two frames. Pixels outside it are always background. */
chef_rect_t chef_face_dirty_rect(void);

/* Fixed screen rect of one part, inside chef_face_dirty_rect(). */
chef_rect_t chef_face_part_rect(chef_face_part_t part);

/* Render the current pose into clip. buf holds clip->w * clip->h pixels. */
void chef_face_render(const chef_face_t *face, const chef_rect_t *clip, uint16_t *buf);

/* Small live-state badge drawn over a recipe card. Only pixels inside the badge shape are written. */
chef_rect_t chef_face_badge_rect(void);
void chef_face_render_badge(const chef_face_t *face, const chef_rect_t *clip, uint16_t *buf);

/* Peak-to-level smoothing with attack and release. dt_ms is time since the previous call. */
uint8_t chef_face_smooth_level(uint8_t prev, uint16_t peak, uint32_t dt_ms);

const char *chef_face_state_name(chef_face_state_t state);

#ifdef __cplusplus
}
#endif
