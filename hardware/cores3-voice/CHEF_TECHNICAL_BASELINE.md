# CoreS3 Chef — technical baseline

Status of the flashed M5Stack CoreS3 voice assistant on the `chef-integration` branch. Wake word, audio, and turn-taking are unchanged. Recipe search, the Meal Plan, and the grocery list run on the companion. See `walmart-companion/docs/CHEF.md`.

The files under `hardware/cores3-voice/firmware/` are the maintained copy. `scripts/build-flash.sh` copies them over Espressif's `openai_demo` on every build. The demo itself is cloned by `scripts/setup.sh` to `hardware/cores3-voice/upstream/` at `dc3ab928137916d7b214a9a8ffe52e0e81794471` and is gitignored, because that tree holds the Wi-Fi password and the compiled API key. Paths below that start with `upstream/` exist only after setup.

## 1. Model

`gpt-realtime-2.1`, voice `alloy`.

Defined in `firmware/main/common.h` as `OPENAI_DEFAULT_MODEL` and `OPENAI_DEFAULT_VOICE`. The companion creates the Realtime call with that model unless the board sends `X-Chef-Model: gpt-realtime-2` or `gpt-realtime-2.1`. The console command `model` changes the header used the next time a call starts. It does not switch a call that is already open. Voice and semantic VAD eagerness (`low` by default) are set by the companion.

## 2. API and transport

Speech-to-speech over WebRTC. The board does not hold an OpenAI key.

1. The board `POST`s its SDP offer to `CHEF_COMPANION_URL/api/chef/calls` with `Authorization: Bearer <CHEF_DEVICE_TOKEN>`.
2. The companion creates `POST https://api.openai.com/v1/realtime/calls` with the server key, reads the `Location` call id, and attaches `wss://api.openai.com/v1/realtime?call_id=...`.
3. After `session.updated`, the companion returns the SDP answer. Media stays a direct WebRTC path from the board to OpenAI.

Audio is an Opus media track. The board still opens the `oai-events` data channel, uses it for `EndConversation` and `SetVolume`, and ignores Chef tool calls. The companion sideband owns those. Serial logs do not print the device token, the API key, or transcripts.

## 3. Pipeline shape

This is realtime speech-to-speech. The device does not run whisper, a text chat model, or a text-to-speech step. Opus audio goes to `gpt-realtime-2.1` and Opus audio comes back.

## 4. Who calls OpenAI

The CoreS3 still sends and receives audio directly with OpenAI after the companion has created the call. The Mac runs the companion, which holds the API key, the Chef tools, and the Meal Plan. If the companion is down when the wake word fires, the board gets no SDP answer, plays the failure path, and returns to listening.

## 5. Firmware stack

| Piece | Version | Where |
|---|---|---|
| ESP-IDF | v5.4.4 | `scripts/setup.sh` (`IDF_TAG`) |
| esp-webrtc-solution `openai_demo` | `dc3ab928` | `scripts/setup.sh` (`WEBRTC_REV`) |
| Board pack `espressif/m5stack_boards` | 0.6.2 | installed by `scripts/build-flash.sh` |
| `esp_board_manager` | 0.7.5 | resolved in the local demo |
| `esp_codec_dev` | 2.0.0-beta5 | AW88298 DAC, ES7210 ADC |
| `esp-sr` | 2.5.5 | WakeNet9 |
| `esp_capture` | 1.1.2 | AEC capture source |
| `esp_audio_codec` | 2.6.2 | Opus encode/decode |
| `esp_peer` / `esp_webrtc` / `av_render` | in-tree at the pinned demo | WebRTC and playback |
| Target | ESP32-S3, 16 MB flash, PSRAM, USB Serial/JTAG console | `firmware/sdkconfig.defaults` plus the build guard |

`build-flash.sh` also patches two registry files in the local tree: `esp_asrc` log format for GCC 14, and the AW88298 so it accepts 64 BCLK per frame on the shared I2S port.

## 6. Turn detection

