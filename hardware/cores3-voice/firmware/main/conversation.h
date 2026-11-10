/* Wake-word conversation control

   The device listens locally for the wake word. A wake moves it to
   CONNECTING, and the ready chime marks IN_CALL. The call then hangs up
   after idle time, a screen tap, or when the assistant reports the user
   is done.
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
 * @brief  Data channel is open. The control task plays the ready chime.
 */
void conversation_on_call_ready(void);

/**
 * @brief  Peer failed while connecting, or the connect attempt failed
 */
void conversation_on_connect_failed(void);

/**
 * @brief  Peer disconnected after the call was ready
 */
void conversation_on_peer_disconnected(void);

/**
 * @brief  Data channel closed or disconnected during a call
 */
void conversation_on_data_channel_closed(void);

/**
 * @brief  response.done arrived with status cancelled
 */
void conversation_note_cancelled(void);

/**
 * @brief  Remember the latest Realtime error code. The message is not stored.
 */
void conversation_note_realtime_error(const char *code);

/**
 * @brief  8 lowercase hex chars for the open call, or "-" before the first one
 */
const char *conversation_call_id(void);

/**
 * @brief  Boot token and previous call id for the first signaling attempt.
 *         Either pointer may be NULL.
 */
void conversation_boot_headers(const char **reason, const char **prev_call);

/**
 * @brief  First signaling start succeeded; later calls omit the boot headers
 */
void conversation_boot_consume(void);

#ifdef __cplusplus
}
#endif
