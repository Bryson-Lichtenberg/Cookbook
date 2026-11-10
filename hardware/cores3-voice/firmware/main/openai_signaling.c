/* Chef signaling

   The board posts its SDP offer to the companion. The companion creates the
   OpenAI Realtime call and attaches the sideband before returning the answer.
   This file is copied over the upstream demo on every build.
*/

#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "https_client.h"
#include "common.h"
#include "conversation.h"
#include "esp_log.h"

#define TAG "CHEF_SIGNALING"

#define SAFE_FREE(p) if (p) {   \
    free(p);                    \
    p = NULL;                   \
}

typedef struct {
    esp_peer_signaling_cfg_t cfg;
    uint8_t                 *remote_sdp;
    int                      remote_sdp_size;
    char                    *base_url;
    char                    *device_token;
    char                    *model;
    char                    *voice;
    char                    *session_id;
    char                    *boot_reason;
    char                    *prev_call_id;
} chef_signaling_t;

static char *chef_strdup(const char *str)
{
    if (str == NULL) {
        return NULL;
    }
    size_t len = strlen(str) + 1;
    char *copy = (char *)malloc(len);
    if (copy) {
        memcpy(copy, str, len);
    }
    return copy;
}

static char *dup_sdp_msg(esp_peer_signaling_msg_t *msg)
{
    if (msg == NULL || msg->data == NULL) {
        return NULL;
    }
    int sdp_size = msg->size > 0 ? msg->size : (int)strlen((char *)msg->data);
    char *sdp = (char *)malloc((size_t)sdp_size + 1);
    if (sdp == NULL) {
        return NULL;
    }
    memcpy(sdp, msg->data, (size_t)sdp_size);
    sdp[sdp_size] = 0;
    return sdp;
}

static int companion_url(char *url, size_t url_len, const char *base, const char *path)
{
    if (url == NULL || base == NULL || path == NULL) {
        return -1;
    }
    size_t base_len = strlen(base);
    while (base_len > 0 && base[base_len - 1] == '/') {
        base_len--;
    }
    int n = snprintf(url, url_len, "%.*s%s", (int)base_len, base, path);
    if (n <= 0 || n >= (int)url_len) {
        return -1;
    }
    return 0;
}

static int format_bearer(char *auth, size_t auth_len, const char *token)
{
    int n = snprintf(auth, auth_len, "Authorization: Bearer %s", token ? token : "");
    if (n <= 0 || n >= (int)auth_len) {
        return -1;
    }
    return 0;
}

static void free_signaling(chef_signaling_t *sig)
{
    if (sig == NULL) {
        return;
    }
    SAFE_FREE(sig->remote_sdp);
    SAFE_FREE(sig->base_url);
    SAFE_FREE(sig->device_token);
    SAFE_FREE(sig->model);
    SAFE_FREE(sig->voice);
    SAFE_FREE(sig->session_id);
    SAFE_FREE(sig->boot_reason);
    SAFE_FREE(sig->prev_call_id);
    SAFE_FREE(sig);
}

static int chef_signaling_start(esp_peer_signaling_cfg_t *cfg, esp_peer_signaling_handle_t *h)
{
    if (cfg == NULL || h == NULL) {
        return ESP_PEER_ERR_INVALID_ARG;
    }
    openai_signaling_cfg_t *chef_cfg = (openai_signaling_cfg_t *)cfg->extra_cfg;
    if (chef_cfg == NULL || chef_cfg->base_url == NULL || chef_cfg->base_url[0] == '\0' ||
        chef_cfg->device_token == NULL || chef_cfg->device_token[0] == '\0') {
        ESP_LOGE(TAG, "Companion URL or device token is empty");
        return ESP_PEER_ERR_INVALID_ARG;
    }
    if (chef_cfg->session_id == NULL || chef_cfg->session_id[0] == '\0') {
        ESP_LOGE(TAG, "Call id is missing");
        return ESP_PEER_ERR_INVALID_ARG;
    }

    chef_signaling_t *sig = (chef_signaling_t *)calloc(1, sizeof(chef_signaling_t));
    if (sig == NULL) {
        return ESP_PEER_ERR_NO_MEM;
    }
    sig->cfg = *cfg;
    sig->base_url = chef_strdup(chef_cfg->base_url);
    sig->device_token = chef_strdup(chef_cfg->device_token);
    sig->model = chef_strdup(chef_cfg->model ? chef_cfg->model : OPENAI_DEFAULT_MODEL);
    sig->voice = chef_strdup(chef_cfg->voice ? chef_cfg->voice : OPENAI_DEFAULT_VOICE);
    sig->session_id = chef_strdup(chef_cfg->session_id);
    sig->boot_reason = chef_strdup(chef_cfg->boot_reason);
    sig->prev_call_id = chef_strdup(chef_cfg->prev_call_id);
    if (sig->base_url == NULL || sig->device_token == NULL || sig->model == NULL ||
        sig->voice == NULL || sig->session_id == NULL) {
        free_signaling(sig);
        return ESP_PEER_ERR_NO_MEM;
    }

    *h = sig;
    esp_peer_signaling_ice_info_t ice_info = {
        .is_initiator = true,
    };
    if (sig->cfg.on_ice_info) {
        sig->cfg.on_ice_info(&ice_info, sig->cfg.ctx);
    }
    if (sig->cfg.on_connected) {
        sig->cfg.on_connected(sig->cfg.ctx);
    }
    return ESP_PEER_ERR_NONE;
}

