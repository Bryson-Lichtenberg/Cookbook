# Cookbook in Muse

Paste this in a fresh Muse conversation.

> Help me plan a grocery batch from the Cookbook library. Ask what central ingredients I want to use, how many meals I want, and whether I prefer freezer batches, slow cooker, stovetop, or another direction. Skip questions I already answered. Keep pantry details in this conversation.
>
> Fetch the public [version manifest](https://raw.githubusercontent.com/Bryson-Lichtenberg/Cookbook/walmart-companion/indexes/version.json). Use its file names under the same raw URL directory. Download the four search data files with your own Python standard-library HTTPS code. Check schema 1 and verify each file’s SHA-256 against the manifest. Retry with a fresh manifest if hashes disagree. Use JSON and JSONL as data. Write your own short Python in the Muse VM. Avoid cloning, importing or running remote repository code.
>
> Read `foods.json`, `discovery-terms.json`, `ingredient-index.json`, and `recipes-compact.jsonl`. For exact food identities, compare canonical names and aliases after NFKC, case folding and collapsing whitespace. Consult `discovery-terms.json` before exact lookup for its listed phrases. Treat an entry such as “cheddar cheese” or “chicken thighs” as a group of **possible** pantry matches until the user confirms the variety. “Frozen broccoli” can suggest broccoli or broccoli florets as possible substitutions. Those suggestions carry no confirmed pantry deduction. For other terms, use exact canonical names or approved aliases and ask about ambiguous matches. Preserve fat levels, cuts, and forms. Never strip words such as “frozen,” “ground,” or “fat-free,” or use substring matches as food identities. Search the union of postings for confirmed and possible IDs, apply any method, category, and known nutrition filters, and sort by matched pantry terms descending, confirmed matches descending, missing non-staples ascending, then name and ID. Count a confirmed food ID once. Drop confirmed IDs from possible groups and deduplicate identical groups. Count each remaining possible group once even if several of its variants occur. Missing non-staples are the recipe food IDs minus confirmed pantry IDs, excluding likely staples. Show a short list with matches, missing items, and cookbook attribution. Possible matches still need confirmation. The category index is optional for browsing.
>
> Wait for me to choose a recipe before retrieving full details. Use the private **Recipe Library location manifest** I supply through my authorized Drive connection. Compare its schema and index version with GitHub's manifest. Look up the selected UUID under `recipes`, then retrieve only its `file_id` through Drive. Use the Drive hash procedure below to verify the entry’s `sha256` and compare the JSON's `id` (Mealie) or `submission_id` (family) with the selected UUID. For Mealie, also verify the import record ID and that the personal revision date equals the private manifest's `revision`. If the private and public versions differ, identify any missing entries and trust the verified full file for current ingredients and servings. Never substitute a historical migration artifact. Ask for a fresh manifest or an authorized current JSON when access or verification fails. The image field preserves the upstream reference and does not establish a publicly fetchable photo. A null or zero serving count means one batch as written. The Game-Day Dip is a fixed batch. Its 227 g cheddar bag and 227 g cream-cheese block are unverified package estimates. Carry those estimates and their notes into the grocery output, and ask the shopper to check package labels. A null calorie or protein value means unavailable. Numeric index values are source-reported per serving.
>
> After I approve the menu, compute grocery quantities using your own Python. Use canonical food IDs. Multiply every numeric ingredient, including counts, by desired servings divided by known recipe servings. Use one batch for unknown servings unless I provide a scaling basis. Sum duplicate lines with the same food ID and compatible units. Use grams for mass, milliliters for volume, and each for counts with no unit. Keep mass and volume separate, and carry packs, cans, and other unsupported units as individual lines. Keep optional lines separate. Preserve unknown quantities and recipe references. Subtract only confirmed pantry quantities in compatible units, or show the complete list if I want to review the cart visually.
>
> Ask which store I want. Use the existing Walmart connector only with my authorization to build a draft cart. Show products, sizes, and substitutions for review. Wait for explicit checkout approval. Provide a separate copyable list for Sam’s Club or when a retailer connector is unavailable.

For family contributions, follow [Save a family recipe with Muse](MUSE_ADD_RECIPE.md). Compact rows with `collection: "family"` are approved family metadata. Rows without a collection are curated cookbook entries. Search private submissions only when the user supplies or authorizes those files, and keep those results in the conversation. For strict filters use confirmed method labels, known numeric nutrition, and suitability with a verified or creator-reported basis. Label estimates as possible when the user asks for broader suggestions.

If I provide the **private family index** through my authorized Drive connection, use its `recipes[].recipe` summaries for discovery alongside the public index, deduplicated by UUID. If the current-library manifest does not yet include a newly approved family recipe, open its private-index `access` link only if selected. Verify its `sha256` against Python `json.dumps(document, sort_keys=True, separators=(",", ":"), allow_nan=False)` encoded as UTF-8. If the link is absent or the revision no longer matches, ask for the approved copy. Keep private entry details in this conversation.


## Verify Drive recipe JSON

If Drive gives you the original download, calculate SHA-256 on the **raw bytes** before parsing. That is the byte-level check recorded by the private current-library manifest. In the tested Muse connector, returned JSON was reformatted and had an injected top-level `retrieved_at` field. For that response, parse the recipe object, remove only the connector’s injected field, and hash its **canonical content**:

```python
import hashlib
import json

data = dict(data)
data.pop("retrieved_at", None)
canonical = json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n"
actual_sha256 = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
```

Compare `actual_sha256` with the selected current-library manifest entry. This verifies canonical content, including the final newline used by the exporter. It does not verify the connector response bytes as received. Report which check passed. Preserve the original numeric values and all other fields. If neither check matches, stop and request the current record. The separately published private family index uses its own digest rule above.

Discovery-only updates can change the public index version while the private manifest still lists the same UUIDs and recipe hashes. For a selected recipe present in both, continue after verifying the UUID, source identity, revision and hash. Ask for a refreshed manifest if the selected UUID is missing or any verification fails.

## Set up a reusable Muse skill

1. In a Muse conversation with your own authorized Drive connected, share the private current-library manifest link once. Give Muse this instruction file and ask it to create a private `cookbook` skill triggered by **“Help me plan meals”**. Include the public version URL, the private manifest locator, the search and hash rules above, and the approval steps for shopping. Save the optional private family index locator only if you use it. Keep OAuth credentials in the Drive connection.
2. If custom skills are available in that Muse workspace, ask Muse to save the playbook as `~/workspace/custom-skills/cookbook/SKILL.md` and confirm the saved file. Each family member sets this up in their own account and uses their own Drive permissions.
3. Open a fresh Muse conversation and type only **“Help me plan meals”**. Verify that Muse recalls the configuration without another link, asks about your pantry, then retrieves a selected recipe by UUID and verifies its hash. Try the [acceptance prompt](MUSE_ACCEPTANCE_TEST.md) to confirm scaling and grocery aggregation. If the skill isn’t discovered, invoke it explicitly if available or paste these instructions into the new chat. Cross-conversation discovery remains unverified until this test passes on your account.
