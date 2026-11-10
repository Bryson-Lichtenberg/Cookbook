import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RecipeSummary } from '../../shared/types.ts';
import { createApp } from '../../server/app.ts';
import { defaultCallLogPath, formatCallReport } from '../../server/chef/callReport.ts';
import { createChefGateway, type ChefGateway } from '../../server/chef/gateway.ts';
import { createCallLifecycle, transcriptUncertainty } from '../../server/chef/lifecycle.ts';
import type { ChefSocket, ChefSocketEvent } from '../../server/chef/realtime.ts';
import { deviceToolOutput } from '../../server/chef/turn.ts';
import { createMealPlan, type MealPlanService } from '../../server/mealPlan.ts';
import type { MealieClient } from '../../server/mealie.ts';
import type { RecipeIndex } from '../../server/recipes.ts';

const OPENAI = 'sk-test-SHOULD_NOT_leak_zz';
const DEVICE = 'device-token-0123456789abcdef0123456789abcdef';
const CALL = 'rtc_realtime_test_call_01';
const ALFREDO = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const OFFER = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const ANSWER = 'v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const PHRASE = 'unique-phrase-swordfish';

class ScriptedSocket implements ChefSocket {
  sent: string[] = [];
  failOpen = false;
  holdOpen = false;
  private acked = false;
  private listeners = new Map<string, ((event: ChefSocketEvent) => void)[]>();

  close(): void {
    this.emit('close', { code: 1000 });
  }

  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: ChefSocketEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
    if (type !== 'open') return;
    if (this.failOpen) {
      queueMicrotask(() => this.emit('error', {}));
      return;
    }
    if (!this.holdOpen) queueMicrotask(() => listener({}));
  }

  send(data: string): void {
    this.sent.push(data);
    if (!this.acked && data.includes('"type":"session.update"')) {
      this.acked = true;
      queueMicrotask(() => this.emit('message', { data: JSON.stringify({ type: 'session.updated' }) }));
    }
  }

  emit(type: string, event: ChefSocketEvent): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

type Boot = {
  dir: string;
  logPath: string;
  logs: string[];
  hangups: string[];
  sockets: ScriptedSocket[];
  headers: Record<string, string>[];
  gateway: ChefGateway;
  mealPlan: MealPlanService;
};

async function boot(options: {
  mealPlan?: MealPlanService;
  dir?: string;
  logTranscripts?: boolean;
  transcriptWaitMs?: number;
  settleMs?: number;
  maxWaitMs?: number;
  reconnectTimeoutMs?: number;
  second?: 'fail' | 'hold';
  session?: string;
  bootId?: string;
  prev?: string;
  offer?: string;
  redact?: (line: string) => string;
  callId?: string;
} = {}): Promise<Boot> {
  const dir = options.dir ?? (await mkdtemp(path.join(os.tmpdir(), 'chef-rt-')));
  const logs: string[] = [];
  const hangups: string[] = [];
  const sockets: ScriptedSocket[] = [];
  const headers: Record<string, string>[] = [];
  const mealPlan = options.mealPlan ?? (await makePlan(dir));
  const callId = options.callId ?? CALL;
  const gateway = createChefGateway({
    openAiApiKey: OPENAI,
    deviceToken: DEVICE,
    model: 'gpt-realtime-2.1',
    voice: 'alloy',
    eagerness: 'low',
    logTranscripts: options.logTranscripts === true,
    recipes: cookbook(),
    mealPlan,
    log: (line) => logs.push(line),
    redact: options.redact ?? ((line) => line),
    callLogPath: path.join(dir, 'chef-calls.jsonl'),
    transcriptWaitMs: options.transcriptWaitMs ?? 400,
    settleMs: options.settleMs ?? 80,
    maxWaitMs: options.maxWaitMs ?? 400,
    reconnectTimeoutMs: options.reconnectTimeoutMs ?? 200,
    fetchImpl: async (url) => {
      const href = String(url);
      if (href.includes('/hangup')) {
        hangups.push(href);
        return new Response(null, { status: 200 });
      }
      return new Response(ANSWER, { status: 201, headers: { Location: `/v1/realtime/calls/${callId}` } });
    },
    socketFactory: (_url, hdrs) => {
      headers.push({ ...hdrs });
      const socket = new ScriptedSocket();
      if (sockets.length === 1 && options.second === 'fail') socket.failOpen = true;
      if (sockets.length === 1 && options.second === 'hold') socket.holdOpen = true;
      sockets.push(socket);
      return socket;
    },
  });
  const response = await post(gateway.handle, options.offer ?? OFFER, {
    authorization: `Bearer ${DEVICE}`,
    'content-type': 'application/sdp',
    ...(options.session ? { 'x-chef-session': options.session } : {}),
    ...(options.bootId ? { 'x-chef-boot': options.bootId } : {}),
    ...(options.prev ? { 'x-chef-prev-call': options.prev } : {}),
  });
  if (response.status !== 201) {
    gateway.closeAll();
    if (!options.dir) await rm(dir, { recursive: true, force: true });
    throw new Error(`call failed ${response.status}`);
  }
  return { dir, logPath: path.join(dir, 'chef-calls.jsonl'), logs, hangups, sockets, headers, gateway, mealPlan };
}

