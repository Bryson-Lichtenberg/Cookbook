import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RecipeSummary } from '../shared/types.ts';
import { createCardService, rgb565ToPng, type CardRequest } from '../server/chef/cardImage.ts';
import { formatTotalMinutes } from '../server/chef/displayState.ts';
import { loadConfig } from '../server/config.ts';
import { createMealieClient } from '../server/mealie.ts';
import { createRecipeIndex } from '../server/recipes.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const outDir = path.join(root, 'chef-evals', 'results', 'cards');

async function main(): Promise<void> {
  const config = loadConfig();
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'chef-cards-'));
  try {
    const mealie = createMealieClient({
      baseUrl: config.mealieUrl,
      token: config.mealieToken,
      timeoutMs: config.mealieTimeoutMs ?? 8_000,
    });
    const index = createRecipeIndex({
      client: mealie,
      stateDir,
      ttlMs: 60_000,
      now: () => Date.now(),
      log: () => undefined,
      ...(config.mealiePublicUrl ? { mealiePublicUrl: config.mealiePublicUrl } : {}),
    });
    const { recipes } = await index.getIndex();
    const selected = select(recipes, process.argv.slice(2));
    const cards = createCardService({ mealie });
    await mkdir(outDir, { recursive: true });
    for (const recipe of selected) {
      const prepared = await cards.prepare(requestOf(recipe));
      const png = await rgb565ToPng(prepared.bytes);
      const file = path.join(outDir, `${slug(recipe)}.png`);
      await writeFile(file, png);
      const basis = recipe.nutrition?.basis ?? 'none';
      console.log(`${file} photo=${recipe.image ? 'yes' : 'no'} basis=${basis} ${recipe.name}`);
    }
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}

function select(recipes: readonly RecipeSummary[], args: readonly string[]): RecipeSummary[] {
  if (args.length === 0 || (args.length === 1 && args[0] === '--samples')) return samples(recipes);
  return args.map((arg) => {
    const found = findRecipe(recipes, arg);
    if (!found) throw new Error(`No recipe matched ${arg}`);
    return found;
  });
}

function samples(recipes: readonly RecipeSummary[]): RecipeSummary[] {
  const alfredo = recipes.find((recipe) => recipe.name.toLowerCase() === 'garlic butter chicken alfredo');
  const noPhoto = recipes.find((recipe) => !recipe.image && recipe.id !== alfredo?.id);
  const longest = [...recipes].sort((a, b) => b.name.length - a.name.length)[0];
  const otherBasis = recipes.find((recipe) => recipe.nutrition && recipe.nutrition.basis !== 'per serving');
  const picked = [alfredo, noPhoto, longest, otherBasis].filter((recipe): recipe is RecipeSummary => recipe !== undefined);
  if (picked.length === 0) throw new Error('The cookbook index is empty');
  return picked;
}

function findRecipe(recipes: readonly RecipeSummary[], query: string): RecipeSummary | undefined {
  const needle = query.trim().toLowerCase();
  const byId = recipes.find((recipe) => recipe.id.toLowerCase() === needle);
  if (byId) return byId;
  const exact = recipes.filter((recipe) => recipe.name.toLowerCase() === needle);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new Error(`Several recipes are named ${query}`);
  const partial = recipes.filter((recipe) => recipe.name.toLowerCase().includes(needle));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) throw new Error(`Several recipes match ${query}`);
  return undefined;
}

function requestOf(recipe: RecipeSummary): CardRequest {
  const perServing = recipe.nutrition?.basis === 'per serving' ? recipe.nutrition : undefined;
  const timeText = recipe.timeText ?? formatTotalMinutes(recipe.totalMinutes);
  return {
    recipeId: recipe.id,
    title: recipe.name,
    hasPhoto: recipe.image !== undefined,
    ...(recipe.image ? { imageKey: recipe.image } : {}),
    ...(perServing?.proteinGrams !== undefined ? { proteinGrams: perServing.proteinGrams } : {}),
    ...(perServing?.calories !== undefined ? { calories: perServing.calories } : {}),
    ...(perServing ? { nutritionBasis: 'per serving' as const } : {}),
    ...(timeText ? { timeText } : {}),
  };
}

function slug(recipe: RecipeSummary): string {
  const base = recipe.slug.replace(/[^a-z0-9-]+/g, '') || recipe.id;
  return base.slice(0, 80);
}

await main();
