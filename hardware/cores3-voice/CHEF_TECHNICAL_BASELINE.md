# CoreS3 Chef — technical baseline

Status of the flashed M5Stack CoreS3 voice proof, as of the `cores3-voice` branch. This is a hardware conversation prototype. It does not search Mealie, build a meal plan, or shop.

The files under `hardware/cores3-voice/firmware/` are the maintained copy. `scripts/build-flash.sh` copies them over Espressif's `openai_demo` on every build. The demo itself is cloned by `scripts/setup.sh` to `hardware/cores3-voice/upstream/` at `dc3ab928137916d7b214a9a8ffe52e0e81794471` and is gitignored, because that tree holds the Wi-Fi password and the compiled API key. Paths below that start with `upstream/` exist only after setup.

## 1. Model

`gpt-realtime-2.1`, voice `alloy`.

Defined in `firmware/main/common.h` as `OPENAI_DEFAULT_MODEL` and `OPENAI_DEFAULT_VOICE`. `firmware/main/webrtc.c` passes both into the signaling config. The client-secret request body in upstream `main/openai_signaling.c` (`build_session_config`) sends `session.type = "realtime"` and `session.model`. The console command `model gpt-realtime-2` or `model gpt-realtime-2.1` changes the model used the next time a call starts. It does not switch a call that is already open.

## 2. API and transport

Speech-to-speech over WebRTC, using the Realtime GA HTTP calls:

1. `POST https://api.openai.com/v1/realtime/client_secrets` with the long-lived API key. The body is only model, voice, and `type: realtime`.
2. `POST https://api.openai.com/v1/realtime/calls` with the returned ephemeral token and the device's SDP offer. The response SDP is the answer.

Audio is an Opus media track. Control events use an SCTP data channel labeled `oai-events` (`ESP_WEBRTC_EVENT_DATA_CHANNEL_CONNECTED` in `firmware/main/webrtc.c`). There is no WebSocket and no separate transcription request.

## 3. Pipeline shape

This is realtime speech-to-speech. The device does not run whisper, a text chat model, or a text-to-speech step. Opus audio goes to `gpt-realtime-2.1` and Opus audio comes back. Transcripts arrive as data-channel events and are printed; they are not an intermediate hop.

## 4. Who calls OpenAI

The CoreS3 calls OpenAI directly after it joins Wi-Fi. The Mac only builds and flashes. No audio proxy runs on the Mac.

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

- No OpenAI session exists until the wake word, `start`, or Wi-Fi-up is handled by `firmware/main/conversation.c`.
- The wake-word AFE is created with `vad_init = false` and `aec_init = false`.
- A call ends after 20 s with no server speech/response/playback events (`SILENCE_TIMEOUT_MS`), on a new screen touch, or after the `EndConversation` tool. A 60 s stale-state cap ends a call whose event flags get stuck. Those timers do not decide when the model starts answering.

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

`firmware/main/webrtc.c` registers four function tools in `session.update`, then asks for a short greeting. The same file dispatches `response.function_call_arguments.done` and function calls embedded in `response.done`, deduped by `call_id`.

| Tool | Arguments | What the firmware does |
|---|---|---|
| `SetLightState` | `LightState` bool, optional `LightColor` | Prints. No hardware write. |
| `SetVolume` | `volume` 0–100 | Prints. Does not change the AW88298. |
| `OpenDoor` | `open` bool | Prints. |
| `EndConversation` | none | `conversation_request_end()`, then a function output that tells the model to say a short goodbye. The call hangs up when playback goes idle, or after 10 s. |

Instructions tell the model to call `EndConversation` when the user is done ("that's all", "thanks, bye", "we're done"). There is no Mealie or shopping tool.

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

Two secrets, neither committed:

- OpenAI key: `hardware/cores3-voice/openai.env` (`OPENAI_API_KEY=...`, mode 600, gitignored and cursorignored). `scripts/build-flash.sh` loads it when the variable is unset. Upstream `CMakeLists.txt` fails the build if it is missing and passes it as `add_compile_definitions(OPENAI_API_KEY=...)`. The key is in the flashed app binary.
- Wi-Fi: `hardware/cores3-voice/wifi.env`, gitignored. `scripts/apply-wifi.sh` writes `WIFI_SSID` and `WIFI_PASSWORD` into upstream `main/settings.h`, which is gitignored with the rest of `upstream/`.

Moving the API key off the device means the board must stop sending `Authorization: Bearer <api key>` itself. A process on the Mac (or the companion server) would call `POST /v1/realtime/client_secrets` and hand the board only the short-lived token, over the LAN, before `POST /v1/realtime/calls`. Today that POST is inside upstream `main/openai_signaling.c` (`fetch_ephemeral_token`) and uses the compiled key. The Wi-Fi password still has to be on the device for it to join the network; moving it is a separate provisioning problem, not required to get the API key off the board.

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

The app binary is about 3.27 MB (`0x3200e0`), about 48% of the 6 MB factory partition.

Tested device, also recorded in `device.env`: port `/dev/cu.usbmodem101`, MAC `80:45:6b:4d:61:24`, ESP32-S3, 16 MB flash. The board has 8 MB quad PSRAM. It joins a 2.4 GHz network; the ESP32-S3 cannot use 5 GHz. Verified on device before this voice pass: model load, listening without an OpenAI session, and wake on "Computer". Screen-tap hang-up is implemented (`esp_lcd_touch_read_data` in `conversation.c`) and has not been confirmed by a finger yet. The checks from this pass are in the voice-quality section.

## Voice quality

Turn taking is now `semantic_vad` with `eagerness: low`, and a barge-in flushes local playback. Echo cancellation stays on mic 1 plus the reference slot (`1 | 4`). The instructions are still the stock light, volume, and door demo plus the goodbye line.

`gpt-live-1` is a different product. It does not use `/v1/realtime`. Sessions are `wss://api.openai.com/v1/live/sessions` or Live WebRTC, with `session.start`, PCM at 16 or 24 kHz, and optional delegation to a Responses model for tools ([GPT-Live](https://developers.openai.com/api/docs/models/gpt-live-1), [Live guide](https://developers.openai.com/api/docs/guides/live)). That remains the later transport for the chef, not this milestone.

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
