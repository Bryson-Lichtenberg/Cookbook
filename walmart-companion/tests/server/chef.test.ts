import { mkdtemp, rm } from 'node:fs/promises';
import * as http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { RecipeDetail, RecipeSummary } from '../../shared/types.ts';
import { createApp } from '../../server/app.ts';
import type { ChefSocket, ChefSocketEvent } from '../../server/chef/realtime.ts';
import { createChefGateway } from '../../server/chef/gateway.ts';
import { createRealtimeCall } from '../../server/chef/signaling.ts';
import { attachTextChef } from '../../server/chef/textSession.ts';
import { resolveRecipeRef } from '../../server/chef/recipeTools.ts';
import { createChefSession, type ChefSession } from '../../server/chef/session.ts';
import { createChefRuntime, type ChefRuntime } from '../../server/chef/tools.ts';
import { ApiResponseError } from '../../server/errors.ts';
import { createMealPlan } from '../../server/mealPlan.ts';
import type { MealieClient } from '../../server/mealie.ts';
import type { RecipeIndex } from '../../server/recipes.ts';

const SECRET = '0123456789abcdef0123456789abcdef';
const DEVICE = 'device-token-0123456789abcdef0123456789abcdef';
const OPENAI = 'sk-test-SHOULD_NOT_leak_zz';
const ALFREDO = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const CHIPOTLE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const CAKE = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
const STEW = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4';

/** Chef finished a spoken reply, which presents the newest proposal. */
function spoke(runtime: ChefRuntime, session: ChefSession): void {
  runtime.noteAssistantReply(session, { status: 'completed', spoke: true, calledTools: false });
}

const OFFER = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const ANSWER = 'v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';

function recipe(fields: Partial<RecipeSummary> & Pick<RecipeSummary, 'id' | 'slug' | 'name'>): RecipeSummary {
  return {
    tags: [],
    tools: [],
    facets: [],
    foods: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...fields,
  };
}

const alfredo = recipe({
  id: ALFREDO,
  slug: 'garlic-butter-chicken-alfredo',
  name: 'Garlic Butter Chicken Alfredo',
  book: 'Stealth Health',
  foods: ['chicken', 'pasta'],
  nutrition: { basis: 'per serving', calories: 640, proteinGrams: 54 },
  facets: [
    { group: 'meal', value: 'Main', inferred: false },
    { group: 'method', value: 'Slow Cooker', inferred: false },
    { group: 'use', value: 'High protein', inferred: false },
  ],
});
const chipotle = recipe({
  id: CHIPOTLE,
  slug: 'cheesy-chipotle-chicken-pasta',
  name: 'Cheesy Chipotle Chicken Pasta',
  foods: ['chicken', 'pasta'],
  nutrition: { basis: 'per serving', calories: 710, proteinGrams: 58 },
  facets: [
    { group: 'meal', value: 'Main', inferred: false },
    { group: 'method', value: 'Stovetop', inferred: true },
    { group: 'use', value: 'High protein', inferred: false },
  ],
});
const cake = recipe({
  id: CAKE,
  slug: 'chocolate-cake',
  name: 'Chocolate Cake',
  nutrition: { basis: 'per recipe', calories: 4000, proteinGrams: 40 },
  facets: [{ group: 'meal', value: 'Dessert', inferred: false }],
});
const stew = recipe({
  id: STEW,
  slug: 'beef-stew',
  name: 'Beef Stew',
  nutrition: { basis: 'unknown', proteinGrams: 30 },
  facets: [{ group: 'method', value: 'Slow Cooker', inferred: false }],
});

function detail(summary: RecipeSummary, notes: RecipeDetail['notes'] = []): RecipeDetail {
  return {
    ...summary,
    ingredients: [{ display: '1 lb chicken' }, { display: 'pasta' }],
    steps: [{ text: 'Cook it slowly.' }],
    notes,
  };
}

