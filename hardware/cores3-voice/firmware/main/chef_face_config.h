/* Colors, sizes and timings for the chef face. RGB565 values are panel
   byte order (big-endian), i.e. a byte-swapped native uint16. */

#pragma once

#include <stdint.h>

static inline uint16_t chef_rgb565(unsigned r, unsigned g, unsigned b) {
    unsigned c = ((r & 0xF8u) << 8) | ((g & 0xFCu) << 3) | (b >> 3);
    return (uint16_t)((c << 8) | (c >> 8));
}

#define CHEF_RGB565(r, g, b) chef_rgb565((unsigned)(r), (unsigned)(g), (unsigned)(b))

#define CHEF_COLOR_BG     CHEF_RGB565(0x12, 0x18, 0x26)
#define CHEF_COLOR_EYE    CHEF_RGB565(0xF3, 0xEE, 0xE4)
#define CHEF_COLOR_DIM    CHEF_RGB565(0x5A, 0x61, 0x70)
#define CHEF_COLOR_ACCENT CHEF_RGB565(0xFF, 0x8A, 0x3D)
#define CHEF_COLOR_GREEN  CHEF_RGB565(0x6F, 0xCF, 0x97)
#define CHEF_COLOR_THINK  CHEF_RGB565(0x8A, 0xA0, 0xB8)
#define CHEF_COLOR_CAVITY CHEF_RGB565(0x0A, 0x0C, 0x12)
#define CHEF_COLOR_RING   CHEF_RGB565(0x0B, 0x0E, 0x16)
#define CHEF_COLOR_DIMAC  CHEF_RGB565(0x7A, 0x45, 0x28)
#define CHEF_COLOR_ICON   CHEF_RGB565(0xE6, 0xE1, 0xD4)
#define CHEF_COLOR_TEXT   CHEF_RGB565(0xE7, 0xE2, 0xD6)
#define CHEF_COLOR_BADGE  CHEF_RGB565(0x3E, 0x48, 0x5C)

/* Every animated pixel except the badge lives in this rect. */
#define CHEF_DIRTY_X 40
#define CHEF_DIRTY_Y 40
#define CHEF_DIRTY_W 241 /* x = 40..280 */
#define CHEF_DIRTY_H 186 /* y = 40..225 */

#define CHEF_BADGE_X 286
#define CHEF_BADGE_Y 8
#define CHEF_BADGE_W 26
#define CHEF_BADGE_H 26
#define CHEF_BADGE_R 12.f

/* Eyes are 56x72, centers 70 px apart, around y=105. */
#define CHEF_EYE_LX   112.f
#define CHEF_EYE_RX   208.f
#define CHEF_EYE_Y    104.f
#define CHEF_EYE_W    60.f
#define CHEF_EYE_H    78.f
#define CHEF_EYE_RAD  20.f
#define CHEF_EYE_SHUT 8.f

#define CHEF_MOUTH_Y      170.f
#define CHEF_MOUTH_W      28.f
#define CHEF_MOUTH_H      6.f
#define CHEF_MOUTH_H_MAX  26.f
#define CHEF_MOUTH_W_MAX  46.f
#define CHEF_MOUTH_RAD    10.f

/* Three fixed bands. The mouth is inset so label icons can use the full width under it. */
#define CHEF_PART_EYES_X  CHEF_DIRTY_X
#define CHEF_PART_EYES_Y  CHEF_DIRTY_Y
#define CHEF_PART_EYES_W  CHEF_DIRTY_W
#define CHEF_PART_EYES_H  112 /* y = 40..151, covers lids and gaze */

#define CHEF_PART_MOUTH_X 120
#define CHEF_PART_MOUTH_Y (CHEF_PART_EYES_Y + CHEF_PART_EYES_H)
#define CHEF_PART_MOUTH_W 80
#define CHEF_PART_MOUTH_H 36 /* y = 152..187, at most 128 x 48 */

#define CHEF_PART_LABEL_X CHEF_DIRTY_X
#define CHEF_PART_LABEL_Y (CHEF_PART_MOUTH_Y + CHEF_PART_MOUTH_H)
#define CHEF_PART_LABEL_W CHEF_DIRTY_W
#define CHEF_PART_LABEL_H (CHEF_DIRTY_Y + CHEF_DIRTY_H - CHEF_PART_LABEL_Y) /* y = 188..225 */

/* Label icons live in y=188..225, clear of the mouth band. */
#define CHEF_MARK_Y   206.f
#define CHEF_BOOT_Y   206.f
#define CHEF_WIFI_Y   200.f
#define CHEF_ERROR_Y  199.f
#define CHEF_ERROR_R  9.5f
#define CHEF_READY_R  13.f
#define CHEF_WAVE_Y   206.f

#define CHEF_TEXT_Y     210
#define CHEF_TEXT_SCALE 2
#define CHEF_TEXT_MAX   20

#define CHEF_TAU_MS          200.f
#define CHEF_SNAP_MS         2000u
#define CHEF_LEVEL_SILENCE   600
#define CHEF_LEVEL_FULL      32767.f
#define CHEF_LEVEL_ATTACK_MS 40.f
#define CHEF_LEVEL_RELEASE_MS 160.f

#define CHEF_CONN_SCALE 1.10f
#define CHEF_LISTEN_SX  1.12f
#define CHEF_LISTEN_SY  1.05f
#define CHEF_OFFLINE_OPEN 0.08f
#define CHEF_ERROR_OPEN   0.16f

#define CHEF_BLINK_MS       160u
#define CHEF_GLANCE_OUT_MS  200u
#define CHEF_GLANCE_HOLD_MS 600u
#define CHEF_GLANCE_PX      8.f
#define CHEF_THINK_GX       8.f
#define CHEF_THINK_GY      -8.f
