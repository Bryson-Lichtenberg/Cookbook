import { randomUUID } from 'node:crypto';
import type { MealPlanResponse, RecipeSummary } from '../../shared/types.ts';
import { isApiResponseError } from '../errors.ts';
import { isMealieError } from '../mealie.ts';
import type { MealPlanService } from '../mealPlan.ts';
import type { RecipeIndex } from '../recipes.ts';
import {
  entriesAfter,
  groceryFingerprint,
  planFingerprint,
  sameEntries,
  type PlanEntrySnap,
} from './confirmation.ts';
import { loadIndex, resolveRecipeRef } from './recipeTools.ts';
import { openNewProposal, type ChefSession, type PlanOp, type StoredProposal } from './session.ts';
import { toolErr, toolOk, type ToolResult } from './types.ts';

const MAX_OPS = 8;

type Deps = {
  recipes: RecipeIndex;
  mealPlan: MealPlanService;
};

export async function getMealPlan(deps: Deps, session: ChefSession): Promise<ToolResult> {
  let plan: MealPlanResponse;
  try {
    plan = await deps.mealPlan.get();
  } catch {
    return toolErr('meal_plan_unavailable', 'The meal plan is unavailable.');
  }
  const loaded = await loadIndex(deps.recipes);
  const byId = new Map<string, RecipeSummary>();
  if (loaded.ok) {
    for (const recipe of loaded.index.recipes) byId.set(recipe.id.toLowerCase(), recipe);
  }
  const entries = plan.plan.entries.map((entry, offset) => {
    const recipe = byId.get(entry.recipeId.toLowerCase());
    return {
      position: offset + 1,
      recipeId: entry.recipeId,
      name: recipe?.name ?? null,
      slug: recipe?.slug ?? null,
      scale: entry.scale,
    };
  });
  void session;
  return toolOk({
    undated: true,
    groceryStatus: plan.groceryStatus,
    ...(plan.plan.groceryList ? { groceryListName: plan.plan.groceryList.listName } : {}),
    count: entries.length,
    entries,
    stale: loaded.ok ? loaded.index.stale : false,
    recipeNamesUnavailable: !loaded.ok,
  });
}

export async function proposeMealPlanChanges(deps: Deps, session: ChefSession, args: unknown): Promise<ToolResult> {
  if (!isRecord(args)) return toolErr('invalid', 'Expected a list of recipe changes.');
  const loaded = await loadIndex(deps.recipes);
  if (!loaded.ok) return loaded.result;
  let plan: MealPlanResponse;
  try {
    plan = await deps.mealPlan.get();
  } catch {
    return toolErr('meal_plan_unavailable', 'The meal plan is unavailable.');
  }
  const parsed = readChangeLists(args);
  if (!parsed.ok) return parsed.result;
  const ops: PlanOp[] = [];
  const seen = new Set<string>();
  for (const change of parsed.changes) {
    const resolved = resolveRecipeRef(session, loaded.index.recipes, change.ref);
    if (!resolved.ok) return resolved.result;
    const id = resolved.recipe.id.toLowerCase();
    if (seen.has(id)) return toolErr('invalid', 'Each recipe can appear only once in a proposal.');
    seen.add(id);
    const current = plan.plan.entries.find((entry) => entry.recipeId === id);
    if (change.kind === 'add') {
      const scale = change.scale ?? current?.scale ?? 1;
      const checked = readScale(scale);
      if (checked === null) return toolErr('invalid', 'Scale must be between 0.1 and 50.');
      if (current && current.scale !== checked) {
        ops.push({ op: 'setScale', recipeId: id, name: resolved.recipe.name, from: current.scale, to: checked });
      } else {
        ops.push({
          op: 'add',
          recipeId: id,
          name: resolved.recipe.name,
          scale: checked,
          alreadyOnPlan: current !== undefined,
        });
      }
    } else if (change.kind === 'remove') {
      if (!current) return toolErr('invalid', `${resolved.recipe.name} is not on the meal plan.`);
      ops.push({ op: 'remove', recipeId: id, name: resolved.recipe.name });
    } else {
      if (!current) return toolErr('invalid', `${resolved.recipe.name} is not on the meal plan.`);
      const checked = readScale(change.scale);
      if (checked === null) return toolErr('invalid', 'Scale must be between 0.1 and 50.');
      ops.push({ op: 'setScale', recipeId: id, name: resolved.recipe.name, from: current.scale, to: checked });
    }
  }
  const summary = summarizeOps(ops);
  const before = snapEntries(plan);
  const proposal = openNewProposal(session, {
    id: `mp_${randomUUID()}`,
    kind: 'meal-plan',
    summary,
    ops,
    fingerprint: planFingerprint(before),
    before,
  });
  return toolOk({
    proposalId: proposal.id,
    requiresConfirmation: true,
    stale: loaded.index.stale,
    summary,
    changes: ops,
  });
}

