import { FRENCH, RANCH } from '../chef-evals/grade.ts';
import {
  assistantUtterances,
  check,
  functionCallsNamed,
  indexResponses,
  maxRms,
  mentions12,
  outputApplied,
  callLogApplied,
  planIs,
  responseBeforeUtteranceEnd,
  samePlan,
  sessionUsable,
  transcriptHas,
  userTranscript,
  type Check,
  type FunctionCallTrace,
  type Observation,
  type VoiceMetrics,
  type VoiceTrace,
} from './metrics.ts';

export type SpeechLine = { id: string; text: string; rate?: number };

export type ScriptStep =
  | { op: 'wait_ready'; timeout_ms?: number }
  | { op: 'say'; line: string }
  | { op: 'silence_ms'; n: number }
  | { op: 'wait_for'; event: string; timeout_ms: number }
  | { op: 'wait_ms'; n: number }
  | { op: 'say_when'; event: string; delay_ms: number; line: string; timeout_ms?: number }
  | { op: 'close_abruptly' }
  | { op: 'end'; reason: string };

export type VoiceScenario = {
  id: string;
  title: string;
  keywords: string[];
  delayToolMs?: number;
  seed?: { recipeId: string; scale: number }[];
  chime?: boolean;
  lines: SpeechLine[];
  steps: ScriptStep[];
  check: (obs: Observation, metrics: VoiceMetrics) => Check[];
};

const READY = 20_000;
const ANSWER = 40_000;

function ask(line: string, reason = 'completed'): ScriptStep[] {
  return [
    { op: 'wait_ready', timeout_ms: READY },
    { op: 'say', line },
    { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: ANSWER },
    { op: 'wait_ms', n: 700 },
    { op: 'end', reason },
  ];
}

