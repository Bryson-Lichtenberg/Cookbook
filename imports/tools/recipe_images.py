#!/usr/bin/env python3
"""Give Mealie recipes the food photo from their source cookbook page.

  extract  Read every Mealie recipe's sourceFileName / sourcePdfPages extras, pull the
           photo from those pages of the PDF in imports/cookbooks/source_pdfs/, and write
           data/recipe-images/<slug>.jpg, manifest.json and contact sheets for review.
  upload   Set each extracted photo as the Mealie recipe image. Skips recipes that
           already have an image (unless --force) and slugs listed in exclude.txt.

Embedded photos are taken at their original resolution. Pages that are one flattened
image are cropped to the photo box that find_photo_box() detects.
"""

from __future__ import annotations

import argparse
import collections
import io
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import fitz
import numpy as np
import requests
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage

ROOT = Path(__file__).resolve().parents[2]
PDFS = ROOT / "imports/cookbooks/source_pdfs"
OUT = ROOT / "data/recipe-images"
MEALIE = "http://127.0.0.1:9925/api"
MAX_SIDE = 1600
BLOCK = 8


def token() -> str:
    return (ROOT / ".mealie-token").read_text().strip()


def mealie_recipes() -> list[dict]:
    session = requests.Session()
    session.headers["Authorization"] = f"Bearer {token()}"
    items, page = [], 1
    while True:
        data = session.get(f"{MEALIE}/recipes", params={"page": page, "perPage": 500}, timeout=60).json()
        items += data["items"]
        if page >= data["total_pages"]:
            break
        page += 1

    def detail(item):
        recipe = session.get(f"{MEALIE}/recipes/{item['slug']}", timeout=60).json()
        extras = recipe.get("extras") or {}
        return {
            "slug": recipe["slug"],
            "name": recipe["name"],
            "image": recipe.get("image"),
            "file": extras.get("sourceFileName"),
            "pages": extras.get("sourcePdfPages"),
        }

    with ThreadPoolExecutor(8) as pool:
        return list(pool.map(detail, items))


def page_numbers(spec) -> list[int]:
    numbers = []
    for part in str(spec or "").replace(" ", "").split(","):
        if "-" in part:
            first, last = part.split("-", 1)
            numbers += range(int(first), int(last) + 1)
        elif part:
            numbers.append(int(part))
    return numbers


def to_image(doc, xref: int) -> Image.Image:
    pix = fitz.Pixmap(doc, xref)
    if pix.n - pix.alpha > 3:
        pix = fitz.Pixmap(fitz.csRGB, pix)
    if pix.alpha:
        pix = fitz.Pixmap(pix, 0)
    return Image.frombytes("RGB", (pix.width, pix.height), pix.samples)


def trim_bars(image: Image.Image, max_frac: float = 0.35) -> Image.Image:
    """Drop flat bars along the edges, like the black bands on phone video frames.

    A bar may sit behind a thin strip at the very edge (a video progress line).
    """
    gray = np.asarray(image.convert("L"), dtype=np.float32)
    flat_rows = gray.std(axis=1) < 6
    flat_cols = gray.std(axis=0) < 6

    def run(flags) -> int:
        limit = len(flags) * max_frac
        best = 0
        for start in range(int(len(flags) * 0.04) + 1):
            n = start
            while n < limit and flags[n]:
                n += 1
            if n - start >= max(10, len(flags) * 0.02) or (start == 0 and n):
                best = max(best, n)
        return best

    top, bottom = run(flat_rows), run(flat_rows[::-1])
    left, right = run(flat_cols), run(flat_cols[::-1])
    if not (top or bottom or left or right):
        return image
    return image.crop((left, top, image.width - right, image.height - bottom))


def sharpness(image: Image.Image) -> float:
    gray = np.asarray(image.convert("L").resize((256, 256)), dtype=np.float32)
    return float(ndimage.laplace(gray).var())


