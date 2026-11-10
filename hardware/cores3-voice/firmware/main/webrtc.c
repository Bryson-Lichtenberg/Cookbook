/* OpenAI realtime communication Demo code

   This example code is in the Public Domain (or CC0 licensed, at your option.)

   Unless required by applicable law or agreed to in writing, this
   software is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR
   CONDITIONS OF ANY KIND, either express or implied.
*/

#include "esp_webrtc.h"
#include "media_lib_os.h"
#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_webrtc_defaults.h"
#include "esp_peer_default.h"
#include "common.h"
#include "conversation.h"
#include <cJSON.h>
#include <string.h>

#define TAG "OPENAI_APP"

static char turn_eagerness[16] = OPENAI_DEFAULT_EAGERNESS;
static char active_model[32] = OPENAI_DEFAULT_MODEL;

#define END_CONVERSATION_TOOL "EndConversation"

#define ELEMS(a) (sizeof(a) / sizeof(a[0]))

typedef struct attribute_t attribute_t;
typedef struct class_t     class_t;
typedef enum {
    ATTRIBUTE_TYPE_NONE,
    ATTRIBUTE_TYPE_BOOL,
    ATTRIBUTE_TYPE_INT,
    ATTRIBUTE_TYPE_PARENT,
} attribute_type_t;

struct attribute_t {
    char            *name;
    char            *desc;
    attribute_type_t type;
    union {
        bool         b_state;
        int          i_value;
        attribute_t *attr_list;
    };
    int  attr_num;
    bool required;
    int (*control)(attribute_t *attr);
};

struct class_t {
    char        *name;
    char        *desc;
    attribute_t *attr_list;
    int          attr_num;
    class_t     *next;
};

static esp_webrtc_handle_t webrtc  = NULL;
static class_t            *classes = NULL;
static char                last_function_call_id[64] = {0};

static int set_speaker_volume(attribute_t *attr)
{
    printf("Volume set to %d\n", attr->i_value);
    return 0;
}

static class_t *build_volume_class(void)
{
    class_t *vol = (class_t *)calloc(1, sizeof(class_t));
    if (vol == NULL) {
        return NULL;
    }
    static attribute_t vol_attrs[] = {
        {
            .name = "volume",
            .desc = "Speaker volume range 0-100",
            .type = ATTRIBUTE_TYPE_INT,
            .control = set_speaker_volume,
            .required = true,
        },
    };
    vol->name = "SetVolume";
    vol->desc = "Changes speaker volume";
    vol->attr_list = vol_attrs;
    vol->attr_num = ELEMS(vol_attrs);
    return vol;
}

static class_t *build_end_class(void)
{
    class_t *end = (class_t *)calloc(1, sizeof(class_t));
    if (end == NULL) {
        return NULL;
    }
    end->name = END_CONVERSATION_TOOL;
    end->desc = "Hang up when the user says they are finished, for example "
                "\"that's all\", \"thanks, bye\" or \"we're done\"";
    return end;
}

static void add_class(class_t *cls)
{
    if (classes == NULL) {
        classes = cls;
    } else {
        cls->next = classes;
        classes = cls;
    }
}

static int build_classes(void)
{
    static bool build_once = false;
    if (build_once) {
        return 0;
    }
    add_class(build_volume_class());
    add_class(build_end_class());
    build_once = true;
    return 0;
}

static int send_datachannel_json(cJSON *root)
{
    if (webrtc == NULL || root == NULL) {
        return -1;
    }
    char *json_string = cJSON_PrintUnformatted(root);
    if (json_string == NULL) {
        return -1;
    }
    const cJSON *event_type = cJSON_GetObjectItemCaseSensitive(root, "type");
    ESP_LOGI(TAG, "Send data channel %s", cJSON_IsString(event_type) ? event_type->valuestring : "?");
    int ret = esp_webrtc_send_custom_data(webrtc, ESP_WEBRTC_CUSTOM_DATA_VIA_DATA_CHANNEL,
                                          (uint8_t *)json_string, strlen(json_string));
    free(json_string);
    return ret;
}

