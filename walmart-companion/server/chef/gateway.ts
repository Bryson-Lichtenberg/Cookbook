import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MealPlanService } from '../mealPlan.ts';
import type { RecipeIndex } from '../recipes.ts';
import { clientAddress } from '../auth.ts';
import { SECURITY_HEADERS, sendEmpty, sendJson } from '../headers.ts';
import { createCallLog, type CallTrace, type LogFields } from './callLog.ts';
import { createCardService, type CardRequest, type PreparedCard } from './cardImage.ts';
import { createDeviceGuard } from './deviceAuth.ts';
import { createDisplayRegistry, type DisplaySnapshot, type DisplaySummary } from './displayState.ts';
import { CHEF_INSTRUCTIONS } from './prompts.ts';
import { attachChefSideband, nodeChefSocket, type ChefSocketFactory, type Sideband, type ToolBatchEntry } from './realtime.ts';
import { createRealtimeCall, hangupRealtimeCall } from './signaling.ts';
import { createChefRuntime, SESSION_TOOL_DEFINITIONS } from './tools.ts';

const SDP_MAX = 20_000;
const END_MAX = 2_048;
const MAX_CALLS = 4;
const MODELS = new Set(['gpt-realtime-2', 'gpt-realtime-2.1']);
const SESSION_RE = /^[A-Za-z0-9-]{8,32}$/;
const BOOT_RE = /^[a-z0-9_]{1,24}$/;
const PREV_RE = /^[A-Za-z0-9_-]{1,80}$/;
const LAST_EVENT_RE = /^[a-z_.]{1,48}$/;
const ERR_RE = /^[a-z0-9_.]{1,48}$/;
/** Drop this if OpenAI rejects transcription logprobs on the session. */
const TRANSCRIPTION_INCLUDE = ['item.input_audio_transcription.logprobs'];
const END_REASONS = new Set([
  'touch',
  'spoken_goodbye',
  'goodbye_timeout',
  'idle',
  'stale',
  'peer_disconnected',
  'data_channel_closed',
  'connect_failed',
  'connect_timeout',
  'wifi_lost',
  'console_stop',
  'start_failed',
]);

export type ChefSettings = {
  openAiApiKey: string;
  deviceToken: string;
  model: string;
  voice: string;
  eagerness: 'low' | 'medium' | 'high' | 'auto';
  logTranscripts?: boolean;
  fetchImpl?: typeof fetch;
  socketFactory?: ChefSocketFactory;
};

export type ChefGatewayOptions = ChefSettings & {
  recipes: RecipeIndex;
  mealPlan: MealPlanService;
  now?: () => number;
  log?: (line: string) => void;
  redact?: (line: string) => string;
  callLogPath?: string;
  /** Read-only recipe image fetch. Cards fall back when this is omitted. */
  mealie?: {
    fetchRecipeImage: (
      recipeId: string,
      fileName: string,
    ) => Promise<{ contentType: string; contentLength?: number; body: ReadableStream<Uint8Array> | null }>;
  };
  /** Recipe-card lifetime. Defaults to 3 minutes. */
  cardTtlMs?: number;
  cardPrepareTimeoutMs?: number;
  cardPhotoTimeoutMs?: number;
  cardMaxImageBytes?: number;
  /** Test hook. Replaces card preparation so a compose failure can be forced. */
  prepareCard?: (request: CardRequest) => Promise<PreparedCard>;
  readTimeoutMs?: number;
  mutationTimeoutMs?: number;
  transcriptWaitMs?: number;
  settleMs?: number;
  maxWaitMs?: number;
  reconnectTimeoutMs?: number;
};

export type ChefGateway = {
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** Device end report. Authorized, but not counted against the call budget. */
  handleEnd: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** Display poll. Authorized, but not counted against the call budget. */
  handleDisplay: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>;
  /** Recipe card bytes for the session's current sequence. */
  handleDisplayCard: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>;
  closeAll: () => void;
};

type LiveCall = {
  callId: string;
  sid: string;
  sideband: Sideband;
  trace: CallTrace;
};

