# CoreS3 OpenAI voice proof

Voice endpoint for the M5Stack CoreS3. Mealie, the import worker, and the later Chef agent stay outside this folder. This board records speech, calls OpenAI Realtime, and plays the reply.

## Why this demo

M5Stack's M5Burner image **OpenAI Voice Assistant For CoreS3** v1.0 calls `gpt-4o-realtime-preview-2024-10-01`. That snapshot is shut down, and the Realtime beta interface it was built for was removed on May 12, 2026. Do not flash that image.

This folder uses Espressif's maintained `openai_demo` from `esp-webrtc-solution` at `dc3ab928`. It creates a short-lived client secret, then connects with the current Realtime API. The pinned demo defaults to `gpt-realtime-2`. The board definition is Espressif `m5stack_cores3` 0.6.2, which drives the onboard AW88298 speaker amplifier and ES7210 microphone. ESP-IDF is v5.4.4.

## Rules for this prototype

- Flash only `/dev/cu.usbmodem101`, and only after `scripts/check-device.sh` reports ESP32-S3, MAC `80:45:6b:4d:61:24`, and 16 MB flash.
- The CoreS3 needs a 2.4 GHz Wi-Fi network.
- Put Wi-Fi in `wifi.env`, copied from `wifi.env.example`. That file is gitignored.
- The OpenAI key stays in `walmart-companion/.env` (`CHEF_ENABLED=true` and `OPENAI_API_KEY`). Do not put it in firmware, `wifi.env`, or chat.
- The board only stores the companion URL and `CHEF_DEVICE_TOKEN`, in gitignored `chef.env`. Copy `chef.env.example`. The token is the same value as `CHEF_DEVICE_TOKEN` on the companion.
- `scripts/setup.sh` installs the toolchain and clones the demo. It does not need a key.

## Setup

From the Cookbook root:

```bash
hardware/cores3-voice/scripts/setup.sh
hardware/cores3-voice/scripts/check-device.sh
cp hardware/cores3-voice/wifi.env.example hardware/cores3-voice/wifi.env
```

Edit `wifi.env` and `chef.env` locally. The companion must be running and reachable at `CHEF_COMPANION_URL`. Then:

```bash
hardware/cores3-voice/scripts/build-flash.sh
```

That selects the CoreS3 board, checks that the build targets 16 MB flash, and flashes only the verified port.

`CHEF_TECHNICAL_BASELINE.md` records the flashed architecture: model, transport, audio path, wake word, and how a later Chef backend would attach.

## Talking to it

The board listens locally for the wake word **"Computer"** and only connects to OpenAI after hearing it. A rising beep means a conversation started; a falling beep means it ended and the board is listening again. A conversation ends when:

- nobody speaks for 20 seconds,
- the screen is tapped, or
- you say you're done ("that's all", "thanks, bye"); the assistant says goodbye and hangs up.

Over USB serial, `start` begins a conversation without the wake word and `stop` ends it.

The screen shows a face that follows the conversation (idle, connecting, listening, thinking, speaking with a moving mouth). When you ask about one specific recipe, it shows that recipe's photo card with its per-serving protein, calories and time. Over serial, `face demo` cycles the faces, `card test on|off` shows a color test pattern, and `display` prints display and memory stats. The `CHEF_TECHNICAL_BASELINE.md` screen section has the design, the measurements, and the one-step rollback to the firmware from before the screen.

## Local changes to the demo

`firmware/` holds the files that replace the upstream demo copies on every `build-flash.sh` run: the conversation controller (`main/conversation.c`), the CoreS3 echo-cancel reference slot, touch init, the screen (`main/chef_face.c`, `chef_display.c`, `chef_display_link.c`), a 6 MB app partition and a 2 MB speech model partition. To change the wake word, pick a different `CONFIG_SR_WN_*` option in `firmware/sdkconfig.defaults` and in `sdkconfig`. "Hey Chef" needs a custom WakeNet model.
