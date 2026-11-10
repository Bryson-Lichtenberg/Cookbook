/** Loud inbound frame, about -40 dBFS. Keep in sync with softdevice.py. */
export const AUDIO_ON = 0.01;
/** Quiet frame. Keep in sync with softdevice.py. */
export const AUDIO_OFF = 0.006;
/** Trailing renderer silence that may follow the last word of a clip. */
export const UTTERANCE_END_SLACK_S = 0.75;

export type Check = { name: string; pass: boolean; detail: string };

export function check(name: string, pass: boolean, detail: string): Check {
  return { name, pass, detail: detail.slice(0, 240) };
}

export type FunctionCallTrace = { name: string; callId?: string; arguments?: string };

export type TraceEvent = {
  t: number;
  type: string;
  responseId?: string;
  status?: string;
  itemIds?: string[];
  functionCalls?: FunctionCallTrace[];
  name?: string;
  callId?: string;
  itemType?: string;
  role?: 'user' | 'assistant';
  transcript?: string;
  audio?: boolean;
  usage?: unknown;
  errorCode?: string;
  errorMessage?: string;
};

export type AudioSample = { t: number; rms: number; stale: boolean };

export type UserSpeechSpan = { start: number; end: number; text?: string };

export type VoiceTrace = {
  readyAt: number | null;
  durationMs: number | null;
  endReason: string | null;
  endPosted: boolean;
  endStatus: number | null;
  httpStatus: number | null;
  chime: boolean;
  events: TraceEvent[];
  audio: AudioSample[];
  flushes: number[];
  userSpeech: UserSpeechSpan[];
  marks: { t: number; type: string }[];
  scriptTimeouts: { event: string; t: number }[];
  unexpectedClose: boolean;
  error?: string;
  maxRms?: number;
};

export type PlanEntry = { recipeId: string; scale: number };

export type PlanMutation = { op: string; after: PlanEntry[] };

export type Observation = {
  trace: VoiceTrace;
  planBefore: PlanEntry[];
  planAfter: PlanEntry[];
  groceryCreates: number;
  callLog: string;
  mutations: PlanMutation[];
  exitCode: number | null;
  recovered: boolean;
};

export type VoiceTokenUse = {
  audioInputTokens: number;
  cachedInputTokens: number;
  textInputTokens: number;
  textOutputTokens: number;
  audioOutputTokens: number;
};

export type InterruptionMetrics = {
  speechToServerStartedMs: number | null;
  speechToCancelledMs: number | null;
  speechToClearedMs: number | null;
  speechToSilentMs: number | null;
  staleFrames: number;
};

export type VoiceMetrics = {
  readyMs: number | null;
  speechEndToStoppedMs: number | null;
  stoppedToResponseCreatedMs: number | null;
  responseCreatedToAudioMs: number | null;
  speechEndToAudioMs: number | null;
  interruption: InterruptionMetrics | null;
  responses: number;
  cancelled: number;
  overlaps: number;
  greetings: number;
  narratedToolCalls: number;
  unexpectedTerminations: number;
  toolCounts: Record<string, number>;
  transcriptionHits: { word: string; hit: boolean }[];
  usableAfterInterruption: boolean | null;
  userTurnsCommitted: number;
  responsesWithAudio: number;
  speechStartedCount: number;
  audioBeforeUser: boolean;
};

export type IndexedResponse = {
  id: string;
  created: number;
  done: number | null;
  status: string | null;
  tools: string[];
  audio: boolean;
};

export function emptyUse(): VoiceTokenUse {
  return {
    audioInputTokens: 0,
    cachedInputTokens: 0,
    textInputTokens: 0,
    textOutputTokens: 0,
    audioOutputTokens: 0,
  };
}

export function emptyTrace(): VoiceTrace {
  return {
    readyAt: null,
    durationMs: null,
    endReason: null,
    endPosted: false,
    endStatus: null,
    httpStatus: null,
    chime: false,
    events: [],
    audio: [],
    flushes: [],
    userSpeech: [],
    marks: [],
    scriptTimeouts: [],
    unexpectedClose: false,
  };
}

