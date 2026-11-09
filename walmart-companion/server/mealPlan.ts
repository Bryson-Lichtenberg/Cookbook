import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import type { GroceryListResponse, GroceryStatus, MealPlan, MealPlanResponse, ResetPlanResponse } from '../shared/types.ts';
import { ApiResponseError } from './errors.ts';
import { writeJsonAtomic } from './jsonFile.ts';
import { isMealieError, type MealieClient } from './mealie.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARCHIVE_LIMIT = 20;

type StoreFile = {
  version: 1;
  active: MealPlan;
  archive: MealPlan[];
};

type RecipeLookup = {
  knownRecipeId: (id: string) => boolean | null;
};

export type MealPlanService = {
  get: () => Promise<MealPlanResponse>;
  add: (body: unknown) => Promise<MealPlanResponse>;
  update: (recipeId: string, body: unknown) => Promise<MealPlanResponse>;
  remove: (recipeId: string) => Promise<MealPlanResponse>;
  reorder: (body: unknown) => Promise<MealPlanResponse>;
  reset: (body: unknown) => Promise<ResetPlanResponse>;
  grocery: (body: unknown) => Promise<GroceryListResponse>;
};

export function createMealPlan(options: {
  stateDir: string;
  now: () => number;
  log: (line: string) => void;
  recipes: RecipeLookup;
  mealie: MealieClient;
}): MealPlanService {
  const filePath = path.join(options.stateDir, 'meal-plan.json');
  let state: StoreFile | null = null;
  let tail: Promise<void> = Promise.resolve();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function iso(): string {
    return new Date(options.now()).toISOString();
  }

  function emptyPlan(): MealPlan {
    const at = iso();
    return { id: randomUUID(), createdAt: at, updatedAt: at, entries: [] };
  }

  function ensureState(): StoreFile {
    if (state) return state;
    state = loadState();
    return state;
  }

  function loadState(): StoreFile {
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
      if (code === 'ENOENT') return { version: 1, active: emptyPlan(), archive: [] };
      options.log('meal plan file unreadable; starting empty');
      return { version: 1, active: emptyPlan(), archive: [] };
    }
    try {
      const parsed = parseStore(JSON.parse(text) as unknown);
      if (!parsed) throw new Error('bad meal plan');
      return parsed;
    } catch {
      const dest = corruptDestination();
      try {
        renameSync(filePath, dest);
      } catch {
        // The unreadable file stays put; memory still starts empty.
      }
      options.log(`meal plan file unreadable; renamed to ${path.basename(dest)}`);
      return { version: 1, active: emptyPlan(), archive: [] };
    }
  }

  function corruptDestination(): string {
    const base = `${filePath}.corrupt-${Math.trunc(options.now())}`;
    if (!existsSync(base)) return base;
    let suffix = 2;
    while (existsSync(`${base}-${suffix}`)) suffix += 1;
    return `${base}-${suffix}`;
  }

  async function persist(current: StoreFile): Promise<void> {
    await writeJsonAtomic(filePath, current);
  }

  function snapshot(current: StoreFile): MealPlanResponse {
    return {
      plan: structuredClone(current.active),
      groceryStatus: statusOf(current.active),
      archivedPlans: current.archive.length,
    };
  }

  async function get(): Promise<MealPlanResponse> {
    return enqueue(async () => snapshot(ensureState()));
  }

  async function add(body: unknown): Promise<MealPlanResponse> {
    return enqueue(async () => {
      const request = readAdd(body);
      const known = options.recipes.knownRecipeId(request.recipeId);
      if (known === false) throw new ApiResponseError('recipe_not_found', 404, 'Recipe not found');
      const current = ensureState();
      if (current.active.entries.some((entry) => entry.recipeId === request.recipeId)) return snapshot(current);
      const at = iso();
      current.active.entries.push({ recipeId: request.recipeId, scale: request.scale, addedAt: at });
      current.active.updatedAt = at;
      await persist(current);
      return snapshot(current);
    });
  }

  async function update(recipeId: string, body: unknown): Promise<MealPlanResponse> {
    return enqueue(async () => {
      const id = recipeId.toLowerCase();
      const scale = readRequiredScale(body);
      const current = ensureState();
      const entry = current.active.entries.find((item) => item.recipeId === id);
      if (!entry) throw new ApiResponseError('recipe_not_found', 404, 'Recipe not found');
      if (entry.scale === scale) return snapshot(current);
      entry.scale = scale;
      current.active.updatedAt = iso();
      await persist(current);
      return snapshot(current);
    });
  }

  async function remove(recipeId: string): Promise<MealPlanResponse> {
    return enqueue(async () => {
      const id = recipeId.toLowerCase();
      const current = ensureState();
      const index = current.active.entries.findIndex((entry) => entry.recipeId === id);
      if (index < 0) return snapshot(current);
      current.active.entries.splice(index, 1);
      current.active.updatedAt = iso();
      await persist(current);
      return snapshot(current);
    });
  }

  async function reorder(body: unknown): Promise<MealPlanResponse> {
    return enqueue(async () => {
      const ids = readReorder(body);
      const current = ensureState();
      const currentIds = current.active.entries.map((entry) => entry.recipeId);
      if (!isPermutation(currentIds, ids)) {
        throw new ApiResponseError('bad_request', 400, 'Recipe ids must be a permutation of the meal plan');
      }
      if (currentIds.every((id, index) => id === ids[index])) return snapshot(current);
      const byId = new Map(current.active.entries.map((entry) => [entry.recipeId, entry]));
      current.active.entries = ids.map((id) => {
        const entry = byId.get(id);
        if (!entry) throw new ApiResponseError('bad_request', 400, 'Recipe ids must be a permutation of the meal plan');
        return entry;
      });
      current.active.updatedAt = iso();
      await persist(current);
      return snapshot(current);
    });
  }

  async function reset(body: unknown): Promise<ResetPlanResponse> {
    return enqueue(async () => {
      const deleteList = readReset(body);
      const current = ensureState();
      if (current.active.entries.length === 0 && !current.active.groceryList) return snapshot(current);
      const link = current.active.groceryList;
      let deletedList: ResetPlanResponse['deletedList'];
      if (deleteList && link) {
        await options.mealie.deleteShoppingList(link.listId);
        deletedList = { id: link.listId, name: link.listName };
      }
      current.archive.unshift(structuredClone(current.active));
      if (current.archive.length > ARCHIVE_LIMIT) current.archive.length = ARCHIVE_LIMIT;
      current.active = emptyPlan();
      await persist(current);
      const snap = snapshot(current);
      if (!deletedList) return snap;
      return { ...snap, deletedList };
    });
  }

  async function grocery(body: unknown): Promise<GroceryListResponse> {
    return enqueue(() => buildGrocery(readMode(body)));
  }

  async function buildGrocery(mode: 'create' | 'update'): Promise<GroceryListResponse> {
    const current = ensureState();
    if (current.active.entries.length === 0) {
      throw new ApiResponseError('plan_empty', 400, 'Meal plan has no recipes');
    }
    const status = statusOf(current.active);
    if (status === 'current' && current.active.groceryList) {
      try {
        await options.mealie.fetchShoppingListRefs(current.active.groceryList.listId);
        return {
          ...snapshot(current),
          list: { id: current.active.groceryList.listId, name: current.active.groceryList.listName },
          action: 'unchanged',
        };
      } catch (err) {
        if (!isListMissing(err)) throw err;
      }
    }
    if (status !== 'outdated' || mode === 'create') return createList(current);
    return updateList(current);
  }

  async function createList(current: StoreFile): Promise<GroceryListResponse> {
    const lists = await options.mealie.fetchLists();
    const name = uniqueListName(localDate(options.now()), lists.map((list) => list.name));
    const created = await options.mealie.createShoppingList(name);
    const at = iso();
    current.active.groceryList = {
      listId: created.id,
      listName: created.name,
      createdAt: at,
      updatedAt: at,
      entries: [],
    };
    current.active.updatedAt = at;
    await persist(current);
    await options.mealie.addRecipesToList(
      created.id,
      current.active.entries.map((entry) => ({
        recipeId: entry.recipeId,
        recipeIncrementQuantity: entry.scale,
      })),
    );
    const done = iso();
    current.active.groceryList.entries = current.active.entries.map((entry) => ({
      recipeId: entry.recipeId,
      scale: entry.scale,
    }));
    current.active.groceryList.updatedAt = done;
    current.active.updatedAt = done;
    await persist(current);
    return { ...snapshot(current), list: { id: created.id, name: created.name }, action: 'created' };
  }

  async function updateList(current: StoreFile): Promise<GroceryListResponse> {
    const link = current.active.groceryList;
    if (!link) return createList(current);
    let refs;
    try {
      refs = await options.mealie.fetchShoppingListRefs(link.listId);
    } catch (err) {
      if (isListMissing(err)) throw new ApiResponseError('grocery_list_gone', 404, 'Grocery list no longer exists');
      throw err;
    }
    const want = new Map(current.active.entries.map((entry) => [entry.recipeId, entry.scale]));
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const entry of current.active.entries) {
      ids.push(entry.recipeId);
      seen.add(entry.recipeId);
    }
    for (const entry of link.entries) {
      if (!seen.has(entry.recipeId)) ids.push(entry.recipeId);
    }
    for (const id of ids) {
      const have = refs.quantities.get(id) ?? 0;
      const need = want.get(id) ?? 0;
      const delta = need - have;
      if (Math.abs(delta) < 0.001) continue;
      const amount = round3(Math.abs(delta));
      if (amount < 0.001) continue;
      if (delta > 0) await options.mealie.incrementRecipeOnList(link.listId, id, amount);
      else await options.mealie.decrementRecipeOnList(link.listId, id, amount);
    }
    const at = iso();
    link.entries = current.active.entries.map((entry) => ({ recipeId: entry.recipeId, scale: entry.scale }));
    link.updatedAt = at;
    current.active.updatedAt = at;
    await persist(current);
    return { ...snapshot(current), list: { id: link.listId, name: link.listName }, action: 'updated' };
  }

  return { get, add, update, remove, reorder, reset, grocery };
}

