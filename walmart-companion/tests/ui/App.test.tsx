import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ShoppingItem } from '../../shared/types.ts';
import { App } from '../../src/App.tsx';
import { applyStatus, createSession, type BrowserSession } from '../../src/lib/shoppingSession.ts';
import { loadRetailerPrefs, RETAILER_PREFS_KEY } from '../../src/lib/retailerPrefs.ts';
import { SAMS_CLUB_CART_URL, samsClubSearchUrl } from '../../src/lib/retailers.ts';
import { loadSession, saveSession, sessionStorageKey } from '../../src/lib/storage.ts';
import { walmartSearchUrl } from '../../src/lib/walmartLinks.ts';
import { WALMART_APP_INTENT_URL, WALMART_TAB_NAME } from '../../src/lib/walmartNav.ts';

const PASSCODE = 'pane-42-lantern';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function countValue(label: string): string {
  const term = screen.getByText(label, { selector: 'dt' });
  const value = term.parentElement?.querySelector('dd');
  if (!value) throw new Error(`missing count for ${label}`);
  return value.textContent ?? '';
}

function assertStorageHasNoSecrets(passcode: string) {
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index) ?? '';
    const value = localStorage.getItem(key) ?? '';
    const blob = `${key}\n${value}`;
    expect(blob).not.toContain('token');
    expect(blob).not.toContain('Bearer');
    expect(blob).not.toContain(passcode);
  }
}

function mealieList(listId: string, listName: string, itemName: string): BrowserSession {
  const shoppingItem: ShoppingItem = {
    id: `${listId}-item`,
    listId,
    name: itemName,
    nameSource: 'food',
    quantityText: '1 qt',
    searchTerm: itemName,
  };
  const session = createSession({
    listId,
    listName,
    source: 'mealie',
    items: [shoppingItem],
    fetchedAt: '2026-11-06T15:04:00.000Z',
    now: '2026-11-06T15:04:00.000Z',
  });
  return { ...session, view: 'lists' };
}

