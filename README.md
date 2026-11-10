# Cookbook

Private Mealie recipe manager for this Mac. Persistent data stays in this folder. Phone access on the home network is optional and stays off until the first login password is changed.

**Web UI:** http://localhost:9925

Mealie listens on container port 9000. Docker publishes it on this Mac at port 9925, bound to `127.0.0.1` only.

## Requirements

- Docker Desktop for Mac, running
- This project on a local disk (not an iCloud, network, or other auto-sync folder)

## First start

```bash
docker compose config
docker compose pull
docker compose up -d
docker compose ps
```

Open http://localhost:9925.

On a brand-new install of Mealie v3.30.0, the documented bootstrap account is:

- Email/username: `changeme@example.com`
- Password: `MyPassword`

Change that password immediately in Mealie account settings, and change the email or username to your own if the UI allows it. Do not write the new password into this repo, `.env`, or notes. Signup is disabled (`ALLOW_SIGNUP=false`). Add later accounts from the admin UI.

Then open **Admin → Site Settings** (`/admin/site-settings`) and clear any configuration warnings. Create one test recipe, or import one public recipe URL, and confirm the recipe, meal planner, and shopping list screens. Restart and confirm the recipe is still there:

```bash
docker compose restart mealie
```

## Daily commands

Run these from this folder:

```bash
docker compose up -d                      # start
docker compose stop mealie                # stop; data is kept
docker compose restart mealie             # restart
docker compose ps                         # status
docker compose logs -f --tail=100 mealie  # logs
```

If the Mac sleeps or Docker Desktop is quit, Mealie is unreachable until both are running again.

## Where data lives

| Path | Purpose |
|---|---|
| `data/mealie/` | SQLite database, uploads, and the rest of Mealie's application data. Back up this whole directory. |
| `backups/` | Local timestamped archives from `scripts/backup.sh`. Keep a second copy off this Mac. |
| `imports/cookbooks/` | Optional later staging for PDFs. Nothing here is imported automatically. |
| `.env` | Local bind address and base URL. Not committed. |
| `compose.yaml` | Pinned image `ghcr.io/mealie-recipes/mealie:v3.30.0`. |

## Backup

The safest snapshot is taken while Mealie is stopped. The script stops the container, writes a new archive, and starts Mealie again even if the archive step fails. It does not overwrite older archives.

```bash
./scripts/backup.sh
```

Copy the archive in `backups/` to an external disk, Time Machine, or private cloud storage. A copy that only exists on this Mac is not disaster recovery.

Mealie can also create a downloadable backup under **Admin Settings → Backups**. Restoring replaces current data. Do not restore over a working install unless you mean to replace it.

Manual equivalent:

```bash
mkdir -p backups
docker compose stop mealie
tar -czf "backups/mealie-data-$(date +%Y%m%d-%H%M%S).tar.gz" -C data mealie
docker compose start mealie
```

## Android on home Wi-Fi

Leave `.env` as-is for Mac-only use. The phone cannot open `http://localhost:9925`; that address points at the phone.

After the bootstrap password has been changed, and only on trusted home Wi-Fi:

1. Find this Mac's current Wi-Fi IPv4 address (`ipconfig getifaddr en0`, or System Settings → Network → Wi-Fi → Details). Do not guess an address.
2. Confirm the phone is on the same private network, with no client isolation. Do not use public Wi-Fi, and do not forward port 9925 on the router.
3. Set `.env` to:

   ```dotenv
   MEALIE_BIND_HOST=0.0.0.0
   MEALIE_BASE_URL=http://<ACTUAL_MAC_LAN_IP>:9925
   ```

4. Apply it with `docker compose up -d`.
5. On the phone, open `http://<ACTUAL_MAC_LAN_IP>:9925` in Chrome and sign in with the existing account.
6. In a Mealie client, set Server URL to that same address with no extra API path. Let the app create an API key, then sign in with the existing account. Do not register a new user in the app.

If Chrome works and a third-party app does not, use Chrome. HTTP on a private LAN is enough for this setup. Do not add a tunnel, reverse proxy, or certificate just to satisfy an app.

These `http://` URLs do not encrypt traffic. Use them only on a network you trust.

## Updates

Do not switch the image to `:latest`. Before leaving `v3.30.0`:

1. Read the Mealie release notes.
2. Copy a fresh backup off this Mac.
3. Change the image tag in `compose.yaml`.
4. Run `docker compose pull && docker compose up -d`.
5. Confirm you can still sign in and see recipes.

Never run `docker compose down -v`. That can delete volumes.

## Import worker (tracker → Mealie)

`imports/worker/` imports recipes that ChatGPT Work marks ready in the Recipe Migration Tracker. launchd runs `worker.py run-once` every 10 minutes and at login; no AI agent stays running. Each run only reads Drive, writes single tracker cells, and imports through `import_recipe.py`.

