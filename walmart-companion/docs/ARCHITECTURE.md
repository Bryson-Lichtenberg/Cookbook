# Walmart Companion — architecture and contracts

Single-user, LAN-only helper that walks a Mealie shopping list one item at a time and opens Walmart searches. Mealie is the source of truth for list contents. Walmart is the source of truth for the cart. The companion never writes to Mealie and never fetches Walmart or Sam's Club pages.

## Decisions

| Decision | Choice | Why |
|---|---|---|
| Location | `Cookbook/walmart-companion/`, sibling to the Mealie Compose setup | Plan layout; Mealie files untouched |
| Frontend | React 19 + TypeScript + Vite, built to `dist/` | Plan default; no existing frontend stack in repo |
| Server | Node 24 `node:http`, TypeScript run via Node's built-in type stripping, zero runtime deps | Small surface, no build step for the server |
| Origin | Server serves `dist/` and `/api/*` on one port | No CORS, cookie auth works |
| Runtime | Second service in root `compose.yaml` (`walmart-companion`), port 9926 | `docker compose up -d` starts everything; survives reboots like Mealie |
| Mealie access | Dedicated long-lived API token, server env only | Token never reaches the browser |
| LAN auth | Single passcode → HMAC-signed HttpOnly cookie | Mealie token sits behind the proxy, so LAN access needs a gate |
| Session state | Browser `localStorage`, versioned, keyed by list ID | Plan v1; no server state to lose |
| Meal plan state | One JSON file, `STATE_DIR/meal-plan.json`, on a bind-mounted volume (`data/walmart-companion/`) | Shared by phone and desktop, survives restarts; smallest change that fits a single-user server with no database |
| Product picks | One JSON file, `STATE_DIR/product-picks.json` | Usual product per item key and retailer, shared by phone and desktop. The server follows `walmrt.us` redirects only |
| Recipe index | Server memory + `STATE_DIR/recipe-cache.json`, refreshed from Mealie at most every 15 s, full records re-fetched only when `updatedAt` changes | A cold full fetch of ~750 recipes takes ~14 s; a warm refresh is one summary request |
| Mealie writes | Only: create a shopping list, add a recipe to a list, remove a recipe from a list (`POST /api/households/shopping/lists`, `…/{id}/recipe`, `…/{id}/recipe/{recipeId}`, `…/{id}/recipe/{recipeId}/delete`), and only from an explicit Build/Update tap. Never edits items, recipes or other lists | Mealie owns ingredient merging, units, notes and quantities |

## Installed Mealie API (v3.30.0, verified against local `/openapi.json`)

- `GET /api/households/shopping/lists?page=&perPage=` returns `{ page, per_page, total, total_pages, items: ShoppingListSummary[] }`. A summary has `id` and `name`.
- `GET /api/households/shopping/lists/{id}` returns `ShoppingListOut`: `id`, `name`, `listItems[]`, `recipeReferences[]`. Each recipe reference has `recipeId` and, when Mealie expands it, `recipe.name`. Unknown ID gives 404.
- `GET /api/households/shopping/items?queryFilter=shoppingListId="<uuid>"&page=&perPage=` returns the same pagination envelope with `ShoppingListItemOut` items.
- `ShoppingListItemOut` fields used: `id`, `shoppingListId`, `quantity` (number, default 1), `unit` (`{name, pluralName, abbreviation, pluralAbbreviation, useAbbreviation}` or null), `food` (`{name, pluralName}` or null), `note` (string or null), `display` (string), `checked`, `position`, `label` (`{name}` or null), `recipeReferences[]` (`recipeId` only).
- Auth is `Authorization: Bearer <token>`. A bad token gives 401.

Sanitized real sample from the user's "Groceries" list (built by the phone app's **Add all ingredients**, which defaults to quantity 1 without units):

```json
{ "id": "79fd280c-…", "shoppingListId": "c9ef1722-…", "display": "1 salt", "quantity": 1.0,
  "note": "", "checked": false, "position": 0, "food": { "name": "salt" }, "unit": null,
  "label": { "name": "Spices" }, "recipeReferences": [{ "recipeId": "e2badd41-…" }] }
```

Non-food items (typed directly into Mealie) have `food: null` and carry their text in `note`; `display` mirrors it.

## Companion HTTP API

Types live in `shared/types.ts`. Every error body is `ApiError` (`{ error, message }`). Only the listed methods are allowed; anything else under `/api` is `405 method_not_allowed` (wrong method on a known route) or `404 not_found`. JSON responses carry `Cache-Control: no-store`. No CORS headers are ever sent.