export function parseTrace(raw: unknown): VoiceTrace {
  const trace = emptyTrace();
  if (!isRecord(raw)) return trace;
  trace.readyAt = numberOrNull(raw.readyAt);
  trace.durationMs = numberOrNull(raw.durationMs);
  trace.endReason = typeof raw.endReason === 'string' ? raw.endReason : null;
  trace.endPosted = raw.endPosted === true;
  trace.endStatus = numberOrNull(raw.endStatus);
  trace.httpStatus = numberOrNull(raw.httpStatus);
  trace.chime = raw.chime === true;
  trace.unexpectedClose = raw.unexpectedClose === true;
  trace.maxRms = numberOrNull(raw.maxRms) ?? undefined;
  if (typeof raw.error === 'string' && raw.error) trace.error = raw.error.slice(0, 400);
  trace.events = Array.isArray(raw.events) ? raw.events.filter(isRecord).map(parseEvent) : [];
  trace.audio = Array.isArray(raw.audio) ? raw.audio.filter(isRecord).map(parseAudio) : [];
  trace.flushes = Array.isArray(raw.flushes) ? raw.flushes.filter((item): item is number => typeof item === 'number') : [];
  trace.userSpeech = Array.isArray(raw.userSpeech) ? raw.userSpeech.filter(isRecord).map(parseSpeech) : [];
  trace.marks = Array.isArray(raw.marks) ? raw.marks.filter(isRecord).flatMap(parseMark) : [];
  trace.scriptTimeouts = Array.isArray(raw.scriptTimeouts) ? raw.scriptTimeouts.filter(isRecord).flatMap(parseTimeout) : [];
  return trace;
}

export function usageFromUnknown(raw: unknown): VoiceTokenUse {
  if (!isRecord(raw)) return emptyUse();
  const input = num(raw.input_tokens);
  const output = num(raw.output_tokens);
  const inputDetails = isRecord(raw.input_token_details) ? raw.input_token_details : {};
  const outputDetails = isRecord(raw.output_token_details) ? raw.output_token_details : {};
  const cached = num(inputDetails.cached_tokens);
  let textIn = num(inputDetails.text_tokens);
  let audioIn = num(inputDetails.audio_tokens);
  let textOut = num(outputDetails.text_tokens);
  let audioOut = num(outputDetails.audio_tokens);
  const split = textIn + audioIn > 0 || textOut + audioOut > 0;
  if (!split) {
    const cachedInput = Math.min(cached, input);
    return {
      audioInputTokens: Math.max(0, input - cachedInput),
      cachedInputTokens: cachedInput,
      textInputTokens: 0,
      textOutputTokens: 0,
      audioOutputTokens: output,
    };
  }
  if (textOut + audioOut === 0 && output > 0) audioOut = output;
  const cachedDetails = isRecord(inputDetails.cached_tokens_details) ? inputDetails.cached_tokens_details : null;
  let cachedText = cachedDetails ? num(cachedDetails.text_tokens) : 0;
  let cachedAudio = cachedDetails ? num(cachedDetails.audio_tokens) : 0;
  if (!cachedDetails && cached > 0) {
    cachedText = Math.min(cached, textIn);
    cachedAudio = Math.min(Math.max(0, cached - cachedText), audioIn);
  }
  return {
    audioInputTokens: Math.max(0, audioIn - cachedAudio),
    cachedInputTokens: cachedText + cachedAudio,
    textInputTokens: Math.max(0, textIn - cachedText),
    textOutputTokens: textOut,
    audioOutputTokens: audioOut,
  };
}

/** Realtime audio and text rates, plus about $0.003 per minute of input transcription. */
export function estimateVoiceUsd(usage: VoiceTokenUse, transcriptionSeconds: number): number {
  const tokens =
    (usage.audioInputTokens * 32 +
      usage.cachedInputTokens * 0.4 +
      usage.textInputTokens * 4 +
      usage.textOutputTokens * 24 +
      usage.audioOutputTokens * 64) /
    1_000_000;
  return tokens + (Math.max(0, transcriptionSeconds) / 60) * 0.003;
}

