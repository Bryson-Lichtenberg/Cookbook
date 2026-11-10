# Chef display

The CoreS3 shows an animated face most of the time. When Chef has looked up one specific recipe, it shows that recipe's cookbook photo and a short facts strip instead. A tap on the screen still ends the call, whichever view is up.

The face runs entirely on the device from the call flags it already has. The companion decides only when a recipe card is shown, and it composes the card image. The device never sees the Mealie token, the recipe index, or any external URL.

## Who decides what is on screen

The companion keeps one display state per live call. Only results from Chef's own tools change it, one model response at a time:

| Tool results in one response | Display |
| --- | --- |
| `getRecipeDetails` succeeded for exactly one recipe | That recipe's card |
| `getRecipeDetails` succeeded for two or more different recipes | Face (a comparison has no single focus) |
| Otherwise, any successful `searchRecipes`, `getMealPlan`, `previewGroceryListAction` or `buildGroceryList` | Face |
| Anything else, including failed tools, proposals and device tools | No change |

A recipe card also returns to the face 3 minutes after Chef last looked that recipe up, and always when the call ends. Looking up the recipe already on screen keeps the same sequence number, so the device does not download the card again.

Transcripts and recipe names in speech never change the screen.

## Device protocol (version 1)

Both endpoints use the same `Authorization: Bearer <CHEF_DEVICE_TOKEN>` as `/api/chef/calls`, with the same lockout after repeated failures. They do not count against the call budget. The browser session cookie does not authorize them.

`session` is the call id the device sent as `X-Chef-Session` (8 to 32 characters of `A-Za-z0-9-`). Only a call that is still live has a display state.

### `GET /api/chef/display?session=<id>&after=<sequence>`

- `200` with a display state when its `sequence` is greater than `after`.
- `204` when nothing changed since `after`.
- `404` when the session is not a live call. The device shows the face.
- `400` for a malformed session or `after`.

```json
{ "version": 1, "sessionId": "948e8b10", "sequence": 0, "mode": "face" }
```

```json
{
  "version": 1,
  "sessionId": "948e8b10",
  "sequence": 3,
  "mode": "recipe",
  "recipeId": "1c6d0c5e-6d8f-4a59-9b1e-3d1f2b8f9a10",
  "title": "Garlic Butter Chicken Alfredo",
  "proteinGrams": 47,
  "calories": 515,
  "nutritionBasis": "per serving",
  "timeText": "1 hr 20 min",
  "hasPhoto": true,
  "card": {
    "path": "/api/chef/display/card?session=948e8b10&sequence=3",
    "width": 320,
    "height": 240,
    "format": "rgb565be",
    "bytes": 153600
  },
  "expiresAt": "2026-11-10T09:30:00.000Z"
}
```

`proteinGrams`, `calories` and `nutritionBasis` appear only when the cookbook gives them per serving. `timeText` appears only when the recipe has a time. The sequence starts at 0 for each call and only increases.

### `GET /api/chef/display/card?session=<id>&sequence=<n>`

- `200` with exactly 153,600 bytes: a 320×240 screen in RGB565, big-endian, row-major. Headers: `Content-Type: application/octet-stream`, `Content-Length: 153600`, `X-Chef-Card: rgb565be;320x240`, `Cache-Control: no-store`.
- `409` when `sequence` is not the call's current recipe card (it changed, expired, or is a face).
- `404` when the session is not a live call.
- `503` when the card could not be composed. The device keeps the face.

### Device rules

- Poll only while a call is connected, about every 500 ms, with `after` set to the last sequence applied.
- Drop any response whose `sessionId` is not the current call, or whose `sequence` is not newer than the last one applied. Drop anything that arrives after the call ended.
- Show a card only once all 153,600 bytes have arrived. Until then, keep the face.
- On `404`, on a failed card download, or after three failed polls in a row, show the face.

## Card image

The companion fetches the recipe's `min-original.webp` from Mealie by validated recipe id, crops it to fill the photo area, and draws the title and facts strip. Recipes without a photo get a consistent labeled card ("No photo in the cookbook") instead of an unrelated image; a photo that fails to load, decode, or arrive in time gets the same card labeled "Photo unavailable". Cards are cached in memory by layout version, recipe id, Mealie image key, and the exact text drawn on the card.

## Limitations

- During a call the CoreS3 has almost no spare CPU, so its display tasks run only in leftover time. On the device, a card appeared 3–7 seconds after the `getRecipeDetails` result, and an occasional poll timed out and was retried.
- A general question that calls no recipe or plan tool keeps the current card until the 3-minute timeout or the call ends.
- The screen never dims.