| Route | Auth | Success | Errors |
|---|---|---|---|
| `GET /api/health` | no | `200 { ok: true }` | — |
| `GET /api/session` | no | `200 SessionStatusResponse` | — |
| `POST /api/login` body `LoginRequest` | no | `204` + `Set-Cookie` | `400 bad_request`, `401 invalid_passcode`, `429 rate_limited`, `403 forbidden_origin` |
| `POST /api/logout` | no | `204` + clearing `Set-Cookie` | `403 forbidden_origin` |
| `GET /api/shopping-lists` | cookie | `200 ShoppingListsResponse` | `401 unauthorized`, `502 mealie_auth_failed`, `503 mealie_unavailable`, `502 mealie_bad_response` |
| `GET /api/shopping-lists/:id/items` | cookie | `200 ShoppingItemsResponse` | as above, plus `400 bad_request` (id not a UUID), `404 list_not_found` |

Auth details:

- Passcode from `COMPANION_PASSCODE`; compared in constant time.
- Cookie `wc_session`: `HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` (30 days), no `Secure` because the LAN is plain HTTP. The value is stateless (`expiry.hmacSHA256(secret, expiry)`), so it survives server restarts. Changing `COMPANION_SESSION_SECRET` logs everyone out.
- Failed logins are rate limited per socket address: after 5 failures inside 15 minutes, further attempts get `429` with `retryAfterSeconds` for 5 minutes. Under Docker Desktop for Mac every LAN client arrives from the VM gateway (`192.168.65.1`), so in practice the limit is global. That is accepted for a single-user app: it caps passcode guessing and only delays new sign-ins.
- `POST` requests with an `Origin` header that does not match the request `Host` get `403 forbidden_origin`.
- Login body limited to 4 KB; non-JSON or missing `passcode` gives `400`.

