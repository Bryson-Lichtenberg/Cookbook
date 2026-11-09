import type {
  ApiError,
  ApiErrorCode,
  LoginRequest,
  SessionStatusResponse,
  ShoppingItemsResponse,
  ShoppingListSummary,
  ShoppingListsResponse,
} from '../../shared/types.ts';
import { parseShoppingItem } from './shoppingSession.ts';

const API_ERROR_CODES = [
  'unauthorized',
  'invalid_passcode',
  'rate_limited',
  'bad_request',
  'not_found',
  'list_not_found',
  'recipe_not_found',
  'plan_empty',
  'grocery_list_gone',
  'invalid_product_link',
  'method_not_allowed',
  'forbidden_origin',
  'mealie_auth_failed',
  'mealie_unavailable',
  'mealie_bad_response',
  'internal_error',
] as const satisfies readonly ApiErrorCode[];

const API_TEXT: Record<ApiErrorCode, string> = {
  unauthorized: 'Sign in again to load your Mealie lists.',
  invalid_passcode: 'That passcode is not correct.',
  rate_limited: 'Too many attempts. Wait and try again.',
  bad_request: 'That request was not valid.',
  not_found: 'That could not be found.',
  list_not_found: 'That shopping list was not found.',
  recipe_not_found: 'That recipe is no longer in Mealie.',
  plan_empty: 'Add at least one meal to the plan first.',
  grocery_list_gone: 'The grocery list for this plan was deleted in Mealie.',
  invalid_product_link: 'That link could not be used.',
  method_not_allowed: 'That action is not allowed.',
  forbidden_origin: 'The request was blocked because the page origin does not match.',
  mealie_auth_failed: 'Mealie refused the server credentials. Check the companion server setup.',
  mealie_unavailable: 'Mealie is unavailable right now.',
  mealie_bad_response: 'Mealie returned data the companion could not read.',
  internal_error: 'The companion server hit an unexpected error.',
};

export const NETWORK_ERROR_TEXT = 'The companion server could not be reached.';
export const UNEXPECTED_RESPONSE_TEXT = 'The companion server returned an unexpected response.';

export type ClientErrorKind = ApiErrorCode | 'network' | 'bad_response';

export class ClientError extends Error {
  readonly kind: ClientErrorKind;
  readonly status: number | null;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    kind: ClientErrorKind,
    message: string,
    status: number | null,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ClientError';
    this.kind = kind;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function apiErrorText(code: ApiErrorCode, retryAfterSeconds?: number): string {
  if (code === 'rate_limited' && typeof retryAfterSeconds === 'number' && retryAfterSeconds > 0) {
    return `Too many attempts. Try again in ${retryAfterSeconds} seconds.`;
  }
  return API_TEXT[code];
}

export function explainError(error: unknown): string {
  if (error instanceof ClientError) return error.message;
  return UNEXPECTED_RESPONSE_TEXT;
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ClientError && error.kind === 'unauthorized';
}

export function isOffline(error: unknown): boolean {
  return error instanceof ClientError && (error.kind === 'network' || error.kind === 'mealie_unavailable');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === 'string' && (API_ERROR_CODES as readonly string[]).includes(value);
}

function readApiError(value: unknown): ApiError | null {
  if (!isRecord(value) || !isApiErrorCode(value.error) || typeof value.message !== 'string') return null;
  const error: ApiError = { error: value.error, message: value.message };
  if (typeof value.retryAfterSeconds === 'number') error.retryAfterSeconds = value.retryAfterSeconds;
  return error;
}

function codeForStatus(status: number): ApiErrorCode | 'bad_response' {
  if (status === 400) return 'bad_request';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden_origin';
  if (status === 404) return 'not_found';
  if (status === 405) return 'method_not_allowed';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'internal_error';
  return 'bad_response';
}

function messageFor(kind: ClientErrorKind, serverMessage?: string, retryAfterSeconds?: number): string {
  if (kind === 'network') return NETWORK_ERROR_TEXT;
  if (kind === 'bad_response') return UNEXPECTED_RESPONSE_TEXT;
  const extra = serverMessage?.trim();
  if (kind === 'invalid_product_link' && extra) return extra;
  const base = apiErrorText(kind, retryAfterSeconds);
  if (!extra || extra === base) return base;
  return `${base} (${extra})`;
}

export async function request(path: string, init?: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...init?.headers,
      },
    });
  } catch (error) {
    if (error instanceof TypeError) throw new ClientError('network', NETWORK_ERROR_TEXT, null);
    throw new ClientError('network', NETWORK_ERROR_TEXT, null);
  }

  if (response.status === 204) return null;

  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      throw new ClientError('bad_response', UNEXPECTED_RESPONSE_TEXT, response.status);
    }
  }

  if (!response.ok) {
    const api = readApiError(body);
    const kind = api?.error ?? codeForStatus(response.status);
    throw new ClientError(
      kind,
      messageFor(kind, api?.message, api?.retryAfterSeconds),
      response.status,
      api?.retryAfterSeconds,
    );
  }
  return body;
}

export async function getSessionStatus(): Promise<SessionStatusResponse> {
  const body = await request('/api/session');
  if (!isRecord(body) || typeof body.authenticated !== 'boolean') {
    throw new ClientError('bad_response', UNEXPECTED_RESPONSE_TEXT, 200);
  }
  return { authenticated: body.authenticated };
}

export async function login(passcode: string): Promise<void> {
  const body = JSON.stringify({ passcode } satisfies LoginRequest);
  await request('/api/login', { method: 'POST', body });
}

export async function logout(): Promise<void> {
  await request('/api/logout', { method: 'POST' });
}

function parseListSummary(value: unknown): ShoppingListSummary | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return null;
  const list: ShoppingListSummary = { id: value.id, name: value.name };
  if (typeof value.itemCount === 'number') list.itemCount = value.itemCount;
  return list;
}

export async function getShoppingLists(): Promise<ShoppingListsResponse> {
  const body = await request('/api/shopping-lists');
  if (!isRecord(body) || !Array.isArray(body.lists)) {
    throw new ClientError('bad_response', UNEXPECTED_RESPONSE_TEXT, 200);
  }
  const lists: ShoppingListSummary[] = [];
  for (const entry of body.lists) {
    const list = parseListSummary(entry);
    if (!list) throw new ClientError('bad_response', UNEXPECTED_RESPONSE_TEXT, 200);
    lists.push(list);
  }
  return { lists };
}

export async function getListItems(id: string): Promise<ShoppingItemsResponse> {
  const body = await request(`/api/shopping-lists/${encodeURIComponent(id)}/items`);
  if (!isRecord(body) || typeof body.listId !== 'string' || typeof body.listName !== 'string') {
    throw new ClientError('bad_response', UNEXPECTED_RESPONSE_TEXT, 200);
  }
  if (typeof body.fetchedAt !== 'string' || !Array.isArray(body.items)) {
    throw new ClientError('bad_response', UNEXPECTED_RESPONSE_TEXT, 200);
  }
  const items: ShoppingItemsResponse['items'] = [];
  for (const entry of body.items) {
    const item = parseShoppingItem(entry);
    if (!item) throw new ClientError('bad_response', UNEXPECTED_RESPONSE_TEXT, 200);
    items.push(item);
  }
  return { listId: body.listId, listName: body.listName, items, fetchedAt: body.fetchedAt };
}
