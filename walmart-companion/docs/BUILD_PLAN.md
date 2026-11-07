# Walmart Shopping Companion — Cursor Build Plan (Opus Orchestrator + Grok Subagents)

**Project:** `cookbook` (existing local Mac project)  
**Status:** Ready for implementation; subagent execution protocol added  
**Scope:** Single-user, local-first Mealie → Walmart guided grocery shopping  
**Priority:** Functional Samsung/Android proof of concept first; integration second  
**Prepared:** 2026-11-07  
**Revision:** 2 — orchestrated implementation with model-pinned subagents

## 0. Mission and context

The user has installed and connected a local Mealie server to an Android phone. One recipe (a Ninja Creami vanilla example) was successfully imported and is visible on the phone. Cursor is separately working on making Mealie's **Add all ingredients** operation populate a shopping list. Do not redo the recipe-import pipeline or modify Mealie internals for this companion.

The user misses Mealime's guided Walmart grocery workflow. They want to select recipes in Mealie, generate one shopping list, then sequentially search Walmart for every ingredient, manually select/add a product in Walmart, and click **Got it** or **Skip** to move to the next ingredient. They normally order Walmart pickup/delivery **from home**, not while physically shopping in-store. The Mac can run the local services during these sessions; no remote VPN or cloud deployment is needed.

**Deliverable:** A small, responsive shopping-companion web app, accessible from the Samsung phone over home Wi-Fi, plus test evidence and operating instructions.

**Non-goals for this build:** Cookbook PDF conversion, recipe imports, nutrition planning, rewriting Mealie, Walmart cart API, scraping Walmart products/prices, automation of product selection, auto-add-to-cart, login automation, checkout automation, public deployment, or a native Android application.

## 1. Product acceptance criteria

The MVP is complete when:

1. From the phone, the user can open the companion on the same Wi-Fi as the Mac.
2. The companion lists available Mealie shopping lists and can load the chosen list via the local Mealie API.
3. It shows one ingredient at a time with its **name**, **required quantity/unit**, **notes**, and **progress** (`3 of 17`).
4. The user can edit the *Walmart search phrase* without editing the original Mealie item (e.g., `boneless skinless chicken breast` rather than `1.5 lb chicken breast`).
5. Tapping **Search Walmart** opens a real Walmart product-search page with that query. The user can choose a product and add it to their Walmart cart themselves.
6. The user returns to the companion and presses **Got it** or **Skip**, then sees the next pending ingredient. Provide **Previous**, **Retry search**, and a list overview to revisit skipped items.
7. Progress survives leaving the page, switching apps, refreshing, and the phone browser being closed and reopened (subject to available browser storage).
8. Completion summarizes completed, skipped, and unresolved items and offers **Open Walmart cart / website** for manual review and checkout.
9. No Mealie API key is exposed to the browser; no Walmart password/payment data passes through or is stored in the companion.
10. The user can complete a real small test order flow entirely on the phone, without running a manual script each time.

**Important semantic contract:** **Got it** means *the user says they added/handled the item*; it does **not** mean that the companion verified a Walmart cart addition. Never claim real-time cart verification.

## 1A. Mandatory Cursor agent orchestration protocol

**Top-level agent:** The user will open a normal Cursor Agent thread with **Claude Opus 5.5** selected. Treat Opus as the **orchestrator, systems integrator, and final reviewer**—not the default writer of every component. Opus owns architecture, contracts, security decisions, task decomposition, sequencing, integration, and final acceptance. It should **delegate bounded grunt implementation to Grok 4.7 subagents**, using actual Cursor subagent tools, not merely switching persona in one chat.

**Goals of delegation:** Conserve expensive orchestrator tokens, reduce serial implementation work, isolate low-level context, maintain code quality, and avoid concurrent file conflicts. Subagents still consume tokens; maximize value, not agent count. Use **at most two concurrent implementation subagents** and **one independent verification subagent** after the integration step. Do not create an agent for every tiny edit.

### 1A.1. Preflight: Opus does this before delegating

