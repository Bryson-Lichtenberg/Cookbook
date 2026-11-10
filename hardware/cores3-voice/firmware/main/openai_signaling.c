/* Chef signaling

   The board posts its SDP offer to the companion. The companion creates the
   OpenAI Realtime call and attaches the sideband before returning the answer.
   This file is copied over the upstream demo on every build.
*/

#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include "https_client.h"
#include "common.h"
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

    chef_signaling_t *sig = (chef_signaling_t *)calloc(1, sizeof(chef_signaling_t));
    if (sig == NULL) {
        return ESP_PEER_ERR_NO_MEM;
    }
    sig->cfg = *cfg;
    sig->base_url = chef_strdup(chef_cfg->base_url);
    sig->device_token = chef_strdup(chef_cfg->device_token);
    sig->model = chef_strdup(chef_cfg->model ? chef_cfg->model : OPENAI_DEFAULT_MODEL);
    sig->voice = chef_strdup(chef_cfg->voice ? chef_cfg->voice : OPENAI_DEFAULT_VOICE);
    if (sig->base_url == NULL || sig->device_token == NULL || sig->model == NULL || sig->voice == NULL) {
        SAFE_FREE(sig->base_url);
        SAFE_FREE(sig->device_token);
        SAFE_FREE(sig->model);
        SAFE_FREE(sig->voice);
        SAFE_FREE(sig);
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
        ESP_LOGE(TAG, "No memory for the SDP answer");
        return;
    }
    memcpy(sig->remote_sdp, resp->data, (size_t)resp->size);
    sig->remote_sdp[resp->size] = 0;
    sig->remote_sdp_size = resp->size;
    ESP_LOGI(TAG, "Companion returned an SDP answer, size=%d", sig->remote_sdp_size);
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
        ESP_LOGE(TAG, "Could not copy the local SDP offer");
        return -1;
    }

    size_t base_len = strlen(sig->base_url);
    while (base_len > 0 && sig->base_url[base_len - 1] == '/') {
        base_len--;
    }
    char url[192];
    int url_len = snprintf(url, sizeof(url), "%.*s/api/chef/calls", (int)base_len, sig->base_url);
    if (url_len <= 0 || url_len >= (int)sizeof(url)) {
        ESP_LOGE(TAG, "Companion URL is too long");
        SAFE_FREE(sdp);
        return -1;
    }

    char content_type[] = "Content-Type: application/sdp";
    char auth[160];
    char model_header[64];
    int auth_len = snprintf(auth, sizeof(auth), "Authorization: Bearer %s", sig->device_token);
    int model_len = snprintf(model_header, sizeof(model_header), "X-Chef-Model: %s", sig->model);
    if (auth_len <= 0 || auth_len >= (int)sizeof(auth) || model_len <= 0 || model_len >= (int)sizeof(model_header)) {
        ESP_LOGE(TAG, "Device credential or model does not fit the signaling header");
        SAFE_FREE(sdp);
        return -1;
    }
    char *header[] = {
        content_type,
        auth,
        model_header,
        NULL,
    };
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

    ESP_LOGI(TAG, "Posting SDP offer to the companion");
    SAFE_FREE(sig->remote_sdp);
    sig->remote_sdp_size = 0;
    int ret = https_request_advance(&req_cfg, &req);
    SAFE_FREE(sdp);
    if (ret != 0 || sig->remote_sdp == NULL || strncmp((char *)sig->remote_sdp, "v=0", 3) != 0) {
        ESP_LOGE(TAG, "Companion did not return an SDP answer");
        return -1;
    }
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
    SAFE_FREE(sig->remote_sdp);
    SAFE_FREE(sig->base_url);
    SAFE_FREE(sig->device_token);
    SAFE_FREE(sig->model);
    SAFE_FREE(sig->voice);
    SAFE_FREE(sig);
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