static bool eagerness_supported(const char *eagerness)
{
    return eagerness && (strcmp(eagerness, "low") == 0 || strcmp(eagerness, "medium") == 0 ||
                         strcmp(eagerness, "high") == 0 || strcmp(eagerness, "auto") == 0);
}

static bool model_supported(const char *model)
{
    return model && (strcmp(model, "gpt-realtime-2") == 0 || strcmp(model, "gpt-realtime-2.1") == 0);
}

static void add_turn_detection(cJSON *session)
{
    cJSON *audio = cJSON_CreateObject();
    cJSON *input = cJSON_CreateObject();
    cJSON *turn = cJSON_CreateObject();
    if (audio == NULL || input == NULL || turn == NULL) {
        cJSON_Delete(audio);
        cJSON_Delete(input);
        cJSON_Delete(turn);
        return;
    }
    /* Nested fields merge. Leave audio.output alone so the voice from the client secret stays. */
    cJSON_AddStringToObject(turn, "type", "semantic_vad");
    cJSON_AddStringToObject(turn, "eagerness", turn_eagerness);
    cJSON_AddBoolToObject(turn, "create_response", true);
    cJSON_AddBoolToObject(turn, "interrupt_response", true);
    cJSON_AddItemToObject(input, "turn_detection", turn);
    cJSON_AddItemToObject(audio, "input", input);
    cJSON_AddItemToObject(session, "audio", audio);
}

static void log_session_updated(cJSON *root)
{
    const cJSON *session = cJSON_GetObjectItemCaseSensitive(root, "session");
    const cJSON *model = session ? cJSON_GetObjectItemCaseSensitive(session, "model") : NULL;
    const cJSON *audio = session ? cJSON_GetObjectItemCaseSensitive(session, "audio") : NULL;
    const cJSON *input = audio ? cJSON_GetObjectItemCaseSensitive(audio, "input") : NULL;
    const cJSON *turn = input ? cJSON_GetObjectItemCaseSensitive(input, "turn_detection") : NULL;
    const cJSON *type = turn ? cJSON_GetObjectItemCaseSensitive(turn, "type") : NULL;
    const cJSON *eagerness = turn ? cJSON_GetObjectItemCaseSensitive(turn, "eagerness") : NULL;
    const cJSON *create_response = turn ? cJSON_GetObjectItemCaseSensitive(turn, "create_response") : NULL;
    const cJSON *interrupt_response = turn ? cJSON_GetObjectItemCaseSensitive(turn, "interrupt_response") : NULL;
    if (!cJSON_IsString(type) || strcmp(type->valuestring, "semantic_vad") != 0) {
        ESP_LOGE(TAG, "Realtime session.updated did not accept semantic_vad");
        return;
    }
    ESP_LOGI(TAG, "Realtime session.updated model=%s turn=%s eagerness=%s create_response=%s interrupt_response=%s",
             cJSON_IsString(model) ? model->valuestring : "?",
             type->valuestring,
             cJSON_IsString(eagerness) ? eagerness->valuestring : "?",
             cJSON_IsBool(create_response) ? (cJSON_IsTrue(create_response) ? "true" : "false") : "?",
             cJSON_IsBool(interrupt_response) ? (cJSON_IsTrue(interrupt_response) ? "true" : "false") : "?");
}