1. Read this whole plan; inspect the actual `cookbook` repository, `git status`, existing Mealie Compose/service configuration, project conventions, and the current status of the separate **Add all ingredients** fix. Do not overwrite another agent's changes or restart working services unnecessarily.
2. Confirm the selected parent model is Opus 5.5 in the Cursor model picker. In the local Cursor session, confirm subagent tooling is accessible. If unavailable, state the limitation and proceed in small, sequential changes rather than falsely claiming subagent delegation.
3. Identify whether the workspace has uncommitted changes. Preserve them. Prefer a fresh feature branch/checkpoint after confirming it is safe; do not force-reset, clean, or alter unrelated files.
4. Inspect the running Mealie instance's `/openapi.json` to define the *actual* read-only shopping-list API shape before finalizing implementation contracts. Do not copy endpoints blindly from this plan.
5. Define stable interfaces **before** starting parallel work. Frontend must be able to develop against a five-item fixture while server integration is in progress. Opus establishes these contracts once and sends them to both workers:

   - `GET /api/shopping-lists` → `{ lists: Array<{ id: string; name: string }> }`
   - `GET /api/shopping-lists/:id/items` → `{ listId: string; items: ShoppingItem[]; fetchedAt: string }`
   - `ShoppingItem` and `SessionItem` types from Section 3; preserve `quantityText`, original name, notes, and stable IDs.
   - Responses for `401/403`, Mealie unavailable, empty list, and malformed data must be explicitly handled.
   - Session progress lives in browser storage in v1. **Never put Mealie tokens in frontend code or the browser.**

6. Decide exact directory ownership and current repo conventions. Assign ownership to workers explicitly; **only Opus may edit shared integration files** such as root Compose, root package/workspace settings, `.env.example`, reverse-proxy config, and final README. If the existing project requires different paths, record the adaptation before delegation.

### 1A.2. Create three focused project subagents

Cursor supports custom project agents as Markdown files under `.cursor/agents/`, with YAML frontmatter including a `model` field. **Use the exact ID `grok-4.7`** if the model is enabled in this Cursor installation. Create these files (or equivalent project-local agents) before sending substantial implementation tasks. Keep their prompts short and bounded; use the task prompts below for the specific assignment.

**`.cursor/agents/walmart-ui.md`**

```md
---
name: walmart-ui
description: Implements the phone-first Walmart shopping companion UI and browser session persistence. Use proactively for the isolated UI workstream.
model: grok-4.7
---
You own only the assigned companion frontend paths. Build the responsive five-item shopping flow and test it. Follow the parent-defined API contracts. Do not modify root/Compose files, Mealie internals, backend authentication, or Walmart checkout. Report files changed, tests run, uncertainties, and exact remaining integration needs. Keep responses concise.
```

**`.cursor/agents/mealie-adapter.md`**

```md
---
name: mealie-adapter
description: Implements the local server-side read-only Mealie shopping-list adapter and its tests. Use proactively for the backend integration workstream.
model: grok-4.7
---
You own only the assigned companion backend/server and backend-test paths. First inspect the installed Mealie OpenAPI schema. Implement read-only list discovery and item mapping behind server-side authentication/credential handling. Keep secrets out of client responses and logs. Never write to Mealie shopping items or modify Compose/root files. Report actual endpoints, sample sanitized data, tests, errors, and any integration contract changes to the parent; do not silently alter shared interfaces.
```

**`.cursor/agents/walmart-verifier.md`**

```md
---
name: walmart-verifier
description: Independently verifies the integrated Walmart companion for requirements, regressions, security leaks, and test completeness. Use after implementation is integrated.
model: grok-4.7
readonly: true
---
Act as a skeptical QA reviewer. Do not edit code. Inspect the final merged code, run appropriate non-destructive checks and tests where allowed, and compare results against the plan. Prioritize credential leakage, LAN auth, session survival, Walmart link encoding, Mealie API error handling, phone-only unverifiable behavior, and regressions. Return findings by severity, exact file references, reproducible steps, tests run and results, and unverified manual checks. Do not claim phone tests passed without user evidence.
```

