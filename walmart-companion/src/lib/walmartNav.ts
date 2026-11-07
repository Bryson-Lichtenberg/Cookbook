export type NavMode = 'reuse-tab' | 'same-tab' | 'new-tab';

// Samsung Internet does not reuse named tabs; same-tab navigation is what works there.
export const DEFAULT_NAV_MODE: NavMode = 'same-tab';
export const WALMART_TAB_NAME = 'walmart-companion-walmart';
export const NAV_PREFS_KEY = 'walmart-companion:v1:prefs';

export const WALMART_APP_INTENT_URL =
  'intent:#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;package=com.walmart.android;S.browser_fallback_url=' +
  encodeURIComponent('https://www.walmart.com/cart') +
  ';end';

const NAV_MODES: readonly NavMode[] = ['reuse-tab', 'same-tab', 'new-tab'];

function isNavMode(value: unknown): value is NavMode {
  return typeof value === 'string' && (NAV_MODES as readonly string[]).includes(value);
}

export function loadNavMode(): NavMode {
  try {
    const raw = localStorage.getItem(NAV_PREFS_KEY);
    if (raw === null) return DEFAULT_NAV_MODE;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_NAV_MODE;
    const mode = (parsed as { navMode?: unknown }).navMode;
    return isNavMode(mode) ? mode : DEFAULT_NAV_MODE;
  } catch {
    return DEFAULT_NAV_MODE;
  }
}

export function saveNavMode(mode: NavMode): void {
  try {
    localStorage.setItem(NAV_PREFS_KEY, JSON.stringify({ navMode: mode }));
  } catch {
    // Private mode or a full quota. The in-memory choice still applies.
  }
}

export function isAndroid(ua = navigator.userAgent): boolean {
  return /android/i.test(ua);
}

/** Reuse one named Walmart tab. No features string, so the opener relationship stays intact. */
export function openInWalmartTab(url: string, win: Pick<Window, 'open' | 'location'> = window): void {
  const opened = win.open(url, WALMART_TAB_NAME);
  if (opened) {
    try {
      opened.focus();
    } catch {
      // A cross-origin tab can refuse focus. The navigation already happened.
    }
    return;
  }
  win.location.assign(url);
}