function catalog(): { index: RecipeIndex; recipes: RecipeSummary[] } {
  const recipes = [alfredo, chipotle, cake, stew];
  const details = new Map<string, RecipeDetail>([
    [alfredo.slug, detail(alfredo, [{ title: 'Review before cooking', text: 'Check the cream measurement.' }])],
    [chipotle.slug, detail(chipotle)],
    [cake.slug, detail(cake)],
    [stew.slug, detail(stew)],
  ]);
  let stale = false;
  let down = false;
  const index: RecipeIndex = {
    warm: async () => undefined,
    getIndex: async () => {
      if (down) {
        const err = new Error('mealie down');
        Object.assign(err, { mealieCode: 'mealie_unavailable', httpStatus: 503 });
        throw err;
      }
      return { recipes, fetchedAt: '2026-01-01T00:00:00.000Z', stale };
    },
    getDetail: async (slug) => {
      const found = details.get(slug);
      if (!found) throw new ApiResponseError('recipe_not_found', 404, 'Recipe not found');
      return found;
    },
    knownRecipeId: (id) => recipes.some((item) => item.id.toLowerCase() === id.toLowerCase()),
  };
  return {
    recipes,
    index: Object.assign(index, {
      setStale(value: boolean) {
        stale = value;
      },
      setDown(value: boolean) {
        down = value;
      },
    }),
  };
}

function mealieStub(): MealieClient & { adds: number } {
  const lists: { id: string; name: string; recipes: { recipeId: string; qty: number }[] }[] = [];
  const stub = {
    adds: 0,
    async fetchLists() {
      return lists.map((list) => ({ id: list.id, name: list.name }));
    },
    async createShoppingList(name: string) {
      const list = { id: 'c9ef1722-de84-47d5-8778-603febff5d1d', name, recipes: [] };
      lists.push(list);
      return { id: list.id, name };
    },
    async addRecipesToList(listId: string, entries: { recipeId: string; recipeIncrementQuantity: number }[]) {
      stub.adds += 1;
      const list = lists.find((item) => item.id === listId);
      if (!list) throw new Error('missing list');
      for (const entry of entries) list.recipes.push({ recipeId: entry.recipeId, qty: entry.recipeIncrementQuantity });
    },
    async fetchShoppingListRefs(listId: string) {
      const list = lists.find((item) => item.id === listId);
      if (!list) {
        const err = new Error('missing');
        Object.assign(err, { mealieCode: 'list_not_found', httpStatus: 404 });
        throw err;
      }
      return {
        id: list.id,
        name: list.name,
        quantities: new Map(list.recipes.map((entry) => [entry.recipeId, entry.qty])),
      };
    },
  };
  return stub as MealieClient & { adds: number };
}

async function planService(stateDir: string, mealie: MealieClient) {
  return createMealPlan({
    stateDir,
    now: () => Date.parse('2026-11-09T18:00:00.000Z'),
    log: () => undefined,
    recipes: { knownRecipeId: () => true },
    mealie,
  });
}

class FakeSocket implements ChefSocket {
  sent: string[] = [];
  closed = false;
  private acked = false;
  private listeners = new Map<string, ((event: ChefSocketEvent) => void)[]>();