**Model-pinning verification:** After the first subagent invocation, Opus **must inspect the model shown on the subagent task card/usage details**, not merely trust the YAML. Cursor can override or fall back based on plan, mode, or model availability. If Grok 4.7 is not actually used, fix configuration if possible; otherwise report the actual model and choose a permitted lower-cost worker or run sequentially. Do not silently spend Opus tokens on worker tasks. The optional reasoning-effort syntax is version-sensitive, so omit it initially; use plain `model: grok-4.7` for a robust baseline.

### 1A.3. Execution order and delegation boundaries

| Stage | Owner | Specific work | Gate / returned artifact |
|---|---|---|---|
| A — Inspect and decide | **Opus** | Repository review, actual Mealie API discovery, secure API/UI interface, git/checkpoint and task contracts | Short architecture note with paths, API contract, and outstanding risks |
| B1 — Mobile UI (parallel) | **Grok `walmart-ui`** | Five-item fixture, mobile navigator, Walmart search links, search override, Got It/Skip, persistent progress, UI tests | Working isolated UI + tests + file list; no changes outside owned paths |
| B2 — Mealie API (parallel) | **Grok `mealie-adapter`** | Server-only API token use, read-only shopping-list routes, mapping of all item types, auth/validation, backend tests | Working backend adapter + mapped real API shape + tests |
| C — Integration | **Opus** | Review both diffs, merge/assemble into current project, wire UI to server, single-origin runtime, env/config/Compose, resolve cross-boundary issues | Desktop end-to-end demo; no secret leakage; repeatable start command |
| D — Independent verification | **Grok `walmart-verifier`** | Skeptical read-only regression/security/requirements pass | Severity-ranked findings and reproducible test output |
| E — Final review and fixes | **Opus** | Personally inspect the integrated code/diffs and critical tests; fix or delegate bounded corrections; rerun checks; document phone steps | Final README, checklist with pass/fail/unverified evidence, LAN URL and handoff |

Launch B1 and B2 **in parallel only after Opus has defined shared interfaces**. Use **isolated subagent worktrees/branches** where supported and merge deliberate changes back. By default Cursor subagents may share the same checkout; without isolation, keep UI/backend path ownership disjoint and forbid both agents from editing shared files. Do not run two workers against the same source file, and never allow concurrent `docker compose down`, schema migrations, `.env` edits, or writes to the Mealie database. Prefer **local subagents** because cloud VMs may not reach the user's Mac-only Mealie server.

**Delegation prompt — UI worker:**

> Implement Phase 1 and the frontend-facing parts of Phase 3 against the exact API/types defined in the parent architecture note. Own only `walmart-companion/src/**` and frontend-focused tests (or the assigned equivalent). Use five hardcoded sample grocery items, phone-first design, search-term editing, encoded Walmart search URLs, Got It/Skip/Back, skipped review, and local session persistence. Assume Walmart add-to-cart is entirely manual. No backend changes, credential code, Compose edits, or Mealie modifications. Run tests and report changed paths, results, and integration contract needs.

**Delegation prompt — backend worker:**

> Implement Phase 2's server-side read-only Mealie adapter against our local installed Mealie OpenAPI and the parent-defined `GET /api/shopping-lists` / `GET /api/shopping-lists/:id/items` contracts. Own only assigned `walmart-companion/server/**` and backend-focused tests. Keep API tokens in server environment only, sanitize outputs, handle pagination/null food/empty and outage states, and reject unauthorized requests. Do not change Mealie state or shared Compose/root files. Return verified endpoints and tests, plus any required API contract adjustment for Opus approval.

**Delegation prompt — verifier:**

> Independently audit the *integrated* Walmart companion against Sections 1, 3–11 and this orchestration protocol. Read-only: do not edit code. Run relevant non-destructive tests; report findings by severity with reproducible evidence. Specifically look for secret exposure, insecure unauthenticated LAN proxy access, destructive Mealie writes, broken ingredient names/units, session loss on Android tab switches, encoded Walmart queries, and missing negative tests. Mark phone-only checks as unverified until the user confirms them.

