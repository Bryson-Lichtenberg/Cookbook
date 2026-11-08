"""In-memory stand-ins for Google Sheets, Google Drive and Mealie used by the worker tests."""

from __future__ import annotations

import copy
import hashlib
import re
import sys
import urllib.error
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORKER = HERE.parent
ROOT = WORKER.parents[1]
for path in (ROOT, ROOT / "imports" / "tools", WORKER):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))

import import_recipe as ir  # noqa: E402
from google_api import NotFound  # noqa: E402


class Crash(BaseException):
    """Simulates the process dying (not caught by `except Exception`)."""


def col_index(letters: str) -> int:
    index = 0
    for ch in letters:
        index = index * 26 + ord(ch) - 64
    return index - 1


def parse_range(range_: str):
    tab, _, cells = range_.rpartition("!") if "!" in range_ else (range_, "", "")
    if tab.startswith("'"):
        tab = tab[1:-1].replace("''", "'")
    if not cells:
        return tab, None
    m = re.fullmatch(r"([A-Z]+)(\d+)(?::([A-Z]+)(\d*))?", cells)
    c1, r1 = col_index(m.group(1)), int(m.group(2)) - 1
    if m.group(3) is None:
        return tab, (r1, c1, r1, c1)
    r2 = int(m.group(4)) - 1 if m.group(4) else None
    return tab, (r1, c1, r2, col_index(m.group(3)))


class FakeSheets:
    def __init__(self, tabs: dict[str, list[list]]):
        self.grids = {name: [list(r) for r in rows] for name, rows in tabs.items()}
        self.props = {
            name: {"sheetId": i, "title": name, "gridProperties": {"rowCount": 1000, "columnCount": max(26, len(rows[0]) if rows else 26)}}
            for i, (name, rows) in enumerate(tabs.items())
        }
        self.validations: list[dict] = []
        self.writes: list[tuple[str, object]] = []
        self.on_write = None

    def cell(self, tab: str, row: int, col: int):
        grid = self.grids[tab]
        if row < len(grid) and col < len(grid[row]):
            return grid[row][col]
        return None

    def set_cell(self, tab: str, row: int, col: int, value) -> None:
        grid = self.grids[tab]
        while len(grid) <= row:
            grid.append([])
        while len(grid[row]) <= col:
            grid[row].append("")
        grid[row][col] = value

    def get_values(self, ranges, render="FORMULA"):
        out = []
        for range_ in ranges:
            tab, box = parse_range(range_)
            grid = self.grids[tab]
            if box is None:
                rows = [list(r) for r in grid]
            else:
                r1, c1, r2, c2 = box
                r2 = len(grid) - 1 if r2 is None else r2
                rows = [[self.cell(tab, r, c) for c in range(c1, c2 + 1)] for r in range(r1, r2 + 1)]
            rows = [[("" if v is None else v) for v in r] for r in rows]
            for r in rows:
                while r and r[-1] == "":
                    r.pop()
            while rows and not rows[-1]:
                rows.pop()
            out.append(rows)
        return out

    def update_values(self, data):
        for range_, values in data:
            if self.on_write:
                self.on_write(range_, values)
            tab, box = parse_range(range_)
            r1, c1 = box[0], box[1]
            for i, row in enumerate(values):
                for j, value in enumerate(row):
                    self.set_cell(tab, r1 + i, c1 + j, value)
                    self.writes.append((range_, value))

    def append_values(self, range_, rows):
        tab, _ = parse_range(range_)
        grid = self.grids[tab]
        while grid and not any(v not in ("", None) for v in grid[-1]):
            grid.pop()
        for row in rows:
            grid.append(list(row))

    def clear_values(self, range_):
        tab, box = parse_range(range_)
        r1, c1, r2, c2 = box
        grid = self.grids[tab]
        for r in range(r1, len(grid) if r2 is None else r2 + 1):
            for c in range(c1, c2 + 1):
                if r < len(grid) and c < len(grid[r]):
                    grid[r][c] = ""
        self.writes.append((range_, "<clear>"))

    def metadata(self):
        return {"properties": {"title": "Fake tracker"}, "sheets": [{"properties": copy.deepcopy(p)} for p in self.props.values()]}

    def batch_update(self, requests_):
        for request in requests_:
            if "appendDimension" in request:
                spec = request["appendDimension"]
                prop = next(p for p in self.props.values() if p["sheetId"] == spec["sheetId"])
                prop["gridProperties"]["columnCount"] += spec["length"]
            elif "setDataValidation" in request:
                self.validations.append(request["setDataValidation"])
            elif "addSheet" in request:
                props = request["addSheet"]["properties"]
                self.grids[props["title"]] = []
                self.props[props["title"]] = {"sheetId": len(self.props), "title": props["title"], "gridProperties": dict(props["gridProperties"])}
        return {}


class FakeDrive:
    def __init__(self):
        self.files: dict[str, dict] = {}
        self.fail_downloads = 0

    def add_folder(self, file_id: str, name: str, parent: str | None = None) -> None:
        self.files[file_id] = {"id": file_id, "name": name, "mimeType": "application/vnd.google-apps.folder", "parents": [parent] if parent else [], "trashed": False}

    def put(self, file_id: str, name: str, data: bytes, parent: str) -> None:
        self.files[file_id] = {"id": file_id, "name": name, "mimeType": "application/json", "parents": [parent], "trashed": False, "data": data}

    def metadata(self, file_id: str) -> dict:
        if file_id not in self.files:
            raise NotFound(f"no file {file_id}", 404)
        item = {k: v for k, v in self.files[file_id].items() if k != "data"}
        if "data" in self.files[file_id]:
            item["sha256Checksum"] = hashlib.sha256(self.files[file_id]["data"]).hexdigest()
            item["size"] = str(len(self.files[file_id]["data"]))
        return item

    def download(self, file_id: str) -> bytes:
        if file_id not in self.files:
            raise NotFound(f"no file {file_id}", 404)
        return self.files[file_id]["data"]

    def list_children(self, folder_id, name=None, folders_only=False):
        out = []
        for item in self.files.values():
            if folder_id in item["parents"] and not item["trashed"]:
                if name is not None and item["name"] != name:
                    continue
                if folders_only and item["mimeType"] != "application/vnd.google-apps.folder":
                    continue
                out.append(self.metadata(item["id"]))
        return out


