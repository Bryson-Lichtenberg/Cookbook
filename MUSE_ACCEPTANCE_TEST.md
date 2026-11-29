# Fresh Muse acceptance test

Paste this along with [MUSE_INSTRUCTIONS.md](MUSE_INSTRUCTIONS.md) in a new Muse chat.

> Run a read-only Cookbook acceptance test. Avoid cart mutations and checkout.
>
> 1. Fetch the public manifest and search data files. Verify their SHA-256 hashes. Report the version and library count. Use a small Python script you write in this session.
> 2. Search for chicken thighs, cottage cheese, cheddar, frozen broccoli, and Parmesan. Treat unqualified cheese and chicken variants as possible matches. Show a short shortlist and explicitly report whether Frozen Cheesy Buffalo Chicken Burritos and Cheesy Buffalo Chicken Game-Day Dip (Personal Batch) each matched three possible pantry terms. The full library has other candidates. Do not infer protein values for these two.
> 3. Select those two recipes. Use my authorized Recipe Library location manifest and fetch only those two UUIDs by Drive file ID. Verify the raw SHA-256, UUID, source identity, and revision. If access fails, report the missing access and pause calculation. The burritos must specify 1,814 g chicken thighs. The dip must identify the November 10, 2026 revision and specify 1,180 g chicken thighs and 680 g cottage cheese. The burritos should be the freezer-optimized revision dated 2026-11-17, with 14 servings. The dip is one fixed batch.
> 4. Using Python, scale the burritos to 7 servings and combine with one dip batch. Use 500 g of boneless skinless chicken thighs and 200 g of 2% cottage cheese as confirmed pantry deductions. Show ingredient IDs, gross quantities, deductions, and recipe provenance. Expected gross grams: buffalo sauce 450, butter 45, 2% cheddar 327, chicken thighs 2087, 2% cottage cheese 1055, ⅓-less-fat cream cheese 327, honey 90. Expected net chicken is 1587 g and net cottage cheese is 855 g. Verify exactly 7 tortillas. Preserve unknown chives quantities and keep optional thickener separate.
> 5. Output a copyable grocery handoff. Say which operations remain unsupported or untested in this conversation, including access to photos and any retailer connector. No cart calls or checkout.