export function createChefGateway(options: ChefGatewayOptions): ChefGateway {
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => undefined);
  const fetchImpl = options.fetchImpl ?? fetch;
  const guard = createDeviceGuard(options.deviceToken, now);
  const runtime = createChefRuntime({
    recipes: options.recipes,
    mealPlan: options.mealPlan,
    ...(options.readTimeoutMs !== undefined ? { readTimeoutMs: options.readTimeoutMs } : {}),
    ...(options.mutationTimeoutMs !== undefined ? { mutationTimeoutMs: options.mutationTimeoutMs } : {}),
  });
  const socketFactory = options.socketFactory ?? nodeChefSocket;
  const callLog = createCallLog({
    ...(options.callLogPath ? { filePath: options.callLogPath } : {}),
    log,
    redact: options.redact ?? ((line: string) => line),
  });
  const live = new Map<string, LiveCall>();
  const bySid = new Map<string, LiveCall>();
  const summaries = new Map<string, DisplaySummary>();
  const displays = createDisplayRegistry({
    now,
    ...(options.cardTtlMs !== undefined ? { cardTtlMs: options.cardTtlMs } : {}),
    resolveSummary: (recipeId) => summaries.get(recipeId) ?? null,
  });
  const cards = options.prepareCard
    ? { prepare: options.prepareCard }
    : createCardService({
        mealie: options.mealie ?? {
          fetchRecipeImage: async () => {
            throw new Error('fetch');
          },
        },
        ...(options.cardPrepareTimeoutMs !== undefined ? { prepareTimeoutMs: options.cardPrepareTimeoutMs } : {}),
        ...(options.cardPhotoTimeoutMs !== undefined ? { photoTimeoutMs: options.cardPhotoTimeoutMs } : {}),
        ...(options.cardMaxImageBytes !== undefined ? { maxImageBytes: options.cardMaxImageBytes } : {}),
      });
  const cardJobs = new Map<string, Promise<Buffer>>();

  async function refreshSummaries(): Promise<void> {
    try {
      const index = await options.recipes.getIndex();
      summaries.clear();
      for (const recipe of index.recipes) {
        const nutrition = recipe.nutrition
          ? {
              basis: recipe.nutrition.basis,
              ...(recipe.nutrition.calories !== undefined ? { calories: recipe.nutrition.calories } : {}),
              ...(recipe.nutrition.proteinGrams !== undefined ? { proteinGrams: recipe.nutrition.proteinGrams } : {}),
            }
          : undefined;
        summaries.set(recipe.id.toLowerCase(), {
          name: recipe.name,
          ...(recipe.image ? { image: recipe.image } : {}),
          ...(recipe.totalMinutes !== undefined ? { totalMinutes: recipe.totalMinutes } : {}),
          ...(recipe.timeText ? { timeText: recipe.timeText } : {}),
          ...(nutrition ? { nutrition } : {}),
        });
      }
    } catch {
      // Keep the previous snapshot. The tool result still carries the title and nutrition.
    }
  }

  function dropCards(sid: string): void {
    const prefix = `${sid}:`;
    for (const key of [...cardJobs.keys()]) {
      if (key.startsWith(prefix)) cardJobs.delete(key);
    }
  }

  function noteFocus(trace: CallTrace | undefined, snap: DisplaySnapshot): void {
    try {
      trace?.event('display', { mode: snap.mode, sequence: snap.sequence, photo: snap.photo });
    } catch {
      // A log failure must not change what the screen does.
    }
  }

  function cardRequest(snap: DisplaySnapshot): CardRequest | null {
    if (snap.body.mode !== 'recipe') return null;
    const body = snap.body;
    return {
      recipeId: body.recipeId,
      title: body.title,
      hasPhoto: body.hasPhoto,
      ...(snap.imageKey ? { imageKey: snap.imageKey } : {}),
      ...(body.proteinGrams !== undefined ? { proteinGrams: body.proteinGrams } : {}),
      ...(body.calories !== undefined ? { calories: body.calories } : {}),
      ...(body.nutritionBasis ? { nutritionBasis: body.nutritionBasis } : {}),
      ...(body.timeText ? { timeText: body.timeText } : {}),
    };
  }

  function ensureCard(sid: string, trace: CallTrace | undefined, snap: DisplaySnapshot): Promise<Buffer> {
    const key = `${sid}:${snap.sequence}`;
    const existing = cardJobs.get(key);
    if (existing) return existing;
    const request = cardRequest(snap);
    if (!request) return Promise.reject(new Error('compose'));
    const job = cards.prepare(request).then(
      (prepared) => {
        if (prepared.photoFailure) {
          try {
            trace?.event('display', {
              mode: 'recipe',
              sequence: snap.sequence,
              photo: false,
              reason: prepared.photoFailure,
            });
          } catch {
            // Tracing a card failure must not fail the download.
          }
        }
        return prepared.bytes;
      },
      (error: unknown) => {
        try {
          trace?.event('display', { mode: 'recipe', sequence: snap.sequence, photo: false, reason: 'compose' });
        } catch {
          // Tracing a card failure must not hide the compose error.
        }
        throw error;
      },
    );
    cardJobs.set(key, job);
    void job.catch(() => undefined);
    return job;
  }

  function noteTools(sid: string, trace: CallTrace, batch: readonly ToolBatchEntry[]): void {
    const before = displays.get(sid, now());
    if (before?.expired) noteFocus(trace, before);
    displays.observe(sid, batch);
    const after = displays.get(sid, now());
    if (!after) return;
    const changed = !before || before.sequence !== after.sequence || before.mode !== after.mode;
    if (changed) noteFocus(trace, after);
    if (after.mode === 'recipe' && changed) ensureCard(sid, trace, after);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const declared = req.headers['content-length'];
    if (typeof declared === 'string' && /^\d+$/.test(declared) && Number(declared) > SDP_MAX) {
      drain(req);
      sendJson(res, 400, { error: 'bad_request', message: 'SDP offer is too large' });
      return;
    }
    const auth = guard.authorize(clientAddress(req), headerString(req.headers.authorization));
    if (!auth.ok) {
      drain(req);
      sendAuth(res, auth);
      return;
    }
    const offer = await readOffer(req);
    if (!offer.ok) {
      sendJson(res, 400, { error: 'bad_request', message: 'Expected an SDP offer' });
      return;
    }
    const modelHeader = headerString(req.headers['x-chef-model']);
    const model = modelHeader || options.model;
    if (!MODELS.has(model)) {
      sendJson(res, 400, { error: 'bad_request', message: 'Unsupported realtime model' });
      return;
    }
    const budget = guard.recordCall(clientAddress(req));
    if (!budget.ok) {
      sendJson(res, budget.status, authBody(budget), budget.retryAfterSeconds !== undefined ? { 'Retry-After': budget.retryAfterSeconds } : undefined);
      return;
    }
    if (live.size >= MAX_CALLS) {
      sendJson(res, 429, { error: 'rate_limited', message: 'Too many Chef calls. Try again later.', retryAfterSeconds: 5 });
      return;
    }

    const sid = correlationId(headerString(req.headers['x-chef-session']));
    const boot = token(headerString(req.headers['x-chef-boot']), BOOT_RE);
    const prevCall = token(headerString(req.headers['x-chef-prev-call']), PREV_RE);
    const trace = callLog.start(sid);
    trace.event('call_requested', { model, ...(boot ? { boot } : {}), ...(prevCall ? { prevCall } : {}) });

    let created: { callId: string; sdpAnswer: string };
    const fetchStarted = Date.now();
    try {
      created = await createRealtimeCall({
        apiKey: options.openAiApiKey,
        sdpOffer: offer.sdp,
        session: sessionBody(model),
        fetchImpl,
      });
    } catch (error) {
      const status = statusCode(error);
      trace.event('call_failed', { stage: 'create', ...(status !== undefined ? { status } : {}) });
      trace.summarize(blankSummary(trace, 'create_failed'));
      sendJson(res, 502, { error: 'internal_error', message: 'Chef could not start a conversation' });
      return;
    }
    trace.event('call_created', { openaiMs: Math.max(0, Date.now() - fetchStarted) });

    const chefSession = runtime.openSession();
    displays.open(sid);
    // Batches apply in order. The index read is the cache the recipe tool just filled, never the call setup path.
    let displayChain: Promise<void> = Promise.resolve();
    const sideband = attachChefSideband({
      callId: created.callId,
      apiKey: options.openAiApiKey,
      session: sessionBody(model),
      runtime,
      chefSession,
      trace,
      socketFactory,
      log,
      fetchImpl,
      logTranscripts: options.logTranscripts === true,
      ...(options.transcriptWaitMs !== undefined ? { transcriptWaitMs: options.transcriptWaitMs } : {}),
      ...(options.settleMs !== undefined ? { settleMs: options.settleMs } : {}),
      ...(options.maxWaitMs !== undefined ? { maxWaitMs: options.maxWaitMs } : {}),
      ...(options.reconnectTimeoutMs !== undefined ? { reconnectTimeoutMs: options.reconnectTimeoutMs } : {}),
      onClose: () => {
        live.delete(created.callId);
        const current = bySid.get(sid);
        if (current?.callId === created.callId) bySid.delete(sid);
        if (!current || current.callId === created.callId) {
          displays.close(sid);
          dropCards(sid);
        }
      },
      onToolResults: (batch) => {
        displayChain = displayChain
          .then(() => refreshSummaries())
          .then(() => noteTools(sid, trace, batch))
          .catch(() => undefined);
      },
    });
    const record: LiveCall = { callId: created.callId, sid, sideband, trace };
    live.set(created.callId, record);
    bySid.set(sid, record);
    try {
      await sideband.configured;
    } catch {
      displays.close(sid);
      dropCards(sid);
      if (!trace.summarized) {
        trace.event('call_failed', { stage: 'sideband' });
        trace.event('hangup', { reason: 'sideband_failed' });
        sideband.finish('sideband_failed');
        await hangupRealtimeCall(options.openAiApiKey, created.callId, fetchImpl);
      }
      if (!res.headersSent) {
        sendJson(res, 502, { error: 'internal_error', message: 'Chef could not start a conversation' });
      }
      return;
    }

    trace.event('answer_sent', {});
    const payload = Buffer.from(created.sdpAnswer, 'utf8');
    res.writeHead(201, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/sdp',
      'Cache-Control': 'no-store',
      'Content-Length': payload.length,
    });
    res.end(payload);
  }

  async function handleEnd(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = guard.authorize(clientAddress(req), headerString(req.headers.authorization));
    if (!auth.ok) {
      drain(req);
      sendAuth(res, auth);
      return;
    }
    const body = await readJson(req, END_MAX);
    const report = body.ok ? parseEndReport(body.value) : null;
    if (!report) {
      sendJson(res, 400, { error: 'bad_request', message: 'Expected a Chef end report' });
      return;
    }
    const fields: LogFields = {
      reason: report.reason,
      ...(report.durationMs !== undefined ? { durationMs: report.durationMs } : {}),
      ...(report.connectMs !== undefined ? { connectMs: report.connectMs } : {}),
      ...(report.lastEvent !== undefined ? { lastEvent: report.lastEvent } : {}),
      ...(report.lastEventAgoMs !== undefined ? { lastEventAgoMs: report.lastEventAgoMs } : {}),
      ...(report.userTurns !== undefined ? { userTurns: report.userTurns } : {}),
      ...(report.responses !== undefined ? { responses: report.responses } : {}),
      ...(report.interrupts !== undefined ? { interrupts: report.interrupts } : {}),
      ...(report.cancelled !== undefined ? { cancelled: report.cancelled } : {}),
      ...(report.toolPending !== undefined ? { toolPending: report.toolPending } : {}),
      ...(report.err !== undefined ? { err: report.err } : {}),
    };
    const found = bySid.get(report.session);
    if (!found) {
      callLog.orphan(report.session, 'device_end', fields);
      sendEmpty(res, 204);
      return;
    }
    displays.close(found.sid);
    dropCards(found.sid);
    bySid.delete(found.sid);
    live.delete(found.callId);
    found.trace.event('device_end', fields);
    found.trace.event('hangup', { reason: report.reason });
    await hangupRealtimeCall(options.openAiApiKey, found.callId, fetchImpl);
    found.sideband.finish(report.reason);
    sendEmpty(res, 204);
  }

  async function handleDisplay(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
      drain(req);
      sendJson(res, 405, { error: 'method_not_allowed', message: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    drain(req);
    const auth = guard.authorize(clientAddress(req), headerString(req.headers.authorization));
    if (!auth.ok) {
      sendAuth(res, auth);
      return;
    }
    const session = url.searchParams.get('session') ?? '';
    if (!SESSION_RE.test(session)) {
      sendJson(res, 400, { error: 'bad_request', message: 'Malformed session' });
      return;
    }
    const after = parseQueryInt(url.searchParams.get('after'));
    if (after === null) {
      sendJson(res, 400, { error: 'bad_request', message: 'Malformed after' });
      return;
    }
    const snap = displays.get(session, now());
    if (!snap) {
      sendJson(res, 404, { error: 'not_found', message: 'Not found' });
      return;
    }
    if (snap.expired) noteFocus(bySid.get(session)?.trace, snap);
    if (snap.sequence <= after) {
      sendEmpty(res, 204);
      return;
    }
    sendJson(res, 200, snap.body);
  }

  async function handleDisplayCard(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
      drain(req);
      sendJson(res, 405, { error: 'method_not_allowed', message: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    drain(req);
    const auth = guard.authorize(clientAddress(req), headerString(req.headers.authorization));
    if (!auth.ok) {
      sendAuth(res, auth);
      return;
    }
    const session = url.searchParams.get('session') ?? '';
    if (!SESSION_RE.test(session)) {
      sendJson(res, 400, { error: 'bad_request', message: 'Malformed session' });
      return;
    }
    const sequence = parseQueryInt(url.searchParams.get('sequence'));
    if (sequence === null) {
      sendJson(res, 400, { error: 'bad_request', message: 'Malformed sequence' });
      return;
    }
    const snap = displays.get(session, now());
    if (!snap) {
      sendJson(res, 404, { error: 'not_found', message: 'Not found' });
      return;
    }
    if (snap.expired) noteFocus(bySid.get(session)?.trace, snap);
    if (snap.mode !== 'recipe' || snap.sequence !== sequence) {
      sendJson(res, 409, { error: 'conflict', message: 'Card is not current' });
      return;
    }
    try {
      const bytes = await ensureCard(session, bySid.get(session)?.trace, snap);
      const current = displays.get(session, now());
      if (!current || current.mode !== 'recipe' || current.sequence !== sequence) {
        if (!res.headersSent) sendJson(res, 409, { error: 'conflict', message: 'Card is not current' });
        return;
      }
      if (bytes.length !== 153_600) {
        sendJson(res, 503, { error: 'unavailable', message: 'Card could not be composed' });
        return;
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/octet-stream',
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store',
        'X-Chef-Card': 'rgb565be;320x240',
      });
      res.end(bytes);
    } catch {
      if (!res.headersSent) sendJson(res, 503, { error: 'unavailable', message: 'Card could not be composed' });
    }
  }

  function sessionBody(model: string): Record<string, unknown> {
    return {
      type: 'realtime',
      model,
      instructions: CHEF_INSTRUCTIONS,
      output_modalities: ['audio'],
      tool_choice: 'auto',
      tools: SESSION_TOOL_DEFINITIONS,
      include: [...TRANSCRIPTION_INCLUDE],
      audio: {
        output: { voice: options.voice },
        input: {
          transcription: { model: 'gpt-4o-mini-transcribe' },
          turn_detection: {
            type: 'semantic_vad',
            eagerness: options.eagerness,
            create_response: true,
            interrupt_response: true,
          },
        },
      },
    };
  }

  return {
    handle,
    handleEnd,
    handleDisplay,
    handleDisplayCard,
    closeAll: () => {
      const calls = [...live.values()];
      live.clear();
      bySid.clear();
      for (const call of calls) {
        call.trace.event('hangup', { reason: 'shutdown' });
        void hangupRealtimeCall(options.openAiApiKey, call.callId, fetchImpl);
        call.sideband.finish('shutdown');
      }
    },
  };
}

type EndReport = {
  session: string;
  reason: string;
  durationMs?: number;
  connectMs?: number;
  lastEvent?: string;
  lastEventAgoMs?: number;
  userTurns?: number;
  responses?: number;
  interrupts?: number;
  cancelled?: number;
  toolPending?: number;
  err?: string;
};

function parseEndReport(value: unknown): EndReport | null {
  if (!isRecord(value)) return null;
  const session = value.session;
  if (typeof session !== 'string' || !SESSION_RE.test(session)) return null;
  const reason = typeof value.reason === 'string' && END_REASONS.has(value.reason) ? value.reason : 'other';
  const report: EndReport = { session, reason };
  assignCount(report, 'durationMs', value.durationMs);
  assignCount(report, 'connectMs', value.connectMs);
  assignCount(report, 'lastEventAgoMs', value.lastEventAgoMs);
  assignCount(report, 'userTurns', value.userTurns);
  assignCount(report, 'responses', value.responses);
  assignCount(report, 'interrupts', value.interrupts);
  assignCount(report, 'cancelled', value.cancelled);
  assignCount(report, 'toolPending', value.toolPending);
  if (typeof value.lastEvent === 'string' && LAST_EVENT_RE.test(value.lastEvent)) report.lastEvent = value.lastEvent;
  if (typeof value.err === 'string' && ERR_RE.test(value.err)) report.err = value.err;
  return report;
}

type CountKey = 'durationMs' | 'connectMs' | 'lastEventAgoMs' | 'userTurns' | 'responses' | 'interrupts' | 'cancelled' | 'toolPending';

function assignCount(report: EndReport, key: CountKey, value: unknown): void {
  const count = countField(value);
  if (count !== undefined) report[key] = count;
}

function countField(value: unknown): number | undefined {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value)));
}