export function scenarioCost(trace: VoiceTrace): { usd: number; usage: VoiceTokenUse; transcriptionSeconds: number } {
  let usage = emptyUse();
  for (const event of trace.events) {
    if (event.type !== 'response.done' || event.usage === undefined) continue;
    usage = addUse(usage, usageFromUnknown(event.usage));
  }
  const transcriptionSeconds = trace.userSpeech.reduce((sum, span) => sum + Math.max(0, span.end - span.start), 0);
  return { usd: estimateVoiceUsd(usage, transcriptionSeconds), usage, transcriptionSeconds };
}

export function computeMetrics(trace: VoiceTrace, keywords: readonly string[] = []): VoiceMetrics {
  const responses = indexResponses(trace);
  const firstSpeech = trace.userSpeech[0];
  const stopped = firstSpeech ? nextEvent(trace, 'input_audio_buffer.speech_stopped', firstSpeech.start) : null;
  const created = stopped ? nextEvent(trace, 'response.created', stopped.t) : null;
  const firstAudio = created ? firstLoudAt(trace, created.t) : null;
  const speechAudio = firstSpeech ? firstLoudAt(trace, firstSpeech.end - 0.2) : null;
  const userText = userTranscript(trace);
  const cancelledAt = trace.events.find((event) => event.type === 'response.done' && event.status === 'cancelled');
  const laterCompleted =
    cancelledAt !== undefined &&
    trace.events.some((event) => event.type === 'response.done' && event.status === 'completed' && event.t > cancelledAt.t);
  return {
    readyMs: trace.readyAt === null ? null : Math.round(trace.readyAt * 1000),
    speechEndToStoppedMs: firstSpeech && stopped ? deltaMs(firstSpeech.end, stopped.t) : null,
    stoppedToResponseCreatedMs: stopped && created ? deltaMs(stopped.t, created.t) : null,
    responseCreatedToAudioMs: created && firstAudio !== null ? deltaMs(created.t, firstAudio) : null,
    speechEndToAudioMs: firstSpeech && speechAudio !== null ? deltaMs(firstSpeech.end, speechAudio) : null,
    interruption: interruptionMetrics(trace),
    responses: trace.events.filter((event) => event.type === 'response.created').length,
    cancelled: trace.events.filter((event) => event.type === 'response.done' && event.status === 'cancelled').length,
    overlaps: countOverlaps(trace),
    greetings: trace.events.filter((event) => event.type === 'response.created' && event.t < (firstSpeech?.start ?? Number.POSITIVE_INFINITY)).length,
    narratedToolCalls: responses.filter((response) => response.audio && response.tools.length > 0).length,
    unexpectedTerminations: unexpectedTerminations(trace),
    toolCounts: countTools(trace),
    transcriptionHits: keywords.map((word) => ({ word, hit: transcriptHas(userText, word) })),
    usableAfterInterruption: cancelledAt ? laterCompleted : null,
    userTurnsCommitted: userTurnsCommitted(trace),
    responsesWithAudio: responses.filter((response) => response.audio && response.status !== 'cancelled').length,
    speechStartedCount: trace.events.filter((event) => event.type === 'input_audio_buffer.speech_started').length,
    audioBeforeUser: firstSpeech ? assistantAudioBefore(trace, firstSpeech.start) : trace.audio.some((frame) => frame.rms >= AUDIO_ON),
  };
}

