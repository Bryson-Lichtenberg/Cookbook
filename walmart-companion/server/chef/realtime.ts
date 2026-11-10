import type { CallTrace } from './callLog.ts';
import { createCallLifecycle, type CallLifecycle, type LifecycleEffect } from './lifecycle.ts';
import type { ChefSession } from './session.ts';
import { hangupRealtimeCall, sidebandUrl } from './signaling.ts';
import { MUTATION_TOOL_NAMES, type ChefRuntime } from './tools.ts';
import { answerFunctionCalls, completedFunctionCalls, deviceToolOutput } from './turn.ts';
import { toolErr, type ToolResult } from './types.ts';

export type ChefSocketEvent = { data?: unknown; code?: number };

export type ChefSocket = {
  send: (data: string) => void;
  close: () => void;
  addEventListener: (type: 'open' | 'message' | 'error' | 'close', listener: (event: ChefSocketEvent) => void) => void;
};

export type ChefSocketFactory = (url: string, headers: Record<string, string>) => ChefSocket;

export function nodeChefSocket(url: string, headers: Record<string, string>): ChefSocket {
  const Socket = WebSocket as unknown as new (
    url: string,
    options?: { headers?: Record<string, string> },
  ) => ChefSocket;
  return new Socket(url, { headers });
}

export type ToolBatchEntry = { name: string; result: ToolResult };

export type Sideband = {
  configured: Promise<void>;
  /** Expected end. Writes call_summary once and does not reconnect. */
  finish: (reason: string) => void;
  close: () => void;
};

const TRANSCRIPT_WAIT_MS = 4_000;
const SETTLE_MS = 700;
const MAX_WAIT_MS = 20_000;
const RECONNECT_MS = 5_000;

