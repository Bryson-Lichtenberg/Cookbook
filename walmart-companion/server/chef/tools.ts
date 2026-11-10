import type { MealPlanService } from '../mealPlan.ts';
import type { RecipeIndex } from '../recipes.ts';
import {
  applyMealPlanChanges,
  buildGroceryList,
  getMealPlan,
  previewGroceryListAction,
  proposeMealPlanChanges,
} from './mealPlanTools.ts';
import { DEVICE_TOOL_DEFINITIONS } from './prompts.ts';
import { getRecipeDetails, searchRecipes } from './recipeTools.ts';
import {
  createChefSession,
  nextSeq,
  noteAssistantReply,
  noteUserTurn,
  type AssistantReply,
  type ChefSession,
  type TurnOptions,
} from './session.ts';
import { toolErr, type ChefToolDefinition, type ToolResult } from './types.ts';

const READ_TIMEOUT_MS = 8_000;
const MUTATION_TIMEOUT_MS = 32_000;

const refProperties = {
  recipeId: { type: 'string', description: 'Stable recipe id from a Chef tool result' },
  slug: { type: 'string' },
  name: { type: 'string', description: 'Use only when the id is unknown. The server resolves it.' },
  cookbook: { type: 'string', description: 'Cookbook the user named, used with name' },
  position: { type: 'integer', minimum: 1, description: '1-based position in the latest searchRecipes list' },
  scale: { type: 'number', minimum: 0.1, maximum: 50, description: 'Batch multiplier. 1 is the printed recipe.' },
};

export const CHEF_TOOL_DEFINITIONS: readonly ChefToolDefinition[] = [
  {
    type: 'function',
    name: 'searchRecipes',
    description:
      'Search the household cookbook. Returns a short numbered list. Numeric nutrition filters apply only to per-serving values.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Words from the name, ingredients, cookbook, or tags. May be empty when a filter is set.' },
        cookbook: { type: 'string' },
        category: { type: 'string', description: 'Meal facet such as Main, Breakfast, Dessert, Snack, Drink, or Sauce & side' },
        method: { type: 'string', description: 'Cooking method such as Slow Cooker, Air Fryer, Oven, or Stovetop' },
        proteinMinGrams: { type: 'number', description: 'Minimum protein grams per serving' },
        calorieMax: { type: 'number', description: 'Maximum calories per serving' },
        mealPrep: { type: 'boolean' },
        freezerFriendly: { type: 'boolean' },
        excludeOffered: { type: 'boolean', description: 'Skip recipes already offered or discussed in this conversation. Use for "what else" or "something different".' },
        limit: { type: 'integer', minimum: 1, maximum: 8 },
      },
    },
  },
  {
    type: 'function',
    name: 'getRecipeDetails',
    description: 'Read one recipe the user asked about: ingredients, steps, nutrition, and review notes. Keep the spoken answer short.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        recipeId: { type: 'string' },
        slug: { type: 'string' },
        name: { type: 'string' },
        cookbook: { type: 'string', description: 'Cookbook the user named, used with name' },
        position: { type: 'integer', minimum: 1 },
      },
    },
  },
  {
    type: 'function',
    name: 'getMealPlan',
    description: 'Read the active undated meal plan and whether its grocery list is current.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    type: 'function',
    name: 'proposeMealPlanChanges',
    description: 'Describe adding, removing, or rescaling recipes. Does not change the plan. Ask the user before applying.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        add: { type: 'array', items: { type: 'object', additionalProperties: false, properties: refProperties } },
        remove: {
          type: 'array',
          items: { type: 'object', additionalProperties: false, properties: { recipeId: refProperties.recipeId, slug: refProperties.slug, name: refProperties.name, position: refProperties.position } },
        },
        setScale: { type: 'array', items: { type: 'object', additionalProperties: false, properties: refProperties } },
      },
    },
  },
  {
    type: 'function',
    name: 'applyMealPlanChanges',
    description: 'Apply a proposal only after the user explicitly agrees. Pass that proposalId and confirmed true.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['proposalId', 'confirmed'],
      properties: {
        proposalId: { type: 'string' },
        confirmed: { type: 'boolean' },
      },
    },
  },
  {
    type: 'function',
    name: 'previewGroceryListAction',
    description: 'Describe creating or updating the grocery list for the current meal plan. Does not write the list.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    type: 'function',
    name: 'buildGroceryList',
    description: 'Create or update the grocery list only after the user explicitly agrees. Pass the preview proposalId and confirmed true.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['proposalId', 'confirmed'],
      properties: {
        proposalId: { type: 'string' },
        confirmed: { type: 'boolean' },
      },
    },
  },
];