describe('transcript confidence', () => {
  it('marks low minimum or mean probability uncertain and ignores absent logprobs', () => {
    expect(transcriptUncertainty(undefined)).toEqual({ uncertain: false });
    expect(transcriptUncertainty([])).toEqual({ uncertain: false });
    expect(transcriptUncertainty([{ token: 'yes', logprob: Math.log(0.2) }]).uncertain).toBe(true);
    expect(transcriptUncertainty([{ token: 'yes', logprob: Math.log(0.9) }]).uncertain).toBe(false);
    const muddy = transcriptUncertainty([
      { token: 'a', logprob: Math.log(0.5) },
      { token: 'b', logprob: Math.log(0.5) },
    ]);
    expect(muddy.uncertain).toBe(true);
    expect(muddy.minProb).toBeCloseTo(0.5);
  });
});

describe('call lifecycle', () => {
  it('notes console text once, ignores audio items, and reserves a transcript seq', () => {
    const life = createCallLifecycle();
    const text = life.push(
      { type: 'conversation.item.added', item: { id: 'm1', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
      1,
    );
    expect(text[0]).toMatchObject({ kind: 'user', note: { text: 'hello', uncertain: false } });
    expect(text[0]).not.toHaveProperty('note.seq');
    const again = life.push(
      { type: 'conversation.item.done', item: { id: 'm1', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
      2,
    );
    expect(again).toEqual([]);
    const audio = life.push(
      {
        type: 'conversation.item.added',
        item: { id: 'a1', role: 'user', content: [{ type: 'input_audio', transcript: 'from the mic' }] },
      },
      3,
    );
    expect(audio).toEqual([]);

    const reserved = life.push({ type: 'input_audio_buffer.committed', item_id: 'i1' }, 4);
    expect(reserved).toEqual([{ kind: 'reserve', itemId: 'i1' }]);
    life.assignSeq('i1', 7);
    expect(life.pending).toBe(1);
    const heard = life.push(
      {
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'i1',
        transcript: 'yes',
        logprobs: [{ token: 'yes', logprob: Math.log(0.2) }],
      },
      5,
    );
    expect(heard[0]).toMatchObject({ kind: 'user', note: { seq: 7, text: 'yes', uncertain: true, failed: false } });
    expect(life.pending).toBe(0);
    expect(life.userTurns).toBe(2);
  });

  it('tracks overlap and clears only the matching active response', () => {
    const life = createCallLifecycle();
    life.push({ type: 'response.created', response: { id: 'resp_a' } }, 10);
    const overlap = life.push({ type: 'response.created', response: { id: 'resp_b' } }, 20);
    expect(overlap[0]).toMatchObject({ kind: 'response_created', overlap: true });
    expect(life.overlaps).toBe(1);
    expect(life.activeResponseId).toBe('resp_b');
    life.push({ type: 'response.done', response: { id: 'resp_a', status: 'completed', output: [] } }, 30);
    expect(life.activeResponseId).toBe('resp_b');
    life.push({ type: 'response.done', response: { id: 'resp_b', status: 'cancelled', output: [] } }, 40);
    expect(life.activeResponseId).toBeNull();
    expect(life.cancelled).toBe(1);
    expect(life.responsesCreated).toBe(2);
  });

  it('turns a transcript that never arrives into an uncertain turn and ignores it if it shows up late', () => {
    const life = createCallLifecycle();
    life.push({ type: 'input_audio_buffer.committed', item_id: 'lost' }, 0);
    life.assignSeq('lost', 4);
    expect(life.push({ type: 'response.created', response: { id: 'resp_a' } }, 14_999)).toHaveLength(1);
    expect(life.pending).toBe(1);
    const effects = life.push({ type: 'response.done', response: { id: 'resp_a', status: 'completed', output: [] } }, 15_000);
    expect(effects[0]).toMatchObject({ kind: 'user', note: { itemId: 'lost', seq: 4, uncertain: true, failed: true } });
    expect(life.pending).toBe(0);
    const late = life.push(
      { type: 'conversation.item.input_audio_transcription.completed', item_id: 'lost', transcript: 'yes' },
      15_100,
    );
    expect(late).toEqual([]);
    expect(life.userTurns).toBe(1);
  });

  it('logs the first audio delta once', () => {
    const life = createCallLifecycle();
    life.push({ type: 'response.created', response: { id: 'resp_a' } }, 100);
    const first = life.push({ type: 'response.output_audio_transcript.delta', response_id: 'resp_a' }, 180);
    expect(first).toEqual([{ kind: 'first_audio', responseId: 'resp_a', audioMs: 80 }]);
    expect(life.push({ type: 'output_audio_buffer.started', response_id: 'resp_a' }, 190)).toEqual([]);
  });
});

describe('device tool output', () => {
  it('accepts a goodbye and an integer volume from 0 to 100', () => {
    expect(deviceToolOutput({ name: 'EndConversation', callId: 'e', arguments: '{}' })).toBe(
      JSON.stringify({ ok: true, next: 'Say a brief goodbye.' }),
    );
    expect(deviceToolOutput({ name: 'SetVolume', callId: 'v', arguments: '{"volume":0}' })).toBe(
      JSON.stringify({ ok: true, volume: 0 }),
    );
    expect(deviceToolOutput({ name: 'SetVolume', callId: 'v', arguments: '{"volume":100}' })).toBe(
      JSON.stringify({ ok: true, volume: 100 }),
    );
    for (const args of ['{"volume":-1}', '{"volume":101}', '{"volume":1.5}', '{"volume":"40"}', '{}', 'nope']) {
      expect(deviceToolOutput({ name: 'SetVolume', callId: 'v', arguments: args })).toBe(
        JSON.stringify({ ok: false, error: 'invalid' }),
      );
    }
  });
});

describe('voice sideband', () => {
  it('sends session.update once and does not greet on its own', async () => {
    const ctx = await boot();
    try {
      const sent = ctx.sockets[0]?.sent ?? [];
      const updates = sent.filter((line) => line.includes('"type":"session.update"'));
      expect(updates).toHaveLength(1);
      expect(updates[0]).toContain('item.input_audio_transcription.logprobs');
      expect(updates[0]).toContain('gpt-4o-mini-transcribe');
      expect(updates[0]).toContain('"create_response":true');
      expect(updates[0]).toContain('"interrupt_response":true');
      expect(sent.some((line) => line.includes('"type":"response.create"'))).toBe(false);
      expect(sent.join('\n')).not.toContain(OPENAI);
    } finally {
      await cleanup(ctx);
    }
  });

  it('answers every tool in one response with a single continuation', async () => {
    const ctx = await boot();
    try {
      const socket = only(ctx);
      const done = toolDone('resp_batch', [
        { name: 'searchRecipes', callId: 'call_a', arguments: { query: 'pasta' } },
        { name: 'getMealPlan', callId: 'call_b', arguments: {} },
      ]);
      socket.emit('message', { data: JSON.stringify(done) });
      socket.emit('message', { data: JSON.stringify(done) });
      await waitFor(() => outputs(socket).length === 2);
      expect(creates(socket)).toBe(1);
    } finally {
      await cleanup(ctx);
    }
  });

  it('answers device tools and Chef tools, then continues once', async () => {
    const ctx = await boot();
    try {
      const socket = only(ctx);
      socket.emit(
        'message',
        {
          data: JSON.stringify(
            toolDone('resp_mix', [
              { name: 'SetVolume', callId: 'vol', arguments: { volume: 40 } },
              { name: 'searchRecipes', callId: 'find', arguments: { query: 'pasta' } },
              { name: 'EndConversation', callId: 'bye', arguments: {} },
            ]),
          ),
        },
      );
      await waitFor(() => outputs(socket).length === 3 && creates(socket) === 1);
      const bodies = outputs(socket).map((row) => row.output);
      expect(bodies[0]).toBe(JSON.stringify({ ok: true, volume: 40 }));
      expect(bodies[1]).toContain('"ok":true');
      expect(bodies[2]).toBe(JSON.stringify({ ok: true, next: 'Say a brief goodbye.' }));
      const follow = sentPayloads(socket).filter((row) => row.type === 'conversation.item.create' || row.type === 'response.create');
      expect(follow.map((row) => row.type)).toEqual([
        'conversation.item.create',
        'conversation.item.create',
        'conversation.item.create',
        'response.create',
      ]);
    } finally {
      await cleanup(ctx);
    }
  });

  it('skips continuation when speech and a new response start during the tool', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-rt-gate-'));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const mealPlan = await makePlan(dir);
    const ctx = await boot({
      dir,
      mealPlan: {
        ...mealPlan,
        get: async () => {
          started();
          await gate;
          return mealPlan.get();
        },
      },
    });
    try {
      const socket = only(ctx);
      socket.emit('message', { data: JSON.stringify(toolDone('resp_slow', [{ name: 'getMealPlan', callId: 'plan', arguments: {} }])) });
      await startedPromise;
      socket.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
      socket.emit('message', { data: JSON.stringify({ type: 'response.created', response: { id: 'resp_barge' } }) });
      release();
      await waitFor(() => outputs(socket).length === 1);
      await delay(40);
      expect(creates(socket)).toBe(0);
    } finally {
      await cleanup(ctx);
    }
  });

  it('continues after the user stops speaking and the line stays quiet', async () => {
    const ctx = await boot({ settleMs: 120, maxWaitMs: 800 });
    try {
      const socket = only(ctx);
      socket.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
      socket.emit('message', { data: JSON.stringify(toolDone('resp_talk', [{ name: 'searchRecipes', callId: 'find', arguments: { query: 'pasta' } }])) });
      await waitFor(() => outputs(socket).length === 1);
      expect(creates(socket)).toBe(0);
      socket.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }) });
      await Promise.resolve();
      await Promise.resolve();
      expect(creates(socket)).toBe(0);
      await delay(180);
      expect(creates(socket)).toBe(1);
    } finally {
      await cleanup(ctx);
    }
  });

  it('skips continuation when a response is already active and another is created', async () => {
    const ctx = await boot({ settleMs: 200, maxWaitMs: 800 });
    try {
      const socket = only(ctx);
      socket.emit('message', { data: JSON.stringify({ type: 'response.created', response: { id: 'resp_live' } }) });
      socket.emit('message', {
        data: JSON.stringify(toolDone('resp_tools', [{ name: 'searchRecipes', callId: 'find', arguments: { query: 'pasta' } }])),
      });
      await waitFor(() => outputs(socket).length === 1);
      expect(creates(socket)).toBe(0);
      socket.emit('message', { data: JSON.stringify({ type: 'response.created', response: { id: 'resp_next' } }) });
      await delay(40);
      expect(creates(socket)).toBe(0);
    } finally {
      await cleanup(ctx);
    }
  });

  it('does not execute tools for a cancelled or failed response, and runs a duplicate once', async () => {
    const ctx = await boot();
    try {
      const socket = only(ctx);
      socket.emit('message', {
        data: JSON.stringify({
          type: 'response.done',
          response: {
            id: 'resp_cancel',
            status: 'cancelled',
            output: [{ type: 'function_call', name: 'getMealPlan', call_id: 'c1', arguments: '{}' }],
          },
        }),
      });
      socket.emit('message', {
        data: JSON.stringify({
          type: 'response.done',
          response: {
            id: 'resp_fail',
            status: 'failed',
            output: [{ type: 'function_call', name: 'getMealPlan', call_id: 'c2', arguments: '{}' }],
          },
        }),
      });
      await delay(40);
      expect(outputs(socket)).toHaveLength(0);
      const done = toolDone('resp_once', [{ name: 'searchRecipes', callId: 'once', arguments: { query: 'pasta' } }]);
      socket.emit('message', { data: JSON.stringify(done) });
      socket.emit('message', { data: JSON.stringify(done) });
      await waitFor(() => outputs(socket).length === 1);
      expect(creates(socket)).toBe(1);
    } finally {
      await cleanup(ctx);
    }
  });
});

