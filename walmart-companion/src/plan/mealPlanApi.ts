import type {
  AddPlanRecipeRequest,
  GroceryListLink,
  GroceryListRequest,
  GroceryListResponse,
  GroceryStatus,
  MealPlan,
  MealPlanEntry,
  MealPlanResponse,
  ReorderPlanRequest,
  ResetPlanRequest,
  ResetPlanResponse,
  UpdatePlanRecipeRequest,
} from '../../shared/types.ts';
import { ClientError, isRecord, request, UNEXPECTED_RESPONSE_TEXT } from '../lib/api.ts';

const GROCERY_STATUSES = new Set<GroceryStatus>(['none', 'current', 'outdated']);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function scalesEqual(left: number, right: number): boolean {
  return Math.round(left * 1000) === Math.round(right * 1000);
}

function parseLinkEntries(value: unknown): { recipeId: string; scale: number }[] | null {
  if (!Array.isArray(value)) return null;
  const entries: { recipeId: string; scale: number }[] = [];
  for (const item of value) {
    if (!isRecord(item) || !isText(item.recipeId) || !isFiniteNumber(item.scale)) return null;
    entries.push({ recipeId: item.recipeId, scale: item.scale });
  }
  return entries;
}

function parseGroceryList(value: unknown): GroceryListLink | null {
  if (!isRecord(value)) return null;
  if (!isText(value.listId) || !isText(value.listName)) return null;
  if (!isText(value.createdAt) || !isText(value.updatedAt)) return null;
  const entries = parseLinkEntries(value.entries);
  if (!entries) return null;
  return {
    listId: value.listId,
    listName: value.listName,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    entries,
  };
}

function parseEntry(value: unknown): MealPlanEntry | null {
  if (!isRecord(value)) return null;
  if (!isText(value.recipeId) || !isFiniteNumber(value.scale) || !isText(value.addedAt)) return null;
  return { recipeId: value.recipeId, scale: value.scale, addedAt: value.addedAt };
}

function parsePlan(value: unknown): MealPlan | null {
  if (!isRecord(value)) return null;
  if (!isText(value.id) || !isText(value.createdAt) || !isText(value.updatedAt)) return null;
  if (!Array.isArray(value.entries)) return null;
  const entries: MealPlanEntry[] = [];
  for (const item of value.entries) {
    const entry = parseEntry(item);
    if (!entry) return null;
    entries.push(entry);
  }
  const plan: MealPlan = {
    id: value.id,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    entries,
  };
  if (value.groceryList !== undefined) {
    const groceryList = parseGroceryList(value.groceryList);
    if (!groceryList) return null;
    plan.groceryList = groceryList;
  }
  return plan;
}

export function parseMealPlanResponse(value: unknown): MealPlanResponse | null {
  if (!isRecord(value)) return null;
  const plan = parsePlan(value.plan);
  if (!plan) return null;
  if (typeof value.groceryStatus !== 'string' || !GROCERY_STATUSES.has(value.groceryStatus as GroceryStatus)) {
    return null;
  }
  if (!isFiniteNumber(value.archivedPlans)) return null;
  return {
    plan,
    groceryStatus: value.groceryStatus as GroceryStatus,
    archivedPlans: value.archivedPlans,
  };
}

function parseGroceryListResponse(value: unknown): GroceryListResponse | null {
  const base = parseMealPlanResponse(value);
  if (!base || !isRecord(value)) return null;
  if (!isRecord(value.list) || !isText(value.list.id) || !isText(value.list.name)) return null;
  if (value.action !== 'created' && value.action !== 'updated' && value.action !== 'unchanged') return null;
  return {
    ...base,
    list: { id: value.list.id, name: value.list.name },
    action: value.action,
  };
}

function parseDeletedList(value: unknown): { id: string; name: string } | null {
  if (!isRecord(value) || !isText(value.id) || !isText(value.name)) return null;
  return { id: value.id, name: value.name };
}

function parseResetPlanResponse(value: unknown): ResetPlanResponse | null {
  const base = parseMealPlanResponse(value);
  if (!base || !isRecord(value)) return null;
  if (value.deletedList === undefined) return base;
  const deletedList = parseDeletedList(value.deletedList);
  if (!deletedList) return null;
  return { ...base, deletedList };
}

function badResponse(): ClientError {
  return new ClientError('bad_response', UNEXPECTED_RESPONSE_TEXT, 200);
}

async function readMealPlan(path: string, init?: RequestInit): Promise<MealPlanResponse> {
  const body = await request(path, init);
  const parsed = parseMealPlanResponse(body);
  if (!parsed) throw badResponse();
  return parsed;
}

export function groceryStatusFor(plan: MealPlan): GroceryStatus {
  const link = plan.groceryList;
  if (!link) return 'none';
  if (link.entries.length !== plan.entries.length) return 'outdated';
  const wanted = new Map<string, number>();
  for (const entry of plan.entries) {
    if (wanted.has(entry.recipeId)) return 'outdated';
    wanted.set(entry.recipeId, entry.scale);
  }
  for (const entry of link.entries) {
    const scale = wanted.get(entry.recipeId);
    if (scale === undefined || !scalesEqual(scale, entry.scale)) return 'outdated';
  }
  return 'current';
}

export function getMealPlan(): Promise<MealPlanResponse> {
  return readMealPlan('/api/meal-plan');
}

export function addPlanRecipe(recipeId: string, scale?: number): Promise<MealPlanResponse> {
  const payload: AddPlanRecipeRequest = scale === undefined ? { recipeId } : { recipeId, scale };
  return readMealPlan('/api/meal-plan/recipes', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updatePlanRecipe(recipeId: string, scale: number): Promise<MealPlanResponse> {
  const payload: UpdatePlanRecipeRequest = { scale };
  return readMealPlan(`/api/meal-plan/recipes/${encodeURIComponent(recipeId)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export function removePlanRecipe(recipeId: string): Promise<MealPlanResponse> {
  return readMealPlan(`/api/meal-plan/recipes/${encodeURIComponent(recipeId)}`, { method: 'DELETE' });
}

export function reorderPlan(recipeIds: string[]): Promise<MealPlanResponse> {
  const payload: ReorderPlanRequest = { recipeIds };
  return readMealPlan('/api/meal-plan/order', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function resetPlan(options?: { deleteGroceryList?: boolean }): Promise<ResetPlanResponse> {
  const init: RequestInit = { method: 'POST' };
  if (options?.deleteGroceryList) {
    const payload: ResetPlanRequest = { deleteGroceryList: true };
    init.body = JSON.stringify(payload);
  }
  const body = await request('/api/meal-plan/reset', init);
  const parsed = parseResetPlanResponse(body);
  if (!parsed) throw badResponse();
  return parsed;
}

export async function buildGroceryList(mode: 'create' | 'update'): Promise<GroceryListResponse> {
  const payload: GroceryListRequest = { mode };
  const body = await request('/api/meal-plan/grocery-list', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  const parsed = parseGroceryListResponse(body);
  if (!parsed) throw badResponse();
  return parsed;
}
