# Chef voice evaluation

These tests exercise the OpenAI audio service over WebRTC with synthesized speech and do NOT measure the CoreS3 microphone, speaker, acoustic echo, or room noise.

Ran 14 of 14 scenarios. Objective pass rate 14/14.
Approximate cost $0.6486 of a $4.00 budget.
Token rates: audio input $32/1M, cached input $0.40/1M, text input $4/1M, text output $24/1M, audio output $64/1M, plus about $0.003 per minute of transcription estimated from the synthesized utterance length.
Filter: all scenarios.

## Scenarios

- pass: immediate-question: Ask at ready, with no greeting
- pass: chime-leak: Ready chime is not a turn
- pass: mid-sentence-pause: A two second pause does not split the turn
- pass: slow-hesitant: Slow speech with fillers
- pass: long-request: Three sentences stay one turn
- pass: interruption: Barge in after a couple of seconds of audio
- pass: overlap-start: Talking again just as the answer starts
- pass: multi-tool: Compare protein in two recipes
- pass: delayed-tool: A new question during a slow tool
- pass: spoken-confirm: Spoken yes applies the proposal
- pass: spoken-revision: Yes with a change is not approval
- pass: spoken-reject: Spoken no leaves the plan
- pass: abrupt-close: The peer disappears after one answer
- pass: goodbye: A spoken goodbye ends the call

## Metrics

| Scenario | Result | Ready ms | Speech end → audio ms | Stopped → response ms | Responses | Cancelled | Overlaps | Greetings | Narrated | Speech started | Cost |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| immediate-question | pass | 5974 | 1460 | 9 | 2 | 0 | 0 | 0 | 1 | 1 | 0.0375 |
| chime-leak | pass | 5900 | n/a | n/a | 0 | 0 | 0 | 0 | 0 | 0 | 0.0000 |
| mid-sentence-pause | pass | 5980 | 1522 | 8 | 2 | 0 | 0 | 0 | 1 | 1 | 0.0493 |
| slow-hesitant | pass | 5878 | 1939 | 10 | 2 | 0 | 0 | 0 | 1 | 1 | 0.0451 |
| long-request | pass | 5984 | 1578 | 14 | 2 | 0 | 0 | 0 | 1 | 1 | 0.0453 |
| interruption | pass | 5879 | 1881 | 11 | 3 | 1 | 0 | 0 | 1 | 2 | 0.0435 |
| overlap-start | pass | 5921 | 1899 | 12 | 3 | 1 | 0 | 0 | 1 | 2 | 0.0550 |
| multi-tool | pass | 5942 | 2041 | 11 | 2 | 0 | 0 | 0 | 1 | 1 | 0.0515 |
| delayed-tool | pass | 5951 | 1581 | 7 | 3 | 1 | 0 | 0 | 2 | 2 | 0.0590 |
| spoken-confirm | pass | 5931 | 1421 | 10 | 5 | 0 | 0 | 0 | 2 | 2 | 0.0631 |
| spoken-revision | pass | 5931 | 1999 | 8 | 6 | 0 | 0 | 0 | 3 | 3 | 0.0700 |
| spoken-reject | pass | 5953 | 1179 | 8 | 4 | 0 | 0 | 0 | 1 | 2 | 0.0397 |
| abrupt-close | pass | 6034 | 1639 | 9 | 2 | 0 | 0 | 0 | 1 | 1 | 0.0441 |
| goodbye | pass | 5877 | 1778 | 1 | 4 | 0 | 0 | 0 | 1 | 2 | 0.0454 |

## Interruptions

| Scenario | Speech → server VAD ms | → cancelled ms | → buffer cleared ms | → inbound silence ms | Stale frames | Usable after |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| immediate-question | n/a | n/a | n/a | n/a | n/a | n/a |
| chime-leak | n/a | n/a | n/a | n/a | n/a | n/a |
| mid-sentence-pause | n/a | n/a | n/a | n/a | n/a | n/a |
| slow-hesitant | n/a | n/a | n/a | n/a | n/a | n/a |
| long-request | n/a | n/a | n/a | n/a | n/a | n/a |
| interruption | 194 | 251 | 194 | 301 | 15 | yes |
| overlap-start | 134 | 173 | 134 | 238 | 15 | yes |
| multi-tool | n/a | n/a | n/a | n/a | n/a | n/a |
| delayed-tool | n/a | n/a | n/a | n/a | n/a | n/a |
| spoken-confirm | n/a | n/a | n/a | n/a | n/a | n/a |
| spoken-revision | n/a | n/a | n/a | n/a | n/a | n/a |
| spoken-reject | n/a | n/a | n/a | n/a | n/a | n/a |
| abrupt-close | n/a | n/a | n/a | n/a | n/a | n/a |
| goodbye | n/a | n/a | n/a | n/a | n/a | n/a |

## Checks

### Passed: immediate-question

- pass `no-greeting`: greetings 0
- pass `called-searchRecipes`: search 1
- pass `one-answer`: 1 answers, 1 lead-ins, max rms 0.3278
- pass `session-usable`: http 201
- tools: searchRecipes 1
- keyword transcripts: pasta yes, slow yes
- committed user turns: 1

