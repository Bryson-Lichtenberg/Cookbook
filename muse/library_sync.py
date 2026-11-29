"""Mirror indexed recipe JSON into an authorized Drive folder."""
import argparse
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import re
from urllib.error import HTTPError
from urllib.parse import urlencode
from uuid import uuid4

from build_index import packed
from family import digest, read_json
from planning import read_index
from weekly_io import DRIVE, UPLOAD, request, require_id

MANIFEST = "recipe-location-manifest.json"
JSON_TYPE = "application/json"
OWNER_FIELDS = {"userId", "groupId", "householdId", "lastMade"}
RECIPE_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")


def encoded(document):
    return (packed(document) + "\n").encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def revision(document):
    return (document.get("extras") or {}).get("personalVariationDate")


def prepare(index, export, family_index=None, fetch_family=None):
    """Select current Mealie records by UUID and optionally mirror approved family files."""
    current = {}
    for document in export["recipes"]:
        if document["id"] in current:
            raise ValueError(f"Duplicate Mealie UUID: {document['id']}")
        current[document["id"]] = document
    family = {}
    for item in (family_index or {}).get("recipes", []):
        key = item["recipe"]["id"]
        if key in family:
            raise ValueError(f"Duplicate authorized family UUID: {key}")
        family[key] = item
    result = {}
    for row in index["recipes-compact.jsonl"]:
        key = row["id"]
        if not RECIPE_ID.fullmatch(key) or key in result:
            raise ValueError(f"Invalid or duplicate indexed UUID: {key}")
        if row.get("collection") == "family":
            location = family.get(key, {})
            access = location.get("access") or ""
            match = re.fullmatch(r"https://drive.google.com/open\?id=([A-Za-z0-9_-]+)", access)
            if not match or fetch_family is None:
                raise ValueError(f"Approved family recipe lacks an authorized revision: {key}")
            document = json.loads(fetch_family(match[1]))
            if document.get("submission_id") != key or digest(document) != location.get("sha256"):
                raise ValueError(f"Approved family recipe identity or digest mismatch: {key}")
        else:
            if key not in current:
                raise ValueError(f"Indexed recipe missing in current Mealie export: {key}")
            document = {field: value for field, value in current[key].items() if field not in OWNER_FIELDS}
            extras = document.get("extras") or {}
            if extras.get("importRecordId") != row.get("record"):
                raise ValueError(f"Source identity differs for {key}")
            if row.get("revision") and (revision(document) or "") < row["revision"]:
                raise ValueError(f"Mealie export predates indexed revision: {key}")
        if not document.get("recipeIngredient") or not document.get("recipeInstructions"):
            raise ValueError(f"Incomplete recipe: {key}")
        result[key] = encoded(document)
    return result


class DriveLibrary:
    """Use user OAuth for My Drive writes, or a suitably authorized shared-drive account."""
    def __init__(self, folder, transport):
        self.folder = require_id(folder)
        self.transport = transport

    def files(self):
        params = {"q": f"'{self.folder}' in parents and trashed = false",
                  "fields": "nextPageToken,files(id,name,parents,mimeType,sha256Checksum,capabilities(canDownload))",
                  "pageSize": 1000, "supportsAllDrives": "true", "includeItemsFromAllDrives": "true"}
        while True:
            page = json.loads(self.transport(DRIVE + "?" + urlencode(params)))
            yield from page["files"]
            if not page.get("nextPageToken"):
                break
            params["pageToken"] = page["nextPageToken"]

    def read(self, file_id):
        return self.transport(f"{DRIVE}/{require_id(file_id)}?alt=media&supportsAllDrives=true")

    def put(self, name, data, current=None):
        if current:
            ident = current["id"]
            self.transport(f"{UPLOAD}/{require_id(ident)}?uploadType=media&supportsAllDrives=true",
                           data=data, method="PATCH")
            return ident
        generated = self.transport(DRIVE + "/generateIds?count=1&space=drive")
        ident = require_id(json.loads(generated)["ids"][0])
        boundary = uuid4().hex
        meta = encoded({"id": ident, "name": name, "parents": [self.folder], "mimeType": JSON_TYPE})
        body = BytesIO()
        for part in (meta, data):
            body.write(f"--{boundary}\r\nContent-Type: application/json\r\n\r\n".encode())
            body.write(part)
            body.write(b"\r\n")
        body.write(f"--{boundary}--\r\n".encode())
        try:
            self.transport(UPLOAD + "?uploadType=multipart&supportsAllDrives=true",
                           data=body.getvalue(), method="POST",
                           content_type=f"multipart/related; boundary={boundary}")
        except HTTPError as error:
            if error.code != 409 or self.read(ident) != data:
                raise
        return ident


