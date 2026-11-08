"""One import cycle over the tracker queue.

Selection (never anything else):
- "Importing" rows claimed by this worker (resume after a crash or a retryable error), or
  claimed by another worker longer ago than claim_timeout_minutes;
- "Ready for import" rows;
- blank-status rows in a manifest-bridge batch whose MANIFEST.csv says validationResult=Pass and
  qaStatus Ready or Review before cooking (Work's existing publication signal);
- "Review needed" rows that were held only for a catalog decision, once the catalog or
  catalog_decisions.json has changed since (Work records decisions on the Catalog Decisions tab).
"Held", "Imported" and "Failed" rows are never picked up; Work republishes by setting Ready for import.
A cycle takes everything eligible, stopping early only at max_cycle_minutes.

Every job is verified before it is claimed: the JSON exists in Drive, its sha256 matches the
manifest when the manifest lists it, and it passes the schema. Claims and results are written
with a fresh read first, so a row changed by someone else in the meantime is left alone.
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import logging
import re
import socket
import time
import urllib.error
import urllib.parse
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path

import checks
import import_recipe as ir
import progress
import tracker as t
import verify_import
from backups import BackupError
from google_api import GoogleError, NotFound

OK_QA = ("Ready", "Review before cooking")
TRANSIENT_HTTP = re.compile(r"HTTP (5\d\d|429)")
DETAIL_LIMIT = 480


class CycleAbort(Exception):
    """Infrastructure problem: stop claiming, keep existing claims, retry next cycle."""


@dataclass
class Candidate:
    row: t.Row
    source: str  # ready | bridge | resume | recheck
    expected: str
    expected_claim: str = ""


@dataclass
class Prepared:
    candidate: Candidate
    file_id: str
    sha: str
    document: dict
    manifest: dict | None
    claim: str = ""

    @property
    def row(self) -> t.Row:
        return self.candidate.row


@dataclass
class Outcome:
    candidate: Candidate
    status: str
    detail: str
    slug: str | None = None
    mealie_id: str | None = None
    sha: str | None = None
    claimed: bool = False
    claim: str = ""


@dataclass
class Report:
    outcomes: list = field(default_factory=list)
    deferred: list = field(default_factory=list)
    conflicts: list = field(default_factory=list)
    warnings: list = field(default_factory=list)
    aborted: str | None = None

    def counts(self) -> dict:
        result: dict[str, int] = {}
        for o in self.outcomes:
            result[o.status] = result.get(o.status, 0) + 1
        return result

    def summary(self) -> str:
        parts = [f"{n} {s}" for s, n in sorted(self.counts().items())]
        parts += [f"{len(self.deferred)} deferred", f"{len(self.conflicts)} conflicts"]
        text = "cycle: " + ", ".join(parts)
        return text + (f"; aborted: {self.aborted}" if self.aborted else "")


def is_transient(exc: BaseException) -> bool:
    if isinstance(exc, GoogleError):
        return exc.transient
    if isinstance(exc, ir.ImportError):
        return bool(TRANSIENT_HTTP.search(str(exc)))
    return isinstance(exc, (urllib.error.URLError, TimeoutError, ConnectionError, socket.timeout))


def is_placeholder(recipe: dict) -> bool:
    """True when the recipe holds only what Mealie's create endpoint fills in: at most one
    ingredient with no food (the "1 Cup Flour" sample) and at most one sample step."""
    ingredients = recipe.get("recipeIngredient") or []
    steps = recipe.get("recipeInstructions") or []
    return (
        len(ingredients) <= 1
        and all(not i.get("food") and (i.get("note") or "").strip() in ("", "1 Cup Flour") for i in ingredients)
        and len(steps) <= 1
        and all((s.get("text") or "").startswith("Recipe steps as well as other fields") or not (s.get("text") or "").strip() for s in steps)
    )


def review_text(plan: checks.Plan) -> str:
    text = short([f.message for f in plan.review], 3)
    if plan.review_kind == "catalog":
        return text + (
            ". Same product: add an Alias row on the Catalog Decisions tab. Different product: add a Distinct row."
            " The worker retries on its own."
        )
    return text + ". Fix the JSON, then set Ready for import."


def short(items: list[str], limit: int = 6) -> str:
    shown = ", ".join(items[:limit])
    return shown + (f" (+{len(items) - limit} more)" if len(items) > limit else "")


def parse_claim(value: str) -> tuple[str, datetime | None]:
    parts = [p.strip() for p in value.split("|")]
    try:
        return parts[0], datetime.fromisoformat(parts[1])
    except (IndexError, ValueError):
        return parts[0] if parts else "", None


class Manifests:
    """MANIFEST.csv per Drive folder, read once per cycle."""

    def __init__(self, drive, conversion_folder_id: str):
        self.drive = drive
        self.conversion_folder_id = conversion_folder_id
        self.by_folder: dict[str, dict] = {}
        self.batch_folders: dict[str, str] | None = None

    def for_folder(self, folder_id: str) -> dict:
        if folder_id not in self.by_folder:
            files = self.drive.list_children(folder_id, name="MANIFEST.csv")
            entries = {}
            if files:
                text = self.drive.download(files[0]["id"]).decode("utf-8-sig")
                for row in csv.DictReader(io.StringIO(text)):
                    if row.get("recipeId"):
                        entry = {k: (v or "").strip() for k, v in row.items() if k}
                        # Absent qaStatus is the legacy layout; a blank cell stays blank.
                        if "qaStatus" not in entry and entry.get("validationResult") == "Pass":
                            entry["qaStatus"] = "Review before cooking" if entry.get("review") else "Ready"
                        entries[row["recipeId"].strip()] = entry
            self.by_folder[folder_id] = entries
        return self.by_folder[folder_id]

    def for_batch(self, batch: str) -> dict:
        if self.batch_folders is None:
            folders = self.drive.list_children(self.conversion_folder_id, folders_only=True)
            self.batch_folders = {f["name"].replace("_", " ").strip().lower(): f["id"] for f in folders}
        folder_id = self.batch_folders.get(batch.strip().lower())
        return self.for_folder(folder_id) if folder_id else {}


class Processor:
    def __init__(
        self,
        *,
        config: dict,
        tracker: t.Tracker,
        drive,
        state,
        mealie_factory,
        backups,
        decisions: checks.Decisions,
        worker_id: str,
        artifact_dir: Path,
        notify=None,
        now=None,
        hooks: dict | None = None,
        log: logging.Logger | None = None,
    ):
        self.config = config
        self.tracker = tracker
        self.drive = drive
        self.state = state
        self.mealie_factory = mealie_factory
        self.backups = backups
        self.decisions = decisions
        self.worker_id = worker_id
        self.artifact_dir = artifact_dir
        self.notify = notify or (lambda key, message: None)
        self.now = now or (lambda: datetime.now().astimezone())
        self.hooks = hooks or {}
        self.log = log or logging.getLogger("import-worker")
        self.client: ir.MealieClient | None = None
        self.dry_run = False
        self.report = Report()
        self._fingerprint: str | None = None

    # ----- cycle -------------------------------------------------------------------------

    def run(self, only: set[str] | None = None, limit: int | None = None, dry_run: bool = False) -> Report:
        self.dry_run = dry_run
        self.report = Report()
        self._fingerprint = None
        try:
            rows = self.tracker.load()
        except GoogleError as exc:
            self.notify("tracker", f"Cannot read the tracker: {exc}")
            raise CycleAbort(f"tracker unreadable: {exc}") from exc
        missing = self.tracker.missing_worker_columns()
        if missing:
            raise CycleAbort(f"tracker lacks worker columns {', '.join(missing)}; run: worker.py init-tracker --apply")
        self.client = self.mealie_factory()
        try:
            self.client.call("GET", "/api/users/self")
        except Exception as exc:  # noqa: BLE001 - any failure here means Mealie is unusable
            self.notify("mealie", f"Mealie is not reachable: {exc}")
            raise CycleAbort(f"Mealie unreachable: {exc}") from exc
        if not dry_run and not only:
            self.apply_catalog_decisions()
        manifests = Manifests(self.drive, self.config["conversion_folder_id"])
        candidates = self.select(rows, manifests, only)
        cap = min(limit or self.config["max_recipes_per_cycle"], self.config["max_recipes_per_cycle"])
        candidates = candidates[:cap]
        size = max(1, int(self.config["group_size"]))
        started, budget = time.monotonic(), float(self.config.get("max_cycle_minutes", 30)) * 60
        try:
            for start in range(0, len(candidates), size):
                if time.monotonic() - started > budget:
                    self.report.warnings.append(f"time budget reached; {len(candidates) - start} recipe(s) left for the next pass")
                    break
                self.run_group(candidates[start : start + size], manifests)
        except CycleAbort as exc:
            self.report.aborted = str(exc)
        if not dry_run and not self.report.aborted:
            self.publish_catalog()
        if not dry_run and not only and self.config.get("progress_tab", True):
            self.publish_progress(manifests)
        return self.report

    def apply_catalog_decisions(self) -> None:
        """Apply new rows of the Catalog Decisions tab once each. Alias makes the new food name match
        an existing Mealie food; Distinct lets the name be created as its own food."""
        try:
            entries = self.tracker.read_decisions()
        except GoogleError as exc:
            self.report.warnings.append(f"Catalog Decisions tab not read: {exc}")
            return
        results = {}
        stamp = self.now().strftime("%Y-%m-%d %H:%M")
        for number, (name, decision, existing, reason, by, result) in entries:
            if result or not name or not decision:
                continue
            foods = self.client.load_foods()
            current = foods.get(ir.normalize(name))
            if decision.lower() == "alias":
                if not existing:
                    results[number] = "Rejected: an Alias needs the existing food's name in column C"
                    continue
                try:
                    target = checks.add_alias(self.client, self.decisions, name, existing)
                except checks.CatalogError as exc:
                    results[number] = f"Rejected: {exc}"
                    continue
                except ir.ImportError as exc:
                    self.report.warnings.append(f"Catalog Decisions row {number} not applied yet: {exc}")
                    continue
                results[number] = f"Applied {stamp}: '{name}' now matches existing '{target}'"
            elif decision.lower() == "distinct":
                if current:
                    results[number] = f"Rejected: '{name}' already matches existing '{current['name']}'"
                    continue
                self.decisions.save(distinct_foods={name: f"{reason or 'no reason given'} ({by or 'Catalog Decisions tab'}, {stamp})"})
                results[number] = f"Applied {stamp}: '{name}' will be created as its own food"
            else:
                results[number] = "Rejected: Decision must be Alias or Distinct"
        if results:
            self.tracker.write_decision_results(results)
            self._fingerprint = None
            for number, text in sorted(results.items()):
                self.log.info("Catalog Decisions row %s: %s", number, text)

    def publish_progress(self, manifests: Manifests) -> None:
        """Rewrite the Migration Progress tab; once every indexed recipe is processed, reconcile
        the tracker, Import Log and Mealie (again whenever the counts change)."""
        try:
            rows = self.tracker.load()
            summary = progress.Summary(rows, progress.held_ids(self.drive, self.config["conversion_folder_id"], self.state))
            reconciliation = self.state.get("final_reconciliation") or {}
            if summary.complete and reconciliation.get("fp") != summary.fingerprint():
                import reconcile

                _, problems = reconcile.check(
                    rows, self.tracker, manifests, self.state, self.client, self.config.get("manifest_bridge_batches") or []
                )
                result = "passed: tracker, Import Log and Mealie agree" if not problems else f"{len(problems)} issue(s): {short(problems, 3)}"
                reconciliation = {"fp": summary.fingerprint(), "at": self.now().strftime("%Y-%m-%d %H:%M"), "result": result}
                self.state.set("final_reconciliation", reconciliation)
                self.notify("migration-complete", f"Every indexed recipe has been processed; final reconciliation {result}"[:200])
            if summary.complete:
                text = f"{reconciliation['at']}: {reconciliation['result']}"
            else:
                text = "Runs automatically once no recipe is waiting to be converted, published or imported."
            stamp = self.now().strftime("%Y-%m-%d %H:%M")
            last = self.report.summary() + (f"; {len(self.report.warnings)} warning(s)" if self.report.warnings else "")
            self.tracker.publish_progress(summary.sheet_rows(stamp, f"{stamp} on {self.worker_id}: {last}", text))
        except (GoogleError, ir.ImportError, t.TrackerError) as exc:
            self.report.warnings.append(f"Migration Progress tab not refreshed: {exc}")

    def publish_catalog(self) -> None:
        """Keep the tracker's Mealie Foods tab in step with the catalog so Work can reuse
        existing food names instead of creating near-duplicates."""
        try:
            client = self.mealie_factory()
            items, page = [], 1
            while True:
                data = client.call("GET", "/api/foods", query={"page": page, "perPage": 500})
                items.extend(ir.items_of(data))
                if page >= int(data.get("total_pages") or 1):
                    break
                page += 1
            rows = []
            for food in items:
                also = {a.get("name") for a in food.get("aliases") or [] if isinstance(a, dict) and a.get("name")}
                if food.get("pluralName"):
                    also.add(food["pluralName"])
                rows.append([food["name"], ", ".join(sorted(also, key=str.lower)), ""])
            rows.sort(key=lambda r: r[0].lower())
            fp = hashlib.sha256(json.dumps(rows, ensure_ascii=False).encode()).hexdigest()[:16]
            if self.state.get("catalog_tab_fp") == fp:
                return
            if rows:
                rows[0][2] = self.now().strftime("%Y-%m-%d %H:%M")
            self.tracker.publish_catalog(rows)
            self.state.set("catalog_tab_fp", fp)
        except (GoogleError, ir.ImportError) as exc:
            self.report.warnings.append(f"Mealie Foods tab not refreshed: {exc}")

    def select(self, rows: list[t.Row], manifests: Manifests, only: set[str] | None) -> list[Candidate]:
        resume, ready, bridge, recheck = [], [], [], []
        timeout = timedelta(minutes=self.config["claim_timeout_minutes"])
        bridge_batches = {b.strip().lower() for b in self.config.get("manifest_bridge_batches") or []}
        for row in rows:
            if only and row.recipe_id not in only:
                continue
            status = row.status
            if status == t.IMPORTING:
                owner, claimed_at = parse_claim(row.get(t.CLAIM))
                if owner == self.worker_id or claimed_at is None or self.now() - claimed_at > timeout:
                    resume.append(Candidate(row, "resume", t.IMPORTING, row.get(t.CLAIM)))
            elif status == t.READY:
                ready.append(Candidate(row, "ready", t.READY))
            elif status == "":
                if row.get(t.BATCH).strip().lower() in bridge_batches and row.get(t.JSON_CREATED).lower() == "yes":
                    try:
                        entry = manifests.for_batch(row.get(t.BATCH)).get(row.recipe_id)
                    except GoogleError as exc:
                        self.report.warnings.append(f"manifest unavailable for {row.get(t.BATCH)}: {exc}")
                        bridge_batches.discard(row.get(t.BATCH).strip().lower())
                        continue
                    if entry and entry.get("validationResult") == "Pass" and entry.get("qaStatus") in OK_QA:
                        bridge.append(Candidate(row, "bridge", ""))
            elif status == t.REVIEW:
                job = self.state.job(row.recipe_id)
                if job.get("review_kind") == "catalog" and job.get("catalog_fp") != self.fingerprint():
                    recheck.append(Candidate(row, "recheck", t.REVIEW))
            elif status == t.HELD:
                continue
            elif status not in t.STATUSES:
                self.report.warnings.append(f"{row.recipe_id}: unknown Import status {status!r} left untouched")
        return resume + recheck + ready + bridge

    def fingerprint(self) -> str:
        if self._fingerprint is None:
            self._fingerprint = checks.catalog_fingerprint(self.client, self.decisions)
        return self._fingerprint

    def run_group(self, group: list[Candidate], manifests: Manifests) -> None:
        prepared, early = [], []
        for candidate in group:
            try:
                result = self.prepare(candidate, manifests)
            except GoogleError as exc:
                if exc.transient:
                    raise CycleAbort(f"Google Drive unavailable: {exc}") from exc
                result = self.missing_or_unreadable(candidate, f"Drive refused the artifact: {exc}")
            if isinstance(result, Prepared):
                prepared.append(result)
            elif isinstance(result, Outcome):
                early.append(result)
        self.write(early)
        claimed = self.claim(prepared)
        outcomes = []
        for index, item in enumerate(claimed):
            try:
                outcomes.append(self.process(item))
            except CycleAbort as exc:
                for waiting in claimed[index:]:
                    outcomes.append(
                        Outcome(waiting.candidate, t.IMPORTING, f"Waiting to retry: {exc}", claimed=True, claim=waiting.claim)
                    )
                self.write(outcomes)
                raise
        self.write(outcomes)

    # ----- before the claim --------------------------------------------------------------

    def prepare(self, candidate: Candidate, manifests: Manifests):
        row = candidate.row
        file_id = row.file_id
        if not file_id:
            return self.missing_or_unreadable(candidate, "no Drive link in 'JSON artifact link'")
        try:
            meta = self.drive.metadata(file_id)
        except NotFound:
            return self.missing_or_unreadable(candidate, f"JSON artifact {file_id} not found in Drive")
        if meta.get("trashed"):
            return self.missing_or_unreadable(candidate, f"JSON artifact {file_id} is in the Drive trash")
        parents = meta.get("parents") or []
        entry = manifests.for_folder(parents[0]).get(row.recipe_id) if parents else None
        expected = (entry or {}).get("sha256") or None
        drive_sha = meta.get("sha256Checksum")
        if expected and drive_sha and expected != drive_sha:
            return self.pending(candidate, "the JSON in Drive does not match the sha256 in MANIFEST.csv")
        raw = self.artifact(file_id, drive_sha)
        sha = hashlib.sha256(raw).hexdigest()
        if drive_sha and sha != drive_sha:
            self.report.deferred.append(f"{row.recipe_id}: download did not match Drive's checksum")
            return None
        if expected and sha != expected:
            return self.pending(candidate, "the JSON in Drive does not match the sha256 in MANIFEST.csv")
        self.state.delete(f"pending:{row.recipe_id}")
        self.state.delete(f"missing:{row.recipe_id}")
        document, errors = checks.validate_bytes(raw)
        if errors:
            return Outcome(candidate, t.FAILED, "JSON fails mealie_import.schema.json v1.1: " + "; ".join(errors), sha=sha)
        record_id = document["extras"]["importRecordId"]
        if entry and entry.get("importRecordId") and entry["importRecordId"] != record_id:
            return Outcome(
                candidate,
                t.FAILED,
                f"artifact importRecordId {record_id!r} differs from MANIFEST.csv {entry['importRecordId']!r}; wrong file linked?",
                sha=sha,
            )
        if entry and (entry.get("validationResult") != "Pass" or entry.get("qaStatus") not in OK_QA):
            return Outcome(
                candidate,
                t.REVIEW,
                f"MANIFEST.csv marks this recipe {entry.get('qaStatus') or '?'} / {entry.get('validationResult') or '?'}; not imported",
                sha=sha,
            )
        if candidate.source == "recheck":
            plan = checks.plan(self.client, document, self.decisions)
            if plan.review:
                fp = checks.catalog_fingerprint(self.client, self.decisions)
                text = review_text(plan)
                self.state.save_job(row.recipe_id, review_kind=plan.review_kind, catalog_fp=fp)
                if text != row.get(t.DETAIL):
                    self.state.save_job(row.recipe_id, detail=text)
                    return Outcome(candidate, t.REVIEW, text, sha=sha)
                self.report.deferred.append(f"{row.recipe_id}: still waiting for a catalog decision")
                return None
        return Prepared(candidate, file_id, sha, document, entry)

    def artifact(self, file_id: str, drive_sha: str | None) -> bytes:
        cached = self.artifact_dir / f"{file_id}-{drive_sha}.json" if drive_sha else None
        if cached and cached.is_file():
            return cached.read_bytes()
        raw = self.drive.download(file_id)
        if drive_sha and hashlib.sha256(raw).hexdigest() == drive_sha:
            self.artifact_dir.mkdir(parents=True, exist_ok=True)
            cached.write_bytes(raw)
        return raw

    def pending(self, candidate: Candidate, reason: str):
        """Work may still be publishing; fail only if the problem persists past the grace period."""
        return self._grace(candidate, reason, "pending")

    def missing_or_unreadable(self, candidate: Candidate, reason: str):
        return self._grace(candidate, reason, "missing")

    def _grace(self, candidate: Candidate, reason: str, kind: str):
        key = f"{kind}:{candidate.row.recipe_id}"
        first = self.state.get(key)
        now = self.now()
        if candidate.source == "bridge":
            self.report.deferred.append(f"{candidate.row.recipe_id}: {reason}")
            return None
        if not first:
            self.state.set(key, now.isoformat())
            first = now.isoformat()
        waited = now - datetime.fromisoformat(first)
        if waited < timedelta(minutes=self.config["missing_artifact_grace_minutes"]):
            self.report.deferred.append(f"{candidate.row.recipe_id}: {reason} (waiting)")
            return None
        self.state.delete(key)
        return Outcome(candidate, t.FAILED, f"{reason} for {int(waited.total_seconds() // 60)} minutes")

    def claim(self, prepared: list[Prepared]) -> list[Prepared]:
        if not prepared:
            return []
        if self.dry_run:
            for item in prepared:
                item.claim = "(dry run)"
            return prepared
        stamp = self.now()
        current = self.tracker.read_cells([p.row.number for p in prepared], (t.ID, t.STATUS, t.CLAIM))
        updates, wanted = {}, []
        for item in prepared:
            cells = current[item.row.number]
            if (
                cells[t.ID] != item.row.recipe_id
                or cells[t.STATUS] != item.candidate.expected
                or (item.candidate.source == "resume" and cells[t.CLAIM] != item.candidate.expected_claim)
            ):
                self.report.conflicts.append(f"{item.row.recipe_id}: row changed before claim; skipped")
                continue
            job = self.state.job(item.row.recipe_id)
            if item.candidate.source != "resume":
                self.state.save_job(item.row.recipe_id, attempts=0)
                job["attempts"] = 0
            item.claim = f"{self.worker_id} | {stamp.isoformat(timespec='seconds')} | attempt {(job.get('attempts') or 0) + 1}"
            updates[(item.row.number, t.STATUS)] = t.IMPORTING
            updates[(item.row.number, t.CLAIM)] = item.claim
            updates[(item.row.number, t.UPDATED)] = stamp.strftime("%Y-%m-%d %H:%M:%S")
            wanted.append(item)
        if not wanted:
            return []
        self.tracker.write(updates)
        self.hook("after_claim", wanted)
        confirm = self.tracker.read_cells([p.row.number for p in wanted], (t.STATUS, t.CLAIM))
        claimed = []
        for item in wanted:
            cells = confirm[item.row.number]
            if cells[t.STATUS] == t.IMPORTING and cells[t.CLAIM] == item.claim:
                claimed.append(item)
            else:
                self.report.conflicts.append(f"{item.row.recipe_id}: claim overwritten by someone else; skipped")
        return claimed

    # ----- import ------------------------------------------------------------------------

    def process(self, item: Prepared) -> Outcome:
        rid = item.row.recipe_id
        document = item.document
        record_id = document["extras"]["importRecordId"]
        client = self.client
        job = self.state.job(rid)

        if job.get("status") == "imported" and job.get("sha256") == item.sha and job.get("slug"):
            recipe = self.get_recipe(job["slug"])
            if recipe and (recipe.get("extras") or {}).get("importRecordId") == record_id:
                if not verify_import.check(document, recipe, client):
                    return self.imported(item, recipe, ["already imported from this exact JSON; readback passed"])

        plan = checks.plan(client, document, self.decisions)
        if plan.review:
            text = review_text(plan)
            fp = checks.catalog_fingerprint(client, self.decisions) if plan.review_kind == "catalog" else None
            self.state.save_job(
                rid, status="review", sha256=item.sha, import_record_id=record_id, review_kind=plan.review_kind, catalog_fp=fp, detail=text
            )
            return Outcome(item.candidate, t.REVIEW, text, sha=item.sha, claimed=True, claim=item.claim)

        clash = self.name_clash(document, job)
        if clash:
            text = (
                f"name '{document['name'].strip()}' is already used by Mealie recipe '{clash}' from another source, "
                "and Mealie needs unique names. Fix the JSON with a distinct name (for example add the book or variant), "
                "then set Ready for import."
            )
            self.state.save_job(rid, status="review", sha256=item.sha, import_record_id=record_id, review_kind="qa", catalog_fp=None, detail=text)
            return Outcome(item.candidate, t.REVIEW, text, sha=item.sha, claimed=True, claim=item.claim)

        aliases = [f"'{name}' -> '{target}'" for name, target in plan.aliases.items()]
        if self.dry_run:
            extra = f"; new foods: {short(plan.new_foods)}" if plan.new_foods else ""
            extra += f"; would add aliases: {short(aliases)}" if aliases else ""
            return Outcome(item.candidate, "Would import", f"checks passed{extra}", sha=item.sha, claimed=True, claim=item.claim)

        try:
            backup = self.backups.ensure(client, self.now())
        except BackupError as exc:
            self.notify("backup", str(exc))
            raise CycleAbort(str(exc)) from exc
        if backup:
            self.log.info("backup: %s", backup)

        attempts = (job.get("attempts") or 0) + 1
        try:
            for name, target in plan.aliases.items():
                checks.add_alias(client, self.decisions, name, target)
            hint, recovered = self.slug_hint(item, job)
            self.state.save_job(rid, status="importing", sha256=item.sha, attempts=attempts, import_record_id=record_id)
            recipe = ir.upsert(client, document, existing_slug=hint)
            self.hook("after_upsert", item)
            self.state.save_job(rid, status="imported_unverified", slug=recipe["slug"], mealie_id=recipe["id"])
            fresh = client.call("GET", f"/api/recipes/{urllib.parse.quote(recipe['slug'])}")
            problems = verify_import.check(document, fresh, client)
        except checks.CatalogError as exc:
            text = f"could not add a spelling-variant alias: {exc}. Record the food on the Catalog Decisions tab."
            self.state.save_job(rid, status="review", sha256=item.sha, import_record_id=record_id, review_kind="qa", catalog_fp=None, detail=text)
            return Outcome(item.candidate, t.REVIEW, text, sha=item.sha, claimed=True, claim=item.claim)
        except Exception as exc:  # noqa: BLE001 - classified below
            if not is_transient(exc):
                if isinstance(exc, ir.ImportError):
                    self.state.save_job(rid, status="failed", detail=str(exc)[:DETAIL_LIMIT])
                    return Outcome(item.candidate, t.FAILED, f"Mealie rejected the import: {exc}", sha=item.sha, claimed=True, claim=item.claim)
                raise
            if not self.mealie_up():
                raise CycleAbort(f"Mealie stopped responding: {exc}") from exc
            if attempts >= self.config["max_attempts"]:
                self.state.save_job(rid, status="failed", detail=str(exc)[:DETAIL_LIMIT])
                return Outcome(
                    item.candidate, t.FAILED, f"gave up after {attempts} attempts: {exc}", sha=item.sha, claimed=True, claim=item.claim
                )
            self.state.save_job(rid, status="retry", detail=str(exc)[:DETAIL_LIMIT])
            return Outcome(
                item.candidate,
                t.IMPORTING,
                f"Retry pending (attempt {attempts}/{self.config['max_attempts']}): {exc}",
                sha=item.sha,
                claimed=True,
                claim=item.claim,
            )
        if problems:
            self.state.save_job(rid, status="failed", detail="readback differs")
            return Outcome(
                item.candidate,
                t.FAILED,
                f"imported as {fresh['slug']} but readback differs: {short(problems, 3)}",
                slug=fresh["slug"],
                mealie_id=fresh["id"],
                sha=item.sha,
                claimed=True,
                claim=item.claim,
            )
        self.state.save_job(rid, status="imported", review_kind=None, catalog_fp=None, detail=None)
        notes = ["readback passed"]
        if recovered:
            notes.append("adopted a recipe left half-created by an interrupted run")
        if plan.new_foods:
            notes.append(f"new foods: {short(plan.new_foods)}")
        if aliases:
            notes.append(f"spelling-variant aliases added: {short(aliases)}")
        if plan.new_units:
            notes.append(f"new approved units: {short(plan.new_units)}")
        return self.imported(item, fresh, notes)

    def imported(self, item: Prepared, recipe: dict, notes: list[str]) -> Outcome:
        self.state.save_job(item.row.recipe_id, status="imported", slug=recipe["slug"], mealie_id=recipe["id"], sha256=item.sha)
        if (item.manifest or {}).get("qaStatus") == "Review before cooking":
            notes = notes + ["Work QA: review before cooking"]
        return Outcome(
            item.candidate,
            t.IMPORTED,
            f"Imported {self.now().strftime('%Y-%m-%d %H:%M')}; " + "; ".join(notes),
            slug=recipe["slug"],
            mealie_id=recipe["id"],
            sha=item.sha,
            claimed=True,
            claim=item.claim,
        )

    def slug_hint(self, item: Prepared, job: dict) -> tuple[str | None, bool]:
        record_id = item.document["extras"]["importRecordId"]
        for slug in (job.get("slug"), item.row.get(t.SLUG)):
            if slug:
                recipe = self.get_recipe(slug)
                if recipe and (recipe.get("extras") or {}).get("importRecordId") == record_id:
                    return slug, False
        found = self.client.find_existing_slug(item.document["name"], record_id)
        if found:
            return found, False
        if job.get("status") in ("importing", "retry"):
            orphan = self.find_orphan(item.document["name"])
            if orphan:
                self.log.warning("%s: adopting half-created recipe %s", item.row.recipe_id, orphan)
                return orphan, True
        return None, False

    def name_clash(self, document: dict, job: dict) -> str | None:
        """Slug of a different recipe that already owns this name; Mealie rejects the update otherwise.
        A placeholder left by this recipe's own interrupted run is adopted later, so it is not a clash."""
        recipe = self.get_recipe(ir.mealie_slug(document["name"]))
        if not recipe or (recipe.get("extras") or {}).get("importRecordId") == document["extras"]["importRecordId"]:
            return None
        if job.get("status") in ("importing", "retry") and not (recipe.get("extras") or {}).get("importRecordId") and is_placeholder(recipe):
            return None
        return recipe["slug"]

    def find_orphan(self, name: str) -> str | None:
        """A recipe created by the importer's first POST whose update never ran: the same name
        (Mealie appends " (1)" when the name is taken), no importRecordId, and nothing but
        Mealie's placeholder ingredient and step."""
        page = self.client.call("GET", "/api/recipes", query={"search": name, "page": 1, "perPage": 50})
        pattern = re.compile(rf"{re.escape(name.strip())}( \(\d+\))?")
        found = []
        for summary in ir.items_of(page):
            if not pattern.fullmatch((summary.get("name") or "").strip()):
                continue
            recipe = self.get_recipe(summary["slug"])
            if recipe and not (recipe.get("extras") or {}).get("importRecordId") and is_placeholder(recipe):
                found.append(summary["slug"])
        return found[0] if len(found) == 1 else None

    def get_recipe(self, slug: str) -> dict | None:
        try:
            return self.client.call("GET", f"/api/recipes/{urllib.parse.quote(slug)}")
        except ir.ImportError as exc:
            if "HTTP 404" in str(exc):
                return None
            raise

    def mealie_up(self) -> bool:
        try:
            self.client.call("GET", "/api/users/self")
            return True
        except Exception:  # noqa: BLE001
            return False

    def hook(self, name: str, payload) -> None:
        if name in self.hooks:
            self.hooks[name](payload)

    # ----- results -----------------------------------------------------------------------

    def write(self, outcomes: list[Outcome]) -> None:
        if not outcomes:
            return
        if self.dry_run:
            self.report.outcomes.extend(outcomes)
            return
        current = self.tracker.read_cells([o.candidate.row.number for o in outcomes], (t.ID, t.STATUS, t.CLAIM))
        stamp = self.now()
        updates, log_rows, written = {}, [], []
        for o in outcomes:
            row = o.candidate.row
            cells = current[row.number]
            if o.claimed:
                unchanged = cells[t.STATUS] == t.IMPORTING and cells[t.CLAIM] == o.claim
            else:
                unchanged = cells[t.STATUS] == o.candidate.expected
            if cells[t.ID] != row.recipe_id or not unchanged:
                message = f"{row.recipe_id}: row changed while processing; result {o.status!r} not written ({o.detail[:120]})"
                self.report.conflicts.append(message)
                self.state.event(stamp.isoformat(), row.recipe_id, "conflict", message)
                continue
            detail = o.detail if len(o.detail) <= DETAIL_LIMIT else o.detail[: DETAIL_LIMIT - 1] + "…"
            updates[(row.number, t.STATUS)] = o.status
            updates[(row.number, t.DETAIL)] = detail
            updates[(row.number, t.UPDATED)] = stamp.strftime("%Y-%m-%d %H:%M:%S")
            updates[(row.number, t.CLAIM)] = o.claim if o.status == t.IMPORTING else ""
            if o.status == t.IMPORTED:
                updates[(row.number, t.IMPORTED_FLAG)] = "Yes"
                updates[(row.number, t.SLUG)] = o.slug or ""
                updates[(row.number, t.MEALIE_ID)] = o.mealie_id or ""
                updates[(row.number, t.SHA)] = o.sha or ""
            log_rows.append(
                [
                    stamp.strftime("%Y-%m-%d %H:%M:%S"),
                    row.recipe_id,
                    row.get(t.NAME),
                    row.get(t.BATCH),
                    o.status,
                    detail,
                    o.slug or "",
                    o.sha or "",
                    self.worker_id,
                ]
            )
            written.append(o)
        self.tracker.write(updates)
        self.tracker.append_log(log_rows)
        for o in written:
            self.state.event(stamp.isoformat(), o.candidate.row.recipe_id, o.status, o.detail)
            self.log.info("%s %s: %s", o.candidate.row.recipe_id, o.status, o.detail)
        self.report.outcomes.extend(written)
