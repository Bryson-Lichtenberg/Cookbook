import { assistantText, completedFunctionCalls } from './turn.ts';

const MIN_TOKEN_PROB = 0.35;
const MEAN_TOKEN_PROB = 0.6;
/** A transcript that never arrives must not block every later write in the call. */
const PENDING_EXPIRY_MS = 15_000;

const AUDIO_EVENTS = new Set([
  'output_audio_buffer.started',
  'response.output_audio.delta',
  'response.output_audio_transcript.delta',
]);

export type TranscriptConfidence = { uncertain: boolean; minProb?: number };

/**
 * probability = exp(logprob). Absent logprobs are not uncertain.
 * Uncertain when the worst token is below 0.35 or the mean is below 0.6.
 */
export function transcriptUncertainty(logprobs: unknown): TranscriptConfidence {
  if (!Array.isArray(logprobs)) return { uncertain: false };
  const probs: number[] = [];
  for (const entry of logprobs) {
    if (!isRecord(entry) || typeof entry.logprob !== 'number' || !Number.isFinite(entry.logprob)) continue;
    probs.push(Math.exp(entry.logprob));
  }
  if (probs.length === 0) return { uncertain: false };
  const minProb = Math.min(...probs);
  const mean = probs.reduce((sum, prob) => sum + prob, 0) / probs.length;
  return { uncertain: minProb < MIN_TOKEN_PROB || mean < MEAN_TOKEN_PROB, minProb };
}

export type UserNote = {
  itemId: string;
  text: string;
  seq?: number;
  uncertain: boolean;
  minProb?: number;
  words: number;
  chars: number;
  failed: boolean;
};

export type LifecycleEffect =
  | { kind: 'speech_started' }
  | { kind: 'speech_stopped'; speechMs: number }
  | { kind: 'reserve'; itemId: string }
  | { kind: 'user'; note: UserNote }
  | {
      kind: 'assistant';
      status: string;
      spoke: boolean;
      calledTools: boolean;
      reason: string;
      toolNames: string[];
    }
  | { kind: 'duplicate' }
  | { kind: 'response_created'; id: string; overlap: boolean; sinceSpeechStopMs?: number }
  | { kind: 'first_audio'; responseId: string; audioMs: number }
  | { kind: 'realtime_error'; code: string; errorType: string };

export type CallLifecycle = {
  readonly userSpeaking: boolean;
  readonly activeResponseId: string | null;
  readonly responsesCreated: number;
  readonly overlaps: number;
  readonly pending: number;
  readonly userTurns: number;
  readonly cancelled: number;
  readonly realtimeErrors: number;
  push(event: Record<string, unknown>, now: number): LifecycleEffect[];
  /** Store the seq taken at input_audio_buffer.committed. Call before the next event. */
  assignSeq(itemId: string, seq: number): void;
};