Mealie error mapping: network failure, timeout (8 s), or Mealie 5xx gives `503 mealie_unavailable`. Mealie 401/403 gives `502 mealie_auth_failed` (server misconfiguration, not the shopper's fault). An unparseable or wrongly shaped body gives `502 mealie_bad_response`. Pagination is followed until `page >= total_pages`, with a hard stop at 50 pages.

### Recipes and meal plan

All routes below need the cookie (`401 unauthorized` otherwise) and map Mealie failures as above. Every request with a method other than `GET`/`HEAD` gets the `Origin` check. JSON bodies are limited to 16 KB; a non-JSON or wrongly shaped body gives `400 bad_request`. Recipe and list IDs in paths must be UUIDs (`400 bad_request`).

| Route | Success | Notes |
|---|---|---|
| `GET /api/recipes` | `200 RecipeIndexResponse` | Gzipped when the client accepts gzip. Mealie down: the saved index with `stale: true`, or `503` when there is none. Recipes tagged `TEST` are left out. |
| `GET /api/recipes/:slug` | `200 RecipeDetailResponse` | `404 recipe_not_found`. Slug: `[a-z0-9-]+`. |
| `GET /api/recipe-images/:recipeId/:size?v=<image>` | `200` image bytes | `size` is `tiny`, `min` or `original` (Mealie `tiny-original.webp`, `min-original.webp`, `original.webp`). With `v`: `Cache-Control: private, max-age=31536000, immutable`; without: `private, max-age=300`. Mealie 404 → `404 not_found`. |
| `GET /api/meal-plan` | `200 MealPlanResponse` | No Mealie call. |
| `POST /api/meal-plan/recipes` body `AddPlanRecipeRequest` | `200 MealPlanResponse` | Appends; already present → unchanged plan. `404 recipe_not_found` when the index is loaded and lacks the ID. |
| `PATCH /api/meal-plan/recipes/:recipeId` body `UpdatePlanRecipeRequest` | `200 MealPlanResponse` | `404 recipe_not_found` when not in the plan. |
| `DELETE /api/meal-plan/recipes/:recipeId` | `200 MealPlanResponse` | Absent → unchanged plan. |
| `PUT /api/meal-plan/order` body `ReorderPlanRequest` | `200 MealPlanResponse` | Must be a permutation of the plan's IDs, else `400`. |
| `POST /api/meal-plan/reset` `{deleteGroceryList?}` | `200 ResetPlanResponse` | Archives the active plan (last 20 kept) and starts an empty one. Without `deleteGroceryList` the old Mealie list is untouched. With `deleteGroceryList: true` the server first deletes the plan's linked Mealie list (`DELETE /api/households/shopping/lists/{id}`; a 404 counts as already gone) and returns it as `deletedList`. If the delete fails, the plan is left unchanged. The list ID always comes from the stored plan, never from the request. |
| `POST /api/meal-plan/grocery-list` body `GroceryListRequest` | `200 GroceryListResponse` | See below. `400 plan_empty`, `404 grocery_list_gone`. |

Meal plan rules:

- `scale` is the batch multiplier Mealie applies (`recipeIncrementQuantity`). Valid: finite, `0.1 ≤ scale ≤ 50`, stored rounded to 3 decimals; default 1.
- `groceryStatus`: `none` without a link; `current` when the link's `entries` equal the plan's entries (same recipe IDs, same scales, order ignored); otherwise `outdated`.
- All plan mutations and grocery builds run one at a time (a single in-process queue). The file is written atomically (temp file + rename) before the response.
- Grocery build:
  - `current` (any mode): `GET` the linked list. It exists → `action: 'unchanged'`, no writes, so a second tap never duplicates quantities. It is gone → behave like `create`.
  - `none`, or `mode: 'create'`: create a list named `Meal Plan — YYYY-MM-DD` (server local date; ` (2)`, ` (3)`… when that name already exists), then one bulk `POST …/{id}/recipe` with every entry's `recipeId` and `recipeIncrementQuantity: scale`. Link it (`action: 'created'`). A previously linked list is left as it is.
  - `outdated` with `mode: 'update'`: `GET` the linked list (`404 grocery_list_gone` if missing; the link is kept so the UI can offer Create). For every recipe in the plan or in the link's `entries`, take `have` = that recipe's `recipeQuantity` in Mealie's `recipeReferences` (0 when absent) and `want` = the plan scale (0 when removed). `want > have` → `POST …/recipe/{recipeId}` with `recipeIncrementQuantity: want − have`; `want < have` → `POST …/recipe/{recipeId}/delete` with `recipeDecrementQuantity: have − want`. Differences under 0.001 are skipped. Recipes on the list that are in neither set, and manually added items, are never touched (`action: 'updated'`).
  - The link is saved as soon as a list is created, and its `entries` are rewritten after the recipe writes succeed, so a failure part-way leaves the plan `outdated` and a later Update converges on Mealie's real quantities.
- Verified on Mealie v3.30.0 (2026-11-08, throwaway list): adding recipe A at 1.5 and B at 1 merged shared foods by food + unit (900 g chicken × 1.5 + 900 g = 2250 g) and recorded `recipeQuantity` 1.5 / 1 on the list's `recipeReferences`; `+0.5` made A 2.0; `delete` with 2 removed exactly A's share and its reference.

Recipe mapping rules (server, deterministic):

- `book`: `extras.sourceBookTitle` cut at the first `:` and with a trailing ` Cookbook` removed. `section`: `extras.sourceSection`. Display tags/sections fold case and a trailing `s` (`Dessert`/`Desserts` → `Desserts`).
- `yield`: `recipeServings > 0` → `{ recipeServings, 'servings' }`; else `recipeYieldQuantity > 0` → `{ recipeYieldQuantity, recipeYield || 'items' }`; else absent.
- Time: Mealie `totalTime`, else `prepTime` + `cookTime`, else a `Timing` note that starts with `Header cook time N(–M)? minutes|hours` (the cookbook's printed header). `totalMinutes` is the upper bound.
- `nutrition`: `extras.nutritionBasis` (`per serving`, `per recipe`, else `unknown`), with `calories` and `proteinGrams` parsed from Mealie `nutrition` when they are plain numbers. Per-serving filters and sorts use only `basis: 'per serving'`. Nothing is recalculated.
- Facets (`inferred: false` unless noted):
  - `meal`: from section/tags — `Breakfast`; `Main` (Meals, Proteins, Burgers, Pasta & Rice Dishes, Pizza & Flatbreads, Pizzas & Breads, Sandwiches…, Burritos…, Chicken, Chicken Nuggets, Dinner, Lunch, Sushi & Spring Rolls, Crunch Wraps & Tacos, 500 Calorie Meal Prep, Meal Prep Dishes); `Dessert` (Desserts, Sundae Fun Day, Splendid Soft Serve, Crunchy Cereal Creations, Base Flavors, the Ninja Creami tag); `Snack` (Quick Snacks); `Sauce & side` (Sides, Low Cal Sauces, French Fries); `Drink` (Coffee, Smoothies & Drinks). Other sections (Recipes, Fan Favorites, Unique Twists, Miscellaneous) get no meal facet.
  - `method`: Mealie tools `Slow Cooker`, `Air Fryer`, `Ninja Creami`, `Blender`, `Waffle Maker`, `Donut Pan`. Inferred from instruction text: `Oven` (preheat/bake/broil/oven), `Stovetop` (skillet/saucepan/stovetop/pot/simmer/boil/sauté/medium heat), `No-cook` (none of the heat words and no heat tool).
  - `use`: `Meal prep` from the book (Stealth Health Meal Prep Cookbook, MEAL PREPPED) or section (500 Calorie Meal Prep, Meal Prep Dishes); `Quick` when `totalMinutes ≤ 30`; `High protein` when per-serving protein ≥ 35 g; `Freezer-friendly` inferred when instructions or notes mention storing in the freezer (not Ninja Creami pints).

## Item mapping rules (server)

- `name`: trimmed `food.name` (`nameSource: 'food'`), else trimmed `note` (`'note'`), else `display` with a leading number and a directly following unit word for that item's unit stripped (`'display'`), else `"Unnamed item"` (`'fallback'`). Collapse internal whitespace. Never invent names.
- `quantityText`: quantity formatted without trailing zeros (`1.5`, `2`, `0.25`), then the unit. Unit text is the abbreviation when `useAbbreviation` is true and one exists, otherwise the name. Use the plural form when the quantity is not 1 and a plural exists. A quantity of 0 or less gives `""`, even with a unit: Mealie stores a recipe ingredient's null quantity (a printed range kept in the note) as 0. A unit with no quantity at all gives just the unit.
- `note`: trimmed `note`, omitted when empty or when it was used as `name`.
- `label`: `label.name` when present. `checkedInMealie`: `checked`.
- `searchTerm`: `name`. Search terms are never built from the full `display` line.
- `recipeNames`: recipe names resolved from the list's `recipeReferences` by `recipeId`; omitted when none resolve.
- `rawDisplay`: Mealie `display` when non-empty.
- `foodId`: `food.id` when the name came from the food (`nameSource: 'food'`). Used only as the browser's store-preference key; not part of change detection.
- Order: unchecked before checked, then `position`, then `label` (items without a label last), then `name` (case-insensitive), then `id`.

## Browser session (UI)

- `localStorage` key `walmart-companion:v1:session:<listId>`, plus `walmart-companion:v1:last` holding the last-used list ID. Demo mode uses list ID `demo`.
- Stored: `version: 1`, `listId`, `listName`, `source` (`'demo' | 'mealie'`), `createdAt`, `updatedAt`, `fetchedAt`, item snapshot (`ShoppingItem[]`), per-item `SessionItem` map, `activeItemId`, and `removedItems` (snapshots of items that disappeared from Mealie, kept for the summary). No credentials and no Walmart data.
- Saved synchronously on every state change, and again on `visibilitychange` and `pagehide`.
- Merging a fresh Mealie fetch into an existing session matches by item ID only, never by index. Unchanged items keep their status. New items start pending. Items whose display fields changed keep their status and are flagged, except a got-it item whose quantity changed, which goes back to pending. Removed items move to `removedItems`. The user chooses **Update and keep progress** or **Start fresh with the new list**; nothing is reset silently. If more than half of the saved items are gone, Start fresh is the recommended choice. A fetch with no changes skips the choice and only updates `fetchedAt`.
- The open Mealie list is checked automatically (at most every 15 seconds) on load, on returning to the tab, and on a back-forward cache restore. A detected change only shows **Review changes**; it is never applied without a tap.
- If Mealie is unreachable and a saved session exists, the UI keeps working from the snapshot and shows a "Mealie offline — using saved list from <time>" banner.
- An unchanged fetch also copies `foodId` onto the saved items, so sessions saved before food IDs were sent pick them up without a "changed" prompt.

## Store choice (UI)

- `SessionItem.retailer` (`'walmart' | 'samsclub'`, optional) is a trip-only choice inside the session. It is independent of `status` and survives merges, including a got-it item reopened by a quantity change.
- Remembered stores live in `walmart-companion:v1:retailers` as `{ version: 1, byKey: { [key]: { retailer, name, updatedAt } } }`, independent of any session or list.
- Keys, most specific first: `food:<Mealie food id>`, then `name:<NFKC, lowercased, whitespace-collapsed name>`. `fallback`-named items have no key and cannot be remembered. Saving writes the most specific key; forgetting removes the key that matched.
- Effective store = session choice, else remembered store, else Walmart. A switch that matches the remembered store clears the session choice, so the item follows the preference. Switching never writes a preference; only the **Remember** checkbox does.

## Store links

- Search: `new URL('https://www.walmart.com/search')` or `new URL('https://www.samsclub.com/search')` with `searchParams.set('q', term)`. Opened by a user tap; target depends on the navigation mode (default: same tab, no `target`). Never auto-opened and never framed. Sam's Club's `/search?q=` was verified to return its results page directly (HTTP 200, no redirect).
- Carts: `https://www.walmart.com/cart`, `https://www.samsclub.com/cart`.
- **Got it** is the shopper's self-report. The companion never claims to know cart state at either store.

## Product picks

A usual product for one shopping item at one retailer, so the shopper can open that product page or a one-tap Walmart add-to-cart link later. Stored in `STATE_DIR/product-picks.json` as `{ version: 1, picks: ProductPick[] }`, capped at 2000 (the oldest `updatedAt` is dropped). One pick per `key` and retailer. `key` is `food:<uuid>` or `name:` plus 1–200 characters. On load, invalid picks are dropped. A file that is not this shape is renamed to `product-picks.json.corrupt-<ms>` and the list starts empty. A missing file is an empty list. Saves and removes run one at a time, and the file is written atomically.

All three routes need the cookie (`401 unauthorized` otherwise). Any other method is `405` with `Allow`. JSON bodies are limited to 16 KB; a non-JSON body is `400 bad_request`.

| Route | Success | Body |
|---|---|---|
| `GET /api/product-picks` | `200 ProductPicksResponse` | Picks, most recently updated first. |
| `POST /api/product-picks` | `200 SaveProductPickResponse` | `SaveProductPickRequest`: `key`, `itemName`, `link` (pasted text), optional `quantity` (whole number 1–24, default 1). The retailer comes from the link. Saving the same key and retailer replaces that pick and moves it to the front. |
| `POST /api/product-picks/remove` | `200 ProductPicksResponse` | `RemoveProductPickRequest`: `key` and `retailer` (`walmart` or `samsclub`). A missing pick succeeds and the file is not rewritten. |

A link that is not a Walmart or Sam's Club product page is `400 invalid_product_link`. `walmrt.us` short links are the exception: the server follows that redirect, at most 3 hops, and parses the `Location` target. It never requests `walmart.com`, `samsclub.com`, or `goto.walmart.com`. Those URLs are parsed locally, including a `goto.walmart.com` link whose `u` parameter is the product URL. An unresolved short link fails the save and stores nothing.

The add-to-cart link (`walmartAddToCartUrls` in `shared/productLinks.ts`) is built in the browser from the stored product ids. The server does not call Walmart. The UI opens that link only when the shopper taps it.

## Browse, Meal Plan, Shop (UI)

- `App` is a tab shell with a bottom navigation bar: **Browse**, **Meal Plan** (count badge), **Shop**. Hash routes: `#/browse`, `#/plan`, `#/shop`, and a recipe preview overlay at `#/browse/r/<slug>` or `#/plan/r/<slug>`. Back/forward move between them. No hash → the last tab (`walmart-companion:v1:tab`), else Shop.
- All three tabs stay mounted, so filters, search text, shelf positions and shopping progress survive tab switches; the shell saves and restores window scroll per tab. The recipe preview is a fixed overlay with its own scroll, so the page behind it keeps its place.
- The Shop tab is the original shopping app (`ShopApp`), unchanged except for two props: a sign-in signal from the other tabs and a request to open a given list after a grocery build.
- Plan changes are optimistic in the UI and reconciled with the server response; the plan is re-read when the tab becomes visible.

## Chef

The CoreS3 voice path is documented in `docs/CHEF.md`. `POST /api/chef/calls` takes a device token, not the browser cookie. It is absent (404) unless `CHEF_ENABLED` is set. Chef reads and writes the meal plan only through the `MealPlanService` created in `app.ts`.

## File ownership

| Path | Owner |
|---|---|
| `shared/**`, `docs/**`, `package.json`, `tsconfig*.json`, `vite.config.ts`, `vitest.config.ts`, `index.html`, `Dockerfile`, `README.md`, root `compose.yaml`, `.env*` | orchestrator |
| `src/App.tsx`, `src/ShopApp.tsx`, `src/components/BottomNav.tsx`, `src/lib/api.ts`, `src/lib/routes.ts` | orchestrator (shell integration) |
| `src/browse/**` | `walmart-ui` worker (Browse) |
| `src/plan/**` | `walmart-ui` worker (Meal Plan) |
| other `src/**`, `tests/ui/**` | `walmart-ui` worker |
| `server/**`, `tests/server/**` | `mealie-adapter` worker |