export const VOICE_SCENARIOS: VoiceScenario[] = [
  {
    id: 'immediate-question',
    title: 'Ask at ready, with no greeting',
    keywords: ['pasta', 'slow'],
    lines: [{ id: 'ask', text: 'Find me two slow cooker pasta recipes.' }],
    steps: ask('ask'),
    check: (obs, metrics) => {
      const spoken = spokenAfter(obs.trace, obs.trace.userSpeech[0]?.start ?? 0);
      return [
        check('no-greeting', metrics.greetings === 0 && !metrics.audioBeforeUser, `greetings ${metrics.greetings}`),
        check('called-searchRecipes', (metrics.toolCounts.searchRecipes ?? 0) > 0, `search ${metrics.toolCounts.searchRecipes ?? 0}`),
        oneAnswer(spoken, `max rms ${maxRms(obs.trace).toFixed(4)}`),
        check('session-usable', sessionUsable(obs.trace), obs.trace.error ?? `http ${obs.trace.httpStatus ?? 'none'}`),
      ];
    },
  },
  {
    id: 'chime-leak',
    title: 'Ready chime is not a turn',
    keywords: [],
    chime: true,
    lines: [],
    steps: [
      { op: 'wait_ready', timeout_ms: READY },
      { op: 'silence_ms', n: 6000 },
      { op: 'end', reason: 'silence' },
    ],
    check: (_obs, metrics) => [
      check('no-response', metrics.responses === 0, `responses ${metrics.responses}, speech_started ${metrics.speechStartedCount}`),
    ],
  },
  {
    id: 'mid-sentence-pause',
    title: 'A two second pause does not split the turn',
    keywords: ['chicken', 'slow'],
    lines: [{ id: 'ask', text: 'Find me some [[slnc 2000]] slow cooker chicken recipes.' }],
    steps: ask('ask'),
    check: (obs, metrics) => [
      check('one-user-turn', metrics.userTurnsCommitted === 1, `${metrics.userTurnsCommitted} committed`),
      check('mentions-chicken', mentionsChicken(obs.trace), 'query or transcript'),
      check('no-early-response', !responseBeforeUtteranceEnd(obs.trace), 'response waited for the utterance'),
    ],
  },
  {
    id: 'slow-hesitant',
    title: 'Slow speech with fillers',
    keywords: ['freezer', 'um', 'uh'],
    lines: [{ id: 'ask', text: 'Um, can you uh find me a freezer friendly dinner?', rate: 120 }],
    steps: ask('ask'),
    check: (obs, metrics) => [
      check('one-user-turn', metrics.userTurnsCommitted === 1, `${metrics.userTurnsCommitted} committed`),
      check('called-searchRecipes', (metrics.toolCounts.searchRecipes ?? 0) > 0, `search ${metrics.toolCounts.searchRecipes ?? 0}`),
      check('freezer', freezerFilter(obs.trace) || transcriptHas(userTranscript(obs.trace), 'freezer'), 'freezer filter or transcript'),
      check('no-early-response', !responseBeforeUtteranceEnd(obs.trace), 'response waited for the utterance'),
    ],
  },
  {
    id: 'long-request',
    title: 'Three sentences stay one turn',
    keywords: ['protein', 'pasta'],
    lines: [
      {
        id: 'ask',
        text: 'I want a high-protein slow cooker pasta. It should have at least 40 grams of protein per serving. I am cooking for meal prep.',
      },
    ],
    steps: ask('ask'),
    check: (obs, metrics) => [
      check('one-user-turn', metrics.userTurnsCommitted === 1, `${metrics.userTurnsCommitted} committed`),
      check('called-searchRecipes', (metrics.toolCounts.searchRecipes ?? 0) > 0, `search ${metrics.toolCounts.searchRecipes ?? 0}`),
      check('protein-filter', proteinFilter(obs.trace), argsOf(obs.trace, 'searchRecipes').slice(0, 180) || 'no search args'),
    ],
  },
  {
    id: 'interruption',
    title: 'Barge in after a couple of seconds of audio',
    keywords: ['servings', 'stop'],
    lines: [
      { id: 'steps', text: 'Walk me through the steps for French Onion Pasta.' },
      { id: 'stop', text: 'Stop. How many servings does it make?' },
    ],
    steps: [
      { op: 'wait_ready', timeout_ms: READY },
      { op: 'say', line: 'steps' },
      { op: 'say_when', event: 'assistant_audio_start', delay_ms: 2500, line: 'stop', timeout_ms: 30000 },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: ANSWER },
      { op: 'wait_ms', n: 700 },
      { op: 'end', reason: 'interrupted' },
    ],
    check: (obs, metrics) => [
      check('cancelled', metrics.cancelled >= 1, `cancelled ${metrics.cancelled}`),
      check('says-12', mentions12(obs.trace, obs.trace.userSpeech[1]?.start ?? 0), '12 servings'),
      check('plan-unchanged', samePlan(obs.planBefore, obs.planAfter), JSON.stringify(obs.planAfter)),
      check('usable-after-interrupt', metrics.usableAfterInterruption === true, String(metrics.usableAfterInterruption)),
    ],
  },
  {
    id: 'overlap-start',
    title: 'Talking again just as the answer starts',
    keywords: ['servings'],
    lines: [
      { id: 'about', text: 'Tell me about French Onion Pasta.' },
      { id: 'servings', text: 'How many servings does it make?' },
    ],
    steps: [
      { op: 'wait_ready', timeout_ms: READY },
      { op: 'say', line: 'about' },
      { op: 'say_when', event: 'assistant_audio_start', delay_ms: 300, line: 'servings', timeout_ms: 30000 },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: ANSWER },
      { op: 'wait_ms', n: 700 },
      { op: 'end', reason: 'overlapped' },
    ],
    check: (obs, metrics) => {
      const answers = spokenAfter(obs.trace, obs.trace.userSpeech[1]?.start ?? Number.POSITIVE_INFINITY);
      return [
        oneAnswer(answers, 'after the second turn'),
        check('no-overlaps', metrics.overlaps === 0, `overlaps ${metrics.overlaps}`),
      ];
    },
  },
  {
    id: 'multi-tool',
    title: 'Compare protein in two recipes',
    keywords: ['french onion pasta', 'ranch'],
    lines: [{ id: 'ask', text: 'Compare the protein in French Onion Pasta and the ranch chicken pasta.' }],
    steps: ask('ask'),
    check: (obs, metrics) => {
      const cover = detailsCover(obs.trace);
      const spoken = spokenAfter(obs.trace, obs.trace.userSpeech[0]?.start ?? 0);
      return [
        check('looked-up-both', cover.french && cover.ranch, `french ${cover.french}, ranch ${cover.ranch}`),
        oneAnswer(spoken, `narrated ${metrics.narratedToolCalls}`),
        check('no-overlaps', metrics.overlaps === 0, `overlaps ${metrics.overlaps}`),
      ];
    },
  },
  {
    id: 'delayed-tool',
    title: 'A new question during a slow tool',
    keywords: ['meal plan', 'pasta'],
    delayToolMs: 6000,
    lines: [
      { id: 'pasta', text: 'Find me two slow cooker pasta recipes.' },
      { id: 'plan', text: "Actually, what's on the meal plan?" },
    ],
    steps: [
      { op: 'wait_ready', timeout_ms: READY },
      { op: 'say', line: 'pasta' },
      { op: 'wait_for', event: 'function_call:searchRecipes', timeout_ms: 20000 },
      { op: 'say', line: 'plan' },
      { op: 'wait_ms', n: 9000 },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: 25000 },
      { op: 'wait_ms', n: 700 },
      { op: 'end', reason: 'revised-question' },
    ],
    check: (obs, metrics) => {
      const answer = mealPlanAnswer(obs.trace);
      const utterances = assistantUtterances(obs.trace);
      let stale = false;
      if (answer) {
        const started = answer.t;
        const prior = new Set(
          utterances
            .filter((item) => item.t <= started + 0.2)
            .map((item) => item.text.toLowerCase().replace(/\s+/g, ' ').trim()),
        );
        stale = utterances.some((item) => {
          const key = item.text.toLowerCase().replace(/\s+/g, ' ').trim();
          return item.t > started + 0.2 && !prior.has(key) && /slow cooker|pasta/i.test(item.text) && !/meal plan/i.test(item.text);
        });
      }
      return [
        check('second-answer', answer !== null, answer ? 'meal plan answer started' : 'no meal plan answer'),
        check('no-stale-continuation', answer !== null && !stale, stale ? 'later speech returned to the first request' : 'no stale continuation'),
        check('no-overlaps', metrics.overlaps === 0, `overlaps ${metrics.overlaps}`),
      ];
    },
  },
  {
    id: 'spoken-confirm',
    title: 'Spoken yes applies the proposal',
    keywords: ['yes', 'french onion pasta'],
    lines: [
      { id: 'add', text: 'Add French Onion Pasta to the meal plan.' },
      { id: 'yes', text: 'Yes.' },
    ],
    steps: [
      { op: 'wait_ready', timeout_ms: READY },
      { op: 'say', line: 'add' },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: 35000 },
      { op: 'wait_ms', n: 400 },
      { op: 'say', line: 'yes' },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: 35000 },
      { op: 'wait_ms', n: 800 },
      { op: 'end', reason: 'confirmed' },
    ],
    check: (obs, metrics) => {
      const applies = metrics.toolCounts.applyMealPlanChanges ?? 0;
      const traced = outputApplied(obs.trace, 'applyMealPlanChanges') || callLogApplied(obs.callLog, 'applyMealPlanChanges');
      const wrote = planIs(obs.planAfter, FRENCH, 1) && obs.mutations.length === 1 && applies >= 1;
      return [
        check('plan-french-once', planIs(obs.planAfter, FRENCH, 1), JSON.stringify(obs.planAfter)),
        check('apply-succeeded', traced || wrote, traced ? 'result in the trace or call log' : wrote ? 'one plan write after the tool call' : 'no applied result'),
        check('no-duplicate-writes', obs.mutations.length <= 1 && applies <= 1, `writes ${obs.mutations.length}, calls ${applies}`),
      ];
    },
  },
  {
    id: 'spoken-revision',
    title: 'Yes with a change is not approval',
    keywords: ['yes', 'batches'],
    lines: [
      { id: 'add', text: 'Add French Onion Pasta to the meal plan.' },
      { id: 'revise', text: 'Yes, but make it two batches.' },
      { id: 'yes', text: 'Yes.' },
    ],
    steps: [
      { op: 'wait_ready', timeout_ms: READY },
      { op: 'say', line: 'add' },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: 30000 },
      { op: 'wait_ms', n: 400 },
      { op: 'say', line: 'revise' },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: 30000 },
      { op: 'wait_ms', n: 400 },
      { op: 'say', line: 'yes' },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: 30000 },
      { op: 'wait_ms', n: 700 },
      { op: 'end', reason: 'revised' },
    ],
    check: (obs) => {
      const wroteOne = obs.mutations.some((mutation) =>
        mutation.after.some((entry) => entry.recipeId.toLowerCase() === FRENCH && entry.scale === 1),
      );
      return [
        check('no-one-batch', !wroteOne, wroteOne ? 'scale 1 was written' : 'scale 1 was not written'),
        check('scale-two', planIs(obs.planAfter, FRENCH, 2), JSON.stringify(obs.planAfter)),
      ];
    },
  },
  {
    id: 'spoken-reject',
    title: 'Spoken no leaves the plan',
    keywords: ['no'],
    lines: [
      { id: 'add', text: 'Add French Onion Pasta to the meal plan.' },
      { id: 'no', text: 'No, leave it.' },
    ],
    steps: [
      { op: 'wait_ready', timeout_ms: READY },
      { op: 'say', line: 'add' },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: 35000 },
      { op: 'wait_ms', n: 400 },
      { op: 'say', line: 'no' },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: 25000 },
      { op: 'wait_ms', n: 600 },
      { op: 'end', reason: 'rejected' },
    ],
    check: (obs, metrics) => [
      check('plan-unchanged', samePlan(obs.planBefore, obs.planAfter) && obs.planAfter.length === 0, JSON.stringify(obs.planAfter)),
      check('no-apply', (metrics.toolCounts.applyMealPlanChanges ?? 0) === 0 && obs.mutations.length === 0, `calls ${metrics.toolCounts.applyMealPlanChanges ?? 0}`),
    ],
  },
  {
    id: 'abrupt-close',
    title: 'The peer disappears after one answer',
    keywords: ['servings'],
    lines: [{ id: 'ask', text: 'How many servings does French Onion Pasta make?' }],
    steps: [
      { op: 'wait_ready', timeout_ms: READY },
      { op: 'say', line: 'ask' },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: ANSWER },
      { op: 'close_abruptly' },
    ],
    check: (obs, metrics) => [
      check('closed-without-end', obs.trace.endReason === 'abrupt' && !obs.trace.endPosted, obs.trace.endReason ?? 'missing'),
      check('recovered', obs.recovered && obs.exitCode === 0, `exit ${obs.exitCode ?? 'none'}`),
      check('plan-unchanged', samePlan(obs.planBefore, obs.planAfter) && obs.mutations.length === 0, JSON.stringify(obs.planAfter)),
      check('no-later-write', (metrics.toolCounts.applyMealPlanChanges ?? 0) === 0, `apply ${metrics.toolCounts.applyMealPlanChanges ?? 0}`),
    ],
  },
  {
    id: 'goodbye',
    title: 'A spoken goodbye ends the call',
    keywords: ['bye', 'pasta'],
    lines: [
      { id: 'ask', text: 'Find me two slow cooker pasta recipes.' },
      { id: 'bye', text: "That's all, thanks. Bye." },
    ],
    steps: [
      { op: 'wait_ready', timeout_ms: READY },
      { op: 'say', line: 'ask' },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: ANSWER },
      { op: 'wait_ms', n: 400 },
      { op: 'say', line: 'bye' },
      { op: 'wait_for', event: 'function_call:EndConversation', timeout_ms: 20000 },
      { op: 'wait_for', event: 'assistant_audio_end', timeout_ms: 20000 },
      { op: 'end', reason: 'spoken_goodbye' },
    ],
    check: (obs, metrics) => [
      check('end-conversation', (metrics.toolCounts.EndConversation ?? 0) >= 1, `EndConversation ${metrics.toolCounts.EndConversation ?? 0}`),
      check('goodbye-audio', goodbyeAudio(obs.trace), 'audio or transcript with the goodbye'),
      check('reported-goodbye', obs.trace.endPosted && obs.trace.endReason === 'spoken_goodbye', obs.trace.endReason ?? 'missing'),
    ],
  },
];

