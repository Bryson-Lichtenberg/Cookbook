import type { PlanOp } from './session.ts';

export type TurnKind = 'affirm' | 'reject' | 'other';

export type PlanEntrySnap = { recipeId: string; scale: number };

const AFFIRM =
  /^(?:yes|yeah|yep|yup|sure|ok|okay|please|do it|go ahead|go for it|sounds good|sounds great|that works|that'?s fine|confirm|confirmed|approved|please do|yes please|yeah please|ok please)(?:[,\s]+(?:please|thanks|thank you|do it|go ahead|chef))?$/i;

/**
 * A short user turn either authorizes the latest open proposal, declines it, or does neither.
 * Anything that adds a new request, a hedge, or a change of mind is not agreement.
 */
export function classifyTurn(text: string): TurnKind {
  const folded = text.trim().toLowerCase().replace(/[.!?]+$/g, '').replace(/\s+/g, ' ');
  if (!folded || folded.length > 80) return 'other';
  if (/\b(?:but|except|instead|actually|rather|change|remove|double|swap|wait|hold on|never mind|nevermind)\b/.test(folded)) {
    return 'other';
  }
  if (/\b(?:no|nope|nah|don'?t|do not|stop|cancel|not that)\b/.test(folded)) return 'reject';
  if (AFFIRM.test(folded)) return 'affirm';
  return 'other';
}

export function planFingerprint(entries: readonly PlanEntrySnap[]): string {
  return entries.map((entry) => `${entry.recipeId.toLowerCase()}=${entry.scale}`).join('\n');
}

export function groceryFingerprint(status: string, listId: string | undefined, entries: readonly PlanEntrySnap[]): string {
  return `${status}|${listId ?? ''}|${planFingerprint(entries)}`;
}

export function entriesAfter(before: readonly PlanEntrySnap[], ops: readonly PlanOp[]): PlanEntrySnap[] {
  const next = before.map((entry) => ({ recipeId: entry.recipeId.toLowerCase(), scale: entry.scale }));
  for (const op of ops) {
    const id = op.recipeId.toLowerCase();
    if (op.op === 'remove') {
      const index = next.findIndex((entry) => entry.recipeId === id);
      if (index >= 0) next.splice(index, 1);
      continue;
    }
    if (op.op === 'setScale') {
      const entry = next.find((item) => item.recipeId === id);
      if (entry) entry.scale = op.to;
      continue;
    }
    if (!op.alreadyOnPlan && !next.some((entry) => entry.recipeId === id)) {
      next.push({ recipeId: id, scale: op.scale });
    }
  }
  return next;
}

export function sameEntries(left: readonly PlanEntrySnap[], right: readonly PlanEntrySnap[]): boolean {
  if (left.length !== right.length) return false;
  return left.every(
    (entry, index) => entry.recipeId.toLowerCase() === right[index]?.recipeId.toLowerCase() && entry.scale === right[index]?.scale,
  );
}