static int match_and_execute(cJSON *cur, attribute_t *attr)
{
    cJSON *attr_value = cJSON_GetObjectItemCaseSensitive(cur, attr->name);
    if (!attr_value) {
        if (attr->required) {
            printf("Missing required attribute: %s\n", attr->name);
        }
        return 0;
    }

    // Process based on attribute type
    if (attr->type == ATTRIBUTE_TYPE_BOOL && cJSON_IsBool(attr_value)) {
        attr->b_state = cJSON_IsTrue(attr_value);
        if (attr->control) {
            attr->control(attr);
        }
    } else if (attr->type == ATTRIBUTE_TYPE_INT && cJSON_IsNumber(attr_value)) {
        attr->i_value = attr_value->valueint;
        if (attr->control) {
            attr->control(attr);
        }
    } else if (attr->type == ATTRIBUTE_TYPE_PARENT && cJSON_IsObject(attr_value)) {
        // Process nested attributes
        for (int j = 0; j < attr->attr_num; j++) {
            attribute_t *sub_attr = &attr->attr_list[j];
            match_and_execute(attr_value, sub_attr);
        }
    } else {
        printf("Unhandled attribute type or invalid value for: %s\n", attr->name);
    }

    return 1; // Success
}

static int send_function_call_output(const char *call_id, const char *output_json)
{
    if (call_id == NULL || output_json == NULL) {
        return -1;
    }
    cJSON *root = cJSON_CreateObject();
    cJSON *item = cJSON_CreateObject();
    if (root == NULL || item == NULL) {
        cJSON_Delete(root);
        cJSON_Delete(item);
        return -1;
    }
    cJSON_AddStringToObject(root, "type", "conversation.item.create");
    cJSON_AddStringToObject(item, "type", "function_call_output");
    cJSON_AddStringToObject(item, "call_id", call_id);
    cJSON_AddStringToObject(item, "output", output_json);
    cJSON_AddItemToObject(root, "item", item);
    int ret = send_datachannel_json(root);
    cJSON_Delete(root);
    if (ret != 0) {
        return ret;
    }

    /* Ask the model to continue after receiving tool output */
    cJSON *resp = cJSON_CreateObject();
    if (resp == NULL) {
        return -1;
    }
    cJSON_AddStringToObject(resp, "type", "response.create");
    ret = send_datachannel_json(resp);
    cJSON_Delete(resp);
    return ret;
}

static int execute_function_call(const char *name, const char *arguments, const char *call_id)
{
    if (name == NULL || arguments == NULL) {
        return -1;
    }
    /* GA may emit both function_call_arguments.done and response.done for one call */
    if (call_id && call_id[0] && strcmp(last_function_call_id, call_id) == 0) {
        return 0;
    }
    if (call_id && call_id[0]) {
        strncpy(last_function_call_id, call_id, sizeof(last_function_call_id) - 1);
        last_function_call_id[sizeof(last_function_call_id) - 1] = 0;
    }
    ESP_LOGI(TAG, "Function call %s", name);

    /* Recipe and meal-plan tools belong to the companion sideband. Answering them here would run them twice. */
    if (strcmp(name, END_CONVERSATION_TOOL) != 0 && strcmp(name, "SetVolume") != 0) {
        conversation_note_backend_tool();
        return 0;
    }

    if (strcmp(name, END_CONVERSATION_TOOL) == 0) {
        conversation_request_end();
        if (call_id) {
            send_function_call_output(call_id, "{\"ok\":true,\"next\":\"say a brief goodbye\"}");
        }
        return 0;
    }

    cJSON *args_root = cJSON_Parse(arguments);
    if (!args_root) {
        printf("Error parsing arguments JSON\n");
        if (call_id) {
            send_function_call_output(call_id, "{\"ok\":false,\"error\":\"invalid arguments\"}");
        }
        return -1;
    }

    bool matched = false;
    class_t *iter = classes;
    while (iter) {
        if (strcmp(iter->name, name) == 0) {
            matched = true;
            for (int i = 0; i < iter->attr_num; i++) {
                attribute_t *attr = &iter->attr_list[i];
                match_and_execute(args_root, attr);
            }
            break;
        }
        iter = iter->next;
    }
    cJSON_Delete(args_root);

    if (call_id) {
        send_function_call_output(call_id, matched ? "{\"ok\":true}" : "{\"ok\":false,\"error\":\"unknown function\"}");
    }
    return matched ? 0 : -1;
}