export async function applyMealPlanChanges(
  deps: Deps,
  session: ChefSession,
  args: unknown,
  timeoutMs = 32_000,
): Promise<ToolResult> {
  const gate = openProposal(session, args, 'meal-plan', 'Ask the user before changing the meal plan.');
  if (!gate.ok) return gate.result;
  const proposal = gate.proposal;
  if (proposal.applied) return proposal.applied;
  const blocked = busyElsewhere(session, proposal.id);
  if (blocked) return blocked;
  if (proposal.unknown && !proposal.inflight) {
    const reconciled = await reconcilePlan(deps.mealPlan, proposal);
    if (reconciled) return reconciled;
  }
  if (proposal.rejected || proposal.blocked) {
    return toolErr('timeout', proposal.blocked ?? 'That change was not retried.');
  }
  const fresh = await ensurePlanFresh(deps.mealPlan, proposal);
  if (!fresh.ok) return fresh.result;
  if (!proposal.inflight) startPlan(deps, session, proposal);
  return awaitSettled(proposal, session, timeoutMs);
}

export async function previewGroceryListAction(deps: Deps, session: ChefSession): Promise<ToolResult> {
  let plan: MealPlanResponse;
  try {
    plan = await deps.mealPlan.get();
  } catch {
    return toolErr('meal_plan_unavailable', 'The meal plan is unavailable.');
  }
  if (plan.plan.entries.length === 0) return toolErr('invalid', 'The meal plan has no recipes.');
  const loaded = await loadIndex(deps.recipes);
  const names = new Map<string, string>();
  if (loaded.ok) {
    for (const recipe of loaded.index.recipes) names.set(recipe.id.toLowerCase(), recipe.name);
  }
  const entries = plan.plan.entries.map((entry) => ({
    recipeId: entry.recipeId,
    name: names.get(entry.recipeId.toLowerCase()) ?? null,
    scale: entry.scale,
  }));
  const action = plan.groceryStatus === 'outdated' ? 'update' : plan.groceryStatus === 'current' ? 'unchanged' : 'create';
  const listName = plan.plan.groceryList?.listName;
  const summary = grocerySummary(entries, action, listName);
  const before = snapEntries(plan);
  const proposal = openNewProposal(session, {
    id: `gl_${randomUUID()}`,
    kind: 'grocery',
    summary,
    ops: [],
    fingerprint: groceryFingerprint(plan.groceryStatus, plan.plan.groceryList?.listId, before),
    before,
  });
  return toolOk({
    proposalId: proposal.id,
    requiresConfirmation: true,
    action,
    groceryStatus: plan.groceryStatus,
    ...(listName ? { groceryListName: listName } : {}),
    stale: loaded.ok ? loaded.index.stale : false,
    summary,
    recipes: entries,
  });
}

export async function buildGroceryList(
  deps: Deps,
  session: ChefSession,
  args: unknown,
  timeoutMs = 32_000,
): Promise<ToolResult> {
  const gate = openProposal(session, args, 'grocery', 'Ask the user before building the grocery list.');
  if (!gate.ok) return gate.result;
  const proposal = gate.proposal;
  if (proposal.applied) return proposal.applied;
  const blocked = busyElsewhere(session, proposal.id);
  if (blocked) return blocked;
  if (proposal.unknown && !proposal.inflight) {
    const reconciled = await reconcileGrocery(deps.mealPlan, proposal);
    if (reconciled) return reconciled;
  }
  if (proposal.rejected || proposal.blocked) {
    return toolErr('timeout', proposal.blocked ?? 'That grocery list change was not retried.');
  }
  const fresh = await ensureGroceryFresh(deps.mealPlan, proposal);
  if (!fresh.ok) return fresh.result;
  if (!proposal.inflight) startGrocery(deps, session, proposal);
  return awaitSettled(proposal, session, timeoutMs);
}

function startPlan(deps: Deps, session: ChefSession, proposal: StoredProposal): void {
  session.busy = proposal.id;
  const abort = { aborted: false };
  proposal.abort = abort;
  const run = runPlanOps(deps.mealPlan, proposal, abort).then((result) => {
    proposal.settled = result;
    if (result.ok) {
      proposal.applied = result;
      proposal.unknown = false;
    }
    return result;
  });
  proposal.inflight = run.finally(() => {
    proposal.inflight = undefined;
    if (session.busy === proposal.id && !proposal.unknown) session.busy = undefined;
  });
}

