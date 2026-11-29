"""Build-time read-only Mealie export. Redirect stdout to a private file."""
import json
import os
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote
from urllib.request import Request, urlopen


def fetch(path):
    request = Request(
        os.environ["MEALIE_URL"].rstrip("/") + path,
        headers={"Authorization": "Bearer " + os.environ["MEALIE_API_TOKEN"]},
    )
    with urlopen(request, timeout=30) as response:
        return json.load(response)


def pages(path):
    page = 1
    seen = 0
    while True:
        result = fetch(f"{path}?page={page}&perPage=100")
        items = result["items"]
        yield from items
        seen += len(items)
        if seen >= result["total"]:
            return
        if not items:
            raise ValueError(f"Incomplete catalog pagination: {path}")
        page += 1


if __name__ == "__main__":
    with ThreadPoolExecutor(max_workers=8) as pool:
        recipes = list(pool.map(
            lambda row: fetch("/api/recipes/" + quote(row["slug"], safe="")),
            pages("/api/recipes"),
        ))
    print(json.dumps({"recipes": recipes, "foods": list(pages("/api/foods"))}))
