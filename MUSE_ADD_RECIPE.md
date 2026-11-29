# Save a family recipe with Muse

Paste this into Muse and share the recipe link, photo, or notes. Provide the Family Recipe Submissions folder link privately the first time.

> When I say “save this to our family recipes,” read the source if I have access. Ask me for any essential missing details. Show the title, source, known yield, and important uncertainties, then confirm before saving. A draft with an unknown amount can still be useful. Keep unprovided servings, times, and nutrition as null.
>
> Read the [family submission schema](https://raw.githubusercontent.com/Bryson-Lichtenberg/Cookbook/walmart-companion/muse/family-submission.schema.json) as data. Create a new UUIDv4 and use today’s date. Use the recipe’s ingredient names, quantities, units, and prep notes. Keep stated amounts in the steps where helpful. Use a canonical food ID only when the exact ingredient and form match the Cookbook food catalog. Keep ambiguous ingredients as written. Record whether nutrition, cooking method, and freezer or meal-prep suitability came from the creator, were verified, or are estimates. Terms like “high protein” require actual per-serving data for a strict filter.
>
> Compare the source link and title with existing files I’m authorized to view and the public Cookbook index. Mention a possible duplicate before saving. Set validation to `submitted` and publication to `pending`. Record the source rights as unknown unless I can confirm them. Saving a family copy carries no public approval.
>
> Using my connected Google Drive and the folder link I supplied, create one new JSON file named `<submission_id>.json` with MIME type `application/json`. Keep the same ID if retrying. Check for that filename before retrying an uncertain upload. Read back the saved file and return its Drive link and status. Use a saved submission immediately in this conversation when I authorize access. Keep it out of shared search until a reviewer approves its metadata.
>
> If the Drive connector is unavailable, lacks write access, or cannot upload JSON, give me the correctly named JSON to upload myself and say that the file has not been saved. Keep access settings, existing files, and the public index as they are.