describe('App', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async () => json({ authenticated: false })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shops the demo list, keeps search from changing status, and restores progress', async () => {
    const user = userEvent.setup({ delay: null });
    const { unmount } = render(<App />);

    await user.click(screen.getByRole('button', { name: 'Demo: 5 ingredients' }));
    expect(screen.getByText('Item 1 of 5')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'boneless skinless chicken breast' })).toBeInTheDocument();
    expect(screen.getByText('Need: 1.5 lb')).toBeInTheDocument();
    expect(document.querySelector('iframe')).toBeNull();

    const phrase = screen.getByLabelText('Search phrase');
    await user.clear(phrase);
    await user.type(phrase, 'chicken breast');
    expect(screen.getByRole('link', { name: 'Search Walmart' })).toHaveAttribute(
      'href',
      walmartSearchUrl('chicken breast'),
    );
    const edited = loadSession('demo');
    expect(edited?.items[0]?.name).toBe('boneless skinless chicken breast');
    expect(edited?.statuses['demo-chicken']?.searchOverride).toBe('chicken breast');
    expect(edited?.statuses['demo-chicken']?.status).toBe('pending');
    await user.click(screen.getByRole('button', { name: 'Reset search phrase' }));
    expect(screen.getByLabelText('Search phrase')).toHaveValue('boneless skinless chicken breast');

    await user.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.getByText('Item 2 of 5')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: '2% milk' })).toBeInTheDocument();
    expect(screen.getByText('Label: Dairy')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Skip' }));
    expect(screen.getByText('Item 3 of 5')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'half & half' })).toBeInTheDocument();
    expect(screen.getByText('Need: 1 pt')).toBeInTheDocument();
    expect(screen.getByText('Note: for coffee')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Previous item' }));
    expect(screen.getByText('Item 2 of 5')).toBeInTheDocument();
    expect(screen.getByText('Skipped')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'View all items' }));
    const dialog = screen.getByRole('dialog', { name: 'All items' });
    await user.click(within(dialog).getByRole('button', { name: /jalapeño peppers/ }));
    expect(screen.getByText('Item 4 of 5')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'jalapeño peppers' })).toBeInTheDocument();

    const open = vi.spyOn(window, 'open').mockImplementation(() => ({ focus() {} }) as Window);
    const link = screen.getByRole('link', { name: 'Search Walmart' });
    expect(link).toHaveAttribute('href', 'https://www.walmart.com/search?q=jalape%C3%B1o+peppers');
    expect(link).not.toHaveAttribute('target');
    link.addEventListener('click', (event) => event.preventDefault());
    await user.click(link);
    expect(open).not.toHaveBeenCalled();

    expect(screen.getByRole('link', { name: 'Search Walmart again' })).toBeInTheDocument();
    expect(screen.getByText('Pending')).toBeInTheDocument();
    expect(screen.getByText('Item 4 of 5')).toBeInTheDocument();
    expect(loadSession('demo')?.statuses['demo-jalapeno']?.status).toBe('pending');

    await user.click(screen.getByRole('button', { name: 'View summary' }));
    expect(countValue('Got it')).toBe('1');
    expect(countValue('Skipped')).toBe('1');
    expect(countValue('Pending')).toBe('3');
    const cart = screen.getByRole('link', { name: 'Open Walmart cart' });
    expect(cart).toHaveAttribute('href', 'https://www.walmart.com/cart');
    expect(cart).not.toHaveAttribute('target');
    expect(screen.getByText(/cannot see your Walmart or Sam's Club cart/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'New session' }));
    expect(screen.getByText(/Mealie will not be changed/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(countValue('Got it')).toBe('1');

    unmount();
    render(<App />);
    expect(countValue('Got it')).toBe('1');
    expect(countValue('Skipped')).toBe('1');
    expect(countValue('Pending')).toBe('3');

    const restored = loadSession('demo');
    expect(restored?.version).toBe(1);
    expect(restored?.statuses['demo-chicken']?.status).toBe('got-it');
    expect(restored?.statuses['demo-milk']?.status).toBe('skipped');
    expect(restored?.statuses['demo-jalapeno']?.status).toBe('pending');
    expect(restored?.statuses['demo-jalapeno']?.lastSearchedAt).toEqual(expect.any(String));
    expect(restored?.items.find((entry) => entry.id === 'demo-chicken')?.name).toBe(
      'boneless skinless chicken breast',
    );
    expect(localStorage.getItem('walmart-companion:v1:last')).toBe('demo');

    await user.click(screen.getByRole('button', { name: 'Review skipped' }));
    expect(screen.getByText('Reviewing skipped items')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: '2% milk' })).toBeInTheDocument();
    expect(loadSession('demo')?.statuses['demo-chicken']?.status).toBe('got-it');
  });

  it('saves the session again on pagehide', async () => {
    const user = userEvent.setup({ delay: null });
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Demo: 5 ingredients' }));
    expect(screen.getByRole('heading', { level: 2, name: 'boneless skinless chicken breast' })).toBeInTheDocument();
    localStorage.setItem('walmart-companion:v1:session:demo', '{');
    window.dispatchEvent(new Event('pagehide'));
    expect(JSON.parse(localStorage.getItem('walmart-companion:v1:session:demo') ?? 'null')).toMatchObject({
      version: 1,
    });
  });

  it('ignores a corrupt saved session and still offers the demo', () => {
    localStorage.setItem('walmart-companion:v1:last', 'bad');
    localStorage.setItem('walmart-companion:v1:session:bad', '{');
    localStorage.setItem('keep-me', 'safe');
    render(<App />);
    expect(screen.getByRole('heading', { level: 1, name: 'Walmart Shopping' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Demo: 5 ingredients' })).toBeInTheDocument();
    expect(localStorage.getItem('keep-me')).toBe('safe');
    expect(localStorage.getItem('walmart-companion:v1:session:bad')).toBe('{');
  });

  it('copies with the fallback when the page is not a secure context', async () => {
    const user = userEvent.setup({ delay: null });
    const writeText = vi.fn(async () => undefined);
    const exec = vi.fn((command: string) => command === 'copy');
    Object.defineProperty(window, 'isSecureContext', { configurable: true, get: () => false });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    Object.defineProperty(document, 'execCommand', { configurable: true, writable: true, value: exec });

    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Demo: 5 ingredients' }));
    await user.click(screen.getByRole('button', { name: 'Copy search' }));

    expect(await screen.findByText('Copied')).toBeInTheDocument();
    expect(writeText).not.toHaveBeenCalled();
    expect(exec).toHaveBeenCalledWith('copy');
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('tells the shopper to long-press the search box when copy fails', async () => {
    const user = userEvent.setup({ delay: null });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, get: () => false });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: () => false,
    });
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Demo: 5 ingredients' }));
    await user.click(screen.getByRole('button', { name: 'Copy search' }));
    expect(await screen.findByText('Copy failed — long-press the search box')).toBeInTheDocument();
  });
});

