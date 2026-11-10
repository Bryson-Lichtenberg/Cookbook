/* Companion display poller.

   Sleeps until a call is ready, then GETs /api/chef/display every 500 ms
   (1 s after a 404) on one keep-alive client. Recipe pixels are streamed
   into a PSRAM buffer the UI is not using. A call end drops that card
   immediately; an in-flight read is abandoned on the next chunk, and the
   client is closed when this task notices the generation changed.
*/

#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "cJSON.h"
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "network.h"
#include "chef_display_link.h"

#define TAG "DISPLAY"

#define BODY_CAP 2048
#define CARD_READ 8192
#define CARD_BUDGET_US 15000000
#define CMD_SLOTS 4
#define OP_BEGIN 1
#define OP_END 2

typedef struct {
    uint32_t gen;
    uint8_t op;
    char id[33];
} link_cmd_t;

static portMUX_TYPE s_cmd_mux = portMUX_INITIALIZER_UNLOCKED;
static portMUX_TYPE s_card_mux = portMUX_INITIALIZER_UNLOCKED;
static link_cmd_t s_cmds[CMD_SLOTS];
static uint8_t s_cmd_r;
static uint8_t s_cmd_w;
static uint8_t s_cmd_n;

static TaskHandle_t s_task;
static bool s_started;
static char *s_body;
static char s_base[160];
static char s_auth[192];
static bool s_auth_ready;

static esp_http_client_handle_t s_client;
static bool s_hot;
static bool s_session;
static bool s_auth_hold;
static bool s_auth_logged;
static uint32_t s_session_gen;
static char s_session_id[33];
static int s_last_applied;
static int s_streak;
static _Atomic uint32_t s_failures;

static uint16_t *s_card[2];
static int s_shown = -1;
static int s_pending = -1;
static uint32_t s_shown_gen;
static uint32_t s_pending_gen;
static uint32_t s_active_gen;
static int s_shown_seq;
static int s_pending_seq;
static bool s_alive;
static bool s_face_req;

static bool valid_call_id(const char *id)
{
    if (id == NULL) {
        return false;
    }
    size_t n = strlen(id);
    if (n < 8 || n > 32) {
        return false;
    }
    for (size_t i = 0; i < n; i++) {
        char c = id[i];
        bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-';
        if (!ok) {
            return false;
        }
    }
    return true;
}

static void wake_link(void)
{
    if (s_task) {
        xTaskNotifyGive(s_task);
    }
}

static void note_fail(void)
{
    atomic_fetch_add_explicit(&s_failures, 1, memory_order_relaxed);
}

static bool session_current(uint32_t gen)
{
    bool ok;
    taskENTER_CRITICAL(&s_card_mux);
    ok = s_alive && s_active_gen == gen;
    taskEXIT_CRITICAL(&s_card_mux);
    return ok;
}

static void request_face(void)
{
    taskENTER_CRITICAL(&s_card_mux);
    s_face_req = true;
    s_pending = -1;
    taskEXIT_CRITICAL(&s_card_mux);
}

static void post_cmd(uint8_t op, uint32_t gen, const char *id)
{
    if (!s_task) {
        return;
    }
    link_cmd_t cmd = { 0 };
    cmd.op = op;
    cmd.gen = gen;
    if (id) {
        strlcpy(cmd.id, id, sizeof(cmd.id));
    }
    bool dropped = false;
    taskENTER_CRITICAL(&s_cmd_mux);
    if (s_cmd_n < CMD_SLOTS) {
        s_cmds[s_cmd_w] = cmd;
        s_cmd_w = (uint8_t)((s_cmd_w + 1) % CMD_SLOTS);
        s_cmd_n++;
    } else {
        dropped = true;
    }
    taskEXIT_CRITICAL(&s_cmd_mux);
    if (dropped) {
        ESP_LOGW(TAG, "link cmd dropped");
    }
    wake_link();
}

