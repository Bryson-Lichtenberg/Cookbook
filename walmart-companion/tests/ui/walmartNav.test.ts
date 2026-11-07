import {
  DEFAULT_NAV_MODE,
  isAndroid,
  loadNavMode,
  NAV_PREFS_KEY,
  openInWalmartTab,
  saveNavMode,
  WALMART_APP_INTENT_URL,
  WALMART_TAB_NAME,
} from '../../src/lib/walmartNav.ts';

describe('nav prefs', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('defaults when missing, accepts a valid mode, and ignores corrupt data', () => {
    expect(DEFAULT_NAV_MODE).toBe('reuse-tab');
    expect(loadNavMode()).toBe('reuse-tab');

    saveNavMode('same-tab');
    expect(loadNavMode()).toBe('same-tab');
    expect(JSON.parse(localStorage.getItem(NAV_PREFS_KEY) ?? '{}')).toEqual({ navMode: 'same-tab' });

    localStorage.setItem('keep-me', 'safe');
    localStorage.setItem(NAV_PREFS_KEY, '{');
    expect(loadNavMode()).toBe('reuse-tab');
    expect(localStorage.getItem(NAV_PREFS_KEY)).toBe('{');
    expect(localStorage.getItem('keep-me')).toBe('safe');

    localStorage.setItem(NAV_PREFS_KEY, JSON.stringify({ navMode: 'sideways' }));
    expect(loadNavMode()).toBe('reuse-tab');
    expect(loadNavMode()).toBe('reuse-tab');
  });
});

describe('openInWalmartTab', () => {
  it('opens the named tab with exactly two arguments and focuses it', () => {
    const focus = vi.fn();
    const assign = vi.fn();
    const open = vi.fn(() => ({ focus }) as unknown as Window);
    const win = {
      open,
      location: { assign },
    } as unknown as Pick<Window, 'open' | 'location'>;

    openInWalmartTab('https://www.walmart.com/search?q=milk', win);

    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]).toEqual(['https://www.walmart.com/search?q=milk', WALMART_TAB_NAME]);
    expect(open.mock.calls[0]).toHaveLength(2);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });

  it('falls back to this tab when the popup is blocked', () => {
    const assign = vi.fn();
    const open = vi.fn(() => null);
    const win = {
      open,
      location: { assign },
    } as unknown as Pick<Window, 'open' | 'location'>;

    openInWalmartTab('https://www.walmart.com/cart', win);

    expect(assign).toHaveBeenCalledWith('https://www.walmart.com/cart');
  });

  it('ignores a focus error', () => {
    const open = vi.fn(() => ({
      focus: () => {
        throw new Error('blocked');
      },
    }) as unknown as Window);
    const win = {
      open,
      location: { assign: vi.fn() },
    } as unknown as Pick<Window, 'open' | 'location'>;

    expect(() => openInWalmartTab('https://www.walmart.com/cart', win)).not.toThrow();
  });
});

describe('Android Walmart intent', () => {
  it('targets the Walmart package and encodes the cart fallback', () => {
    expect(WALMART_APP_INTENT_URL).toContain('package=com.walmart.android');
    expect(WALMART_APP_INTENT_URL).toContain(encodeURIComponent('https://www.walmart.com/cart'));
    expect(isAndroid('Mozilla/5.0 (Linux; Android 14; SM-S918B)')).toBe(true);
    expect(isAndroid('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')).toBe(false);
  });
});