Each worker's **mandatory final response** should contain: task scope and paths changed; tests run and exact pass/fail results; risks/assumptions; items intentionally not done; and a compact handoff to Opus. Workers should not dump large file contents or repeat the entire plan into the parent context.

### 1A.4. Opus final review checklist (not delegated)

Opus must personally perform a diff-level review of all worker changes and any integration edits, not just rely on subagent self-reports. Verify:

- [ ] Scope is limited to the companion; existing Mealie server, recipe DB, and Add All Ingredients work remain intact.
- [ ] UI and server conform to the same API and stable IDs, including checked/empty/unrecognized ingredients.
- [ ] Server token exists only server-side; browser network responses/storage and logs have no Mealie bearer token or Walmart credentials.
- [ ] Companion LAN endpoints require sensible local authentication and input validation; CORS and methods are constrained.
- [ ] Query terms are URL-encoded; Walmart navigation is explicitly user-triggered; the app never automates cart/checkout or impersonates Walmart.
- [ ] Got It is *manual self-report*, not verified Walmart cart state; progress survives app switching/refresh/reopen.
- [ ] Tests are executed and passing (not merely written). Confirm startup command works and home Wi-Fi URL is correct.
- [ ] Any unfinished **Samsung phone checks** are listed explicitly as requiring the user's manual verification; do not mark them passed based on an emulator or desktop browser.
- [ ] README describes actual implementation, how to recover from failures, run/test commands, and outstanding issues.

**Efficiency guardrails:** Opus should spend tokens on decisions, interfaces, reviewing diffs/tests, and resolving integration issues—not rewriting every completed worker module. Delegate only tasks that save more work than subagent startup/context overhead. Reuse workers by resuming them for bounded follow-up fixes. If a delegated task fails twice, Opus should take ownership or simplify scope; do not spin up a larger swarm. Do not run exhaustive audits twice unless a fix changes the audited surface. Never equate more subagents with lower cost: check Cursor usage/model cards when available.

**Manual acceptance boundary:** Cursor cannot prove that Walmart's native app actually opened or that a real product was added to the user's Walmart cart without the user testing on the Samsung phone. Complete the locally testable implementation and provide precise phone steps; report the overall project as **“ready for phone acceptance testing”** until the user confirms it.

