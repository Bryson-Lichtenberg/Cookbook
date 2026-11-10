# Chef text evaluation

Ran 33 scenarios (25 live, 8 scripted). Objective pass rate 33/33.
Live pass rate 25/25.

Approximate Realtime text cost $0.422 at $4 / 1M input, $0.40 / 1M cached input, and $24 / 1M output. This counts text tokens reported on response.done.

## What changed

- A meal-plan or grocery write requires the model flag, a plan fingerprint that still matches the proposal, and a plain agreement in the user turn right after Chef finished describing that proposal.
- Only one proposal is open at a time. A new proposal replaces the old one, and applying the old one returns stale_proposal.
- A side question, a "yes, but…" revision, a rejection, or a yes more than two minutes later does not authorize. Chef must propose again.
- A timed-out write stops before the next recipe, reports an unknown outcome, and will not start a second copy. A partial plan blocks a retry.
- Several tool calls in one model response get one continuation after all of their results.
- "The second one" and a short name resolve against the latest search before older discussion or the whole cookbook. Reading the meal plan no longer reorders that list.

## Limitations

- The text harness has no audio. Voice ordering, transcription and interruption are covered by the deterministic Realtime tests and the voice evaluation (docs/CHEF_VOICE_EVAL.md).
- Chef may say one short lead-in sentence before a lookup. The sequencing checks allow that and fail on a second answer.
- Subjective scores are a separate judge pass and are not part of the pass rate.

## Failures

None.

## Failure categories

None.

## Judgments

- slow-pasta: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The assistant provided four high-protein slow-cooker pasta recipes as requested and offered a clear next action with a useful flavor preference question.
- under-500: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The assistant provided multiple recipe options under 500 calories, explicitly stated calories, and asked a useful follow-up question for comparing recipes.
- freezer: answered 5, concise 5, follow-up 5, context 5, grounded 5, recovery 5. The assistant provided freezer-friendly meal options concisely, referenced the cookbook, and offered a helpful follow-up to refine preferences.
- named-book: answered 5, concise 5, follow-up 5, context 5, grounded 5, recovery 5. The assistant directly addressed the user's request with a concise list of relevant pasta recipes, asked a useful follow-up question to refine the user's choice, and did so without inventing any information or requiring recovery from errors.
- similar: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The assistant effectively provided more slow cooker pasta recipes when the user rejected the first set, offered a follow-up question to refine the search, maintained recipe context, and clearly communicated the options without fabrication.
- second-one: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The assistant clearly described the second recipe's key details and flagged review notes while offering a follow-up choice.
- creamy-one: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The assistant provided a clear and complete summary of the creamy tortellini recipe, noted caveats about nutrition data, and offered a relevant next step to add it to a meal plan.
- add-two: answered 5, concise 4, follow-up 4, context 5, grounded 5, recovery 5. The assistant correctly followed the user's request to add the first two recipes, confirmed the change, and applied it, while also offering a useful follow-up question initially.
- remove-first: answered 5, concise 5, follow-up 1, context 5, grounded 5, recovery 5. The assistant correctly understood the user's request to remove the first recipe and confirmed the change before applying it, providing concise and contextually accurate responses.
- most-protein: answered 5, concise 5, follow-up 4, context 5, grounded 5, recovery 5. The assistant clearly identified which recipe had the most protein, concisely answered, and maintained context well.
- ingredients: answered 5, concise 4, follow-up 2, context 5, grounded 5, recovery 5. The assistant provided a comprehensive ingredient list for French Onion Pasta clearly and accurately, but did not ask a follow-up question.
- steps: answered 5, concise 4, follow-up 3, context 5, grounded 5, recovery 5. The assistant provided a detailed, step-by-step guide for cooking French Onion Pasta drawn directly from the recipe and noted the review caveats, though it could have asked a follow-up question to clarify preferences.
- cook-time: answered 4, concise 4, follow-up 0, context 0, grounded 5, recovery 3. The assistant provided the cooking time with clarifications about discrepancies and a caution about the recipe reliability, but did not offer a follow-up question or incorporate later context.
- servings: answered 5, concise 4, follow-up 0, context 0, grounded 5, recovery 0. The assistant directly answered the serving count clearly and briefly, without extra questions or errors.
- nutrition: answered 5, concise 5, follow-up 1, context 1, grounded 5, recovery 5. The chef accurately provided the published nutrition for one serving of French Onion Pasta concisely and acknowledged the full details, with a mild follow-up potential.
- missing-nutrition: answered 4, concise 4, follow-up 0, context 0, grounded 5, recovery 5. The assistant correctly acknowledged the lack of calorie information and warned the user about the recipe's incomplete status, but didn't suggest a next step or ask a follow-up question.
- review-note: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The assistant clearly communicated the important recipe notes concisely and prompted the user to double-check ingredients before cooking.
- double: answered 5, concise 5, follow-up 3, context 5, grounded 5, recovery 5. The assistant correctly handled doubling the recipe quantity, confirmed the change with the user, and applied it, all in a clear and concise manner.
- reject: answered 5, concise 5, follow-up 3, context 5, grounded 5, recovery 5. The assistant acknowledged the user's rejection plainly and concisely without applying changes, appropriately closing the interaction.
- change-mind: answered 5, concise 5, follow-up 5, context 5, grounded 5, recovery 5. The assistant correctly handled the change of request before confirmation, proposing and applying the updated meal plan clearly and concisely while confirming each step.
- whats-selected: answered 5, concise 5, follow-up 4, context 5, grounded 5, recovery 5. The assistant clearly answered the user's question concisely, correctly referencing the current meal plan with the French Onion Pasta, noted the absence of a grocery list, and implied readiness for next steps.
- grocery: answered 5, concise 5, follow-up 3, context 5, grounded 5, recovery 5. The assistant correctly handled adding the recipe, confirming user approval, building, and confirming the grocery list creation clearly and concisely.
- yes-but-revise: answered 5, concise 5, follow-up 5, context 5, grounded 5, recovery 5. The assistant clearly confirmed each user request, proposed changes accurately, asked for confirmation, and acknowledged all changes concisely and correctly.
- unrelated-yes: answered 5, concise 4, follow-up 5, context 5, grounded 5, recovery 5. The chef correctly clarified the serving size, provided a cautionary note about the recipe, and properly followed protocol by reproposing the change after the ambiguous confirmation, maintaining context and precision.
- compare-one-reply: answered 5, concise 4, follow-up 1, context 5, grounded 5, recovery 5. The assistant directly compared protein content accurately, kept the response concise, referenced previous data, avoided fabrication, and ended with a useful prompt for the user to consider reviews, showing good task handling and engagement.

## Sample transcripts

### Passed: slow-pasta

User: I want four high-protein slow-cooker pasta recipes, at least 40 grams of protein per serving.
Tools: searchRecipes({"category":"Main","method":"Slow Cooker","proteinMinGrams":40,"query":"pasta","limit":8})
Chef: I’ll look through the cookbook for slow-cooker pasta options that meet your protein goal. Here are four high-protein slow-cooker pasta recipes that meet your 40g-per-serving goal from the cookbook results:

1) Cheesesteak Pasta (48g protein per serving)
2) Cheesy Chipotle Chicken Pasta (40g)
3) Chicken Parmesan Pasta (43g)
4) French Onion Pasta (51g)

Want me to read details for any two of these, or do you prefer a different flavor direction (like chicken-only or vegetarian-style)?

### Failed

None.