describe('App API flows', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('signs in without storing the passcode and logs out without deleting the session', async () => {
    const user = userEvent.setup({ delay: null });
    const saved = mealieList('list-1', 'Groceries', 'oat milk');
    saveSession(saved);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/api/login') && method === 'POST') {
        expect(init?.body).toBe(JSON.stringify({ passcode: PASSCODE }));
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/api/logout')) return new Response(null, { status: 204 });
      if (url.endsWith('/api/shopping-lists')) {
        return json({ lists: [{ id: 'list-1', name: 'Groceries', itemCount: 4 }] });
      }
      if (url.endsWith('/api/session')) return json({ authenticated: false });
      return json({ error: 'not_found', message: 'missing' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    const input = await screen.findByLabelText('Passcode');
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveAttribute('autocomplete', 'current-password');
    await user.type(input, PASSCODE);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('button', { name: /^Groceries/ })).toHaveTextContent('4 items');
    expect(screen.getByText('Connected')).toBeInTheDocument();
    assertStorageHasNoSecrets(PASSCODE);
    expect(loadSession('list-1')?.items[0]?.name).toBe('oat milk');

    await user.click(screen.getByRole('button', { name: 'Log out' }));
    expect(await screen.findByLabelText('Passcode')).toBeInTheDocument();
    expect(loadSession('list-1')?.listName).toBe('Groceries');
    assertStorageHasNoSecrets(PASSCODE);
  });

  it('shows the passcode form on 401 and keeps the saved session', async () => {
    const user = userEvent.setup({ delay: null });
    const saved = mealieList('list-1', 'Groceries', 'oat milk');
    saveSession(saved);
    const before = localStorage.getItem(sessionStorageKey('list-1'));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/session')) return json({ authenticated: true });
      if (url.endsWith('/api/shopping-lists')) {
        return json({ lists: [{ id: 'list-1', name: 'Groceries', itemCount: 1 }] });
      }
      if (url.endsWith('/items')) {
        return json({ error: 'unauthorized', message: 'expired' }, 401);
      }
      return json({ error: 'not_found', message: 'missing' }, 404);
    }));

    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^Groceries/ }));
    const input = await screen.findByLabelText('Passcode');
    expect(input).toHaveAttribute('type', 'password');
    expect(screen.getByText(/Sign in again to load your Mealie lists/)).toBeInTheDocument();
    expect(localStorage.getItem(sessionStorageKey('list-1'))).toBe(before);
    expect(loadSession('list-1')?.items[0]?.name).toBe('oat milk');
    assertStorageHasNoSecrets(PASSCODE);
  });

  it('shows an offline banner when Mealie is unavailable and a saved session exists', async () => {
    const user = userEvent.setup({ delay: null });
    saveSession(mealieList('list-1', 'Groceries', 'oat milk'));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/session')) return json({ authenticated: true });
      if (url.endsWith('/api/shopping-lists')) {
        return json({ lists: [{ id: 'list-1', name: 'Groceries', itemCount: 1 }] });
      }
      if (url.endsWith('/items')) {
        return json({ error: 'mealie_unavailable', message: 'connection refused' }, 503);
      }
      return json({ error: 'not_found', message: 'missing' }, 404);
    }));

    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^Groceries/ }));
    expect(await screen.findByText(/Mealie offline — using saved list from /)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'oat milk' })).toBeInTheDocument();
    expect(loadSession('list-1')?.items[0]?.name).toBe('oat milk');
  });

  it('continues from the snapshot when fetch throws a network TypeError', async () => {
    const user = userEvent.setup({ delay: null });
    saveSession(mealieList('list-2', 'Pantry', 'black beans'));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/session')) return json({ authenticated: true });
      if (url.endsWith('/api/shopping-lists')) {
        return json({ lists: [{ id: 'list-2', name: 'Pantry', itemCount: 1 }] });
      }
      if (url.endsWith('/items')) throw new TypeError('Failed to fetch');
      return json({ error: 'not_found', message: 'missing' }, 404);
    }));

    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^Pantry/ }));
    expect(await screen.findByText(/Mealie offline — using saved list from /)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'black beans' })).toBeInTheDocument();
  });

  it('shows a network message when Mealie cannot be reached and nothing is saved', async () => {
    const user = userEvent.setup({ delay: null });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/session')) return json({ authenticated: true });
      if (url.endsWith('/api/shopping-lists')) {
        return json({ lists: [{ id: 'list-3', name: 'Freezer', itemCount: 2 }] });
      }
      if (url.endsWith('/items')) throw new TypeError('Failed to fetch');
      return json({ error: 'not_found', message: 'missing' }, 404);
    }));

    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^Freezer/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be reached/);
    expect(screen.getByRole('button', { name: 'Demo: 5 ingredients' })).toBeInTheDocument();
    expect(localStorage.getItem(sessionStorageKey('list-3'))).toBeNull();
  });

  it('shows an empty-list message', async () => {
    const user = userEvent.setup({ delay: null });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/session')) return json({ authenticated: true });
      if (url.endsWith('/api/shopping-lists')) {
        return json({ lists: [{ id: 'list-4', name: 'Empty', itemCount: 0 }] });
      }
      if (url.endsWith('/items')) {
        return json({
          listId: 'list-4',
          listName: 'Empty',
          items: [],
          fetchedAt: '2026-11-07T00:00:00.000Z',
        });
      }
      return json({ error: 'not_found', message: 'missing' }, 404);
    }));

    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^Empty/ }));
    expect(await screen.findByText('This list has no items.')).toBeInTheDocument();
    expect(screen.queryByText(/Item 1 of/)).not.toBeInTheDocument();
  });

  it('shows the invalid passcode message', async () => {
    const user = userEvent.setup({ delay: null });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/login')) {
        return json({ error: 'invalid_passcode', message: 'nope' }, 401);
      }
      if (url.endsWith('/api/session')) return json({ authenticated: false });
      return json({ error: 'not_found', message: 'missing' }, init?.method === 'POST' ? 405 : 404);
    }));

    render(<App />);
    await user.type(await screen.findByLabelText('Passcode'), 'wrong-pass');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That passcode is not correct.');
    expect(screen.getByLabelText('Passcode')).toBeInTheDocument();
    assertStorageHasNoSecrets('wrong-pass');
  });

  it('defaults to this-tab navigation when no preference is saved', async () => {
    const user = userEvent.setup({ delay: null });
    const open = vi.spyOn(window, 'open');
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Demo: 5 ingredients' }));
    const search = screen.getByRole('link', { name: 'Search Walmart' });
    expect(screen.getByLabelText('Store pages open in')).toHaveValue('same-tab');
    expect(search).toHaveAttribute('href', walmartSearchUrl('boneless skinless chicken breast'));
    expect(search).not.toHaveAttribute('target', '_blank');
    expect(search).not.toHaveAttribute('target', WALMART_TAB_NAME);
    search.addEventListener('click', (event) => event.preventDefault());
    await user.click(search);
    expect(open).not.toHaveBeenCalled();
    expect(loadSession('demo')?.statuses['demo-chicken']?.lastSearchedAt).toBeDefined();
    expect(loadSession('demo')?.statuses['demo-chicken']?.status).toBe('pending');
  });

  it('keeps a saved reuse-tab preference and the choice after remounting', async () => {
    const user = userEvent.setup({ delay: null });
    const open = vi.spyOn(window, 'open').mockImplementation(() => ({ focus() {} }) as Window);
    localStorage.setItem('walmart-companion:v1:prefs', JSON.stringify({ navMode: 'reuse-tab' }));
    const { unmount } = render(<App />);

    await user.click(screen.getByRole('button', { name: 'Demo: 5 ingredients' }));
    const search = screen.getByRole('link', { name: 'Search Walmart' });
    const searchUrl = walmartSearchUrl('boneless skinless chicken breast');
    expect(screen.getByLabelText('Store pages open in')).toHaveValue('reuse-tab');
    expect(search).toHaveAttribute('href', searchUrl);
    expect(search).toHaveAttribute('target', WALMART_TAB_NAME);
    expect(search).not.toHaveAttribute('rel');
    expect(screen.getByRole('link', { name: 'Open Walmart cart' })).toHaveAttribute('target', WALMART_TAB_NAME);
    expect(screen.getByText(/Switch back here with the tabs button/)).toBeInTheDocument();

    search.addEventListener('click', (event) => event.preventDefault());
    await user.click(search);

    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]).toEqual([searchUrl, WALMART_TAB_NAME]);
    expect(open.mock.calls[0]).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'Search Walmart again' })).toBeInTheDocument();
    expect(screen.getByText('Pending')).toBeInTheDocument();
    expect(screen.getByText('Item 1 of 5')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'boneless skinless chicken breast' })).toBeInTheDocument();
    expect(loadSession('demo')?.statuses['demo-chicken']?.status).toBe('pending');
    expect(loadSession('demo')?.activeItemId).toBe('demo-chicken');

    await user.selectOptions(screen.getByLabelText('Store pages open in'), 'new-tab');
    expect(screen.getByText('Each search opens a new tab.')).toBeInTheDocument();
    const blank = screen.getByRole('link', { name: 'Search Walmart again' });
    expect(blank).toHaveAttribute('target', '_blank');
    expect(blank).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByRole('link', { name: 'Open Walmart cart' })).toHaveAttribute('rel', 'noopener noreferrer');

    unmount();
    render(<App />);
    const restored = screen.getByRole('link', { name: 'Search Walmart again' });
    expect(screen.getByLabelText('Store pages open in')).toHaveValue('new-tab');
    expect(restored).toHaveAttribute('target', '_blank');
    expect(restored).toHaveAttribute('rel', 'noopener noreferrer');
    open.mockClear();
    restored.addEventListener('click', (event) => event.preventDefault());
    await user.click(restored);
    expect(open).not.toHaveBeenCalled();
  });

  it('saves the search before a same-tab navigation', async () => {
    const user = userEvent.setup({ delay: null });
    const open = vi.spyOn(window, 'open').mockImplementation(() => ({ focus() {} }) as Window);
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Demo: 5 ingredients' }));
    await user.selectOptions(screen.getByLabelText('Store pages open in'), 'same-tab');

    const search = screen.getByRole('link', { name: 'Search Walmart' });
    expect(search).not.toHaveAttribute('target');
    expect(search).not.toHaveAttribute('rel');
    expect(screen.getByText(/press Back until you return/)).toBeInTheDocument();
    expect(loadSession('demo')?.statuses['demo-chicken']?.lastSearchedAt).toBeUndefined();

    search.addEventListener('click', (event) => event.preventDefault());
    await user.click(search);

    expect(open).not.toHaveBeenCalled();
    const saved = loadSession('demo');
    expect(saved?.statuses['demo-chicken']?.lastSearchedAt).toEqual(expect.any(String));
    expect(saved?.statuses['demo-chicken']?.status).toBe('pending');
    expect(saved?.activeItemId).toBe('demo-chicken');
    expect(screen.getByText('Item 1 of 5')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Walmart cart' })).not.toHaveAttribute('target');
  });

  it('offers the Walmart app only on Android and follows the cart mode', async () => {
    const user = userEvent.setup({ delay: null });
    const { unmount } = render(<App />);
    await user.click(screen.getByRole('button', { name: 'Demo: 5 ingredients' }));
    await user.click(screen.getByRole('button', { name: 'View summary' }));

    expect(screen.queryByRole('link', { name: 'Open Walmart app' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Walmart cart' })).not.toHaveAttribute('target');
    const before = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
    expect(before.indexOf('Finish shopping')).toBeGreaterThan(before.indexOf('Demo: 5 ingredients'));

    unmount();
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 14; SM-S918B)');
    render(<App />);
    const appLink = screen.getByRole('link', { name: 'Open Walmart app' });
    expect(appLink).toHaveAttribute('href', WALMART_APP_INTENT_URL);
    expect(appLink).not.toHaveAttribute('target');
    expect(screen.getByText('Opens the Walmart app to add extras and schedule pickup or delivery.')).toBeInTheDocument();
  });

  it('restores the saved item when the page returns from the back-forward cache', async () => {
    const user = userEvent.setup({ delay: null });
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Demo: 5 ingredients' }));
    await user.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.getByRole('heading', { level: 2, name: '2% milk' })).toBeInTheDocument();

    const stored = loadSession('demo');
    if (!stored) throw new Error('missing session');
    stored.activeItemId = 'demo-jalapeno';
    stored.view = 'shop';
    saveSession(stored);

    const ignored = new Event('pageshow');
    Object.defineProperty(ignored, 'persisted', { value: false });
    window.dispatchEvent(ignored);
    expect(screen.getByRole('heading', { level: 2, name: '2% milk' })).toBeInTheDocument();

    const restored = new Event('pageshow');
    Object.defineProperty(restored, 'persisted', { value: true });
    window.dispatchEvent(restored);

    expect(await screen.findByRole('heading', { level: 2, name: 'jalapeño peppers' })).toBeInTheDocument();
    expect(screen.getByText('Item 4 of 5')).toBeInTheDocument();
    expect(screen.getByText('Pending')).toBeInTheDocument();
    expect(loadSession('demo')?.statuses['demo-jalapeno']?.status).toBe('pending');
    expect(loadSession('demo')?.activeItemId).toBe('demo-jalapeno');
  });
});

