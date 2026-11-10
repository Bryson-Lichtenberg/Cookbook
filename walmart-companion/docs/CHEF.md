# Chef on the CoreS3

The CoreS3 keeps a direct WebRTC media path to OpenAI. The companion owns instructions, private tools, and Meal Plan writes. One process, so `mealPlan.ts` keeps its in-process write queue.

## Call setup

Documented Realtime WebRTC sideband (`POST /v1/realtime/calls`, then `wss://api.openai.com/v1/realtime?call_id=...`). This is the GA Realtime API the firmware already uses, not the newer Live sessions API.

1. The board builds an SDP offer and `POST`s it to `POST /api/chef/calls` with `Authorization: Bearer <CHEF_DEVICE_TOKEN>` and `Content-Type: application/sdp`.
2. The companion checks that device token (constant-time, not the browser passcode), rate-limits, and creates the call with the server-side `OPENAI_API_KEY`. The create body is multipart: the SDP offer plus a Realtime session (model, voice, Chef instructions, semantic VAD).
3. OpenAI returns `201`, an SDP answer, and a `Location` header such as `/v1/realtime/calls/rtc_…`. The call id is the last path segment.
4. The companion opens the sideband WebSocket with the API key, sends `session.update` (tools and the same instructions), and waits until `session.updated`.
5. Only then does it return the SDP answer. The board completes WebRTC. It does not send its own tool list and does not greet. When the data channel opens it plays the ready chime; that is the user's cue to speak.
6. If the sideband does not attach, the companion hangs up the OpenAI call and the board gets an error and returns to wake-word listening.

## Who executes a tool

| Tool | Runs on | Answers the model |
|---|---|---|
| `searchRecipes`, `getRecipeDetails`, `getMealPlan`, `proposeMealPlanChanges`, `applyMealPlanChanges`, `previewGroceryListAction`, `buildGroceryList` | Companion | Companion |
| `EndConversation`, `SetVolume` | CoreS3 (hang-up, speaker volume) | Companion |

Both connections see the same events. Only the companion sends `function_call_output` and `response.create`, so there is one owner for every reply. Plan and grocery changes run only through a proposal id stored for that call, and a repeated `call_id` does not run them again.

## One reply per question

- Tool calls from a cancelled or failed response are never run.
- All results from one model response get one `response.create`, sent only when the user is not speaking, no response is active, and no newer response started since. If the user starts a new turn while tools run, that turn's reply sees the results instead and the old continuation is dropped. The wait is capped at 20 s.
- The prompt allows one short lead-in sentence in the response that calls tools, no speech in later tool rounds, then one answer. There is no greeting.
- `searchRecipes` takes `excludeOffered` for "what else?", so a follow-up search does not return the same list. `getRecipeDetails` and recipe references take `cookbook`; a named cookbook never falls back to a same-named recipe in another book.

## Spoken confirmation

A Meal Plan or grocery write needs all of these:

1. One open proposal. A new proposal replaces the old one; applying the old one returns `stale_proposal`.
2. Chef finished a spoken reply after creating it (a reply cut off by the user does not count).
3. The very next user turn is a plain agreement ("yes", "go ahead"), within two minutes. Turns are ordered by when the audio was committed, not by when the transcript arrived.
4. The transcript was confident: a failed transcript, or a worst token below 0.35 or mean below 0.6 probability, counts as unclear.
5. Before the write runs, the companion waits up to 4 s for speech in progress and pending transcripts. A "wait, no" in that window revokes the agreement. If the user is still talking or a transcript is still missing after 4 s, nothing is changed and Chef asks again.
6. The plan still matches the proposal fingerprint.

"Yes, but make it two batches", a side question, a rejection, or an unrelated later "yes" does not authorize. Chef proposes the revised change and asks again.

## Diagnosing a call that ended

`npm run chef:calls` prints the last calls from `STATE_DIR/chef-calls.jsonl`. In Docker: `docker compose exec walmart-companion npm run chef:calls`, or on the host `STATE_DIR=../data/walmart-companion npm run chef:calls`. Columns: `end` is the companion's reason, `device` is the board's (`touch`, `spoken_goodbye`, `idle`, `peer_disconnected`, …). The full reason table is in `hardware/cores3-voice/CHEF_TECHNICAL_BASELINE.md`, section "Call lifecycle and diagnostics". The log has no keys, tokens or transcript text unless `CHEF_LOG_TRANSCRIPTS=true`.

The OpenAI key stays in `walmart-companion/.env`. The board stores only the device token and the companion URL, both from gitignored `hardware/cores3-voice/chef.env`. The signaling route is plain HTTP on the LAN, same as the phone UI. Do not publish port 9926 past the home network.

## Display

