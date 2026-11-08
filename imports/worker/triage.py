"""Read-only triage of tracker rows in Review needed or Failed.

Run from the repo root: .venv/bin/python imports/worker/triage.py
Prints catalog clues from Import detail and cached JSON artifacts. Changes nothing.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import tracker as t

_NEW_FOOD = re.compile(r"new food '([^']*)'")
_EXISTING = re.compile(r"existing '([^']*)'")
_NEW_UNIT = re.compile(r"new unit '([^']*)'")
_CATALOG_PART = re.compile(r"^new (?:food|unit) '[^']*'")
_CATALOG_SUFFIX = re.compile(r"\. Same product: add an Alias row\b.*\Z", re.DOTALL)
_MORE = re.compile(r" \(\+\d+ more\)")
_OTHER_HINTS = (
    "already used by Mealie recipe",
    "appears in",
    "Fix the JSON",
    "MANIFEST.csv",
    "schema",
)
_CACHED = re.compile(r"-([0-9a-f]{64})\.json\Z")

HERE = Path(__file__).resolve().parent


def parse_detail(detail: str) -> dict:
    """New foods, existing foods they resemble, new units, and whether a non-catalog reason is present."""
    text = detail or ""
    return {
        "new_foods": _unique(_NEW_FOOD.findall(text)),
        "existing": _unique(_EXISTING.findall(text)),
        "units": _unique(_NEW_UNIT.findall(text)),
        "other": _has_other(text),
    }


def _unique(values: list[str]) -> list[str]:
    seen: set[str] = set()
    result = []
    for value in values:
        if value not in seen:
            seen.add(value)
            result.append(value)
    return result


def _has_other(detail: str) -> bool:
    if any(hint in detail for hint in _OTHER_HINTS):
        return True
    text = _CATALOG_SUFFIX.sub("", _MORE.sub("", detail.strip())).strip()
    parts = [part.strip() for part in text.split(", ") if part.strip()]
    return any(_CATALOG_PART.match(part) is None for part in parts)


def decided_names(path: Path) -> set[str]:
    data = json.loads(path.read_text())
    names = set()
    for group in ("aliases_added", "distinct_foods"):
        for key in data.get(group) or {}:
            names.add(str(key).casefold())
    return names


def read_json(raw: bytes) -> dict | None:
    try:
        document = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return document if isinstance(document, dict) else None


def food_name(item: dict) -> str:
    food = item.get("food") or {}
    if not isinstance(food, dict):
        return ""
    return str(food.get("name") or "").strip()


def usage_index(artifact_dir: Path) -> dict[str, list[tuple[str, str]]]:
    """food name (casefolded) -> (importRecordId prefix, originalText) from cached artifacts."""
    index: dict[str, list[tuple[str, str]]] = {}
    if not artifact_dir.is_dir():
        return index
    for path in sorted(item for item in artifact_dir.glob("*.json") if item.is_file()):
        document = read_json(path.read_bytes())
        if not document:
            continue
        extras = document.get("extras") or {}
        record = str(extras.get("importRecordId") or "")[:40] if isinstance(extras, dict) else ""
        for item in document.get("recipeIngredient") or []:
            if not isinstance(item, dict):
                continue
            name = food_name(item)
            if not name:
                continue
            use = (record, item.get("originalText"))
            bucket = index.setdefault(name.casefold(), [])
            if use not in bucket:
                bucket.append(use)
    return index


def cached_artifact(artifact_dir: Path, file_id: str) -> dict | None:
    if not file_id or not artifact_dir.is_dir():
        return None
    prefix = f"{file_id}-"
    matches = []
    for path in artifact_dir.iterdir():
        if path.is_file() and path.name.startswith(prefix) and _CACHED.search(path.name):
            sha = _CACHED.search(path.name).group(1)
            if path.name == f"{file_id}-{sha}.json":
                matches.append(path)
    if not matches:
        return None
    newest = max(matches, key=lambda path: path.stat().st_mtime)
    return read_json(newest.read_bytes())


def artifact_for(artifact_dir: Path, drive, row) -> dict | None:
    cached = cached_artifact(artifact_dir, row.file_id or "")
    if cached is not None:
        return cached
    if not row.file_id:
        return None
    try:
        raw = drive.download(row.file_id)
    except Exception:
        return None
    if not isinstance(raw, (bytes, bytearray)):
        return None
    return read_json(bytes(raw))


def ingredients_named(document: dict | None, name: str) -> list[dict]:
    if not document:
        return []
    key = name.casefold()
    found = []
    for item in document.get("recipeIngredient") or []:
        if isinstance(item, dict) and food_name(item).casefold() == key:
            found.append(item)
    return found


def report(rows, artifact_dir: Path, drive, decided: set[str]) -> None:
    index = usage_index(artifact_dir)
    catalog_only = 0
    source_fix = 0
    shown = 0
    for row in rows:
        if row.status not in (t.REVIEW, t.FAILED):
            continue
        shown += 1
        detail = row.get(t.DETAIL)
        parsed = parse_detail(detail)
        if parsed["other"]:
            source_fix += 1
        else:
            catalog_only += 1
        print(f"== {row.recipe_id} [{row.status}] {row.get(t.BATCH)} | {row.get(t.NAME)}")
        print(f"   detail: {detail[:200]}")
        pending = [name for name in parsed["new_foods"] if name.casefold() not in decided]
        document = artifact_for(artifact_dir, drive, row) if pending else None
        for name in parsed["new_foods"]:
            if name.casefold() in decided:
                print(f"   (already decided: {name})")
                continue
            matches = ingredients_named(document, name)
            if not matches:
                print(f"   new '{name}': original={None!r} note={None!r}")
            for item in matches:
                print(f"   new '{name}': original={item.get('originalText')!r} note={item.get('note')!r}")
        for name in parsed["existing"]:
            uses = index.get(name.casefold(), [])[:3]
            shown_uses = ", ".join(f"{record} {text!r}".strip() for record, text in uses)
            print(f"   existing '{name}' used as: {shown_uses}".rstrip())
    print(f"{shown} rows: {catalog_only} catalog-only, {source_fix} need a source/JSON fix.")


def main() -> int:
    import sys

    sys.path[:0] = ["imports/worker", "imports/tools", "."]
    import worker

    config = worker.load_config()
    _, _, drive, tr = worker.google(config)
    rows = tr.load()
    artifact_dir = (worker.ROOT / config["state_dir"] / "artifacts").resolve()
    report(rows, artifact_dir, drive, decided_names(HERE / "catalog_decisions.json"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
