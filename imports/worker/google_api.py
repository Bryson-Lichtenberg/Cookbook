"""Minimal Google Sheets v4 and Drive v3 REST clients authorized by a service account.

Sheets access is cell-level only (values.batchGet, values.batchUpdate, values.append and
structural batchUpdate requests). Nothing here can replace a whole spreadsheet.
Drive access is read-only.
"""

from __future__ import annotations

import time
from pathlib import Path

import google.auth.exceptions
import requests
from google.auth.transport.requests import AuthorizedSession
from google.oauth2 import service_account

SCOPES = (
    "https://www.googleapis.com/auth/spreadsheets",
    "https://www.googleapis.com/auth/drive.readonly",
)
SHEETS = "https://sheets.googleapis.com/v4/spreadsheets"
DRIVE = "https://www.googleapis.com/drive/v3"
FILE_FIELDS = "id,name,mimeType,size,sha256Checksum,md5Checksum,modifiedTime,parents,trashed"


class GoogleError(Exception):
    """status None means a network failure; 0 means a local setup problem."""

    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status

    @property
    def transient(self) -> bool:
        return self.status is None or self.status == 429 or self.status >= 500


class NotFound(GoogleError):
    pass


def load_credentials(path: str | Path):
    path = Path(path).expanduser()
    if not path.is_file():
        raise GoogleError(f"Service-account key not found at {path}.", status=0)
    if path.stat().st_mode & 0o077:
        raise GoogleError(f"{path} is readable by other users. Run: chmod 600 '{path}'", status=0)
    return service_account.Credentials.from_service_account_file(str(path), scopes=list(SCOPES))


class GoogleSession:
    def __init__(self, credentials, timeout: int = 60, retries: int = 4, backoff: float = 2.0):
        self.session = AuthorizedSession(credentials)
        self.timeout = timeout
        self.retries = retries
        self.backoff = backoff
        self.service_account_email = getattr(credentials, "service_account_email", None)

    def request(self, method: str, url: str, *, params=None, json_body=None, raw: bool = False):
        delay = self.backoff
        label = f"{method} {url.split('?')[0].replace(SHEETS, 'sheets').replace(DRIVE, 'drive')}"
        for attempt in range(self.retries + 1):
            try:
                response = self.session.request(method, url, params=params, json=json_body, timeout=self.timeout)
            except google.auth.exceptions.RefreshError as exc:
                raise GoogleError(f"{label}: Google rejected the service-account credentials: {exc}", status=401) from exc
            except (requests.ConnectionError, requests.Timeout, google.auth.exceptions.TransportError) as exc:
                error = GoogleError(f"{label}: {exc.__class__.__name__}: {exc}")
            else:
                if response.status_code < 300:
                    if raw:
                        return response.content
                    return response.json() if response.content else {}
                detail = response.text[:300].replace("\n", " ")
                if response.status_code == 404:
                    raise NotFound(f"{label} -> HTTP 404: {detail}", 404)
                error = GoogleError(f"{label} -> HTTP {response.status_code}: {detail}", response.status_code)
                if not error.transient:
                    raise error
            if attempt == self.retries:
                raise error
            time.sleep(delay)
            delay *= 2
        raise AssertionError("unreachable")


class SheetsApi:
    def __init__(self, session: GoogleSession, spreadsheet_id: str):
        self.session = session
        self.base = f"{SHEETS}/{spreadsheet_id}"

    def get_values(self, ranges: list[str], render: str = "FORMULA") -> list[list[list]]:
        data = self.session.request(
            "GET",
            f"{self.base}/values:batchGet",
            params={"ranges": ranges, "valueRenderOption": render, "majorDimension": "ROWS"},
        )
        return [item.get("values", []) for item in data.get("valueRanges", [])]

    def update_values(self, data: list[tuple[str, list[list]]]) -> None:
        if not data:
            return
        self.session.request(
            "POST",
            f"{self.base}/values:batchUpdate",
            json_body={"valueInputOption": "RAW", "data": [{"range": r, "values": v} for r, v in data]},
        )

    def append_values(self, range_: str, rows: list[list]) -> None:
        if not rows:
            return
        self.session.request(
            "POST",
            f"{self.base}/values/{requests.utils.quote(range_, safe='')}:append",
            params={"valueInputOption": "RAW", "insertDataOption": "INSERT_ROWS"},
            json_body={"values": rows},
        )

    def clear_values(self, range_: str) -> None:
        self.session.request("POST", f"{self.base}/values/{requests.utils.quote(range_, safe='')}:clear", json_body={})

    def metadata(self) -> dict:
        return self.session.request("GET", self.base, params={"fields": "properties.title,sheets.properties"})

    def batch_update(self, requests_: list[dict]) -> dict:
        return self.session.request("POST", f"{self.base}:batchUpdate", json_body={"requests": requests_})


class DriveApi:
    def __init__(self, session: GoogleSession):
        self.session = session

    def metadata(self, file_id: str) -> dict:
        return self.session.request(
            "GET", f"{DRIVE}/files/{file_id}", params={"fields": FILE_FIELDS, "supportsAllDrives": "true"}
        )

    def download(self, file_id: str) -> bytes:
        return self.session.request(
            "GET", f"{DRIVE}/files/{file_id}", params={"alt": "media", "supportsAllDrives": "true"}, raw=True
        )

    def list_children(self, folder_id: str, name: str | None = None, folders_only: bool = False) -> list[dict]:
        query = [f"'{folder_id}' in parents", "trashed = false"]
        if name is not None:
            query.append("name = '{}'".format(name.replace("\\", "\\\\").replace("'", "\\'")))
        if folders_only:
            query.append("mimeType = 'application/vnd.google-apps.folder'")
        files: list[dict] = []
        token = None
        while True:
            params = {
                "q": " and ".join(query),
                "fields": f"nextPageToken,files({FILE_FIELDS})",
                "pageSize": 1000,
                "orderBy": "modifiedTime desc",
                "supportsAllDrives": "true",
                "includeItemsFromAllDrives": "true",
            }
            if token:
                params["pageToken"] = token
            page = self.session.request("GET", f"{DRIVE}/files", params=params)
            files.extend(page.get("files", []))
            token = page.get("nextPageToken")
            if not token:
                return files
