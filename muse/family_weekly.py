"""Plan a weekly review using the checked-in index as the cloud baseline."""
import hashlib
import json
from collections import Counter, defaultdict
from copy import deepcopy
from datetime import datetime, timezone
from urllib.parse import quote

from build_index import packed
from family import digest, validate

SOURCE_TYPES_WITH_LINK = {"website", "social_media"}
ACTIONS = {"approve", "reject", "duplicate", "variation"}


def review(index, previous, submissions, decisions, *, public_enabled=False):
    """Return a private ledger and derived reports. Inputs are never mutated."""
    state = deepcopy(previous)
    records = state.setdefault("records", {})
    queue = state.setdefault("unreported", {})
    public = index["recipes-compact.jsonl"]
    catalog = index["foods.json"]
    broad = index["discovery-terms.json"]
    published_ids = {row["id"] for row in public}
    approved_rows = [item["row"] for item in records.values()
                     if "row" in item and item["row"]["id"] not in published_ids]
    sources = {row["id"]: (row.get("record"), None) for row in public}
    sources.update({recipe_id: tuple(value) for recipe_id, value in
                    state.get("curated_sources", {}).items()
                    if recipe_id in published_ids and len(value) == 2})
    sources.update({key: (item.get("stable_id"), item.get("source_key"))
                    for key, item in records.items() if "row" in item})
    now = datetime.now(timezone.utc).isoformat()
    incoming = {}
    for key, item in sorted(submissions.items()):
        document = item.get("document")
        if not isinstance(document, dict) or document.get("submission_id") != key:
            incoming[key] = None
            continue
        try:
            result = validate(document, catalog, broad)
            incoming[key] = (document, result)
        except (ValueError, OverflowError):
            incoming[key] = None

    candidates = [*public, *approved_rows]
    for key, entry in incoming.items():
        old = records.get(key, {})
        decision = decisions.get(key, {})
        excluded = (decision.get("action") in {"reject", "duplicate"}
                    and decision.get("sha256") == submissions[key]["checksum"])
        if entry is not None and not excluded and not old.get("row") and entry[1].get("row"):
            document, result = entry
            candidates.append(result["row"])
            sources[key] = (document["source"]["stable_id"], result.get("source_key"))

    for key, item in sorted(submissions.items()):
        entry = incoming[key]
        doc, initial = entry if entry is not None else ({}, {})
        checksum = item["checksum"]
        old = records.get(key, {})
        decision = decisions.get(key, {})
        decision = decision if decision.get("sha256") == checksum else {}
        if old.get("sha256") == checksum and old.get("decision") == decision and (
            old.get("status") in {"approved_private", "approved_public", "rejected", "duplicate"}
        ):
            continue
        if not old:
            queue.setdefault(key, {"new": True})
        label = {"title": short(doc.get("name"), "Unreadable submission"),
                 "contributor": short(doc.get("contributor"), "Unknown contributor"),
                 "file_id": item["file_id"]}
        structural = ([error for error in initial.get("errors", [])
                       if error != "Review possible duplicates before publication"]
                      if entry else [item.get("error", "Invalid submission file or ID")])
        result = validate(doc, catalog, broad, candidates, sources) if entry and initial.get("row") else initial
        conflicts = result.get("duplicates", [])
        issues = list(result.get("errors", structural))
        manual = decision.get("action")
        status = "held"
        approved = None
        if key in published_ids and not old.get("row"):
            issues = ["Submission UUID already exists in the public baseline"]
        elif old.get("row"):
            issues = ["An approved revision changed. Submit the variation under a new UUID."]
        elif manual in {"reject", "duplicate"}:
            status = "rejected" if manual == "reject" else "duplicate"
            if manual == "duplicate" and decision.get("reference") not in {row["id"] for row in candidates} - {key}:
                status = "held"
                issues.append("Manual duplicate decision requires a known reference")
        elif not structural:
            ref = decision.get("reference")
            valid_variation = manual == "variation" and bool(conflicts) and set(conflicts) <= {ref}
            if valid_variation:
                issues = [issue for issue in issues if issue != "Review possible duplicates before publication"]
            if initial.get("warnings") and manual not in {"approve", "variation"}:
                issues.extend(initial["warnings"])
            source = doc["source"]
            if source["type"] in SOURCE_TYPES_WITH_LINK and not source["url"]:
                issues.append("Missing creator/source link")
            if source["type"] in {"photo", "pdf", "other"} and not (source["url"] or source["stable_id"]):
                issues.append("Source attribution needs review")
            if doc["rights"] == "unknown":
                issues.append("Publication permissions are unknown")
            if not issues:
                approved = initial["row"]
                if valid_variation:
                    approved = {**approved, "variant_of": ref}
                public_ok = public_enabled and doc["rights"] == "metadata_allowed"
                status = "approved_public" if public_ok else "approved_private"
        if status in {"rejected", "duplicate"}:
            issues = []
        history = list(old.get("history", []))
        if (status, checksum, issues, decision) != (
            old.get("status"), old.get("sha256"), old.get("issues"), old.get("decision")
        ):
            history.append({"at": now, "status": status, "sha256": checksum,
                            "issues": issues, "decision": decision})
        record = {**old, **label, "status": status, "sha256": checksum, "decision": decision,
                  "issues": issues, "duplicates": conflicts, "history": history}
        if approved:
            record.update(row=approved, approved_status=status, stable_id=doc["source"]["stable_id"],
                          source_key=initial.get("source_key"), approved_sha256=checksum)
            queue.setdefault(key, {})["approved"] = status
        if status in {"duplicate", "rejected"} and old.get("status") != status:
            queue.setdefault(key, {})["resolution"] = status
        records[key] = record
    return state