static bool pull_cmd(link_cmd_t *out)
{
    bool got = false;
    taskENTER_CRITICAL(&s_cmd_mux);
    if (s_cmd_n > 0) {
        *out = s_cmds[s_cmd_r];
        s_cmd_r = (uint8_t)((s_cmd_r + 1) % CMD_SLOTS);
        s_cmd_n--;
        got = true;
    }
    taskEXIT_CRITICAL(&s_cmd_mux);
    return got;
}

static void close_client(void)
{
    s_hot = false;
    if (s_client == NULL) {
        return;
    }
    esp_http_client_close(s_client);
    esp_http_client_cleanup(s_client);
    s_client = NULL;
}

static int client_new(void)
{
    if (!s_auth_ready) {
        return -1;
    }
    esp_http_client_config_t cfg = {
        .url = s_base[0] ? s_base : "http://127.0.0.1/",
        .timeout_ms = 5000,
        .disable_auto_redirect = true,
        .max_authorization_retries = -1,
        .keep_alive_enable = true,
        .buffer_size = 1024,
        .buffer_size_tx = 512,
        .crt_bundle_attach = esp_crt_bundle_attach,
    };
    s_client = esp_http_client_init(&cfg);
    if (s_client == NULL) {
        return -1;
    }
    if (esp_http_client_set_method(s_client, HTTP_METHOD_GET) != ESP_OK) {
        close_client();
        return -1;
    }
    if (esp_http_client_set_header(s_client, "Authorization", s_auth) != ESP_OK) {
        close_client();
        return -1;
    }
    return 0;
}

static int http_open(const char *url)
{
    if (s_client == NULL && client_new() != 0) {
        return -1;
    }
    if (esp_http_client_set_url(s_client, url) != ESP_OK) {
        close_client();
        return -1;
    }
    esp_err_t err = esp_http_client_open(s_client, 0);
    if (err != ESP_OK && s_hot) {
        s_hot = false;
        esp_http_client_close(s_client);
        err = esp_http_client_open(s_client, 0);
    }
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "link fail err=%s", esp_err_to_name(err));
        close_client();
        return -1;
    }
    return 0;
}

static bool json_int(const cJSON *item, int *out)
{
    if (!cJSON_IsNumber(item)) {
        return false;
    }
    double v = item->valuedouble;
    if (v < -2147483648.0 || v > 2147483647.0) {
        return false;
    }
    int n = (int)v;
    if ((double)n != v) {
        return false;
    }
    *out = n;
    return true;
}

static bool valid_card_path(const char *path)
{
    static const char prefix[] = "/api/chef/display/card?";
    size_t n;
    if (path == NULL) {
        return false;
    }
    n = strlen(path);
    if (n < sizeof(prefix) - 1 || n > 160) {
        return false;
    }
    if (strncmp(path, prefix, sizeof(prefix) - 1) != 0) {
        return false;
    }
    if (strstr(path, "://") || strstr(path, "..") || strstr(path, "\\") || strstr(path, " ")) {
        return false;
    }
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)path[i];
        if (c < 0x20 || c > 0x7e) {
            return false;
        }
    }
    return true;
}

static int ensure_cards(void)
{
    for (int i = 0; i < 2; i++) {
        if (s_card[i] == NULL) {
            s_card[i] = heap_caps_malloc(CHEF_CARD_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
            if (s_card[i] == NULL) {
                ESP_LOGW(TAG, "link card alloc failed");
                return -1;
            }
        }
    }
    return 0;
}

static int find_free(void)
{
    int idx = -1;
    taskENTER_CRITICAL(&s_card_mux);
    for (int i = 0; i < 2; i++) {
        if (s_card[i] && i != s_shown && i != s_pending) {
            idx = i;
            break;
        }
    }
    taskEXIT_CRITICAL(&s_card_mux);
    return idx;
}

static int alloc_slot(uint32_t gen)
{
    if (ensure_cards() != 0) {
        return -1;
    }
    for (int attempt = 0; attempt < 20; attempt++) {
        int idx;
        if (!session_current(gen)) {
            return -1;
        }
        idx = find_free();
        if (idx >= 0) {
            return idx;
        }
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(50));
    }
    return -1;
}