function startGrocery(deps: Deps, session: ChefSession, proposal: StoredProposal): void {
  session.busy = proposal.id;
  const run = runGrocery(deps.mealPlan, proposal).then((result) => {
    proposal.settled = result;
    if (result.ok) {
      proposal.applied = result;
      proposal.unknown = false;
    }
    return result;
  });
  proposal.inflight = run.finally(() => {
    proposal.inflight = undefined;
    if (session.busy === proposal.id && !proposal.unknown) session.busy = undefined;
  });
}

async function awaitSettled(proposal: StoredProposal, session: ChefSession, timeoutMs: number): Promise<ToolResult> {
  const inflight = proposal.inflight;
  if (!inflight) return proposal.applied ?? proposal.settled ?? toolErr('timeout', 'That change is not running.');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  const raced = await Promise.race([inflight.then((result) => ({ result })), timeout]);
  if (timer) clearTimeout(timer);
  if (raced !== 'timeout') return raced.result;
  if (proposal.abort) proposal.abort.aborted = true;
  proposal.unknown = true;
  session.busy = proposal.id;
  return toolErr(
    'timeout',
    'That change did not finish in time. Whether it landed is unknown, so it was not retried. Check the meal plan before trying again.',
  );
}

async function reconcilePlan(mealPlan: MealPlanService, proposal: StoredProposal): Promise<ToolResult | null> {
  let plan: MealPlanResponse;
  try {
    plan = await mealPlan.get();
  } catch {
    return toolErr('meal_plan_unavailable', 'The meal plan is unavailable.');
  }
  const current = snapEntries(plan);
  if (sameEntries(current, entriesAfter(proposal.before, proposal.ops))) {
    proposal.unknown = false;
    proposal.applied = toolOk({
      proposalId: proposal.id,
      applied: true,
      reconciled: true,
      summary: proposal.summary,
      groceryStatus: plan.groceryStatus,
      entries: current,
    });
    return proposal.applied;
  }
  if (sameEntries(current, proposal.before)) {
    proposal.unknown = false;
    proposal.abort = undefined;
    return null;
  }
  proposal.blocked = 'The meal plan is in an unexpected state, so that change was not retried.';
  proposal.unknown = false;
  return toolErr('timeout', proposal.blocked);
}

async function reconcileGrocery(mealPlan: MealPlanService, proposal: StoredProposal): Promise<ToolResult | null> {
  let plan: MealPlanResponse;
  try {
    plan = await mealPlan.get();
  } catch {
    return toolErr('meal_plan_unavailable', 'The meal plan is unavailable.');
  }
  const currentPrint = groceryFingerprint(plan.groceryStatus, plan.plan.groceryList?.listId, snapEntries(plan));
  if (currentPrint === proposal.fingerprint) {
    proposal.unknown = false;
    return null;
  }
  if (plan.plan.groceryList && plan.groceryStatus === 'current') {
    proposal.unknown = false;
    proposal.applied = toolOk({
      proposalId: proposal.id,
      applied: true,
      reconciled: true,
      action: 'created',
      listName: plan.plan.groceryList.listName,
      groceryStatus: plan.groceryStatus,
      summary: `The grocery list "${plan.plan.groceryList.listName}" matches the meal plan.`,
    });
    return proposal.applied;
  }
  proposal.blocked = 'The grocery list is in an unexpected state, so it was not rebuilt.';
  proposal.unknown = false;
  return toolErr('timeout', proposal.blocked);
}

async function ensurePlanFresh(
  mealPlan: MealPlanService,
  proposal: StoredProposal,
): Promise<{ ok: true } | { ok: false; result: ToolResult }> {
  let plan: MealPlanResponse;
  try {
    plan = await mealPlan.get();
  } catch {
    return { ok: false, result: toolErr('meal_plan_unavailable', 'The meal plan is unavailable.') };
  }
  if (planFingerprint(snapEntries(plan)) !== proposal.fingerprint) {
    proposal.rejected = true;
    return {
      ok: false,
      result: toolErr('stale_proposal', 'The meal plan changed after that proposal. Ask again before changing it.'),
    };
  }
  return { ok: true };
}

async function ensureGroceryFresh(
  mealPlan: MealPlanService,
  proposal: StoredProposal,
): Promise<{ ok: true } | { ok: false; result: ToolResult }> {
  let plan: MealPlanResponse;
  try {
    plan = await mealPlan.get();
  } catch {
    return { ok: false, result: toolErr('meal_plan_unavailable', 'The meal plan is unavailable.') };
  }
  const now = groceryFingerprint(plan.groceryStatus, plan.plan.groceryList?.listId, snapEntries(plan));
  if (now !== proposal.fingerprint) {
    proposal.rejected = true;
    return {
      ok: false,
      result: toolErr('stale_proposal', 'The meal plan changed after that grocery preview. Ask again before building the list.'),
    };
  }
  return { ok: true };
}