describe('voice confirmation', () => {
  it('waits for a yes that arrives after the mutation and then applies it', async () => {
    const ctx = await boot({ transcriptWaitMs: 800 });
    try {
      const socket = only(ctx);
      const proposalId = await propose(socket);
      socket.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_yes' }) });
      socket.emit('message', { data: JSON.stringify(applyDone(proposalId)) });
      await delay(40);
      expect(outputs(socket)).toHaveLength(1);
      socket.emit('message', {
        data: JSON.stringify({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: 'item_yes',
          transcript: 'yes',
        }),
      });
      await waitFor(() => outputs(socket).some((row) => row.output.includes('"applied":true')));
      expect((await ctx.mealPlan.get()).plan.entries.map((entry) => entry.recipeId)).toEqual([ALFREDO]);
    } finally {
      await cleanup(ctx);
    }
  });

  it('does not apply when the transcript never arrives', async () => {
    const ctx = await boot({ transcriptWaitMs: 60 });
    try {
      const socket = only(ctx);
      const proposalId = await propose(socket);
      socket.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_yes' }) });
      socket.emit('message', { data: JSON.stringify(applyDone(proposalId)) });
      await waitFor(() => outputs(socket).some((row) => row.output.includes('not_confirmed')));
      expect((await ctx.mealPlan.get()).plan.entries).toEqual([]);
      const rows = await readJsonl(ctx.logPath);
      expect(rows.some((row) => row.event === 'transcript_wait' && row.timedOut === true)).toBe(true);
    } finally {
      await cleanup(ctx);
    }
  });

  it('treats a failed transcript as uncertain', async () => {
    const ctx = await boot({ transcriptWaitMs: 800 });
    try {
      const socket = only(ctx);
      const proposalId = await propose(socket);
      socket.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_yes' }) });
      socket.emit('message', { data: JSON.stringify(applyDone(proposalId)) });
      await delay(20);
      socket.emit('message', {
        data: JSON.stringify({
          type: 'conversation.item.input_audio_transcription.failed',
          item_id: 'item_yes',
          error: { type: 'server_error', code: 'audio_unintelligible' },
        }),
      });
      await waitFor(() => outputs(socket).some((row) => row.output.includes('not_confirmed')));
      expect((await ctx.mealPlan.get()).plan.entries).toEqual([]);
      const rows = await readJsonl(ctx.logPath);
      expect(rows.some((row) => row.event === 'transcript_failed' && row.uncertain === true)).toBe(true);
    } finally {
      await cleanup(ctx);
    }
  });

  it('refuses a write while the user is still speaking', async () => {
    const ctx = await boot({ transcriptWaitMs: 80 });
    try {
      const socket = only(ctx);
      const proposalId = await propose(socket);
      sayYes(socket, 'item_yes');
      socket.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
      socket.emit('message', { data: JSON.stringify(applyDone(proposalId)) });
      await waitFor(() => outputs(socket).some((row) => row.output.includes('not_confirmed')));
      expect((await ctx.mealPlan.get()).plan.entries).toEqual([]);
      const rows = await readJsonl(ctx.logPath);
      expect(rows.some((row) => row.event === 'transcript_wait' && row.timedOut === true && row.speaking === true)).toBe(true);
    } finally {
      await cleanup(ctx);
    }
  });

  it('lets "wait, no" spoken during the write revoke the agreement', async () => {
    const ctx = await boot({ transcriptWaitMs: 800 });
    try {
      const socket = only(ctx);
      const proposalId = await propose(socket);
      sayYes(socket, 'item_yes');
      socket.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
      socket.emit('message', { data: JSON.stringify(applyDone(proposalId)) });
      await delay(30);
      expect(outputs(socket)).toHaveLength(1);
      socket.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }) });
      socket.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_no' }) });
      socket.emit('message', {
        data: JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_no', transcript: 'Wait, no.' }),
      });
      await waitFor(() => outputs(socket).some((row) => row.output.includes('not_confirmed')));
      expect((await ctx.mealPlan.get()).plan.entries).toEqual([]);
    } finally {
      await cleanup(ctx);
    }
  });

  it('does not treat a low-confidence yes as agreement', async () => {
    const ctx = await boot({ transcriptWaitMs: 800 });
    try {
      const socket = only(ctx);
      const proposalId = await propose(socket);
      socket.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_yes' }) });
      socket.emit('message', { data: JSON.stringify(applyDone(proposalId)) });
      await delay(20);
      socket.emit('message', {
        data: JSON.stringify({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: 'item_yes',
          transcript: 'yes',
          logprobs: [{ token: 'yes', logprob: Math.log(0.2) }],
        }),
      });
      await waitFor(() => outputs(socket).some((row) => row.output.includes('not_confirmed')));
      expect((await ctx.mealPlan.get()).plan.entries).toEqual([]);
      const rows = await readJsonl(ctx.logPath);
      expect(rows.some((row) => row.event === 'transcript' && row.uncertain === true)).toBe(true);
    } finally {
      await cleanup(ctx);
    }
  });
});

