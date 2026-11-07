import { WALMART_CART_URL, walmartSearchUrl } from '../../src/lib/walmartLinks.ts';

function expectedHref(term: string): string {
  const encoded = encodeURIComponent(term.trim()).replace(/%20/g, '+');
  return `https://www.walmart.com/search?q=${encoded}`;
}

const terms = [
  ['spaces', 'chicken breast'],
  ['ampersand', 'salt & pepper'],
  ['percent', '100% juice'],
  ['hash', 'item #4'],
  ['plus', 'a+b'],
  ['question', 'what?'],
  ['slash', 'a/b'],
  ['e acute', 'café'],
  ['n tilde', 'jalapeño'],
  ['nino', 'niño'],
  ['emoji', '🍋 lemon'],
  ['leading and trailing spaces', '  chicken breast  '],
] as const;

describe('walmartSearchUrl', () => {
  it.each(terms)('round-trips %s', (_label, term) => {
    const href = walmartSearchUrl(term);
    const url = new URL(href);
    expect(url.protocol).toBe('https:');
    expect(url.host).toBe('www.walmart.com');
    expect(url.pathname).toBe('/search');
    expect(url.hash).toBe('');
    expect(url.searchParams.get('q')).toBe(term.trim());
    expect(href).toBe(expectedHref(term));
    const query = href.slice(href.indexOf('?') + 1);
    if (term.includes('&')) expect(query.includes('&')).toBe(false);
  });
});

describe('WALMART_CART_URL', () => {
  it('is the Walmart cart page', () => {
    expect(WALMART_CART_URL).toBe('https://www.walmart.com/cart');
  });
});
