import { randomUUID } from 'node:crypto';
import type { ToolResult } from './types.ts';

export type DiscussedRecipe = {
  recipeId: string;
  slug: string;
  name: string;
};

export type PlanOp =
  | { op: 'add'; recipeId: string; name: string; scale: number; alreadyOnPlan: boolean }
  | { op: 'remove'; recipeId: string; name: string }
  | { op: 'setScale'; recipeId: string; name: string; from: number; to: number };

export type StoredProposal = {
  id: string;
  kind: 'meal-plan' | 'grocery';
  summary: string;
  ops: PlanOp[];
  applied?: ToolResult;
  inflight?: Promise<ToolResult>;
};

export type ChefSession = {
  id: string;
  latest: DiscussedRecipe[];
  discussed: DiscussedRecipe[];
  proposals: Map<string, StoredProposal>;
};

const DISCUSSED_LIMIT = 16;

export function createChefSession(): ChefSession {
  return { id: randomUUID(), latest: [], discussed: [], proposals: new Map() };
}

export function rememberRecipes(session: ChefSession, items: readonly DiscussedRecipe[]): void {
  const next: DiscussedRecipe[] = [];
  const seen = new Set<string>();
  for (const item of [...items, ...session.discussed]) {
    if (seen.has(item.recipeId)) continue;
    seen.add(item.recipeId);
    next.push(item);
    if (next.length >= DISCUSSED_LIMIT) break;
  }
  session.discussed = next;
}

export function discussedHit(recipe: { id: string; slug: string; name: string }): DiscussedRecipe {
  return { recipeId: recipe.id, slug: recipe.slug, name: recipe.name };
}
