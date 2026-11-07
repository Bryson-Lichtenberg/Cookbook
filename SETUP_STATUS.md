# Setup status

**Checked:** November 6, 2026 (local evening; API timestamps are November 7, 2026 UTC)  
**Result:** Mealie v3.30.0 is running on this Mac at http://localhost:9925. Phone access is not enabled. First login, password change, and a test recipe are still yours to do.

## Host and versions

| Item | Value |
|---|---|
| Machine | Mac, Apple Silicon (`arm64`), macOS 26.6.2 (build 25G83) |
| Docker | 29.8.0 (daemon running, Docker Desktop) |
| Docker Compose | v5.5.1 |
| Image | `ghcr.io/mealie-recipes/mealie:v3.30.0` |
| Image platform | `linux/arm64` |
| Image id | `sha256:90f83da6f3ab0a421efc827118a556168573930105f13fa3321768f42163d784` |
| API version | `v3.30.0` (`production: true`, `allowSignup: false`) |
| Data disk | Local APFS volume `/dev/disk3s5` mounted at `/System/Volumes/Data`. Not a network share. |

## Files added

| Path | Role |
|---|---|
| `compose.yaml` | Pinned Mealie service, as specified in `CURSOR_SETUP.md` |
| `.env.example` | Documented Mac-only defaults |
| `.env` | Same values; ignored by Git. Created because none existed. |
| `.gitignore` | Ignores `.env`, `data/`, `backups/`, `imports/cookbooks/`, logs |
| `README.md` | Day-to-day start, stop, login, backup, update, and optional phone steps |
| `scripts/backup.sh` | Stop, archive `data/mealie`, start again |
| `data/mealie/` | Live SQLite database and app files, created by Mealie on first boot |
| `backups/` | Empty. No archive has been taken yet. |
| `imports/cookbooks/` | Empty. No PDFs staged or imported. |
| `SETUP_STATUS.md` | This file |

`CURSOR_SETUP.md` was already in the folder.

### Deviations

- `scripts/backup.sh` follows the documented stop/tar/start sequence and also restarts Mealie if archiving fails, and refuses to overwrite an existing archive. It was syntax-checked and **not run**. Running it stops the app, and the brief asks for approval first.
- Sign-in, password change, site-settings review, and a test recipe were not done here. Password entry is left to you.
- Home-LAN binding was not turned on. That waits until the bootstrap password is changed.
- No cookbook PDFs were downloaded, and no Walmart or cloud work was added.

## Checks

| Check | Result |
|---|---|
| `docker compose config` | Valid. Published port is `127.0.0.1:9925` → container `9000`. Memory limit 1000M is applied. Volume is `./data/mealie` → `/app/data`. |
| `docker compose pull` / `up -d` | Image pulled and `cookbook-mealie` started. |
| `docker compose ps` | `Up (healthy)`, `127.0.0.1:9925->9000/tcp` |
| `lsof` on port 9925 | `com.docker` listening on `127.0.0.1:9925` only |
| `curl -i http://127.0.0.1:9925/api/app/about` | HTTP 200, version `v3.30.0`, signup disabled |
| Browser http://localhost:9925 | Login page at `/login`, first-run banner present, **Invite Only** (signup disabled) |
| Startup logs | Uvicorn listening on container port 9000. No permission or startup errors. |
| `docker compose restart mealie` | Returned to healthy. About API HTTP 200 again. Login page still shows the first-run banner. |
| Database file | `data/mealie/mealie.db` size and SHA-256 were identical before and after restart (`1523712` bytes). This is the fresh database, not a user recipe. |

## Access

- **Working on this Mac:** http://localhost:9925
- **LAN / phone:** not enabled and not tested. `.env` keeps `MEALIE_BIND_HOST=127.0.0.1`.

## What you need to do

1. Open http://localhost:9925 and sign in with the bootstrap account shown on the blue first-run banner (also written in `README.md`).
2. Change that password immediately in account settings. Change the email or username if the UI allows it. Do not store the new password in this folder.
3. Open **Admin → Site Settings** (`/admin/site-settings`) and review any warnings.
4. Create one test recipe, or import one public recipe URL. Open the meal planner and shopping list, then run `docker compose restart mealie` and confirm the recipe is still there.
5. When you want a backup, run `./scripts/backup.sh` and copy the new file in `backups/` off this Mac (external disk, Time Machine, or private cloud). A local archive alone is not disaster recovery.
6. Optional, only after the password change and only on trusted home Wi-Fi: follow the Android section in `README.md`. Confirm the phone can open the site in Chrome before trying a separate app. Do not forward the port on the router.

## Operate

From this folder:

```bash
docker compose up -d                      # start
docker compose stop mealie                # stop; data stays in data/mealie
docker compose restart mealie             # restart
docker compose ps
docker compose logs -f --tail=100 mealie
./scripts/backup.sh                       # stops Mealie, writes a new archive, starts Mealie again
```

To update later: read the Mealie release notes, copy a backup off this Mac, change the pinned tag in `compose.yaml`, then `docker compose pull && docker compose up -d`. Do not switch to `:latest`. Do not run `docker compose down -v`.

If the Mac is asleep or Docker Desktop is quit, Mealie is unreachable until both are running.

## After this is in daily use

- Turn on home-LAN access only if you want the phone on the same Wi-Fi.
- Stage purchased PDFs yourself in `imports/cookbooks/` when you want recipe intake. They are not imported automatically.
- A Walmart shopping helper is separate later work and is not part of this install.
