import type { ProductPick, SaveProductPickRequest } from '../../shared/types.ts';
import { ClientError, UNEXPECTED_RESPONSE_TEXT } from '../../src/lib/api.ts';
import { getProductPicks, removeProductPick, saveProductPick } from '../../src/lib/productPicksApi.ts';

const PICK: ProductPick = {
  key: 'food:food-milk',
  retailer: 'walmart',
  productId: '10450114',
  productName: '',
  productUrl: 'https://www.walmart.com/ip/10450114',
  quantity: 24,
  itemName: 'whole milk',
  updatedAt: '2026-11-08T22:00:00.000Z',
};

const SAVE: SaveProductPickRequest = {
  key: 'food:food-milk',
  itemName: 'whole milk',
  link: 'https://www.walmart.com/ip/Great-Value-Whole-Milk/10450114',
  quantity: 2,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('product picks api', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads, saves, and removes picks', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? 'GET';
      expect(init?.credentials).toBe('same-origin');
      if (path === '/api/product-picks/remove' && method === 'POST') {
        expect(JSON.parse(String(init?.body))).toEqual({ key: 'food:food-milk', retailer: 'walmart' });
        return json({ picks: [] });
      }
      if (path === '/api/product-picks' && method === 'POST') {
        expect(JSON.parse(String(init?.body))).toEqual(SAVE);
        return json({ picks: [PICK], pick: PICK });
      }
      if (path === '/api/product-picks' && method === 'GET') return json({ picks: [PICK] });
      throw new Error(`unexpected ${method} ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(getProductPicks()).resolves.toEqual({ picks: [PICK] });
    await expect(saveProductPick(SAVE)).resolves.toEqual({ picks: [PICK], pick: PICK });
    await expect(removeProductPick({ key: 'food:food-milk', retailer: 'walmart' })).resolves.toEqual({ picks: [] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('rejects a malformed body', async () => {
    const bodies = [
      { picks: { key: PICK.key } },
      { picks: [{ ...PICK, productId: '' }] },
      { picks: [{ ...PICK, retailer: 'target' }] },
      { picks: [{ ...PICK, quantity: 1.5 }] },
      { picks: [{ ...PICK, quantity: 0 }] },
      { picks: [{ ...PICK, quantity: 25 }] },
      { picks: [{ ...PICK, productUrl: 5 }] },
      { picks: [{ ...PICK, productName: null }] },
      { picks: [PICK], pick: { ...PICK, updatedAt: '' } },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => json(bodies.shift())));

    await expect(getProductPicks()).rejects.toMatchObject({ kind: 'bad_response', message: UNEXPECTED_RESPONSE_TEXT });
    await expect(getProductPicks()).rejects.toBeInstanceOf(ClientError);
    await expect(getProductPicks()).rejects.toMatchObject({ kind: 'bad_response' });
    await expect(getProductPicks()).rejects.toMatchObject({ kind: 'bad_response' });
    await expect(getProductPicks()).rejects.toMatchObject({ kind: 'bad_response' });
    await expect(getProductPicks()).rejects.toMatchObject({ kind: 'bad_response' });
    await expect(getProductPicks()).rejects.toMatchObject({ kind: 'bad_response' });
    await expect(getProductPicks()).rejects.toMatchObject({ kind: 'bad_response' });
    await expect(saveProductPick(SAVE)).rejects.toMatchObject({ kind: 'bad_response' });
  });

  it('uses the server message alone for invalid_product_link', async () => {
    const message = "That link isn't a product page. Open the product, then copy its link.";
    const fetchMock = vi.fn(async () => json({ error: 'invalid_product_link', message }, 400));
    vi.stubGlobal('fetch', fetchMock);

    await expect(saveProductPick(SAVE)).rejects.toMatchObject({
      kind: 'invalid_product_link',
      status: 400,
      message,
    });

    fetchMock.mockResolvedValue(json({ error: 'bad_request', message: 'Quantity is too high.' }, 400));
    await expect(saveProductPick(SAVE)).rejects.toMatchObject({
      kind: 'bad_request',
      message: 'That request was not valid. (Quantity is too high.)',
    });

    fetchMock.mockResolvedValue(json({ error: 'invalid_product_link', message: '   ' }, 400));
    await expect(saveProductPick(SAVE)).rejects.toMatchObject({
      kind: 'invalid_product_link',
      message: 'That link could not be used.',
    });
  });
});
