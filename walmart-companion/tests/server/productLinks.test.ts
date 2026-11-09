import { parseProductLink, walmartAddToCartUrls } from '../../shared/productLinks.ts';

const WALMART_CART = 'https://affil.walmart.com/cart/addToCart';

describe('parseProductLink', () => {
  it('reads a slug name, a bare id, and ignores the query string', () => {
    expect(parseProductLink('https://www.walmart.com/ip/Great-Value-Whole-Milk/10450114')).toEqual({
      ok: true,
      link: {
        retailer: 'walmart',
        productId: '10450114',
        productName: 'Great Value Whole Milk',
        productUrl: 'https://www.walmart.com/ip/10450114',
      },
    });
    expect(parseProductLink('https://walmart.com/ip/10450114')).toEqual({
      ok: true,
      link: {
        retailer: 'walmart',
        productId: '10450114',
        productName: '',
        productUrl: 'https://www.walmart.com/ip/10450114',
      },
    });
    expect(parseProductLink('https://www.walmart.com/ip/Great-Value-Whole-Milk/10450114?athbdg=L1600&foo=1')).toEqual({
      ok: true,
      link: {
        retailer: 'walmart',
        productId: '10450114',
        productName: 'Great Value Whole Milk',
        productUrl: 'https://www.walmart.com/ip/10450114',
      },
    });
  });

  it('strips trailing punctuation from share text', () => {
    expect(parseProductLink('Check out this item https://www.walmart.com/ip/Great-Value-Whole-Milk/10450114.')).toMatchObject({
      ok: true,
      link: { productId: '10450114', productName: 'Great Value Whole Milk' },
    });
    expect(parseProductLink('see (https://www.walmart.com/ip/10450114).')).toMatchObject({
      ok: true,
      link: { productId: '10450114', productName: '' },
    });
    expect(parseProductLink('See https://www.walmart.com/ip/10450114!?')).toMatchObject({
      ok: true,
      link: { productId: '10450114' },
    });
  });

  it('parses Sam\'s Club product pages', () => {
    expect(parseProductLink('https://www.samsclub.com/ip/Member-s-Mark-Cage-Free-Eggs/13600012345')).toEqual({
      ok: true,
      link: {
        retailer: 'samsclub',
        productId: '13600012345',
        productName: 'Member s Mark Cage Free Eggs',
        productUrl: 'https://www.samsclub.com/ip/13600012345',
      },
    });
    expect(parseProductLink('https://samsclub.com/ip/13600012345')).toMatchObject({
      ok: true,
      link: { retailer: 'samsclub', productId: '13600012345', productName: '', productUrl: 'https://www.samsclub.com/ip/13600012345' },
    });
  });

  it('unwraps a goto.walmart.com u parameter', () => {
    const location =
      'https://goto.walmart.com/m/6481393/1398372/16662?veh=aff&sourceid=imp_000011112222333344&u=https://www.walmart.com/ip/20492418995%3F';
    expect(parseProductLink(location)).toEqual({
      ok: true,
      link: {
        retailer: 'walmart',
        productId: '20492418995',
        productName: '',
        productUrl: 'https://www.walmart.com/ip/20492418995',
      },
    });
    expect(parseProductLink('https://goto.walmart.com/m/6481393')).toEqual({ ok: false, reason: 'not_product' });
  });

  it('reports short links, other sites, and non-product Walmart pages', () => {
    expect(parseProductLink('https://walmrt.us/4wzBbwY')).toEqual({
      ok: false,
      reason: 'short_link',
      url: 'https://walmrt.us/4wzBbwY',
    });
    expect(parseProductLink('https://WALMRT.US/4wzBbwY')).toEqual({
      ok: false,
      reason: 'short_link',
      url: 'https://walmrt.us/4wzBbwY',
    });
    expect(parseProductLink('https://www.amazon.com/dp/B00TEST')).toEqual({ ok: false, reason: 'unsupported_site' });
    expect(parseProductLink('https://walmart.com.evil.example/ip/10450114')).toEqual({ ok: false, reason: 'unsupported_site' });
    expect(parseProductLink('https://www.walmart.com/search?q=milk')).toEqual({ ok: false, reason: 'not_product' });
    expect(parseProductLink('https://www.walmart.com/cp/food/976759')).toEqual({ ok: false, reason: 'not_product' });
    expect(parseProductLink('https://www.samsclub.com/browse/grocery')).toEqual({ ok: false, reason: 'not_product' });
    expect(parseProductLink('just some text')).toEqual({ ok: false, reason: 'no_link' });
  });
});

describe('walmartAddToCartUrls', () => {
  it('sums duplicate ids and caps each quantity at 24', () => {
    expect(
      walmartAddToCartUrls([
        { productId: '11111', quantity: 13 },
        { productId: '11111', quantity: 13 },
        { productId: '22222', quantity: 30 },
      ]),
    ).toEqual([`${WALMART_CART}?items=11111|24,22222|24`]);
  });

  it('skips ids that are not 5 to 15 digits', () => {
    expect(
      walmartAddToCartUrls([
        { productId: 'nope', quantity: 1 },
        { productId: '1234', quantity: 2 },
        { productId: '1234567890123456', quantity: 1 },
        { productId: '33333', quantity: 4 },
      ]),
    ).toEqual([`${WALMART_CART}?items=33333|4`]);
    expect(walmartAddToCartUrls([{ productId: 'abc', quantity: 1 }])).toEqual([]);
  });

  it('chunks at 25 items', () => {
    const entries = Array.from({ length: 26 }, (_, index) => ({
      productId: String(100000 + index),
      quantity: 1,
    }));
    const urls = walmartAddToCartUrls(entries);
    expect(urls).toHaveLength(2);
    const first = urls[0]?.split('?items=')[1]?.split(',') ?? [];
    expect(first).toHaveLength(25);
    expect(first[0]).toBe('100000|1');
    expect(first[24]).toBe('100024|1');
    expect(urls[1]).toBe(`${WALMART_CART}?items=100025|1`);

    const exact = walmartAddToCartUrls(entries.slice(0, 25));
    expect(exact).toHaveLength(1);
    expect(exact[0]?.split(',').length).toBe(25);
  });
});
