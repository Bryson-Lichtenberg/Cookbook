/* Chef display

   One low-priority UI task on core 1 owns the LCD. Other tasks only post
   compact updates; none of these calls block or draw. If the display or the
   companion display link fails, the voice call is unaffected.
*/

#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "chef_face.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief  Initialize the LCD through the board manager and start the UI and link tasks.
 *         Call after init_board and conversation_init. Returns non-zero if the panel is unavailable.
 */
int chef_display_init(void);

/**
 * @brief  Speaker peak (0..32767) for the block just written to I2S.
 *         Called on the audio render thread. Stores one value, nothing else.
 */
void chef_display_note_audio_peak(uint16_t peak);

/**
 * @brief  A call started. The link polls the companion for this call only.
 */
void chef_display_call_begin(uint32_t gen, const char *call_id);

/**
 * @brief  The call ended. Drops any recipe card at once and shows a brief goodbye or error face.
 */
void chef_display_call_end(uint32_t gen, bool failed);

/**
 * @brief  Console override: force a face state for testing, or CHEF_FACE_STATE_COUNT for automatic.
 */
void chef_display_force_state(chef_face_state_t state);

/**
 * @brief  Console demo: show each face state for about 2 seconds, then return to automatic.
 */
void chef_display_demo(void);

/**
 * @brief  Console test: show a locally generated card pattern for orientation and color checks.
 */
void chef_display_test_card(bool on);

/**
 * @brief  Log frame time, link status and memory headroom.
 */
void chef_display_log_stats(void);

/**
 * @brief  Implemented by conversation.c. Lock-free read of the call flags.
 */
void conversation_ui_snapshot(chef_ui_snapshot_t *out);

#ifdef __cplusplus
}
#endif
