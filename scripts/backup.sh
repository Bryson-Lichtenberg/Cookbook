#!/usr/bin/env bash
# Snapshot ./data/mealie while Mealie is stopped, then always start it again.
# Archives are timestamped and are never overwritten.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

mkdir -p backups
stamp="$(date +%Y%m%d-%H%M%S)"
archive="backups/mealie-data-${stamp}.tar.gz"

if [[ -e "$archive" ]]; then
  echo "Refusing to overwrite existing archive: $archive" >&2
  exit 1
fi

started_stop=0
cleanup() {
  local status=$?
  if [[ "$started_stop" -eq 1 ]]; then
    if ! docker compose start mealie; then
      echo "WARNING: mealie did not start again. Run: docker compose start mealie" >&2
      status=1
    fi
  fi
  exit "$status"
}
trap cleanup EXIT

docker compose stop mealie
started_stop=1

tar -czf "$archive" -C data mealie
echo "Wrote $archive"