export function attachChefSideband(options: {
  callId: string;
  apiKey: string;
  session: Record<string, unknown>;
  runtime: ChefRuntime;
  chefSession: ChefSession;
  trace: CallTrace;
  socketFactory: ChefSocketFactory;
  log: (line: string) => void;
  onClose?: () => void;
  /** Results of the Chef tools one model response called, in call order. Must not throw. */
  onToolResults?: (batch: readonly ToolBatchEntry[]) => void;
  fetchImpl?: typeof fetch;
  logTranscripts?: boolean;
  transcriptWaitMs?: number;
  settleMs?: number;
  maxWaitMs?: number;
  reconnectTimeoutMs?: number;
  configureTimeoutMs?: number;
}): Sideband {
  const fetchImpl = options.fetchImpl ?? fetch;
  const transcriptWaitMs = options.transcriptWaitMs ?? TRANSCRIPT_WAIT_MS;
  const settleMs = options.settleMs ?? SETTLE_MS;
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS;
  const reconnectTimeoutMs = options.reconnectTimeoutMs ?? RECONNECT_MS;
  const headers = { Authorization: `Bearer ${options.apiKey}` };
  const url = sidebandUrl(options.callId);
  const life = createCallLifecycle();
  const seen = new Set<string>();
  const waiters = new Set<() => void>();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  let tail: Promise<void> = Promise.resolve();
  let current = options.socketFactory(url, headers);
  let generation = 0;
  let socketOpen = false;
  let ended = false;
  let expected = false;
  let settled = false;
  let notified = false;
  let reconnectUsed = false;
  let dropping = false;
  let mode: 'live' | 'reconnecting' = 'live';
  let toolCount = 0;
  let toolErrors = 0;
  let continuationsSkipped = 0;
  let resolveConfigured: () => void = () => undefined;
  let rejectConfigured: (err: Error) => void = () => undefined;
  const configured = new Promise<void>((resolve, reject) => {
    resolveConfigured = resolve;
    rejectConfigured = reject;
  });
  const configureTimer = setTimeout(() => fail(new Error('sideband configure timeout')), options.configureTimeoutMs ?? 8_000);

  function fail(err: Error): void {
    if (settled) return;
    settled = true;
    expected = true;
    clearTimeout(configureTimer);
    rejectConfigured(err);
  }

  function succeed(): void {
    if (settled) return;
    settled = true;
    clearTimeout(configureTimer);
    options.trace.event('sideband_configured', {});
    resolveConfigured();
  }

  function notifyClosed(): void {
    if (notified) return;
    notified = true;
    options.onClose?.();
  }

  function pulse(): void {
    for (const waiter of [...waiters]) waiter();
  }

  function clearTimers(): void {
    clearTimeout(configureTimer);
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
  }

  function waitForChange(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(finishWait, Math.max(1, ms));
      pendingTimers.add(timer);
      waiters.add(finishWait);
      function finishWait(): void {
        if (done) return;
        done = true;
        clearTimeout(timer);
        pendingTimers.delete(timer);
        waiters.delete(finishWait);
        resolve();
      }
    });
  }

  function send(payload: unknown): void {
    if (ended || !socketOpen) return;
    try {
      current.send(JSON.stringify(payload));
    } catch {
      socketOpen = false;
    }
  }

  function enqueue(task: () => Promise<void>): void {
    tail = tail.then(task).then(
      () => undefined,
      () => undefined,
    );
  }

  function closed(): boolean {
    return ended || !socketOpen;
  }

  function writeSummary(endReason: string): void {
    options.trace.summarize({
      durationMs: options.trace.elapsed(),
      endReason,
      userTurns: life.userTurns,
      responses: life.responsesCreated,
      cancelled: life.cancelled,
      overlaps: life.overlaps,
      tools: toolCount,
      toolErrors,
      realtimeErrors: life.realtimeErrors,
      continuationsSkipped,
    });
  }

  function finish(reason: string): void {
    if (ended) return;
    expected = true;
    ended = true;
    socketOpen = false;
    pulse();
    clearTimers();
    writeSummary(reason);
    fail(new Error('sideband closed'));
    try {
      current.close();
    } catch {
      // Already closed.
    }
    notifyClosed();
  }

  async function lost(reason: string): Promise<void> {
    if (ended) return;
    expected = true;
    ended = true;
    socketOpen = false;
    mode = 'live';
    pulse();
    clearTimers();
    options.trace.event('hangup', { reason });
    writeSummary(reason);
    fail(new Error('sideband closed'));
    try {
      await hangupRealtimeCall(options.apiKey, options.callId, fetchImpl);
    } catch {
      // The board still hears the socket drop. A leftover call expires on its own.
    }
    try {
      current.close();
    } catch {
      // Already closed.
    }
    notifyClosed();
  }

  function onSocketFailure(code: number): void {
    if (expected || ended || dropping) return;
    if (!settled) {
      fail(new Error('sideband closed'));
      return;
    }
    if (mode === 'reconnecting') {
      mode = 'live';
      options.trace.event('sideband_reconnect', { ok: false });
      void lost('reconnect_failed');
      return;
    }
    dropping = true;
    socketOpen = false;
    options.trace.event('sideband_closed', { code, expected: false });
    if (!reconnectUsed) {
      reconnectUsed = true;
      beginReconnect();
      return;
    }
    void lost('sideband_closed');
  }

  function beginReconnect(): void {
    mode = 'reconnecting';
    const previous = current;
    const next = options.socketFactory(url, headers);
    if (previous !== next) {
      try {
        previous.close();
      } catch {
        // Already closed.
      }
    }
    current = next;
    const gen = ++generation;
    let opened = false;
    const timer = setTimeout(() => {
      if (!opened) failReconnect();
    }, reconnectTimeoutMs);
    pendingTimers.add(timer);

    next.addEventListener('open', () => {
      if (gen !== generation || ended || opened) return;
      opened = true;
      clearTimeout(timer);
      pendingTimers.delete(timer);
      mode = 'live';
      dropping = false;
      socketOpen = true;
      options.trace.event('sideband_reconnect', { ok: true });
      pulse();
    });
    next.addEventListener('message', (event) => {
      if (gen !== generation || ended) return;
      onMessage(event);
    });
    next.addEventListener('error', () => {
      if (gen !== generation || ended) return;
      if (!opened) failReconnect();
      else onSocketFailure(1006);
    });
    next.addEventListener('close', (event) => {
      if (gen !== generation || ended || expected) return;
      if (!opened) failReconnect();
      else onSocketFailure(closeCode(event));
    });

    function failReconnect(): void {
      if (ended || mode !== 'reconnecting') return;
      opened = true;
      clearTimeout(timer);
      pendingTimers.delete(timer);
      mode = 'live';
      options.trace.event('sideband_reconnect', { ok: false });
      void lost('reconnect_failed');
    }
  }

  function bind(socket: ChefSocket): void {
    const gen = ++generation;
    socket.addEventListener('open', () => {
      if (gen !== generation || ended) return;
      socketOpen = true;
      options.trace.event('sideband_open', {});
      send({ type: 'session.update', session: options.session });
    });
    socket.addEventListener('message', (event) => {
      if (gen !== generation || ended) return;
      onMessage(event);
    });
    socket.addEventListener('error', () => {
      if (gen !== generation || ended) return;
      if (!settled) fail(new Error('sideband error'));
      else onSocketFailure(1006);
    });
    socket.addEventListener('close', (event) => {
      if (gen !== generation || ended || expected) return;
      if (!settled) fail(new Error('sideband closed'));
      else onSocketFailure(closeCode(event));
    });
  }

  function onMessage(event: ChefSocketEvent): void {
    const parsed = parseEvent(event.data);
    if (!parsed) return;
    const type = typeof parsed.type === 'string' ? parsed.type : '';
    if (type === 'session.updated') succeed();
    for (const effect of life.push(parsed, Date.now())) {
      if (effect.kind === 'assistant') noteAssistant(effect, parsed);
      else applyEffect(effect);
    }
    if (type === 'error' && !settled) fail(new Error('sideband rejected the session'));
    pulse();
  }

  function noteAssistant(effect: Extract<LifecycleEffect, { kind: 'assistant' }>, event: Record<string, unknown>): void {
    options.runtime.noteAssistantReply(options.chefSession, {
      status: effect.status,
      spoke: effect.spoke,
      calledTools: effect.calledTools,
    });
    const names = effect.toolNames.join(',').slice(0, 120);
    options.trace.event('response_done', {
      status: effect.status,
      ...(effect.reason ? { reason: effect.reason } : {}),
      spoke: effect.spoke,
      ...(names ? { tools: names } : {}),
    });
    if (!effect.calledTools) return;
    const snapshot = life.responsesCreated;
    const calls = completedFunctionCalls(event);
    const batch: ToolBatchEntry[] = [];
    enqueue(() =>
      answerFunctionCalls({
        calls,
        seen,
        execute: async (name, args) => {
          const result = await options.runtime.execute(options.chefSession, name, args);
          batch.push({ name, result });
          return result;
        },
        onBatchDone: () => {
          if (batch.length === 0 || !options.onToolResults) return;
          try {
            options.onToolResults(batch);
          } catch {
            // The screen is optional. A display fault must not reach the voice path.
          }
        },
        send,
        closed,
        followUp: { type: 'response.create' },
        log: options.log,
        deviceOutput: deviceToolOutput,
        beforeExecute: (call) => waitForTranscripts(call.name),
        decideFollowUp: () => chooseContinuation(snapshot),
        onToolStart: (call) => options.trace.event('tool_start', { name: call.name }),
        onToolDone: (call, outcome) => {
          toolCount += 1;
          if (!outcome.ok) toolErrors += 1;
          options.trace.event('tool_done', {
            name: call.name,
            toolMs: outcome.ms,
            ok: outcome.ok,
            ...(outcome.error ? { error: outcome.error } : {}),
          });
        },
      }),
    );
  }

  function applyEffect(effect: Exclude<LifecycleEffect, { kind: 'assistant' }>): void {
    if (effect.kind === 'speech_started') {
      options.trace.event('speech_started', {});
      return;
    }
    if (effect.kind === 'speech_stopped') {
      options.trace.event('speech_stopped', { speechMs: effect.speechMs });
      return;
    }
    if (effect.kind === 'reserve') {
      // The confirmation seq is taken when audio is committed, before the transcript exists.
      life.assignSeq(effect.itemId, options.runtime.reserveTurn(options.chefSession));
      options.trace.event('committed', {});
      return;
    }
    if (effect.kind === 'user') {
      options.runtime.noteUserTurn(options.chefSession, effect.note.text, {
        ...(effect.note.seq !== undefined ? { seq: effect.note.seq } : {}),
        ...(effect.note.uncertain ? { uncertain: true } : {}),
      });
      if (effect.note.failed) {
        options.trace.event('transcript_failed', { uncertain: true });
        return;
      }
      options.trace.event('transcript', {
        words: effect.note.words,
        chars: effect.note.chars,
        uncertain: effect.note.uncertain,
        ...(effect.note.minProb !== undefined ? { minProb: roundProb(effect.note.minProb) } : {}),
        ...(options.logTranscripts ? { text: effect.note.text } : {}),
      });
      return;
    }
    if (effect.kind === 'duplicate') return;
    if (effect.kind === 'response_created') {
      options.trace.event('response_created', {
        overlap: effect.overlap,
        ...(effect.sinceSpeechStopMs !== undefined ? { sinceSpeechStopMs: effect.sinceSpeechStopMs } : {}),
      });
      return;
    }
    if (effect.kind === 'first_audio') {
      options.trace.event('first_audio', { audioMs: effect.audioMs });
      return;
    }
    options.trace.event('realtime_error', { code: effect.code, type: effect.errorType });
  }

  /** A write waits for speech in progress and for every committed transcript, so a late "wait, no" can revoke it. */
  async function waitForTranscripts(name: string): Promise<ToolResult | void> {
    if (!MUTATION_TOOL_NAMES.has(name)) return;
    const started = Date.now();
    const unsettled = () => life.pending > 0 || life.userSpeaking;
    while (unsettled() && !ended && Date.now() - started < transcriptWaitMs) {
      await waitForChange(Math.max(1, Math.min(50, transcriptWaitMs - (Date.now() - started))));
    }
    const timedOut = unsettled();
    options.trace.event('transcript_wait', {
      waitMs: Math.max(0, Date.now() - started),
      timedOut,
      ...(timedOut && life.userSpeaking ? { speaking: true } : {}),
    });
    if (!timedOut) return;
    return toolErr(
      'not_confirmed',
      'Nothing was changed because the user was still speaking or their last words were not heard clearly. Listen to them, then ask again before applying.',
    );
  }

  async function chooseContinuation(snapshot: number): Promise<boolean> {
    const started = Date.now();
    let action: 'sent' | 'superseded' | 'gave_up' = 'sent';
    if (ended || !socketOpen) action = 'gave_up';
    else if (life.responsesCreated > snapshot) action = 'superseded';
    else if (life.userSpeaking || life.activeResponseId) action = await holdForQuiet(life, snapshot, started);
    if (
      action === 'sent' &&
      (ended || !socketOpen || life.userSpeaking || life.activeResponseId || life.responsesCreated > snapshot)
    ) {
      action = life.responsesCreated > snapshot || life.activeResponseId ? 'superseded' : 'gave_up';
    }
    options.trace.event('continuation', { action, waitMs: Math.max(0, Date.now() - started) });
    if (action !== 'sent') continuationsSkipped += 1;
    // A response.create while another response is active makes the model talk over itself.
    return action === 'sent' && !life.activeResponseId && socketOpen && !ended;
  }

  async function holdForQuiet(
    state: CallLifecycle,
    snapshot: number,
    started: number,
  ): Promise<'sent' | 'superseded' | 'gave_up'> {
    let quietSince: number | null = null;
    while (!ended) {
      if (!socketOpen) return 'gave_up';
      if (state.responsesCreated > snapshot) return 'superseded';
      const elapsed = Date.now() - started;
      if (elapsed >= maxWaitMs) return 'gave_up';
      const quiet = !state.userSpeaking && !state.activeResponseId;
      if (quiet) {
        if (quietSince === null) quietSince = Date.now();
        if (Date.now() - quietSince >= settleMs) return 'sent';
        await waitForChange(Math.max(1, Math.min(settleMs - (Date.now() - quietSince), maxWaitMs - elapsed)));
        continue;
      }
      quietSince = null;
      await waitForChange(Math.max(1, maxWaitMs - elapsed));
    }
    return 'gave_up';
  }

  bind(current);

  return {
    configured,
    finish,
    close: () => finish('closed'),
  };
}

function roundProb(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function closeCode(event: ChefSocketEvent): number {
  return typeof event.code === 'number' && Number.isFinite(event.code) ? event.code : 1005;
}

function parseEvent(data: unknown): Record<string, unknown> | null {
  const text = eventText(data);
  if (!text || text.length > 1_000_000) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function eventText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