  close(): void {
    this.closed = true;
    this.emit('close', {});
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
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function dataOf(result: { ok: true; data: Record<string, unknown> } | { ok: false }): Record<string, unknown> {
  if (!result.ok) throw new Error('expected a tool success');
  return result.data;
}

describe('chef tools', () => {
  it('searches per-serving nutrition, keeps inferred methods, and remembers order', async () => {
    const { index } = catalog();
    const runtime = createChefRuntime({ recipes: index, mealPlan: unusedPlan() });
    const session = runtime.openSession();
    const found = await runtime.execute(session, 'searchRecipes', {
      query: 'pasta',
      proteinMinGrams: 35,
      method: 'slow cooker',
    });
    const data = dataOf(found);
    const recipes = data.recipes as { name: string; position: number; methods: { inferred: boolean }[] }[];
    expect(recipes.map((item) => item.name)).toEqual(['Garlic Butter Chicken Alfredo']);
    expect(data.excludedWithoutPerServingNutrition).toBe(0);

    const broader = dataOf(
      await runtime.execute(session, 'searchRecipes', { query: 'chicken pasta', proteinMinGrams: 35, limit: 4 }),
    );
    const names = (broader.recipes as { name: string; methods: { value: string; inferred: boolean }[] }[]).map(
      (item) => item.name,
    );
    expect(names).toEqual(['Cheesy Chipotle Chicken Pasta', 'Garlic Butter Chicken Alfredo']);
    const chipotleHit = (broader.recipes as { methods: { value: string; inferred: boolean }[] }[])[0];
    expect(chipotleHit?.methods).toEqual([{ value: 'Stovetop', inferred: true }]);

    const second = dataOf(await runtime.execute(session, 'getRecipeDetails', { position: 2 }));
    expect((second.recipe as { name: string }).name).toBe('Garlic Butter Chicken Alfredo');
    expect((second.recipe as { reviewBeforeCooking: { title: string }[] }).reviewBeforeCooking[0]?.title).toBe(
      'Review before cooking',
    );
  });

  it('skips recipes already offered when asked for something else', async () => {
    const { index } = catalog();
    const runtime = createChefRuntime({ recipes: index, mealPlan: unusedPlan() });
    const session = runtime.openSession();
    const first = dataOf(await runtime.execute(session, 'searchRecipes', { query: 'pasta', limit: 1 }));
    const shown = (first.recipes as { name: string }[]).map((item) => item.name);
    const again = dataOf(await runtime.execute(session, 'searchRecipes', { query: 'pasta', excludeOffered: true }));
    const next = (again.recipes as { name: string }[]).map((item) => item.name);
    expect(shown).toHaveLength(1);
    expect(next.length).toBeGreaterThan(0);
    expect(next).not.toContain(shown[0]);
  });

  it('rejects a per-recipe number as if it were per serving and reports an outage', async () => {
    const box = catalog();
    const runtime = createChefRuntime({ recipes: box.index, mealPlan: unusedPlan() });
    const session = runtime.openSession();
    const filtered = await runtime.execute(session, 'searchRecipes', { query: '', proteinMinGrams: 35 });
    expect(filtered.ok).toBe(true);
    if (filtered.ok) {
      const names = (filtered.data.recipes as { name: string }[]).map((item) => item.name);
      expect(names).not.toContain('Chocolate Cake');
      expect(names).not.toContain('Beef Stew');
      expect(filtered.data.excludedWithoutPerServingNutrition).toBe(2);
    }
    (box.index as RecipeIndex & { setDown: (value: boolean) => void }).setDown(true);
    const down = await runtime.execute(session, 'searchRecipes', { query: 'pasta' });
    expect(down).toMatchObject({ ok: false, error: 'mealie_unavailable' });
  });

  it('proposes, confirms once under duplicate and concurrent delivery, and then reads the plan', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-plan-'));
    try {
      const mealie = mealieStub();
      const mealPlan = await planService(dir, mealie);
      const { index } = catalog();
      let adds = 0;
      const counting = {
        ...mealPlan,
        add: async (body: unknown) => {
          adds += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
          return mealPlan.add(body);
        },
      };
      const runtime = createChefRuntime({ recipes: index, mealPlan: counting });
      const session = runtime.openSession();
      await runtime.execute(session, 'searchRecipes', { query: 'chicken pasta', proteinMinGrams: 35 });
      const proposed = dataOf(
        await runtime.execute(session, 'proposeMealPlanChanges', {
          add: [{ position: 1 }, { name: 'alfredo' }],
        }),
      );
      expect(proposed.summary).toMatch(/Cheesy Chipotle Chicken Pasta/);
      expect(proposed.summary).toMatch(/Garlic Butter Chicken Alfredo/);
      const denied = await runtime.execute(session, 'applyMealPlanChanges', { proposalId: proposed.proposalId });
      expect(denied).toMatchObject({ ok: false, error: 'not_confirmed' });
      expect(adds).toBe(0);

      spoke(runtime, session);
      runtime.noteUserTurn(session, 'yes');
      const args = { proposalId: proposed.proposalId, confirmed: true };
      const [first, second] = await Promise.all([
        runtime.execute(session, 'applyMealPlanChanges', args),
        runtime.execute(session, 'applyMealPlanChanges', args),
      ]);
      expect(first.ok && second.ok).toBe(true);
      expect(adds).toBe(2);
      const again = await runtime.execute(session, 'applyMealPlanChanges', args);
      expect(again).toEqual(first);
      expect(adds).toBe(2);

      const plan = dataOf(await runtime.execute(session, 'getMealPlan', {}));
      expect(plan.entries).toEqual([
        expect.objectContaining({ name: 'Cheesy Chipotle Chicken Pasta', scale: 1 }),
        expect.objectContaining({ name: 'Garlic Butter Chicken Alfredo', scale: 1 }),
      ]);

      const preview = dataOf(await runtime.execute(session, 'previewGroceryListAction', {}));
      expect(preview.action).toBe('create');
      spoke(runtime, session);
      runtime.noteUserTurn(session, 'yes please');
      const built = dataOf(
        await runtime.execute(session, 'buildGroceryList', { proposalId: preview.proposalId, confirmed: true }),
      );
      expect(built.action).toBe('created');
      const repeat = dataOf(
        await runtime.execute(session, 'previewGroceryListAction', {}),
      );
      spoke(runtime, session);
      runtime.noteUserTurn(session, 'yes');
      const againBuilt = dataOf(
        await runtime.execute(session, 'buildGroceryList', { proposalId: repeat.proposalId, confirmed: true }),
      );
      expect(againBuilt.action).toBe('unchanged');
      expect(mealie.adds).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('asks when a name matches more than one recipe', async () => {
    const { index } = catalog();
    const runtime = createChefRuntime({ recipes: index, mealPlan: unusedPlan() });
    const session = runtime.openSession();
    const result = await runtime.execute(session, 'getRecipeDetails', { name: 'chicken' });
    expect(result).toMatchObject({ ok: false, error: 'ambiguous' });
  });
});

describe('chef sideband', () => {
  it('deduplicates a function call and does not run a tool after the socket closes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-sideband-'));
    try {
      const mealie = mealieStub();
      const mealPlan = await planService(dir, mealie);
      const { index } = catalog();
      let adds = 0;
      const gateway = createChefGateway({
        openAiApiKey: OPENAI,
        deviceToken: DEVICE,
        model: 'gpt-realtime-2.1',
        voice: 'alloy',
        eagerness: 'low',
        recipes: index,
        mealPlan: {
          ...mealPlan,
          add: async (body: unknown) => {
            adds += 1;
            return mealPlan.add(body);
          },
        },
        fetchImpl: async () =>
          new Response(ANSWER, { status: 201, headers: { Location: '/v1/realtime/calls/rtc_sideband_test_call' } }),
        socketFactory: () => socket,
      });
      const socket = new FakeSocket();
      const response = await invoke(gateway.handle, OFFER, DEVICE);
      expect(response.status).toBe(201);
      expect(await response.text()).toBe(ANSWER);
      expect(socket.sent.some((line) => line.includes('searchRecipes') && line.includes('EndConversation'))).toBe(true);
      expect(socket.sent.join('\n')).not.toContain(OPENAI);

      const call = {
        type: 'response.function_call_arguments.done',
        name: 'proposeMealPlanChanges',
        call_id: 'call_1',
        arguments: JSON.stringify({ add: [{ recipeId: ALFREDO }] }),
      };
      socket.emit('message', { data: JSON.stringify(call) });
      socket.emit('message', {
        data: JSON.stringify({
          type: 'response.done',
          response: { output: [{ type: 'function_call', name: call.name, call_id: call.call_id, arguments: call.arguments }] },
        }),
      });
      await waitFor(() => socket.sent.filter((line) => line.includes('function_call_output')).length === 1);
      const output = socket.sent.filter((line) => line.includes('function_call_output'));
      expect(output).toHaveLength(1);
      expect(output[0]).toContain('proposalId');

      const apply = JSON.parse(output[0] ?? '{}') as { item: { output: string } };
      const proposalId = (JSON.parse(apply.item.output) as { data: { proposalId: string } }).data.proposalId;
      socket.emit('message', {
        data: JSON.stringify({
          type: 'response.done',
          response: {
            status: 'completed',
            output: [
              {
                type: 'function_call',
                name: 'applyMealPlanChanges',
                call_id: 'call_2',
                arguments: JSON.stringify({ proposalId, confirmed: true }),
              },
            ],
          },
        }),
      });
      socket.emit('close', {});
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(adds).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not write the meal plan for an unknown proposal', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-inflight-'));
    try {
      const mealie = mealieStub();
      const mealPlan = await planService(dir, mealie);
      const { index } = catalog();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let adds = 0;
      const socket = new FakeSocket();
      const gateway = createChefGateway({
        openAiApiKey: OPENAI,
        deviceToken: DEVICE,
        model: 'gpt-realtime-2.1',
        voice: 'alloy',
        eagerness: 'low',
        recipes: index,
        mealPlan: {
          ...mealPlan,
          add: async (body: unknown) => {
            adds += 1;
            await gate;
            return mealPlan.add(body);
          },
        },
        fetchImpl: async () =>
          new Response(ANSWER, { status: 201, headers: { Location: '/v1/realtime/calls/rtc_inflight_test_call' } }),
        socketFactory: () => socket,
      });
      const pending = await invoke(gateway.handle, OFFER, DEVICE);
      expect(pending.status).toBe(201);
      const runtimeProbe = createChefRuntime({ recipes: index, mealPlan });
      const probe = runtimeProbe.openSession();
      const proposed = dataOf(await runtimeProbe.execute(probe, 'proposeMealPlanChanges', { add: [{ recipeId: ALFREDO }] }));
      socket.emit('message', {
        data: JSON.stringify({
          type: 'response.done',
          response: {
            status: 'completed',
            output: [
              {
                type: 'function_call',
                name: 'applyMealPlanChanges',
                call_id: 'call_apply',
                arguments: JSON.stringify({ proposalId: 'mp_does-not-exist', confirmed: true }),
              },
            ],
          },
        }),
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(socket.sent.filter((line) => line.includes('function_call_output')).join('\n')).toContain('proposal_not_found');
      void proposed;
      release();
      expect(adds).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('chef signaling route', () => {
  it('sends the SDP offer as a plain multipart field', async () => {
    let body = '';
    await createRealtimeCall({
      apiKey: OPENAI,
      sdpOffer: OFFER,
      session: { type: 'realtime', model: 'gpt-realtime-2.1' },
      fetchImpl: async (_url, init) => {
        body = await new Request('https://example.invalid/calls', init).text();
        return new Response(ANSWER, {
          status: 201,
          headers: { Location: '/v1/realtime/calls/rtc_form_field_test_01' },
        });
      },
    });
    expect(body).toContain('name="sdp"');
    expect(body).not.toContain('filename=');
    expect(body).toContain(OFFER);
  });

  it('requires the device token, hides the route when disabled, and does not log secrets', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-http-'));
    const logs: string[] = [];
    const calls: string[] = [];
    const sockets: FakeSocket[] = [];
    try {
      const disabled = createApp(appConfig(dir, logs));
      const disabledUrl = await listen(disabled);
      expect((await fetch(`${disabledUrl}/api/chef/calls`, { method: 'POST', body: OFFER })).status).toBe(404);
      await stop(disabled);

      const server = createApp({
        ...appConfig(dir, logs),
        chef: {
          openAiApiKey: OPENAI,
          deviceToken: DEVICE,
          model: 'gpt-realtime-2.1',
          voice: 'alloy',
          eagerness: 'low',
          fetchImpl: async (_url, init) => {
            calls.push(String(init?.method));
            const auth = new Headers(init?.headers).get('authorization') ?? '';
            expect(auth).toBe(`Bearer ${OPENAI}`);
            return new Response(ANSWER, {
              status: 201,
              headers: { Location: '/v1/realtime/calls/rtc_http_test_call_01' },
            });
          },
          socketFactory: () => {
            const socket = new FakeSocket();
            sockets.push(socket);
            return socket;
          },
        },
      });
      const url = await listen(server);
      const login = await fetch(`${url}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ passcode: 'correct-horse-battery' }),
      });
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      const asBrowser = await fetch(`${url}/api/chef/calls`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/sdp' },
        body: OFFER,
      });
      expect(asBrowser.status).toBe(401);
      expect(calls).toHaveLength(0);

      const created = await fetch(`${url}/api/chef/calls`, {
        method: 'POST',
        headers: { authorization: `Bearer ${DEVICE}`, 'content-type': 'application/sdp', 'x-chef-model': 'gpt-realtime-2' },
        body: OFFER,
      });
      const socket = sockets[0];
      if (!socket) throw new Error('missing socket');
      expect(socket.sent.some((line) => line.includes('semantic_vad') && line.includes('"eagerness":"low"'))).toBe(true);
      expect(socket.sent.some((line) => line.includes('gpt-realtime-2.1'))).toBe(false);
      expect(socket.sent.some((line) => line.includes('gpt-realtime-2'))).toBe(true);
      expect(created.status).toBe(201);
      expect(created.headers.get('content-type')).toBe('application/sdp');
      expect(await created.text()).toBe(ANSWER);
      expect(logs.join('\n')).not.toContain(OPENAI);
      expect(logs.join('\n')).not.toContain(DEVICE);

      for (let attempt = 0; attempt < 6; attempt += 1) {
        const denied = await fetch(`${url}/api/chef/calls`, {
          method: 'POST',
          headers: { authorization: 'Bearer wrong-token', 'content-type': 'application/sdp' },
          body: OFFER,
        });
        expect(denied.status).toBe(attempt < 4 ? 401 : 429);
      }
      await stop(server);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('chef reliability', () => {
  it('keeps search positions after the meal plan is read', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-context-'));
    try {
      const mealPlan = await planService(dir, mealieStub());
      await mealPlan.add({ recipeId: CAKE, scale: 1 });
      const runtime = createChefRuntime({ recipes: catalog().index, mealPlan });
      const session = runtime.openSession();
      await runtime.execute(session, 'searchRecipes', { query: 'chicken pasta', proteinMinGrams: 35, limit: 4 });
      await runtime.execute(session, 'getMealPlan', {});
      const second = dataOf(await runtime.execute(session, 'getRecipeDetails', { position: 2 }));
      expect((second.recipe as { name: string }).name).toBe('Garlic Butter Chicken Alfredo');
      const creamy = dataOf(await runtime.execute(session, 'getRecipeDetails', { name: 'chipotle' }));
      expect((creamy.recipe as { name: string }).name).toBe('Cheesy Chipotle Chicken Pasta');
      const cake = dataOf(await runtime.execute(session, 'getRecipeDetails', { name: 'chocolate cake' }));
      expect((cake.recipe as { name: string }).name).toBe('Chocolate Cake');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('requires a later agreement and ignores a repeated yes for a new proposal', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-confirm-'));
    try {
      const mealPlan = await planService(dir, mealieStub());
      const runtime = createChefRuntime({ recipes: catalog().index, mealPlan });
      const session = runtime.openSession();
      spoke(runtime, session);
      runtime.noteUserTurn(session, 'yes');
      const early = dataOf(await runtime.execute(session, 'proposeMealPlanChanges', { add: [{ recipeId: ALFREDO }] }));
      const tooSoon = await runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: early.proposalId,
        confirmed: true,
      });
      expect(tooSoon).toMatchObject({ ok: false, error: 'not_confirmed' });

      runtime.noteUserTurn(session, 'maybe the other one');
      const hedged = await runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: early.proposalId,
        confirmed: true,
      });
      expect(hedged).toMatchObject({ ok: false, error: 'not_confirmed' });

      runtime.noteUserTurn(session, 'no');
      const declined = await runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: early.proposalId,
        confirmed: true,
      });
      expect(declined).toMatchObject({ ok: false, error: 'not_confirmed' });
      expect((await mealPlan.get()).plan.entries).toEqual([]);

      const again = dataOf(await runtime.execute(session, 'proposeMealPlanChanges', { add: [{ recipeId: ALFREDO }] }));
      spoke(runtime, session);
      runtime.noteUserTurn(session, 'yes');
      runtime.noteUserTurn(session, 'wait, stop');
      const revoked = await runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: again.proposalId,
        confirmed: true,
      });
      expect(revoked).toMatchObject({ ok: false, error: 'not_confirmed' });

      spoke(runtime, session);
      runtime.noteUserTurn(session, 'yes');
      const notRepresented = await runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: again.proposalId,
        confirmed: true,
      });
      expect(notRepresented).toMatchObject({ ok: false, error: 'not_confirmed' });

      const third = dataOf(await runtime.execute(session, 'proposeMealPlanChanges', { add: [{ recipeId: ALFREDO }] }));
      spoke(runtime, session);
      runtime.noteUserTurn(session, 'yes');
      const superseded = await runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: again.proposalId,
        confirmed: true,
      });
      expect(superseded).toMatchObject({ ok: false, error: 'stale_proposal' });
      const applied = await runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: third.proposalId,
        confirmed: true,
      });
      expect(applied.ok).toBe(true);
      const second = dataOf(await runtime.execute(session, 'proposeMealPlanChanges', { add: [{ recipeId: CHIPOTLE }] }));
      const withoutYes = await runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: second.proposalId,
        confirmed: true,
      });
      expect(withoutYes).toMatchObject({ ok: false, error: 'not_confirmed' });
      expect((await mealPlan.get()).plan.entries.map((entry) => entry.recipeId)).toEqual([ALFREDO]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a proposal after the meal plan changes elsewhere', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-stale-'));
    try {
      const mealPlan = await planService(dir, mealieStub());
      const runtime = createChefRuntime({ recipes: catalog().index, mealPlan });
      const session = runtime.openSession();
      const proposed = dataOf(await runtime.execute(session, 'proposeMealPlanChanges', { add: [{ recipeId: ALFREDO }] }));
      await mealPlan.add({ recipeId: CHIPOTLE, scale: 1 });
      spoke(runtime, session);
      runtime.noteUserTurn(session, 'yes');
      const stale = await runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: proposed.proposalId,
        confirmed: true,
      });
      expect(stale).toMatchObject({ ok: false, error: 'stale_proposal' });
      expect((await mealPlan.get()).plan.entries.map((entry) => entry.recipeId)).toEqual([CHIPOTLE]);

      const preview = dataOf(await runtime.execute(session, 'previewGroceryListAction', {}));
      await mealPlan.add({ recipeId: ALFREDO, scale: 1 });
      spoke(runtime, session);
      runtime.noteUserTurn(session, 'yes');
      const grocery = await runtime.execute(session, 'buildGroceryList', {
        proposalId: preview.proposalId,
        confirmed: true,
      });
      expect(grocery).toMatchObject({ ok: false, error: 'stale_proposal' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not run the rest of a timed-out change or retry a partial write', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-timeout-'));
    try {
      const mealPlan = await planService(dir, mealieStub());
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let adds = 0;
      const runtime = createChefRuntime({
        recipes: catalog().index,
        mealPlan: {
          ...mealPlan,
          add: async (body: unknown) => {
            adds += 1;
            if (adds === 1) await gate;
            return mealPlan.add(body);
          },
        },
        mutationTimeoutMs: 30,
      });
      const session = runtime.openSession();
      const proposed = dataOf(
        await runtime.execute(session, 'proposeMealPlanChanges', { add: [{ recipeId: ALFREDO }, { recipeId: CHIPOTLE }] }),
      );
      spoke(runtime, session);
      runtime.noteUserTurn(session, 'yes');
      const timed = await runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: proposed.proposalId,
        confirmed: true,
      });
      expect(timed).toMatchObject({ ok: false, error: 'timeout' });
      release();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(adds).toBe(1);
      const retry = await runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: proposed.proposalId,
        confirmed: true,
      });
      expect(retry.ok).toBe(false);
      expect(adds).toBe(1);
      expect((await mealPlan.get()).plan.entries.map((entry) => entry.recipeId)).toEqual([ALFREDO]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('answers every tool in one model response before a single continuation', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-batch-'));
    try {
      const socket = new FakeSocket();
      const gateway = createChefGateway({
        openAiApiKey: OPENAI,
        deviceToken: DEVICE,
        model: 'gpt-realtime-2.1',
        voice: 'alloy',
        eagerness: 'low',
        recipes: catalog().index,
        mealPlan: await planService(dir, mealieStub()),
        fetchImpl: async () =>
          new Response(ANSWER, { status: 201, headers: { Location: '/v1/realtime/calls/rtc_batch_test_call' } }),
        socketFactory: () => socket,
      });
      expect((await invoke(gateway.handle, OFFER, DEVICE)).status).toBe(201);
      const done = {
        type: 'response.done',
        response: {
          status: 'completed',
          output: [
            { type: 'function_call', name: 'searchRecipes', call_id: 'call_a', arguments: JSON.stringify({ query: 'pasta' }) },
            { type: 'function_call', name: 'getMealPlan', call_id: 'call_b', arguments: '{}' },
          ],
        },
      };
      socket.emit('message', { data: JSON.stringify(done) });
      socket.emit('message', { data: JSON.stringify(done) });
      await waitFor(() => socket.sent.filter((line) => line.includes('function_call_output')).length === 2);
      expect(socket.sent.filter((line) => line.includes('"type":"response.create"'))).toHaveLength(1);
      socket.emit('message', {
        data: JSON.stringify({
          type: 'response.done',
          response: {
            status: 'cancelled',
            output: [{ type: 'function_call', name: 'getMealPlan', call_id: 'call_c', arguments: '{}' }],
          },
        }),
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(socket.sent.filter((line) => line.includes('function_call_output'))).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('continues a text session with one reply after the tool round', async () => {
    const runtime = createChefRuntime({ recipes: catalog().index, mealPlan: unusedPlan() });
    const session = runtime.openSession();
    const socket = new FakeSocket();
    const chef = attachTextChef({
      model: 'gpt-realtime-2.1',
      session,
      execute: (name, args) => runtime.execute(session, name, args),
      socket,
    });
    await chef.configured;
    const pending = chef.say('Find pasta');
    await waitFor(() => socket.sent.some((line) => line.includes('input_text')));
    socket.emit('message', {
      data: JSON.stringify({
        type: 'response.done',
        response: {
          status: 'completed',
          usage: { input_tokens: 20, output_tokens: 5, input_token_details: { cached_tokens: 4 } },
          output: [
            {
              type: 'function_call',
              name: 'searchRecipes',
              call_id: 'call_text',
              arguments: JSON.stringify({ query: 'pasta', proteinMinGrams: 35 }),
            },
          ],
        },
      }),
    });
    await waitFor(() => socket.sent.some((line) => line.includes('function_call_output')));
    socket.emit('message', {
      data: JSON.stringify({
        type: 'response.done',
        response: {
          status: 'completed',
          usage: { input_tokens: 30, output_tokens: 8 },
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'Garlic Butter Chicken Alfredo is one option.' }] }],
        },
      }),
    });
    const turn = await pending;
    expect(turn.replies).toEqual(['Garlic Butter Chicken Alfredo is one option.']);
    expect(turn.tools.map((tool) => tool.name)).toEqual(['searchRecipes']);
    expect(turn.usage).toEqual({ inputTokens: 50, outputTokens: 13, cachedTokens: 4 });
    expect(socket.sent.filter((line) => line.includes('"type":"response.create"'))).toHaveLength(2);
    chef.close();
  });
});

function unusedPlan() {
  return {
    async get() {
      throw new Error('meal plan should not be read');
    },
    async add() {
      throw new Error('meal plan should not be written');
    },
    async update() {
      throw new Error('meal plan should not be written');
    },
    async remove() {
      throw new Error('meal plan should not be written');
    },
    async reorder() {
      throw new Error('meal plan should not be written');
    },
    async reset() {
      throw new Error('meal plan should not be written');
    },
    async grocery() {
      throw new Error('meal plan should not be written');
    },
  };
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

function invoke(handle: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>, body: string, token: string) {
  const server = http.createServer((req, res) => {
    void handle(req, res);
  });
  return new Promise<{ status: number; text: () => Promise<string> }>((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('no port'));
        return;
      }
      void fetch(`http://127.0.0.1:${address.port}/api/chef/calls`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/sdp' },
        body,
      })
        .then(async (response) => {
          const text = await response.text();
          server.close();
          resolve({ status: response.status, text: async () => text });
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

async function waitFor(ready: () => boolean): Promise<void> {
  const start = Date.now();
  while (!ready()) {
    if (Date.now() - start > 1000) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('recipe name in a named cookbook', () => {
  const meal = recipe({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5', slug: 'creamy-chicken-fajita-burrito', name: 'CREAMY CHICKEN FAJITA BURRITO', book: 'Stealth Health Meal Prep' });
  const shreds = recipe({ id: 'ffffffff-ffff-4fff-8fff-fffffffffff6', slug: 'creamy-chicken-fajita-burritos', name: 'Creamy Chicken Fajita Burritos', book: 'Tasty Shreds' });

  it('resolves inside that book and never falls back to another book', () => {
    const session = createChefSession();
    const pool = [meal, shreds];
    const hit = resolveRecipeRef(session, pool, { name: 'Creamy Chicken Fajita Burrito', cookbook: 'tasty shreds' });
    expect(hit.ok && hit.recipe.id).toBe(shreds.id);
    const plain = resolveRecipeRef(session, pool, { name: 'Creamy Chicken Fajita Burrito' });
    expect(plain.ok && plain.recipe.id).toBe(meal.id);
    const missing = resolveRecipeRef(session, [meal], { name: 'Creamy Chicken Fajita Burrito', cookbook: 'Tasty Shreds' });
    expect(missing.ok).toBe(false);
    expect(!missing.ok && !missing.result.ok && missing.result.error).toBe('no_matches');
    const near = resolveRecipeRef(session, pool, { name: 'the fajita chicken wrap' });
    expect(!near.ok && !near.result.ok && near.result.message).toContain(`recipeId ${shreds.id}`);
  });
});
