/* Internal link between the display UI task and the companion poller.
   The UI task is the only reader of a card buffer it has been given.
   The link writes a buffer only when it is neither shown nor pending.
*/

#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define CHEF_CARD_BYTES (320 * 240 * 2)

/* Start the poller. The face still runs if this fails. */
int chef_display_link_start(void);

void chef_display_link_call_begin(uint32_t gen, const char *call_id);
void chef_display_link_call_end(uint32_t gen);

/* Card to draw for this call generation, or NULL for the face.
   *full is set when the buffer was just taken and the whole screen must be sent.
*/
uint16_t *chef_display_link_card(uint32_t gen, int *sequence, bool *full);

/* False once this card must leave the screen (call end, face mode, new generation). */
bool chef_display_link_card_ok(uint32_t gen, int sequence);

uint32_t chef_display_link_failures(void);
TaskHandle_t chef_display_link_task(void);
