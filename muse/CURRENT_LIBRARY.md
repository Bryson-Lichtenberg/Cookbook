# Current recipe library on Drive

Mealie is the upstream source for curated recipes. The private Drive folder **Recipe Library — Current JSON** mirrors the selected Mealie records and any indexed family submissions. Public GitHub holds discovery metadata. The historical `_Mealie_Conversion` archive remains a migration record. The Family Recipe Submissions folder records contributions and is separate from the mirror.

## Look up a selected recipe

Open the privately shared `recipe-location-manifest.json` in the Drive folder with your own authorized account. The manifest maps public recipe UUIDs to Drive file IDs, raw SHA-256 fingerprints, personal revision dates and available upstream image references. Its `index_version` identifies the public discovery snapshot used for the sync. Use Drive’s authenticated raw download for the selected file ID, verify its SHA-256 and canonical UUID, and calculate from the current JSON. A photo reference is not an uploaded image. The mirror retains existing image references, but it does not copy image binaries.

## Refresh and reconcile

Use a fresh private Mealie API export, outside the public checkout. Follow the [export instructions](README.md#build-and-verify). Supply `COOKBOOK_LIBRARY_FOLDER_ID` and a short-lived `COOKBOOK_LIBRARY_ACCESS_TOKEN` through the environment. The OAuth account needs read access for auditing and write access for apply. Use an OAuth user with write access for a My Drive folder. Service accounts normally require a Shared Drive for creating files.

```sh
python3 muse/library_sync.py PRIVATE_MEALIE_EXPORT --verify-downloads
python3 muse/library_sync.py PRIVATE_MEALIE_EXPORT --apply --verify-downloads
```

The first command is read-only and exits unsuccessfully for incomplete or stale coverage. `--apply` creates missing files and updates changed files while retaining their Drive IDs. Run one writer at a time. The tool checks counts, missing files, stale content, duplicate names and inaccessible records before replacing the manifest. It leaves extra files alone. A partial refresh can temporarily invalidate an old manifest fingerprint for an updated file. Muse must stop rather than calculate from mismatching content. Rerun the sync after resolving the reported issue.

For new family approvals, also supply `--family-index-id AUTHORIZED_PRIVATE_INDEX_FILE_ID`. Each family submission is pulled from the approved UUID and digest in the private index, leaving its source submission unchanged. The private weekly index can provide immediate access while a newly public family entry waits for the next mirror refresh. After a personal edit, take a new Mealie export and run the same sync. Regenerate discovery metadata separately if the edit changes categories, serving or nutrition summaries, or ingredient IDs. Report a source export older than the public personal revision as an error.

## Retire the legacy public recipe copies

The branch currently tracks four complete JSON files under `personal-recipes/`, including the two Buffalo adaptations and two staged recipes. Once phone acceptance passes, preserve each complete revision in authorized storage and replace test dependencies on these files with original synthetic fixtures, or use explicitly authorized private fixtures for integration tests. Then remove the public detail files and any public README links containing private locators in a normal commit. This preserves commit history, so prior public commits and clones can still contain the JSON. If actual removal from public history is required, handle that as a separate authorized history and cache remediation, and preserve a private archive first.