**References:** [Cursor subagents and model configuration](https://cursor.com/docs/subagents), [Cursor Grok 4.7 model ID](https://prod.cursor.com/docs/models/grok-4-7). These are platform capabilities, not guarantees for a particular user's plan, session, or enabled models.

## 2. Core user journey

```text
Mealie recipes / meal plan
          ↓
Mealie “Add all ingredients” → one Mealie shopping list
          ↓
Phone → local Walmart Shopping Companion
          ↓
Select a Mealie shopping list
          ↓
[Item 1 of N: Chicken breast — need 1.5 lb]
          ↓
[Search Walmart] → Walmart app IF Android routes the link there,
                   otherwise Walmart mobile website
          ↓
User chooses product and taps Walmart's Add to cart
          ↓
Return to companion → [Got it] or [Skip]
          ↓
Next ingredient → repeat → review skipped items → Walmart checkout
```

Use **explicit user taps** for every outbound link and status change. Never programmatically switch Walmart pages or auto-advance after returning from Walmart.

## 3. Architecture and integration boundary

### Recommended layout

Extend the existing `cookbook` repository **without restructuring working Mealie files**. Prefer something like:

```text
cookbook/
  compose.yaml                       # existing Mealie config: preserve
  .env                               # keep private, ignored by Git
  walmart-companion/
    README.md
    package.json
    src/                             # React/TypeScript (or existing repo's stack)
      components/
      pages/
      lib/
        shoppingSession.ts
        searchTerms.ts
        walmartLinks.ts
    server/                          # local API/proxy for Mealie
    tests/
```

Use the technology already present in the repo if that minimizes change. React + TypeScript + small Node server is a reasonable default. Serve the UI and companion API from **one origin** to avoid CORS and browser token issues. Running alongside Mealie in Docker Compose is reasonable, but a local Node process is also acceptable for the pilot. Provide a repeatable one-command start path; do not require running scripts manually for each grocery session.

### Data flow

- **Mealie is source of truth** for recipes and shopping-list contents.
- Companion backend fetches Mealie lists/items using a dedicated, minimally privileged Mealie token stored only on the Mac (environment variable / ignored `.env`).
- Companion frontend receives only sanitized shopping-list data and session state.
- **Walmart is source of truth** for Walmart account, search results, selections, cart, availability, and checkout.
- Companion never sends requests to Walmart APIs, never scrapes product data, and never stores Walmart credentials.
- Shopping-session state (Got it / Skip / Pending / search override) is distinct from Mealie's `checked` state. **Do not update Mealie checkboxes in v1**. Explicit synchronization can be a later opt-in feature.

### Mealie integration discovery (do this against user's server)

1. Inspect local `http://localhost:9925/docs` or `/openapi.json` to identify actual installed-version API endpoints and models; do not assume online nightly schemas match.
2. Confirm authorized shopping-list listing and item retrieval; recent documented route families include `/api/households/shopping/lists` and `/api/households/shopping/items` (some versions may differ). Confirm how item listing is scoped by `shoppingListId`, pagination, and household.
3. Capture one **sanitized** example response and map field fallbacks: item `id`, shopping-list ID, `food.name`, `display`, `quantity`, `unit`, `note`, `checked`, `label` and any free-text name. Do not invent missing food names or discard null-food items.
4. Confirm whether Mealie's **Add all ingredients** action correctly creates usable shopping-list items; if not, use a five-item fixture for UI work and document the blocker. **Do not block phase 1 on Mealie integration.**
5. Keep all Mealie credentials server-side. If using an existing auth/session integration instead of a dedicated token, document it and validate security.
6. Fetch *all* pages when list APIs paginate. Clearly show error/loading/empty states and stale-session warnings.

**Suggested normalized frontend item shape (internal type only; not a new recipe schema):**

```ts
type ShoppingItem = {
  id: string;                    // stable Mealie shopping item ID
  listId: string;
  name: string;                  // best grounded human-readable name
  quantityText: string;          // display to shopper (e.g. "1.5 lb")
  note?: string;
  label?: string;
  checkedInMealie?: boolean;
  searchTerm: string;            // editable, initially name-based
};

type SessionItem = {
  itemId: string;
  status: 'pending' | 'got-it' | 'skipped';
  searchOverride?: string;
  updatedAt?: string;
};
```

No need for AI ingredient normalization in MVP. Prefer already-normalized Mealie food names; fall back conservatively to display or notes, allow manual search editing. Do not silently guess substitutions.

## 4. Walmart navigation protocol

### V1: simple user-initiated search URLs

Test this search URL **on the Samsung phone** first:

`https://www.walmart.com/search?q=chicken%20breast`

The first-party Walmart search currently uses the `/search?q=` route. Generate links via URL encoding (e.g., `new URL('https://www.walmart.com/search')` and `url.searchParams.set('q', term)`). Do not concatenate unencoded raw ingredient strings.

1. **Preferred behavior, if supported on the user's device:** Android opens the Walmart app from this URL, with search populated.
2. **Guaranteed design fallback:** open the Walmart mobile website; user signs into Walmart there, searches, and adds to cart in Walmart.
3. The companion remains available as another browser tab or app/screen. Ideally use a user-triggered external link with a new tab; test browser/app routing, back-button behavior, and state restoration on the actual Samsung device.
4. Do not rely on a custom undocumented `walmart://` scheme, Walmart URL internals, or Android accessibility automation. Walmart decides which links its app supports; a web link may remain in Chrome.
5. Keep a **Copy search** fallback for failures. Allow opening a normal Walmart search page and manually pasting the query.

### V1 search-term generation

- Start from clean ingredient name, *not* the entire recipe line with quantity and instructions.
- Preserve descriptors relevant to shopping: `boneless skinless chicken breast`, `2% milk`, `low-sodium chicken broth`.
- Display need quantity separately (`1.5 lb`, `2 cans`, `40–45 g`). Walmart's purchase size may differ.
- Keep brand preferences and notes visible; optionally include a brand in the search phrase when explicitly named.
- Strip only obvious formatting/whitespace and quantity-prefix tokens where deterministic and safe.
- For ambiguous terms, provide editable input. Save search edits only to this session, not the underlying recipe.
- Never infer a specific Walmart SKU or assume matching product stock/price.

### No embedded Walmart page

Do **not** put Walmart inside an `iframe` or WebView, scrape product listings, simulate clicks, or programmatically add to cart. Walmart's terms restrict framing and unauthorized automated interactions. A standard external search link with manual shopping avoids those dependencies.

## 5. Screen requirements (mobile first)

### List-picker screen

- “Walmart Shopping” heading, connection status, local Mealie list names, item counts if available.
- Start/resume session; show last saved session and source-list ID/date.
- For initial test, include a **Demo: 5 ingredients** mode even if Mealie list integration is unavailable.

### Active shopping screen

- Large `Item X of N` label and progress bar.
- Prominent item name, required quantity/unit, and recipe note.
- Editable search phrase.
- Large **Search Walmart** button, **Copy search** fallback.
- Separate **Got it**, **Skip**, **Back** buttons; never auto-mark Got it on outbound navigation.
- “View all items” drawer or overview; allow jumping to any item.
- “Refresh from Mealie” with explicit merge/restart behavior; no silent reset.
- Accessible touch targets (about 44 px minimum), readable on Samsung screen and portrait orientation.
- Consider preserving state before outbound navigation and on every interaction.

### Review/completion screen

- Counts of Got it, skipped, pending.
- Ability to revisit skipped/pending without losing completed statuses.
- **Open Walmart website/cart** link for final manual review. Cart-specific deep-link URLs must be tested rather than assumed.
- New session / reset with confirmation; no destructive changes to Mealie list.

## 6. Progress persistence and list changes

MVP: persist a **versioned shopping session** keyed by Mealie shopping-list ID in browser `localStorage` or IndexedDB (choose the simplest reliable approach). Save on every state change, not only on page unload.

Store `listId`, session creation/update timestamps, snapshot of item IDs and display strings, user status per stable item ID, search overrides, and active item ID. Do not store credentials, API tokens, or Walmart data. If using browser-only storage, state will not sync across devices; that is acceptable for v1.

**List changes:** On loading the same Mealie list, map session statuses by stable item IDs, keep statuses of unchanged items, treat new items as pending, and warn about removed/changed items. Prompt to resume/merge/start fresh. Never silently delete state or use list index as an item identity. If item IDs are unstable, identify and document a safe fallback strategy before automatic merges.

**Failure handling:** If Mealie becomes unavailable mid-session, show cached/snapshotted items and allow continued manually guided shopping. Display a clear “Mealie offline / using saved list” banner. Session progress should survive a local server restart as long as the browser data persists.

## 7. Authentication and network safety

- Verify existing Mac-to-phone networking from working Mealie; companion's bound port must be reachable from the phone on home Wi-Fi, not only `127.0.0.1`.
- Do **not** open public router ports, use a public ngrok tunnel, or deploy to public hosting for this MVP.
- Do **not** ship a Mealie bearer token in JavaScript, page source, URLs, browser storage, or logs. Proxy only the required Mealie API operations through the Mac server.
- Provide reasonable local access control for companion API/UI (reuse an existing authenticated reverse-proxy/session where available; otherwise implement a small single-user passcode/session on the Mac side). Do not assume private Wi-Fi alone makes the token-backed endpoint safe. Restrict CORS, allow only necessary endpoints and methods, and validate request input.
- For plain `http://<LAN-IP>` pages, note traffic is not encrypted and browser secure-context features (installable PWA/service worker behavior) may be unavailable. **Do not make PWA installation a phase-1 requirement.** A bookmarked, responsive browser page is sufficient. HTTPS/PWA can be a later refinement.
- Keep sensitive values in ignored environment files; add `.env.example` with variable names only.

## 8. Incremental build phases

### Phase 0 — Repository reconnaissance (Opus, short)

- Inspect running services, existing project scripts, authentication and Compose files.
- Determine whether the app should be a sibling container or a route served by existing local tooling; prefer minimal changes.
- Confirm user-visible Mac and phone LAN access addresses.
- Read installed Mealie OpenAPI shopping-list schemas. Preserve setup/backup routines.
- Record a short decision log in companion `README.md`.

**Exit:** Architecture chosen, Mealie's real shopping-list response mapped, plan adjusted to the local repo.

### Phase 1 — The critical five-item phone prototype (Grok UI worker; Opus acceptance)

- Implement complete responsive list-picker, sequential item navigator, search-term editor, outbound Walmart search link, Got it/Skip/Back, and progress persistence using five hardcoded grocery items.
- Include items with spaces/special characters in their search terms and varied quantities.
- Serve over LAN.
- Verify on Samsung that (a) link opens Walmart app or web, (b) product can be manually added to Walmart cart, (c) returning does not reset the companion, (d) Got it/Skip advances properly.
- If Android app deep linking fails, **accept the mobile web experience**, record that outcome and continue.

**Exit:** The fixture flow is testable on the local/phone LAN URL with reliable progress preservation. If the user is not present to perform actual Samsung checks, record them as **pending manual acceptance**, do not assert they passed, and continue with non-phone-dependent backend integration.

### Phase 2 — Connect live Mealie shopping lists (Grok backend worker; Opus integration)

- Implement server-side Mealie client; choose list and retrieve all its items.
- Map raw Mealie data into `ShoppingItem` with visible raw-data fallback for unrecognized item shapes.
- Handle checked items, blank ingredients, ingredient notes, units, special cases and pagination.
- Allow session creation/resumption from live lists; preserve UI behavior proven in phase 1.
- Test with the imported vanilla Creami recipe's ingredient list (after Cursor's separate “Add all ingredients” fix), then an additional multi-recipe list if available.

