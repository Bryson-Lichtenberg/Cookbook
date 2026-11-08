"""Migration progress: every indexed tracker row in exactly one category.

An empty import queue is not completion. The migration is complete only when no row is waiting
to be converted, published or imported; every row is then Imported or an explicit exception
(Held, Review needed, Failed).
"""

from __future__ import annotations

import re
from collections import Counter

import tracker as t

IMPORTED = "Imported"
QUEUED = "Ready and awaiting import"
REVIEW = "Review needed"
HELD = "Held for source review"
FAILED = "Failed"
UNPUBLISHED = "Converted, not yet marked Ready for import"
NOT_CONVERTED = "Not yet converted"
CATEGORIES = (IMPORTED, QUEUED, REVIEW, HELD, FAILED, UNPUBLISHED, NOT_CONVERTED)

# Work records a hold as Import status "Held", as "Held — reason" in Extraction QA or Notes / QA
# ("held for source review" in Batch 02), or only as a "- **ID · Name**" bullet in the batch
# folder's HELD_RECIPES.md.
HELD_TEXT = re.compile(r"\bheld\b\s*(?:—|–|:|for source review)", re.IGNORECASE)
HELD_BULLET = re.compile(r"^\s*[-*]\s+\**([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d{2,3}(?:-\d{2})?)\b", re.MULTILINE)
QA_COLUMNS = ("Extraction QA", "Notes / QA")


def held_ids(drive, conversion_folder_id: str, state) -> set[str]:
    """Recipe IDs listed in any batch folder's HELD_RECIPES.md; files are re-read only when changed."""
    cache = state.get("held_files") or {}
    fresh, ids = {}, set()
    for folder in drive.list_children(conversion_folder_id, folders_only=True):
        for item in drive.list_children(folder["id"], name="HELD_RECIPES.md"):
            version = item.get("sha256Checksum") or item.get("modifiedTime")
            known = cache.get(item["id"])
            if known and known[0] == version:
                listed = known[1]
            else:
                listed = HELD_BULLET.findall(drive.download(item["id"]).decode("utf-8", "replace"))
            fresh[item["id"]] = [version, listed]
            ids.update(listed)
    if fresh != cache:
        state.set("held_files", fresh)
    return ids


def category(row: t.Row, held: set[str] = frozenset()) -> str:
    status = row.status
    if status == t.IMPORTED or (not status and row.get(t.IMPORTED_FLAG).lower() == "yes"):
        return IMPORTED
    if status in (t.READY, t.IMPORTING):
        return QUEUED
    if status == t.REVIEW:
        return REVIEW
    if status == t.FAILED:
        return FAILED
    if status == t.HELD or row.recipe_id in held or any(HELD_TEXT.search(row.get(c)) for c in QA_COLUMNS):
        return HELD
    if row.get(t.JSON_CREATED).lower() == "yes":
        return UNPUBLISHED
    return NOT_CONVERTED


class Summary:
    def __init__(self, rows: list[t.Row], held: set[str] = frozenset()):
        self.total = len(rows)
        self.validated = sum(1 for r in rows if r.get(t.JSON_CREATED).lower() == "yes")
        self.counts = Counter({c: 0 for c in CATEGORIES})
        self.by_batch: dict[str, Counter] = {}
        for row in rows:
            name = category(row, held)
            self.counts[name] += 1
            self.by_batch.setdefault(row.get(t.BATCH) or "(no batch)", Counter())[name] += 1

    @property
    def complete(self) -> bool:
        return self.total > 0 and not (self.counts[QUEUED] or self.counts[UNPUBLISHED] or self.counts[NOT_CONVERTED])

    def state(self) -> str:
        c = self.counts
        if self.complete:
            return (
                f"Complete: all {self.total} indexed recipes are Imported ({c[IMPORTED]}) or an explicit exception "
                f"({c[HELD]} held, {c[REVIEW]} review needed, {c[FAILED]} failed)."
            )
        waiting = c[NOT_CONVERTED] + c[UNPUBLISHED]
        if c[QUEUED]:
            return f"Importing: {c[QUEUED]} recipe(s) queued; {waiting} not yet converted or published by Work."
        return f"In progress: the import queue is empty, but {waiting} recipe(s) are not yet converted or published by Work. This is not completion."

    def fingerprint(self) -> str:
        return ",".join(f"{c}={self.counts[c]}" for c in CATEGORIES)

    def lines(self) -> list[tuple[str, int]]:
        return [("Total indexed recipes", self.total), ("Validated JSON artifacts (JSON created? = Yes)", self.validated)] + [
            (c, self.counts[c]) for c in CATEGORIES
        ]

    def batch_table(self) -> list[list]:
        def order(name: str):
            match = re.search(r"\d+", name)
            return (name.lower().startswith("backlog"), not name.lower().startswith("pilot"), int(match.group()) if match else 0, name)

        table = [["Batch", "Total", *CATEGORIES]]
        for name in sorted(self.by_batch, key=order):
            counts = self.by_batch[name]
            table.append([name, sum(counts.values()), *(counts[c] for c in CATEGORIES)])
        return table

    def sheet_rows(self, updated: str, last_pass: str, reconciliation: str) -> list[list]:
        rows = [
            ["Cookbook migration progress (maintained by the Mac import worker; do not edit)"],
            ["Updated", updated],
            ["Last worker pass", last_pass],
            ["Migration state", self.state()],
            ["Final reconciliation", reconciliation],
            [],
        ]
        rows += [[label, value] for label, value in self.lines()]
        rows += [[]] + self.batch_table()
        width = len(CATEGORIES) + 2
        return [r + [""] * (width - len(r)) for r in rows]

    def text(self) -> str:
        out = [self.state(), ""]
        out += [f"{value:>5}  {label}" for label, value in self.lines()]
        out.append("")
        for row in self.batch_table():
            out.append("  ".join(f"{str(v):<{14 if i == 0 else 6}}" for i, v in enumerate(row[:2])) + "  " + "  ".join(str(v) for v in row[2:]))
        return "\n".join(out)