`firmware/main/webrtc.c` sends this in the opening `session.update`, and again when the console command `eagerness` changes it ([Realtime VAD](https://developers.openai.com/api/docs/guides/realtime-vad)):

- Type: `semantic_vad`.
- `eagerness`: `low` by default (`OPENAI_DEFAULT_EAGERNESS`). The console accepts `low`, `medium`, `high`, or `auto` and applies it to the open call.
- `create_response`: true. A detected end of speech starts a reply.
- `interrupt_response`: true. Detected speech cancels an in-progress reply on the server.

The device log line `Realtime session.updated` prints the model, turn type, eagerness, and both flags from the server's echo. A rejected update is logged as an error instead.

Local gates are about the call, not the turn:

- No OpenAI session exists until the wake word or the console `start` command. `firmware/main/conversation.c` owns one state machine: OFF, LISTENING, CONNECTING, IN_CALL.
- The wake-word AFE is created with `vad_init = false` and `aec_init = false`.
- Wake plays a short 520 Hz tick ("heard you"). The ready chime (660→990 Hz, 150 ms) plays only when the data channel opens, which is when the session is configured and audio flows both ways. Nothing greets the user. Speak after the chime.
- CONNECTING ends with `connect_timeout` after 15 s, or `connect_failed` if the peer or data channel drops first.
- In IN_CALL a call ends after 20 s with no server events while nobody is speaking, no response is active, no audio is playing and no companion tool is pending (`SILENCE_TIMEOUT_MS`; a pending tool holds for at most 45 s). It also ends on a new screen touch, after the `EndConversation` goodbye, when the data channel closes, or when the peer disconnects. A 60 s stale-state cap ends a call whose flags get stuck. New user speech cancels a pending goodbye hang-up. These timers do not decide when the model starts answering.

## 7. Audio path

Microphone: ES7210, I2S TDM, four 16-bit slots. Slot 0 and 1 are the two mics, slot 2 is the speaker reference, slot 3 is unused. Pins from the CoreS3 board pack: BCLK 34, WS 33, DOUT 13, DIN 14, MCLK 0, MCLK multiple 256.

Speaker: AW88298. Playback volume default is 85 (`DEFAULT_PLAYBACK_VOL` in the demo `settings.h`).

During a call, `firmware/main/media_sys.c` opens the AEC capture source (`esp_capture_new_audio_aec_src`) with `channel = 4` and `channel_mask = 1 | 4` (mic 1 plus the reference slot). The capture component's default layout is `"MR"`, and the mask reduces the feed to those two channels, so the reference lines up with the mic. Capture negotiates 16 kHz, 16-bit, mono PCM out of the AEC, then Opus at 16 kHz, 1 channel (`WEBRTC_SUPPORT_OPUS` in the demo `settings.h`, selected in `firmware/main/webrtc.c`).

Playback is fixed at 16 kHz, 16-bit, 2 channels so the shared I2S port stays at 64 BCLK per frame. `av_render` is opened with an 8×4096 byte raw FIFO, a 100 KB render FIFO, `allow_drop_data = false`, and an audio threshold of 0 (`firmware/main/media_sys.c`). Incoming Opus is decoded into that FIFO and written to the AW88298. A barge-in mutes the amplifier and flushes those FIFOs. See section 8.

The wake listener is separate and only runs while there is no call. It opens the same ADC at 16 kHz, 16-bit, mask `0x1` (mic 1 only), feeds WakeNet, and closes the codec before `start_webrtc()`. Tones play while that capture is still open, so the duplex clock stays at 64 BCLK. See `firmware/main/conversation.c`.

## 8. Speaking over the assistant

With `interrupt_response: true`, the server cancels generation when it hears speech and truncates its own WebRTC output buffer. The firmware does not send `response.cancel`, `output_audio_buffer.clear`, or `conversation.item.truncate`. Those are the manual push-to-talk events, and sending them on top of a VAD interrupt races the server's own cancel.

Audio that has already reached the board is local. `av_render_reset` is the call teardown: it closes the decoder and the I2S renderer, and WebRTC adds the stream again only when the next call starts. Using it mid-call breaks the following reply. `media_sys_drop_playback()` mutes the AW88298 first, so samples already in the I2S DMA go silent, then calls `av_render_flush()`. Flush takes the render lock, drops the decoder and playback FIFOs, and leaves the stream open. `conversation.c` does that on `input_audio_buffer.speech_started` while a response or buffered audio is active, flushes once more when the server reports the response finished, holds the mute for 250 ms for packets already on the wire, then unmutes. A `response.created` for the next reply flushes once more and unmutes immediately so the new answer is not held behind the old one.

The hang-up task runs on core 1. Core 0 stays busy with capture, Opus decode, and render during a call, and a task left on core 0 was missing the 20 s and goodbye timers.

## 9. Tools

The companion attaches every tool and the Chef instructions to the session before it returns the SDP answer. The board sends no `session.update` tools and no greeting. `firmware/main/webrtc.c` still watches `response.function_call_arguments.done` and function calls in `response.done`, deduped by `call_id` in an 8-entry ring per call, but only to perform the local action:

| Tool | What the board does | Who answers the model |
|---|---|---|
| `EndConversation` | `conversation_request_end()`. Hangs up after the goodbye finishes playing (700 ms of quiet), or after 10 s. Speech cancels it. | Companion sideband |
| `SetVolume` | Clamps 0–100 and calls `esp_codec_dev_set_out_vol` on the AW88298. | Companion sideband |
| Recipe, Meal Plan, grocery tools | Marks a tool pending so the idle timer waits. | Companion sideband |

Only the companion sends `function_call_output` and `response.create`, and it sends one `response.create` per tool batch, only if the user is not speaking, no response is active, and no newer response has started. Two owners asking for a reply was a cause of overlapping answers. The prompt allows `EndConversation` only on a clear goodbye; "thanks" or "okay" alone is not one.

## Call lifecycle and diagnostics

Each call gets an 8-hex call id on the board, sent as `X-Chef-Session`. The companion logs one JSONL line per event to `STATE_DIR/chef-calls.jsonl` (rotated at 5 MB) and one `call_summary`. `npm run chef:calls` prints the last calls: duration, the companion's end reason, the device's end reason, turns, responses, cancelled responses, overlaps, tools, tool errors, Realtime errors, connect time and median time to first audio. Neither file contains the OpenAI key, the device token, or transcript text. `CHEF_LOG_TRANSCRIPTS=true` adds the user's transcript text; it is off by default.

Board log lines, all with `call=<id>`:

- `CALL start`, `CALL ready connect_ms=… chime=…`, `CALL hangup cancelled … speech_started`, `CALL touch x=… y=…`.
- `CALL end reason=… dur_ms=… connect_ms=… user_turns=… responses=… cancelled=… interrupts=… last_event=… last_event_ago_ms=… tool_pending=… err=…`.
- `CALL previous call=<id> ended by reset reason=<token>` on the first boot after a reset during a call (an `RTC_NOINIT` record), also sent as `X-Chef-Boot` and `X-Chef-Prev-Call` on the next call.

The board also posts the same fields to `POST /api/chef/calls/end` (device token required) from a short task after it stops WebRTC. The companion then hangs up the OpenAI call and closes the sideband.

| Who ended it | Board reason | Companion reason |
|---|---|---|
| Screen tap | `touch` | device reason, or `reconnect_failed` / `sideband_closed` if OpenAI closed the sideband before the report arrived |
| Spoken goodbye | `spoken_goodbye`, or `goodbye_timeout` after 10 s | same |
| Nobody talking | `idle` (20 s) or `stale` (60 s) | same |
| OpenAI or network | `peer_disconnected`, `data_channel_closed`, `wifi_lost` | `sideband_closed`, then `reconnect_failed` |
| Could not connect | `connect_failed`, `connect_timeout`, `start_failed` | `create_failed` / `sideband_failed` |
| Board crashed or reset | no `CALL end`; next boot prints `CALL previous call=…` with `panic`, `task_wdt`, `brownout`, … | the sideband closes when OpenAI ends the call |
| Companion restart | — | `shutdown` (it hangs up live calls) |

A sideband drop gets one reconnect to the same call. If that fails the companion hangs up the call, so the board hears a disconnect instead of a call with no tools.

## 10. Wake word

`firmware/sdkconfig.defaults` sets `CONFIG_MODEL_IN_FLASH` and `CONFIG_SR_WN_WN9_COMPUTER_TTS`. The build packs `srmodels.bin` and `build-flash.sh` flashes it at `0x610000`. `conversation.c` calls `esp_srmodel_init("model")`, keeps the model whose name starts with `wn`, and builds an AFE with format `"M"`, `AFE_TYPE_SR`, `AFE_MODE_LOW_COST`, AEC off, VAD off, PSRAM allocation. The boot log reports `wn9_computer_tts` (WakeNet9, TTS-trained "Computer"). A feed task and a fetch task post `CMD_WAKE` on `WAKENET_DETECTED`. The model stays loaded; listening pauses by closing the codec.

`"Computer"` is the fallback to keep. `"Hey Chef"` is not built or loaded.

## 11. Formats and hardware

| Stage | Format |
|---|---|
| Mic and speaker I2S | 16 kHz, 16-bit, TDM. Mic frame is 4 slots. Speaker playback is 2 channels. |
| Wake-word feed | 16 kHz, 16-bit, mono (mic 1) |
| Capture after AEC | 16 kHz, 16-bit, mono PCM |
| On the wire | Opus, 16 kHz, 1 channel, send and receive |
| Data channel | JSON text, label `oai-events` |

Codecs: ES7210 ADC (I2C) and AW88298 DAC. Touch: FT5x06 at 8-bit address 0x70, used only to end a call. Input gain is set to 32 wherever the record handle is opened.

## 12. Credentials

The OpenAI key is only in `walmart-companion/.env`. `firmware/CMakeLists.txt` does not define `OPENAI_API_KEY`, and `scripts/build-flash.sh` unsets any leftover shell value before cmake. The board compiles in two LAN values from gitignored `hardware/cores3-voice/chef.env`: `CHEF_COMPANION_URL` and `CHEF_DEVICE_TOKEN`. Signaling is `POST /api/chef/calls` with `Authorization: Bearer` that token. `openai.env` is leftover from the prototype and is not loaded by the build.

Wi-Fi stays in `hardware/cores3-voice/wifi.env`, gitignored. `scripts/apply-wifi.sh` writes `WIFI_SSID` and `WIFI_PASSWORD` into upstream `main/settings.h`, which is gitignored with the rest of `upstream/`. The password still has to be on the device for it to join the network.

## 13. Build, partitions, tested device

From the Cookbook root, after `scripts/setup.sh` and a filled `wifi.env`:

```bash
hardware/cores3-voice/scripts/build-flash.sh
```

The script checks the USB device, copies `firmware/` onto the demo, turns on the Computer wake word in `sdkconfig` if needed, installs the CoreS3 board pack, applies the two source patches, builds, refuses to flash unless the config is ESP32-S3, 16 MB, USB Serial/JTAG, and the Computer wake word, then flashes only the port in `device.env`.

`firmware/partitions.csv`:

| Name | Type | Offset | Size |
|---|---|---|---|
| nvs | data/nvs | 0xa000 | 0x5000 |
| phy_init | data/phy | 0xf000 | 0x1000 |
| factory | app | 0x10000 | 6 MB |
| model | data/spiffs | 0x610000 | 2 MB |

The app binary is about 3.28 MB (`0x321ea0`), leaving 48% of the 6 MB factory partition free. `build-flash.sh --build-only` builds without checking the USB device or flashing.

Tested device, also recorded in `device.env`: port `/dev/cu.usbmodem101`, MAC `80:45:6b:4d:61:24`, ESP32-S3, 16 MB flash. The board has 8 MB quad PSRAM. It joins a 2.4 GHz network; the ESP32-S3 cannot use 5 GHz. Verified on device before this voice pass: model load, listening without an OpenAI session, and wake on "Computer". Screen-tap hang-up is implemented (`esp_lcd_touch_read_data` in `conversation.c`) and has not been confirmed by a finger yet. The checks from this pass are in the voice-quality section.

## Voice quality

Turn taking is `semantic_vad` with `eagerness: low`, and a barge-in flushes local playback. Echo cancellation stays on mic 1 plus the reference slot (`1 | 4`). Chef instructions and the recipe, Meal Plan, and grocery tools live on the companion sideband. The board keeps `EndConversation` and `SetVolume`.

The table below is the 9 Nov 2026 check of the prototype that still talked to OpenAI directly. `gpt-live-1` is a different product and is not the Chef transport. Chef uses the same `/v1/realtime` WebRTC call, with the companion attaching `wss://api.openai.com/v1/realtime?call_id=`.

Checked on the flashed board, 9 Nov 2026, from the USB console. The Mac speaker was used for one interrupt. Nobody spoke into the microphone for the quiet and hang-up runs.

| Check | Result |
|---|---|
| Session echo | Both models returned `Realtime session.updated model=… turn=semantic_vad eagerness=low create_response=true interrupt_response=true`. |
| Live eagerness change | `eagerness medium` and `eagerness low` were each echoed back on the open `gpt-realtime-2` call. |
| Interrupt | During a spoken count, `say` produced `Dropped local playback` (`av_render_flush` returned 0), then `response.done status=cancelled`, then playback resumed. The model continued and finished the count. The firmware sent no cancel event. |
| Own voice, `gpt-realtime-2` | In a 25 s quiet window after the greeting, the server reported speech twice and the model called `SetVolume`. |
| Own voice, `gpt-realtime-2.1` | The same 25 s window had no `speech_started` and no playback drop. A later idle run on the final firmware also had no drop. |
| Latency | Greeting audio, from `response.created` to `output_audio_buffer.started`: `gpt-realtime-2` at 726 ms and 434 ms; `gpt-realtime-2.1` at 789, 1240, 806, 767, and 754 ms. |
| Price | Audio tokens are $32 per 1M input and $64 per 1M output for both models ([pricing](https://developers.openai.com/api/docs/pricing)). Text tokens match too. |
| Idle hang-up | On the final firmware the call ended with `Ending conversation: silence` 32 s after the greeting's `response.done`. The timer is 20 s from the last server event, so transcript events after `response.done` move the clock. |
| EndConversation | On `gpt-realtime-2.1`, the text "That's all, thanks, we're done." called the tool, played a short goodbye (audio started in 614 ms), and hung up with `user wrapped up` about 13 s after that goodbye's `response.done`. |
| Wake word and screen tap | Not exercised in this pass. Wake is unchanged. Tap still needs a finger. |

`gpt-realtime-2.1` stays the default. The price is the same, the greeting latency is in the same band, and it was the model that sat through a quiet greeting without treating the room as a new turn. `model gpt-realtime-2` is still there for a direct comparison.

A pause of one to three seconds, and a long sentence with hesitations, still need a person. `eagerness low` is the setting that waits through those; `eagerness medium` is the one-command comparison. The task watchdog still prints during a call. The stacks land in Opus decode and the AEC capture path, which were already the heavy work on core 0.

## "Hey Chef"

Keep `wn9_computer_tts` compiled in. Add a second model later; do not replace Computer until the new one has been heard in the kitchen.

WakeNet9's training code is not open. Espressif's own customization is the drop-in path: a model file in the same `model` partition, selected with another `CONFIG_SR_WN_*` (or a custom `srmodels` image) and the existing AFE in `conversation.c`. Official options are TTS-only, their crowd-sourced recordings plus TTS, or a customer corpus of at least 20,000 16 kHz mono WAVs. They charge a one-time fee and no per-device license. Price is not published; it goes through `sales@espressif.com`. Their guideline is usually 3 to 6 syllables, so "Hey Chef" is on the short side and may need their sign-off. The current "Computer" model is itself TTS-trained, and it triggered in the room, so a TTS "Hey Chef" is a realistic personal model if they will train the phrase. Timeline after a corpus exists is about two to three weeks. Source: [Espressif wake-word customization](https://docs.espressif.com/projects/esp-sr/en/latest/esp32/wake_word_engine/ESP_Wake_Words_Customization.html).

A free on-device alternative is a separate engine, not a WakeNet file. microWakeWord (used by ESPHome) trains a small streaming model and runs on ESP32-S3. It would be a second listener next to `conversation.c`, with Computer left in place as the fallback. Personal use does not need an Espressif fee. It is more integration work, and a two-syllable phrase still needs a real training set to avoid false wakes. Running openWakeWord on the Mac would also be free, but it puts wake detection on the computer and abandons the current always-listening board.

Practical order: ask Espressif for a TTS-only "Hey Chef" quote. Until that file exists, keep saying Computer. Only start a microWakeWord port if they will not train the phrase.

## How a Chef backend would attach

The meal-planning companion is this same repository, branch `walmart-companion`, directory `walmart-companion/`. Mealie is the source of truth for recipes, foods, and shopping-list contents. The companion is the source of truth for the undated meal plan (`STATE_DIR/meal-plan.json`) and for remembered Walmart products. Contracts are in `walmart-companion/docs/ARCHITECTURE.md`.

The CoreS3 should not call Mealie itself, and it should not hold the Mealie token or the OpenAI key. Put the chef in the companion server (`walmart-companion/server/`, next to `mealPlan.ts` and `recipes.ts`), on the LAN, where those credentials already stay off the phone. The board talks to that server. The server talks to OpenAI and Mealie.

Calls the chef would make, all of which already exist except inventory:

| Need | Existing call | Gap |
|---|---|---|
| Recipe search and details | Companion `GET /api/recipes` and `GET /api/recipes/:slug`, which read Mealie | Chef should use the server's recipe index, not a second Mealie client with different mapping |
| Standardized foods | Mealie foods, kept in step by `imports/worker/processor.py` (`publish_catalog`) | No companion HTTP route for a food lookup yet. Add a thin read against Mealie's food API inside the chef module |
| Undated meal plan | `GET /api/meal-plan`, `POST /api/meal-plan/recipes`, `PATCH` and `DELETE` on a recipe, `PUT /api/meal-plan/order` | Plan scale is `0.1`–`50`. Mutations are already serialized |
| Shopping list | `POST /api/meal-plan/grocery-list` | Creates or updates the Mealie list from the plan. The chef should not write list items itself; Mealie merges foods |
| Usual products | `GET` and `POST /api/product-picks` | Walmart links only. No cart writes |
| Kitchen inventory | None | Do not add it in the voice prototype. A later list can sit beside `meal-plan.json` |

Voice transport stays as it is for the next experiment. When tools are real, the Mac or the companion mints the ephemeral Realtime token (section 12) and the model's tool calls hit the companion routes above. GPT-Live delegation is the later option if semantic VAD plus a playback flush is still not a natural conversation: Live on the server, tools delegated to this chef, board audio bridged rather than sent with a baked-in API key.

## Screen: animated face and recipe card

The screen shows a minimal face (two eyes, a small mouth, one orange accent) that follows the conversation. When the companion resolves one recipe through `getRecipeDetails`, it shows that recipe's photo card instead. The protocol and the card layout are in `walmart-companion/docs/CHEF_DISPLAY.md`.

**Renderer.** Direct drawing on the ILI9341 panel, with no LVGL. `chef_face.c` is pure C with no ESP-IDF headers and draws into caller-owned strips. It has host snapshot tests (`scripts/face-test.sh`, output in `host-tests/out/faces.png`). The face is three fixed parts: eyes `{40,40,241,112}`, mouth `{120,152,80,36}` and label `{40,188,241,38}`. Each part has its own change hash, so a speaking frame redraws only the 80×36 mouth (4.5 ms) instead of the whole face (25 ms).

| State | When |
|---|---|
| Idle, with blinks | Listening for "Computer" |
| Connecting | Wake heard, call starting |
| Ready | In a call, waiting |
| Listening | User speaking, including a barge-in |
| Thinking | Response or companion tool pending, no audio yet |
| Speaking | Assistant audio playing. The mouth follows the speaker peak |
| Goodbye | 1.2 s after a normal end |
| Error | 2.5 s "Chef unavailable" after a failed call |
| Offline | Wi-Fi down |

**Mouth.** `media_sys.c` sets the I2S render callback `speaker_peak`. It reads the peak of each PCM block on its way to the speaker and stores it in one atomic word, with no lock. The UI uses a peak only if it is under 120 ms old, then smooths it with attack and release. A barge-in sets `interrupted`, which leaves Speaking at once.

**Transport.** `disp_link` polls `GET /api/chef/display` every 500 ms, during a call only, on one keep-alive HTTP client with the device bearer token. A recipe focus downloads `GET /api/chef/display/card`, a server-composed 320×240 big-endian RGB565 image (153,600 bytes). The device has no image decoder. It keeps two card buffers in PSRAM and applies an event only if its session and generation match the live call and its sequence is newer than the last one applied. A 401 or 429 stops polling for that call, so the device-guard lockout cannot also block `/api/chef/calls`. Call end drops the card at once.

**SPI.** The display does not use the esp_lcd queued path. During calls, the UI task blocked forever inside `esp_lcd_panel_draw_bitmap`. That path also allocated internal DMA memory for every command byte passed from a PSRAM stack. After board init, `chef_display.c` deletes the esp_lcd panel I/O (the board LCD device must not be deinitialized afterwards), adds its own SPI2 device (half-duplex, 3-wire, 40 MHz, CS 3, DC 35) and acquires the bus once. Every transfer is polling, from static internal transactions and one 2560-byte internal DMA buffer. `spi_device_polling_end` retries a timeout, because preemption can make it report one after the transfer has finished. Any other SPI error turns the display off and leaves voice running. `CONFIG_SPI_MASTER_ISR_IN_IRAM` is off, since nothing uses the SPI interrupt.

**CPU.** During a call both cores are about 97% busy with audio. On core 1 the Opus encoder uses about 56%, WebRTC 28% and pc_send 7%. `disp_ui` (priority 4) and `disp_link` (priority 3) run on core 1 below every audio task, with PSRAM stacks, so they get only leftover time. Frames are capped at 80 ms during a call. A card can take 3–7 s to arrive while the assistant is talking.

**Memory**, measured on the device (free internal heap):

| | Before the display (`39f94ab`) | With the display |
|---|---|---|
| Idle | 61,603 | 62,559 |
| In a call | 25,899 | 24,087–25,003 |
| Lowest during a call | not logged | 11,939 |

PSRAM in a call is about 6.27 MB free, after the 307 KB card buffers. The app is 0x327ce0 bytes, leaving 47% of the 6 MB factory partition free. Partitions are unchanged.

**Console.** `face <state>|auto|demo`, `card test on|off` (a color pattern; red must look red), and `display` (frames, average and maximum frame time, cards, link failures, free internal RAM and its minimum, stack high-water marks, and `ui_age_ms`, the time since the UI loop last ran).

**Rollback.** The pre-display firmware is tag `cores3-voice-pre-display` (`39f94ab`). Its built images are in gitignored `backups/firmware-39f94ab/`, which also contains the Wi-Fi password and device token. To restore it in one step:

```bash
cd hardware/cores3-voice/backups/firmware-39f94ab && python -m esptool --chip esp32s3 -p /dev/cu.usbmodem101 write_flash @flash_args
```

Use the ESP-IDF Python environment. Alternatively, check out the tag and run `scripts/build-flash.sh`.
