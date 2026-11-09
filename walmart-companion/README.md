# Walmart Shopping Companion

A phone web page with three tabs along the bottom: **Browse**, **Meal Plan** and **Shop**.

- **Browse** shows your Mealie cookbook recipes as photo cards. Search, filter, open a recipe, and tap **+** to add it to the meal plan.
- **Meal Plan** is the set of meals you are buying groceries for next. It has no dates. Set servings, then build one Mealie grocery list from it.
- **Shop** walks one Mealie shopping list item by item. For each item you pick **Walmart** or **Sam's Club**, open that store's search, add a product there yourself, come back, and tap **Got it** or **Skip**. Checkout happens entirely on the store's own site.

**Phone URL (home Wi-Fi):** http://192.168.1.196:9926
**On the Mac:** http://localhost:9926

The IP is this Mac's current Wi-Fi address. If the router hands out a new one, see [Troubleshooting](#troubleshooting).

## Start and stop

The companion runs as a second service next to Mealie in the root `compose.yaml`. From the `Cookbook/` folder:

```bash
docker compose up -d                                  # start Mealie + companion (both restart with Docker Desktop)
docker compose ps                                     # status; both should say "healthy"
docker compose logs -f --tail=50 walmart-companion    # companion logs (method, path, status only)
docker compose stop walmart-companion                 # stop only the companion; Mealie keeps running
docker compose up -d --build walmart-companion        # rebuild after code changes
```

Nothing needs to be run per grocery session. If Docker Desktop is running, the companion is up.

## Sign in

The page asks for a passcode before it shows Mealie lists. The passcode is in `walmart-companion/.env`:

```bash
grep COMPANION_PASSCODE walmart-companion/.env
```

To change it, edit that line and run `docker compose up -d walmart-companion`. Sign-in lasts 30 days per browser. Changing `COMPANION_SESSION_SECRET` signs out every device.

**Demo: 5 ingredients** works without signing in and without Mealie. Use it to test the Walmart round trip.

## Browse and Meal Plan