describe('App Mealie sync', () => {
  type Lists = Record<string, { name: string; items: ShoppingItem[] }>;

  function food(listId: string, id: string, name: string, quantityText = '1'): ShoppingItem {
    return { id, listId, name, nameSource: 'food', quantityText, searchTerm: name };
  }

  function shopping(listId: string, listName: string, items: ShoppingItem[]): BrowserSession {
    return createSession({
      listId,
      listName,
      source: 'mealie',
      items,
      fetchedAt: '2026-11-07T20:00:00.000Z',
      now: '2026-11-07T20:00:00.000Z',
    });
  }

  function serve(lists: Lists) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/session')) return json({ authenticated: true });
      if (url.endsWith('/api/shopping-lists')) {
        return json({
          lists: Object.entries(lists).map(([id, list]) => ({ id, name: list.name, itemCount: list.items.length })),
        });
      }
      const match = /\/api\/shopping-lists\/([^/]+)\/items$/.exec(url);
      const list = match ? lists[decodeURIComponent(match[1] ?? '')] : undefined;
      if (match && list) {
        return json({
          listId: match[1],
          listName: list.name,
          items: list.items,
          fetchedAt: new Date().toISOString(),
        });
      }
      if (match) return json({ error: 'list_not_found', message: 'Shopping list not found' }, 404);
      return json({ error: 'not_found', message: 'missing' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reopens an old saved list, and Change list leads to the current Groceries list', async () => {
    const user = userEvent.setup({ delay: null });
    const old = food('list-old', 'old-1', 'oat milk');
    saveSession(shopping('list-old', 'TEST — Pilot 01', [old]));
    const fetchMock = serve({
      'list-old': { name: 'TEST — Pilot 01', items: [old] },
      'list-g': {
        name: 'Groceries',
        items: [food('list-g', 'g-1', 'boneless skinless chicken thigh', '20 ounces'), food('list-g', 'g-2', 'salt')],
      },
    });

    render(<App />);
    expect(screen.getByRole('heading', { level: 2, name: 'oat milk' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous item' })).toBeInTheDocument();
    expect(await screen.findByText('Connected')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Change list' }));

    await user.click(await screen.findByRole('button', { name: /^Groceries/ }));
    expect(await screen.findByRole('heading', { level: 2, name: 'boneless skinless chicken thigh' })).toBeInTheDocument();
    expect(screen.getByText('Need: 20 ounces')).toBeInTheDocument();
    expect(screen.getByText('Item 1 of 2')).toBeInTheDocument();
    expect(localStorage.getItem('walmart-companion:v1:last')).toBe('list-g');
    expect(loadSession('list-old')?.items[0]?.name).toBe('oat milk');
    const listCalls = fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/api/shopping-lists'));
    expect(listCalls).toHaveLength(2);
  });

  it('notices on open that the list was replaced and recommends starting fresh', async () => {
    const user = userEvent.setup({ delay: null });
    let saved = shopping('list-g', 'Groceries', [food('list-g', 'a', 'apples'), food('list-g', 'b', 'bread')]);
    saved = applyStatus(saved, 'a', 'got-it', '2026-11-07T20:01:00.000Z');
    saveSession(saved);
    serve({
      'list-g': {
        name: 'Groceries',
        items: [food('list-g', 'c', 'boneless skinless chicken thigh', '20 ounces'), food('list-g', 'd', 'avocado')],
      },
    });

    render(<App />);
    expect(screen.getByRole('heading', { level: 2, name: 'bread' })).toBeInTheDocument();
    expect(await screen.findByText('Groceries changed in Mealie.')).toBeInTheDocument();
    expect(loadSession('list-g')?.items.map((entry) => entry.id)).toEqual(['a', 'b']);

    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Groceries changed a lot in Mealie' })).toBeInTheDocument();
    const fresh = screen.getByRole('button', { name: 'Start fresh with the new list (2 items)' });
    expect(fresh).toHaveClass('btn-primary');
    await user.click(fresh);
    expect(screen.getByRole('heading', { level: 2, name: 'boneless skinless chicken thigh' })).toBeInTheDocument();
    expect(screen.queryByText('Groceries changed in Mealie.')).not.toBeInTheDocument();
    expect(loadSession('list-g')?.items.map((entry) => entry.id)).toEqual(['c', 'd']);
  });

  it('refreshes in place: up to date, then a quantity change keeps progress and reopens that item', async () => {
    const user = userEvent.setup({ delay: null });
    const chicken = food('list-g', 'c', 'boneless skinless chicken thigh', '10 ounces');
    const salt = food('list-g', 's', 'salt');
    const bun = food('list-g', 'b', 'brioche bun', '2');
    let saved = shopping('list-g', 'Groceries', [chicken, salt, bun]);
    saved = applyStatus(saved, 'c', 'got-it', '2026-11-07T20:01:00.000Z');
    saved = applyStatus(saved, 's', 'skipped', '2026-11-07T20:02:00.000Z');
    saveSession(saved);
    const lists: Lists = { 'list-g': { name: 'Groceries', items: [chicken, salt, bun] } };
    serve(lists);

    render(<App />);
    expect(screen.getByRole('heading', { level: 2, name: 'brioche bun' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Refresh from Mealie' }));
    expect(await screen.findByText('Up to date — 3 items match Mealie.')).toBeInTheDocument();

    lists['list-g'] = { name: 'Groceries', items: [{ ...chicken, quantityText: '20 ounces' }, salt, bun] };
    await user.click(screen.getByRole('button', { name: 'Refresh from Mealie' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Groceries changed in Mealie' })).toBeInTheDocument();
    expect(screen.getByText(/boneless skinless chicken thigh \(10 ounces → 20 ounces\)/)).toBeInTheDocument();
    expect(screen.getByText('Updating keeps 1 checked or skipped item unchanged. Nothing changes until you choose.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Update and keep progress/ }));

    const merged = loadSession('list-g');
    expect(merged?.statuses.c?.status).toBe('pending');
    expect(merged?.statuses.s?.status).toBe('skipped');
    expect(merged?.items[0]?.quantityText).toBe('20 ounces');
    expect(screen.getByRole('heading', { level: 2, name: 'brioche bun' })).toBeInTheDocument();
  });

  it('defaults to Walmart, keeps trip-only store changes out of preferences, and remembers on request', async () => {
    const user = userEvent.setup({ delay: null });
    const open = vi.spyOn(window, 'open');
    const { unmount } = render(<App />);
    await user.click(screen.getByRole('button', { name: 'Demo: 5 ingredients' }));
    const term = 'boneless skinless chicken breast';

    expect(screen.getByRole('button', { name: 'Walmart' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: "Sam's Club" })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('link', { name: 'Search Walmart' })).toHaveAttribute('href', walmartSearchUrl(term));

    await user.click(screen.getByRole('button', { name: "Sam's Club" }));
    const sams = screen.getByRole('link', { name: "Search Sam's Club" });
    expect(sams).toHaveAttribute('href', samsClubSearchUrl(term));
    expect(sams).not.toHaveAttribute('target');
    expect(screen.getByRole('link', { name: "Open Sam's Club cart" })).toHaveAttribute('href', SAMS_CLUB_CART_URL);
    sams.addEventListener('click', (event) => event.preventDefault());
    await user.click(sams);
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: "Search Sam's Club again" })).toBeInTheDocument();
    expect(loadSession('demo')?.statuses['demo-chicken']).toMatchObject({ status: 'pending', retailer: 'samsclub' });
    expect(localStorage.getItem(RETAILER_PREFS_KEY)).toBeNull();

    await user.click(screen.getByRole('checkbox', { name: `Remember Sam's Club for ${term}` }));
    expect(screen.getByRole('checkbox', { name: `Remember Sam's Club for ${term}` })).toBeChecked();
    expect(loadRetailerPrefs()[`name:${term}`]?.retailer).toBe('samsclub');
    expect(loadSession('demo')?.statuses['demo-chicken']).not.toHaveProperty('retailer');

    await user.click(screen.getByRole('button', { name: 'Walmart' }));
    expect(screen.getByRole('link', { name: 'Search Walmart again' })).toHaveAttribute('href', walmartSearchUrl(term));
    expect(screen.getByRole('checkbox', { name: `Remember Walmart for ${term}` })).not.toBeChecked();
    expect(screen.getByText("Saved preference: Sam's Club. This change is for this trip only.")).toBeInTheDocument();
    expect(loadRetailerPrefs()[`name:${term}`]?.retailer).toBe('samsclub');
    await user.click(screen.getByRole('button', { name: "Sam's Club" }));
    expect(loadSession('demo')?.statuses['demo-chicken']).not.toHaveProperty('retailer');

    await user.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.getByRole('button', { name: 'Walmart' })).toHaveAttribute('aria-pressed', 'true');

    unmount();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Previous item' }));
    expect(screen.getByRole('heading', { level: 2, name: term })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: "Sam's Club" })).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: 'View summary' }));
    await user.click(screen.getByRole('button', { name: 'New session' }));
    await user.click(screen.getByRole('button', { name: 'Confirm new session' }));
    expect(screen.getByRole('heading', { level: 2, name: term })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: "Search Sam's Club" })).toHaveAttribute('href', samsClubSearchUrl(term));
    expect(loadSession('demo')?.statuses['demo-chicken']?.status).toBe('pending');
  });

  it('shares a food preference across lists, keeps it through a refresh, and groups the summary by store', async () => {
    const user = userEvent.setup({ delay: null });
    const beef = food('list-a', 'a-beef', 'ground beef', '1 lb');
    const tomatoes = food('list-a', 'a-tom', 'tomatoes', '3');
    beef.foodId = 'food-beef';
    tomatoes.foodId = 'food-tom';
    const lists: Lists = {
      'list-a': { name: 'Groceries', items: [beef, tomatoes] },
      'list-b': { name: 'Taco night', items: [{ ...food('list-b', 'b-beef', 'ground beef', '2 lb'), foodId: 'food-beef' }] },
    };
    serve(lists);

    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^Groceries/ }));
    expect(await screen.findByRole('heading', { level: 2, name: 'ground beef' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: "Sam's Club" }));
    await user.click(screen.getByRole('checkbox', { name: "Remember Sam's Club for ground beef" }));
    expect(loadRetailerPrefs()['food:food-beef']?.retailer).toBe('samsclub');
    await user.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.getByRole('heading', { level: 2, name: 'tomatoes' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Search Walmart' })).toHaveAttribute('href', walmartSearchUrl('tomatoes'));
    await user.click(screen.getByRole('button', { name: 'Skip' }));

    const groups = screen.getByRole('region', { name: 'Items by store' });
    expect(within(groups).getByText('Walmart — 1 item')).toBeInTheDocument();
    expect(within(groups).getByText("Sam's Club — 1 item")).toBeInTheDocument();
    expect(within(groups).getByText('1 got it · 0 skipped · 0 pending')).toBeInTheDocument();
    expect(within(groups).getByText('0 got it · 1 skipped · 0 pending')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Walmart cart' })).toHaveAttribute('href', 'https://www.walmart.com/cart');
    expect(screen.getByRole('link', { name: "Open Sam's Club cart" })).toHaveAttribute('href', SAMS_CLUB_CART_URL);
    expect(countValue('Got it')).toBe('1');
    expect(countValue('Skipped')).toBe('1');

    lists['list-a'] = { name: 'Groceries', items: [{ ...beef, quantityText: '2 lb' }, tomatoes] };
    await user.click(screen.getByRole('button', { name: 'Refresh from Mealie' }));
    expect(await screen.findByText(/ground beef \(1 lb → 2 lb\)/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Update and keep progress/ }));
    const merged = loadSession('list-a');
    expect(merged?.statuses['a-beef']?.status).toBe('pending');
    expect(merged?.statuses['a-tom']?.status).toBe('skipped');
    expect(loadRetailerPrefs()['food:food-beef']?.retailer).toBe('samsclub');
    expect(screen.getByRole('heading', { level: 2, name: 'tomatoes' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Walmart' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Previous item' }));
    expect(screen.getByRole('heading', { level: 2, name: 'ground beef' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: "Sam's Club" })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Need: 2 lb')).toBeInTheDocument();
    expect(screen.getByText('Pending')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Change list' }));
    await user.click(await screen.findByRole('button', { name: /^Taco night/ }));
    expect(await screen.findByRole('heading', { level: 2, name: 'ground beef' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: "Sam's Club" })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('checkbox', { name: "Remember Sam's Club for ground beef" })).toBeChecked();
    expect(screen.getByRole('link', { name: "Search Sam's Club" })).toHaveAttribute('href', samsClubSearchUrl('ground beef'));
  });

  it('says so when the saved list was deleted in Mealie', async () => {
    saveSession(shopping('list-gone', 'Groceries', [food('list-gone', 'a', 'apples')]));
    serve({});
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Groceries no longer exists in Mealie.');
    expect(screen.getByRole('button', { name: 'Change list' })).toBeEnabled();
  });
});
