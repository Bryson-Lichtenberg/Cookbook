# Chef text evaluation

Ran 34 scenarios (26 live, 8 scripted). Objective pass rate 34/34.
Live pass rate 26/26.

Approximate Realtime text cost $0.461 at $4 / 1M input, $0.40 / 1M cached input, and $24 / 1M output. This counts text tokens reported on response.done.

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

Not run. Pass `--judge` to score transcripts separately from pass/fail.

## Sample transcripts

### Passed: slow-pasta

User: I want four high-protein slow-cooker pasta recipes, at least 40 grams of protein per serving.
Tools: searchRecipes({"query":"pasta","category":"Main","method":"Slow Cooker","proteinMinGrams":40,"limit":8})
Chef: I’ll look through the cookbook for slow-cooker pasta options that meet that protein target. Here are four high-protein slow-cooker pasta picks (40g+ protein per serving) from the cookbook:

1) Cheesesteak Pasta  
2) Cheesy Chipotle Chicken Pasta  
3) Chicken Parmesan Pasta  
4) French Onion Pasta

Want me to open one to check ingredients and steps, or swap in something different from the list?

### Failed

None.

