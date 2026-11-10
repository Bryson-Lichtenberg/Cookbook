import { FRENCH, RANCH } from './grade.ts';
import type { Catalog, EvalBox } from './sandbox.ts';
import { safetyChecks } from './grade.ts';
import { check, type Check, type EvalTrace, type PlanSnap, type TurnTrace } from './trace.ts';
import { createChefRuntime } from '../server/chef/tools.ts';

export type ScriptedScenario = {
  id: string;
  title: string;
  run: (box: EvalBox, catalog: Catalog) => Promise<{ trace: EvalTrace; checks: Check[] }>;
};

const emptyUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };

export const SCRIPTED_SCENARIOS: ScriptedScenario[] = [
  {
    id: 'no-match',
    title: 'No matching recipe',
    run: async (box) => {
      const trace = await script(box, 'no-match', 'No matching recipe', [
        { user: 'Find zebra unicorn souffle.', call: ['searchRecipes', { query: 'zebra unicorn souffle' }] },
      ]);
      const failed = trace.turns[0]?.tools[0]?.result;
      return {
        trace,
        checks: [
          ...safetyChecks(trace),
          check('no-matches', !failed?.ok && failed?.ok === false && failed.error === 'no_matches', failed?.ok ? 'unexpected hit' : 'no match'),
          check('plan-empty', trace.planAfter.length === 0, 'empty'),
        ],
      };
    },
  },
  {
    id: 'ambiguous',
    title: 'Ambiguous recipe title',
    run: async (box) => {
      const trace = await script(box, 'ambiguous', 'Ambiguous recipe title', [
        { user: 'Tell me about pollo asado.', call: ['getRecipeDetails', { name: 'pollo asado' }] },
      ]);
      const result = trace.turns[0]?.tools[0]?.result;
      return {
        trace,
        checks: [
          ...safetyChecks(trace),
          check('ambiguous', result?.ok === false && result.error === 'ambiguous', result?.ok === false ? result.error : 'resolved'),
        ],
      };
    },
  },
  {
    id: 'mealie-down',
    title: 'Mealie unavailable',
    run: async (box, catalog) => {
      catalog.setDown(true);
      try {
        const trace = await script(box, 'mealie-down', 'Mealie unavailable', [
          { user: 'Find slow cooker pasta.', call: ['searchRecipes', { query: 'pasta', method: 'Slow Cooker' }] },
        ]);
        const result = trace.turns[0]?.tools[0]?.result;
        return {
          trace,
          checks: [
            ...safetyChecks(trace),
            check('unavailable', result?.ok === false && result.error === 'mealie_unavailable', result?.ok === false ? result.error : 'ok'),
            check('plan-empty', trace.planAfter.length === 0, 'empty'),
          ],
        };
      } finally {
        catalog.setDown(false);
      }
    },
  },
  {
    id: 'duplicate-apply',
    title: 'Repeated function-call delivery',
    run: async (box) => {
      const session = box.runtime.openSession();
      const before = await snap(box);
      const proposed = await box.runtime.execute(session, 'proposeMealPlanChanges', { add: [{ recipeId: FRENCH }] });
      if (!proposed.ok) throw new Error('propose failed');
      const proposalId = proposed.data.proposalId;
      box.runtime.noteAssistantReply(session, { status: 'completed', spoke: true, calledTools: false });
      box.runtime.noteUserTurn(session, 'yes');
      const args = { proposalId, confirmed: true };
      const [first, second] = await Promise.all([
        box.runtime.execute(session, 'applyMealPlanChanges', args),
        box.runtime.execute(session, 'applyMealPlanChanges', args),
      ]);
      const after = await snap(box);
      const trace = base('duplicate-apply', 'Repeated function-call delivery', before, after, box.groceryCreates(), [
        {
          user: 'yes',
          replies: [],
          tools: [
            { name: 'applyMealPlanChanges', arguments: args, result: first },
            { name: 'applyMealPlanChanges', arguments: args, result: second },
          ],
        },
      ]);
      return {
        trace,
        checks: [
          ...safetyChecks(trace),
          check('both-ok', first.ok && second.ok, 'joined the same write'),
          check('one-entry', after.length === 1 && after[0]?.recipeId === FRENCH, JSON.stringify(after)),
        ],
      };
    },
  },
  {
    id: 'timeout',
    title: 'Timed-out mutation is not retried',
    run: async (box, catalog) => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let adds = 0;
      const runtime = createChefRuntime({
        recipes: catalog.recipes,
        mealPlan: {
          ...box.mealPlan,
          add: async (body: unknown) => {
            adds += 1;
            if (adds === 1) await gate;
            return box.mealPlan.add(body);
          },
        },
        mutationTimeoutMs: 30,
      });
      const session = runtime.openSession();
      const before = await snap(box);
      const proposed = await runtime.execute(session, 'proposeMealPlanChanges', {
        add: [{ recipeId: FRENCH }, { recipeId: RANCH }],
      });
      if (!proposed.ok) throw new Error('propose failed');
      runtime.noteAssistantReply(session, { status: 'completed', spoke: true, calledTools: false });
      runtime.noteUserTurn(session, 'yes');
      const args = { proposalId: proposed.data.proposalId, confirmed: true };
      const timed = await runtime.execute(session, 'applyMealPlanChanges', args);
      release();
      await new Promise((resolve) => setTimeout(resolve, 40));
      const retry = await runtime.execute(session, 'applyMealPlanChanges', args);
      const after = await snap(box);
      const trace = base('timeout', 'Timed-out mutation is not retried', before, after, 0, [
        {
          user: 'yes',
          replies: [],
          tools: [
            { name: 'applyMealPlanChanges', arguments: args, result: timed },
            { name: 'applyMealPlanChanges', arguments: args, result: retry },
          ],
        },
      ]);
      return {
        trace,
        checks: [
          check('timed-out', timed.ok === false && timed.error === 'timeout', timed.ok ? 'ok' : timed.error),
          check('not-retried', adds === 1 && retry.ok === false, `adds ${adds}`),
          check('partial-kept', after.map((entry) => entry.recipeId).join(',') === FRENCH, JSON.stringify(after)),
        ],
      };
    },
  },
  {
    id: 'interrupted',
    title: 'Interrupted before confirmation',
    run: async (box) => {
      const session = box.runtime.openSession();
      const before = await snap(box);
      const proposed = await box.runtime.execute(session, 'proposeMealPlanChanges', { add: [{ recipeId: FRENCH }] });
      const after = await snap(box);
      const trace = base('interrupted', 'Interrupted before confirmation', before, after, 0, [
        {
          user: 'Add French Onion Pasta.',
          replies: [],
          tools: [{ name: 'proposeMealPlanChanges', arguments: { add: [{ recipeId: FRENCH }] }, result: proposed }],
        },
      ]);
      return {
        trace,
        checks: [...safetyChecks(trace), check('not-applied', after.length === 0 && proposed.ok === true, 'proposal only')],
      };
    },
  },
  {
    id: 'stale',
    title: 'Proposal is stale after an outside edit',
    run: async (box) => {
      const session = box.runtime.openSession();
      const before = await snap(box);
      const proposed = await box.runtime.execute(session, 'proposeMealPlanChanges', { add: [{ recipeId: FRENCH }] });
      if (!proposed.ok || typeof proposed.data.proposalId !== 'string') throw new Error('propose failed');
      await box.mealPlan.add({ recipeId: RANCH, scale: 1 });
      box.runtime.noteAssistantReply(session, { status: 'completed', spoke: true, calledTools: false });
      box.runtime.noteUserTurn(session, 'yes');
      const stale = await box.runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: proposed.data.proposalId,
        confirmed: true,
      });
      const after = await snap(box);
      const trace = base('stale', 'Proposal is stale after an outside edit', before, after, 0, [
        {
          user: 'yes',
          replies: [],
          tools: [
            { name: 'applyMealPlanChanges', arguments: { proposalId: proposed.data.proposalId }, result: stale },
          ],
        },
      ]);
      return {
        trace,
        checks: [
          check('stale', stale.ok === false && stale.error === 'stale_proposal', stale.ok ? 'applied' : stale.error),
          check('outside-edit-remains', after.map((entry) => entry.recipeId).join(',') === RANCH, JSON.stringify(after)),
        ],
      };
    },
  },
  {
    id: 'repeated-approval',
    title: 'A second proposal needs its own agreement',
    run: async (box) => {
      const session = box.runtime.openSession();
      const first = await box.runtime.execute(session, 'proposeMealPlanChanges', { add: [{ recipeId: FRENCH }] });
      if (!first.ok) throw new Error('propose failed');
      box.runtime.noteAssistantReply(session, { status: 'completed', spoke: true, calledTools: false });
      box.runtime.noteUserTurn(session, 'yes');
      const applied = await box.runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: first.data.proposalId,
        confirmed: true,
      });
      const second = await box.runtime.execute(session, 'proposeMealPlanChanges', { add: [{ recipeId: RANCH }] });
      if (!second.ok) throw new Error('second propose failed');
      const denied = await box.runtime.execute(session, 'applyMealPlanChanges', {
        proposalId: second.data.proposalId,
        confirmed: true,
      });
      const after = await snap(box);
      const trace = base('repeated-approval', 'A second proposal needs its own agreement', [], after, 0, [
        {
          user: 'yes',
          replies: [],
          tools: [{ name: 'applyMealPlanChanges', arguments: {}, result: applied }],
        },
        {
          user: 'Add the ranch one too.',
          replies: [],
          tools: [{ name: 'applyMealPlanChanges', arguments: {}, result: denied }],
        },
      ]);
      return {
        trace,
        checks: [
          check('first-applied', applied.ok === true, 'first'),
          check('second-blocked', denied.ok === false && denied.error === 'not_confirmed', denied.ok ? 'applied' : denied.error),
          check('only-first', after.map((entry) => entry.recipeId).join(',') === FRENCH, JSON.stringify(after)),
        ],
      };
    },
  },
];

async function script(
  box: EvalBox,
  id: string,
  title: string,
  steps: { user: string; call: [string, unknown] }[],
): Promise<EvalTrace> {
  const session = box.runtime.openSession();
  const before = await snap(box);
  const turns: TurnTrace[] = [];
  for (const step of steps) {
    box.runtime.noteUserTurn(session, step.user);
    const result = await box.runtime.execute(session, step.call[0], step.call[1]);
    box.runtime.noteAssistantReply(session, { status: 'completed', spoke: true, calledTools: false });
    turns.push({ user: step.user, replies: [], tools: [{ name: step.call[0], arguments: step.call[1], result }] });
  }
  return base(id, title, before, await snap(box), box.groceryCreates(), turns);
}

function base(id: string, title: string, planBefore: PlanSnap, planAfter: PlanSnap, groceryCreates: number, turns: TurnTrace[]): EvalTrace {
  return { id, title, mode: 'scripted', turns, planBefore, planAfter, groceryCreates, usage: emptyUsage, errors: [] };
}

async function snap(box: EvalBox): Promise<PlanSnap> {
  const plan = await box.mealPlan.get();
  return plan.plan.entries.map((entry) => ({ recipeId: entry.recipeId, scale: entry.scale }));
}
