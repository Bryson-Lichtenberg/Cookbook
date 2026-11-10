#!/bin/zsh
# Read the chip identity. Refuses anything other than the CoreS3 already identified on this Mac.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck disable=SC1091
source "$ROOT/device.env"

if [[ ! -e "$PORT" ]]; then
  echo "CoreS3 port $PORT is not present. Plug in the CoreS3 with a USB-C data cable."
  exit 1
fi

info="$(esptool --port "$PORT" flash-id)"
chip="$(printf '%s\n' "$info" | awk -F': +' '/^Chip type:/ { print $2; exit }')"
mac="$(printf '%s\n' "$info" | awk -F': +' '/^MAC:/ { print tolower($2); exit }')"
flash="$(printf '%s\n' "$info" | awk -F': +' '/Detected flash size:/ { print $2; exit }')"

echo "Port:  $PORT"
echo "Chip:  $chip"
echo "MAC:   $mac"
echo "Flash: $flash"

if [[ "$chip" != ${EXPECT_CHIP}* || "$mac" != "$EXPECT_MAC" || "$flash" != "$EXPECT_FLASH" ]]; then
  echo "This is not the expected CoreS3. Refusing to continue."
  exit 1
fi

echo "Device matches the CoreS3."
