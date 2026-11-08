"""The Recipe Migration Tracker as a job queue.

Columns are located by header text, so inserted or reordered columns do not break the
worker. Work owns the existing columns; the worker writes only the columns in
WORKER_COLUMNS plus "Imported to Mealie?" and "Mealie slug", one cell at a time.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

READY = "Ready for import"
IMPORTING = "Importing"
IMPORTED = "Imported"
REVIEW = "Review needed"
FAILED = "Failed"
HELD = "Held"  # set by Work; the worker never imports it
STATUSES = (READY, IMPORTING, IMPORTED, REVIEW, FAILED, HELD)

ID = "Recipe ID"
NAME = "Recipe name"
BATCH = "Batch"
JSON_CREATED = "JSON created?"
ARTIFACT = "JSON artifact link"
IMPORTED_FLAG = "Imported to Mealie?"
SLUG = "Mealie slug"
REQUIRED_COLUMNS = (ID, NAME, BATCH, JSON_CREATED, ARTIFACT, IMPORTED_FLAG, SLUG)

STATUS = "Import status"
CLAIM = "Import claim"
MEALIE_ID = "Mealie recipe id"
DETAIL = "Import detail"
UPDATED = "Import updated"
SHA = "Imported JSON sha256"
WORKER_COLUMNS = (STATUS, CLAIM, MEALIE_ID, DETAIL, UPDATED, SHA)

LOG_HEADERS = ("Timestamp", "Recipe ID", "Recipe name", "Batch", "Status", "Detail", "Mealie slug", "JSON sha256", "Worker")
CATALOG_TAB = "Mealie Foods"
CATALOG_HEADERS = ("Food (use this name)", "Also matches (aliases, plural)", "Updated")
DECISIONS_TAB = "Catalog Decisions"
DECISIONS_HEADERS = ("New food name", "Decision", "Existing food (for Alias)", "Reason / source evidence", "Recorded by", "Worker result")
DECISIONS = ("Alias", "Distinct")
PROGRESS_TAB = "Migration Progress"

DRIVE_ID = re.compile(r"(?:/d/|[?&]id=)([A-Za-z0-9_-]{20,})")


class TrackerError(Exception):
    pass


def column_letter(index: int) -> str:
    letters = ""
    index += 1
    while index:
        index, rem = divmod(index - 1, 26)
        letters = chr(65 + rem) + letters
    return letters


def quote_tab(tab: str) -> str:
    return "'" + tab.replace("'", "''") + "'"


def drive_file_id(cell: str) -> str | None:
    match = DRIVE_ID.search(cell or "")
    return match.group(1) if match else None


def text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


@dataclass
class Row:
    number: int
    cells: dict

    def get(self, header: str) -> str:
        return self.cells.get(header, "")

    @property
    def recipe_id(self) -> str:
        return self.get(ID)

    @property
    def status(self) -> str:
        return self.get(STATUS)

    @property
    def file_id(self) -> str | None:
        return drive_file_id(self.get(ARTIFACT))


class Tracker:
    def __init__(self, sheets, tab: str, log_tab: str):
        self.sheets = sheets
        self.tab = tab
        self.log_tab = log_tab
        self.columns: dict[str, int] = {}
        self.headers: list[str] = []

    def load(self) -> list[Row]:
        grid = self.sheets.get_values([quote_tab(self.tab)], "FORMULA")[0]
        if not grid:
            raise TrackerError(f"Tab {self.tab!r} is empty.")
        self.headers = [text(h) for h in grid[0]]
        while self.headers and not self.headers[-1]:
            self.headers.pop()
        self.columns = {}
        for index, header in enumerate(self.headers):
            if header and header not in self.columns:
                self.columns[header] = index
        missing = [h for h in REQUIRED_COLUMNS if h not in self.columns]
        if missing:
            raise TrackerError(f"Tab {self.tab!r} is missing required columns: {', '.join(missing)}")
        rows = []
        for offset, values in enumerate(grid[1:], start=2):
            cells = {h: text(values[i]) if i < len(values) else "" for h, i in self.columns.items()}
            if cells.get(ID):
                rows.append(Row(offset, cells))
        return rows

    def missing_worker_columns(self) -> list[str]:
        return [h for h in WORKER_COLUMNS if h not in self.columns]

    def a1(self, header: str, row: int) -> str:
        return f"{quote_tab(self.tab)}!{column_letter(self.columns[header])}{row}"

    def read_cells(self, row_numbers: list[int], headers: tuple[str, ...]) -> dict[int, dict[str, str]]:
        """Fresh read of a few cells per row, used to compare-and-set before every write."""
        ranges = [self.a1(h, r) for r in row_numbers for h in headers]
        if not ranges:
            return {}
        values = self.sheets.get_values(ranges, "FORMULA")
        result: dict[int, dict[str, str]] = {}
        position = 0
        for r in row_numbers:
            cells = {}
            for h in headers:
                grid = values[position]
                cells[h] = text(grid[0][0]) if grid and grid[0] else ""
                position += 1
            result[r] = cells
        return result

    def write(self, updates: dict[tuple[int, str], str]) -> None:
        self.sheets.update_values([(self.a1(h, r), [[v]]) for (r, h), v in sorted(updates.items())])

    def append_log(self, rows: list[list[str]]) -> None:
        if rows:
            self.sheets.append_values(f"{quote_tab(self.log_tab)}!A1", rows)

    def publish_catalog(self, rows: list[list[str]]) -> None:
        """Replace the worker-owned Mealie Foods tab body (row 2 down); no other tab is touched."""
        self.sheets.clear_values(f"{quote_tab(CATALOG_TAB)}!A2:C")
        if rows:
            self.sheets.update_values([(f"{quote_tab(CATALOG_TAB)}!A2", rows)])

    def read_decisions(self) -> list[tuple[int, list[str]]]:
        """Rows of the Catalog Decisions tab as (sheet row number, six cells)."""
        grid = self.sheets.get_values([f"{quote_tab(DECISIONS_TAB)}!A2:F"], "FORMATTED_VALUE")[0]
        width = len(DECISIONS_HEADERS)
        return [(i, [text(v) for v in (r + [""] * width)[:width]]) for i, r in enumerate(grid, start=2) if any(text(v) for v in r)]

    def write_decision_results(self, results: dict[int, str]) -> None:
        self.sheets.update_values([(f"{quote_tab(DECISIONS_TAB)}!F{r}", [[v]]) for r, v in sorted(results.items())])

    def publish_progress(self, rows: list[list]) -> None:
        """Rewrite the worker-owned Migration Progress tab as one fixed-size block."""
        width = max(len(r) for r in rows)
        block = [list(r) + [""] * (width - len(r)) for r in rows]
        block += [[""] * width for _ in range(max(0, 60 - len(block)))]
        self.sheets.update_values([(f"{quote_tab(PROGRESS_TAB)}!A1", block)])

    def ensure_schema(self, apply: bool) -> list[str]:
        """Add the worker columns to the right of the existing ones and create the log tab.

        Existing cells, formulas and tabs are not touched. Safe to run repeatedly.
        """
        self.load()
        meta = self.sheets.metadata()
        sheets = {s["properties"]["title"]: s["properties"] for s in meta.get("sheets", [])}
        inventory = sheets[self.tab]
        actions: list[str] = []
        requests_: list[dict] = []
        missing = self.missing_worker_columns()
        start = len(self.headers)
        if missing:
            first, last = column_letter(start), column_letter(start + len(missing) - 1)
            actions.append(f"add columns {first}:{last} to {self.tab!r}: {', '.join(missing)}")
            have = inventory["gridProperties"]["columnCount"]
            if have < start + len(missing):
                requests_.append(
                    {
                        "appendDimension": {
                            "sheetId": inventory["sheetId"],
                            "dimension": "COLUMNS",
                            "length": start + len(missing) - have,
                        }
                    }
                )
        status_index = self.columns.get(STATUS, start + missing.index(STATUS) if STATUS in missing else None)
        actions.append(f"(re)apply dropdown with {len(STATUSES)} statuses on {column_letter(status_index)}2:{column_letter(status_index)}")
        validation = {
            "setDataValidation": {
                "range": {
                    "sheetId": inventory["sheetId"],
                    "startRowIndex": 1,
                    "startColumnIndex": status_index,
                    "endColumnIndex": status_index + 1,
                },
                "rule": {
                    "condition": {"type": "ONE_OF_LIST", "values": [{"userEnteredValue": s} for s in STATUSES]},
                    "strict": True,
                    "showCustomUi": True,
                },
            }
        }
        format_copy = None
        if missing and start > 0:
            format_copy = {
                "copyPaste": {
                    "source": {
                        "sheetId": inventory["sheetId"],
                        "startRowIndex": 0,
                        "endRowIndex": 1,
                        "startColumnIndex": start - 1,
                        "endColumnIndex": start,
                    },
                    "destination": {
                        "sheetId": inventory["sheetId"],
                        "startRowIndex": 0,
                        "endRowIndex": 1,
                        "startColumnIndex": start,
                        "endColumnIndex": start + len(missing),
                    },
                    "pasteType": "PASTE_FORMAT",
                }
            }
        tabs = (
            (self.log_tab, LOG_HEADERS),
            (CATALOG_TAB, CATALOG_HEADERS),
            (DECISIONS_TAB, DECISIONS_HEADERS),
            (PROGRESS_TAB, ("Cookbook migration progress",)),
        )
        new_tabs = [(name, headers) for name, headers in tabs if name not in sheets]
        for name, headers in new_tabs:
            actions.append(f"create tab {name!r} with headers {', '.join(headers)}")
        if not apply:
            return actions
        if requests_:
            self.sheets.batch_update(requests_)
        if missing:
            self.sheets.update_values(
                [(f"{quote_tab(self.tab)}!{column_letter(start + i)}1", [[h]]) for i, h in enumerate(missing)]
            )
        follow_up = [validation] + ([format_copy] if format_copy else [])
        for name, headers in new_tabs:
            follow_up.append(
                {
                    "addSheet": {
                        "properties": {
                            "title": name,
                            "gridProperties": {"rowCount": 5000, "columnCount": len(headers), "frozenRowCount": 1},
                        }
                    }
                }
            )
        self.sheets.batch_update(follow_up)
        for name, headers in new_tabs:
            self.sheets.update_values([(f"{quote_tab(name)}!A1", [list(headers)])])
        decisions_id = next(s["properties"]["sheetId"] for s in self.sheets.metadata()["sheets"] if s["properties"]["title"] == DECISIONS_TAB)
        self.sheets.batch_update(
            [
                {
                    "setDataValidation": {
                        "range": {"sheetId": decisions_id, "startRowIndex": 1, "startColumnIndex": 1, "endColumnIndex": 2},
                        "rule": {
                            "condition": {"type": "ONE_OF_LIST", "values": [{"userEnteredValue": d} for d in DECISIONS]},
                            "strict": True,
                            "showCustomUi": True,
                        },
                    }
                }
            ]
        )
        self.load()
        return actions
