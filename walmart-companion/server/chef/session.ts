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
  /** Conversation position when the proposal was made. Earlier user turns cannot answer it. */
  createdSeq: number;
  /** User turn that agreed to this exact proposal. Absent until that turn exists. */
  authorizedTurnId?: string;
  rejected?: boolean;
  /** A newer proposal replaced this one before it was applied. */
  superseded?: boolean;
  /** Set when a mutation timed out. The outcome is checked before any retry. */
  unknown?: boolean;
  blocked?: string;
  abort?: { aborted: boolean };
  applied?: ToolResult;
  settled?: ToolResult;
  inflight?: Promise<ToolResult>;
};

export type UserTurn = { id: string; text: string; kind: TurnKind; seq: number; uncertain?: boolean };

export type ChefSession = {
  id: string;
  latest: DiscussedRecipe[];
  discussed: DiscussedRecipe[];
  proposals: Map<string, StoredProposal>;
  turns: UserTurn[];
  /** Orders user turns and finished replies. Voice turns take their number when the audio is committed. */
  seq: number;
  /** Newest proposal that Chef has not finished describing yet. */
  presenting?: string;
  /** Proposal Chef just finished describing. Only the next user turn can agree to it. */
  awaiting?: { proposalId: string; seq: number; at: number };
  /** Proposal id of a mutation that has not been reconciled. */
  busy?: string;
};

export type AssistantReply = {
  status: string;
  spoke: boolean;
  calledTools: boolean;
};

export type TurnOptions = {
  /** Position of the turn. Voice passes the number taken when the audio was committed. */
  seq?: number;
  /** The transcript could not be trusted, so the turn cannot agree to anything. */
  uncertain?: boolean;
  now?: number;
};

const DISCUSSED_LIMIT = 16;
const TURN_LIMIT = 50;
export const AGREEMENT_WINDOW_MS = 120_000;

export function createChefSession(): ChefSession {
  return { id: randomUUID(), latest: [], discussed: [], proposals: new Map(), turns: [], seq: 0 };
}

export function nextSeq(session: ChefSession): number {
  session.seq += 1;
  return session.seq;
}

export function isOpenProposal(proposal: StoredProposal): boolean {
  return !proposal.applied && !proposal.rejected && !proposal.blocked && !proposal.superseded;
}

/** Store a new proposal. Every older proposal that was not applied stops being actionable. */
export function openNewProposal(session: ChefSession, draft: Omit<StoredProposal, 'createdSeq'>): StoredProposal {
  for (const other of session.proposals.values()) {
    // A write that is running or timed out keeps its id so its outcome can still be reconciled.
    if (other.applied || other.inflight || other.unknown) continue;
    other.superseded = true;
    other.authorizedTurnId = undefined;
  }
  const proposal: StoredProposal = { ...draft, createdSeq: nextSeq(session) };
  session.proposals.set(proposal.id, proposal);
  session.presenting = proposal.id;
  session.awaiting = undefined;
  return proposal;
}

/**
 * Record the end of a model reply. A reply that only called tools is a step inside the turn.
 * The first finished spoken reply after a proposal is the one that presented it.
 * Any other finished reply means Chef has moved on, so a later "yes" answers that instead.
 */
export function noteAssistantReply(session: ChefSession, reply: AssistantReply, now = Date.now()): void {
  if (reply.calledTools) return;
  const seq = nextSeq(session);
  const presenting = session.presenting ? session.proposals.get(session.presenting) : undefined;
  session.presenting = undefined;
  session.awaiting = undefined;
  if (reply.status !== 'completed' || !reply.spoke || !presenting || !isOpenProposal(presenting)) return;
  session.awaiting = { proposalId: presenting.id, seq, at: now };
}

/**
 * Record a user turn. A plain agreement authorizes only the proposal Chef just presented,
 * and only when this is the first user turn after that presentation.
 * Any other turn after a proposal revokes its authorization; a refusal declines it.
 */
export function noteUserTurn(session: ChefSession, text: string, options: TurnOptions = {}): UserTurn {
  const seq = options.seq ?? nextSeq(session);
  const now = options.now ?? Date.now();
  const kind: TurnKind = options.uncertain ? 'other' : classifyTurn(text);
  const turn: UserTurn = {
    id: `turn_${randomUUID()}`,
    text: text.trim(),
    kind,
    seq,
    ...(options.uncertain ? { uncertain: true } : {}),
  };
  session.turns.push(turn);
  if (session.turns.length > TURN_LIMIT) session.turns.splice(0, session.turns.length - TURN_LIMIT);

  const awaiting = session.awaiting;
  const answersAwaiting = awaiting !== undefined && seq > awaiting.seq;
  if (answersAwaiting) session.awaiting = undefined;
  const presenting = session.presenting ? session.proposals.get(session.presenting) : undefined;
  if (presenting && seq > presenting.createdSeq) session.presenting = undefined;

  if (kind === 'affirm') {
    if (!answersAwaiting || !awaiting) return turn;
    const proposal = session.proposals.get(awaiting.proposalId);
    if (proposal && isOpenProposal(proposal) && now - awaiting.at <= AGREEMENT_WINDOW_MS) {
      proposal.authorizedTurnId = turn.id;
    }
    return turn;
  }
  for (const proposal of session.proposals.values()) {
    if (proposal.applied || seq <= proposal.createdSeq) continue;
    proposal.authorizedTurnId = undefined;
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