function statusOf(plan: MealPlan): GroceryStatus {
  const link = plan.groceryList;
  if (!link) return 'none';
  if (link.entries.length !== plan.entries.length) return 'outdated';
  const scales = new Map(link.entries.map((entry) => [entry.recipeId, entry.scale]));
  for (const entry of plan.entries) {
    const scale = scales.get(entry.recipeId);
    if (scale === undefined || Math.abs(scale - entry.scale) >= 0.0005) return 'outdated';
  }
  return 'current';
}

function uniqueListName(date: string, existing: readonly string[]): string {
  const base = `Meal Plan \u2014 ${date}`;
  const taken = new Set(existing);
  if (!taken.has(base)) return base;
  let suffix = 2;
  while (taken.has(`${base} (${suffix})`)) suffix += 1;
  return `${base} (${suffix})`;
}

function localDate(ms: number): string {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function readAdd(body: unknown): { recipeId: string; scale: number } {
  if (!isRecord(body) || typeof body.recipeId !== 'string' || !UUID_RE.test(body.recipeId)) {
    throw new ApiResponseError('bad_request', 400, 'Expected a recipeId');
  }
  const scale = body.scale === undefined ? 1 : readScale(body.scale);
  if (scale === null) throw new ApiResponseError('bad_request', 400, 'Scale must be between 0.1 and 50');
  return { recipeId: body.recipeId.toLowerCase(), scale };
}

function readRequiredScale(body: unknown): number {
  if (!isRecord(body)) throw new ApiResponseError('bad_request', 400, 'Expected a JSON object');
  const scale = readScale(body.scale);
  if (scale === null) throw new ApiResponseError('bad_request', 400, 'Scale must be between 0.1 and 50');
  return scale;
}

function readScale(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.1 || value > 50) return null;
  return round3(value);
}

