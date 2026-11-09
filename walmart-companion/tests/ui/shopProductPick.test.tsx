import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ProductPick, ShoppingItem } from '../../shared/types.ts';
import { ShopApp } from '../../src/ShopApp.tsx';
import { DEMO_LIST_ID, demoItemsResponse } from '../../src/lib/demoItems.ts';
import { createSession, setRetailer } from '../../src/lib/shoppingSession.ts';
import { loadSession, saveSession } from '../../src/lib/storage.ts';
import { samsClubSearchUrl } from '../../src/lib/retailers.ts';
import { walmartSearchUrl } from '../../src/lib/walmartLinks.ts';

const LINK = 'https://www.walmart.com/ip/Great-Value-Whole-Milk/10450114';
const PRODUCT_URL = 'https://www.walmart.com/ip/10450114';
const SAMS_URL = 'https://www.samsclub.com/ip/980123';
const NOW = '2026-11-08T22:00:00.000Z';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function food(id: string, name: string, foodId: string): ShoppingItem {
  return {
    id,
    listId: 'list-1',
    name,
    nameSource: 'food',
    foodId,
    quantityText: '1',
    searchTerm: name,
  };
}

function walmartPick(extra: Partial<ProductPick> = {}): ProductPick {
  return {
    key: 'food:food-milk',
    retailer: 'walmart',
    productId: '10450114',
    productName: 'Great Value Whole Milk',
    productUrl: PRODUCT_URL,
    quantity: 2,
    itemName: 'whole milk',
    updatedAt: NOW,
    ...extra,
  };
}

function sessionFor(items: ShoppingItem[], source: 'mealie' | 'demo' = 'mealie') {
  return createSession({
    listId: source === 'demo' ? DEMO_LIST_ID : 'list-1',
    listName: source === 'demo' ? 'Demo: 5 ingredients' : 'Groceries',
    source,
    items,
    fetchedAt: NOW,
    now: NOW,
  });
}