describe('sideband loss and end reports', () => {
  it('reconnects a dropped sideband once with the same call and authorization', async () => {
    const ctx = await boot({ reconnectTimeoutMs: 500 });
    try {
      only(ctx).emit('close', { code: 1006 });
      await waitFor(() => ctx.sockets.length === 2);
      await delay(40);
      expect(ctx.sockets).toHaveLength(2);
      expect(ctx.headers[0]?.Authorization).toBe(`Bearer ${OPENAI}`);
      expect(ctx.headers[1]?.Authorization).toBe(ctx.headers[0]?.Authorization);
      expect(ctx.sockets[1]?.sent.some((line) => line.includes('session.update'))).toBe(false);
      expect(ctx.hangups).toHaveLength(0);
      const rows = await readJsonl(ctx.logPath);
      expect(rows.some((row) => row.event === 'sideband_reconnect' && row.ok === true)).toBe(true);
    } finally {
      await cleanup(ctx);
    }
  });

  it('hangs up the call when the reconnect does not open', async () => {
    const ctx = await boot({ second: 'fail', reconnectTimeoutMs: 2000, callId: 'rtc_reconnect_fail_01' });
    try {
      only(ctx).emit('close', { code: 1006 });
      await waitFor(() => ctx.hangups.some((url) => url.includes('/rtc_reconnect_fail_01/hangup')), 500);
      expect(ctx.sockets).toHaveLength(2);
      const rows = await readJsonl(ctx.logPath);
      expect(rows.filter((row) => row.event === 'call_summary')).toHaveLength(1);
      expect(rows.some((row) => row.event === 'hangup' && row.reason === 'reconnect_failed')).toBe(true);
    } finally {
      await cleanup(ctx);
    }
  });

  it('accepts a device end report and leaves secrets out of the log', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-rt-end-'));
    const logs: string[] = [];
    const hangups: string[] = [];
    const sockets: ScriptedSocket[] = [];
    const server = createApp({
      mealieUrl: 'http://127.0.0.1:9',
      mealieToken: 'mealie-token-SHOULD_NOT_leak_zz',
      passcode: 'correct-horse-battery',
      sessionSecret: '0123456789abcdef0123456789abcdef',
      staticDir: dir,
      stateDir: dir,
      log: (line) => logs.push(line),
      chef: {
        openAiApiKey: OPENAI,
        deviceToken: DEVICE,
        model: 'gpt-realtime-2.1',
        voice: 'alloy',
        eagerness: 'low',
        fetchImpl: async (url) => {
          const href = String(url);
          if (href.includes('/hangup')) {
            hangups.push(href);
            return new Response(null, { status: 200 });
          }
          return new Response(ANSWER, { status: 201, headers: { Location: '/v1/realtime/calls/rtc_end_report_call_01' } });
        },
        socketFactory: () => {
          const socket = new ScriptedSocket();
          sockets.push(socket);
          return socket;
        },
      },
    });
    try {
      const url = await listen(server);
      const denied = await fetch(`${url}/api/chef/calls/end`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: 'device-01ab', reason: 'idle' }),
      });
      expect(denied.status).toBe(401);
      const bad = await fetch(`${url}/api/chef/calls/end`, {
        method: 'POST',
        headers: { authorization: `Bearer ${DEVICE}`, 'content-type': 'application/json' },
        body: '{"reason":"idle"}',
      });
      expect(bad.status).toBe(400);

      const created = await fetch(`${url}/api/chef/calls`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${DEVICE}`,
          'content-type': 'application/sdp',
          'x-chef-session': 'device-01ab',
          'x-chef-boot': 'cold_boot',
          'x-chef-prev-call': 'rtc_prev_call',
        },
        body: `${OFFER}a=${OPENAI}\r\n`,
      });
      expect(created.status).toBe(201);
      const logPath = path.join(dir, 'chef-calls.jsonl');
      const opened = await readJsonl(logPath);
      expect(opened.some((row) => row.event === 'call_requested' && row.sid === 'device-01ab' && row.boot === 'cold_boot' && row.prevCall === 'rtc_prev_call')).toBe(true);

      const ended = await fetch(`${url}/api/chef/calls/end`, {
        method: 'POST',
        headers: { authorization: `Bearer ${DEVICE}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          session: 'device-01ab',
          reason: 'idle',
          durationMs: 12.9,
          lastEvent: 'peer.disconnected',
          cancelled: 2,
          err: 'session_expired',
          leak: OPENAI,
        }),
      });
      expect(ended.status).toBe(204);
      expect(await ended.text()).toBe('');
      expect(hangups.some((href) => href.endsWith('/rtc_end_report_call_01/hangup'))).toBe(true);

      const unknown = await fetch(`${url}/api/chef/calls/end`, {
        method: 'POST',
        headers: { authorization: `Bearer ${DEVICE}`, 'content-type': 'application/json' },
        body: JSON.stringify({ session: 'missing01', reason: 'nope' }),
      });
      expect(unknown.status).toBe(204);

      const rows = await readJsonl(logPath);
      const summaries = rows.filter((row) => row.event === 'call_summary');
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({ sid: 'device-01ab', endReason: 'idle' });
      expect(rows.some((row) => row.event === 'device_end' && row.sid === 'device-01ab' && row.reason === 'idle' && row.durationMs === 12 && row.lastEvent === 'peer.disconnected' && row.cancelled === 2 && row.err === 'session_expired')).toBe(true);
      expect(rows.some((row) => row.event === 'device_end' && row.sid === 'missing01' && row.reason === 'other')).toBe(true);
      const raw = await readFile(logPath, 'utf8');
      expect(raw).not.toContain(OPENAI);
      expect(raw).not.toContain(DEVICE);
      expect(logs.join('\n')).not.toContain(OPENAI);
      expect(logs.join('\n')).not.toContain(DEVICE);
    } finally {
      await stop(server);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('omits transcript text unless CHEF_LOG_TRANSCRIPTS is on, and redacts secrets', async () => {
    const redact = (line: string) => line.split(OPENAI).join('[redacted]').split(DEVICE).join('[redacted]');
    const hidden = await boot({
      redact,
      offer: `${OFFER}a=${OPENAI}\r\n`,
      prev: OPENAI,
    });
    try {
      const socket = only(hidden);
      socket.emit('message', {
        data: JSON.stringify({
          type: 'conversation.item.added',
          item: { id: 'console1', role: 'user', content: [{ type: 'input_text', text: PHRASE }] },
        }),
      });
      socket.emit('message', {
        data: JSON.stringify({
          type: 'conversation.item.added',
          item: { id: 'mic1', role: 'user', content: [{ type: 'input_audio', transcript: 'unique-audio-mackerel' }] },
        }),
      });
      socket.emit('message', {
        data: JSON.stringify(
          toolDone('resp_secret', [{ name: 'searchRecipes', callId: 'secret', arguments: { query: `${OPENAI} ${DEVICE}` } }]),
        ),
      });
      await waitFor(() => outputs(socket).length === 1);
      const hiddenRaw = await readFile(hidden.logPath, 'utf8');
      expect(hiddenRaw).not.toContain(PHRASE);
      expect(hiddenRaw).not.toContain('unique-audio-mackerel');
      expect(hiddenRaw).not.toContain(OPENAI);
      expect(hiddenRaw).not.toContain(DEVICE);
      expect(hidden.logs.join('\n')).not.toContain(OPENAI);
      expect(hidden.logs.join('\n')).not.toContain(DEVICE);
      const hiddenRows = await readJsonl(hidden.logPath);
      const noted = hiddenRows.find((row) => row.event === 'transcript');
      expect(noted?.text).toBeUndefined();
      expect(noted?.words).toBe(1);
    } finally {
      await cleanup(hidden);
    }

    const shown = await boot({ logTranscripts: true, redact, session: 'shown-001' });
    try {
      const socket = only(shown);
      socket.emit('message', {
        data: JSON.stringify({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: 'said',
          transcript: PHRASE,
        }),
      });
      socket.emit('message', {
        data: JSON.stringify({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: 'leak',
          transcript: `prefix ${OPENAI} suffix`,
        }),
      });
      await waitFor(async () => (await readJsonl(shown.logPath)).some((row) => row.event === 'transcript' && row.text === PHRASE));
      const raw = await readFile(shown.logPath, 'utf8');
      expect(raw).toContain(PHRASE);
      expect(raw).not.toContain(OPENAI);
      expect(raw).toContain('[redacted]');
      expect(shown.logs.join('\n')).not.toContain(OPENAI);
    } finally {
      await cleanup(shown);
    }
  });
});