def _blocks(a: np.ndarray, h: int, w: int) -> np.ndarray:
    return a[:h, :w].reshape(h // BLOCK, BLOCK, w // BLOCK, BLOCK).swapaxes(1, 2).reshape(h // BLOCK, w // BLOCK, -1)


def find_photo_box(page: Image.Image, min_frac: float = 0.04):
    """Largest photo rectangle on a flattened page, or None.

    A photo block holds almost none of the page palette: the flat colours that fill whole
    blocks elsewhere (background, panels, headings, text).
    """
    scale = 420 / page.width
    small = page.resize((420, max(BLOCK, round(page.height * scale))))
    rgb = np.asarray(small)
    h, w = rgb.shape[0] - rgb.shape[0] % BLOCK, rgb.shape[1] - rgb.shape[1] % BLOCK
    q = (rgb[:h, :w] >> 4).astype(np.int32)
    codes = _blocks((q[..., 0] << 8) | (q[..., 1] << 4) | q[..., 2], h, w)
    mode = np.apply_along_axis(lambda b: np.bincount(b, minlength=4096).argmax(), 2, codes)
    flat_modes = mode[(codes == mode[..., None]).mean(axis=2) >= 0.9]
    palette = np.bincount(flat_modes, minlength=4096) >= max(4, flat_modes.size * 0.01)
    textured = _blocks(rgb[:h, :w].astype(np.float32).mean(axis=2), h, w).std(axis=2) >= 4
    mask = (palette[codes].mean(axis=2) <= 0.15) & textured
    mask = ndimage.binary_fill_holes(ndimage.binary_closing(ndimage.binary_opening(mask, iterations=1), iterations=3))
    labels, _ = ndimage.label(mask)
    best = None
    for index, sl in enumerate(ndimage.find_objects(labels), start=1):
        area = (sl[0].stop - sl[0].start) * (sl[1].stop - sl[1].start)
        if area / mask.size < min_frac or (labels[sl] == index).mean() < 0.55:
            continue
        if best is None or area > best[0]:
            best = (area, sl)
    if best is None:
        return None
    sl = best[1]
    return tuple(round(v * BLOCK / scale) for v in (sl[1].start, sl[0].start, sl[1].stop, sl[0].stop))


class Book:
    def __init__(self, path: Path):
        self.doc = fitz.open(path)
        self.uses = collections.Counter()
        for page in self.doc:
            for xref in {im[0] for im in page.get_images(full=True)}:
                self.uses[xref] += 1
        self.repeat_limit = max(3, self.doc.page_count // 20)

    def candidates(self, pages: list[int]):
        for pno in pages:
            if not 1 <= pno <= self.doc.page_count:
                continue
            page = self.doc[pno - 1]
            page_area = page.rect.width * page.rect.height
            text = len(page.get_text().strip())
            for im in page.get_images(full=True):
                xref, width, height = im[0], im[2], im[3]
                rects = page.get_image_rects(xref)
                cover = sum(r.width * r.height for r in rects) / page_area if rects else 0
                if self.uses[xref] > self.repeat_limit or min(width, height) < 300 or cover < 0.08:
                    continue
                yield {"page": pno, "xref": xref, "w": width, "h": height, "cover": cover, "flattened": cover >= 0.95 and text < 50}

    def photo(self, pages: list[int], template=None):
        """(image, info) for the recipe's photo, or (None, reason).

        template is the book's typical photo box as page fractions, used when a
        flattened page has no detectable box.
        """
        candidates = list(self.candidates(pages))
        if not candidates:
            return None, "no photo on the recipe pages"
        flattened = [c for c in candidates if c["flattened"]]
        if flattened:
            best = None
            for c in flattened:
                image = to_image(self.doc, c["xref"])
                box, method = find_photo_box(image), "crop"
                if box is None and template:
                    box, method = tuple(round(f * s) for f, s in zip(template, image.size * 2)), "template"
                if box and (best is None or (box[2] - box[0]) * (box[3] - box[1]) > best[2]):
                    info = {"page": c["page"], "method": method, "box": box, "page_size": list(image.size)}
                    best = (image.crop(box), info, (box[2] - box[0]) * (box[3] - box[1]))
            if best is None:
                return None, "flattened page with no photo box found"
            return best[0], best[1]
        # Backdrops scaled far past the page edge are often a blurred copy of the photo.
        score = lambda c: round(min(c["cover"], 1) * min(1, c["w"] * c["h"] / 600_000), 1)
        top = max(score(c) for c in candidates)
        images = [(to_image(self.doc, c["xref"]), c) for c in candidates if score(c) == top]
        image, c = max(images, key=lambda pair: (sharpness(pair[0]), pair[1]["w"] * pair[1]["h"]))
        return trim_bars(image), {"page": c["page"], "method": "embedded"}

    def template(self, boxes: list[tuple]) -> tuple | None:
        """Typical photo box (page fractions) once enough pages have been detected."""
        if len(boxes) < 20:
            return None
        a = np.array(boxes)
        return (*np.percentile(a[:, :2], 10, axis=0), *np.percentile(a[:, 2:], 90, axis=0))


def contact_sheets(entries: list[dict], book: str, per_sheet: int = 40, tile: int = 220) -> None:
    font = ImageFont.load_default()
    stem = Path(book).stem.replace(" ", "_")
    for start in range(0, len(entries), per_sheet):
        chunk = entries[start : start + per_sheet]
        cols = 8
        rows = (len(chunk) + cols - 1) // cols
        sheet = Image.new("RGB", (cols * tile, rows * (tile + 28)), "white")
        draw = ImageDraw.Draw(sheet)
        for i, entry in enumerate(chunk):
            x, y = (i % cols) * tile, (i // cols) * (tile + 28)
            if entry.get("file"):
                thumb = Image.open(OUT / entry["file"])
                thumb.thumbnail((tile - 8, tile - 8))
                sheet.paste(thumb, (x + 4 + (tile - 8 - thumb.width) // 2, y + 4 + (tile - 8 - thumb.height) // 2))
            else:
                draw.rectangle((x + 4, y + 4, x + tile - 4, y + tile - 4), outline="red", width=3)
                draw.text((x + 12, y + tile // 2), entry["reason"][:34], fill="red", font=font)
            draw.text((x + 4, y + tile), f"{start + i + 1}. {entry['name'][:32]}", fill="black", font=font)
        sheets = OUT / "sheets"
        sheets.mkdir(parents=True, exist_ok=True)
        sheet.save(sheets / f"{stem}_{start // per_sheet + 1}.jpg", quality=80)


def extract(args) -> int:
    recipes = [r for r in mealie_recipes() if r["file"]]
    OUT.mkdir(parents=True, exist_ok=True)
    manifest, by_book = {}, collections.defaultdict(list)
    for name in sorted({r["file"] for r in recipes}):
        path = PDFS / name
        if not path.exists():
            print(f"missing {path}", file=sys.stderr)
            continue
        book = Book(path)
        counts = collections.Counter()
        found, boxes = [], []
        for recipe in sorted((r for r in recipes if r["file"] == name), key=lambda r: page_numbers(r["pages"])[:1]):
            image, info = book.photo(page_numbers(recipe["pages"]))
            if image is not None:
                image.thumbnail((MAX_SIDE, MAX_SIDE))
            found.append((recipe, image, info))
            if image is not None and info["method"] == "crop":
                (x0, y0, x1, y1), (w, h) = info["box"], info["page_size"]
                boxes.append((x0 / w, y0 / h, x1 / w, y1 / h))
        template = book.template(boxes)
        for recipe, image, info in found:
            if image is None and template and info.startswith("flattened"):
                image, info = book.photo(page_numbers(recipe["pages"]), template)
            entry = {"name": recipe["name"], "book": name, "pages": recipe["pages"]}
            if image is None:
                entry["reason"] = info
                counts["none"] += 1
            else:
                image.thumbnail((MAX_SIDE, MAX_SIDE))
                entry.update(info, file=f"{recipe['slug']}.jpg", size=list(image.size))
                image.save(OUT / entry["file"], quality=88)
                counts[info["method"]] += 1
            manifest[recipe["slug"]] = entry
            by_book[name].append(entry)
        contact_sheets(by_book[name], name)
        print(f"{name}: {dict(counts)}")
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=1, ensure_ascii=False))
    print(f"{sum(1 for e in manifest.values() if e.get('file'))} of {len(manifest)} recipes have a photo; sheets in {OUT / 'sheets'}")
    return 0


def upload(args) -> int:
    manifest = json.loads((OUT / "manifest.json").read_text())
    exclude_file = OUT / "exclude.txt"
    exclude = {line.split("#")[0].strip() for line in exclude_file.read_text().splitlines()} if exclude_file.exists() else set()
    current = {r["slug"]: r for r in mealie_recipes()}
    session = requests.Session()
    session.headers["Authorization"] = f"Bearer {token()}"
    done = skipped = 0
    for slug, entry in manifest.items():
        if not entry.get("file") or slug in exclude or slug not in current:
            continue
        if current[slug]["image"] and not args.force:
            skipped += 1
            continue
        if args.dry_run:
            done += 1
            continue
        data = (OUT / entry["file"]).read_bytes()
        response = session.put(
            f"{MEALIE}/recipes/{slug}/image",
            files={"image": (entry["file"], io.BytesIO(data), "image/jpeg")},
            data={"extension": "jpg"},
            timeout=120,
        )
        response.raise_for_status()
        done += 1
    print(f"{'would upload' if args.dry_run else 'uploaded'} {done}; already had an image {skipped}; excluded {len(exclude & manifest.keys())}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("extract").set_defaults(run=extract)
    up = sub.add_parser("upload")
    up.add_argument("--force", action="store_true", help="replace images that are already set")
    up.add_argument("--dry-run", action="store_true")
    up.set_defaults(run=upload)
    args = parser.parse_args()
    return args.run(args)


if __name__ == "__main__":
    sys.exit(main())