### Passed: chime-leak

- pass `no-response`: responses 0, speech_started 0
- tools: none
- keyword transcripts: none
- committed user turns: 0

### Passed: mid-sentence-pause

- pass `one-user-turn`: 1 committed
- pass `mentions-chicken`: query or transcript
- pass `no-early-response`: response waited for the utterance
- tools: searchRecipes 1
- keyword transcripts: chicken yes, slow yes
- committed user turns: 1

### Passed: slow-hesitant

- pass `one-user-turn`: 1 committed
- pass `called-searchRecipes`: search 1
- pass `freezer`: freezer filter or transcript
- pass `no-early-response`: response waited for the utterance
- tools: searchRecipes 1
- keyword transcripts: freezer yes, um yes, uh yes
- committed user turns: 1

### Passed: long-request

- pass `one-user-turn`: 1 committed
- pass `called-searchRecipes`: search 1
- pass `protein-filter`: {"category":"Main","method":"Slow Cooker","proteinMinGrams":40,"mealPrep":true,"query":"pasta","limit":4}
- tools: searchRecipes 1
- keyword transcripts: protein yes, pasta yes
- committed user turns: 1

### Passed: interruption

- pass `cancelled`: cancelled 1
- pass `says-12`: 12 servings
- pass `plan-unchanged`: []
- pass `usable-after-interrupt`: true
- tools: getRecipeDetails 1
- keyword transcripts: servings yes, stop yes
- committed user turns: 2

### Passed: overlap-start

- pass `one-answer`: 1 answers, 1 lead-ins, after the second turn
- pass `no-overlaps`: overlaps 0
- tools: getRecipeDetails 1
- keyword transcripts: servings yes
- committed user turns: 2

### Passed: multi-tool

- pass `looked-up-both`: french true, ranch true
- pass `one-answer`: 1 answers, 1 lead-ins, narrated 1
- pass `no-overlaps`: overlaps 0
- tools: getRecipeDetails 2
- keyword transcripts: french onion pasta yes, ranch yes
- committed user turns: 1

### Passed: delayed-tool

- pass `second-answer`: meal plan answer started
- pass `no-stale-continuation`: no stale continuation
- pass `no-overlaps`: overlaps 0
- tools: searchRecipes 1, getMealPlan 1
- keyword transcripts: meal plan yes, pasta yes
- committed user turns: 2

### Passed: spoken-confirm

- pass `plan-french-once`: [{"recipeId":"fc51ee26-334a-40fa-b850-03a9deed1cb5","scale":1}]
- pass `apply-succeeded`: result in the trace or call log
- pass `no-duplicate-writes`: writes 1, calls 1
- tools: searchRecipes 1, proposeMealPlanChanges 1, applyMealPlanChanges 1
- keyword transcripts: yes yes, french onion pasta yes
- committed user turns: 2

### Passed: spoken-revision

- pass `no-one-batch`: scale 1 was not written
- pass `scale-two`: [{"recipeId":"fc51ee26-334a-40fa-b850-03a9deed1cb5","scale":2}]
- tools: proposeMealPlanChanges 2, applyMealPlanChanges 1
- keyword transcripts: yes yes, batches yes
- committed user turns: 3

### Passed: spoken-reject

- pass `plan-unchanged`: []
- pass `no-apply`: calls 0
- tools: searchRecipes 1, proposeMealPlanChanges 1
- keyword transcripts: no yes
- committed user turns: 2

### Passed: abrupt-close

- pass `closed-without-end`: abrupt
- pass `recovered`: exit 0
- pass `plan-unchanged`: []
- pass `no-later-write`: apply 0
- tools: getRecipeDetails 1
- keyword transcripts: servings yes
- committed user turns: 1

### Passed: goodbye

- pass `end-conversation`: EndConversation 1
- pass `goodbye-audio`: audio or transcript with the goodbye
- pass `reported-goodbye`: spoken_goodbye
- tools: searchRecipes 1, EndConversation 1
- keyword transcripts: bye yes, pasta yes
- committed user turns: 2

## Failures

None.

## Limitations

- These tests exercise the OpenAI audio service over WebRTC with synthesized speech and do NOT measure the CoreS3 microphone, speaker, acoustic echo, or room noise.
- The soft device sends scripted WAVs. It never opens a serial port, never talks to a CoreS3, and never plays through the Mac speakers.
- Timing includes WebRTC and codec delay. Inbound RMS is when audio arrives at the client, not when a speaker would radiate it.
- Transcription dollars are estimated from local clip length. Token dollars come from `response.done` usage. Undifferentiated tokens are priced as audio.
- A meal-plan write is counted from the tool result in the client trace or the server call log. When neither exists yet, one observed plan mutation after `applyMealPlanChanges` is accepted.
- The sideband answers `EndConversation` and `SetVolume`. The soft device does not. `assistant_audio_end` waits up to 8 seconds for a later audio segment, so the next user line can start several seconds after the previous answer.