1. Tap **Browse**. With no search, you see shelves (Recently added, Slow cooker, Meal prep, High protein, Pasta & rice, Breakfast, Desserts, Discover) and then every recipe. Swipe a shelf sideways; **See all** opens it as a full grid. **Shuffle** on Discover deals a new random set.
2. Search by recipe name, cookbook or ingredient, for example `alfredo` or `cottage cheese`. The chips under the search box are quick filters. **Filters** opens the full set: meal type, cooking method, use (meal prep, quick, high protein, freezer-friendly), cookbook, calories and protein per serving, photos only, and sort order.
3. Tap a card to preview it: photo, cookbook, time, servings, and tabs for **Ingredients**, **Instructions**, **Equipment** and **Nutrition**. **Add to Meal Plan** adds it, and **Open in Mealie** opens the recipe in Mealie. The phone's Back button closes the preview and returns you to the same place in Browse.
4. The **+** on a card turns into a green check when the meal is in your plan. The pill at the bottom (“3 meals selected · View plan”) and the badge on **Meal Plan** show the count.
5. In **Meal Plan**, use **−**/**+** to change servings. Quantities scale with the recipe. A recipe without a printed serving count changes in half batches. Reorder or remove meals there too.
6. Tap **Build Grocery List**, then **Create list**. The companion creates a Mealie list named `Meal Plan — <today's date>` and adds every meal through Mealie's own “add recipe to list”, at the servings you chose, so Mealie combines matching ingredients. It then opens that list in **Shop**, and the Walmart / Sam's Club flow works as before.
7. The plan stays after the list is built, so you can see what you bought food for. Tapping Build again with no changes just reopens the same list and adds nothing twice. If you change the plan afterwards, you choose between **Update that list** and **Create a new list**. Update adds or removes only this plan's recipes on that list, and leaves anything you added to it by hand alone.
8. **Clear Meal Plan** empties the plan for the next grocery batch, after you confirm. If you built a grocery list from it, choose **Clear plan and list** to also delete that list from Mealie (including anything you added to it by hand), or **Keep the list**. The old plan is archived on the server (the last 20 are kept).

The meal plan is stored on the companion server (`data/walmart-companion/meal-plan.json`), so the phone and the Mac see the same plan, and it survives reloads and restarts. Recipes and photos come from Mealie. A recipe imported into Mealie shows up in Browse within about 15 seconds, on the next refresh or when you switch back to the tab. Recipes without a photo in their cookbook show a tinted placeholder.

**About filters:** meal type comes from the cookbook section a recipe was printed in. Slow cooker, air fryer and the other appliances come from Mealie's tools. Oven, stovetop, no-cook and freezer-friendly are worked out from the instruction text and are marked **≈**. Calorie and protein filters and sorts only include recipes whose cookbook prints nutrition **per serving**. Recipes whose nutrition basis is not stated still show their numbers in the preview, with a note, but are left out of those filters.

## Shopping flow

1. In Mealie (or the Mealie Recipes app), add recipe ingredients to a shopping list, e.g. **Groceries**.
2. On the phone, open the companion, sign in, and tap the list.
3. For each item: pick the **Store** (Walmart or Sam's Club), check or edit the **Search phrase**, tap **Search Walmart** or **Search Sam's Club**, pick a product, add it to that store's cart, then come back and tap **Got it**. Tap **Skip** to come back to it later.
4. **View all items** jumps to any item. **Prev** (bottom left) goes to the previous item.

The bar at the top of the shopping and summary screens has **Refresh from Mealie** (pull the latest list now) and **Change list** (back to the list of Mealie lists). On the list built from your current Meal Plan it also has **Clear list**, which deletes that list from Mealie and clears the Meal Plan, after you confirm. The bar also shows when the list was last synced. Each time the companion opens or you switch back to it, it checks Mealie quietly. If the list changed, a **Review changes** button appears; nothing changes until you tap it.
5. When nothing is pending, the summary leads with **Finish shopping**: a cart button for each store you assigned items to (**Open Walmart cart**, **Open Sam's Club cart**), and on Android **Open Walmart app** to add extras and schedule pickup or delivery. It also shows Got it / Skipped / Pending counts, the items grouped by store (for example **Walmart — 12 items**, **Sam's Club — 7 items**; tap a group to list its items), and **Review skipped**. The groups show where you chose to shop, not what is in either cart.

## Walmart or Sam's Club

Every item starts on **Walmart**. Tap **Sam's Club** under the item to search there instead. That choice is for this trip only.

To make it stick, tick **Remember Sam's Club for <item>**. The preference is saved on the phone, separately from shopping progress, and applies to every list, every new session, and every refresh. It is keyed by the Mealie food, so "ground beef" from any recipe follows it. Items without a Mealie food (typed straight into the list) are remembered by their name instead.

Switching an item's store later does not touch the saved preference. The item shows "Saved preference: Sam's Club. This change is for this trip only." Tick the box again to save the new store, or untick it to forget the preference. **New session** and **Start fresh** clear trip-only choices and keep remembered ones. Store choice never changes Got it / Skip / Pending.

To pick up an interrupted trip, open the companion again. It returns to the item you were on, or offers **Resume** on the list screen.

**Got it is your own confirmation.** The companion cannot see your Walmart cart and never claims to. The one exception is an add-to-cart tap (see [Usual products](#usual-products)), which marks the items Got it for you.

Progress is saved in the phone browser after every tap. Leaving the page, switching apps, refreshing, or closing the browser does not lose it. Clearing the browser's site data does. Progress does not sync between devices.

When a refresh finds nothing new, the companion says "Up to date" and keeps going. When the list changed, it asks whether to **Update and keep progress** (new Mealie items are added as pending, removed and changed items are listed) or **Start fresh with the new list**. If most of your saved items are gone, for example after you cleared the list in Mealie and added new recipes, **Start fresh** is the recommended (blue) choice. An item you marked Got it whose quantity then changed, such as chicken going from 10 to 20 ounces after a second recipe, goes back to pending so you can buy the extra. If Mealie is down, the companion keeps working from the saved copy and shows a "Mealie offline" banner.

Shopping never changes Mealie. Checked items in Mealie stay as they are, and the companion's Got it does not check anything off in Mealie. The only Mealie changes the companion ever makes are the grocery-list builds and updates you confirm in **Meal Plan**.

## Usual products

The companion can't see what you add on walmart.com or samsclub.com, so it learns your usual product for an item when you tell it:

1. Search as usual and open the product you want.
2. On the product page, tap **Share → Copy link** (or copy the address bar).
3. Back in the companion, open **Remember the product you picked** under the item, paste the link, set **Packages to add** (default 1), and tap **Save product**.

Like remembered stores, the usual product is keyed by the Mealie food (or by the item name for items without a food), so it applies to that food in every list. Each item can have one Walmart product and one Sam's Club product; the link's site decides which. Usual products are saved on the companion server (`product-picks.json` in the state folder), so every device sees them.

Next time the item comes up:

- **Walmart:** **Add to Walmart cart** opens Walmart's own add-to-cart link for that product, then marks the item Got it and moves on. **View product** opens the product page instead.
- **Sam's Club:** Sam's Club has no add-to-cart link, so **Open product** goes straight to the product page, skipping the search.
- **All at once:** when several pending Walmart items have a usual product, a card at the top of the shop screen (and in **Finish shopping**) offers **Add N to Walmart cart**: one link that adds all of them (25 per link), then marks them Got it and badges them **Sent to cart** in the summary.

Walmart's link adds to whatever cart is signed in to walmart.com in that browser, on top of what's already there. If a product is out of stock or discontinued, Walmart shows an error for that item. Check the cart, then tap **Change** on the item to save a new link. **Forget** goes back to searching.

## Store links

**Samsung Internet is the supported browser.** Chrome cannot reach the Mac while the phone's Victory Shield VPN is on; Samsung Internet can. Store pages open in the same browser, so your Walmart and Sam's Club sign-ins and carts carry over, and the Walmart cart also shows up in the Walmart Android app. The companion never sees or stores either store's password, cookies, or cart.

| Store | Search | Cart |
|---|---|---|
| Walmart | `https://www.walmart.com/search?q=<your phrase>` | `https://www.walmart.com/cart` |
| Sam's Club | `https://www.samsclub.com/search?q=<your phrase>` | `https://www.samsclub.com/cart` |

Phrases are URL-encoded the same way for both. The **Store pages open in** setting (on the list screen and under each item) controls where they open, for both stores. The choice is saved on the phone.

| Mode | Behavior |
|---|---|
| **This tab (press Back to return)** (default) | The store page replaces the companion in the current tab. Press Back until the companion returns; it reopens on the same item. |
| **One store tab (reused)** | The first search opens a tab named `walmart-companion-walmart`. Later searches and carts, for either store, load in that same tab. Switch back to the companion with the tabs button. If the browser refuses to reuse it, you get a new tab per search. |
| **New tab each time** | The original behavior. |

Reuse needs the Walmart tab to keep its link to the companion tab, so that mode opens Walmart without `noopener`. In theory Walmart's page could redirect the companion tab. The companion holds no secrets in the page, and your referrer is still hidden.

**Open Walmart app** (Android only) uses a standard Android `intent:` link to launch the Walmart app (`com.walmart.android`). If the app isn't installed, it opens walmart.com/cart instead.

On plain `http://` LAN pages the browser usually blocks the clipboard API, so **Copy search** falls back to an older copy method. If it says "Copy failed", long-press the search box and copy manually.

The companion does not call Walmart or Sam's Club APIs, scrape either site, embed their pages, compare prices, or automate checkout. The only store request the server makes is to follow a `walmrt.us` short link you paste, to learn which product it points to. Add-to-cart links (`https://affil.walmart.com/cart/addToCart?items=<id>|<qty>,…`) are opened only by your tap, in your browser; the companion never clicks for you and never sees whether Walmart accepted the items.

## Security

- The Mealie API token is a dedicated token named `walmart-companion`. It lives only in `walmart-companion/.env` (git-ignored, mode 600) and inside the container. The browser never receives it.
- Mealie tokens carry the full permissions of the user who created them. Mealie v3.30.0 has no read-only tokens. The companion server reads recipes and lists, and writes only when you build or update a meal-plan grocery list: it creates a shopping list and adds or removes recipes on it. It never edits recipes, list items or other lists. To revoke the token, delete `walmart-companion` under Mealie → Profile → API Tokens, then create a new one and update `.env`.
- The login cookie is `HttpOnly` and `SameSite=Strict`. Five wrong passcodes in 15 minutes lock sign-in for 5 minutes, even with the right passcode. Docker Desktop makes every LAN device look like the same address (`192.168.65.1`), so the lock applies to **all devices**, not just the one that guessed wrong. Devices already signed in are not affected. Cross-origin `POST`s are rejected, and no CORS headers are sent.
- Traffic is plain HTTP on the home network. Use it only on trusted Wi-Fi. Do not port-forward 9926 or put it behind a public tunnel.
- Mac-only mode: set `COMPANION_BIND_HOST=127.0.0.1` in the root `.env`, then run `docker compose up -d walmart-companion`.

## Development

```bash
cd walmart-companion
npm install
npm run check          # typecheck + all tests + production build
npm test               # all tests
npm run test:ui        # UI tests only (jsdom)
npm run test:server    # server tests only (fake Mealie, no network)
npm run build && npm start   # run locally on :9926 against MEALIE_URL in .env
npm run dev:server & npm run dev:ui   # Vite dev server on :5173, proxying /api to :9926
```

Layout:

| Path | Contents |
|---|---|
| `shared/types.ts` | API and session types shared by server and UI |
| `server/` | Node 24 `node:http` server, no runtime dependencies. It runs TypeScript directly. |
| `src/App.tsx` | App shell: Browse, Meal Plan and Shop tabs, hash routes, shared sign-in |
| `src/browse/` | Recipe shelves, search, filters, recipe preview |
| `src/plan/` | Meal Plan screen, servings, grocery list build and update |
| `src/ShopApp.tsx`, `src/components/`, `src/lib/` | Shop: list picker, shopper, summary, session storage, store links |
| `../data/walmart-companion/` (in the container: `/app/state`) | Saved meal plan, usual products and recipe cache. Not committed. |
| `tests/server/`, `tests/ui/` | Vitest suites |
| `docs/ARCHITECTURE.md` | Decisions, verified Mealie API mapping, companion API contract |
| `docs/BUILD_PLAN.md` | The original build plan |

## Troubleshooting

| Symptom | Fix |
|---|---|
| Phone can't load the page | Use Samsung Internet. A phone VPN (key icon in the status bar) blocks Chrome from reaching the Mac; Chrome shows `ERR_TOO_MANY_RETRIES`. Type the full address including `http://`. Chrome may silently switch a bare address to `https://`, which this server does not speak. If Chrome warns "Connection is not secure", tap **Continue to site**. `docker compose logs --tail=20 walmart-companion` shows `looks like an https:// request` when that happens. Also check that the phone and Mac are on the same Wi-Fi, that `docker compose ps` shows the companion healthy, and that `ipconfig getifaddr en0` still prints `192.168.1.196`. |
| Nothing works after a Mac restart | Docker Desktop must be running. Turn on Docker Desktop → Settings → General → **Start Docker Desktop when you sign in to your computer**. Both containers restart on their own once Docker is up. |
| Works, then stops after the Mac is idle | The Mac went to sleep. While plugged in, turn on System Settings → Battery → Options → **Prevent automatic sleeping on power adapter when the display is off**. |
| Mac IP changed | Use the new IP in the phone URL. The companion needs no config change. Mealie's own `MEALIE_BASE_URL` in the root `.env` should be updated too. |
| "Mealie rejected the server credentials" | The `walmart-companion` token was deleted or expired. Create a new one in Mealie and update `MEALIE_API_TOKEN`, then run `docker compose up -d walmart-companion`. |
| "Mealie offline" banner | Mealie is down or restarting. Check `docker compose ps`. Saved progress keeps working. |
| "UI not built" | The image was built without the UI. Run `docker compose up -d --build walmart-companion`. |
| "Too many login attempts" | Wait 5 minutes, or run `docker compose restart walmart-companion` (the lockout is kept in memory; Mealie is not affected). |
| List missing items or shows an old list | Check the list name above the item. If it's the wrong list, tap **Change list** and pick the right one. Otherwise tap **Refresh from Mealie**, then **Update and keep progress** or **Start fresh with the new list**. |
| Every item says `Need: 1` | The Mealie Recipes app added the recipes without quantities. See [Known limitations](#known-limitations). |

## Known limitations

- Quantities come from Mealie. The Mealie Recipes app's **Add all ingredients** adds every item as quantity `1` unless its exact-quantities setting is on, so the companion shows `Need: 1`.
- Search phrases start from the Mealie food name. Edits apply only to the current session and are not saved back to Mealie.
- Progress and remembered stores live in one browser on one device.
- Walmart search links open in Samsung Internet, not the Walmart app. That's the intended flow: the cart is shared with the app through your Walmart account (verified on the phone).
- Tab reuse is proven in desktop Chromium. Samsung Internet's behavior is pending a phone test.