**Exit:** Desktop/server-integrated flow works and is ready for Samsung acceptance; only mark real Walmart cart switching/return as passed after user testing. No Mealie data is changed.

### Phase 3 — Polish and stability (bounded delegation after integration)

- Add skipped-item review, full-list overview, per-item search overrides, item-complete summary.
- Add graceful offline Mealie snapshot use, safe list refresh/merge, confirmation for reset.
- Add tests, error handling, and a quick start/stop command.
- Optional: persistent shopping history or favorites **only if they do not delay v1**.

**Exit:** Reliable repeatable use for the user's next grocery order.

## 9. Tests Cursor should implement

**Unit tests:** query URL encoding (spaces, ampersands, percent signs, non-ASCII), search-term normalization with no accidental ingredient loss, stable item ID session handling, status transitions, skip review and resume, safe list merge, no token exposure.

**Integration tests (local):** Mealie list discovery; list item retrieval including paging, null food/name fallbacks and varying units; unauthorized companion calls rejected; Mealie outage fallback; no writes to Mealie shopping state during v1.

**Manual Samsung acceptance checklist:**

- [ ] Phone connects to `http://<Mac-LAN-IP>:<companion-port>` on Wi-Fi.
- [ ] Five-item fixture opens; outbound Walmart query is correct.
- [ ] Walmart app opens **or** mobile site opens, and a product can be manually added.
- [ ] Switching back and tapping Got it advances to correct next item.
- [ ] Skip and Back work, and skipped item can be revisited.
- [ ] Browser refresh, tab switch, and close/reopen preserve progress.
- [ ] Live Mealie shopping list loads and quantities are readable.
- [ ] Empty/missing/ambiguous ingredients don't crash the flow.
- [ ] Cart checkout remains entirely in Walmart.
- [ ] Mealie credentials and Walmart credentials never appear in browser storage/logs.
- [ ] Companion is not publicly reachable via intentional router port forwarding or public tunnel.