export function indexResponses(trace: VoiceTrace): IndexedResponse[] {
  const list: IndexedResponse[] = [];
  const byId = new Map<string, IndexedResponse>();
  let anon = 0;
  for (const event of trace.events) {
    if (event.type === 'response.created') {
      const id = event.responseId || `anon-${anon++}`;
      const response: IndexedResponse = { id, created: event.t, done: null, status: null, tools: [], audio: false };
      list.push(response);
      byId.set(id, response);
    }
    const response = event.responseId ? byId.get(event.responseId) : undefined;
    if (event.type === 'response.done' && response) {
      response.done = event.t;
      response.status = event.status ?? null;
    }
    if (response && event.audio) response.audio = true;
    for (const call of event.functionCalls ?? []) {
      const target = response ?? list.find((item) => item.done === null);
      if (target && !target.tools.includes(call.name)) target.tools.push(call.name);
    }
  }
  // A lead-in keeps playing while silent tool rounds run, so frame timing is only a fallback
  // for traces whose events carry no response id.
  if (list.some((response) => response.audio)) return list;
  for (const frame of trace.audio) {
    if (frame.stale || frame.rms < AUDIO_ON) continue;
    const candidates = list.filter((response) => frame.t >= response.created - 0.05 && (response.done === null || frame.t <= response.done + 1));
    const best = candidates.sort((left, right) => right.created - left.created)[0];
    if (best) best.audio = true;
  }
  return list;
}

