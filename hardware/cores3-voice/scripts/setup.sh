#!/bin/zsh
# Install ESP-IDF and the Espressif OpenAI demo. Does not read or write secrets.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IDF_TAG="v5.4.4"
WEBRTC_REV="dc3ab928137916d7b214a9a8ffe52e0e81794471"
IDF_DIR="$ROOT/toolchain/esp-idf"
UPSTREAM="$ROOT/upstream/esp-webrtc-solution"
MANIFEST="$UPSTREAM/solutions/openai_demo/main/idf_component.yml"

mkdir -p "$ROOT/toolchain" "$ROOT/upstream"

if [[ ! -x "$IDF_DIR/install.sh" ]]; then
  echo "Cloning ESP-IDF $IDF_TAG"
  git clone --depth 1 --recursive -b "$IDF_TAG" https://github.com/espressif/esp-idf.git "$IDF_DIR"
fi

echo "Installing ESP-IDF tools for esp32s3"
(cd "$IDF_DIR" && ./install.sh esp32s3)

if [[ ! -d "$UPSTREAM/.git" ]]; then
  echo "Cloning esp-webrtc-solution"
  git clone --depth 1 https://github.com/espressif/esp-webrtc-solution.git "$UPSTREAM"
fi

head_rev="$(git -C "$UPSTREAM" rev-parse HEAD)"
if [[ "$head_rev" != "$WEBRTC_REV" ]]; then
  git -C "$UPSTREAM" fetch --depth 1 origin "$WEBRTC_REV"
  git -C "$UPSTREAM" checkout --detach "$WEBRTC_REV"
fi

python3 - "$MANIFEST" << 'PY'
import pathlib, sys
path = pathlib.Path(sys.argv[1])
text = path.read_text()
needle = "espressif/m5stack_boards:"
if needle in text:
    raise SystemExit(0)
anchor = '  espressif/esp_board_manager:\n    version: "~0.7"\n'
insert = anchor + '  espressif/m5stack_boards:\n    version: "0.6.2"\n'
if anchor not in text:
    raise SystemExit("idf_component.yml no longer matches the pinned demo; board dependency was not added")
path.write_text(text.replace(anchor, insert, 1))
print("Added espressif/m5stack_boards 0.6.2")
PY

echo "Toolchain and demo sources are ready."
echo "Wi-Fi goes in hardware/cores3-voice/wifi.env."
echo "The OpenAI key stays in walmart-companion/.env. The board uses hardware/cores3-voice/chef.env."