**Do not claim app-link success based only on desktop tests.** The actual phone determines whether Walmart URLs launch the Android app or Chrome.

## 10. Required final deliverables from Cursor

1. Working source under `cookbook/walmart-companion/` (or justified existing repo convention).
2. Local integration configuration, updated `compose.yaml` or start script as applicable, and `.env.example`.
3. A `README.md` covering: one-command start/stop, phone URL, login method, list selection, Walmart-link behavior, known limitations, and troubleshooting.
4. A small test suite and the commands/results used to run it.
5. A short implementation report: what works on desktop vs actual Samsung, Mealie API mapping verified, Walmart app-vs-web behavior actually observed, and any unresolved blockers.
6. No cookbook conversion changes, no secret-bearing files committed, no public server exposure.

## 11. Decision gates and possible blockers

- **Mealie “Add all ingredients” still broken:** Phase 1 fixture is independent; continue. For phase 2, describe how to use a manually constructed Mealie list or wait for the existing fix; don't rewrite the entire list feature.
- **Walmart search opens Chrome instead of Android app:** acceptable MVP. Do not build an Android APK just to force app routing.
- **Shopping-list API shape differs from online reference:** trust installed local `/docs`/`openapi.json`; update mapper and tests, not the product goal.
- **PWA cannot install via LAN HTTP:** bookmark/home-screen shortcut if supported; no need for HTTPS in first pilot.
- **Ingredients lack a clean name:** preserve original text, show manual edit/search field, log mapping issue; do not hallucinate.
- **Walmart product selection or cart progress cannot be detected:** by design; use manual Got it confirmation.
- **Mealie server offline during shopping:** support last saved session snapshot; distinguish it from fresh Mealie data.