static void chef_sdp_answer(http_resp_t *resp, void *ctx)
{
    chef_signaling_t *sig = (chef_signaling_t *)ctx;
    if (resp == NULL || resp->data == NULL || resp->size <= 0) {
        return;
    }
    SAFE_FREE(sig->remote_sdp);
    sig->remote_sdp = (uint8_t *)malloc((size_t)resp->size + 1);
    if (sig->remote_sdp == NULL) {
        ESP_LOGE(TAG, "No memory for the SDP answer call=%s", sig->session_id ? sig->session_id : "-");
        return;
    }
    memcpy(sig->remote_sdp, resp->data, (size_t)resp->size);
    sig->remote_sdp[resp->size] = 0;
    sig->remote_sdp_size = resp->size;
    ESP_LOGI(TAG, "Companion returned an SDP answer, size=%d call=%s", sig->remote_sdp_size, sig->session_id);
}

static int chef_signaling_send_msg(esp_peer_signaling_handle_t h, esp_peer_signaling_msg_t *msg)
{
    if (h == NULL || msg == NULL) {
        return ESP_PEER_ERR_INVALID_ARG;
    }
    chef_signaling_t *sig = (chef_signaling_t *)h;
    if (msg->type != ESP_PEER_SIGNALING_MSG_SDP) {
        return 0;
    }

    char *sdp = dup_sdp_msg(msg);
    if (sdp == NULL) {
        ESP_LOGE(TAG, "Could not copy the local SDP offer call=%s", sig->session_id);
        return -1;
    }

    char url[192];
    if (companion_url(url, sizeof(url), sig->base_url, "/api/chef/calls") != 0) {
        ESP_LOGE(TAG, "Companion URL is too long call=%s", sig->session_id);
        SAFE_FREE(sdp);
        return -1;
    }

    char content_type[] = "Content-Type: application/sdp";
    char auth[160];
    char model_header[64];
    char session_header[40];
    char boot_header[40];
    char prev_header[40];
    if (format_bearer(auth, sizeof(auth), sig->device_token) != 0) {
        ESP_LOGE(TAG, "Device credential does not fit the signaling header call=%s", sig->session_id);
        SAFE_FREE(sdp);
        return -1;
    }
    int model_len = snprintf(model_header, sizeof(model_header), "X-Chef-Model: %s", sig->model);
    int session_len = snprintf(session_header, sizeof(session_header), "X-Chef-Session: %s", sig->session_id);
    if (model_len <= 0 || model_len >= (int)sizeof(model_header) ||
        session_len <= 0 || session_len >= (int)sizeof(session_header)) {
        ESP_LOGE(TAG, "Model or call id does not fit the signaling header call=%s", sig->session_id);
        SAFE_FREE(sdp);
        return -1;
    }
    bool send_boot = sig->boot_reason && sig->boot_reason[0];
    bool send_prev = sig->prev_call_id && sig->prev_call_id[0];
    if (send_boot) {
        int boot_len = snprintf(boot_header, sizeof(boot_header), "X-Chef-Boot: %s", sig->boot_reason);
        if (boot_len <= 0 || boot_len >= (int)sizeof(boot_header)) {
            ESP_LOGE(TAG, "Boot token does not fit the signaling header call=%s", sig->session_id);
            SAFE_FREE(sdp);
            return -1;
        }
    }
    if (send_prev) {
        int prev_len = snprintf(prev_header, sizeof(prev_header), "X-Chef-Prev-Call: %s", sig->prev_call_id);
        if (prev_len <= 0 || prev_len >= (int)sizeof(prev_header)) {
            ESP_LOGE(TAG, "Previous call id does not fit the signaling header call=%s", sig->session_id);
            SAFE_FREE(sdp);
            return -1;
        }
    }
    char *header[8];
    int n = 0;
    header[n++] = content_type;
    header[n++] = auth;
    header[n++] = model_header;
    header[n++] = session_header;
    if (send_boot) {
        header[n++] = boot_header;
    }
    if (send_prev) {
        header[n++] = prev_header;
    }
    header[n] = NULL;
    https_request_cfg_t req_cfg = {
        .timeout_ms = 20000,
        .max_redirects = 0,
        .buffer_size = 4096,
        .buffer_size_tx = 16384,
        .keep_alive_enable = false,
        .keep_alive_count = DEFAULT_HTTPS_KEEP_ALIVE_COUNT,
        .keep_alive_idle = DEFAULT_HTTPS_KEEP_ALIVE_IDLE,
        .keep_alive_interval = DEFAULT_HTTPS_KEEP_ALIVE_INTERVAL,
    };
    https_request_t req = {
        .method = "POST",
        .url = url,
        .headers = header,
        .data = sdp,
        .body_cb = chef_sdp_answer,
        .ctx = h,
    };

    ESP_LOGI(TAG, "Posting SDP offer to the companion call=%s boot=%s prev=%s",
             sig->session_id, send_boot ? sig->boot_reason : "-", send_prev ? sig->prev_call_id : "-");
    SAFE_FREE(sig->remote_sdp);
    sig->remote_sdp_size = 0;
    int ret = https_request_advance(&req_cfg, &req);
    SAFE_FREE(sdp);
    if (ret != 0 || sig->remote_sdp == NULL || strncmp((char *)sig->remote_sdp, "v=0", 3) != 0) {
        ESP_LOGE(TAG, "Companion did not return an SDP answer call=%s", sig->session_id);
        return -1;
    }
    /* This offer reached the companion. Later calls omit the boot headers. */
    conversation_boot_consume();
    esp_peer_signaling_msg_t sdp_msg = {
        .type = ESP_PEER_SIGNALING_MSG_SDP,
        .data = sig->remote_sdp,
        .size = sig->remote_sdp_size,
    };
    if (sig->cfg.on_msg) {
        sig->cfg.on_msg(&sdp_msg, sig->cfg.ctx);
    }
    return 0;
}