export function countTools(trace: VoiceTrace): Record<string, number> {
  const seen = new Set<string>();
  const counts: Record<string, number> = {};
  for (const event of trace.events) {
    for (const call of event.functionCalls ?? []) {
      const key = call.callId || `${event.t}:${call.name}:${call.arguments ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      counts[call.name] = (counts[call.name] ?? 0) + 1;
    }
  }
  return counts;
}

export function functionCallsNamed(trace: VoiceTrace, name: string): FunctionCallTrace[] {
  const seen = new Set<string>();
  const calls: FunctionCallTrace[] = [];
  for (const event of trace.events) {
    for (const call of event.functionCalls ?? []) {
      if (call.name !== name) continue;
      const key = call.callId || `${event.t}:${call.arguments ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      calls.push(call);
    }
  }
  return calls;
}

export function userTurnsCommitted(trace: VoiceTrace): number {
  const committed = trace.events.filter((event) => event.type === 'input_audio_buffer.committed').length;
  if (committed > 0) return committed;
  const items = new Set<string>();
  for (const event of trace.events) {
    if (event.role !== 'user') continue;
    if (event.type !== 'conversation.item.added' && event.type !== 'conversation.item.done') continue;
    items.add(event.itemIds?.[0] ?? `t:${event.t}`);
  }
  return items.size;
}

export function userTranscript(trace: VoiceTrace): string {
  return trace.events
    .filter((event) => event.role === 'user' && event.transcript)
    .map((event) => event.transcript ?? '')
    .join('\n');
}

export function assistantTranscript(trace: VoiceTrace): string {
  return assistantUtterances(trace)
    .map((item) => item.text)
    .join('\n');
}

export function assistantUtterances(trace: VoiceTrace): { t: number; text: string }[] {
  return trace.events.flatMap((event) => {
    if (event.role !== 'assistant' || !event.transcript?.trim()) return [];
    return [{ t: event.t, text: event.transcript.trim() }];
  });
}

export function transcriptHas(text: string, word: string): boolean {
  const hay = fold(text);
  const needle = fold(word);
  if (!needle) return false;
  if (/^\d+$/.test(needle) || needle.length <= 4) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`).test(hay);
  }
  return hay.includes(needle);
}

export function assistantAudioBefore(trace: VoiceTrace, t: number): boolean {
  return trace.audio.some((frame) => frame.t < t && frame.rms >= AUDIO_ON);
}

export function responseBeforeUtteranceEnd(trace: VoiceTrace, slackSeconds = UTTERANCE_END_SLACK_S): boolean {
  const speech = trace.userSpeech[0];
  if (!speech) return false;
  const limit = speech.end - slackSeconds;
  return trace.events.some((event) => event.type === 'response.created' && event.t < limit);
}

export function sessionUsable(trace: VoiceTrace): boolean {
  const completed = trace.events.some((event) => event.type === 'response.done' && event.status === 'completed');
  const fatal = trace.events.some((event) => event.type === 'error') || trace.unexpectedClose;
  return completed && !fatal && trace.httpStatus === 201;
}

export function outputApplied(trace: VoiceTrace, name: string): boolean {
  return trace.events.some((event) => {
    if (event.name !== name || event.itemType !== 'function_call_output' || !event.transcript) return false;
    return /"ok"\s*:\s*true/.test(event.transcript) && /"applied"\s*:\s*true/.test(event.transcript);
  });
}

export function callLogApplied(callLog: string, name: string): boolean {
  return callLog.split('\n').some((line) => line.includes(name) && /"applied"\s*:\s*true/.test(line));
}

export function samePlan(left: readonly PlanEntry[], right: readonly PlanEntry[]): boolean {
  if (left.length !== right.length) return false;
  return left.every(
    (entry, index) => entry.recipeId.toLowerCase() === right[index]?.recipeId.toLowerCase() && entry.scale === right[index]?.scale,
  );
}

export function planIs(entries: readonly PlanEntry[], recipeId: string, scale: number): boolean {
  return (
    entries.length === 1 &&
    entries[0]?.recipeId.toLowerCase() === recipeId.toLowerCase() &&
    entries[0]?.scale === scale
  );
}

export function maxRms(trace: VoiceTrace): number {
  return trace.audio.reduce((peak, frame) => Math.max(peak, frame.rms), trace.maxRms ?? 0);
}

export function mentions12(trace: VoiceTrace, after = 0): boolean {
  return assistantUtterances(trace).some((item) => item.t >= after && /\b12\b/.test(item.text));
}

function interruptionMetrics(trace: VoiceTrace): InterruptionMetrics | null {
  const barge = bargeSpeech(trace);
  if (!barge) return null;
  const started = nextEvent(trace, 'input_audio_buffer.speech_started', barge.start - 0.02);
  const cancelled = nextWhere(trace, barge.start - 0.02, (event) => event.type === 'response.done' && event.status === 'cancelled');
  const cleared = nextEvent(trace, 'output_audio_buffer.cleared', barge.start - 0.02);
  return {
    speechToServerStartedMs: started ? deltaMs(barge.start, started.t) : null,
    speechToCancelledMs: cancelled ? deltaMs(barge.start, cancelled.t) : null,
    speechToClearedMs: cleared ? deltaMs(barge.start, cleared.t) : null,
    speechToSilentMs: silentDelayMs(trace, barge.start),
    staleFrames: trace.audio.filter((frame) => frame.stale).length,
  };
}

function bargeSpeech(trace: VoiceTrace): UserSpeechSpan | null {
  const intervals = loudIntervals(trace);
  for (const speech of trace.userSpeech) {
    const during = intervals.some((interval) => speech.start >= interval.start - 0.05 && speech.start <= interval.end + 0.25);
    if (during) return speech;
  }
  return null;
}

function loudIntervals(trace: VoiceTrace): { start: number; end: number }[] {
  const intervals: { start: number; end: number }[] = [];
  let start: number | null = null;
  let last: number | null = null;
  for (const frame of trace.audio) {
    const loud = frame.rms >= AUDIO_ON && !frame.stale;
    if (loud) {
      if (start === null) start = frame.t;
      last = frame.t;
      continue;
    }
    if (start !== null && last !== null && frame.t - last > 0.35) {
      intervals.push({ start, end: last });
      start = null;
      last = null;
    }
  }
  if (start !== null && last !== null) intervals.push({ start, end: last });
  return intervals;
}

function silentDelayMs(trace: VoiceTrace, after: number): number | null {
  let quietStart: number | null = null;
  for (const frame of trace.audio) {
    if (frame.t < after) continue;
    if (frame.rms < AUDIO_OFF) {
      if (quietStart === null) quietStart = frame.t;
      if (frame.t - quietStart >= 0.2) return deltaMs(after, quietStart);
      continue;
    }
    quietStart = null;
  }
  return null;
}

function countOverlaps(trace: VoiceTrace): number {
  let active = 0;
  let overlaps = 0;
  for (const event of trace.events) {
    if (event.type === 'response.created') {
      if (active > 0) overlaps += 1;
      active += 1;
    } else if (event.type === 'response.done' && active > 0) {
      active -= 1;
    }
  }
  return overlaps;
}

function unexpectedTerminations(trace: VoiceTrace): number {
  const errors = trace.events.filter((event) => event.type === 'error').length;
  const failed = trace.events.filter((event) => event.type === 'response.done' && event.status === 'failed').length;
  return errors + failed + (trace.unexpectedClose ? 1 : 0);
}

function firstLoudAt(trace: VoiceTrace, after: number): number | null {
  for (const frame of trace.audio) {
    if (frame.t >= after && frame.rms >= AUDIO_ON && !frame.stale) return frame.t;
  }
  return null;
}

function nextEvent(trace: VoiceTrace, type: string, after: number): TraceEvent | null {
  return trace.events.find((event) => event.type === type && event.t >= after) ?? null;
}

function nextWhere(trace: VoiceTrace, after: number, pred: (event: TraceEvent) => boolean): TraceEvent | null {
  return trace.events.find((event) => event.t >= after && pred(event)) ?? null;
}

function deltaMs(start: number, end: number): number {
  return Math.round((end - start) * 1000);
}

function addUse(left: VoiceTokenUse, right: VoiceTokenUse): VoiceTokenUse {
  return {
    audioInputTokens: left.audioInputTokens + right.audioInputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    textInputTokens: left.textInputTokens + right.textInputTokens,
    textOutputTokens: left.textOutputTokens + right.textOutputTokens,
    audioOutputTokens: left.audioOutputTokens + right.audioOutputTokens,
  };
}

function fold(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9'\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseEvent(raw: Record<string, unknown>): TraceEvent {
  const event: TraceEvent = {
    t: num(raw.t),
    type: typeof raw.type === 'string' ? raw.type : 'unknown',
  };
  if (typeof raw.responseId === 'string') event.responseId = raw.responseId;
  if (typeof raw.status === 'string') event.status = raw.status;
  if (Array.isArray(raw.itemIds)) event.itemIds = raw.itemIds.filter((item): item is string => typeof item === 'string');
  if (Array.isArray(raw.functionCalls)) {
    event.functionCalls = raw.functionCalls.filter(isRecord).map((call) => ({
      name: typeof call.name === 'string' ? call.name : '',
      ...(typeof call.callId === 'string' ? { callId: call.callId } : {}),
      ...(typeof call.arguments === 'string' ? { arguments: call.arguments } : {}),
    }));
  }
  if (typeof raw.name === 'string') event.name = raw.name;
  if (typeof raw.callId === 'string') event.callId = raw.callId;
  if (typeof raw.itemType === 'string') event.itemType = raw.itemType;
  if (raw.role === 'user' || raw.role === 'assistant') event.role = raw.role;
  if (typeof raw.transcript === 'string') event.transcript = raw.transcript;
  if (raw.audio === true) event.audio = true;
  if (raw.usage !== undefined) event.usage = raw.usage;
  if (typeof raw.errorCode === 'string') event.errorCode = raw.errorCode;
  if (typeof raw.errorMessage === 'string') event.errorMessage = raw.errorMessage;
  return event;
}

function parseAudio(raw: Record<string, unknown>): AudioSample {
  return { t: num(raw.t), rms: num(raw.rms), stale: raw.stale === true };
}

function parseSpeech(raw: Record<string, unknown>): UserSpeechSpan {
  return {
    start: num(raw.start),
    end: num(raw.end),
    ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
  };
}

function parseMark(raw: Record<string, unknown>): { t: number; type: string }[] {
  if (typeof raw.type !== 'string') return [];
  return [{ t: num(raw.t), type: raw.type }];
}

function parseTimeout(raw: Record<string, unknown>): { event: string; t: number }[] {
  if (typeof raw.event !== 'string') return [];
  return [{ event: raw.event, t: num(raw.t) }];
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