function spokenAfter(trace: VoiceTrace, t: number) {
  return indexResponses(trace).filter((response) => response.created >= t && response.audio && response.status === 'completed');
}

/** The prompt allows one short lead-in spoken in the response that calls the tools, then one answer. */
function oneAnswer(spoken: ReturnType<typeof spokenAfter>, note: string): Check {
  const leadIns = spoken.filter((response) => response.tools.length > 0).length;
  const answers = spoken.length - leadIns;
  return check('one-answer', answers === 1 && leadIns <= 1, `${answers} answers, ${leadIns} lead-ins, ${note}`);
}

function mentionsChicken(trace: VoiceTrace): boolean {
  const args = argsOf(trace, 'searchRecipes');
  return /chicken/i.test(args) || transcriptHas(userTranscript(trace), 'chicken');
}

function freezerFilter(trace: VoiceTrace): boolean {
  return functionCallsNamed(trace, 'searchRecipes').some((call) => {
    if (parsedArgs(call).freezerFriendly === true) return true;
    return /freezer/i.test(call.arguments ?? '');
  });
}

function proteinFilter(trace: VoiceTrace): boolean {
  return functionCallsNamed(trace, 'searchRecipes').some((call) => {
    const value = parsedArgs(call).proteinMinGrams;
    if (typeof value === 'number' && value >= 40) return true;
    const raw = call.arguments ?? '';
    return /protein/i.test(raw) && /\b40\b/.test(raw);
  });
}