def short(value, fallback):
    return " ".join(value.split())[:120] if isinstance(value, str) and value.strip() else fallback


def bundle(index, state):
    """Append approved public metadata. The curated and previously published rows are immutable."""
    rows = list(index["recipes-compact.jsonl"])
    ids = {row["id"] for row in rows}
    additions = []
    for key, item in sorted(state["records"].items()):
        if item.get("approved_status") == "approved_public" and key not in ids:
            row = item["row"]
            fields = {"id", "name", "servings", "foods", "categories", "methods", "calories", "protein_g",
                      "collection", "source", "attributes", "nutrition_basis", "possible_methods", "variant_of"}
            if row["id"] != key or set(row) - fields or not set(row["foods"]) <= set(index["foods.json"]):
                raise ValueError("Approved public metadata no longer matches catalog or publication shape")
            if any(needle in packed(row).lower() for needle in ("https://", "http://", "drive.google.com", "@")):
                raise ValueError("Approved public metadata contains a link or handle")
            additions.append(row)
    if not additions:
        return {}
    postings = defaultdict(list, deepcopy(index["ingredient-index.json"]))
    categories = defaultdict(list, deepcopy(index["categories.json"]))
    locations = deepcopy(index["recipe-locations.json"])
    for row in additions:
        for food in row["foods"]:
            postings[food].append(row["id"])
        for category in row["categories"]:
            categories[category].append(row["id"])
        locations[row["id"]] = {"access": "authorized_copy"}
    for ids_list in (*postings.values(), *categories.values()):
        ids_list.sort()
    rows.extend(additions)
    rows.sort(key=lambda row: row["id"])
    members = {name: packed(value) + "\n" for name, value in index.items()
               if name != "recipes-compact.jsonl"}
    members.update({
        "recipes-compact.jsonl": "".join(packed(row) + "\n" for row in rows),
        "ingredient-index.json": packed(postings) + "\n",
        "categories.json": packed(categories) + "\n",
        "recipe-locations.json": packed(locations) + "\n",
    })
    hashes = {name: hashlib.sha256(body.encode()).hexdigest() for name, body in members.items()}
    members["version.json"] = packed({
        "schema": 1, "recipe_count": len(rows), "files": hashes,
        "version": hashlib.sha256(packed(hashes).encode()).hexdigest()[:16],
    }) + "\n"
    return members


def private_index(state):
    """Discovery only. Keep file links in the authorized family index."""
    return {
        "schema": 1,
        "recipes": [
            {"recipe": item["row"], "sha256": item["approved_sha256"],
             "access": (f"https://drive.google.com/open?id={quote(item['file_id'], safe='')}"
                        if item["sha256"] == item["approved_sha256"] else None)}
            for _, item in sorted(state["records"].items()) if item.get("approved_status")
        ],
    }


def report(state):
    records = state["records"]
    events = state["unreported"]
    held = [item for item in records.values() if item["status"] == "held"]
    if not held and not events:
        return None
    counts = Counter(event.get("approved") for event in events.values())
    duplicates = sum(bool(item["duplicates"]) for item in held) + sum(
        event.get("resolution") == "duplicate" for event in events.values())
    lines = [
        f"New submissions: {sum(bool(e.get('new')) for e in events.values())}",
        f"Approved and published publicly: {counts['approved_public']}",
        f"Approved for authorized family search: {counts['approved_private']}",
        f"Needs review: {len(held)}",
        f"Duplicate candidates or decisions: {duplicates}",
    ]
    if held:
        lines.extend(["", "Needs your attention"])
        for item in held:
            lines.append(f"- {item['title']} ({item['contributor']}): {'; '.join(item['issues'])}")
            lines.append("  https://drive.google.com/open?id=" + quote(item["file_id"], safe=""))
    activity = [(records[key], event) for key, event in events.items()
                if event.get("approved") or event.get("resolution")]
    if activity:
        lines.extend(["", "Processed"])
        for item, event in activity:
            lines.append(f"- {item['title']} ({item['contributor']}): "
                         f"{event.get('approved') or event.get('resolution')}")
    return "\n".join(lines)


def make_decision(document, action, reason, reference=None):
    if action not in ACTIONS or not reason.strip() or (action in {"variation", "duplicate"} and not reference):
        raise ValueError("A reason and an existing recipe reference are required for duplicate/variation decisions")
    if action == "variation" and reference == document.get("submission_id"):
        raise ValueError("A variation requires a new UUID and a different reference")
    return {"sha256": digest(document), "action": action, "reason": reason.strip(), "reference": reference}
