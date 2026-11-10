#!/bin/zsh
# Copy Wi-Fi from wifi.env into the local demo. Does not print the password.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
python3 - "$ROOT" << 'PY'
import pathlib, re, sys
root = pathlib.Path(sys.argv[1])
env_path = root / "wifi.env"
settings = root / "upstream/esp-webrtc-solution/solutions/openai_demo/main/settings.h"
if not env_path.is_file():
    raise SystemExit("Copy wifi.env.example to wifi.env and fill in the 2.4 GHz network.")
if not settings.is_file():
    raise SystemExit("Demo sources are missing. Run scripts/setup.sh first.")

values = {}
for raw in env_path.read_text().splitlines():
    line = raw.strip()
    if not line or line.startswith("#") or "=" not in line:
        continue
    key, value = line.split("=", 1)
    values[key.strip()] = value.strip().strip('"').strip("'")

ssid = values.get("WIFI_SSID", "")
password = values.get("WIFI_PASSWORD", "")
if not ssid or not password:
    raise SystemExit("wifi.env needs both WIFI_SSID and WIFI_PASSWORD.")

for label, value in (("SSID", ssid), ("password", password)):
    if not value.isascii() or any(ch in value for ch in '"\\'):
        raise SystemExit(f"Wi-Fi {label} must be ASCII and cannot contain quotes or backslashes.")

file = settings.read_text()
updated, ssid_count = re.subn(
    r'#define WIFI_SSID\s+".*"',
    f'#define WIFI_SSID "{ssid}"',
    file,
    count=1,
)
updated, password_count = re.subn(
    r'#define WIFI_PASSWORD\s+".*"',
    f'#define WIFI_PASSWORD "{password}"',
    updated,
    count=1,
)
if ssid_count != 1 or password_count != 1:
    raise SystemExit("settings.h did not contain the expected Wi-Fi defines.")
settings.write_text(updated)
print("Wi-Fi written into the local demo settings.")
PY