describe('call report', () => {
  it('prints the last calls from a jsonl file', async () => {
    expect(defaultCallLogPath({})).toBe(path.join(path.resolve(fileURLToPath(new URL('../../state/', import.meta.url))), 'chef-calls.jsonl'));
    expect(defaultCallLogPath({ STATE_DIR: 'data/walmart' })).toBe(path.resolve('data/walmart/chef-calls.jsonl'));
    const sid = 'device-01ab';
    const jsonl = [
      { t: '2026-11-09T18:00:00.000Z', sid, ms: 10, event: 'call_requested' },
      { t: '2026-11-09T18:00:00.200Z', sid, ms: 180, event: 'answer_sent' },
      { t: '2026-11-09T18:00:01.000Z', sid, ms: 900, event: 'first_audio', audioMs: 100 },
      { t: '2026-11-09T18:00:02.000Z', sid, ms: 1900, event: 'first_audio', audioMs: 300 },
      {
        t: '2026-11-09T18:00:03.000Z',
        sid,
        ms: 3000,
        event: 'call_summary',
        durationMs: 3000,
        endReason: 'idle',
        userTurns: 2,
        responses: 3,
        cancelled: 1,
        overlaps: 0,
        tools: 1,
        toolErrors: 0,
        realtimeErrors: 0,
        continuationsSkipped: 1,
      },
      { t: '2026-11-09T18:00:03.100Z', sid, ms: 3100, event: 'device_end', reason: 'touch' },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n');
    const table = formatCallReport(jsonl, 10);
    expect(table).toContain(sid);
    expect(table).toContain('idle');
    expect(table).toMatch(/device[\s\S]*touch/);
    expect(table).toContain('3000');
    expect(table).toContain('200');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-rt-report-'));
    try {
      const file = path.join(dir, 'chef-calls.jsonl');
      await writeFile(file, jsonl);
      const script = fileURLToPath(new URL('../../server/chef/callReport.ts', import.meta.url));
      const result = spawnSync(process.execPath, ['--experimental-strip-types', script, file, '--last', '1'], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(sid);
      expect(result.stdout).toContain('median');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function cookbook(): RecipeIndex {
  const recipe: RecipeSummary = {
    id: ALFREDO,
    slug: 'garlic-butter-chicken-alfredo',
    name: 'Garlic Butter Chicken Alfredo',
    tags: [],
    tools: [],
    facets: [],
    foods: ['chicken', 'pasta'],
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  return {
    warm: async () => undefined,
    getIndex: async () => ({ recipes: [recipe], fetchedAt: '2026-01-01T00:00:00.000Z', stale: false }),
    getDetail: async () => {
      throw new Error('detail unused');
    },
    knownRecipeId: (id) => id.toLowerCase() === ALFREDO,
  };
}

async function makePlan(dir: string): Promise<MealPlanService> {
  return createMealPlan({
    stateDir: dir,
    now: () => Date.parse('2026-11-09T18:00:00.000Z'),
    log: () => undefined,
    recipes: { knownRecipeId: () => true },
    mealie: {
      async fetchLists() {
        return [];
      },
      async createShoppingList(name: string) {
        return { id: 'c9ef1722-de84-47d5-8778-603febff5d1d', name };
      },
      async addRecipesToList() {
        return undefined;
      },
      async fetchShoppingListRefs() {
        throw new Error('missing');
      },
    } as unknown as MealieClient,
  });
}

async function propose(socket: ScriptedSocket): Promise<string> {
  socket.emit('message', {
    data: JSON.stringify(toolDone('resp_propose', [{ name: 'proposeMealPlanChanges', callId: 'propose', arguments: { add: [{ recipeId: ALFREDO }] } }])),
  });
  await waitFor(() => outputs(socket).length === 1);
  const proposalId = (JSON.parse(outputs(socket)[0]?.output ?? '{}') as { data?: { proposalId?: string } }).data?.proposalId;
  if (!proposalId) throw new Error('missing proposal');
  socket.emit('message', {
    data: JSON.stringify({
      type: 'response.done',
      response: {
        id: 'resp_present',
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_audio', transcript: 'Add Alfredo?' }] }],
      },
    }),
  });
  return proposalId;
}

function sayYes(socket: ScriptedSocket, itemId: string): void {
  socket.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: itemId }) });
  socket.emit('message', {
    data: JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: itemId, transcript: 'yes' }),
  });
}

function applyDone(proposalId: string): Record<string, unknown> {
  return toolDone('resp_apply', [{ name: 'applyMealPlanChanges', callId: 'apply', arguments: { proposalId, confirmed: true } }]);
}

function toolDone(
  id: string,
  calls: { name: string; callId: string; arguments: unknown }[],
): Record<string, unknown> {
  return {
    type: 'response.done',
    response: {
      id,
      status: 'completed',
      output: calls.map((call) => ({
        type: 'function_call',
        name: call.name,
        call_id: call.callId,
        arguments: JSON.stringify(call.arguments),
      })),
    },
  };
}

function outputs(socket: ScriptedSocket): { output: string }[] {
  const rows: { output: string }[] = [];
  for (const line of socket.sent) {
    const parsed = JSON.parse(line) as { type?: string; item?: { output?: string } };
    if (parsed.type === 'conversation.item.create' && parsed.item?.output) rows.push({ output: parsed.item.output });
  }
  return rows;
}

function creates(socket: ScriptedSocket): number {
  return socket.sent.filter((line) => line.includes('"type":"response.create"')).length;
}

function sentPayloads(socket: ScriptedSocket): { type?: string }[] {
  return socket.sent.map((line) => JSON.parse(line) as { type?: string });
}

function only(ctx: Boot): ScriptedSocket {
  const socket = ctx.sockets[0];
  if (!socket) throw new Error('missing socket');
  return socket;
}

async function readJsonl(file: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(file, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function cleanup(ctx: Boot): Promise<void> {
  ctx.gateway.closeAll();
  await rm(ctx.dir, { recursive: true, force: true });
}

function post(
  handle: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
  body: string,
  headers: Record<string, string>,
): Promise<{ status: number }> {
  const server = http.createServer((req, res) => {
    void handle(req, res);
  });
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('no port'));
        return;
      }
      void fetch(`http://127.0.0.1:${address.port}/api/chef/calls`, { method: 'POST', headers, body })
        .then(async (response) => {
          await response.text();
          server.close();
          resolve({ status: response.status });
        })
        .catch(reject);
    });
  });
}

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('no port'));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function stop(server: http.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(ready: () => boolean | Promise<boolean>, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!(await ready())) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await delay(10);
  }
}
