import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MealPlanService } from '../mealPlan.ts';
import type { RecipeIndex } from '../recipes.ts';
import { clientAddress } from '../auth.ts';
import { SECURITY_HEADERS, sendJson } from '../headers.ts';
import { createDeviceGuard } from './deviceAuth.ts';
import { CHEF_INSTRUCTIONS } from './prompts.ts';
import { attachChefSideband, nodeChefSocket, type ChefSocketFactory, type Sideband } from './realtime.ts';
import { noteUserTurn } from './session.ts';
import { createRealtimeCall, hangupRealtimeCall } from './signaling.ts';
import { createChefRuntime, SESSION_TOOL_DEFINITIONS } from './tools.ts';

const SDP_MAX = 20_000;
const MAX_CALLS = 4;
const MODELS = new Set(['gpt-realtime-2', 'gpt-realtime-2.1']);

export type ChefSettings = {
  openAiApiKey: string;
  deviceToken: string;
  model: string;
  voice: string;
  eagerness: 'low' | 'medium' | 'high' | 'auto';
  fetchImpl?: typeof fetch;
  socketFactory?: ChefSocketFactory;
};

export type ChefGatewayOptions = ChefSettings & {
  recipes: RecipeIndex;
  mealPlan: MealPlanService;
  now?: () => number;
  log?: (line: string) => void;
  readTimeoutMs?: number;
  mutationTimeoutMs?: number;
};

export type ChefGateway = {
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  closeAll: () => void;
};

export function createChefGateway(options: ChefGatewayOptions): ChefGateway {
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => undefined);
  const guard = createDeviceGuard(options.deviceToken, now);
  const runtime = createChefRuntime({
    recipes: options.recipes,
    mealPlan: options.mealPlan,
    ...(options.readTimeoutMs !== undefined ? { readTimeoutMs: options.readTimeoutMs } : {}),
    ...(options.mutationTimeoutMs !== undefined ? { mutationTimeoutMs: options.mutationTimeoutMs } : {}),
  });
  const socketFactory = options.socketFactory ?? nodeChefSocket;
  const live = new Map<string, Sideband>();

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
      sendJson(res, auth.status, {
        error: auth.error,
        message: auth.message,
        ...(auth.retryAfterSeconds !== undefined ? { retryAfterSeconds: auth.retryAfterSeconds } : {}),
      }, auth.retryAfterSeconds !== undefined ? { 'Retry-After': auth.retryAfterSeconds } : undefined);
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
      sendJson(res, budget.status, {
        error: budget.error,
        message: budget.message,
        ...(budget.retryAfterSeconds !== undefined ? { retryAfterSeconds: budget.retryAfterSeconds } : {}),
      }, budget.retryAfterSeconds !== undefined ? { 'Retry-After': budget.retryAfterSeconds } : undefined);
      return;
    }
    if (live.size >= MAX_CALLS) {
      sendJson(res, 429, { error: 'rate_limited', message: 'Too many Chef calls. Try again later.', retryAfterSeconds: 5 });
      return;
    }

    let created: { callId: string; sdpAnswer: string };
    try {
      created = await createRealtimeCall({
        apiKey: options.openAiApiKey,
        sdpOffer: offer.sdp,
        session: sessionBody(model),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown';
      log(`chef call create failed: ${detail}`);
      sendJson(res, 502, { error: 'internal_error', message: 'Chef could not start a conversation' });
      return;
    }

    const session = runtime.openSession();
    const sideband = attachChefSideband({
      callId: created.callId,
      apiKey: options.openAiApiKey,
      session: sessionBody(model),
      execute: (name, args) => runtime.execute(session, name, args),
      onUserTurn: (text) => {
        noteUserTurn(session, text);
      },
      socketFactory,
      log,
      onClose: () => live.delete(created.callId),
    });
    live.set(created.callId, sideband);
    try {
      await sideband.configured;
    } catch {
      sideband.close();
      live.delete(created.callId);
      await hangupRealtimeCall(options.openAiApiKey, created.callId, options.fetchImpl);
      if (!res.headersSent) {
        sendJson(res, 502, { error: 'internal_error', message: 'Chef could not start a conversation' });
      }
      return;
    }

    const payload = Buffer.from(created.sdpAnswer, 'utf8');
    res.writeHead(201, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/sdp',
      'Cache-Control': 'no-store',
      'Content-Length': payload.length,
    });
    res.end(payload);
  }

  function sessionBody(model: string): Record<string, unknown> {
    return {
      type: 'realtime',
      model,
      instructions: CHEF_INSTRUCTIONS,
      output_modalities: ['audio'],
      tool_choice: 'auto',
      tools: SESSION_TOOL_DEFINITIONS,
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
    closeAll: () => {
      for (const sideband of live.values()) sideband.close();
      live.clear();
    },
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

function headerString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function drain(req: IncomingMessage): void {
  req.resume();
}