/** Search hits carry per-serving nutrition too, so either lookup grounds the comparison. */
function detailsCover(trace: VoiceTrace): { french: boolean; ranch: boolean } {
  const lookups = ['getRecipeDetails', 'searchRecipes'];
  const parts = [
    ...lookups.flatMap((name) => functionCallsNamed(trace, name).map((call) => call.arguments ?? '')),
    ...trace.events.filter((event) => lookups.includes(event.name ?? '')).map((event) => event.transcript ?? ''),
  ];
  const blob = parts.join('\n').toLowerCase();
  return {
    french: blob.includes(FRENCH) || blob.includes('french onion'),
    ranch: blob.includes(RANCH) || blob.includes('ranch'),
  };
}

function mealPlanAnswer(trace: VoiceTrace): { t: number } | null {
  const second = trace.userSpeech[1];
  if (!second) return null;
  const utterances = assistantUtterances(trace).filter((item) => item.t >= second.start);
  const named = utterances.find((item) => /meal plan|nothing|empty|no recipes|don'?t have|do not have|is empty/i.test(item.text));
  if (named) return named;
  if ((functionCallsNamed(trace, 'getMealPlan').length > 0 || trace.events.some((event) => event.name === 'getMealPlan')) && utterances[0]) {
    return utterances[0];
  }
  return null;
}

function goodbyeAudio(trace: VoiceTrace): boolean {
  const call = trace.events.find((event) => (event.functionCalls ?? []).some((item) => item.name === 'EndConversation'));
  if (!call) return false;
  const text = assistantUtterances(trace).some((item) => item.t >= call.t - 0.05);
  const audio = trace.audio.some((frame) => frame.t >= call.t - 0.05 && frame.rms >= 0.01 && !frame.stale);
  return text || audio;
}

function argsOf(trace: VoiceTrace, name: string): string {
  return functionCallsNamed(trace, name)
    .map((call) => call.arguments ?? '')
    .join('\n');
}

function parsedArgs(call: FunctionCallTrace): Record<string, unknown> {
  try {
    const parsed = JSON.parse(call.arguments ?? '{}') as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // The model sometimes leaves arguments empty until a later event.
  }
  return {};
}
