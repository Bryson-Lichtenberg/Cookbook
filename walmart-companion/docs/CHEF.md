# Chef on the CoreS3

The CoreS3 keeps a direct WebRTC media path to OpenAI. The companion owns instructions, private tools, and Meal Plan writes. One process, so `mealPlan.ts` keeps its in-process write queue.

## Call setup

Documented Realtime WebRTC sideband (`POST /v1/realtime/calls`, then `wss://api.openai.com/v1/realtime?call_id=...`). This is the GA Realtime API the firmware already uses, not the newer Live sessions API.

1. The board builds an SDP offer and `POST`s it to `POST /api/chef/calls` with `Authorization: Bearer <CHEF_DEVICE_TOKEN>` and `Content-Type: application/sdp`.
2. The companion checks that device token (constant-time, not the browser passcode), rate-limits, and creates the call with the server-side `OPENAI_API_KEY`. The create body is multipart: the SDP offer plus a Realtime session (model, voice, Chef instructions, semantic VAD).
3. OpenAI returns `201`, an SDP answer, and a `Location` header such as `/v1/realtime/calls/rtc_…`. The call id is the last path segment.
4. The companion opens the sideband WebSocket with the API key, sends `session.update` (tools and the same instructions), and waits until `session.updated`.
5. Only then does it return the SDP answer. The board completes WebRTC. It does not send its own tool list. When the data channel opens it asks for a short greeting, which cannot race ahead of the tool list.
6. If the sideband does not attach, the companion hangs up the OpenAI call and the board gets an error and returns to wake-word listening.

## Who executes a tool

| Tool | Owner |
|---|---|
| `searchRecipes`, `getRecipeDetails`, `getMealPlan`, `proposeMealPlanChanges`, `applyMealPlanChanges`, `previewGroceryListAction`, `buildGroceryList` | Companion sideband |
| `EndConversation`, `SetVolume` | CoreS3, on the WebRTC data channel |

Both connections see the same events. The sideband ignores the two device tools and does not answer them. The board ignores every other function name and does not answer those. Plan and grocery changes run only through a proposal id stored for that call, and a repeated `call_id` does not run them again.

The OpenAI key stays in `walmart-companion/.env`. The board stores only the device token and the companion URL, both from gitignored `hardware/cores3-voice/chef.env`. The signaling route is plain HTTP on the LAN, same as the phone UI. Do not publish port 9926 past the home network.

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

A change is applied only after the user agrees in a later turn, and only while the meal plan still matches the proposal. `confirmed: true` from the model is not enough. Input transcription (`gpt-4o-mini-transcribe`) is on so a spoken "yes" can authorize a voice change. One model response that calls several tools gets one continuation after all of those results, not one reply per tool.

```bash
npm run chef:eval -- --scripted-only          # no API spend
CHEF_EVAL_IDS=slow-pasta,grocery npm run chef:eval
CHEF_EVAL_BUDGET_USD=6 npm run chef:eval -- --judge
```

Objective checks are pass/fail. `--judge` writes separate 1–5 scores and does not change the pass rate. The writeup lands in `docs/CHEF_TEXT_EVAL.md`. Full transcripts stay in `chef-evals/results/`, which is gitignored.