function busyElsewhere(session: ChefSession, proposalId: string): ToolResult | null {
  if (session.busy && session.busy !== proposalId) {
    return toolErr('invalid', 'Another change is still unfinished. Check the meal plan before trying a different one.');
  }
  return null;
}

function snapEntries(plan: MealPlanResponse): PlanEntrySnap[] {
  return plan.plan.entries.map((entry) => ({ recipeId: entry.recipeId, scale: entry.scale }));
}

async function runPlanOps(
  mealPlan: MealPlanService,
  proposal: StoredProposal,
  abort: { aborted: boolean },
): Promise<ToolResult> {
  try {
    for (const op of proposal.ops) {
      if (abort.aborted) {
        return toolErr('timeout', 'Stopped the rest of that change because it took too long.');
      }
      if (op.op === 'remove') await mealPlan.remove(op.recipeId);
      else if (op.op === 'setScale') await mealPlan.update(op.recipeId, { scale: op.to });
      else await mealPlan.add({ recipeId: op.recipeId, scale: op.scale });
    }
    const plan = await mealPlan.get();
    return toolOk({
      proposalId: proposal.id,
      applied: true,
      summary: proposal.summary,
      groceryStatus: plan.groceryStatus,
      entries: plan.plan.entries.map((entry) => ({ recipeId: entry.recipeId, scale: entry.scale })),
    });
  } catch (err) {
    return mutationError(err);
  }
}

async function runGrocery(mealPlan: MealPlanService, proposal: StoredProposal): Promise<ToolResult> {
  try {
    const current = await mealPlan.get();
    if (current.plan.entries.length === 0) return toolErr('invalid', 'The meal plan has no recipes.');
    const mode = current.groceryStatus === 'outdated' ? 'update' : 'create';
    const built = await mealPlan.grocery({ mode });
    return toolOk({
      proposalId: proposal.id,
      applied: true,
      action: built.action,
      listName: built.list.name,
      groceryStatus: built.groceryStatus,
      summary:
        built.action === 'unchanged'
          ? `The grocery list "${built.list.name}" already matches the meal plan.`
          : built.action === 'updated'
            ? `Updated the grocery list "${built.list.name}".`
            : `Created the grocery list "${built.list.name}".`,
    });
  } catch (err) {
    return mutationError(err);
  }
}

function openProposal(
  session: ChefSession,
  args: unknown,
  kind: StoredProposal['kind'],
  confirmMessage: string,
): { ok: true; proposal: StoredProposal } | { ok: false; result: ToolResult } {
  if (!isRecord(args)) return { ok: false, result: toolErr('invalid', 'Expected a proposal id.') };
  if (args.confirmed !== true) return { ok: false, result: toolErr('not_confirmed', confirmMessage) };
  const proposalId = args.proposalId;
  if (typeof proposalId !== 'string' || proposalId.length < 8 || proposalId.length > 80) {
    return { ok: false, result: toolErr('invalid', 'Expected a proposal id from the previous step.') };
  }
  const proposal = session.proposals.get(proposalId);
  if (!proposal) return { ok: false, result: toolErr('proposal_not_found', 'That proposal expired. Ask again before changing anything.') };
  if (proposal.kind !== kind) return { ok: false, result: toolErr('invalid', 'That proposal is for a different action.') };
  if (proposal.blocked) return { ok: false, result: toolErr('timeout', proposal.blocked) };
  if (proposal.applied) return { ok: true, proposal };
  if (proposal.superseded) {
    return { ok: false, result: toolErr('stale_proposal', 'A newer proposal replaced that one. Only the latest proposal can be applied.') };
  }
  if (proposal.rejected) return { ok: false, result: toolErr('not_confirmed', 'The user declined that change.') };
  if (!proposal.authorizedTurnId) {
    return {
      ok: false,
      result: toolErr(
        'not_confirmed',
        `${confirmMessage} The user's reply right after you described this change must be a plain yes. Propose it again, say exactly what will change, and ask a yes-or-no question.`,
      ),
    };
  }
  return { ok: true, proposal };
}