export function createCallLifecycle(): CallLifecycle {
  let userSpeaking = false;
  let speechStartedAt: number | null = null;
  let lastSpeechStopAt: number | null = null;
  let activeResponseId: string | null = null;
  let responsesCreated = 0;
  let overlaps = 0;
  let userTurns = 0;
  let cancelled = 0;
  let realtimeErrors = 0;
  const pending = new Map<string, number>();
  const reserved = new Set<string>();
  const reservedAt = new Map<string, number>();
  const noted = new Set<string>();
  const handledResponses = new Set<string>();
  const createdAt = new Map<string, number>();
  const heardAudio = new Set<string>();

  function assignSeq(itemId: string, seq: number): void {
    if (!itemId || noted.has(itemId)) return;
    pending.set(itemId, seq);
  }

  function push(event: Record<string, unknown>, now: number): LifecycleEffect[] {
    return [...expireTranscripts(now), ...handle(event, now)];
  }

  /** An unheard turn still answered whatever came before it, so it counts as an uncertain turn. */
  function expireTranscripts(now: number): LifecycleEffect[] {
    const effects: LifecycleEffect[] = [];
    for (const [itemId, at] of reservedAt) {
      if (now - at < PENDING_EXPIRY_MS) continue;
      const seq = pending.get(itemId);
      reservedAt.delete(itemId);
      pending.delete(itemId);
      noted.add(itemId);
      userTurns += 1;
      effects.push({
        kind: 'user',
        note: { itemId, text: '', ...(seq !== undefined ? { seq } : {}), uncertain: true, words: 0, chars: 0, failed: true },
      });
    }
    return effects;
  }

  function handle(event: Record<string, unknown>, now: number): LifecycleEffect[] {
    const type = typeof event.type === 'string' ? event.type : '';
    if (type === 'input_audio_buffer.speech_started') {
      if (!userSpeaking) speechStartedAt = now;
      userSpeaking = true;
      return [{ kind: 'speech_started' }];
    }
    if (type === 'input_audio_buffer.speech_stopped') {
      const speechMs = speechStartedAt === null ? 0 : Math.max(0, now - speechStartedAt);
      userSpeaking = false;
      speechStartedAt = null;
      lastSpeechStopAt = now;
      return [{ kind: 'speech_stopped', speechMs }];
    }
    if (type === 'input_audio_buffer.committed') {
      const itemId = typeof event.item_id === 'string' ? event.item_id : '';
      if (!itemId || reserved.has(itemId) || noted.has(itemId)) return [];
      reserved.add(itemId);
      reservedAt.set(itemId, now);
      return [{ kind: 'reserve', itemId }];
    }
    if (type === 'conversation.item.input_audio_transcription.completed') {
      return noteTranscript(event, false);
    }
    if (type === 'conversation.item.input_audio_transcription.failed') {
      return noteTranscript(event, true);
    }
    if (type === 'conversation.item.added' || type === 'conversation.item.done') {
      return noteTextItem(event);
    }
    if (type === 'response.created') return responseCreated(event, now);
    if (type === 'response.done') return responseDone(event);
    if (AUDIO_EVENTS.has(type)) return firstAudio(event, now);
    if (type === 'error') return realtimeError(event);
    return [];
  }

  function noteTranscript(event: Record<string, unknown>, failed: boolean): LifecycleEffect[] {
    const itemId = typeof event.item_id === 'string' && event.item_id ? event.item_id : '';
    if (!itemId || noted.has(itemId)) {
      if (itemId) pending.delete(itemId);
      return [];
    }
    noted.add(itemId);
    const seq = pending.get(itemId);
    pending.delete(itemId);
    reservedAt.delete(itemId);
    userTurns += 1;
    const text = failed ? '' : typeof event.transcript === 'string' ? event.transcript.trim() : '';
    const confidence = failed ? { uncertain: true } : transcriptUncertainty(event.logprobs);
    return [
      {
        kind: 'user',
        note: {
          itemId,
          text,
          ...(seq !== undefined ? { seq } : {}),
          uncertain: confidence.uncertain,
          ...(confidence.minProb !== undefined ? { minProb: confidence.minProb } : {}),
          words: wordCount(text),
          chars: text.length,
          failed,
        },
      },
    ];
  }

  function noteTextItem(event: Record<string, unknown>): LifecycleEffect[] {
    if (!isRecord(event.item) || event.item.role !== 'user') return [];
    const text = textFromItem(event.item);
    if (text === null) return [];
    const itemId = typeof event.item.id === 'string' && event.item.id ? event.item.id : `text:${text}`;
    if (noted.has(itemId)) return [];
    noted.add(itemId);
    userTurns += 1;
    return [
      {
        kind: 'user',
        note: {
          itemId,
          text,
          uncertain: false,
          words: wordCount(text),
          chars: text.length,
          failed: false,
        },
      },
    ];
  }

  function responseCreated(event: Record<string, unknown>, now: number): LifecycleEffect[] {
    responsesCreated += 1;
    const overlap = activeResponseId !== null;
    if (overlap) overlaps += 1;
    const id = responseIdOf(event) || `anon-${responsesCreated}`;
    activeResponseId = id;
    createdAt.set(id, now);
    const sinceSpeechStopMs = lastSpeechStopAt === null ? undefined : Math.max(0, now - lastSpeechStopAt);
    return [
      {
        kind: 'response_created',
        id,
        overlap,
        ...(sinceSpeechStopMs !== undefined ? { sinceSpeechStopMs } : {}),
      },
    ];
  }

  function responseDone(event: Record<string, unknown>): LifecycleEffect[] {
    const id = responseIdentity(event);
    if (handledResponses.has(id)) return [{ kind: 'duplicate' }];
    handledResponses.add(id);
    const response = isRecord(event.response) ? event.response : {};
    const status = typeof response.status === 'string' && response.status ? response.status : 'completed';
    const rid = typeof response.id === 'string' ? response.id : '';
    if (rid && activeResponseId === rid) activeResponseId = null;
    if (status === 'cancelled') cancelled += 1;
    const calls = completedFunctionCalls(event);
    const spoke = assistantText(event).length > 0;
    return [
      {
        kind: 'assistant',
        status,
        spoke,
        calledTools: calls.length > 0,
        reason: clip(responseReason(response)),
        toolNames: toolNames(response),
      },
    ];
  }

  function firstAudio(event: Record<string, unknown>, now: number): LifecycleEffect[] {
    const id = responseIdOf(event) || activeResponseId || '';
    if (!id || heardAudio.has(id)) return [];
    heardAudio.add(id);
    const created = createdAt.get(id);
    const audioMs = created === undefined ? 0 : Math.max(0, now - created);
    return [{ kind: 'first_audio', responseId: id, audioMs }];
  }

  function realtimeError(event: Record<string, unknown>): LifecycleEffect[] {
    realtimeErrors += 1;
    const error = isRecord(event.error) ? event.error : {};
    const code = typeof error.code === 'string' && error.code ? clip(error.code) : 'unknown';
    const errorType = typeof error.type === 'string' && error.type ? clip(error.type) : 'error';
    return [{ kind: 'realtime_error', code, errorType }];
  }

  return {
    get userSpeaking() {
      return userSpeaking;
    },
    get activeResponseId() {
      return activeResponseId;
    },
    get responsesCreated() {
      return responsesCreated;
    },
    get overlaps() {
      return overlaps;
    },
    get pending() {
      return pending.size;
    },
    get userTurns() {
      return userTurns;
    },
    get cancelled() {
      return cancelled;
    },
    get realtimeErrors() {
      return realtimeErrors;
    },
    push,
    assignSeq,
  };
}

