import { mkdtemp, rm } from 'node:fs/promises';
import * as http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import type { RecipeDetail, RecipeSummary } from '../../shared/types.ts';
import { createApp } from '../../server/app.ts';
import type { ChefSocket, ChefSocketEvent } from '../../server/chef/realtime.ts';
import { createDisplayRegistry, formatTotalMinutes, type DisplaySummary } from '../../server/chef/displayState.ts';
import { createChefGateway, type ChefGateway } from '../../server/chef/gateway.ts';
import type { MealPlanService } from '../../server/mealPlan.ts';
import type { RecipeIndex } from '../../server/recipes.ts';
import { toolErr, toolOk, type ToolResult } from '../../server/chef/types.ts';
import type { ToolBatchEntry } from '../../server/chef/realtime.ts';

const DEVICE = 'device-token-0123456789abcdef0123456789abcdef';
const OPENAI = 'sk-test-SHOULD_NOT_leak_zz';
const SECRET = '0123456789abcdef0123456789abcdef';
const SID = 'display-session-1';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const OFFER = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const ANSWER = 'v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';

class ScriptedSocket implements ChefSocket {
  sent: string[] = [];
  private acked = false;
  private listeners = new Map<string, ((event: ChefSocketEvent) => void)[]>();

  close(): void {
    this.emit('close', { code: 1000 });
  }

  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: ChefSocketEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
    if (type === 'open') queueMicrotask(() => listener({}));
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

function details(
  recipe: { recipeId: string; name: string; timeText?: string; nutrition?: { basis: string; calories?: number; proteinGrams?: number } },
  ok = true,
): ToolBatchEntry {
  if (!ok) return { name: 'getRecipeDetails', result: toolErr('no_matches', 'No recipe has that id.') };
  return { name: 'getRecipeDetails', result: toolOk({ stale: false, recipe }) };
}

function succeeded(name: string): ToolBatchEntry {
  return { name, result: toolOk({ ok: true }) };
}

function summary(partial: DisplaySummary & { id?: string } = {}): DisplaySummary {
  return partial;
}

describe('display focus', () => {
  function registry(summaries: Record<string, DisplaySummary> = {}, now = () => 1_000) {
    return createDisplayRegistry({
      now,
      cardTtlMs: 180_000,
      resolveSummary: (id) => summaries[id] ?? null,
    });
  }

  it('follows the focus table for one response', () => {
    const recipes = {
      [A]: summary({ name: 'From the index', image: 'photo-a', timeText: '30 min', nutrition: { basis: 'per serving', calories: 1 } }),
    };
    const rows: { batch: ToolBatchEntry[]; mode: 'face' | 'recipe'; sequence: number; recipeId?: string }[] = [
      { batch: [details({ recipeId: A, name: 'Garlic Butter Chicken Alfredo' })], mode: 'recipe', sequence: 1, recipeId: A },
      { batch: [details({ recipeId: A, name: 'One' }), details({ recipeId: A, name: 'One again' })], mode: 'recipe', sequence: 1, recipeId: A },
      { batch: [details({ recipeId: A, name: 'One' }), succeeded('searchRecipes')], mode: 'recipe', sequence: 1, recipeId: A },
      { batch: [details({ recipeId: A, name: 'One' }), details({ recipeId: B, name: 'Two' })], mode: 'face', sequence: 0 },
      { batch: [succeeded('searchRecipes')], mode: 'face', sequence: 0 },
      { batch: [succeeded('getMealPlan')], mode: 'face', sequence: 0 },
      { batch: [succeeded('previewGroceryListAction')], mode: 'face', sequence: 0 },
      { batch: [succeeded('buildGroceryList')], mode: 'face', sequence: 0 },
      { batch: [details({ recipeId: A, name: 'Missing' }, false)], mode: 'face', sequence: 0 },
      { batch: [succeeded('proposeMealPlanChanges')], mode: 'face', sequence: 0 },
      { batch: [succeeded('applyMealPlanChanges')], mode: 'face', sequence: 0 },
      { batch: [succeeded('EndConversation'), succeeded('SetVolume')], mode: 'face', sequence: 0 },
    ];
    for (const row of rows) {
      const display = registry(recipes);
      display.open(SID);
      display.observe(SID, row.batch);
      const snap = display.get(SID, 1_000);
      expect(snap?.mode, row.batch.map((entry) => entry.name).join('+')).toBe(row.mode);
      expect(snap?.sequence).toBe(row.sequence);
      if (row.recipeId) expect(snap?.body).toMatchObject({ recipeId: row.recipeId });
    }

    const fromRecipe = registry(recipes);
    fromRecipe.open(SID);
    fromRecipe.observe(SID, [details({ recipeId: A, name: 'Garlic Butter Chicken Alfredo' })]);
    for (const name of ['searchRecipes', 'getMealPlan', 'previewGroceryListAction', 'buildGroceryList'] as const) {
      fromRecipe.observe(SID, [details({ recipeId: A, name: 'Garlic Butter Chicken Alfredo' })]);
      const sequence = fromRecipe.get(SID, 1_000)?.sequence ?? 0;
      fromRecipe.observe(SID, [succeeded(name)]);
      expect(fromRecipe.get(SID, 1_000), name).toMatchObject({ mode: 'face', sequence: sequence + 1 });
    }
  });

  it('returns to the face for a comparison and keeps the sequence when the same recipe is opened again', () => {
    let now = 5_000;
    const display = registry({ [A]: summary({ image: 'photo-a' }) }, () => now);
    display.open(SID);
    display.observe(SID, [details({ recipeId: A, name: 'Garlic Butter Chicken Alfredo', timeText: '40 min' })]);
    display.observe(SID, [details({ recipeId: A, name: 'Garlic Butter Chicken Alfredo', timeText: '45 min' })]);
    const again = display.get(SID, now);
    expect(again).toMatchObject({ mode: 'recipe', sequence: 1 });
    expect(again?.body).toMatchObject({ timeText: '45 min', expiresAt: new Date(now + 180_000).toISOString() });
    now = 9_000;
    display.observe(SID, [details({ recipeId: A, name: 'One' }), details({ recipeId: B, name: 'Two' })]);
    expect(display.get(SID, now)).toMatchObject({ mode: 'face', sequence: 2 });
  });

  it('expires a recipe card on read and does not bump the sequence twice', () => {
    let now = 10_000;
    const display = registry({}, () => now);
    display.open(SID);
    display.observe(SID, [details({ recipeId: A, name: 'Stew', timeText: '1 hr' })]);
    expect(display.get(SID, now + 180_000)?.mode).toBe('recipe');
    const expired = display.get(SID, now + 180_001);
    expect(expired).toMatchObject({ mode: 'face', sequence: 2, expired: true });
    expect(display.get(SID, now + 180_001)).toMatchObject({ mode: 'face', sequence: 2, expired: false });
  });

  it('shows per-serving nutrition only, and takes time and the photo flag from the index', () => {
    const display = registry({
      [A]: summary({ image: 'cache-key-9', totalMinutes: 80, nutrition: { basis: 'per recipe', calories: 9, proteinGrams: 9 } }),
      [B]: summary({ totalMinutes: 80, nutrition: { basis: 'unknown', proteinGrams: 30 } }),
    });
    display.open(SID);
    display.observe(SID, [
      details({
        recipeId: A,
        name: 'Garlic Butter Chicken Alfredo',
        nutrition: { basis: 'per serving', calories: 515, proteinGrams: 47 },
      }),
    ]);
    const perServing = display.get(SID, 1_000);
    expect(perServing?.body).toEqual({
      version: 1,
      sessionId: SID,
      sequence: 1,
      mode: 'recipe',
      recipeId: A,
      title: 'Garlic Butter Chicken Alfredo',
      proteinGrams: 47,
      calories: 515,
      nutritionBasis: 'per serving',
      timeText: '1 hr 20 min',
      hasPhoto: true,
      card: {
        path: `/api/chef/display/card?session=${SID}&sequence=1`,
        width: 320,
        height: 240,
        format: 'rgb565be',
        bytes: 153600,
      },
      expiresAt: new Date(1_000 + 180_000).toISOString(),
    });
    expect(perServing?.imageKey).toBe('cache-key-9');

    display.observe(SID, [details({ recipeId: B, name: 'Sunday Gravy', nutrition: { basis: 'unknown', proteinGrams: 30, calories: 900 } })]);
    const unknown = display.get(SID, 1_000);
    expect(unknown?.body).not.toHaveProperty('proteinGrams');
    expect(unknown?.body).not.toHaveProperty('calories');
    expect(unknown?.body).not.toHaveProperty('nutritionBasis');
    expect(unknown?.body).toMatchObject({ hasPhoto: false, timeText: '1 hr 20 min', title: 'Sunday Gravy' });
    expect(unknown).not.toHaveProperty('imageKey');
  });

  it('ignores a batch for an unknown or closed session and never throws', () => {
    const display = createDisplayRegistry({
      now: () => 1,
      resolveSummary: () => {
        throw new Error('index blew up');
      },
    });
    display.observe(SID, [details({ recipeId: A, name: 'Nope' })]);
    expect(display.get(SID, 1)).toBeNull();
    display.open(SID);
    const exploding = {
      name: 'getRecipeDetails',
      get result(): ToolResult {
        throw new Error('boom');
      },
    } as ToolBatchEntry;
    expect(() => display.observe(SID, [exploding])).not.toThrow();
    expect(display.get(SID, 1)).toMatchObject({ mode: 'face', sequence: 0 });
    display.observe(SID, [details({ recipeId: A, name: 'Still here' })]);
    expect(display.get(SID, 1)?.mode).toBe('recipe');
    display.close(SID);
    display.observe(SID, [details({ recipeId: B, name: 'Late' })]);
    expect(display.get(SID, 1)).toBeNull();
  });

  it('formats a minute count like the card facts line', () => {
    expect(formatTotalMinutes(80)).toBe('1 hr 20 min');
    expect(formatTotalMinutes(60)).toBe('1 hr');
    expect(formatTotalMinutes(45)).toBe('45 min');
    expect(formatTotalMinutes(0)).toBeUndefined();
  });
});

describe('display routes', () => {
  it('polls, rejects the browser cookie, and serves only the current card', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-display-'));
    const logs: string[] = [];
    const sockets: ScriptedSocket[] = [];
    const red = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer();
    const blue = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 0, g: 0, b: 255 } } }).png().toBuffer();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const images = new Map<string, Buffer>([[A, red], [B, blue]]);
    try {
      const gateway = createChefGateway({
        openAiApiKey: OPENAI,
        deviceToken: DEVICE,
        model: 'gpt-realtime-2.1',
        voice: 'alloy',
        eagerness: 'low',
        recipes: cookbook(),
        mealPlan: unusedPlan(),
        log: (line) => {
          if (line.includes(' display ')) throw new Error('display fault');
          logs.push(line);
        },
        callLogPath: path.join(dir, 'chef-calls.jsonl'),
        settleMs: 20,
        maxWaitMs: 200,
        mealie: {
          fetchRecipeImage: async (recipeId) => {
            await gate;
            const bytes = images.get(recipeId) ?? red;
            return { contentType: 'image/webp', body: Readable.toWeb(Readable.from([bytes])) as ReadableStream<Uint8Array> };
          },
        },
        fetchImpl: async (url) => {
          if (String(url).includes('/hangup')) return new Response(null, { status: 200 });
          return new Response(ANSWER, { status: 201, headers: { Location: '/v1/realtime/calls/rtc_display_test' } });
        },
        socketFactory: () => {
          const socket = new ScriptedSocket();
          sockets.push(socket);
          return socket;
        },
      });
      const server = await listen(gateway);
      const auth = { authorization: `Bearer ${DEVICE}` };
      const missing = await fetch(`${server.url}/api/chef/display?session=${SID}&after=0`);
      expect(missing.status).toBe(401);
      const created = await fetch(`${server.url}/api/chef/calls`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/sdp', 'x-chef-session': SID },
        body: OFFER,
      });
      expect(created.status).toBe(201);
      const face = await fetch(`${server.url}/api/chef/display?session=${SID}&after=0`, { headers: auth });
      expect(face.status).toBe(204);
      const stale = await fetch(`${server.url}/api/chef/display?session=${SID}&after=0`, { headers: auth });
      expect(stale.status).toBe(204);
      expect((await fetch(`${server.url}/api/chef/display?session=short&after=0`, { headers: auth })).status).toBe(400);
      expect((await fetch(`${server.url}/api/chef/display?session=${SID}&after=nope`, { headers: auth })).status).toBe(400);
      expect((await fetch(`${server.url}/api/chef/display?session=not-a-live-call&after=0`, { headers: auth })).status).toBe(404);
      expect((await fetch(`${server.url}/api/chef/display?session=${SID}&after=0`, { method: 'POST', headers: auth })).status).toBe(405);

      const socket = sockets[0];
      if (!socket) throw new Error('missing socket');
      emitTool(socket, 'getRecipeDetails', { recipeId: A }, 'call_a');
      await waitFor(() => socket.sent.some((line) => line.includes('function_call_output') && line.includes('Garlic Butter')));
      const shown = await fetch(`${server.url}/api/chef/display?session=${SID}&after=0`, { headers: auth });
      expect(shown.status).toBe(200);
      expect(shown.headers.get('cache-control')).toBe('no-store');
      const body = (await shown.json()) as { sequence: number; mode: string; hasPhoto: boolean; card: { bytes: number; path: string } };
      expect(body).toMatchObject({
        version: 1,
        sessionId: SID,
        sequence: 1,
        mode: 'recipe',
        recipeId: A,
        title: 'Garlic Butter Chicken Alfredo',
        proteinGrams: 54,
        calories: 640,
        nutritionBasis: 'per serving',
        hasPhoto: true,
      });
      expect(body.card).toMatchObject({ width: 320, height: 240, format: 'rgb565be', bytes: 153600 });
      expect((await fetch(`${server.url}/api/chef/display?session=${SID}&after=1`, { headers: auth })).status).toBe(204);

      const faceCard = await fetch(`${server.url}/api/chef/display/card?session=${SID}&sequence=0`, { headers: auth });
      expect(faceCard.status).toBe(409);
      const oldCard = fetch(`${server.url}/api/chef/display/card?session=${SID}&sequence=1`, { headers: auth });
      emitTool(socket, 'getRecipeDetails', { recipeId: B }, 'call_b');
      await waitFor(() => socket.sent.filter((line) => line.includes('function_call_output')).length >= 2);
      release();
      expect((await oldCard).status).toBe(409);
      const latest = await fetch(`${server.url}/api/chef/display/card?session=${SID}&sequence=2`, { headers: auth });
      expect(latest.status).toBe(200);
      expect(latest.headers.get('content-type')).toBe('application/octet-stream');
      expect(latest.headers.get('content-length')).toBe('153600');
      expect(latest.headers.get('x-chef-card')).toBe('rgb565be;320x240');
      expect(latest.headers.get('cache-control')).toBe('no-store');
      expect(latest.headers.get('x-content-type-options')).toBe('nosniff');
      const bytes = Buffer.from(await latest.arrayBuffer());
      expect(bytes).toHaveLength(153600);
      expect(bytes[0]).toBe(0x00);
      expect(bytes[1]).toBe(0x1f);
      expect(socket.sent.some((line) => line.includes('"type":"response.create"'))).toBe(true);
      expect(logs.join('\n')).not.toContain(OPENAI);
      expect(logs.join('\n')).not.toContain(DEVICE);

      const ended = await fetch(`${server.url}/api/chef/calls/end`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ session: SID, reason: 'touch' }),
      });
      expect(ended.status).toBe(204);
      emitTool(socket, 'getRecipeDetails', { recipeId: A }, 'call_late');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect((await fetch(`${server.url}/api/chef/display?session=${SID}&after=0`, { headers: auth })).status).toBe(404);
      await server.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('removes the display when the sideband closes and returns 503 when a card cannot be composed', async () => {
    const sockets: ScriptedSocket[] = [];
    const gateway = createChefGateway({
      openAiApiKey: OPENAI,
      deviceToken: DEVICE,
      model: 'gpt-realtime-2.1',
      voice: 'alloy',
      eagerness: 'low',
      recipes: cookbook(),
      mealPlan: unusedPlan(),
      settleMs: 20,
      maxWaitMs: 200,
      prepareCard: async () => {
        throw new Error('compose');
      },
      fetchImpl: async () => new Response(ANSWER, { status: 201, headers: { Location: '/v1/realtime/calls/rtc_display_close' } }),
      socketFactory: () => {
        const socket = new ScriptedSocket();
        sockets.push(socket);
        return socket;
      },
    });
    const server = await listen(gateway);
    const auth = { authorization: `Bearer ${DEVICE}` };
    expect((await fetch(`${server.url}/api/chef/calls`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/sdp', 'x-chef-session': SID },
      body: OFFER,
    })).status).toBe(201);
    const socket = sockets[0];
    if (!socket) throw new Error('missing socket');
    emitTool(socket, 'getRecipeDetails', { recipeId: A }, 'call_fail');
    await waitFor(() => socket.sent.some((line) => line.includes('function_call_output')));
    const failed = await fetch(`${server.url}/api/chef/display/card?session=${SID}&sequence=1`, { headers: auth });
    expect(failed.status).toBe(503);
    gateway.closeAll();
    expect((await fetch(`${server.url}/api/chef/display?session=${SID}&after=0`, { headers: auth })).status).toBe(404);
    await server.close();
  });

  it('locks out after repeated failures and does not count polls against the call budget', async () => {
    const gateway = createChefGateway({
      openAiApiKey: OPENAI,
      deviceToken: DEVICE,
      model: 'gpt-realtime-2.1',
      voice: 'alloy',
      eagerness: 'low',
      recipes: cookbook(),
      mealPlan: unusedPlan(),
      fetchImpl: async () => new Response(ANSWER, { status: 201, headers: { Location: '/v1/realtime/calls/rtc_display_lock' } }),
      socketFactory: () => new ScriptedSocket(),
    });
    const server = await listen(gateway);
    const session = 'lock-session-1';
    const created = await fetch(`${server.url}/api/chef/calls`, {
      method: 'POST',
      headers: { authorization: `Bearer ${DEVICE}`, 'content-type': 'application/sdp', 'x-chef-session': session },
      body: OFFER,
    });
    expect(created.status).toBe(201);
    for (let i = 0; i < 12; i += 1) {
      const poll = await fetch(`${server.url}/api/chef/display?session=${session}&after=0`, {
        headers: { authorization: `Bearer ${DEVICE}` },
      });
      expect(poll.status).toBe(204);
    }
    const again = await fetch(`${server.url}/api/chef/calls`, {
      method: 'POST',
      headers: { authorization: `Bearer ${DEVICE}`, 'content-type': 'application/sdp', 'x-chef-session': 'lock-session-2' },
      body: OFFER,
    });
    expect(again.status).toBe(201);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const denied = await fetch(`${server.url}/api/chef/display?session=${session}&after=0`, {
        headers: { authorization: 'Bearer wrong-token' },
      });
      expect(denied.status).toBe(attempt < 5 ? 401 : 429);
    }
    await server.close();
    gateway.closeAll();
  });

  it('hides the routes when Chef is off, rejects a cookie, and logs only failed polls', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-display-app-'));
    const logs: string[] = [];
    const sockets: ScriptedSocket[] = [];
    try {
      const disabled = createApp({ ...appConfig(dir, logs) });
      const disabledUrl = await listenApp(disabled);
      expect((await fetch(`${disabledUrl}/api/chef/display?session=${SID}&after=0`)).status).toBe(404);
      expect((await fetch(`${disabledUrl}/api/chef/display/card?session=${SID}&sequence=1`)).status).toBe(404);
      await stop(disabled);

      const server = createApp({
        ...appConfig(dir, logs),
        chef: {
          openAiApiKey: OPENAI,
          deviceToken: DEVICE,
          model: 'gpt-realtime-2.1',
          voice: 'alloy',
          eagerness: 'low',
          fetchImpl: async () => new Response(ANSWER, { status: 201, headers: { Location: '/v1/realtime/calls/rtc_display_app' } }),
          socketFactory: () => {
            const socket = new ScriptedSocket();
            sockets.push(socket);
            return socket;
          },
        },
      });
      const url = await listenApp(server);
      const login = await fetch(`${url}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ passcode: 'correct-horse-battery' }),
      });
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      expect(cookie).toContain('=');
      const asBrowser = await fetch(`${url}/api/chef/display?session=${SID}&after=0`, { headers: { cookie } });
      expect(asBrowser.status).toBe(401);
      const created = await fetch(`${url}/api/chef/calls`, {
        method: 'POST',
        headers: { authorization: `Bearer ${DEVICE}`, 'content-type': 'application/sdp', 'x-chef-session': SID },
        body: OFFER,
      });
      expect(created.status).toBe(201);
      const poll = await fetch(`${url}/api/chef/display?session=${SID}&after=0`, { headers: { authorization: `Bearer ${DEVICE}` } });
      expect(poll.status).toBe(204);
      const health = await fetch(`${url}/api/health`);
      expect(health.status).toBe(200);
      const denied = await fetch(`${url}/api/chef/display?session=${SID}&after=0`, { headers: { authorization: 'Bearer wrong-token' } });
      expect(denied.status).toBe(401);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const blob = logs.join('\n');
      expect(blob).not.toContain(`GET /api/chef/display 204`);
      expect(blob).toContain('GET /api/chef/display 401');
      expect(blob).toContain('GET /api/health 200');
      expect(blob).not.toContain(OPENAI);
      expect(blob).not.toContain(DEVICE);
      await stop(server);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function cookbook(): RecipeIndex {
  const recipes = [alfredo(), chili()];
  return {
    warm: async () => undefined,
    getIndex: async () => ({ recipes, fetchedAt: '2026-01-01T00:00:00.000Z', stale: false }),
    getDetail: async (slug) => {
      const found = recipes.find((recipe) => recipe.slug === slug);
      if (!found) throw new Error('missing');
      return detail(found);
    },
    knownRecipeId: (id) => recipes.some((recipe) => recipe.id === id.toLowerCase()),
  };
}

function alfredo(): RecipeSummary {
  return recipe({
    id: A,
    slug: 'garlic-butter-chicken-alfredo',
    name: 'Garlic Butter Chicken Alfredo',
    image: 'alfredo-photo',
    timeText: '40 min',
    nutrition: { basis: 'per serving', calories: 640, proteinGrams: 54 },
  });
}

function chili(): RecipeSummary {
  return recipe({
    id: B,
    slug: 'weeknight-chili',
    name: 'Weeknight Chili',
    image: 'chili-photo',
    timeText: '55 min',
    nutrition: { basis: 'per serving', calories: 420, proteinGrams: 35 },
  });
}

function recipe(fields: Partial<RecipeSummary> & Pick<RecipeSummary, 'id' | 'slug' | 'name'>): RecipeSummary {
  return { tags: [], tools: [], facets: [], foods: [], createdAt: '2026-01-01T00:00:00.000Z', ...fields };
}

function detail(summary: RecipeSummary): RecipeDetail {
  return { ...summary, ingredients: [{ display: '1 lb chicken' }], steps: [{ text: 'Cook it.' }], notes: [] };
}

function unusedPlan(): MealPlanService {
  const fail = async () => {
    throw new Error('meal plan should not be used');
  };
  return { get: fail, add: fail, update: fail, remove: fail, reorder: fail, reset: fail, grocery: fail };
}

function emitTool(socket: ScriptedSocket, name: string, args: unknown, callId: string): void {
  socket.emit('message', {
    data: JSON.stringify({
      type: 'response.done',
      response: {
        status: 'completed',
        output: [{ type: 'function_call', name, call_id: callId, arguments: JSON.stringify(args) }],
      },
    }),
  });
}

function appConfig(dir: string, logs: string[]) {
  return {
    mealieUrl: 'http://127.0.0.1:9',
    mealieToken: 'mealie-token-SHOULD_NOT_leak_zz',
    passcode: 'correct-horse-battery',
    sessionSecret: SECRET,
    staticDir: dir,
    stateDir: dir,
    log: (line: string) => logs.push(line),
  };
}

function listen(gateway: ChefGateway): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/api/chef/display/card') {
      void gateway.handleDisplayCard(req, res, url);
      return;
    }
    if (url.pathname === '/api/chef/display') {
      void gateway.handleDisplay(req, res, url);
      return;
    }
    if (url.pathname === '/api/chef/calls/end') {
      void gateway.handleEnd(req, res);
      return;
    }
    void gateway.handle(req, res);
  });
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('no port'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}

function listenApp(server: http.Server): Promise<string> {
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

async function waitFor(ready: () => boolean): Promise<void> {
  const start = Date.now();
  while (!ready()) {
    if (Date.now() - start > 1_000) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