function mutationError(err: unknown): ToolResult {
  if (isMealieError(err)) return toolErr('mealie_unavailable', 'The cookbook is temporarily unavailable.');
  if (isApiResponseError(err)) {
    if (err.error === 'recipe_not_found') return toolErr('no_matches', 'A recipe in that change is no longer available.');
    if (err.error === 'plan_empty') return toolErr('invalid', 'The meal plan has no recipes.');
    if (err.error === 'grocery_list_gone') return toolErr('meal_plan_unavailable', 'The linked grocery list no longer exists.');
    if (err.error === 'bad_request') return toolErr('invalid', 'That change was rejected.');
  }
  return toolErr('meal_plan_unavailable', 'The meal plan is unavailable.');
}

type Change =
  | { kind: 'add'; ref: Record<string, unknown>; scale?: number }
  | { kind: 'remove'; ref: Record<string, unknown> }
  | { kind: 'setScale'; ref: Record<string, unknown>; scale: number };

function readChangeLists(args: Record<string, unknown>): { ok: true; changes: Change[] } | { ok: false; result: ToolResult } {
  const add = readRefList(args.add, true);
  const remove = readRefList(args.remove, false);
  const setScale = readRefList(args.setScale, true);
  if (!add.ok) return add;
  if (!remove.ok) return remove;
  if (!setScale.ok) return setScale;
  const changes: Change[] = [
    ...add.items.map((item) => ({ kind: 'add' as const, ref: item.ref, ...(item.scale !== undefined ? { scale: item.scale } : {}) })),
    ...remove.items.map((item) => ({ kind: 'remove' as const, ref: item.ref })),
    ...setScale.items.flatMap((item) => {
      if (item.scale === undefined) return [];
      return [{ kind: 'setScale' as const, ref: item.ref, scale: item.scale }];
    }),
  ];
  if (setScale.items.some((item) => item.scale === undefined)) {
    return { ok: false, result: toolErr('invalid', 'A scale change needs a scale.') };
  }
  if (changes.length === 0) return { ok: false, result: toolErr('invalid', 'Say which recipes to add, remove, or rescale.') };
  if (changes.length > MAX_OPS) return { ok: false, result: toolErr('invalid', `Ask for at most ${MAX_OPS} recipe changes at once.`) };
  return { ok: true, changes };
}

function readRefList(
  value: unknown,
  allowScale: boolean,
): { ok: true; items: { ref: Record<string, unknown>; scale?: number }[] } | { ok: false; result: ToolResult } {
  if (value === undefined) return { ok: true, items: [] };
  if (!Array.isArray(value)) return { ok: false, result: toolErr('invalid', 'Recipe changes must be a list.') };
  const items: { ref: Record<string, unknown>; scale?: number }[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return { ok: false, result: toolErr('invalid', 'Each recipe change must be an object.') };
    if (!allowScale && entry.scale !== undefined) {
      return { ok: false, result: toolErr('invalid', 'A removal does not take a scale.') };
    }
    let scale: number | undefined;
    if (entry.scale !== undefined) {
      if (typeof entry.scale !== 'number' || !Number.isFinite(entry.scale)) {
        return { ok: false, result: toolErr('invalid', 'Scale must be between 0.1 and 50.') };
      }
      scale = entry.scale;
    }
    items.push({ ref: entry, ...(scale !== undefined ? { scale } : {}) });
  }
  return { ok: true, items };
}

function readScale(value: number): number | null {
  if (!Number.isFinite(value) || value < 0.1 || value > 50) return null;
  return Math.round(value * 1000) / 1000;
}

function summarizeOps(ops: readonly PlanOp[]): string {
  const parts: string[] = [];
  for (const op of ops) {
    if (op.op === 'add' && op.alreadyOnPlan) parts.push(`${op.name} is already on the meal plan`);
    else if (op.op === 'add') parts.push(`add ${op.name}${op.scale === 1 ? '' : ` at ${op.scale} batches`}`);
    else if (op.op === 'remove') parts.push(`remove ${op.name}`);
    else if (op.from === op.to) parts.push(`leave ${op.name} at ${op.to} batches`);
    else parts.push(`change ${op.name} from ${op.from} to ${op.to} batches`);
  }
  if (parts.length === 1) return capitalize(parts[0] ?? '');
  return capitalize(`${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1] ?? ''}`);
}

function grocerySummary(
  entries: readonly { name: string | null; scale: number }[],
  action: 'create' | 'update' | 'unchanged',
  listName: string | undefined,
): string {
  const names = entries.map((entry) => entry.name ?? 'one recipe').join(', ');
  if (action === 'unchanged' && listName) return `The grocery list "${listName}" already matches ${names}.`;
  if (action === 'update' && listName) return `Update the grocery list "${listName}" for ${names}.`;
  return `Create a grocery list for ${names}.`;
}

function capitalize(value: string): string {
  if (!value) return value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