**Queue.** The worker owns six Recipe Inventory columns, added after Work's last column (currently X–AC) and found by header name: `Import status` (`Ready for import` → `Importing` → `Imported` / `Review needed` / `Failed`; Work may also set `Held`, which is never imported), `Import claim`, `Mealie recipe id`, `Import detail`, `Import updated`, `Imported JSON sha256`. Work sets only `Ready for import` (any batch; no batch numbers are configured) or `Held`. The worker also fills `Imported to Mealie?` and `Mealie slug`, appends every result to the `Import Log` tab, keeps the `Mealie Foods` tab in step with the catalog, and rewrites the `Migration Progress` tab every pass (counts per category and batch, the last pass, and whether the migration is complete or only the queue is empty). For batches listed in `manifest_bridge_batches` (Batch 03), a blank status plus a `MANIFEST.csv` row with `Pass` and `Ready` / `Review before cooking` also counts as ready.

**Per recipe:** the JSON must exist in Drive and match the manifest sha256, then it is claimed, checked against the schema, and planned against the catalog. A Mealie admin backup and a SQLite snapshot are taken before the first write in a 2-hour window. The recipe is imported, and the result is read back and compared field by field. A new unit, a new food that looks like an existing one (`feta` next to `feta cheese`), or one food in two convertible units sends the recipe to `Review needed` instead. Catalog-only reviews retry by themselves once an alias or decision is added. A new name that differs from exactly one existing food only by plurals, spacing, hyphens or "and" (`breadcrumbs` / `bread crumb`) becomes an alias of it without review; single words and pepper/chili names are excluded.

**Catalog Decisions tab.** Work (or anyone) resolves catalog reviews without Cursor by adding a row: `New food name`, `Decision` (`Alias` with the existing food in column C, or `Distinct`), reason and author. The next pass applies each row once, writes `Applied …` or `Rejected: …` in `Worker result`, records it in `catalog_decisions.json`, and rechecks the waiting recipes.

**Each pass** takes everything eligible (rechecks first) and stops starting new groups after `max_cycle_minutes` (30); the rest waits for the next pass. An empty queue exits at once. When no recipe is left to convert, publish or import, the pass runs `reconcile.check` against the tracker, Import Log and Mealie, shows the result on `Migration Progress` and sends one notification; it reruns only if the counts change.

**Restarts.** A file lock allows one worker. Each claim holds the worker id, and a local journal (`data/import-worker/state.db`) keeps the artifact hash and slug. A run killed at any point resumes as an update of the same recipe. Every tracker write re-reads the row first and skips it if someone else changed it. Google calls retry four times with backoff; a pass that still fails changes nothing and the next pass retries. Notifications for Google or Mealie outages wait until passes have failed for 20 minutes, so a wake from sleep without Wi-Fi stays quiet. `worker.log` rotates at 1 MB (5 kept), and the launchd stdout/stderr files rotate at 1 MB. Docker Desktop starts at login (its own setting plus `~/Library/LaunchAgents/com.cookbook.docker-at-login.plist`), so Mealie comes back after a restart.

Setup (once):

```bash
python3 -m venv .venv && .venv/bin/pip install -r imports/worker/requirements.txt
mkdir -p ~/.config/cookbook-import-worker && chmod 700 ~/.config/cookbook-import-worker
mv ~/Downloads/<key>.json ~/.config/cookbook-import-worker/service-account.json
chmod 600 ~/.config/cookbook-import-worker/service-account.json
.venv/bin/python imports/worker/worker.py check-access
.venv/bin/python imports/worker/worker.py init-tracker            # preview
.venv/bin/python imports/worker/worker.py init-tracker --apply
.venv/bin/python imports/worker/worker.py run-once --dry-run
.venv/bin/python imports/worker/worker.py run-once --limit 3
.venv/bin/python imports/worker/worker.py install-service         # every 10 min; uninstall-service to stop
```

The service-account key needs the Google Sheets and Drive APIs enabled in its Cloud project. Share the tracker with its email as Editor and `_Mealie_Conversion` as Viewer. Settings are in `imports/worker/config.json`, and logs in `data/import-worker/logs/`.

Day to day:

```bash
.venv/bin/python imports/worker/worker.py status
.venv/bin/python imports/worker/worker.py progress                # what the Migration Progress tab shows
.venv/bin/python imports/worker/worker.py decide-food "brie" --alias-of "brie cheese"   # catalog review
.venv/bin/python imports/worker/worker.py decide-food "dark soy sauce" --distinct "different product"
.venv/bin/python imports/worker/worker.py approve-unit "sprig" --reason "count unit"
.venv/bin/python imports/worker/worker.py requeue SHL-PREP-106 --reason "fixed JSON"
.venv/bin/python imports/worker/worker.py digest                  # Markdown for the handoff doc
.venv/bin/python imports/worker/reconcile.py --batch "Batch 03"  # read-only tracker vs Mealie check
.venv/bin/python -m unittest discover -s imports/worker/tests     # tests
```

## CoreS3 voice prototype

`hardware/cores3-voice/` is the OpenAI voice proof for the M5Stack CoreS3. It is separate from Mealie and the import worker. Setup and the credential steps are in that folder's README.

## Not in this setup

Purchased cookbook PDFs are not imported. Walmart ordering, cloud hosting, and Google Drive sync are later work. See `CURSOR_SETUP.md` for that roadmap and `SETUP_STATUS.md` for what was verified on this machine.
