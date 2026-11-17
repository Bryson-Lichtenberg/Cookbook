# Buffalo chicken personal recipe variants — 2026-11-17

## Current state

Source record `SHL-SLOW-052`, imported to Mealie on 2026-11-07:

- Existing Mealie UUID: `afbdf1ac-b91b-453c-bee4-466c46334bf0`
- Existing slug: `frozen-cheesy-buffalo-chicken-burritos`
- Original JSON in Google Drive: https://drive.google.com/file/d/1ffZP909B58eu5gPijxVDYEFf_uhXqvaZ/view
- Original cookbook printed page 52; **do not overwrite the source artifact or original import manifest**.

The original Mealie entry was not demonstrably updated after import. These personal recipe JSON files are ready for **local Cursor review and Mealie application**, but **committing them to GitHub does not alter live Mealie**. No local API call has been made.

## Apply to local Mealie (Cursor handoff)

1. Back up Mealie data and retrieve the existing Mealie recipe UUID above; compare its current contents and check whether the user already modified it since the 2026-11-07 import. Abort on unexpected concurrent changes.
2. Apply `frozen-cheesy-buffalo-chicken-burritos-freezer-optimized.json` **as an update to that existing recipe UUID** (not a new imported duplicate). Preserve its stable Mealie identifier, original source linkage and picture. This is an untested personal revision; retain the original source JSON in Drive for rollback.
3. Create one **new** separate Mealie recipe from `cheesy-buffalo-chicken-game-day-dip.json`, with its unique `importRecordId`, and check no duplicate already exists. Other source recipes called Buffalo Chicken Dip must not be overwritten.
4. Verify ingredient quantities, units, instructions, recipe images, unique IDs, privacy, and recipe readback; confirm list and portioning behave correctly.
5. The actual cream-cheese block and cheddar bag weights were not recorded. **227 g each is an 8 oz assumption**, not a verified value. Confirm against a package label before making them authoritative. The cottage-cheese tub was 680 g.
6. Source-published burrito macros are **not valid** for either personal version; leave nutrition hidden until recalculated. The dip has no established serving count.
7. The freezer-burrito revision is a hypothesis (4 lb chicken, drained liquid, coarse shreds, optional activated cornstarch). After a cooking test, append outcome notes rather than silently re-optimizing its ratios.

## Design intent

- Burritos: thick, less soupy filling that reheats well and fits about 14 tortillas, using more chicken and only the needed retained cooking liquid.
- Dip: reproduce the already-liked 2026-11-10 saucy result, including all slow-cooker liquid and thorough hand-mixer shredding; serve with chips rather than tortillas.
- Include explicit ingredient amounts in the preparation steps because the user prefers instructions that do not require toggling to the ingredient list.
