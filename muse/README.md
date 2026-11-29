# Muse data and reference functions

The public files support discovery from a phone. Retrieve complete recipes through the authorized [current Drive library and manifest](CURRENT_LIBRARY.md). No Mealie process is needed by Muse. The live Mealie record is the build-time cooking authority. Drive artifacts provide migration provenance. Use import record IDs for reconciliation, and retain the variation and revision date when selecting a personal adaptation.

## Build and verify

Export with an existing authorized Mealie credential. Use a private directory outside the checkout. The exporter uses GET requests and never prints the credential.

```sh
umask 077
python3 muse/export_mealie.py > "$PRIVATE_COOKBOOK_DIR/mealie.json"
python3 muse/build_index.py "$PRIVATE_COOKBOOK_DIR/mealie.json" indexes \
  --private-review "$PRIVATE_COOKBOOK_DIR/review.json"
python3 -m unittest discover -s muse -v
```

Export variables are `MEALIE_URL` and `MEALIE_API_TOKEN`. The same snapshot generates identical bytes and a content-derived version. Review the generated diff before committing. Keep raw exports, Drive locators, recipes, media, and the per-record review report private. The generator allows factual fields from the reviewed source collections and excludes the test fixture. Review any new collection and any new title or alias for private text before release. There is no automated publication job.

## Data contract and local API

| File | Shape |
| --- | --- |
| `version.json` | Schema number, content-derived version, recipe count, filename-to-SHA-256 map |
| `recipes-compact.jsonl` | One row per Mealie recipe UUID with title, food IDs, categories, documented equipment, known servings, per-serving calorie/protein values, source title and page, import record and optional personal revision |
| `foods.json` | Canonical Mealie UUID → name, exact aliases, and likely-staple boolean |
| `ingredient-index.json` | Food UUID → recipe UUIDs |
| `discovery-terms.json` | Underspecified pantry wording → plausible food UUIDs for discovery only |
| `categories.json` | Mealie category or cookbook section → recipe UUIDs |
| `recipe-locations.json` | Recipe UUID → access mode. `authorized_copy` means the user supplies an authorized JSON or obtains one through their own connector. |

Methods are documented equipment labels. Unlabelled recipes require recipe-level review for their method. Nutrition filters use structured values with a declared per-serving basis and respect hidden nutrition. They do not imply independent nutrition verification.

`planning.read_index(directory)` validates a downloaded index. `resolve_food(term, catalog)` returns canonical candidates with exact identity. `search(rows, postings, catalog, pantry, possible=..., ...)` accepts a mapping from pantry terms to candidate ID lists for possible matches and returns compact recipe rows plus confirmed, possible, and missing non-staple food IDs. The optional numeric nutrition filters exclude unknown values. `load_detail(path, recipe, catalog)` reads a selected authorized Mealie or import JSON, checks its identity, serving count, and personal revision, and resolves line food IDs. Check the selected source revision before use, particularly when a Drive artifact predates a live Mealie update.

`aggregate(selections, pantry)` consumes `(recipe_id, detail, desired_servings_or_None)` tuples and confirmed `(food_id, amount, unit)` pantry lines. Convert unambiguous user unit abbreviations to canonical names first. The output carries Decimal quantities, a food ID, unit, optional status, uncertainties, and ingredient-level provenance. Unknown quantities and unsupported units remain separate. Count lines with no stored unit scale as each. The volume table is US customary. Density conversions require an independent per-food basis.

## Authorized retrieval and release checks

The migration tracker and import manifests identify original Drive JSONs. The worker cache covers a subset, so use the tracker and compare to the current Mealie revision before selecting a full file. For a phone-only setup, share only files you are authorized to share with each family member’s own Google account, or let each person attach an authorized recipe JSON. A tested alternative for account-independent full details requires a separately approved collection with redistribution permission. This release includes no public full details or photos.

Run the [acceptance prompt](../MUSE_ACCEPTANCE_TEST.md) in a fresh Muse chat. Then repeat with a family account. Test authorized Drive access separately by connecting that person’s own Drive, fetching one selected JSON and comparing its revision and ingredient quantities. If permission is denied, verify that Muse asks for an authorized file. Repeat with an authorized upload as the fallback. Once that works, a separate draft-cart trial can test the recipe-to-Walmart handoff without checkout. Test any optional custom skill persistence in a second fresh chat after the paste-in flow passes.

## Initial audit

- Live Mealie had 848 structured records. The index includes 847 and excludes one test fixture. Among indexed records, 469 have positive servings and 292 have publishable per-serving calories and protein. The compact index uses 1,012 canonical food IDs. Mealie had photo files for 642 records, all omitted from this release.
- The local Drive artifact cache had 793 JSON files with 789 distinct import IDs. All 789 IDs matched live records, with four IDs represented by multiple cached versions. The cache is incomplete. Compare the current recipe with the latest authorized file before relying on it.
- Both Buffalo adaptations are indexed from their live versions, with the original cookbook attribution retained. The cached burrito artifact is the original, and the cache has no matching dip artifact. The Riley’s marinara and AmateurProChef salad files are staged fixtures without corresponding live records in this snapshot. The salad’s reported calories and macros also need review before publishing nutrition.
- Eight source aliases are held for review because the wording could hide a difference in form, fat level, or package shape: ancho chile, cayenne, fresh fruit, green chile, minced garlic, pepperoncini, reduced-fat cream cheese, and Velveeta cheese. Existing Mealie food IDs remain intact. The search treats unqualified cottage cheese and cheddar as possible variants, and the initial exact alias table does not resolve “frozen broccoli.” Confirm the form before matching it.