static bool handoff(int idx, uint32_t gen, int seq)
{
    bool ok = false;
    taskENTER_CRITICAL(&s_card_mux);
    if (s_alive && s_active_gen == gen && idx != s_shown && idx != s_pending) {
        s_pending = idx;
        s_pending_gen = gen;
        s_pending_seq = seq;
        s_face_req = false;
        ok = true;
    }
    taskEXIT_CRITICAL(&s_card_mux);
    return ok;
}

static void streak_fail(void)
{
    note_fail();
    s_streak++;
    if (s_streak >= 3) {
        request_face();
    }
}

static bool read_poll_body(uint32_t gen, int64_t expect, int *got)
{
    int total = 0;
    int limit;
    if (expect > BODY_CAP - 1) {
        return false;
    }
    limit = expect > 0 ? (int)expect : BODY_CAP - 1;
    while (total < limit) {
        int n;
        if (!session_current(gen)) {
            return false;
        }
        n = esp_http_client_read(s_client, s_body + total, limit - total);
        if (n < 0) {
            return false;
        }
        if (n == 0) {
            break;
        }
        total += n;
    }
    s_body[total] = 0;
    *got = total;
    if (expect > 0 && total != (int)expect) {
        return false;
    }
    return esp_http_client_is_complete_data_received(s_client);
}

static bool fetch_card(uint32_t gen, const char *path, int idx, int *fetch_ms)
{
    char url[320];
    int written;
    int64_t t0;
    int64_t flen;
    int status;
    int got = 0;
    uint8_t *dst;

    written = snprintf(url, sizeof(url), "%s%s", s_base, path);
    if (written <= 0 || written >= (int)sizeof(url)) {
        return false;
    }
    t0 = esp_timer_get_time();
    if (http_open(url) != 0) {
        return false;
    }
    flen = esp_http_client_fetch_headers(s_client);
    status = esp_http_client_get_status_code(s_client);
    if (flen != CHEF_CARD_BYTES || status != 200) {
        ESP_LOGW(TAG, "link fail status=%d", status);
        close_client();
        return false;
    }
    dst = (uint8_t *)s_card[idx];
    while (got < CHEF_CARD_BYTES) {
        int chunk;
        int n;
        if (!session_current(gen)) {
            close_client();
            return false;
        }
        if ((esp_timer_get_time() - t0) > CARD_BUDGET_US) {
            ESP_LOGW(TAG, "link fail timeout");
            close_client();
            return false;
        }
        chunk = CHEF_CARD_BYTES - got;
        if (chunk > CARD_READ) {
            chunk = CARD_READ;
        }
        n = esp_http_client_read(s_client, (char *)dst + got, chunk);
        if (n < 0 || n == 0) {
            if (session_current(gen)) {
                ESP_LOGW(TAG, "link fail status=%d", status);
            }
            close_client();
            return false;
        }
        got += n;
    }
    s_hot = true;
    *fetch_ms = (int)((esp_timer_get_time() - t0) / 1000);
    return true;
}

static int poll_recipe(uint32_t gen, const char *call_id, int sequence, const char *path)
{
    int idx;
    int fetch_ms = 0;
    idx = alloc_slot(gen);
    if (idx < 0) {
        return -1;
    }
    if (!fetch_card(gen, path, idx, &fetch_ms)) {
        return -1;
    }
    if (!session_current(gen) || !handoff(idx, gen, sequence)) {
        return -1;
    }
    s_last_applied = sequence;
    s_streak = 0;
    ESP_LOGI(TAG, "link call=%s seq=%d mode=recipe bytes=153600 fetch_ms=%d", call_id, sequence, fetch_ms);
    return 0;
}