static int chef_signaling_stop(esp_peer_signaling_handle_t h)
{
    if (h == NULL) {
        return ESP_PEER_ERR_INVALID_ARG;
    }
    chef_signaling_t *sig = (chef_signaling_t *)h;
    if (sig->cfg.on_close) {
        sig->cfg.on_close(sig->cfg.ctx);
    }
    free_signaling(sig);
    return 0;
}

const esp_peer_signaling_impl_t *esp_signaling_get_openai_signaling(void)
{
    static const esp_peer_signaling_impl_t impl = {
        .start = chef_signaling_start,
        .send_msg = chef_signaling_send_msg,
        .stop = chef_signaling_stop,
    };
    return &impl;
}

static int json_escape(char *dst, size_t dst_len, const char *src)
{
    size_t n = 0;
    if (src == NULL) {
        src = "";
    }
    while (*src) {
        unsigned char c = (unsigned char)*src++;
        bool safe = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                    (c >= '0' && c <= '9') || c == '_' || c == '.' || c == '-';
        if (safe) {
            if (n + 1 >= dst_len) {
                return -1;
            }
            dst[n++] = (char)c;
        } else {
            if (n + 6 >= dst_len) {
                return -1;
            }
            int wrote = snprintf(dst + n, dst_len - n, "\\u%04x", c);
            if (wrote != 6) {
                return -1;
            }
            n += 6;
        }
    }
    if (n >= dst_len) {
        return -1;
    }
    dst[n] = '\0';
    return (int)n;
}

