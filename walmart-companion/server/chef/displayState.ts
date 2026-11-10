import type { ToolBatchEntry } from './realtime.ts';

const CARD_TTL_MS = 180_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FACE_TOOLS = new Set(['searchRecipes', 'getMealPlan', 'previewGroceryListAction', 'buildGroceryList']);

export type DisplaySummary = {
  name?: string;
  /** Mealie image cache key. Present only when the recipe has a photo. */
  image?: string;
  totalMinutes?: number;
  timeText?: string;
  nutrition?: {
    basis?: string;
    calories?: number;
    proteinGrams?: number;
  };
};

export type FacePayload = {
  version: 1;
  sessionId: string;
  sequence: number;
  mode: 'face';
};

export type RecipePayload = {
  version: 1;
  sessionId: string;
  sequence: number;
  mode: 'recipe';
  recipeId: string;
  title: string;
  proteinGrams?: number;
  calories?: number;
  nutritionBasis?: 'per serving';
  timeText?: string;
  hasPhoto: boolean;
  card: {
    path: string;
    width: 320;
    height: 240;
    format: 'rgb565be';
    bytes: 153600;
  };
  expiresAt: string;
};

export type DisplayPayload = FacePayload | RecipePayload;

export type DisplaySnapshot = {
  sequence: number;
  mode: 'face' | 'recipe';
  photo: boolean;
  /** True when this read turned an expired recipe card back into the face. */
  expired: boolean;
  imageKey?: string;
  body: DisplayPayload;
};

type NutritionFacts = {
  basis: string;
  calories?: number;
  proteinGrams?: number;
};

type RecipeFocus = {
  id: string;
  title: string;
  timeText?: string;
  nutrition?: NutritionFacts;
  hasPhoto: boolean;
  imageKey?: string;
};

type Session = {
  sequence: number;
  mode: 'face' | 'recipe';
  recipeId?: string;
  title?: string;
  proteinGrams?: number;
  calories?: number;
  nutritionBasis?: 'per serving';
  timeText?: string;
  hasPhoto?: boolean;
  imageKey?: string;
  refreshedAt?: number;
};

export type DisplayRegistry = {
  open: (sid: string) => void;
  close: (sid: string) => void;
  get: (sid: string, now: number) => DisplaySnapshot | null;
  observe: (sid: string, batch: readonly ToolBatchEntry[]) => void;
};

export function createDisplayRegistry(options: {
  now: () => number;
  cardTtlMs?: number;
  resolveSummary: (recipeId: string) => DisplaySummary | null | undefined;
}): DisplayRegistry {
  const cardTtlMs = options.cardTtlMs ?? CARD_TTL_MS;
  const sessions = new Map<string, Session>();

  function open(sid: string): void {
    sessions.set(sid, { sequence: 0, mode: 'face' });
  }

  function close(sid: string): void {
    sessions.delete(sid);
  }

  function get(sid: string, at: number): DisplaySnapshot | null {
    const session = sessions.get(sid);
    if (!session) return null;
    const expired = expire(session, at, cardTtlMs);
    return snapshot(sid, session, expired, cardTtlMs);
  }

  function observe(sid: string, batch: readonly ToolBatchEntry[]): void {
    const session = sessions.get(sid);
    if (!session) return;
    let next: Session | null;
    try {
      next = reduce(session, batch, options.now(), options.resolveSummary);
    } catch {
      return;
    }
    if (next) sessions.set(sid, next);
  }

  return { open, close, get, observe };
}

/** "1 hr 20 min" from a minute count. Hours only when the value reaches 60. */
export function formatTotalMinutes(totalMinutes: number | undefined): string | undefined {
  if (totalMinutes === undefined || !Number.isFinite(totalMinutes) || totalMinutes <= 0) return undefined;
  const minutes = Math.round(totalMinutes);
  if (minutes <= 0) return undefined;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (rest === 0) return `${hours} hr`;
  return `${hours} hr ${rest} min`;
}

function expire(session: Session, at: number, cardTtlMs: number): boolean {
  if (session.mode !== 'recipe' || session.refreshedAt === undefined) return false;
  if (at - session.refreshedAt <= cardTtlMs) return false;
  session.sequence += 1;
  session.mode = 'face';
  clearRecipe(session);
  return true;
}

function clearRecipe(session: Session): void {
  delete session.recipeId;
  delete session.title;
  delete session.proteinGrams;
  delete session.calories;
  delete session.nutritionBasis;
  delete session.timeText;
  delete session.hasPhoto;
  delete session.imageKey;
  delete session.refreshedAt;
}

function reduce(
  session: Session,
  batch: readonly ToolBatchEntry[],
  at: number,
  resolveSummary: (recipeId: string) => DisplaySummary | null | undefined,
): Session | null {
  const focus = focusOf(batch, resolveSummary);
  if (focus.kind === 'none') return null;
  if (focus.kind === 'face') {
    if (session.mode === 'face') return null;
    return { sequence: session.sequence + 1, mode: 'face' };
  }
  const recipe = focus.recipe;
  const facts = factsOf(recipe);
  if (session.mode === 'recipe' && session.recipeId === recipe.id) {
    return {
      sequence: session.sequence,
      mode: 'recipe',
      ...facts,
      refreshedAt: at,
    };
  }
  return {
    sequence: session.sequence + 1,
    mode: 'recipe',
    ...facts,
    refreshedAt: at,
  };
}