function textFromItem(item: Record<string, unknown>): string | null {
  if (!Array.isArray(item.content)) return null;
  const parts: string[] = [];
  let sawText = false;
  for (const part of item.content) {
    if (!isRecord(part)) continue;
    const kind = typeof part.type === 'string' ? part.type : '';
    if (kind === 'input_audio' || kind === 'audio') return null;
    if (kind !== 'input_text') continue;
    sawText = true;
    if (typeof part.text === 'string' && part.text.trim()) parts.push(part.text.trim());
  }
  if (!sawText) return null;
  return parts.join(' ').trim();
}

function responseIdOf(event: Record<string, unknown>): string {
  if (isRecord(event.response) && typeof event.response.id === 'string') return event.response.id;
  if (typeof event.response_id === 'string') return event.response_id;
  return '';
}

function responseIdentity(event: Record<string, unknown>): string {
  const response = isRecord(event.response) ? event.response : {};
  if (typeof response.id === 'string' && response.id) return `id:${response.id}`;
  const status = typeof response.status === 'string' ? response.status : '';
  return `anon:${status}:${rawCallIds(response)}:${assistantText(event).slice(0, 80)}`;
}

function rawCallIds(response: Record<string, unknown>): string {
  if (!Array.isArray(response.output)) return '';
  const ids: string[] = [];
  for (const item of response.output) {
    if (isRecord(item) && item.type === 'function_call' && typeof item.call_id === 'string') ids.push(item.call_id);
  }
  return ids.join(',');
}

function toolNames(response: Record<string, unknown>): string[] {
  if (!Array.isArray(response.output)) return [];
  const names: string[] = [];
  for (const item of response.output) {
    if (isRecord(item) && item.type === 'function_call' && typeof item.name === 'string' && item.name) names.push(item.name);
  }
  return names;
}

function responseReason(response: Record<string, unknown>): string {
  if (!isRecord(response.status_details)) return '';
  const details = response.status_details;
  if (typeof details.reason === 'string') return details.reason;
  if (isRecord(details.error) && typeof details.error.code === 'string') return details.error.code;
  return '';
}

function wordCount(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function clip(value: string): string {
  return value.replace(/[^\w.:-]+/g, '_').slice(0, 48);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