static void chef_report_send(const chef_call_report_t *report)
{
    if (!network_is_connected()) {
        ESP_LOGW(TAG, "CALL end report skipped call=%s wifi_down", report->session);
        return;
    }
    char session[32];
    char reason[64];
    char event[96];
    char err[96];
    if (json_escape(err, sizeof(err), report->err[0] ? report->err : "-") < 0 ||
        json_escape(session, sizeof(session), report->session) < 0 ||
        json_escape(reason, sizeof(reason), report->reason) < 0 ||
        json_escape(event, sizeof(event), report->last_event[0] ? report->last_event : "-") < 0) {
        ESP_LOGW(TAG, "CALL end report failed call=%s", report->session);
        return;
    }
    char body[512];
    int body_len = snprintf(body, sizeof(body),
                            "{\"session\":\"%s\",\"reason\":\"%s\",\"durationMs\":%d,\"connectMs\":%d,"
                            "\"lastEvent\":\"%s\",\"lastEventAgoMs\":%d,\"userTurns\":%d,\"responses\":%d,"
                            "\"interrupts\":%d,\"cancelled\":%d,\"toolPending\":%s,\"err\":\"%s\"}",
                            session, reason, report->duration_ms, report->connect_ms, event,
                            report->last_event_ago_ms, report->user_turns, report->responses,
                            report->interrupts, report->cancelled, report->tool_pending ? "true" : "false", err);
    if (body_len <= 0 || body_len >= (int)sizeof(body)) {
        ESP_LOGW(TAG, "CALL end report failed call=%s", report->session);
        return;
    }

    char url[192];
    if (companion_url(url, sizeof(url), CHEF_COMPANION_URL, "/api/chef/calls/end") != 0) {
        ESP_LOGW(TAG, "CALL end report failed call=%s", report->session);
        return;
    }
    char content_type[] = "Content-Type: application/json";
    char auth[160];
    if (format_bearer(auth, sizeof(auth), CHEF_DEVICE_TOKEN) != 0) {
        ESP_LOGW(TAG, "CALL end report failed call=%s", report->session);
        return;
    }
    char *header[] = {
        content_type,
        auth,
        NULL,
    };
    https_request_cfg_t req_cfg = {
        .timeout_ms = 3000,
        .max_redirects = 0,
        .buffer_size = 1024,
        .buffer_size_tx = 1024,
        .keep_alive_enable = false,
        .keep_alive_count = DEFAULT_HTTPS_KEEP_ALIVE_COUNT,
        .keep_alive_idle = DEFAULT_HTTPS_KEEP_ALIVE_IDLE,
        .keep_alive_interval = DEFAULT_HTTPS_KEEP_ALIVE_INTERVAL,
    };
    https_request_t req = {
        .method = "POST",
        .url = url,
        .headers = header,
        .data = body,
    };
    int ret = https_request_advance(&req_cfg, &req);
    if (ret != 0) {
        ESP_LOGW(TAG, "CALL end report failed call=%s", report->session);
        return;
    }
    ESP_LOGI(TAG, "CALL end report ok call=%s", report->session);
}

static void report_task(void *arg)
{
    chef_call_report_t *report = (chef_call_report_t *)arg;
    chef_report_send(report);
    free(report);
    vTaskDelete(NULL);
}

int chef_report_call_end(const chef_call_report_t *report)
{
    if (report == NULL || report->session[0] == '\0') {
        return -1;
    }
    if (!network_is_connected()) {
        ESP_LOGW(TAG, "CALL end report skipped call=%s wifi_down", report->session);
        return -1;
    }
    chef_call_report_t *copy = (chef_call_report_t *)malloc(sizeof(*copy));
    if (copy == NULL) {
        ESP_LOGW(TAG, "CALL end report failed call=%s", report->session);
        return -1;
    }
    *copy = *report;
    /* 12 KB leaves room for TLS if CHEF_COMPANION_URL is ever https. */
    if (xTaskCreatePinnedToCore(report_task, "call_end", 12288, copy, 3, NULL, 1) != pdPASS) {
        free(copy);
        ESP_LOGW(TAG, "CALL end report failed call=%s", report->session);
        return -1;
    }
    return 0;
}
