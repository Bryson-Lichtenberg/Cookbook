/* Wake-word conversation control

   The device listens locally for the wake word, opens an OpenAI Realtime
   call when it hears it, and hangs up after silence, a screen tap, or when
   the assistant reports the user is done.
*/

#pragma once

#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief  Create the wake-word engine and the control task
 */
int conversation_init(void);

/**
 * @brief  Report Wi-Fi state; listening only runs while connected
 */
void conversation_on_network(bool connected);

/**
 * @brief  Start a call now, as if the wake word was heard
 */
void conversation_start_call(void);

/**
 * @brief  End the current call and go back to listening
 */
void conversation_end_call(void);

/**
 * @brief  End the call once the assistant finishes its goodbye
 */
void conversation_request_end(void);

/**
 * @brief  Report a Realtime server event type for silence tracking
 */
void conversation_on_server_event(const char *type);

/**
 * @brief  A private tool is running on the companion. Hold the idle hang-up.
 */
void conversation_note_backend_tool(void);

/**
 * @brief  Report that the WebRTC connection failed or dropped
 */
void conversation_on_call_dropped(void);

#ifdef __cplusplus
}
#endif
