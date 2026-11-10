
# No REQUIRES list: this component still uses the IDF default of depending on
# the whole project. An explicit list drops esp_wifi, esp-sr, and common,
# which the voice sources already include. esp_http_client, cJSON, esp_lcd,
# and esp_crt_bundle are in that same set.
idf_component_register(SRCS "webrtc.c" "main.c" "board.c" "media_sys.c"
                            "openai_signaling.c" "conversation.c"
                            "chef_face.c" "chef_display.c" "chef_display_link.c"
                       INCLUDE_DIRS ".")
