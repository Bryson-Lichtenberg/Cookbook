"""Authenticated Drive storage, SMTP notifications, and index-only Git publication."""
import hashlib
import json
import os
from pathlib import Path
import re
import smtplib
import ssl
import subprocess
import time
from email.message import EmailMessage
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from build_index import packed
from family import digest

DRIVE = "https://www.googleapis.com/drive/v3/files"
UPLOAD = "https://www.googleapis.com/upload/drive/v3/files"
DRIVE_ID = re.compile(r"[A-Za-z0-9_-]+")
UUID_FILE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json")
MAX_DOCUMENT = 1024 * 1024
MAX_STATE = 12 * MAX_DOCUMENT


def request(url, *, data=None, token=None, method=None, max_bytes=MAX_STATE,
            content_type="application/json"):
    headers = {"Content-Type": content_type}
    if token:
        headers["Authorization"] = "Bearer " + token
    for attempt in range(3):
        try:
            with urlopen(Request(url, data=data, headers=headers, method=method), timeout=30) as response:
                body = response.read(max_bytes + 1)
            if len(body) > max_bytes:
                raise ValueError("Drive file exceeds the configured size limit")
            return body
        except HTTPError as error:
            if error.code not in {408, 429, 500, 502, 503, 504} or attempt == 2:
                raise
        except (TimeoutError, URLError):
            if attempt == 2:
                raise
        time.sleep(2 ** attempt)


def require_id(value):
    if not DRIVE_ID.fullmatch(value):
        raise ValueError("Invalid Drive identifier")
    return value


class Drive:
    def __init__(self, settings):
        self.settings = settings
        token_form = {name: settings[name] for name in ("client_id", "client_secret", "refresh_token")}
        token_form["grant_type"] = "refresh_token"
        body = request("https://oauth2.googleapis.com/token", data=urlencode(token_form).encode(),
                       content_type="application/x-www-form-urlencoded")
        self.token = json.loads(body)["access_token"]
        for role in ("folder", "ledger", "private_index", "decisions"):
            require_id(settings[role])
        if len({settings[key] for key in ("folder", "ledger", "private_index", "decisions")}) != 4:
            raise ValueError("Drive settings must identify separate files and folder")

    def get(self, file_id, max_bytes=MAX_STATE):
        return request(f"{DRIVE}/{require_id(file_id)}?alt=media", token=self.token,
                       max_bytes=max_bytes)

    def load(self, key):
        body = json.loads(self.get(self.settings[key]))
        if not isinstance(body, dict):
            raise ValueError("Expected a Drive JSON object")
        return body

    def save(self, key, value):
        body = packed(value).encode()
        if len(body) > MAX_STATE:
            raise ValueError("Weekly state exceeds configured size limit")
        request(f"{UPLOAD}/{self.settings[key]}?uploadType=media", data=body,
                token=self.token, method="PATCH")

    def submissions(self):
        found = {}
        params = {
            "q": f"'{self.settings['folder']}' in parents and trashed = false",
            "fields": "nextPageToken,files(id,name,mimeType,size)", "pageSize": 100,
        }
        while True:
            page = json.loads(request(DRIVE + "?" + urlencode(params), token=self.token))
            for file in page["files"]:
                name, file_id = file["name"], require_id(file["id"])
                if not name.endswith(".json"):
                    continue
                if not UUID_FILE.fullmatch(name):
                    found["file:" + file_id] = {
                        "file_id": file_id, "checksum": file_id,
                        "error": "Expected a UUIDv4.json filename",
                    }
                    continue
                key = name[:-5]
                if key in found:
                    found[key] = {"file_id": found[key]["file_id"], "checksum": "filename-conflict",
                                  "error": "Multiple Drive files use the same submission ID"}
                    continue
                item = {"file_id": file_id, "checksum": file_id}
                found[key] = item
                if int(file.get("size", "0")) > MAX_DOCUMENT:
                    item["error"] = "Submission exceeds the 1 MB limit"
                    continue
                try:
                    raw = self.get(file_id, MAX_DOCUMENT)
                    document = json.loads(raw)
                    item.update(checksum=digest(document), document=document)
                except (ValueError, OverflowError):
                    item["error"] = "Submission is not valid finite JSON"
            if not page.get("nextPageToken"):
                return found
            params["pageToken"] = page["nextPageToken"]


def send_email(body, *, failed=False):
    settings = json.loads(os.environ["COOKBOOK_SMTP"])
    message = EmailMessage()
    message["From"] = settings["sender"]
    message["To"] = settings["recipient"]
    message["Subject"] = "Cookbook weekly review failed" if failed else "Cookbook weekly recipe review"
    message.set_content(body)
    context = ssl.create_default_context()
    with smtplib.SMTP_SSL(settings["host"], int(settings.get("port", 465)),
                           timeout=30, context=context) as smtp:
        smtp.login(settings["username"], settings["password"])
        smtp.send_message(message)


def push_indexes(directory, files):
    root = directory.parent
    if directory.name != "indexes" or not root.is_dir():
        raise ValueError("Publication requires the checkout's indexes directory")
    paths = [str(Path("indexes") / filename) for filename in sorted(files)]
    if any(not re.fullmatch(r"indexes/[a-z-]+\.jsonl?", path) for path in paths):
        raise ValueError("Unexpected publication path")

    def git(*args, **kwargs):
        return subprocess.run(["git", *args], cwd=root, check=True, **kwargs)

    # Refuse unrelated staged changes before touching working files.
    git("diff", "--cached", "--quiet")
    for name, content in files.items():
        (directory / name).write_text(content, encoding="utf-8")
    git("add", "--", *paths)
    git("diff", "--cached", "--check")
    staged = git("diff", "--cached", "--name-only", capture_output=True, text=True).stdout.splitlines()
    if not set(staged) <= set(paths):
        raise ValueError("Unexpected staged changes")
    if not staged:
        return
    git("-c", "user.name=Cookbook weekly review", "-c",
        "user.email=41898282+github-actions[bot]@users.noreply.github.com",
        "commit", "-m", "Publish approved Cookbook recipe metadata")
    for attempt in range(3):
        try:
            git("push", "origin", "HEAD:refs/heads/walmart-companion")
            return
        except subprocess.CalledProcessError:
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)