static int poll_once(void)
{
    char url[256];
    int written;
    int64_t flen;
    int status;
    int got = 0;
    uint32_t gen = s_session_gen;
    cJSON *root = NULL;
    const cJSON *version;
    const cJSON *session;
    const cJSON *sequence;
    const cJSON *mode;
    const cJSON *card;
    int seq = 0;
    int ver = 0;
    char path_copy[161];
    bool recipe = false;

    written = snprintf(url, sizeof(url), "%s/api/chef/display?session=%s&after=%d", s_base, s_session_id, s_last_applied);
    if (written <= 0 || written >= (int)sizeof(url)) {
        streak_fail();
        return 500;
    }
    if (http_open(url) != 0) {
        streak_fail();
        return 500;
    }
    flen = esp_http_client_fetch_headers(s_client);
    status = esp_http_client_get_status_code(s_client);
    if (flen < 0) {
        ESP_LOGW(TAG, "link fail status=%d", status);
        close_client();
        streak_fail();
        return 500;
    }
    if (status == 204) {
        if (flen != 0) {
            close_client();
        } else {
            s_hot = true;
        }
        s_streak = 0;
        return 500;
    }
    if (status == 401 || status == 429) {
        if (!s_auth_logged) {
            ESP_LOGW(TAG, "link stop status=%d", status);
            s_auth_logged = true;
        }
        note_fail();
        close_client();
        s_auth_hold = true;
        request_face();
        return 500;
    }
    if (status == 404) {
        ESP_LOGI(TAG, "link status=404");
        if (flen != 0) {
            close_client();
        } else {
            s_hot = true;
        }
        s_streak = 0;
        request_face();
        return 1000;
    }
    if (status != 200) {
        ESP_LOGW(TAG, "link fail status=%d", status);
        close_client();
        streak_fail();
        return 500;
    }
    if (!read_poll_body(gen, flen, &got)) {
        bool live = session_current(gen);
        if (live) {
            ESP_LOGW(TAG, "link fail status=%d", status);
        }
        close_client();
        if (live) {
            streak_fail();
        }
        return 500;
    }
    s_hot = true;
    if (!session_current(gen)) {
        return 500;
    }
    root = cJSON_ParseWithLength(s_body, (size_t)got);
    if (root == NULL) {
        ESP_LOGW(TAG, "link fail status=%d parse", status);
        streak_fail();
        return 500;
    }
    version = cJSON_GetObjectItemCaseSensitive(root, "version");
    session = cJSON_GetObjectItemCaseSensitive(root, "sessionId");
    sequence = cJSON_GetObjectItemCaseSensitive(root, "sequence");
    mode = cJSON_GetObjectItemCaseSensitive(root, "mode");
    if (!json_int(version, &ver) || ver != 1 || !cJSON_IsString(session) || strcmp(session->valuestring, s_session_id) != 0 || !json_int(sequence, &seq) || seq <= s_last_applied || !cJSON_IsString(mode)) {
        cJSON_Delete(root);
        ESP_LOGW(TAG, "link fail status=%d parse", status);
        streak_fail();
        return 500;
    }
    if (strcmp(mode->valuestring, "face") == 0) {
        cJSON_Delete(root);
        if (!session_current(gen)) {
            return 500;
        }
        s_last_applied = seq;
        s_streak = 0;
        request_face();
        ESP_LOGI(TAG, "link call=%s seq=%d mode=face", s_session_id, seq);
        return 500;
    }
    if (strcmp(mode->valuestring, "recipe") != 0) {
        cJSON_Delete(root);
        ESP_LOGW(TAG, "link fail status=%d parse", status);
        streak_fail();
        return 500;
    }
    card = cJSON_GetObjectItemCaseSensitive(root, "card");
    path_copy[0] = 0;
    if (cJSON_IsObject(card)) {
        const cJSON *width = cJSON_GetObjectItemCaseSensitive(card, "width");
        const cJSON *height = cJSON_GetObjectItemCaseSensitive(card, "height");
        const cJSON *format = cJSON_GetObjectItemCaseSensitive(card, "format");
        const cJSON *bytes = cJSON_GetObjectItemCaseSensitive(card, "bytes");
        const cJSON *path = cJSON_GetObjectItemCaseSensitive(card, "path");
        int w = 0;
        int h = 0;
        int nbytes = 0;
        if (json_int(width, &w) && json_int(height, &h) && json_int(bytes, &nbytes) && cJSON_IsString(format) && cJSON_IsString(path) && w == 320 && h == 240 && nbytes == CHEF_CARD_BYTES && strcmp(format->valuestring, "rgb565be") == 0 && valid_card_path(path->valuestring)) {
            strlcpy(path_copy, path->valuestring, sizeof(path_copy));
            recipe = true;
        }
    }
    cJSON_Delete(root);
    if (!recipe) {
        ESP_LOGW(TAG, "link fail status=%d parse", status);
        request_face();
        streak_fail();
        return 500;
    }
    if (!session_current(gen)) {
        return 500;
    }
    if (poll_recipe(gen, s_session_id, seq, path_copy) != 0) {
        if (session_current(gen)) {
            request_face();
            note_fail();
        }
        return 500;
    }
    return 500;
}