static int process_json(const char *json_data)
{
    cJSON *root = cJSON_Parse(json_data);
    if (!root) {
        printf("Error parsing JSON data\n");
        return -1;
    }

    const cJSON *type = cJSON_GetObjectItemCaseSensitive(root, "type");
    if (!cJSON_IsString(type) || type->valuestring == NULL) {
        cJSON_Delete(root);
        return 0;
    }
    conversation_on_server_event(type->valuestring);

    if (strcmp(type->valuestring, "error") == 0 ||
        strcmp(type->valuestring, "invalid_request_error") == 0) {
        const cJSON *error = cJSON_GetObjectItemCaseSensitive(root, "error");
        const cJSON *code = error ? cJSON_GetObjectItemCaseSensitive(error, "code") : NULL;
        ESP_LOGE(TAG, "Realtime error code=%s", cJSON_IsString(code) ? code->valuestring : "?");
        cJSON_Delete(root);
        return -1;
    }

    if (strcmp(type->valuestring, "session.updated") == 0) {
        log_session_updated(root);
        cJSON_Delete(root);
        return 0;
    }

    /* Beta/GA streaming completion event */
    if (strcmp(type->valuestring, "response.function_call_arguments.done") == 0) {
        const cJSON *name = cJSON_GetObjectItemCaseSensitive(root, "name");
        const cJSON *arguments = cJSON_GetObjectItemCaseSensitive(root, "arguments");
        const cJSON *call_id = cJSON_GetObjectItemCaseSensitive(root, "call_id");
        if (cJSON_IsString(name) && cJSON_IsString(arguments)) {
            execute_function_call(name->valuestring, arguments->valuestring,
                                  cJSON_IsString(call_id) ? call_id->valuestring : NULL);
        }
        cJSON_Delete(root);
        return 0;
    }

    /* GA also embeds completed function calls in response.done */
    if (strcmp(type->valuestring, "response.done") == 0) {
        const cJSON *response = cJSON_GetObjectItemCaseSensitive(root, "response");
        const cJSON *status = response ? cJSON_GetObjectItemCaseSensitive(response, "status") : NULL;
        ESP_LOGI(TAG, "response.done status=%s", cJSON_IsString(status) ? status->valuestring : "?");
        const cJSON *output = response ? cJSON_GetObjectItemCaseSensitive(response, "output") : NULL;
        if (cJSON_IsArray(output)) {
            cJSON *item = NULL;
            cJSON_ArrayForEach(item, output) {
                const cJSON *item_type = cJSON_GetObjectItemCaseSensitive(item, "type");
                if (!cJSON_IsString(item_type) || strcmp(item_type->valuestring, "function_call") != 0) {
                    continue;
                }
                const cJSON *name = cJSON_GetObjectItemCaseSensitive(item, "name");
                const cJSON *arguments = cJSON_GetObjectItemCaseSensitive(item, "arguments");
                const cJSON *call_id = cJSON_GetObjectItemCaseSensitive(item, "call_id");
                if (cJSON_IsString(name) && cJSON_IsString(arguments)) {
                    execute_function_call(name->valuestring, arguments->valuestring,
                                          cJSON_IsString(call_id) ? call_id->valuestring : NULL);
                }
            }
        }
        cJSON_Delete(root);
        return 0;
    }

    cJSON_Delete(root);
    return 0;
}

static int webrtc_data_handler(esp_webrtc_custom_data_via_t via, uint8_t *data, int size, void *ctx)
{
    (void)via;
    (void)size;
    (void)ctx;
    process_json((const char *)data);
    return 0;
}

