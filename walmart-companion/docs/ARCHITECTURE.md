# Walmart Companion — architecture and contracts

Single-user, LAN-only helper that walks a Mealie shopping list one item at a time and opens Walmart searches. Mealie is the source of truth for list contents. Walmart is the source of truth for the cart. The companion never writes to Mealie and never talks to Walmart servers.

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
| Mealie writes | None. Only `GET` requests to Mealie | Plan v1 |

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

## File ownership

| Path | Owner |
|---|---|
| `shared/**`, `docs/**`, `package.json`, `tsconfig*.json`, `vite.config.ts`, `vitest.config.ts`, `index.html`, `Dockerfile`, `README.md`, root `compose.yaml`, `.env*` | orchestrator |
| `src/**`, `tests/ui/**` | `walmart-ui` worker |
| `server/**`, `tests/server/**` | `mealie-adapter` worker |
