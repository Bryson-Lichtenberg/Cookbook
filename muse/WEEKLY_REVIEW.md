# Weekly family recipe review

The [GitHub Actions workflow](../.github/workflows/family-weekly.yml) runs Sundays at **7:17 p.m. America/Denver** and offers **Run workflow** for a manual review or publication. GitHub Actions fits the current Python validator and Git publication process. Apps Script could schedule Drive reads and send mail, but would need a second implementation of the validator or a separate runner. This workflow runs with the last committed public indexes as its baseline, so a Mac, Mealie, and a local export are unnecessary at runtime. The repository’s default branch must remain `walmart-companion` for this schedule. [GitHub scheduling](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onschedule)

## One-time setup

1. In an owner-controlled Drive area **outside** the contributor-writable submissions folder, create three ordinary `application/json` files with contents `{}`:
   - **Ledger** and **Decisions** remain owner-only. The credential reads both and writes the ledger.
   - **Private family index** gives authorized family members Viewer access and the runner Editor access. The file contains private discovery metadata and submission links. Each user still needs access to the underlying files.
2. Enable the Google Drive API for an OAuth client. Use an authorized account that can read the submissions folder, read the decisions file, and update the two output files. Obtain an offline refresh token with a scope permitting those reads and updates. For existing files, the narrower `drive.file` scope requires the files to be explicitly authorized to that app. A dedicated Google account with access limited to these files is another option. Use an OAuth configuration suitable for unattended refresh. External consent screens in Testing typically issue short-lived refresh tokens for Drive scopes. [Google OAuth offline access](https://developers.google.com/identity/protocols/oauth2/web-server#offline)
3. In repository **Settings → Secrets and variables → Actions**, create these two secrets. The values below are shapes, with placeholders for your actual settings.

   ```json
   {"client_id":"…","client_secret":"…","refresh_token":"…","folder":"…","ledger":"…","private_index":"…","decisions":"…"}
   ```

   Save the first as `COOKBOOK_DRIVE`. Use only Drive IDs, not URLs. Never place these settings in the repository.

   ```json
   {"host":"smtp.example.com","port":465,"username":"…","password":"…","sender":"…","recipient":"…"}
   ```

   Save the second as `COOKBOOK_SMTP`, using the provider’s TLS SMTP credentials. The runner uses its GitHub token for index-only pushes. Allow the workflow’s `contents: write` permission and ensure the target branch permits those pushes. If your branch rules require review, leave public auto-publication off while resolving the rules.
4. Set the Actions variable `COOKBOOK_WEEKLY_ENABLED` to `true`. Leave `COOKBOOK_PUBLIC_FAMILY` unset for private-only automation. Set it to `true` only when you want to accept the contributor’s explicit `metadata_allowed` attestation for automatic public release. The Muse playbook defaults uncertain rights to unknown. A recipe approved privately stays private on later runs. Dry runs mutate neither files nor email.
5. In **Actions → Weekly family recipe review → Run workflow**, use the default dry run first. Its public log shows counts only. After verifying the access setup, use a regular run for real processing. The same trigger can run pending decisions immediately.

For better duplicate matching to older cookbook records, optionally seed the ledger once from an authorized private Mealie export. This adds normalized source identities and only unique source links. Keep the resulting ledger private. The unseeded runner still checks public import IDs, title similarity and ingredient overlap, plus source links on family submissions it has seen.

```sh
python3 muse/run_weekly.py seed-sources PRIVATE_MEALIE_EXPORT PRIVATE_LEDGER_JSON
```

## Exceptions and corrections

Reports arrive only on new activity, outstanding review items, or errors. The review section links directly to the private Drive submissions. Unknown servings, nutrition, and suitability are retained. Unknown ingredient quantities, unresolved ingredient identities, incomplete attribution, conflicting copies, and uncertain publication permissions are held. A confirmed method or suitability comes from the creator or a verified source. Estimates stay outside strict filters.

To decide a held recipe, download its current JSON and the owner-only Decisions file to a private directory. For a correction, save the corrected submission in Drive first, then prepare the decision against those exact contents.

```sh
python3 muse/run_weekly.py decide SUBMISSION_JSON DECISIONS_JSON approve --reason "Amount is intentionally to taste"
python3 muse/run_weekly.py decide SUBMISSION_JSON DECISIONS_JSON reject --reason "Source permission withdrawn"
python3 muse/run_weekly.py decide SUBMISSION_JSON DECISIONS_JSON duplicate --reference RECIPE_ID --reason "Same version"
python3 muse/run_weekly.py decide SUBMISSION_JSON DECISIONS_JSON variation --reference RECIPE_ID --reason "Distinct preparation"
```

Replace the existing Decisions file contents in Drive so its file ID and sharing stay the same. The runner ignores a decision when the submission no longer matches its digest. A manual approval can accept a deliberately unmeasured line but still requires structurally valid data, unambiguous food identities, attribution, and known rights. An already approved recipe keeps its indexed revision. Submit a revision or variation under a new UUID and reference the existing record. Approval and hold reasons are recorded in the owner-only ledger.

## Recovery and notifications

Review first writes its ledger, then updates the private index, then pushes the public index in one Git commit. A failed push leaves approval and notification events pending in the ledger. The next run rebuilds from the latest public baseline. The public bundle preserves existing rows and checks file digests. Only known index files are staged. If the index is being rebuilt locally from Mealie after cloud publication, use the checked-in public index as the release baseline or preserve its family additions with the private approvals.

Drive requests retry common transient failures, and Git push is retried without force. A divergent branch requires a new manual run from the latest branch, rather than rerunning a forced push. A failed SMTP send leaves the activity pending. If SMTP accepts a message but the subsequent ledger acknowledgement fails, a later run may resend the report. GitHub’s workflow result remains available when the email channel is unavailable. Public logs contain counts and generic error messages. Test results use synthetic files and stubbed notification and Drive transports.

GitHub Actions has no direct ChatGPT push setup documented for this workflow. Eligible ChatGPT Work accounts can create a separate task triggered by incoming Gmail, using the weekly email as the event. Create it in a supported mobile ChatGPT app and enable push permissions. A GitHub-triggered task can watch supported pull request activity, which does not cover private-only weeks or ordinary workflow failure. Email is the configured delivery path here. [ChatGPT scheduled tasks](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt)
