import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ShoppingItem } from '../../shared/types.ts';
import { ShopApp } from '../../src/ShopApp.tsx';
import { ClientError } from '../../src/lib/api.ts';
import { createSession } from '../../src/lib/shoppingSession.ts';
import { LAST_LIST_KEY, loadSession, saveSession } from '../../src/lib/storage.ts';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function food(listId: string, name: string): ShoppingItem {
  return {
    id: `${listId}-item`,
    listId,
    name,
    nameSource: 'food',
    quantityText: '1',
    searchTerm: name,
  };
}

function sessionFor(listId: string, listName: string, name: string, source: 'mealie' | 'demo' = 'mealie') {
  return createSession({
    listId,
    listName,
    source,
    items: [food(listId, name)],
    fetchedAt: '2026-11-07T20:00:00.000Z',
    now: '2026-11-07T20:00:00.000Z',
  });
}

function serve() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/session')) return json({ authenticated: true });
    if (url.endsWith('/api/shopping-lists')) {
      return json({ lists: [{ id: 'list-2', name: 'Other', itemCount: 1 }] });
    }
    const match = /\/api\/shopping-lists\/([^/]+)\/items$/.exec(url);
    if (match) {
      const id = decodeURIComponent(match[1] ?? '');
      const saved = loadSession(id);
      return json({
        listId: id,
        listName: saved?.listName ?? id,
        items: saved?.items ?? [],
        fetchedAt: '2026-11-08T00:00:00.000Z',
      });
    }
    return json({ error: 'not_found', message: 'missing' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('ShopApp clear list', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows Clear list only for the meal plan list and confirms it', async () => {
    const user = userEvent.setup({ delay: null });
    serve();
    saveSession(sessionFor('list-1', 'Sunday shop', 'oat milk'));
    let release: () => void = () => undefined;
    const onClearPlanList = vi.fn(
      () => new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const view = render(<ShopApp planListId="LIST-1" onClearPlanList={onClearPlanList} />);
    const clear = await screen.findByRole('button', { name: 'Clear list' });
    expect(clear).toHaveClass('btn-danger-text');
    expect(screen.getByRole('button', { name: 'Refresh from Mealie' })).toBeInTheDocument();

    view.rerender(<ShopApp planListId="list-2" onClearPlanList={onClearPlanList} />);
    expect(screen.queryByRole('button', { name: 'Clear list' })).not.toBeInTheDocument();

    view.rerender(<ShopApp planListId="list-1" />);
    expect(screen.queryByRole('button', { name: 'Clear list' })).not.toBeInTheDocument();

    view.rerender(<ShopApp planListId="list-1" onClearPlanList={onClearPlanList} />);
    await user.click(screen.getByRole('button', { name: 'Clear list' }));
    const confirm = screen.getByRole('group', { name: 'Clear list' });
    expect(confirm).toHaveTextContent(
      'Delete “Sunday shop” from Mealie and clear your Meal Plan? Anything you added to this list by hand is removed too.',
    );
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClearPlanList).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Clear list' }));
    const go = screen.getByRole('button', { name: 'Clear list and Meal Plan' });
    await user.click(go);
    expect(onClearPlanList).toHaveBeenCalledTimes(1);
    expect(go).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Change list' })).toBeDisabled();
    await act(async () => {
      release();
    });
    expect(screen.getByRole('heading', { level: 2, name: 'oat milk' })).toBeInTheDocument();
    expect(loadSession('list-1')).not.toBeNull();

    cleanup();
    localStorage.clear();
    saveSession(sessionFor('demo', 'Demo', '2% milk', 'demo'));
    render(<ShopApp planListId="demo" onClearPlanList={async () => undefined} />);
    expect(screen.getByRole('heading', { level: 2, name: '2% milk' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear list' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Refresh from Mealie' })).not.toBeInTheDocument();
  });

  it('shows a clear failure and keeps the open session', async () => {
    const user = userEvent.setup({ delay: null });
    serve();
    saveSession(sessionFor('list-1', 'Sunday shop', 'oat milk'));
    const onClearPlanList = vi.fn(async () => {
      throw new ClientError('mealie_unavailable', 'Mealie is unavailable right now.', 503);
    });
    render(<ShopApp planListId="list-1" onClearPlanList={onClearPlanList} />);
    await user.click(await screen.findByRole('button', { name: 'Clear list' }));
    await user.click(screen.getByRole('button', { name: 'Clear list and Meal Plan' }));
    expect(await screen.findByText('Mealie is unavailable right now.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'oat milk' })).toBeInTheDocument();
    expect(loadSession('list-1')?.listName).toBe('Sunday shop');
    expect(screen.getByRole('button', { name: 'Clear list and Meal Plan' })).toBeEnabled();
  });

  it('returns to the list picker and removes the stored session', async () => {
    const fetchMock = serve();
    saveSession(sessionFor('list-1', 'Sunday shop', 'oat milk'));
    const view = render(
      <ShopApp planListId="list-1" onClearPlanList={async () => undefined} closeListRequest={null} />,
    );
    expect(screen.getByRole('heading', { level: 2, name: 'oat milk' })).toBeInTheDocument();
    await screen.findByText('Connected');
    await waitFor(() => expect(loadSession('list-1')?.fetchedAt).toBe('2026-11-08T00:00:00.000Z'));
    const listsBefore = fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/api/shopping-lists')).length;

    view.rerender(
      <ShopApp
        planListId="list-1"
        onClearPlanList={async () => undefined}
        closeListRequest={{ id: 'list-1', nonce: 1 }}
      />,
    );

    expect(await screen.findByText('Cleared “Sunday shop”.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Demo: 5 ingredients' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Other/ })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 2, name: 'oat milk' })).not.toBeInTheDocument();
    expect(loadSession('list-1')).toBeNull();
    expect(localStorage.getItem(LAST_LIST_KEY)).toBeNull();
    await waitFor(() => {
      const listsAfter = fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/api/shopping-lists')).length;
      expect(listsAfter).toBe(listsBefore + 1);
    });
  });

  it('leaves a different open list alone when another list is closed', async () => {
    serve();
    saveSession(sessionFor('list-2', 'Other', 'bread'));
    saveSession(sessionFor('list-1', 'Sunday shop', 'oat milk'));
    render(
      <ShopApp
        planListId="list-1"
        onClearPlanList={async () => undefined}
        closeListRequest={{ id: 'list-2', nonce: 1 }}
      />,
    );
    expect(await screen.findByRole('heading', { level: 2, name: 'oat milk' })).toBeInTheDocument();
    await waitFor(() => expect(loadSession('list-2')).toBeNull());
    expect(loadSession('list-1')?.listName).toBe('Sunday shop');
    expect(localStorage.getItem(LAST_LIST_KEY)).toBe('list-1');
    expect(screen.queryByText(/Cleared/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear list' })).toBeInTheDocument();
  });
});