## 12. Stretch goals — explicitly out of scope tonight

- Persistent preferred Walmart search phrases for recurring ingredients.
- Pantry-aware exclusions, measurement/unit conversion, grocery-category ordering beyond what Mealie supplies.
- Cross-device sync, multi-user household shopping, cloud-hosted access.
- HTTPS installable PWA, Android wrapper application, one-tap return through dedicated OS intents.
- Approved Walmart commerce partner API access, product inventory, pricing, automatic cart updates.

## 13. Reference material

These are architectural references; **local Mealie OpenAPI is authoritative for your installed version**.

- Mealie API usage and local `/docs`: https://mealie.io/documentation/getting-started/api-usage/
- Mealie API route migration notes (`/households/shopping/...`): https://mealie.io/contributors/developers-guide/migration-guide/
- Mealie feature overview: https://mealie.io/
- Walmart first-party search pattern (test on phone): https://www.walmart.com/search?q=chicken%20breast
- Android App Links behavior: https://developer.android.com/training/app-links/about
- Android link resolution and browser fallback: https://developer.android.com/training/app-links/create-deeplinks
- Walmart website/app terms (automation and framing restrictions): https://www.walmart.com/help/article/walmart-com-terms-of-use/3b75080af40340d6bbd596f116fae5a0/

---

## Cursor start prompt

> You are the **Opus 5.5 orchestrator** for the Walmart Shopping Companion build. Read `WALMART_SHOPPING_COMPANION_BUILD_PLAN.md` in full, especially **Section 1A**, and implement it in the existing `cookbook` repo. Preserve the running Mealie installation, imported recipes, and any parallel Add All Ingredients work. **Do not personally implement every component.** First inspect the repo and running Mealie OpenAPI, establish the shared API contract and file ownership, then create/use the project-local `grok-4.7` subagents in `.cursor/agents/` as specified. Delegate the phone UI and read-only Mealie server adapter to two Grok workers in parallel **only where file ownership is isolated**; verify their actual task-card models. You personally integrate and review all changes, use a read-only Grok verifier for independent QA, fix deficiencies, run the tests, and produce launch/phone-test instructions with the LAN URL. Do not automate Walmart's cart or checkout, expose tokens, modify Mealie internals, or claim Samsung app-link behavior is verified until I test it. Keep subagent outputs concise and include a final pass/fail/unverified acceptance report.
