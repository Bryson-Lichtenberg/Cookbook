# Chef text evaluation

Ran 30 scenarios (22 live, 8 scripted). Objective pass rate 30/30.
Live pass rate 22/22.

Approximate Realtime text cost $0.333 at $4 / 1M input, $0.40 / 1M cached input, and $24 / 1M output. This counts text tokens reported on response.done.

## What changed

- A meal-plan or grocery write now requires the model flag, a later user turn that is a plain agreement, and a plan fingerprint that still matches the proposal.
- A timed-out write stops before the next recipe, reports an unknown outcome, and will not start a second copy. A partial plan blocks a retry.
- Several tool calls in one model response get one continuation after all of their results.
- "The second one" and a short name resolve against the latest search before older discussion or the whole cookbook. Reading the meal plan no longer reorders that list.
- The voice session transcribes the user so a spoken agreement can authorize a write. The text harness uses the same runtime and does not touch the CoreS3.

## Limitations

- A plain "yes" authorizes the newest open proposal. It cannot tell which question the user was answering.
- Transcription is a separate model from the one that heard the audio, so a voice "yes" can be missed or misheard.
- The live numbers below are from this repaired agent. The earlier confirmation, timeout, and double-reply bugs were fixed from the code and covered by local tests, not by a paid before-and-after conversation run.
- Subjective scores are a separate judge pass and are not part of the pass rate.

## Failures

None.

## Failure categories

None.

## Judgments

These scores are a separate impression from `gpt-4.1-mini`. They do not change the pass rate. This pass sat at the top of the scale, so treat it as a reading of the transcripts, not a measured quality gap.

- slow-pasta: answered 5, concise 5, follow-up 5, context 5, grounded 5, recovery 5. The assistant fully addressed the user's request with four matching recipes, provided precise protein information, and offered a helpful next question about details.
- under-500: answered 5, concise 5, follow-up 5, context 5, grounded 5, recovery 5. The assistant directly addressed the user's request with four recipe options under 500 calories, kept the response concise, offered a useful follow-up question about preferences, and used accurate data from the search without inventing details.
- freezer: answered 5, concise 5, follow-up 5, context 1, grounded 5, recovery 5. The assistant provided a clear list of freezer-friendly meals and asked a relevant follow-up question about preferences.
- named-book: answered 5, concise 5, follow-up 5, context 5, grounded 5, recovery 5. Assistant fully addressed the user's request by listing pasta recipes from the specified cookbook clearly and concisely, and offered an effective follow-up to get recipe details.
- similar: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The chef effectively responded to the user's rejection of initial options by providing new recipe choices and asking for clarification to better tailor the suggestions.
- second-one: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The assistant clearly provided details on the second recipe, addressed user requests accurately, maintained conciseness, asked a useful follow-up, and used the established recipe context without errors.
- creamy-one: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The assistant fully addressed the user's question with recipe details, gave a brief summary, included a caution about nutrition data, and offered a useful next step.
- add-two: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The assistant correctly processed the user's request to add the first two recipes, confirmed the changes, and offered a useful follow-up about grocery list creation.
- remove-first: answered 5, concise 4, follow-up 4, context 5, grounded 5, recovery 5. The assistant correctly addressed each user request with clear, concise updates and offered useful next steps without fabricating information.
- most-protein: answered 5, concise 5, follow-up 1, context 5, grounded 5, recovery 5. The assistant correctly identified and communicated the pasta recipe with the most protein clearly and succinctly, maintaining context and grounding without errors.
- ingredients: answered 5, concise 4, follow-up 3, context 5, grounded 5, recovery 5. The assistant correctly listed the ingredients for French Onion Pasta, mentioned ambiguities and omissions, and was concise, though it could have asked a more useful follow-up question.
- steps: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The assistant gave a complete and clear step-by-step guide to cooking French Onion Pasta, noted ingredient discrepancies for caution, and offered a useful follow-up about the ingredient list.
- cook-time: answered 5, concise 4, follow-up 4, context 3, grounded 4, recovery 5. The assistant correctly answered the cooking time question with all available details, including pointing out inconsistencies and advising caution.
- servings: answered 5, concise 5, follow-up 3, context 5, grounded 5, recovery 5. The assistant directly and concisely answered the serving size question based on the retrieved recipe details, included a brief useful comment about reviewing the import note, but did not ask a follow-up question.
- nutrition: answered 5, concise 5, follow-up 3, context 5, grounded 5, recovery 5. The assistant provided the exact published nutrition per serving for French Onion Pasta concisely and accurately, including calories, protein, carbs, and fat, and offered a potential follow-up by stating the detailed breakdown.
- missing-nutrition: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The assistant clearly explained why calories can't be provided, noted a recipe quality caveat, and offered a helpful next step, all while staying concise and grounded in the data.
- review-note: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The chef correctly identified important review notes about broth types and ingredient details, offered clear advice, and proposed a helpful next step with a checklist.
- double: answered 5, concise 5, follow-up 5, context 5, grounded 5, recovery 5. The assistant correctly doubled the French Onion Pasta recipe, clearly communicated each step, and appropriately offered a helpful next action.
- reject: answered 5, concise 5, follow-up 5, context 5, grounded 5, recovery 5. The assistant correctly addressed the user's rejection, confirmed and respected it concisely, and maintained clear dialogue without inventing details.
- change-mind: answered 5, concise 5, follow-up 5, context 5, grounded 5, recovery 5. The assistant correctly managed the scenario change request, confirming each step clearly and offering a relevant next question about the grocery list update.
- whats-selected: answered 5, concise 4, follow-up 3, context 5, grounded 5, recovery 5. The assistant clearly and concisely answered the user's question about the current meal plan, referencing the provided data, and noted the grocery list status, but did not suggest a next step or ask a follow-up question.
- grocery: answered 5, concise 5, follow-up 5, context 5, grounded 5, recovery 5. The assistant correctly and concisely followed the user's requests step-by-step, confirming each action and asking clear follow-up questions.

## Sample transcripts

### Passed: slow-pasta

User: I want four high-protein slow-cooker pasta recipes, at least 40 grams of protein per serving.
Tools: searchRecipes({"method":"Slow Cooker","query":"pasta","proteinMinGrams":40,"limit":8})
Chef: I’ll search the cookbook for slow-cooker pasta options with that protein target, then share a few picks. Here are four high-protein slow-cooker pasta ideas from the cookbook, all per serving and at least 40g protein:

1) Cheesesteak Pasta (48g protein)
2) Cheesy Chipotle Chicken Pasta (40g protein)
3) Chicken Parmesan Pasta (43g protein) — includes an inferred stovetop method in addition to slow cooker.
4) French Onion Pasta (51g protein)

Want details for two of these, like ingredients and steps?

### Failed

None.