def reconcile(drive, expected, version, *, apply=False, verify_downloads=False):
    names = defaultdict(list)
    for item in drive.files():
        names[item["name"]].append(item)
    allowed = {key + ".json" for key in expected} | {MANIFEST}
    report = {
        "verified": 0, "created": 0, "updated": 0, "missing": [], "stale": [],
        "duplicates": sorted(name for name in allowed if len(names.get(name, [])) > 1),
        "inaccessible": [],
        "extra_json": sorted(name for name in names if name.endswith(".json") and name not in allowed),
    }
    locations = {}

    def compare(key):
        data = expected[key]
        name = key + ".json"
        matches = names.get(name, [])
        if len(matches) > 1:
            return key, "duplicate", None
        try:
            existing = matches[0] if matches else None
            expected_hash = sha(data)
            file_id = existing["id"] if existing else None
            changed = None
            if file_id is None:
                if not apply:
                    return key, "missing", None
                file_id = drive.put(name, data)
                changed = "created"
            elif existing.get("capabilities", {}).get("canDownload") is False:
                return key, "inaccessible", None
            elif (existing.get("sha256Checksum") or sha(drive.read(file_id))) != expected_hash:
                if not apply:
                    return key, "stale", None
                file_id = drive.put(name, data, existing)
                changed = "updated"
            if (verify_downloads or changed) and sha(drive.read(file_id)) != expected_hash:
                return key, "stale", None
            doc = json.loads(data)
            return key, changed or "verified", {"file_id": file_id, "sha256": expected_hash,
                                               "revision": revision(doc), "image": doc.get("image")}
        except HTTPError:
            return key, "inaccessible", None

    if apply and report["duplicates"]:
        raise ValueError("Duplicate destination filenames must be resolved before applying changes")
    # Create/update only from one sync process. Read-only auditing can use parallel requests.
    if apply:
        results = list(map(compare, sorted(expected)))
    else:
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(compare, sorted(expected)))
    for key, status, item in results:
        if item is not None:
            locations[key] = item
            report["verified"] += 1
        if status in {"created", "updated"}:
            report[status] += 1
        elif status in {"missing", "stale", "inaccessible"}:
            report[status].append(key)

    if len(locations) != len(expected) or report["duplicates"]:
        return report, None
    manifest = {"schema": 1, "index_version": version, "hash": "sha256-raw-bytes", "recipes": locations}
    if apply:
        current = names.get(MANIFEST, [None])[0]
        payload = encoded(manifest)
        ident = current["id"] if current else None
        unchanged = ident and drive.read(ident) == payload
        if not unchanged:
            ident = drive.put(MANIFEST, payload, current)
        if drive.read(ident) != payload:
            raise ValueError("Drive manifest readback differs from verified files")
        report["manifest_file_id"] = ident
    return report, manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("export", type=Path)
    parser.add_argument("--index", type=Path, default=Path("indexes"))
    parser.add_argument("--family-index-id")
    parser.add_argument("--private-manifest", type=Path)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--verify-downloads", action="store_true")
    args = parser.parse_args()
    folder = os.environ["COOKBOOK_LIBRARY_FOLDER_ID"]
    token = os.environ["COOKBOOK_LIBRARY_ACCESS_TOKEN"]
    drive = DriveLibrary(folder, lambda url, **kwargs: request(url, token=token, **kwargs))
    index = read_index(args.index)
    version = read_json(args.index / "version.json")["version"]
    family = json.loads(drive.read(args.family_index_id)) if args.family_index_id else None
    expected = prepare(index, read_json(args.export), family, drive.read)
    report, manifest = reconcile(drive, expected, version, apply=args.apply,
                                 verify_downloads=args.verify_downloads)
    if args.private_manifest and manifest:
        with os.fdopen(os.open(args.private_manifest, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as stream:
            stream.write(encoded(manifest))
    print(json.dumps(report))
    if manifest is None:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
