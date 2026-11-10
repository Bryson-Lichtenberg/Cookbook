#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/host-tests/out"
mkdir -p "$OUT"
cc -std=c11 -O2 -Wall -Wextra -Werror \
  -I "$ROOT/firmware/main" \
  -o "$OUT/face_test" \
  "$ROOT/host-tests/face_test.c" \
  "$ROOT/host-tests/png.c" \
  "$ROOT/firmware/main/chef_face.c" \
  -lm
"$OUT/face_test" "$OUT"