static void apply_cmd(const link_cmd_t *cmd)
{
    if (cmd->op == OP_END) {
        if (cmd->gen == s_session_gen) {
            s_session = false;
            s_auth_hold = false;
            close_client();
        }
        return;
    }
    if (cmd->op != OP_BEGIN || !valid_call_id(cmd->id)) {
        return;
    }
    close_client();
    s_session = true;
    s_session_gen = cmd->gen;
    strlcpy(s_session_id, cmd->id, sizeof(s_session_id));
    s_last_applied = 0;
    s_streak = 0;
    s_auth_hold = false;
    s_auth_logged = false;
}

static void link_task(void *arg)
{
    (void)arg;
    while (true) {
        link_cmd_t cmd;
        int wait_ms;
        while (pull_cmd(&cmd)) {
            apply_cmd(&cmd);
        }
        if (!s_session || s_auth_hold || !s_auth_ready) {
            ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
            continue;
        }
        if (!session_current(s_session_gen)) {
            s_session = false;
            close_client();
            continue;
        }
        if (!network_is_connected()) {
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(500));
            continue;
        }
        wait_ms = poll_once();
        if (wait_ms < 100) {
            wait_ms = 500;
        }
        if (!s_session || s_auth_hold) {
            continue;
        }
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(wait_ms));
    }
}

static bool prepare_auth(void)
{
    const char *tok = CHEF_DEVICE_TOKEN;
    const char *base = CHEF_COMPANION_URL;
    size_t n;
    size_t b;
    n = strlen(tok);
    if (n == 0 || n > 160) {
        return false;
    }
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)tok[i];
        if (c <= 0x20 || c >= 0x7f) {
            return false;
        }
    }
    b = strlen(base);
    while (b > 0 && base[b - 1] == '/') {
        b--;
    }
    if (b == 0 || b >= sizeof(s_base)) {
        return false;
    }
    memcpy(s_base, base, b);
    s_base[b] = 0;
    snprintf(s_auth, sizeof(s_auth), "Bearer %s", tok);
    return true;
}

