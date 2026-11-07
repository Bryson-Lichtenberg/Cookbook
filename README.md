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

## Not in this setup

Purchased cookbook PDFs are not imported. Walmart ordering, cloud hosting, and Google Drive sync are later work. See `CURSOR_SETUP.md` for that roadmap and `SETUP_STATUS.md` for what was verified on this machine.
