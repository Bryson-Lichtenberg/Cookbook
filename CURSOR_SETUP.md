# Cookbook — Cursor setup and implementation brief

**Prepared:** November 6, 2026  
**Project root:** the local `cookbook/` folder containing this file  
**Goal:** run a private, self-hosted Mealie recipe manager on the user's Mac, then optionally connect an Android phone over the same home Wi-Fi. This is the foundation for a later custom Walmart-shopping assistant.

> **Cursor: treat this file as an implementation brief, not a description to summarize.** Inspect the machine, implement the configuration in this folder, run available checks, and report what works. Do not deploy to the cloud or build a replacement recipe app. Stop and request user intervention if Docker Desktop or a macOS permission prompt requires it. Never print or commit credentials, API keys, or private cookbook content.

## 1. Context and decisions

- **Mealie** (https://mealie.io/) is a self-hosted recipe/meal-planning app, not the discontinued commercial **Mealime**. The phone client shown to the user asks for a **Server URL** because it connects to a running Mealie instance. Its username/password fields **sign in to an account on that server**; they do not create a new server or user account.
- User has a Mac for development and a Samsung Android phone. They plan meals and **place Walmart pickup/delivery orders from home**. No access from outside the home network is necessary.
- Recipe collection: five purchased cookbook PDFs are already collected in the user's [Google Drive / Cookbooks](https://drive.google.com/drive/folders/1BPKbk1XCtrOhGkt51pMVTGw-ZPVYoS_Y) folder. **Do not download or ingest them automatically in this initial setup.**
- User will develop from `cookbook/` in Cursor and wants the persistent app data stored inside that project folder for straightforward backup/migration.
- **Chosen technology:** official Mealie Docker image, pinned version **v3.30.0** (stable release verified November 6, 2026); Docker Compose; **SQLite**; bind-mounted persistent data. No PostgreSQL, VPS, domain, router port forwarding, Tailscale, or separate custom backend in phase 1.
- **Initial security posture:** bind only to `127.0.0.1` (Mac only), then explicitly opt in to home-LAN phone access once first-login credentials are changed. `ALLOW_SIGNUP=false`.

### Definition of done

1. `docker compose config` validates and `docker compose up -d` brings up Mealie using the pinned official image.
2. On the Mac, `http://localhost:9925` displays Mealie and `http://localhost:9925/api/app/about` returns a successful HTTP response.
3. User can log in through the web interface, **change the initial password**, and create/import at least one test recipe (user will do password entry themselves).
4. A meal plan or shopping list can be created in Mealie; data survives `docker compose restart mealie`.
5. Project files and on-disk data locations are documented; a tested backup/restore plan is described without destroying any user data.
6. Optional: phone reaches the Mac via home LAN, and the Android client can authenticate using the existing Mealie account; troubleshooting notes exist if the third-party app cannot connect over HTTP.
7. Create `SETUP_STATUS.md` recording checks, versions, access URL(s), and outstanding user actions, **but no secrets**.

## 2. Preflight — do this before writing or running anything

From the current project root:

```bash
pwd
uname -m          # arm64 = Apple Silicon; x86_64 = Intel
docker --version
docker compose version
docker info       # must show a running Docker daemon
lsof -nP -iTCP:9925 -sTCP:LISTEN  # should return nothing if port is free
```

- If `docker` is missing or `docker info` cannot connect, ask the user to install/start **Docker Desktop for Mac** from https://docs.docker.com/desktop/setup/install/mac-install/ . Choose the installer for Apple Silicon or Intel as appropriate. Do not assume the user has given permission for automatic installation.
- Docker Desktop includes the modern `docker compose` command; do **not** use the legacy `docker-compose` binary.
- If port 9925 is in use, report which process occupies it and propose an alternate host port. Do not terminate unrelated applications. If changing the port, change **all** local URL references below.
- Do not run `sudo`, `chmod -R 777`, `docker system prune`, `docker compose down -v`, or any destructive operation without explicit approval.

## 3. Create the local project files

Create this structure. Do not put secrets or copyrighted PDFs into version control:

```text
cookbook/
├── CURSOR_SETUP.md                # this handoff
├── README.md                      # day-to-day operator instructions
├── SETUP_STATUS.md                # observed setup/test results
├── compose.yaml                   # Docker Compose definition
├── .env.example                   # safe, documented settings
├── .env                           # local settings; ignored by Git
├── .gitignore
├── data/
│   └── mealie/                    # SQLite database, assets, application data
├── backups/                       # local backups; keep an extra copy elsewhere
├── imports/
│   └── cookbooks/                 # optional PDF staging; not imported yet
└── scripts/
    └── backup.sh                  # optional safe, stopped-container backup
```

**`compose.yaml`:** use this as the starting point:

```yaml
services:
  mealie:
    image: ghcr.io/mealie-recipes/mealie:v3.30.0
    container_name: cookbook-mealie
    restart: unless-stopped
    ports:
      - "${MEALIE_BIND_HOST:-127.0.0.1}:9925:9000"
    environment:
      ALLOW_SIGNUP: "false"
      DB_ENGINE: "sqlite"
      TZ: "America/Denver"
      BASE_URL: "${MEALIE_BASE_URL:-http://localhost:9925}"
    volumes:
      - ./data/mealie:/app/data
    deploy:
      resources:
        limits:
          memory: 1000M
```

Notes:
- Mealie listens on **container port 9000**; this publishes it on **Mac port 9925**.
- The local bind mount `./data/mealie:/app/data` is deliberate: it keeps the database and uploaded assets under this project folder. SQLite data must reside on a **local disk**, not an NFS/SMB/NAS-mounted directory. Avoid putting the live database in an auto-sync folder such as a cloud-drive sync directory. If bind-mounted SQLite has persistent permission or performance problems on this Mac, pause and offer a Docker named-volume alternative, explaining that the live data would then no longer reside directly inside the project folder.
- Omit Linux-specific `PUID`/`PGID` initially on Docker Desktop for Mac. If permissions fail, diagnose the actual error instead of assuming Linux host UID 1000.
- A memory limit of approximately 1 GB follows Mealie's example. Adjust only if startup or workloads show a need.
- `BASE_URL` is used by Mealie for generated links, notifications and authentication callbacks. `localhost` is suitable for Mac-only setup without SSO; change it to the Mac's stable LAN URL if enabling phone access and links need to work on the phone.

**`.env.example`:**

```dotenv
# Mac-only by default. Keep the host binding private until login is secured.
MEALIE_BIND_HOST=127.0.0.1
MEALIE_BASE_URL=http://localhost:9925
```

Copy it to `.env` if none exists; **never overwrite an existing `.env` without inspecting it first**.

**`.gitignore`:**

```gitignore
.env
.DS_Store
data/
backups/
imports/cookbooks/
*.log
```

**`README.md`:** include the actual setup and operator commands, the correct local URL, first-login guidance, optional Android setup, backup instructions, and an update procedure.

## 4. Start Mealie and verify it

From `cookbook/`:

```bash
mkdir -p data/mealie backups imports/cookbooks scripts
cp -n .env.example .env   # only if .env does not already exist

docker compose config
docker compose pull
docker compose up -d
docker compose ps
docker compose logs --tail=100 mealie
curl -i http://127.0.0.1:9925/api/app/about
```

If the container is not ready immediately, inspect logs and retry the check rather than treating a single failed request as a permanent failure.

In the Mac's browser, open:

**http://localhost:9925**

For a new installation of the pinned version, Mealie's documented bootstrap login is:

- **Email/username:** `changeme@example.com`
- **Password:** `MyPassword`

**Security-critical user action:** change the bootstrap password immediately from the Mealie profile/account settings; verify the new credentials work. Change the bootstrap email/username to the user's preferred identity if supported by the UI. Do not record the chosen password in `.env`, Markdown, chat logs, or shell history. With `ALLOW_SIGNUP=false`, new people cannot sign themselves up; use administrator controls if adding accounts later.

Then open Mealie's **Admin / Site Settings** page (official installation documentation refers to `/admin/site-settings`) and check for configuration warnings. Import one simple public recipe URL or create a test recipe manually. Verify recipe, meal planner, shopping-list screens.

Restart safely and confirm persistence:

```bash
docker compose restart mealie
docker compose ps
```

Reload the browser and confirm the recipe is still there. Do not test persistence by deleting database files or volumes.

## 5. Android phone connection — optional, only after the local setup works

**Important:** the app screenshot in the conversation is a Mealie client asking for a server URL, and may be a third-party app; do not assume it is the official Mealie UI or compatible with every Mealie release. The built-in web interface is the reference implementation.

**Mac-only mode:** keep `.env` set to `MEALIE_BIND_HOST=127.0.0.1`. Android cannot access `http://localhost:9925` because the phone's `localhost` means the **phone**, not the Mac. There is nothing wrong with leaving the project in Mac-only mode if meal planning and Walmart ordering happen at the computer.

**To enable access from the Samsung while both devices are on trusted home Wi-Fi:**

1. Determine the Mac's current Wi-Fi/LAN IPv4 address. Try `ipconfig getifaddr en0`; if that is blank or wrong, inspect **System Settings → Network → Wi-Fi → Details** or use `networksetup -listallhardwareports` to identify the Wi-Fi interface. Do not hard-code an assumed `192.168.x.x` address.
2. Confirm Mac and phone share a private home network and the router is not using client/AP isolation. Do not expose this service on public Wi-Fi. Prefer a DHCP reservation if the Mac's local IP changes often.
3. Edit `.env`:

   ```dotenv
   MEALIE_BIND_HOST=0.0.0.0
   MEALIE_BASE_URL=http://<ACTUAL_MAC_LAN_IP>:9925
   ```

   `0.0.0.0` means Docker listens on all Mac interfaces; this is acceptable only on a trusted LAN with the Mac firewall/network appropriately restricted. **No router port forwarding or internet exposure.**
4. Apply the change:

   ```bash
   docker compose up -d
   ```

5. On the phone, while on the **same Wi-Fi**, open `http://<ACTUAL_MAC_LAN_IP>:9925` in Chrome. Verify that login works **in Chrome first**, before troubleshooting any separate app.
6. In the Android client, fill **Server URL** with `http://<ACTUAL_MAC_LAN_IP>:9925` (without a trailing API path). Choose **“Let the app create an API key for me”**, then enter the **existing Mealie account** credentials created/changed in the web interface. Do not invent or register a new username/password in the client. You do not need to pre-generate a key.
7. If the client fails but Chrome works, investigate client compatibility, API version, HTTP cleartext restrictions and app permissions. Do not weaken macOS security or expose Mealie to the internet just to make the client work. If necessary, use Chrome as the mobile interface instead. Installing as a true PWA on a LAN HTTP URL may be restricted by browser secure-context requirements; **ordinary browser access is sufficient** for this milestone.

**HTTPS note:** these `http://` addresses are for a controlled, private LAN only; HTTP does not encrypt credentials in transit. Do not use this on a public or untrusted network. Do not add a reverse proxy, self-signed TLS certificate or remote tunnel in phase 1 without an explicit need.

## 6. Backups and maintenance

SQLite and Mealie's application files live under `./data/mealie`. A backup should contain the **entire data directory**, not just the SQLite DB file. The safest local filesystem snapshot is made while the container is stopped:

```bash
# From cookbook/
mkdir -p backups
docker compose stop mealie
tar -czf "backups/mealie-data-$(date +%Y%m%d-%H%M%S).tar.gz" -C data mealie
docker compose start mealie
```

Cursor may create `scripts/backup.sh` to perform this safely, but ensure that the script **restarts the container even if archiving fails** and does not overwrite older backups. Run it with user approval and report the resulting archive. Copy archives somewhere **outside the same Mac** (external disk, Time Machine, or private cloud storage); local-only backups are not disaster recovery.

Mealie also has a built-in **Admin Settings → Backups** interface to create/download a full application backup. This is useful for migration. Do not demonstrate a restore on the real data without explicit permission; restore replaces existing data.

Daily operations:

```bash
docker compose up -d                   # start
docker compose stop mealie             # stop without deleting data
docker compose restart mealie          # restart
docker compose ps                      # check status
docker compose logs -f --tail=100 mealie
```

**Updating:** do not use `:latest` or auto-update images. Before changing the pinned `v3.30.0` tag: read official Mealie release notes, create an **off-machine** backup, update the tag in `compose.yaml`, then run `docker compose pull && docker compose up -d` and verify login/recipes. Never use `docker compose down -v` (it can delete volumes). If macOS sleeps or Docker Desktop is closed, Mealie will not be reachable; that is expected for this home-use workflow.

## 7. Cookbook PDF handling and later roadmap — do not build now

The user's Google Drive folder contains five purchased PDFs (names observed November 6, 2026):

- `SHL_Cookbook_v4.pdf`
- `Stealth_Health_Meal_Prep_Cookbook_(2024).pdf`
- `Stealth_Health_Slow_Cooker_Cookbook_(2026_Update).pdf`
- `Creami Cravings - 2025-12-24.pdf`
- `Animal Based Carnivore Recipes.pdf`

The PDFs are **source documents**, not recipe data that Mealie automatically imports as complete cookbooks. Mealie natively imports recipes from websites, structured JSON/HTML, and manual entry. Its optional AI import supports pasted content and **images of individual recipe pages**, subject to AI-provider configuration and potential API costs. A bulk PDF-to-recipe parser with validation is **future development**, not part of the Docker setup.

Later, if requested:

**Phase 2 — recipe intake:** locally stage authorized PDFs in `imports/cookbooks/`; extract each recipe to structured fields (title, portions, units, ingredients, instructions, photos, nutritional estimates). Preserve source book/page attribution and review quantities before importing via Mealie API. Keep the original purchased PDFs private. Do not upload copyrighted books to public repositories or publish their content. For any external AI API, ask before uploading pages/content and disclose potential cost/privacy implications.

**Phase 3 — Walmart shopping companion:** use Mealie's documented REST API and a separately implemented React UI to read a shopping list, display each ingredient/quantity, generate a Walmart search URL, and offer **Got it / Skip / Next**. Let the user select products and complete checkout in Walmart. Do not attempt unauthorized scraping, background cart manipulation or automated checkout. Validate live Walmart link handling before building around it. This shopping feature is **not required to complete setup**.

## 8. Troubleshooting decision tree

| Symptom | What to check first |
|---|---|
| `docker: command not found` | Docker Desktop installed and CLI in PATH; ask user to install/start it |
| `Cannot connect to the Docker daemon` | Docker Desktop app running, `docker info` works |
| Port 9925 already allocated | `lsof -nP -iTCP:9925 -sTCP:LISTEN`; propose alternate host port, don't kill unrelated apps |
| Mealie page not loading on Mac | `docker compose ps`, `docker compose logs --tail=100 mealie`, `curl -i http://127.0.0.1:9925/api/app/about` |
| Permission denied inside `/app/data` | Inspect `./data/mealie` ownership, Docker file sharing, startup logs; do not use `chmod 777` |
| Login rejected | Check that this is first boot, bootstrap account is unchanged, or user has the updated credentials; avoid repeated attempts that could lock the account |
| Android cannot reach server | Confirm Mac IP, `.env` bind address, same Wi-Fi, macOS firewall, phone Chrome first |
| Android browser works but app fails | Third-party app compatibility / HTTP restrictions; use browser or investigate approved HTTPS setup later |
| Content vanished after restart | Check the **same** project root was used, `./data/mealie` bind is mounted, and Compose wasn't run under a different folder |
| Mac is asleep or Docker stopped | Wake Mac / start Docker; no 24/7 requirement |
| PDF doesn't import | Expected: full PDFs are not a one-click bulk native importer. Use per-recipe extraction later |

## 9. Instructions to Cursor for your completion report

At the end, write `SETUP_STATUS.md` with:

1. Host architecture and installed Docker / Docker Compose versions.
2. List of files added and any deviations from this brief, with reasons.
3. Executed test commands and results (omit tokens, user credentials and private recipe content).
4. Working Mac URL and, if enabled, the actual private LAN URL. Do **not** label an untested phone connection as working.
5. What the user must do personally (first login and password change; optional Android app sign-in).
6. How to start, stop, back up and update Mealie.
7. A concise list of next steps **only after** phase 1 works.

**Do not implement a Walmart integration, bulk PDF parser, cloud deployment, Google Drive synchronization, or automatic cookbook imports during this first pass.**

---

## 10. Sources verified for this brief

Official and project sources as of November 6, 2026:

- Mealie SQLite install and official Compose template: https://mealie.io/documentation/getting-started/installation/sqlite/
- Mealie installation checklist, bootstrap credentials, validation and backups: https://mealie.io/documentation/getting-started/installation/installation-checklist/
- Mealie settings and `BASE_URL`: https://mealie.io/documentation/getting-started/installation/backend-config/
- Mealie latest release / version history: https://github.com/mealie-recipes/mealie/releases
- Mealie backup/restore docs: https://mealie.io/documentation/getting-started/usage/backups-and-restoring/
- Mealie API: https://mealie.io/documentation/getting-started/api-usage/
- Mealie AI import: https://mealie.io/documentation/getting-started/installation/ai-providers/
- Mealie overview, PWA and shopping-list features: https://mealie.io/documentation/getting-started/introduction/
- Docker Desktop Mac installation: https://docs.docker.com/desktop/setup/install/mac-install/

Recheck release notes and version compatibility before future upgrades. This document is a **reviewed setup plan**, not evidence that any command has been executed successfully on the user's Mac.
