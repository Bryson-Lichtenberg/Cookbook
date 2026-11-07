import type { ShoppingItem, ShoppingListSummary } from '../shared/types.ts';
import { mapShoppingItems } from './mapItems.ts';

export type MealieErrorCode = 'mealie_unavailable' | 'mealie_auth_failed' | 'mealie_bad_response' | 'list_not_found';

export type MealieError = Error & {
  mealieCode: MealieErrorCode;
  httpStatus: number;
};

const MAX_PAGES = 50;
const PAGE_SIZE = 100;

export type MealieClient = {
  fetchLists: () => Promise<ShoppingListSummary[]>;
  fetchListItems: (listId: string) => Promise<{ listName: string; items: ShoppingItem[] }>;
};

export function createMealieClient(options: {
  baseUrl: string;
  token: string;
  timeoutMs: number;
  log?: (line: string) => void;
}): MealieClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');

  async function fetchLists(): Promise<ShoppingListSummary[]> {
    const pages = await fetchAllPages('/api/households/shopping/lists', {}, false);
    const summaries: ShoppingListSummary[] = [];
    for (const raw of pages.items) {
      const summary = readSummary(raw);
      if (summary) summaries.push(summary);
    }
    const counts = await Promise.all(summaries.map((summary) => itemCount(summary.id)));
    return summaries.map((summary, index) => {
      const count = counts[index];
      if (count === undefined) return summary;
      return { ...summary, itemCount: count };
    });
  }

  async function fetchListItems(listId: string): Promise<{ listName: string; items: ShoppingItem[] }> {
    const detailUrl = endpoint(`/api/households/shopping/lists/${encodeURIComponent(listId)}`, {});
    const detail = await mealieGet(detailUrl, true);
    const parsed = readDetail(detail);
    if (!parsed) throw mealieError('mealie_bad_response', 502, 'Mealie returned an unexpected response');
    const pages = await fetchAllPages(
      '/api/households/shopping/items',
      { queryFilter: `shoppingListId="${listId}"` },
      true,
    );
    const items = mapShoppingItems(pages.items, listId, parsed.recipes, options.log);
    return { listName: parsed.name, items };
  }

  async function itemCount(listId: string): Promise<number | undefined> {
    try {
      const data = await mealieGet(
        endpoint('/api/households/shopping/items', {
          queryFilter: `shoppingListId="${listId}"`,
          page: 1,
          perPage: 1,
        }),
        true,
      );
      const envelope = readEnvelope(data);
      if (!envelope || envelope.total === undefined) return undefined;
      return envelope.total;
    } catch {
      return undefined;
    }
  }

  async function fetchAllPages(
    pathname: string,
    query: Record<string, string>,
    notFoundIsList: boolean,
  ): Promise<{ items: unknown[] }> {
    const items: unknown[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const data = await mealieGet(endpoint(pathname, { ...query, page, perPage: PAGE_SIZE }), notFoundIsList);
      const envelope = readEnvelope(data);
      if (!envelope) throw mealieError('mealie_bad_response', 502, 'Mealie returned an unexpected response');
      items.push(...envelope.items);
      if (page >= envelope.totalPages) break;
    }
    return { items };
  }

  function endpoint(pathname: string, query: Record<string, string | number>): string {
    const url = new URL(pathname, `${baseUrl}/`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    return url.href;
  }

  async function mealieGet(url: string, notFoundIsList: boolean): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${options.token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch {
      throw mealieError('mealie_unavailable', 503, 'Mealie is unavailable');
    }

    if (response.status === 401 || response.status === 403) {
      await discard(response);
      throw mealieError('mealie_auth_failed', 502, 'Mealie rejected the server credentials');
    }
    if (response.status === 404) {
      await discard(response);
      if (notFoundIsList) throw mealieError('list_not_found', 404, 'Shopping list not found');
      throw mealieError('mealie_bad_response', 502, 'Mealie returned an unexpected response');
    }
    if (response.status >= 500) {
      await discard(response);
      throw mealieError('mealie_unavailable', 503, 'Mealie is unavailable');
    }
    if (response.status < 200 || response.status >= 300) {
      await discard(response);
      throw mealieError('mealie_bad_response', 502, 'Mealie returned an unexpected response');
    }

    const text = await response.text();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw mealieError('mealie_bad_response', 502, 'Mealie returned an unexpected response');
    }
  }

  return { fetchLists, fetchListItems };
}

function readSummary(raw: unknown): ShoppingListSummary | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.trim() === '') return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().replace(/\s+/g, ' ') : '';
  return { id: raw.id.trim(), name: name || 'Unnamed list' };
}

function readDetail(raw: unknown): { name: string; recipes: Map<string, string> } | null {
  if (!isRecord(raw)) return null;
  if (raw.recipeReferences !== undefined && raw.recipeReferences !== null && !Array.isArray(raw.recipeReferences)) {
    return null;
  }
  const name = typeof raw.name === 'string' ? raw.name.trim().replace(/\s+/g, ' ') : '';
  const recipes = new Map<string, string>();
  const refs = Array.isArray(raw.recipeReferences) ? raw.recipeReferences : [];
  for (const ref of refs) {
    if (!isRecord(ref) || typeof ref.recipeId !== 'string' || !isRecord(ref.recipe)) continue;
    if (typeof ref.recipe.name !== 'string') continue;
    const recipeName = ref.recipe.name.trim().replace(/\s+/g, ' ');
    if (!recipeName) continue;
    recipes.set(ref.recipeId, recipeName);
  }
  return { name: name || 'Unnamed list', recipes };
}

function readEnvelope(raw: unknown): { items: unknown[]; totalPages: number; total: number | undefined } | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null;
  if (typeof raw.total_pages !== 'number' || !Number.isInteger(raw.total_pages) || raw.total_pages < 0) return null;
  const total =
    typeof raw.total === 'number' && Number.isInteger(raw.total) && raw.total >= 0 ? raw.total : undefined;
  return { items: raw.items, totalPages: raw.total_pages, total };
}

function mealieError(code: MealieErrorCode, httpStatus: number, message: string): MealieError {
  const err = new Error(message) as MealieError;
  err.name = 'MealieError';
  err.mealieCode = code;
  err.httpStatus = httpStatus;
  return err;
}

export function isMealieError(err: unknown): err is MealieError {
  return err instanceof Error && typeof (err as MealieError).mealieCode === 'string' && typeof (err as MealieError).httpStatus === 'number';
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