static int send_response(char *text)
{
    if (webrtc == NULL) {
        ESP_LOGE(TAG, "WebRTC not started yet");
        return -1;
    }
    cJSON *root = cJSON_CreateObject();
    cJSON *response = cJSON_CreateObject();
    cJSON *modalities = cJSON_CreateArray();
    if (root == NULL || response == NULL || modalities == NULL) {
        cJSON_Delete(root);
        cJSON_Delete(response);
        cJSON_Delete(modalities);
        return -1;
    }
    cJSON_AddStringToObject(root, "type", "response.create");
    cJSON_AddItemToArray(modalities, cJSON_CreateString("audio"));
    cJSON_AddItemToObject(response, "output_modalities", modalities);
    cJSON_AddStringToObject(response, "instructions", text);
    cJSON_AddItemToObject(root, "response", response);
    int ret = send_datachannel_json(root);
    cJSON_Delete(root);
    return ret;
}

static int webrtc_event_handler(esp_webrtc_event_t *event, void *ctx)
{
    printf("====================Event %d======================\n", event->type);
    if (event->type == ESP_WEBRTC_EVENT_CONNECT_FAILED || event->type == ESP_WEBRTC_EVENT_DISCONNECTED) {
        conversation_on_call_dropped();
    }
    if (event->type == ESP_WEBRTC_EVENT_DATA_CHANNEL_CONNECTED) {
        // As ESP32 act as SCTP server, it does not create data channel automatically
        // Here manually create one data channel (OpenAI samples use label "oai-events")
        esp_peer_data_channel_cfg_t cfg = {
            .label = "oai-events",
        };
        esp_peer_handle_t peer_handle = NULL;
        esp_webrtc_get_peer_connection(webrtc, &peer_handle);
        esp_peer_create_data_channel(peer_handle, &cfg);
    }
    if (event->type == ESP_WEBRTC_EVENT_DATA_CHANNEL_OPENED) {
        /* Tools and instructions are already on the session. The companion attached them before returning SDP. */
        send_response("Greet the user briefly as Chef and ask how you can help with meals.");
    }
    return 0;
}

int openai_send_text(char *text)
{
    if (webrtc == NULL) {
        ESP_LOGE(TAG, "WebRTC not started yet");
        return -1;
    }
    cJSON *root = cJSON_CreateObject();
    if (root) {
        cJSON_AddStringToObject(root, "type", "conversation.item.create");
        cJSON_AddNullToObject(root, "previous_item_id");
        cJSON *item = cJSON_CreateObject();
        if (item) {
            cJSON_AddStringToObject(item, "type", "message");
            cJSON_AddStringToObject(item, "role", "user");
        }
        cJSON *contentArray = cJSON_CreateArray();
        cJSON *contentItem = cJSON_CreateObject();
        cJSON_AddStringToObject(contentItem, "type", "input_text");
        cJSON_AddStringToObject(contentItem, "text", text);
        cJSON_AddItemToArray(contentArray, contentItem);
        cJSON_AddItemToObject(item, "content", contentArray);
        // Add the item to the root object
        cJSON_AddItemToObject(root, "item", item);
    }
    // Print the initial JSON structure
    char *send_text = cJSON_Print(root);
    if (send_text) {
        printf("Begin to send json:%s\n", send_text);
        esp_webrtc_send_custom_data(webrtc, ESP_WEBRTC_CUSTOM_DATA_VIA_DATA_CHANNEL, (uint8_t *)send_text, strlen(send_text));
        // Clean up
        free(send_text);
    }
    cJSON_Delete(root);
    /* A text item does not start a reply by itself. Ask for one. */
    cJSON *resp = cJSON_CreateObject();
    if (resp) {
        cJSON_AddStringToObject(resp, "type", "response.create");
        send_datachannel_json(resp);
        cJSON_Delete(resp);
    }
    return 0;
}

