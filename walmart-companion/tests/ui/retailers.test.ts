import {
  DEFAULT_RETAILER,
  retailerCartUrl,
  retailerName,
  retailerSearchUrl,
  SAMS_CLUB_CART_URL,
  samsClubSearchUrl,
} from '../../src/lib/retailers.ts';
import { WALMART_CART_URL, walmartSearchUrl } from '../../src/lib/walmartLinks.ts';

const terms = [
  ['spaces', 'ground beef'],
  ['ampersand', 'salt & pepper'],
  ['percent', '93% lean ground beef'],
  ['hash', 'item #4'],
  ['plus', 'a+b'],
  ['slash', 'a/b'],
  ['n tilde', 'jalapeño'],
  ['apostrophe', "member's mark rice"],
  ['leading and trailing spaces', '  long grain rice  '],
] as const;

describe('samsClubSearchUrl', () => {
  it.each(terms)('round-trips %s', (_label, term) => {
    const href = samsClubSearchUrl(term);
    const url = new URL(href);
    expect(url.protocol).toBe('https:');
    expect(url.host).toBe('www.samsclub.com');
    expect(url.pathname).toBe('/search');
    expect(url.hash).toBe('');
    expect([...url.searchParams.keys()]).toEqual(['q']);
    expect(url.searchParams.get('q')).toBe(term.trim());
  });

  it('matches the Walmart query encoding', () => {
    expect(samsClubSearchUrl('ground beef')).toBe('https://www.samsclub.com/search?q=ground+beef');
    expect(samsClubSearchUrl('jalapeño').split('?')[1]).toBe(walmartSearchUrl('jalapeño').split('?')[1]);
  });
});

describe('retailer helpers', () => {
  it('defaults to Walmart and dispatches search and cart links per store', () => {
    expect(DEFAULT_RETAILER).toBe('walmart');
    expect(retailerName('walmart')).toBe('Walmart');
    expect(retailerName('samsclub')).toBe("Sam's Club");
    expect(retailerSearchUrl('walmart', 'rice')).toBe(walmartSearchUrl('rice'));
    expect(retailerSearchUrl('samsclub', 'rice')).toBe('https://www.samsclub.com/search?q=rice');
    expect(retailerCartUrl('walmart')).toBe(WALMART_CART_URL);
    expect(retailerCartUrl('samsclub')).toBe(SAMS_CLUB_CART_URL);
    expect(SAMS_CLUB_CART_URL).toBe('https://www.samsclub.com/cart');
  });
});