While a call is up, the board polls `GET /api/chef/display?session=<id>&after=<sequence>` about twice a second. The companion answers `204` when the screen has not changed and `200` with either the face or one recipe card. `GET /api/chef/display/card` returns the 320×240 RGB565 image for the sequence in that payload. Both routes use the device bearer token, share its lockout, and do not count against the call budget. The browser session cookie does not authorize them. Successful polls are omitted from the access log.

The screen changes only from Chef's tool results: one successful `getRecipeDetails` shows that recipe, a comparison or a search, meal plan, or grocery result returns to the face, and the card expires after 3 minutes. The protocol, focus rules, and card layout are in [CHEF_DISPLAY.md](./CHEF_DISPLAY.md). Cards are composed in memory with sharp and the bundled Inter fonts. There is no extra environment variable. `npm run chef:cards -- "Recipe Name"` writes PNG previews under `chef-evals/results/cards/`.

## Meal Plan

Chef calls `createRecipeIndex()` and `createMealPlan()` already constructed in `app.ts`. It does not write `meal-plan.json` itself. Grocery builds call `mealPlan.grocery({ mode: 'create' | 'update' })`.

## Start after a reboot

Docker Desktop starts Mealie and the companion. From `Cookbook/`:

```bash
docker compose up -d
docker compose up -d --build walmart-companion   # after a code change
```

`walmart-companion/.env` needs `CHEF_ENABLED=true`, `OPENAI_API_KEY`, and `CHEF_DEVICE_TOKEN` (`openssl rand -hex 32`). The same token and the Mac's LAN URL go in `hardware/cores3-voice/chef.env` (`CHEF_COMPANION_URL=http://<lan-ip>:9926`). The compose file publishes port 9926 on the LAN when `COMPANION_BIND_HOST=0.0.0.0`.

Wake the board with "Computer". If it returns to listening immediately, the companion did not answer:

- `docker compose logs --tail=50 walmart-companion` should show `POST /api/chef/calls`.
- No line means the board cannot reach `CHEF_COMPANION_URL` (wrong IP, container down, or the port is bound to localhost only).
- `401` means the device token does not match.
- `502` means the OpenAI call or the sideband did not come up. The key stays in the server log only as `[redacted]`.

The phone UI stays at `http://<lan-ip>:9926` and shows the same Meal Plan Chef edits.

## Text evaluation

`npm run chef:eval` (from `walmart-companion/`) talks to `gpt-realtime-2.1` with the same instructions and cookbook tools, using text instead of the CoreS3 microphone. It copies `recipe-cache.json` into a temp directory and stores the meal plan in another temp directory. Grocery lists are created on an in-memory Mealie stand-in. The run refuses to continue if `data/walmart-companion/meal-plan.json`, `product-picks.json`, or `recipe-cache.json` change.

The confirmation rules above apply to text turns too. `confirmed: true` from the model is not enough. Input transcription (`gpt-4o-mini-transcribe`, with token logprobs) is on so a spoken "yes" can authorize a voice change.

```bash
npm run chef:eval -- --scripted-only          # no API spend
CHEF_EVAL_IDS=slow-pasta,grocery npm run chef:eval
CHEF_EVAL_BUDGET_USD=6 npm run chef:eval -- --judge
```

Objective checks are pass/fail. `--judge` writes separate 1–5 scores and does not change the pass rate. The writeup lands in `docs/CHEF_TEXT_EVAL.md`. Full transcripts stay in `chef-evals/results/`, which is gitignored.

## Voice evaluation

`npm run chef:voice` runs 14 scripted voice conversations against `gpt-realtime-2.1` over real WebRTC audio. A Python soft device (`voice-evals/softdevice.py`, aiortc) stands in for the CoreS3: it sends synthesized speech from macOS `say`, rendered to files and never played on the speakers, receives Chef's audio, and posts the same end report. It uses the same isolated meal plan and in-memory grocery stand-in as the text evaluation.

```bash
bash voice-evals/setup.sh                                   # once: Python 3.12 venv with aiortc
CHEF_VOICE_IDS=immediate-question,spoken-confirm npm run chef:voice
CHEF_VOICE_BUDGET_USD=4 npm run chef:voice                  # all scenarios
CHEF_VOICE_EAGERNESS=medium npm run chef:voice              # compare turn eagerness
```

The writeup lands in `docs/CHEF_VOICE_EVAL.md`. Traces and audio stay in `voice-evals/results/`, which is gitignored. It measures OpenAI's side of a real audio call: turn detection, transcription, interruption, response ordering and tools. It does not measure the CoreS3 microphone, speaker, echo cancellation, the chime as heard in the room, or kitchen noise.

Chef uses `semantic_vad` with low eagerness. In a side-by-side run of the five immediate-question, pause, long-speech and confirmation scenarios, medium also passed and committed a bare "Yes." about 0.8 s sooner, but it is more likely to answer during a mid-sentence pause in a real kitchen. If replies feel slow on the device, try `eagerness medium` on the console before changing the default.
