import { randomUUID } from 'node:crypto';
import { classifyTurn, type TurnKind } from './confirmation.ts';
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

export type PlanSnap = { recipeId: string; scale: number };

export type StoredProposal = {
  id: string;
  kind: 'meal-plan' | 'grocery';
  summary: string;
  ops: PlanOp[];
  fingerprint: string;
  before: PlanSnap[];
  /** User turn that agreed to this exact proposal. Absent until that turn exists. */
  authorizedTurnId?: string;
  rejected?: boolean;
  /** Set when a mutation timed out. The outcome is checked before any retry. */
  unknown?: boolean;
  blocked?: string;
  abort?: { aborted: boolean };
  applied?: ToolResult;
  settled?: ToolResult;
  inflight?: Promise<ToolResult>;
};

export type UserTurn = { id: string; text: string; kind: TurnKind };

export type ChefSession = {
  id: string;
  latest: DiscussedRecipe[];
  discussed: DiscussedRecipe[];
  proposals: Map<string, StoredProposal>;
  turns: UserTurn[];
  /** Proposal id of a mutation that has not been reconciled. */
  busy?: string;
};

const DISCUSSED_LIMIT = 16;

export function createChefSession(): ChefSession {
  return { id: randomUUID(), latest: [], discussed: [], proposals: new Map(), turns: [] };
}

/**
 * Record a user turn and update proposal authorization.
 * Agreement applies only to a proposal that already exists. A later non-agreement revokes it.
 */
export function noteUserTurn(session: ChefSession, text: string): UserTurn {
  const kind = classifyTurn(text);
  const turn: UserTurn = { id: `turn_${randomUUID()}`, text: text.trim(), kind };
  session.turns.push(turn);
  const pending = [...session.proposals.values()].filter((proposal) => !proposal.applied);
  if (kind === 'affirm') {
    const open = pending.filter((proposal) => !proposal.rejected && !proposal.blocked);
    const latest = open[open.length - 1];
    if (latest) latest.authorizedTurnId = turn.id;
    return turn;
  }
  for (const proposal of pending) {
    if (proposal.authorizedTurnId) proposal.authorizedTurnId = undefined;
    if (kind === 'reject') proposal.rejected = true;
  }
  return turn;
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
