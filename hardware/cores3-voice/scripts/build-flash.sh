#!/bin/zsh
# Build and flash the CoreS3 demo.
# Loads hardware/cores3-voice/chef.env (companion URL and device token).
# Does not print the device token, any API key, or the Wi-Fi password.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD_ONLY=0
if [[ "${1:-}" == "--build-only" ]]; then
  BUILD_ONLY=1
elif [[ $# -gt 0 ]]; then
  echo "Unknown argument: $1" >&2
  exit 1
fi
# shellcheck disable=SC1091
source "$ROOT/device.env"
DEMO="$ROOT/upstream/esp-webrtc-solution/solutions/openai_demo"

if [[ -f "$ROOT/chef.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/chef.env"
  set +a
fi

if [[ -z "${CHEF_COMPANION_URL:-}" || -z "${CHEF_DEVICE_TOKEN:-}" ]]; then
  echo "Save CHEF_COMPANION_URL and CHEF_DEVICE_TOKEN in hardware/cores3-voice/chef.env"
  echo "See hardware/cores3-voice/chef.env.example. The OpenAI key stays on the companion."
  exit 1
fi

# A leftover shell key must not be compiled in. The project CMakeLists no longer reads it.
unset OPENAI_API_KEY

if [[ "$BUILD_ONLY" -eq 0 ]]; then
  "$ROOT/scripts/check-device.sh"
fi
"$ROOT/scripts/apply-wifi.sh"

# ESP-IDF export.sh is intended to be sourced.
# shellcheck disable=SC1091
source "$ROOT/toolchain/esp-idf/export.sh"
if ! command -v cmake >/dev/null 2>&1 || ! command -v ninja >/dev/null 2>&1; then
  python3 "$ROOT/toolchain/esp-idf/tools/idf_tools.py" install cmake ninja
  source "$ROOT/toolchain/esp-idf/export.sh"
fi

# Wake-word conversation control, the CoreS3 echo-reference fix, the larger app
# partition and the speech model partition live in firmware/ and replace the
# upstream copies on every build.
cp -R "$ROOT/firmware/." "$DEMO/"

# An existing sdkconfig ignores new sdkconfig.defaults entries, so carry the
# wake-word and display settings into it directly.
if [[ -f "$DEMO/sdkconfig" ]]; then
  python3 - "$DEMO/sdkconfig" << 'PY'
import pathlib, sys
path = pathlib.Path(sys.argv[1])
lines = path.read_text().splitlines()
wanted = ("CONFIG_MODEL_IN_FLASH", "CONFIG_SR_WN_WN9_COMPUTER_TTS")
unwanted = ("CONFIG_SPI_MASTER_ISR_IN_IRAM",)
if all(f"{k}=y" in lines for k in wanted) and all(f"# {k} is not set" in lines for k in unwanted):
    raise SystemExit(0)
keys = wanted + unwanted
lines = [l for l in lines if not any(l in (f"{k}=y", f"# {k} is not set") for k in keys)]
lines += [f"{k}=y" for k in wanted] + [f"# {k} is not set" for k in unwanted]
path.write_text("\n".join(lines) + "\n")
print("Updated wake-word and SPI settings in sdkconfig.")
PY
fi

cd "$DEMO"
python -m pip install --upgrade esp-bmgr-assist

# Board Manager only sees board packs that are already downloaded. The CoreS3
# definition lives in espressif/m5stack_boards. A hand-unpacked copy has no
# component-manager hash, so replace it with a managed download.
python - "$DEMO" << 'PY'
import shutil
import sys
from pathlib import Path

from idf_component_tools.manifest import SolvedComponent
from idf_component_tools.registry.service_details import get_storage_client
from idf_component_tools.sources import WebServiceSource
from idf_component_tools.sources.fetcher import ComponentFetcher

demo = Path(sys.argv[1])
name = "espressif/m5stack_boards"
version = "0.6.2"
managed = demo / "managed_components"
dest = managed / "espressif__m5stack_boards"
ready = (dest / ".component_hash").is_file() and (dest / "m5stack_cores3" / "board_info.yaml").is_file()
if ready:
    print("CoreS3 board pack already installed by the component manager.")
    raise SystemExit(0)
if dest.exists():
    shutil.rmtree(dest)
meta = get_storage_client("https://components.espressif.com").component(name, version)
component = SolvedComponent(
    name=name,
    version=version,
    component_hash=meta["component_hash"],
    source=WebServiceSource(registry_url="https://components.espressif.com"),
    dependencies=[],
)
ComponentFetcher(component, managed).download()
print(f"Installed {name} {version}")
PY

# GCC 14 treats this uint32_t logged with %d as an error. The registry copy
# still has the old specifier, so correct it before compiling.
python3 - "$DEMO/managed_components/espressif__esp_asrc/private_inc/asrc_utils.h" << 'PY'
import pathlib, sys
path = pathlib.Path(sys.argv[1])
if not path.is_file():
    raise SystemExit(0)
text = path.read_text()
old = 'ESP_LOGE(TAG, "Fail to allocate memory for \'%s\'(%d), line:%d", name, want_sz, __LINE__);'
new = 'ESP_LOGE(TAG, "Fail to allocate memory for \'%s\'(%" PRIu32 "), line:%d", name, (uint32_t)(want_sz), __LINE__);'
if old not in text:
    raise SystemExit(0)
if "#include <inttypes.h>" not in text:
    text = text.replace("#include <stdio.h>", "#include <inttypes.h>\n#include <stdio.h>", 1)
path.write_text(text.replace(old, new, 1))
print("Adjusted esp_asrc log format for GCC 14.")
PY

# The CoreS3 speaker shares its I2S port with the 4-channel microphone codec, so
# the negotiated bus runs 64 BCLK per frame. Without this, the AW88298 expects 32
# and stays silent.
python3 - "$DEMO/managed_components/espressif__esp_codec_dev/device/aw88298/aw88298.c" << 'PY'
import pathlib, sys
path = pathlib.Path(sys.argv[1])
if not path.is_file():
    raise SystemExit(0)
text = path.read_text()
old = """        case 16:
        default:
            break;"""
new = """        case 16:
        default:
            /* CoreS3 shares the I2S port with a 4-slot ES7210, so the duplex bus runs 64 BCLK per frame. */
            dac_iface |= 0x20;
            break;"""
if old in text:
    path.write_text(text.replace(old, new, 1))
    print("Set AW88298 to 64 BCLK per frame for the CoreS3 duplex bus.")
PY

idf.py gen-bmgr-config -b m5stack_cores3
idf.py build

python3 - "$DEMO/sdkconfig" << 'PY'
import pathlib, sys
text = pathlib.Path(sys.argv[1]).read_text()
required = (
    "CONFIG_ESPTOOLPY_FLASHSIZE_16MB=y",
    "CONFIG_IDF_TARGET_ESP32S3=y",
    "CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG=y",
    "CONFIG_SR_WN_WN9_COMPUTER_TTS=y",
)
missing = [item for item in required if item not in text]
if missing:
    raise SystemExit("Refusing to flash. sdkconfig is missing: " + ", ".join(missing))
if "CONFIG_ESPTOOLPY_FLASHSIZE_4MB=y" in text:
    raise SystemExit("Refusing to flash. sdkconfig still selects 4MB flash.")
print("sdkconfig targets ESP32-S3, 16MB flash, USB serial console, Computer wake word.")
PY

if [[ "$BUILD_ONLY" -eq 0 ]]; then
  idf.py -p "$PORT" flash
  echo "Flashed $PORT. In this same terminal, run: idf.py -p $PORT monitor"
else
  echo "Build finished. Did not flash."
fi
