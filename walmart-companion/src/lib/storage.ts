import { parseBrowserSession, type BrowserSession } from './shoppingSession.ts';

export const LAST_LIST_KEY = 'walmart-companion:v1:last';
export const SESSION_KEY_PREFIX = 'walmart-companion:v1:session:';

export function sessionStorageKey(listId: string): string {
  return `${SESSION_KEY_PREFIX}${listId}`;
}

export function saveSession(session: BrowserSession): void {
  try {
    localStorage.setItem(sessionStorageKey(session.listId), JSON.stringify(session));
    localStorage.setItem(LAST_LIST_KEY, session.listId);
  } catch {
    // Private mode or a full quota. Keep the in-memory session.
  }
}

export function loadSession(listId: string): BrowserSession | null {
  try {
    const raw = localStorage.getItem(sessionStorageKey(listId));
    if (raw === null) return null;
    return parseBrowserSession(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function deleteSession(listId: string): void {
  try {
    localStorage.removeItem(sessionStorageKey(listId));
    if (localStorage.getItem(LAST_LIST_KEY) === listId) localStorage.removeItem(LAST_LIST_KEY);
  } catch {
    // Private mode can throw on storage access.
  }
}

export function loadLastSession(): BrowserSession | null {
  try {
    const listId = localStorage.getItem(LAST_LIST_KEY);
    if (!listId) return null;
    return loadSession(listId);
  } catch {
    return null;
  }
}
