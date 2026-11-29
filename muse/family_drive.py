"""Download authorized submission JSONs to a private review directory."""
import argparse
import json
import os
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from uuid import UUID

API = "https://www.googleapis.com/drive/v3/files"
MAX_BYTES = 1024 * 1024


def fetch(path, params, token):
    request = Request(API + path + "?" + urlencode(params),
                      headers={"Authorization": "Bearer " + token})
    with urlopen(request, timeout=30) as response:
        data = response.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("Drive response exceeds 1 MB")
    return data


def download(folder, output, token):
    if not folder or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-" for c in folder):
        raise ValueError("Supply the authenticated submissions folder ID")
    params = {
        "q": f"'{folder}' in parents and trashed = false and mimeType = 'application/json'",
        "fields": "nextPageToken,files(id,name)",
        "pageSize": 100,
    }
    listed = {}
    while True:
        page = json.loads(fetch("", params, token))
        for file in page["files"]:
            name = file["name"]
            try:
                recipe_id = UUID(name.removesuffix(".json"))
            except ValueError:
                continue
            if recipe_id.version != 4 or name != f"{recipe_id}.json":
                continue
            if name in listed and listed[name] != file["id"]:
                raise ValueError(f"Conflicting Drive files named {name}; review before retry")
            listed[name] = file["id"]
        if not page.get("nextPageToken"):
            break
        params["pageToken"] = page["nextPageToken"]
    output = Path(output)
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    count = 0
    for name, file_id in sorted(listed.items()):
        if not file_id or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-" for c in file_id):
            raise ValueError("Invalid Drive file ID")
        data = fetch("/" + file_id, {"alt": "media"}, token)
        body = json.loads(data)
        if not isinstance(body, dict) or body.get("submission_id") != name[:-5]:
            raise ValueError(f"{name}: submission ID does not match file name")
        path = output / name
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            if path.read_bytes() != data:
                raise ValueError(f"{name}: local copy differs; review the new revision separately")
        else:
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
            count += 1
    return count


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    count = download(os.environ["FAMILY_DRIVE_FOLDER_ID"], args.output,
                     os.environ["FAMILY_DRIVE_ACCESS_TOKEN"])
    print(f"Downloaded {count} new submissions.")