function factsOf(recipe: RecipeFocus): Omit<Session, 'sequence' | 'mode' | 'refreshedAt'> {
  const perServing = recipe.nutrition?.basis === 'per serving' ? recipe.nutrition : undefined;
  return {
    recipeId: recipe.id,
    title: recipe.title,
    hasPhoto: recipe.hasPhoto,
    ...(recipe.imageKey ? { imageKey: recipe.imageKey } : {}),
    ...(recipe.timeText ? { timeText: recipe.timeText } : {}),
    ...(perServing ? { nutritionBasis: 'per serving' as const } : {}),
    ...(perServing?.proteinGrams !== undefined ? { proteinGrams: perServing.proteinGrams } : {}),
    ...(perServing?.calories !== undefined ? { calories: perServing.calories } : {}),
  };
}

function focusOf(
  batch: readonly ToolBatchEntry[],
  resolveSummary: (recipeId: string) => DisplaySummary | null | undefined,
): { kind: 'none' } | { kind: 'face' } | { kind: 'recipe'; recipe: RecipeFocus } {
  if (!Array.isArray(batch)) return { kind: 'none' };
  const recipes = new Map<string, RecipeFocus>();
  let face = false;
  for (const entry of batch) {
    if (!entry || typeof entry.name !== 'string' || !entry.result) continue;
    if (!entry.result.ok) continue;
    if (entry.name === 'getRecipeDetails') {
      const recipe = recipeFromDetails(entry.result.data, resolveSummary);
      if (recipe) recipes.set(recipe.id, recipe);
      continue;
    }
    if (FACE_TOOLS.has(entry.name)) face = true;
  }
  if (recipes.size === 1) {
    const recipe = [...recipes.values()][0];
    if (!recipe) return { kind: 'none' };
    return { kind: 'recipe', recipe };
  }
  if (recipes.size > 1) return { kind: 'face' };
  if (face) return { kind: 'face' };
  return { kind: 'none' };
}

function recipeFromDetails(
  data: Record<string, unknown>,
  resolveSummary: (recipeId: string) => DisplaySummary | null | undefined,
): RecipeFocus | null {
  const recipe = data.recipe;
  if (!isRecord(recipe)) return null;
  const rawId = recipe.recipeId;
  if (typeof rawId !== 'string' || !UUID_RE.test(rawId)) return null;
  const id = rawId.toLowerCase();
  let summary: DisplaySummary | null = null;
  try {
    summary = resolveSummary(id) ?? null;
  } catch {
    summary = null;
  }
  const toolName = typeof recipe.name === 'string' ? recipe.name.trim() : '';
  const summaryName = summary?.name?.trim() ?? '';
  const title = toolName || summaryName;
  if (!title) return null;
  const toolTime = typeof recipe.timeText === 'string' ? recipe.timeText.trim() : '';
  const summaryTime = summary?.timeText?.trim() ?? '';
  const timeText = toolTime || summaryTime || formatTotalMinutes(summary?.totalMinutes);
  const nutrition = readNutrition(recipe.nutrition) ?? (summary ? readNutrition(summary.nutrition) : undefined);
  const imageKey = typeof summary?.image === 'string' && summary.image.trim() !== '' ? summary.image.trim() : undefined;
  return {
    id,
    title,
    hasPhoto: imageKey !== undefined,
    ...(imageKey ? { imageKey } : {}),
    ...(timeText ? { timeText } : {}),
    ...(nutrition ? { nutrition } : {}),
  };
}

function readNutrition(value: unknown): NutritionFacts | undefined {
  if (!isRecord(value) || typeof value.basis !== 'string' || value.basis.trim() === '') return undefined;
  const calories = finiteNonNegative(value.calories);
  const proteinGrams = finiteNonNegative(value.proteinGrams);
  return {
    basis: value.basis,
    ...(calories !== undefined ? { calories } : {}),
    ...(proteinGrams !== undefined ? { proteinGrams } : {}),
  };
}

function finiteNonNegative(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function snapshot(sid: string, session: Session, expired: boolean, cardTtlMs: number): DisplaySnapshot {
  if (session.mode === 'face' || !session.recipeId || !session.title) {
    const body: FacePayload = { version: 1, sessionId: sid, sequence: session.sequence, mode: 'face' };
    return { sequence: session.sequence, mode: 'face', photo: false, expired, body };
  }
  const body: RecipePayload = {
    version: 1,
    sessionId: sid,
    sequence: session.sequence,
    mode: 'recipe',
    recipeId: session.recipeId,
    title: session.title,
    ...(session.proteinGrams !== undefined ? { proteinGrams: session.proteinGrams } : {}),
    ...(session.calories !== undefined ? { calories: session.calories } : {}),
    ...(session.nutritionBasis ? { nutritionBasis: session.nutritionBasis } : {}),
    ...(session.timeText ? { timeText: session.timeText } : {}),
    hasPhoto: session.hasPhoto === true,
    card: {
      path: `/api/chef/display/card?session=${sid}&sequence=${session.sequence}`,
      width: 320,
      height: 240,
      format: 'rgb565be',
      bytes: 153600,
    },
    expiresAt: new Date((session.refreshedAt ?? 0) + cardTtlMs).toISOString(),
  };
  return {
    sequence: session.sequence,
    mode: 'recipe',
    photo: session.hasPhoto === true,
    expired,
    ...(session.imageKey ? { imageKey: session.imageKey } : {}),
    body,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
