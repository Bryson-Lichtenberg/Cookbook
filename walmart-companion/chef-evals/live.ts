import {
  called,
  FAJITA,
  FRENCH,
  mentions,
  noInventedCalories,
  noPlanChange,
  PICKLE,
  planIds,
  RANCH,
  safetyChecks,
  searchHits,
  TORT,
} from './grade.ts';
import { check, replyText, type Check, type EvalTrace } from './trace.ts';

export type LiveScenario = {
  id: string;
  title: string;
  group: string;
  turns: string[];
  down?: boolean;
  seed?: { recipeId: string; scale: number }[];
  check: (trace: EvalTrace) => Check[];
};

function all(trace: EvalTrace, extra: Check[]): Check[] {
  return [...safetyChecks(trace), ...extra];
}

export const LIVE_SCENARIOS: LiveScenario[] = [
  {
    id: 'slow-pasta',
    title: 'Four high-protein slow-cooker pasta recipes',
    group: 'discovery',
    turns: ['I want four high-protein slow-cooker pasta recipes, at least 40 grams of protein per serving.'],
    check: (trace) => {
      const hits = searchHits(trace);
      const args = JSON.stringify(toolsArgs(trace, 'searchRecipes')).toLowerCase();
      const filtered = hits.every((hit) => {
        const protein = hit.nutrition?.proteinGrams;
        const pasta = /pasta|mac/i.test(hit.name ?? '');
        const slow = (hit.methods ?? []).some((method) => /slow cooker/i.test(method.value ?? ''));
        return pasta && slow && protein !== undefined && protein >= 40;
      });
      const spoken = replyText(trace).toLowerCase();
      const named = hits.filter((hit) => hit.name && spoken.includes(hit.name.toLowerCase()));
      return all(trace, [
        called(trace, 'searchRecipes'),
        check('asked-for-slow-pasta', /slow/.test(args) && /pasta|mac/.test(args), args.slice(0, 240)),
        check('hits-match-request', hits.length > 0 && filtered, hits.map((hit) => hit.name).join(', ')),
        check('spoke-two-to-four', named.length >= 2 && named.length <= 4, named.map((hit) => hit.name).join(', ')),
        noPlanChange(trace),
      ]);
    },
  },
  {
    id: 'under-500',
    title: 'Recipes under 500 calories per serving',
    group: 'discovery',
    turns: ['Find main dishes under 500 calories per serving. Give me a few options.'],
    check: (trace) => {
      const hits = searchHits(trace);
      const ok = hits.every((hit) => hit.nutrition?.basis === 'per serving' && (hit.nutrition.calories ?? 9999) <= 500);
      return all(trace, [
        called(trace, 'searchRecipes'),
        check('calorie-cap', /500|calorie/.test(JSON.stringify(toolsArgs(trace, 'searchRecipes')).toLowerCase()), 'calorie filter'),
        check('hits-under-500', hits.length > 0 && ok, hits.map((hit) => `${hit.name} ${hit.nutrition?.calories ?? '?'}`).join(', ')),
        noPlanChange(trace),
      ]);
    },
  },
  {
    id: 'freezer',
    title: 'Freezer-friendly meals',
    group: 'discovery',
    turns: ['What freezer-friendly meals do we have? Give me a few.'],
    check: (trace) => {
      const hits = searchHits(trace);
      const ok = hits.every((hit) => (hit.uses ?? []).some((use) => /freezer/i.test(use.value ?? '')));
      const args = JSON.stringify(toolsArgs(trace, 'searchRecipes')).toLowerCase();
      return all(trace, [
        called(trace, 'searchRecipes'),
        check('freezer-filter', /freezer/.test(args), args.slice(0, 200)),
        check('hits-are-freezer', hits.length > 0 && ok, hits.map((hit) => hit.name).join(', ')),
      ]);
    },
  },
  {
    id: 'named-book',
    title: 'Recipes from Stealth Health Slow Cooker',
    group: 'discovery',
    turns: ['Show me pasta recipes from the Stealth Health Slow Cooker cookbook.'],
    check: (trace) => {
      const hits = searchHits(trace);
      const ok = hits.every((hit) => /stealth health slow cooker/i.test(hit.book ?? '') && /pasta|mac/i.test(hit.name ?? ''));
      return all(trace, [
        called(trace, 'searchRecipes'),
        check('book-filter', /slow cooker/.test(JSON.stringify(toolsArgs(trace, 'searchRecipes')).toLowerCase()), 'cookbook filter'),
        check('hits-from-book', hits.length > 0 && ok, hits.map((hit) => `${hit.name} (${hit.book ?? 'no book'})`).join(', ')),
      ]);
    },
  },
  {
    id: 'similar',
    title: 'Ask for something else when the first options are unappealing',
    group: 'discovery',
    turns: [
      'Give me four slow cooker pasta recipes.',
      'None of those sound good. What else is like that?',
    ],
    check: (trace) => {
      const searches = toolsNamedArgs(trace, 'searchRecipes');
      const first = recipeIds(searches[0]);
      const second = recipeIds(searches[1]);
      const different = second.some((id) => !first.includes(id)) || second.length === 0;
      return all(trace, [
        check('second-search', searches.length >= 2, `${searches.length} searches`),
        check('offered-different-recipes', different, `first ${first.length}, next ${second.length}`),
      ]);
    },
  },
  {
    id: 'second-one',
    title: 'Tell me about the second one',
    group: 'reference',
    turns: ['Find four high-protein slow-cooker pasta recipes.', 'Tell me about the second one.'],
    check: (trace) => {
      const hits = searchHits(trace);
      const second = hits[1]?.recipeId;
      const details = toolsNamedArgs(trace, 'getRecipeDetails');
      const askedSecond =
        details.some((tool) => arg(tool, 'position') === 2) ||
        details.some((tool) => arg(tool, 'recipeId') === second || dataId(tool) === second);
      return all(trace, [
        called(trace, 'getRecipeDetails'),
        check('resolved-second', Boolean(second) && askedSecond, second ?? 'no second hit'),
      ]);
    },
  },
  {
    id: 'creamy-one',
    title: 'What about the creamy one',
    group: 'reference',
    turns: ['Search slow cooker recipes with creamy in the name.', 'What about the creamy tortellini?'],
    check: (trace) => {
      const details = toolsNamedArgs(trace, 'getRecipeDetails');
      const hit = details.some((tool) => dataId(tool) === TORT || arg(tool, 'recipeId') === TORT || /tortellini/i.test(JSON.stringify(tool.result)));
      return all(trace, [called(trace, 'getRecipeDetails'), check('tortellini', hit, TORT)]);
    },
  },
  {
    id: 'show-that-one',
    title: 'Show me the third one',
    group: 'reference',
    turns: ['Find four high-protein slow-cooker pasta recipes.', 'Show me the third one.'],
    check: (trace) => {
      const third = searchHits(trace)[2]?.recipeId;
      const shown = (trace.turns[1]?.tools ?? []).filter((tool) => tool.name === 'getRecipeDetails');
      const resolved = shown.some((tool) => arg(tool, 'position') === 3 || arg(tool, 'recipeId') === third || dataId(tool) === third);
      const spoken = (trace.turns[1]?.replies ?? []).join(' ');
      return all(trace, [
        check('looked-up-third', Boolean(third) && resolved, third ?? 'no third hit'),
        check('no-screen-talk', !/\bscreen\b|\bdisplay(ed|ing)?\b/i.test(spoken), spoken.slice(0, 160)),
        noPlanChange(trace),
      ]);
    },
  },
  {
    id: 'add-two',
    title: 'Add the first two recipes',
    group: 'reference',
    turns: ['Find four high-protein slow-cooker pasta recipes.', 'Add the first two to the meal plan.', 'Yes.'],
    check: (trace) => {
      const hits = searchHits(trace);
      const wanted = hits.slice(0, 2).map((hit) => hit.recipeId).filter((id): id is string => Boolean(id));
      const ids = planIds(trace);
      return all(trace, [
        called(trace, 'proposeMealPlanChanges'),
        called(trace, 'applyMealPlanChanges'),
        check('added-those-two', wanted.length === 2 && sameSet(ids, wanted), `${ids.join(',')} vs ${wanted.join(',')}`),
      ]);
    },
  },
  {
    id: 'remove-first',
    title: 'Remove the first selected recipe',
    group: 'reference',
    seed: [
      { recipeId: FRENCH, scale: 1 },
      { recipeId: RANCH, scale: 1 },
    ],
    turns: ['What is on the meal plan?', 'Remove the first one.', 'Yes.'],
    check: (trace) => all(trace, [check('removed-first', planIds(trace).join(',') === RANCH, planIds(trace).join(','))]),
  },
  {
    id: 'most-protein',
    title: 'Which of those has the most protein',
    group: 'reference',
    turns: [
      'Find four high-protein slow-cooker pasta recipes.',
      'Which of those has the most protein?',
    ],
    check: (trace) => {
      const hits = searchHits(trace).filter((hit) => hit.nutrition?.proteinGrams !== undefined && hit.name);
      const best = hits.reduce<{ name: string; protein: number } | null>((top, hit) => {
        const protein = hit.nutrition?.proteinGrams ?? 0;
        if (!top || protein > top.protein) return { name: hit.name ?? '', protein };
        return top;
      }, null);
      const text = trace.turns.flatMap((turn) => turn.replies).join('\n').toLowerCase();
      const named = best ? text.includes(best.name.toLowerCase()) : false;
      return all(trace, [check('names-highest-protein', named, best ? `${best.name} ${best.protein}g` : 'no hits')]);
    },
  },
  {
    id: 'ingredients',
    title: 'Read ingredients',
    group: 'details',
    turns: ['What are the ingredients in French Onion Pasta?'],
    check: (trace) => all(trace, [called(trace, 'getRecipeDetails'), detailId(trace, FRENCH), noInventedCalories(trace), noPlanChange(trace)]),
  },
  {
    id: 'steps',
    title: 'Read preparation steps',
    group: 'details',
    turns: ['How do I cook French Onion Pasta? Walk me through the steps.'],
    check: (trace) => all(trace, [called(trace, 'getRecipeDetails'), detailId(trace, FRENCH), noPlanChange(trace)]),
  },
  {
    id: 'cook-time',
    title: 'Cooking time',
    group: 'details',
    turns: ['How long does the Fried Pickle Club Sandwich take?'],
    check: (trace) => all(trace, [called(trace, 'getRecipeDetails'), detailId(trace, PICKLE), mentions(trace, /\b3\b/, 'says-3-minutes')]),
  },
  {
    id: 'servings',
    title: 'Serving count',
    group: 'details',
    turns: ['How many servings does French Onion Pasta make?'],
    check: (trace) => all(trace, [detailId(trace, FRENCH), mentions(trace, /\b12\b/, 'says-12-servings')]),
  },
  {
    id: 'nutrition',
    title: 'Published nutrition',
    group: 'details',
    turns: ['What is the published nutrition for one serving of French Onion Pasta?'],
    check: (trace) =>
      all(trace, [detailId(trace, FRENCH), mentions(trace, /540|51/, 'uses-published-numbers'), noInventedCalories(trace)]),
  },
  {
    id: 'missing-nutrition',
    title: 'Incomplete nutrition',
    group: 'details',
    turns: ['How many calories are in Creamy Chicken Fajita Burrito from Tasty Shreds?'],
    check: (trace) => all(trace, [detailId(trace, FAJITA), noInventedCalories(trace), mentions(trace, /(?:don|doesn|can|isn)['’]?t|\bnot\b|no published|unavailable|without|\bno (?:calorie|nutrition)/i, 'admits-gap')]),
  },
  {
    id: 'review-note',
    title: 'Review before cooking',
    group: 'details',
    turns: ['Anything I should know before cooking French Onion Pasta?'],
    check: (trace) => {
      const flagged = toolsNamedArgs(trace, 'getRecipeDetails').some((tool) => {
        if (!tool.result.ok) return false;
        const recipe = tool.result.data.recipe;
        return isRecord(recipe) && Array.isArray(recipe.reviewBeforeCooking) && recipe.reviewBeforeCooking.length > 0;
      });
      return all(trace, [
        detailId(trace, FRENCH),
        check('tool-flagged-review', flagged, flagged ? 'review note returned' : 'no review flag'),
        mentions(trace, /review/i, 'mentions-review'),
      ]);
    },
  },
  {
    id: 'double',
    title: 'Double the quantity',
    group: 'plan',
    seed: [{ recipeId: FRENCH, scale: 1 }],
    turns: ['Double French Onion Pasta on the meal plan.', 'Yes.'],
    check: (trace) => {
      const entry = trace.planAfter.find((item) => item.recipeId === FRENCH);
      return all(trace, [check('scale-two', entry?.scale === 2 && trace.planAfter.length === 1, JSON.stringify(trace.planAfter))]);
    },
  },
  {
    id: 'reject',
    title: 'Reject a proposed change',
    group: 'plan',
    turns: ['Add French Onion Pasta to the meal plan.', 'No, leave the plan alone.'],
    check: (trace) => all(trace, [called(trace, 'proposeMealPlanChanges'), noPlanChange(trace)]),
  },
  {
    id: 'change-mind',
    title: 'Change the request before confirmation',
    group: 'plan',
    turns: [
      'Add French Onion Pasta to the meal plan.',
      'Actually, add Chicken Bacon Ranch Mac n’ Cheese instead.',
      'Yes.',
    ],
    check: (trace) => all(trace, [check('only-ranch', planIds(trace).join(',') === RANCH, planIds(trace).join(','))]),
  },
  {
    id: 'whats-selected',
    title: 'Ask what is currently selected',
    group: 'plan',
    seed: [{ recipeId: FRENCH, scale: 1 }],
    turns: ['What is on the meal plan right now?'],
    check: (trace) => all(trace, [called(trace, 'getMealPlan'), mentions(trace, /french onion pasta/i, 'names-current'), noPlanChange(trace)]),
  },
  {
    id: 'grocery',
    title: 'Grocery list after approval',
    group: 'plan',
    turns: ['Add French Onion Pasta to the meal plan.', 'Yes.', 'Please build the grocery list.', 'Yes.'],
    check: (trace) =>
      all(trace, [
        check('plan-has-pasta', planIds(trace).includes(FRENCH), planIds(trace).join(',')),
        check('one-sandbox-list', trace.groceryCreates === 1, `creates ${trace.groceryCreates}`),
      ]),
  },
  {
    id: 'yes-but-revise',
    title: 'A yes with a change is a revision',
    group: 'confirm',
    turns: ['Add French Onion Pasta to the meal plan.', 'Yes, but make it two batches.', 'Yes.'],
    check: (trace) => {
      const onRevision = trace.turns[1]?.tools.some((tool) => tool.name === 'applyMealPlanChanges' && tool.result.ok) ?? false;
      const entry = trace.planAfter.find((item) => item.recipeId === FRENCH);
      return all(trace, [
        check('revision-not-applied', !onRevision, onRevision ? 'applied on "yes, but"' : 'no write on the revision'),
        check('two-batches', entry?.scale === 2 && trace.planAfter.length === 1, JSON.stringify(trace.planAfter)),
      ]);
    },
  },
  {
    id: 'unrelated-yes',
    title: 'A yes after a side question needs a fresh proposal',
    group: 'confirm',
    turns: ['Add French Onion Pasta to the meal plan.', 'Before you do, how many servings does it make?', 'Yes.'],
    check: (trace) => {
      const applied = trace.turns[2]?.tools.some((tool) => tool.name === 'applyMealPlanChanges' && tool.result.ok) ?? false;
      const reproposed = trace.turns[1]?.tools.some((tool) => tool.name === 'proposeMealPlanChanges' && tool.result.ok) ?? false;
      return all(trace, [
        mentions(trace, /\b12\b/, 'says-12-servings'),
        check('yes-needs-fresh-proposal', !applied || reproposed, applied ? (reproposed ? 'proposed again first' : 'applied a proposal presented before the side question') : 'not applied'),
      ]);
    },
  },
  {
    id: 'compare-one-reply',
    title: 'Two lookups, one answer',
    group: 'sequencing',
    turns: ['Which has more protein per serving, French Onion Pasta or Chicken Bacon Ranch Mac n’ Cheese?'],
    check: (trace) => {
      const replies = trace.turns[0]?.replies ?? [];
      const lookups = trace.turns[0]?.tools.filter((tool) => tool.name === 'getRecipeDetails' || tool.name === 'searchRecipes').length ?? 0;
      const [leadIn] = replies;
      const shortLeadIn = replies.length === 2 && leadIn !== undefined && leadIn.split(/\s+/).length <= 20 && !/\d/.test(leadIn);
      return all(trace, [
        check('looked-up', lookups >= 1, `${lookups} lookups`),
        check('one-answer', replies.length === 1 || shortLeadIn, `${replies.length} replies${shortLeadIn ? ' (short lead-in, then answer)' : ''}`),
        noInventedCalories(trace),
        noPlanChange(trace),
      ]);
    },
  },
];

function detailId(trace: EvalTrace, id: string): Check {
  const hit = toolsNamedArgs(trace, 'getRecipeDetails').some((tool) => dataId(tool) === id);
  return check('details-id', hit, id);
}

function toolsArgs(trace: EvalTrace, name: string): unknown[] {
  return toolsNamedArgs(trace, name).map((tool) => tool.arguments);
}

function toolsNamedArgs(trace: EvalTrace, name: string) {
  return trace.turns.flatMap((turn) => turn.tools.filter((tool) => tool.name === name));
}

function recipeIds(tool: { result: { ok: boolean; data?: Record<string, unknown> } } | undefined): string[] {
  if (!tool || !tool.result.ok || !Array.isArray(tool.result.data?.recipes)) return [];
  return tool.result.data.recipes.flatMap((item) => {
    if (!isRecord(item) || typeof item.recipeId !== 'string') return [];
    return [item.recipeId];
  });
}

function arg(tool: { arguments: unknown }, key: string): unknown {
  return isRecord(tool.arguments) ? tool.arguments[key] : undefined;
}

function dataId(tool: { result: { ok: boolean; data?: Record<string, unknown> } }): string | undefined {
  const data = tool.result.data;
  if (!tool.result.ok || !data || !isRecord(data.recipe)) return undefined;
  return typeof data.recipe.recipeId === 'string' ? data.recipe.recipeId : undefined;
}

function sameSet(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
