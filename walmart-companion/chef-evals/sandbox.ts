import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMealPlan, type MealPlanService } from '../server/mealPlan.ts';
import type { MealieClient } from '../server/mealie.ts';
import { createRecipeIndex, type RecipeIndex } from '../server/recipes.ts';
import { createChefRuntime, type ChefRuntime } from '../server/chef/tools.ts';

const GUARDED = ['meal-plan.json', 'product-picks.json', 'recipe-cache.json'] as const;

export type Catalog = {
  recipes: RecipeIndex;
  cacheDir: string;
  productionStateDir: string;
  fingerprints: Map<string, string | null>;
  setDown: (down: boolean) => void;
  assertUntouched: () => Promise<void>;
  close: () => Promise<void>;
};

export type EvalBox = {
  dir: string;
  runtime: ChefRuntime;
  mealPlan: MealPlanService;
  groceryCreates: () => number;
  close: () => Promise<void>;
};

export function defaultProductionStateDir(): string {
  const fromEnv = process.env.STATE_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.resolve(fileURLToPath(new URL('../../data/walmart-companion/', import.meta.url)));
}

export async function loadCatalog(productionStateDir = defaultProductionStateDir()): Promise<Catalog> {
  const production = path.resolve(productionStateDir);
  const source = path.join(production, 'recipe-cache.json');
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'chef-catalog-'));
  assertOutside(cacheDir, production);
  await copyFile(source, path.join(cacheDir, 'recipe-cache.json'));
  const raw = JSON.parse(await readFile(source, 'utf8')) as { fetchedAt?: unknown };
  if (typeof raw.fetchedAt !== 'string') throw new Error('recipe cache has no fetchedAt');
  const fetchedAt = Date.parse(raw.fetchedAt);
  if (!Number.isFinite(fetchedAt)) throw new Error('recipe cache has a bad fetchedAt');
  const fingerprints = new Map<string, string | null>();
  for (const name of GUARDED) fingerprints.set(name, await fingerprint(path.join(production, name)));

  let down = false;
  const inner = createRecipeIndex({
    client: blockedMealie(),
    stateDir: cacheDir,
    ttlMs: 10 * 365 * 24 * 60 * 60 * 1000,
    now: () => fetchedAt + 1000,
    log: () => undefined,
  });
  const recipes: RecipeIndex = {
    warm: () => inner.warm(),
    getIndex: async () => {
      if (down) throw Object.assign(new Error('cookbook down'), { mealieCode: 'mealie_unavailable' });
      return inner.getIndex();
    },
    getDetail: async (slug) => {
      if (down) throw Object.assign(new Error('cookbook down'), { mealieCode: 'mealie_unavailable' });
      return inner.getDetail(slug);
    },
    knownRecipeId: (id) => inner.knownRecipeId(id),
  };
  await recipes.getIndex();

  return {
    recipes,
    cacheDir,
    productionStateDir: production,
    fingerprints,
    setDown: (value) => {
      down = value;
    },
    assertUntouched: async () => {
      for (const name of GUARDED) {
        const now = await fingerprint(path.join(production, name));
        if (now !== fingerprints.get(name)) {
          throw new Error(`sandbox touched production ${name}`);
        }
      }
    },
    close: () => rm(cacheDir, { recursive: true, force: true }),
  };
}

export async function openBox(catalog: Catalog): Promise<EvalBox> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'chef-plan-'));
  assertOutside(dir, catalog.productionStateDir);
  if (path.resolve(dir) === path.resolve(catalog.cacheDir)) throw new Error('meal plan dir collided with the recipe cache');
  const mealie = memoryMealie();
  const mealPlan = createMealPlan({
    stateDir: dir,
    now: () => Date.parse('2026-11-09T18:00:00.000Z'),
    log: () => undefined,
    recipes: { knownRecipeId: (id) => catalog.recipes.knownRecipeId(id) },
    mealie,
  });
  const runtime = createChefRuntime({ recipes: catalog.recipes, mealPlan });
  return {
    dir,
    runtime,
    mealPlan,
    groceryCreates: () => mealie.creates,
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

function assertOutside(dir: string, production: string): void {
  const resolved = path.resolve(dir);
  const root = path.resolve(production);
  if (resolved === root || resolved.startsWith(root + path.sep)) {
    throw new Error('refusing to use the production state directory');
  }
}

async function fingerprint(file: string): Promise<string | null> {
  try {
    const bytes = await readFile(file);
    return createHash('sha256').update(bytes).digest('hex');
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
    if (code === 'ENOENT') return null;
    throw err;
  }
}

function blockedMealie(): MealieClient {
  const fail = async (): Promise<never> => {
    throw new Error('sandbox blocked a Mealie call');
  };
  return {
    fetchLists: fail,
    fetchListItems: fail,
    fetchRecipeSummaries: fail,
    fetchRecipeBySlug: fail,
    fetchGroupSlug: fail,
    fetchRecipeImage: fail,
    createShoppingList: fail,
    addRecipesToList: fail,
    incrementRecipeOnList: fail,
    decrementRecipeOnList: fail,
    fetchShoppingListRefs: fail,
    deleteShoppingList: fail,
  };
}

function memoryMealie(): MealieClient & { creates: number } {
  const lists: { id: string; name: string; recipes: { recipeId: string; qty: number }[] }[] = [];
  const mealie: MealieClient & { creates: number } = {
    creates: 0,
    async fetchLists() {
      return lists.map((list) => ({ id: list.id, name: list.name }));
    },
    async fetchListItems() {
      throw new Error('sandbox does not read shopping item rows');
    },
    async fetchRecipeSummaries() {
      throw new Error('sandbox blocked a Mealie recipe read');
    },
    async fetchRecipeBySlug() {
      throw new Error('sandbox blocked a Mealie recipe read');
    },
    async fetchGroupSlug() {
      throw new Error('sandbox blocked a Mealie recipe read');
    },
    async fetchRecipeImage() {
      throw new Error('sandbox blocked a Mealie image read');
    },
    async createShoppingList(name: string) {
      mealie.creates += 1;
      const list = { id: `list-${mealie.creates}`, name, recipes: [] };
      lists.push(list);
      return { id: list.id, name };
    },
    async addRecipesToList(listId, entries) {
      const list = lists.find((item) => item.id === listId);
      if (!list) throw new Error('missing sandbox list');
      for (const entry of entries) list.recipes.push({ recipeId: entry.recipeId, qty: entry.recipeIncrementQuantity });
    },
    async incrementRecipeOnList() {
      return undefined;
    },
    async decrementRecipeOnList() {
      return undefined;
    },
    async fetchShoppingListRefs(listId: string) {
      const list = lists.find((item) => item.id === listId);
      if (!list) {
        const err = new Error('missing');
        Object.assign(err, { mealieCode: 'list_not_found', httpStatus: 404 });
        throw err;
      }
      return { id: list.id, name: list.name, quantities: new Map(list.recipes.map((entry) => [entry.recipeId, entry.qty])) };
    },
    async deleteShoppingList() {
      return 'deleted';
    },
  };
  return mealie;
}
