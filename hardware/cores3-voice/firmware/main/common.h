/* Common header

   This example code is in the Public Domain (or CC0 licensed, at your option.)

   Unless required by applicable law or agreed to in writing, this
   software is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR
   CONDITIONS OF ANY KIND, either express or implied.
*/

#pragma once

#ifdef __cplusplus
extern "C" {
#endif

#include "settings.h"
#include "media_sys.h"
#include "network.h"
#include "sys_state.h"
#include "esp_webrtc.h"
#include "esp_codec_dev.h"

#define OPENAI_DEFAULT_MODEL "gpt-realtime-2.1"
#define OPENAI_DEFAULT_VOICE "alloy"
/* semantic_vad wait. low, medium, high, or auto. Changed at runtime with `eagerness`. */
#define OPENAI_DEFAULT_EAGERNESS "low"

/**
 * @brief  Initialize board
 */
void init_board(void);

/**
 * @brief  OpenAI signaling configuration
 *
 * @note   Details see: https://platform.openai.com/docs/guides/realtime-webrtc
 */
typedef struct {
   char *base_url;     /*!< Companion origin, for example http://192.168.1.10:9926 */
   char *device_token; /*!< Chef device credential. Not an OpenAI key. */
   char *model;        /*!< Realtime model the companion should request */
   char *voice;        /*!< Voice to select */
   char *session_id;   /*!< 8 lowercase hex chars for this call */
   char *boot_reason;  /*!< Reset token on the first call after boot, else NULL */
   char *prev_call_id; /*!< Call id cut off by that reset, else NULL */
} openai_signaling_cfg_t;

/**
 * @brief  Stats posted to the companion when a call ends
 */
typedef struct {
    char session[12];
    char reason[32];
    char last_event[64];
    char err[48];
    int  duration_ms;
    int  connect_ms;
    int  last_event_ago_ms;
    int  user_turns;
    int  responses;
    int  interrupts;
    int  cancelled;
    int  tool_pending;
} chef_call_report_t;

/**
 * @brief  POST /api/chef/calls/end on a short-lived task. Skips when Wi-Fi is down.
 */
int chef_report_call_end(const chef_call_report_t *report);

/**
 * @brief  Get OpenAI signaling implementation
 *
 * @return
 *      - NULL    Not enough memory
 *      - Others  OpenAI signaling implementation
 */
const esp_peer_signaling_impl_t *esp_signaling_get_openai_signaling(void);

/**
 * @brief  Start WebRTC
 *
 * @return
 *      - 0       On success
 *      - Others  Fail to start
 */
int start_webrtc(void);

/**
 * @brief  Send text to OpenAI server
 *
 * @param[in]  text  Text to be sent
 *
 * @return
 *      - 0       On success
 *      - Others  Fail to start
 */
int openai_send_text(char *text);

/**
 * @brief  Semantic VAD eagerness for the next session.update: low, medium, high, or auto
 */
int openai_set_turn_eagerness(const char *eagerness);

const char *openai_turn_eagerness(void);

/**
 * @brief  Realtime model used the next time a call starts
 */
int openai_set_model(const char *model);

const char *openai_model(void);

/**
 * @brief  Query WebRTC status
 */
void query_webrtc(void);

/**
 * @brief  Start WebRTC
 *
 * @param[in]  url  Signaling URL
 *
 * @return
 *      - 0       On success
 *      - Others  Fail to start
 */
int stop_webrtc(void);

/**
 * @brief  Get the microphone codec device (ES7210, 4 TDM slots)
 */
esp_codec_dev_handle_t media_sys_get_record_handle(void);

/**
 * @brief  Get the speaker codec device (AW88298)
 */
esp_codec_dev_handle_t media_sys_get_playback_handle(void);

/**
 * @brief  Mute or unmute the speaker amplifier. Safe to call when the codec is closed.
 */
void media_sys_set_playback_mute(bool mute);

/**
 * @brief  Mute the amplifier and discard buffered playback without closing the stream
 */
int media_sys_drop_playback(void);

/**
 * @brief  Inject the ready chime into the open Opus playback stream
 */
int media_sys_play_ready_chime(void);

#ifdef __cplusplus
}
#endif