int openai_set_turn_eagerness(const char *eagerness)
{
    if (!eagerness_supported(eagerness)) {
        return -1;
    }
    strncpy(turn_eagerness, eagerness, sizeof(turn_eagerness) - 1);
    turn_eagerness[sizeof(turn_eagerness) - 1] = 0;
    ESP_LOGI(TAG, "Turn eagerness set to %s", turn_eagerness);
    if (webrtc == NULL) {
        return 0;
    }
    cJSON *root = cJSON_CreateObject();
    cJSON *session = cJSON_CreateObject();
    if (root == NULL || session == NULL) {
        cJSON_Delete(root);
        cJSON_Delete(session);
        return -1;
    }
    cJSON_AddStringToObject(root, "type", "session.update");
    cJSON_AddItemToObject(root, "session", session);
    cJSON_AddStringToObject(session, "type", "realtime");
    add_turn_detection(session);
    int ret = send_datachannel_json(root);
    cJSON_Delete(root);
    return ret;
}

const char *openai_turn_eagerness(void)
{
    return turn_eagerness;
}

int openai_set_model(const char *model)
{
    if (!model_supported(model)) {
        return -1;
    }
    strncpy(active_model, model, sizeof(active_model) - 1);
    active_model[sizeof(active_model) - 1] = 0;
    ESP_LOGI(TAG, "Next call will use %s", active_model);
    return 0;
}

const char *openai_model(void)
{
    return active_model;
}

int start_webrtc(void)
{
    build_classes();
    if (network_is_connected() == false) {
        ESP_LOGE(TAG, "Wifi not connected yet");
        return -1;
    }
    if (webrtc) {
        esp_webrtc_close(webrtc);
        webrtc = NULL;
    }
    esp_peer_default_cfg_t peer_cfg = {
        .agent_recv_timeout = 500,
        .ice_use_lite_mode = true,
    };
    openai_signaling_cfg_t openai_cfg = {
        .base_url = CHEF_COMPANION_URL,
        .device_token = CHEF_DEVICE_TOKEN,
        .model = active_model,
        .voice = OPENAI_DEFAULT_VOICE,
    };
    ESP_LOGI(TAG, "Opening Realtime call model=%s eagerness=%s", active_model, turn_eagerness);
    esp_webrtc_cfg_t cfg = {
        .peer_cfg = {
            .audio_info = {
#ifdef WEBRTC_SUPPORT_OPUS
                .codec = ESP_PEER_AUDIO_CODEC_OPUS,
                .sample_rate = 16000,
                .channel = 1,
#else
                .codec = ESP_PEER_AUDIO_CODEC_G711A,
#endif
            },
            .audio_dir = ESP_PEER_MEDIA_DIR_SEND_RECV,
            .enable_data_channel = DATA_CHANNEL_ENABLED,
            .on_custom_data = webrtc_data_handler,
            .manual_ch_create = true, // Disable esp_peer create data channel automatically
            .extra_cfg = &peer_cfg,
            .extra_size = sizeof(peer_cfg),
        },
        .signaling_cfg.extra_cfg = &openai_cfg,
        .signaling_cfg.extra_size = sizeof(openai_cfg),
        .peer_impl = esp_peer_get_default_impl(),
        .signaling_impl = esp_signaling_get_openai_signaling(),
    };
    int ret = esp_webrtc_open(&cfg, &webrtc);
    if (ret != 0) {
        ESP_LOGE(TAG, "Fail to open webrtc");
        return ret;
    }
    // Set media provider
    esp_webrtc_media_provider_t media_provider = {};
    media_sys_get_provider(&media_provider);
    esp_webrtc_set_media_provider(webrtc, &media_provider);

    // Set event handler
    esp_webrtc_set_event_handler(webrtc, webrtc_event_handler, NULL);

    // Start webrtc
    ret = esp_webrtc_start(webrtc);
    if (ret != 0) {
        ESP_LOGE(TAG, "Fail to start webrtc");
    }
    return ret;
}

void query_webrtc(void)
{
    if (webrtc) {
        esp_webrtc_query(webrtc);
    }
}

int stop_webrtc(void)
{
    if (webrtc) {
        esp_webrtc_handle_t handle = webrtc;
        webrtc = NULL;
        esp_webrtc_close(handle);
    }
    return 0;
}
