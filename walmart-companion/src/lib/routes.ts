export type Tab = 'browse' | 'plan' | 'shop';

export type Route = {
  tab: Tab;
  /** Slug of the recipe shown in the preview overlay. */
  recipe: string | null;
};

export const TAB_STORAGE_KEY = 'walmart-companion:v1:tab';

const TABS: readonly Tab[] = ['browse', 'plan', 'shop'];
const SLUG_RE = /^[a-z0-9-]+$/;

function isTab(value: string | undefined): value is Tab {
  return value !== undefined && (TABS as readonly string[]).includes(value);
}

/** Parses `#/browse`, `#/plan`, `#/shop`, `#/browse/r/<slug>` and `#/plan/r/<slug>`. Anything else gives null. */
export function parseRoute(hash: string): Route | null {
  const parts = hash.replace(/^#\/?/, '').split('/').filter((part) => part !== '');
  const [tab, kind, slug] = parts;
  if (!isTab(tab)) return null;
  if (parts.length === 1) return { tab, recipe: null };
  if (parts.length === 3 && kind === 'r' && tab !== 'shop' && slug && SLUG_RE.test(slug)) {
    return { tab, recipe: slug };
  }
  return { tab, recipe: null };
}

export function routeHash(route: Route): string {
  return route.recipe ? `#/${route.tab}/r/${route.recipe}` : `#/${route.tab}`;
}

export function loadLastTab(): Tab {
  try {
    const stored = localStorage.getItem(TAB_STORAGE_KEY) ?? undefined;
    return isTab(stored) ? stored : 'shop';
  } catch {
    return 'shop';
  }
}

export function saveLastTab(tab: Tab): void {
  try {
    localStorage.setItem(TAB_STORAGE_KEY, tab);
  } catch {
    // Storage full or blocked: the tab simply is not remembered.
  }
}

export function initialRoute(hash: string): Route {
  return parseRoute(hash) ?? { tab: loadLastTab(), recipe: null };
}