function blankSummary(trace: CallTrace, endReason: string): LogFields {
  return {
    durationMs: trace.elapsed(),
    endReason,
    userTurns: 0,
    responses: 0,
    cancelled: 0,
    overlaps: 0,
    tools: 0,
    toolErrors: 0,
    realtimeErrors: 0,
    continuationsSkipped: 0,
  };
}

const QUERY_INT_RE = /^(0|[1-9]\d{0,15})$/;

function parseQueryInt(raw: string | null): number | null {
  if (raw === null || !QUERY_INT_RE.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

function correlationId(raw: string | undefined): string {
  if (raw && SESSION_RE.test(raw)) return raw;
  return `srv-${randomBytes(4).toString('hex')}`;
}

function token(raw: string | undefined, pattern: RegExp): string | undefined {
  if (!raw || !pattern.test(raw)) return undefined;
  return raw;
}

function statusCode(error: unknown): number | undefined {
  const message = error instanceof Error ? error.message : '';
  const match = /\((\d{3})\)/.exec(message);
  if (!match?.[1]) return undefined;
  return Number(match[1]);
}

function sendAuth(
  res: ServerResponse,
  auth: { status: 401 | 429; error: string; message: string; retryAfterSeconds?: number },
): void {
  sendJson(
    res,
    auth.status,
    authBody(auth),
    auth.retryAfterSeconds !== undefined ? { 'Retry-After': auth.retryAfterSeconds } : undefined,
  );
}

function authBody(auth: { error: string; message: string; retryAfterSeconds?: number }): Record<string, unknown> {
  return {
    error: auth.error,
    message: auth.message,
    ...(auth.retryAfterSeconds !== undefined ? { retryAfterSeconds: auth.retryAfterSeconds } : {}),
  };
}

async function readOffer(req: IncomingMessage): Promise<{ ok: true; sdp: string } | { ok: false }> {
  const type = headerString(req.headers['content-type']) ?? '';
  if (!type.toLowerCase().startsWith('application/sdp')) {
    drain(req);
    return { ok: false };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > SDP_MAX) {
      drain(req);
      return { ok: false };
    }
    chunks.push(buf);
  }
  const sdp = Buffer.concat(chunks).toString('utf8');
  if (!sdp.startsWith('v=0') || sdp.includes('\0') || sdp.length < 20) return { ok: false };
  return { ok: true, sdp };
}

async function readJson(req: IncomingMessage, max: number): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const declared = req.headers['content-length'];
  if (typeof declared === 'string' && /^\d+$/.test(declared) && Number(declared) > max) {
    drain(req);
    return { ok: false };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > max) {
      drain(req);
      return { ok: false };
    }
    chunks.push(buf);
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown };
  } catch {
    return { ok: false };
  }
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function drain(req: IncomingMessage): void {
  req.resume();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
