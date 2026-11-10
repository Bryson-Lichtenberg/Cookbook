#!/bin/sh
# Create voice-evals/.venv and install the WebRTC client. Does not play audio.
set -eu
cd "$(dirname "$0")"
PY=/opt/homebrew/bin/python3.12
if [ ! -x "$PY" ]; then
  echo "python3.12 is required at $PY" >&2
  exit 1
fi
"$PY" -m venv .venv
.venv/bin/pip install --disable-pip-version-check -r requirements.txt
.venv/bin/python -c 'import aiortc, av; print("aiortc", aiortc.__version__); print("av", av.__version__)'