function readReorder(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.recipeIds)) {
    throw new ApiResponseError('bad_request', 400, 'Expected recipeIds');
  }
  const ids: string[] = [];
  for (const id of body.recipeIds) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) {
      throw new ApiResponseError('bad_request', 400, 'Expected recipeIds');
    }
    ids.push(id.toLowerCase());
  }
  return ids;
}

function readReset(body: unknown): boolean {
  if (body === undefined) return false;
  if (!isRecord(body)) throw new ApiResponseError('bad_request', 400, 'Expected a JSON object');
  if (body.deleteGroceryList === undefined) return false;
  if (typeof body.deleteGroceryList !== 'boolean') {
    throw new ApiResponseError('bad_request', 400, 'Expected deleteGroceryList to be a boolean');
  }
  return body.deleteGroceryList;
}

function readMode(body: unknown): 'create' | 'update' {
  if (!isRecord(body) || (body.mode !== 'create' && body.mode !== 'update')) {
    throw new ApiResponseError('bad_request', 400, 'Expected mode create or update');
  }
  return body.mode;
}

function isPermutation(current: readonly string[], next: readonly string[]): boolean {
  if (current.length !== next.length) return false;
  const counts = new Map<string, number>();
  for (const id of current) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const id of next) {
    const count = counts.get(id);
    if (!count) return false;
    counts.set(id, count - 1);
  }
  return true;
}

function parseStore(raw: unknown): StoreFile | null {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.archive)) return null;
  const active = parsePlan(raw.active);
  if (!active) return null;
  const archive: MealPlan[] = [];
  for (const entry of raw.archive) {
    const plan = parsePlan(entry);
    if (!plan) return null;
    archive.push(plan);
  }
  return { version: 1, active, archive: archive.slice(0, ARCHIVE_LIMIT) };
}

function parsePlan(raw: unknown): MealPlan | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string') {
    return null;
  }
  if (!Array.isArray(raw.entries)) return null;
  const entries = [];
  for (const entry of raw.entries) {
    if (!isRecord(entry) || typeof entry.recipeId !== 'string' || typeof entry.addedAt !== 'string') return null;
    if (typeof entry.scale !== 'number' || !Number.isFinite(entry.scale)) return null;
    entries.push({ recipeId: entry.recipeId, scale: entry.scale, addedAt: entry.addedAt });
  }
  const plan: MealPlan = { id: raw.id, createdAt: raw.createdAt, updatedAt: raw.updatedAt, entries };
  if (raw.groceryList === undefined) return plan;
  const link = parseLink(raw.groceryList);
  if (!link) return null;
  plan.groceryList = link;
  return plan;
}

function parseLink(raw: unknown): MealPlan['groceryList'] | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.listId !== 'string' || typeof raw.listName !== 'string') return null;
  if (typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string' || !Array.isArray(raw.entries)) return null;
  const entries = [];
  for (const entry of raw.entries) {
    if (!isRecord(entry) || typeof entry.recipeId !== 'string') return null;
    if (typeof entry.scale !== 'number' || !Number.isFinite(entry.scale)) return null;
    entries.push({ recipeId: entry.recipeId, scale: entry.scale });
  }
  return {
    listId: raw.listId,
    listName: raw.listName,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    entries,
  };
}

function isListMissing(err: unknown): boolean {
  return isMealieError(err) && err.mealieCode === 'list_not_found';
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