function installFetch(options: { picks?: ProductPick[]; rejectLink?: boolean } = {}) {
  let picks = options.picks ?? [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    if (path.endsWith('/api/session')) return json({ authenticated: true });
    if (path.endsWith('/api/shopping-lists')) return json({ lists: [{ id: 'list-1', name: 'Groceries', itemCount: 1 }] });
    if (path === '/api/product-picks/remove' && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { key: string; retailer: string };
      picks = picks.filter((pick) => !(pick.key === body.key && pick.retailer === body.retailer));
      return json({ picks });
    }
    if (path === '/api/product-picks' && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { key: string; itemName: string; link: string; quantity?: number };
      if (options.rejectLink || body.link.includes('not-a-product')) {
        return json({
          error: 'invalid_product_link',
          message: "That link isn't a product page. Open the product, then copy its link.",
        }, 400);
      }
      const sams = body.link.includes('samsclub.com');
      const pick: ProductPick = sams
        ? {
          key: body.key,
          retailer: 'samsclub',
          productId: '980123',
          productName: 'Members Mark Milk',
          productUrl: SAMS_URL,
          quantity: body.quantity ?? 1,
          itemName: body.itemName,
          updatedAt: NOW,
        }
        : walmartPick({ key: body.key, itemName: body.itemName, quantity: body.quantity ?? 1 });
      picks = [...picks.filter((entry) => !(entry.key === pick.key && entry.retailer === pick.retailer)), pick];
      return json({ picks, pick });
    }
    if (path === '/api/product-picks' && method === 'GET') return json({ picks });
    const match = /\/api\/shopping-lists\/([^/]+)\/items$/.exec(path);
    if (match) {
      const id = decodeURIComponent(match[1] ?? '');
      const saved = loadSession(id);
      return json({
        listId: id,
        listName: saved?.listName ?? id,
        items: saved?.items ?? [],
        fetchedAt: saved?.fetchedAt ?? NOW,
      });
    }
    return json({ error: 'not_found', message: 'missing' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function postedBody(fetchMock: ReturnType<typeof installFetch>, path: string): unknown {
  const call = fetchMock.mock.calls.find(([input, init]) => (
    String(input) === path && (init?.method ?? 'GET') === 'POST'
  ));
  return JSON.parse(String(call?.[1]?.body));
}

function holdNavigation(link: HTMLElement) {
  link.addEventListener('click', (event) => event.preventDefault());
}

describe('shop product picks', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('saves a product link and adds that one item from the pick card', async () => {
    const user = userEvent.setup({ delay: null });
    const fetchMock = installFetch();
    saveSession(sessionFor([
      food('milk', 'whole milk', 'food-milk'),
      food('eggs', 'eggs', 'food-eggs'),
    ]));
    render(<ShopApp />);
    await screen.findByText('Connected');

    await user.click(screen.getByRole('button', { name: 'Remember the product you picked' }));
    expect(screen.getByText(/tap Share → Copy link/)).toBeInTheDocument();
    const link = screen.getByLabelText('Product link');
    expect(link).toHaveAttribute('type', 'text');
    expect(link).toHaveAttribute('inputmode', 'url');
    expect(link).toHaveAttribute('autocapitalize', 'none');
    expect(link).toHaveAttribute('autocorrect', 'off');
    await user.type(link, LINK);
    const quantity = screen.getByLabelText('Packages to add');
    await user.clear(quantity);
    await user.type(quantity, '2');
    await user.click(screen.getByRole('button', { name: 'Save product' }));

    expect(postedBody(fetchMock, '/api/product-picks')).toEqual({
      key: 'food:food-milk',
      itemName: 'whole milk',
      link: LINK,
      quantity: 2,
    });
    expect(await screen.findByRole('heading', { name: 'Your usual Walmart product' })).toBeInTheDocument();
    expect(screen.getByText('Great Value Whole Milk')).toBeInTheDocument();
    expect(screen.getByText('Adds 2')).toBeInTheDocument();
    expect(screen.getByText('Saved. Next time, add it in one tap.')).toBeInTheDocument();
    const add = screen.getByRole('link', { name: 'Add to Walmart cart' });
    expect(add).toHaveAttribute('href', 'https://affil.walmart.com/cart/addToCart?items=10450114|2');
    expect(screen.getByRole('link', { name: 'View product' })).toHaveAttribute('href', PRODUCT_URL);
    expect(screen.getByRole('link', { name: 'Search Walmart instead' })).toHaveAttribute('href', walmartSearchUrl('whole milk'));
    expect(screen.getByLabelText('Search phrase')).toHaveValue('whole milk');
    expect(screen.queryByRole('region', { name: 'Remembered Walmart products' })).not.toBeInTheDocument();

    const view = screen.getByRole('link', { name: 'View product' });
    holdNavigation(view);
    await user.click(view);
    expect(loadSession('list-1')?.statuses.milk).toMatchObject({ status: 'pending' });
    expect(loadSession('list-1')?.statuses.milk?.lastSearchedAt).toEqual(expect.any(String));
    expect(screen.getByRole('heading', { level: 2, name: 'whole milk' })).toBeInTheDocument();

    holdNavigation(add);
    await user.click(add);
    expect(await screen.findByRole('heading', { level: 2, name: 'eggs' })).toBeInTheDocument();
    expect(screen.getByText(/Sent 1 item to your Walmart cart and marked them Got it/)).toBeInTheDocument();
    expect(loadSession('list-1')?.statuses.milk?.status).toBe('got-it');
    expect(loadSession('list-1')?.statuses.milk?.addedToCartAt).toEqual(expect.any(String));
    expect(loadSession('list-1')?.statuses.eggs?.status).toBe('pending');
    expect(screen.queryByRole('link', { name: 'Add to Walmart cart' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'View summary' }));
    expect(screen.getByText(/Sent to cart means you tapped an add-to-cart link/)).toBeInTheDocument();
    const group = screen.getByText('Walmart — 2 items').closest('details');
    if (group instanceof HTMLDetailsElement) group.open = true;
    expect(screen.getByText('Sent to cart')).toBeInTheDocument();
  });

  it('offers one link for every remembered pending Walmart item', async () => {
    const user = userEvent.setup({ delay: null });
    installFetch({
      picks: [
        walmartPick(),
        walmartPick({
          key: 'food:food-eggs',
          productId: '555555',
          productName: 'Large eggs',
          productUrl: 'https://www.walmart.com/ip/555555',
          quantity: 1,
          itemName: 'eggs',
        }),
      ],
    });
    saveSession(sessionFor([
      food('milk', 'whole milk', 'food-milk'),
      food('eggs', 'eggs', 'food-eggs'),
    ]));
    render(<ShopApp />);

    expect(await screen.findByText('2 items have a remembered Walmart product.')).toBeInTheDocument();
    const href = 'https://affil.walmart.com/cart/addToCart?items=10450114|2,555555|1';
    expect(screen.getByRole('link', { name: 'Add 2 to Walmart cart' })).toHaveAttribute('href', href);

    await user.click(screen.getByRole('button', { name: 'View summary' }));
    const summaryLink = screen.getByRole('link', { name: 'Add 2 to Walmart cart' });
    expect(summaryLink).toHaveAttribute('href', href);
    await user.click(screen.getByRole('button', { name: 'Finish pending' }));

    const add = screen.getByRole('link', { name: 'Add 2 to Walmart cart' });
    holdNavigation(add);
    await user.click(add);
    expect(await screen.findByText(/Sent 2 items to your Walmart cart and marked them Got it/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Finish shopping' })).toBeInTheDocument();
    expect(loadSession('list-1')?.statuses.milk?.status).toBe('got-it');
    expect(loadSession('list-1')?.statuses.eggs?.status).toBe('got-it');
    expect(loadSession('list-1')?.view).toBe('summary');
    expect(screen.queryByText(/remembered Walmart product/)).not.toBeInTheDocument();
  });

  it('forgets a product and returns to the paste form', async () => {
    const user = userEvent.setup({ delay: null });
    const fetchMock = installFetch({ picks: [walmartPick()] });
    saveSession(sessionFor([food('milk', 'whole milk', 'food-milk')]));
    render(<ShopApp />);

    await user.click(await screen.findByRole('button', { name: 'Forget' }));
    expect(postedBody(fetchMock, '/api/product-picks/remove')).toEqual({
      key: 'food:food-milk',
      retailer: 'walmart',
    });
    expect(screen.queryByRole('heading', { name: 'Your usual Walmart product' })).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Remember the product you picked' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Search Walmart' })).toBeInTheDocument();
  });

  it("opens a Sam's Club product page instead of an add-to-cart link", async () => {
    installFetch({
      picks: [walmartPick({
        retailer: 'samsclub',
        productId: '980123',
        productName: 'Members Mark Milk',
        productUrl: SAMS_URL,
        quantity: 1,
      })],
    });
    saveSession(setRetailer(
      sessionFor([food('milk', 'whole milk', 'food-milk')]),
      'milk',
      'samsclub',
      NOW,
    ));
    render(<ShopApp />);

    expect(await screen.findByRole('heading', { name: "Your usual Sam's Club product" })).toBeInTheDocument();
    expect(screen.getByText('Members Mark Milk')).toBeInTheDocument();
    expect(screen.queryByText(/Adds /)).not.toBeInTheDocument();
    const open = screen.getByRole('link', { name: 'Open product' });
    expect(open).toHaveAttribute('href', SAMS_URL);
    expect(screen.queryByRole('link', { name: 'Add to Walmart cart' })).not.toBeInTheDocument();
    expect(screen.queryByText(/remembered Walmart product/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: "Search Sam's Club instead" })).toHaveAttribute(
      'href',
      samsClubSearchUrl('whole milk'),
    );
  });

  it('shows the server message when a link is rejected', async () => {
    const user = userEvent.setup({ delay: null });
    installFetch({ rejectLink: true });
    saveSession(sessionFor([food('milk', 'whole milk', 'food-milk')]));
    render(<ShopApp />);
    await screen.findByText('Connected');

    await user.click(screen.getByRole('button', { name: 'Remember the product you picked' }));
    await user.type(screen.getByLabelText('Product link'), 'https://www.walmart.com/search?q=milk');
    const save = screen.getByRole('button', { name: 'Save product' });
    await user.click(save);
    expect(await screen.findByText("That link isn't a product page. Open the product, then copy its link.")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save product' })).toBeEnabled();
    expect(screen.queryByRole('heading', { name: 'Your usual Walmart product' })).not.toBeInTheDocument();
  });

  it('saves a Sam\'s Club link onto that store when the item is set to Walmart', async () => {
    const user = userEvent.setup({ delay: null });
    installFetch();
    saveSession(sessionFor([food('milk', 'whole milk', 'food-milk')]));
    render(<ShopApp />);
    await screen.findByText('Connected');

    await user.click(screen.getByRole('button', { name: 'Remember the product you picked' }));
    await user.type(screen.getByLabelText('Product link'), 'Check this https://www.samsclub.com/ip/Members-Mark-Milk/980123');
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    expect(await screen.findByText("Saved for Sam's Club. Switch this item's store to use it.")).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: "Your usual Sam's Club product" })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Search Walmart' })).toBeInTheDocument();
  });

  it('hides remembered products on the demo list', async () => {
    installFetch({ picks: [walmartPick({ key: 'name:boneless skinless chicken breast' })] });
    const fresh = demoItemsResponse(NOW);
    saveSession(sessionFor(fresh.items, 'demo'));
    render(<ShopApp />);

    expect(screen.getByRole('heading', { level: 2, name: 'boneless skinless chicken breast' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Search Walmart' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remember the product you picked' })).not.toBeInTheDocument();
    expect(screen.queryByText(/remembered Walmart product/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Add to Walmart cart' })).not.toBeInTheDocument();
  });
});