static TaskHandle_t spawn(TaskFunction_t fn, const char *name, uint32_t psram_stack, uint32_t internal_stack, UBaseType_t prio)
{
    TaskHandle_t handle = NULL;
    if (xTaskCreatePinnedToCoreWithCaps(fn, name, psram_stack, NULL, prio, &handle, 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) == pdPASS) {
        ESP_LOGI(TAG, "%s core=1 pri=%u stack=%u psram", name, (unsigned)prio, (unsigned)psram_stack);
        return handle;
    }
    ESP_LOGW(TAG, "%s PSRAM stack failed, internal %u", name, (unsigned)internal_stack);
    if (xTaskCreatePinnedToCore(fn, name, internal_stack, NULL, prio, &handle, 1) != pdPASS) {
        return NULL;
    }
    ESP_LOGI(TAG, "%s core=1 pri=%u stack=%u internal", name, (unsigned)prio, (unsigned)internal_stack);
    return handle;
}

int chef_display_link_start(void)
{
    if (!prepare_auth()) {
        ESP_LOGW(TAG, "link disabled");
        return 0;
    }
    s_auth_ready = true;
    s_body = heap_caps_malloc(BODY_CAP, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (s_body == NULL) {
        ESP_LOGW(TAG, "link buffer alloc failed");
        return -1;
    }
    s_task = spawn(link_task, "disp_link", 12288, 6144, 3);
    if (s_task == NULL) {
        ESP_LOGW(TAG, "link task failed");
        return -1;
    }
    s_started = true;
    return 0;
}

void chef_display_link_call_begin(uint32_t gen, const char *call_id)
{
    if (!s_started || !valid_call_id(call_id)) {
        return;
    }
    taskENTER_CRITICAL(&s_card_mux);
    s_active_gen = gen;
    s_alive = true;
    s_face_req = true;
    s_pending = -1;
    taskEXIT_CRITICAL(&s_card_mux);
    post_cmd(OP_BEGIN, gen, call_id);
}

void chef_display_link_call_end(uint32_t gen)
{
    if (!s_started) {
        return;
    }
    taskENTER_CRITICAL(&s_card_mux);
    if (s_active_gen == gen) {
        s_alive = false;
        s_face_req = true;
        s_pending = -1;
    }
    taskEXIT_CRITICAL(&s_card_mux);
    post_cmd(OP_END, gen, NULL);
}

uint16_t *chef_display_link_card(uint32_t gen, int *sequence, bool *full)
{
    uint16_t *ptr = NULL;
    bool wake = false;
    if (sequence) {
        *sequence = 0;
    }
    if (full) {
        *full = false;
    }
    taskENTER_CRITICAL(&s_card_mux);
    if (!s_alive || s_face_req || gen == 0 || gen != s_active_gen) {
        if (s_shown >= 0 || s_pending >= 0) {
            wake = true;
        }
        s_shown = -1;
        s_pending = -1;
        s_face_req = false;
    } else if (s_pending >= 0 && s_pending_gen == gen) {
        if (s_shown >= 0) {
            wake = true;
        }
        s_shown = s_pending;
        s_shown_gen = s_pending_gen;
        s_shown_seq = s_pending_seq;
        s_pending = -1;
        if (full) {
            *full = true;
        }
        if (sequence) {
            *sequence = s_shown_seq;
        }
        ptr = s_card[s_shown];
    } else if (s_shown >= 0 && s_shown_gen == gen) {
        if (sequence) {
            *sequence = s_shown_seq;
        }
        ptr = s_card[s_shown];
    } else if (s_shown >= 0) {
        wake = true;
        s_shown = -1;
    }
    taskEXIT_CRITICAL(&s_card_mux);
    if (wake) {
        wake_link();
    }
    return ptr;
}

bool chef_display_link_card_ok(uint32_t gen, int sequence)
{
    bool ok;
    taskENTER_CRITICAL(&s_card_mux);
    ok = s_alive && !s_face_req && s_active_gen == gen && s_shown >= 0 && s_shown_gen == gen && s_shown_seq == sequence;
    taskEXIT_CRITICAL(&s_card_mux);
    return ok;
}

uint32_t chef_display_link_failures(void)
{
    return atomic_load_explicit(&s_failures, memory_order_relaxed);
}

TaskHandle_t chef_display_link_task(void)
{
    return s_task;
}