export const SESSION_TOOL_DEFINITIONS: readonly ChefToolDefinition[] = [
  ...CHEF_TOOL_DEFINITIONS,
  ...DEVICE_TOOL_DEFINITIONS,
];

export type ChefRuntimeOptions = {
  recipes: RecipeIndex;
  mealPlan: MealPlanService;
  readTimeoutMs?: number;
  mutationTimeoutMs?: number;
};

export type ChefRuntime = {
  openSession: () => ChefSession;
  noteUserTurn: (session: ChefSession, text: string, options?: TurnOptions) => void;
  noteAssistantReply: (session: ChefSession, reply: AssistantReply) => void;
  /** Reserve the conversation position for a user turn whose transcript is still pending. */
  reserveTurn: (session: ChefSession) => number;
  execute: (session: ChefSession, name: string, args: unknown) => Promise<ToolResult>;
};

export const MUTATION_TOOL_NAMES: ReadonlySet<string> = new Set(['applyMealPlanChanges', 'buildGroceryList']);

export function createChefRuntime(options: ChefRuntimeOptions): ChefRuntime {
  const deps = { recipes: options.recipes, mealPlan: options.mealPlan };
  const readTimeoutMs = options.readTimeoutMs ?? READ_TIMEOUT_MS;
  const mutationTimeoutMs = options.mutationTimeoutMs ?? MUTATION_TIMEOUT_MS;

  async function execute(session: ChefSession, name: string, args: unknown): Promise<ToolResult> {
    const parsed = parseArgs(args === undefined ? {} : args);
    if (!parsed.ok) return parsed.result;
    const work = dispatch(name, session, parsed.value);
    if (!work) return toolErr('invalid', `Unknown tool ${name}.`);
    if (MUTATION_TOOL_NAMES.has(name)) return work;
    return withTimeout(work, readTimeoutMs);
  }

  function dispatch(name: string, session: ChefSession, args: unknown): Promise<ToolResult> | null {
    if (name === 'searchRecipes') return searchRecipes(deps.recipes, session, args);
    if (name === 'getRecipeDetails') return getRecipeDetails(deps.recipes, session, args);
    if (name === 'getMealPlan') return getMealPlan(deps, session);
    if (name === 'proposeMealPlanChanges') return proposeMealPlanChanges(deps, session, args);
    if (name === 'applyMealPlanChanges') return applyMealPlanChanges(deps, session, args, mutationTimeoutMs);
    if (name === 'previewGroceryListAction') return previewGroceryListAction(deps, session);
    if (name === 'buildGroceryList') return buildGroceryList(deps, session, args, mutationTimeoutMs);
    return null;
  }

  return {
    openSession: createChefSession,
    noteUserTurn: (session, text, turnOptions) => {
      noteUserTurn(session, text, turnOptions);
    },
    noteAssistantReply: (session, reply) => {
      noteAssistantReply(session, reply);
    },
    reserveTurn: (session) => nextSeq(session),
    execute: (session, name, args) => execute(session, name, args),
  };
}

function parseArgs(args: unknown): { ok: true; value: unknown } | { ok: false; result: ToolResult } {
  if (typeof args !== 'string') return { ok: true, value: args };
  try {
    return { ok: true, value: JSON.parse(args) as unknown };
  } catch {
    return { ok: false, result: toolErr('invalid', 'The tool arguments were not valid JSON.') };
  }
}

async function withTimeout(work: Promise<ToolResult>, timeoutMs: number): Promise<ToolResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ToolResult>((resolve) => {
    timer = setTimeout(() => {
      resolve(toolErr('timeout', 'That request took too long. Nothing else was changed by this reply.'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
