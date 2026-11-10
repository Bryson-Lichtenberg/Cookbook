/* Do simple board initialize

   This example code is in the Public Domain (or CC0 licensed, at your option.)

   Unless required by applicable law or agreed to in writing, this
   software is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR
   CONDITIONS OF ANY KIND, either express or implied.
*/

#include <stdio.h>
#include "esp_log.h"
#include "esp_board_manager.h"
#include "esp_board_manager_defs.h"

static const char *TAG = "Board";

void init_board(void)
{
    ESP_LOGI(TAG, "Init board.");
    esp_err_t ret;
    ret = esp_board_device_init(ESP_BOARD_DEVICE_NAME_AUDIO_ADC);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "Failed to init audio ADC device");
        return;
    }
    ret = esp_board_device_init(ESP_BOARD_DEVICE_NAME_AUDIO_DAC);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "Failed to init audio DAC device");
    }
    /* display_lcd is powered by axp2101_power_manager (LCD rail and backlight)
       inside this init. Touch uses the same controller for a different rail,
       so the panel comes first and neither device is initialized twice. */
    ret = esp_board_device_init(ESP_BOARD_DEVICE_NAME_DISPLAY_LCD);
    if (ret != ESP_OK) {
        ESP_LOGW(TAG, "LCD not available, display is disabled");
    }
    ret = esp_board_device_init(ESP_BOARD_DEVICE_NAME_LCD_TOUCH);
    if (ret != ESP_OK) {
        ESP_LOGW(TAG, "Touch screen not available, tap-to-end is disabled");
    }
}