slugify = ir.mealie_slug


class FakeMealie:
    """Enough of the Mealie v3 REST API for import_recipe, plan_import and verify_import."""

    def __init__(self, foods: list[str], units: list[tuple[str, str]]):
        self.foods = [{"id": str(uuid.uuid4()), "name": n, "pluralName": None, "aliases": []} for n in foods]
        self.units = [{"id": str(uuid.uuid4()), "name": n, "pluralName": None, "abbreviation": a, "aliases": []} for n, a in units]
        self.recipes: dict[str, dict] = {}
        self.backups: list[str] = []
        self.down = False
        self.failures: list[tuple[str, str, BaseException]] = []
        self.calls: list[tuple[str, str]] = []

    def fail(self, method: str, path_prefix: str, exc: BaseException, times: int = 1) -> None:
        for _ in range(times):
            self.failures.append((method, path_prefix, exc))

    def add_alias(self, food_name: str, alias: str) -> None:
        next(f for f in self.foods if f["name"] == food_name)["aliases"].append({"name": alias})

    def handle(self, method: str, path: str, payload=None, query=None):
        self.calls.append((method, path))
        if self.down:
            raise urllib.error.URLError("connection refused")
        for i, (m, prefix, exc) in enumerate(self.failures):
            if m == method and path.startswith(prefix):
                del self.failures[i]
                raise exc
        query = query or {}
        if path == "/api/users/self":
            return {"username": "fake"}
        if path == "/api/units":
            if method == "GET":
                return {"items": copy.deepcopy(self.units), "total_pages": 1}
            unit = {"id": str(uuid.uuid4()), "name": payload["name"], "pluralName": None, "abbreviation": payload.get("abbreviation"), "aliases": []}
            self.units.append(unit)
            return copy.deepcopy(unit)
        if path == "/api/foods":
            if method == "GET":
                return {"items": copy.deepcopy(self.foods), "total_pages": 1}
            food = {"id": str(uuid.uuid4()), "name": payload["name"], "pluralName": None, "aliases": []}
            self.foods.append(food)
            return copy.deepcopy(food)
        if path.startswith("/api/foods/"):
            food = next(f for f in self.foods if f["id"] == path.rsplit("/", 1)[1])
            if method == "PUT":
                food.update(copy.deepcopy(payload))
            return copy.deepcopy(food)
        if path == "/api/admin/backups":
            if method == "POST":
                self.backups.append(f"mealie_backup_{len(self.backups) + 1}.zip")
                return {"message": "ok"}
            return {"imports": [{"name": n} for n in self.backups]}
        if path.startswith("/api/admin/backups/") and method == "DELETE":
            self.backups.remove(path.rsplit("/", 1)[1])
            return None
        if path == "/api/recipes":
            if method == "POST":
                name, n = payload["name"], 0
                while slugify(name) in self.recipes:
                    n += 1
                    name = f"{payload['name']} ({n})"
                slug = slugify(name)
                self.recipes[slug] = {
                    "id": str(uuid.uuid4()), "slug": slug, "name": name,
                    "recipeIngredient": [{"quantity": 0.0, "unit": None, "food": None, "note": "1 Cup Flour", "display": "1 Cup Flour"}],
                    "recipeInstructions": [{"title": "", "text": "Recipe steps as well as other fields in the recipe page support markdown syntax."}],
                    "extras": {}, "settings": {"public": False, "showNutrition": False},
                    "notes": [], "tags": [], "tools": [], "recipeCategory": [],
                }
                return slug
            search = (query.get("search") or "").lower()
            items = [{"slug": r["slug"], "name": r["name"]} for r in self.recipes.values() if search in r["name"].lower()]
            return {"items": items, "total": len(items), "total_pages": 1}
        if path.startswith("/api/recipes/"):
            slug = path.rsplit("/", 1)[1]
            if slug not in self.recipes:
                raise ir.ImportError(f"{method} {path} -> HTTP 404: not found")
            if method == "PUT":
                new_slug = slugify(payload["name"])
                if new_slug != slug and new_slug in self.recipes:
                    raise ir.ImportError(f'{method} {path} -> HTTP 400: {{"detail":{{"message":"Recipe already exists"}}}}')
                stored = copy.deepcopy(payload)
                for ing in stored.get("recipeIngredient") or []:
                    if ing.get("quantity") is not None:
                        ing["quantity"] = round(float(ing["quantity"]), 3)
                stored["id"], stored["slug"] = self.recipes.pop(slug)["id"], new_slug
                self.recipes[new_slug] = stored
                return copy.deepcopy(stored)
            return copy.deepcopy(self.recipes[slug])
        raise ir.ImportError(f"{method} {path} -> HTTP 404: fake route missing")

    def by_record(self, record_id: str) -> list[dict]:
        return [r for r in self.recipes.values() if (r.get("extras") or {}).get("importRecordId") == record_id]


class FakeClient(ir.MealieClient):
    def __init__(self, server: FakeMealie):
        super().__init__("http://fake", "token")
        self.server = server

    def call(self, method, path, payload=None, query=None):
        return self.server.handle(method, path, payload, query)