## Family submissions

Family members can use the [phone playbook](../MUSE_ADD_RECIPE.md) and the [submission schema](family-submission.schema.json). Every upload is a separate UUIDv4-named JSON. The private file always starts as **submitted / pending**. The review report records **validated** after schema, catalog, classification, and duplicate checks. An approval binds an exact document digest. **Published** means the ID is present in the selected index release. Keep the downloaded JSONs, reports, and approvals in a private working directory outside the public checkout and outside the family-writable folder.

Install `python3 -m pip install -r muse/family-requirements.txt` in the review environment. The earlier index-only runtime remains standard-library Python. Use an authorized private Mealie export from the release workflow. Download the files from Drive manually, or use the authenticated downloader:

```sh
python3 muse/family_drive.py "$PRIVATE_COOKBOOK_DIR/submissions"
```

For the downloader, provide `FAMILY_DRIVE_FOLDER_ID` and `FAMILY_DRIVE_ACCESS_TOKEN` through the local environment. Use a short-lived OAuth bearer with read access to the intended folder. The downloader only lists and reads JSON files, checks the filename and ID, and preserves distinct files. It accepts identical retries and reports a changed copy so a reviewer can reconcile it. The folder URL is passed privately. A connected Codex Drive session and Muse’s Drive session use separate authorization.

Review and approve from the repository root:

```sh
python3 muse/family.py --private-export "$PRIVATE_COOKBOOK_DIR/mealie.json" \
  --submissions "$PRIVATE_COOKBOOK_DIR/submissions" \
  --approvals "$PRIVATE_COOKBOOK_DIR/approvals.json" \
  review "$PRIVATE_COOKBOOK_DIR/family-review.json"

python3 muse/family.py --private-export "$PRIVATE_COOKBOOK_DIR/mealie.json" \
  --submissions "$PRIVATE_COOKBOOK_DIR/submissions" \
  --approvals "$PRIVATE_COOKBOOK_DIR/approvals.json" \
  approve SUBMISSION_UUID REVIEWED_SHA256

python3 muse/build_index.py "$PRIVATE_COOKBOOK_DIR/mealie.json" indexes \
  --family-submissions "$PRIVATE_COOKBOOK_DIR/submissions" \
  --family-approvals "$PRIVATE_COOKBOOK_DIR/approvals.json"
```

Before approving, resolve ingredient ambiguities and possible duplicates, confirm permission to publish factual metadata, and review the title and canonical food labels for personal information. Review reports retain unknown quantities as warnings. The build rejects unvalidated, changed, missing, or privately restricted approved records. If an approved revision changes, restore the pinned copy or review and approve the new digest before rebuilding. Review the public diff and commit only generated metadata. Once family records are published, supply the same private approvals and submissions on each rebuild to retain them.

Family rows use `collection: "family"` and include evidence bases for nutrition, freezer and meal-prep attributes. Estimated methods sit in `possible_methods` and are eligible only when the caller asks for estimates. `planning.search` supports `collection="curated"|"family"|"own"|"all"`. Supply authorized private summary rows through `own` in memory. Never write those rows into the indexes. For an approved recipe, request its authorized JSON by submission UUID. The public index contains no Drive locator, contributor, quantities, photo, or recipe instructions.

### Drive permissions and phone acceptance

The authenticated folder metadata showed Family Recipe Submissions as a child of Cookbooks. Effective family account privileges, direct grants, and Muse upload capability still require a test with a family account. Google Drive permissions flow down from the parent, so lowering a child permission alone does not remove inherited Editor access. For a future permissions change, inspect inherited and direct grants first, give family members Viewer access on the cookbook folders and direct Editor access on the submissions folder, and retest both paths from a contributor account. Check for existing direct Editor grants on cookbook files. [Google Drive folder inheritance](https://support.google.com/drive/answer/7166529)

For a phone trial, have a family member use the playbook to upload a synthetic or authorized recipe. Verify the UUID, MIME type, link readback, and immediate private use. Check that it stays out of public search. Run the local reviewer against that download. To test publication without exposing the recipe, approve it in a temporary private review directory and build into a temporary output directory.

The [weekly review runbook](WEEKLY_REVIEW.md) describes optional unattended review, private indexing, publication, and notifications. After activation the weekly ledger records new approvals. The manual local build remains useful for independent validation and previews.

See the [current recipe library runbook](CURRENT_LIBRARY.md) for authorized full-recipe lookup, revision checks, and refreshing the Drive mirror.
