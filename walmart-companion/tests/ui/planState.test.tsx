import { act, renderHook, waitFor } from '@testing-library/react';
import type { GroceryListLink, GroceryListResponse, MealPlanEntry, MealPlanResponse, ResetPlanResponse } from '../../shared/types.ts';
import { useMealPlan } from '../../src/plan/useMealPlan.ts';

function entry(recipeId: string, scale: number): MealPlanEntry {
  return { recipeId, scale, addedAt: '2026-11-01T00:00:00.000Z' };
}

function planResponse(
  entries: MealPlanEntry[],
  groceryStatus: MealPlanResponse['groceryStatus'] = 'none',
  groceryList?: GroceryListLink,
): MealPlanResponse {
  return {
    plan: {
      id: 'plan-1',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-08T00:00:00.000Z',
      entries,
      ...(groceryList ? { groceryList } : {}),
    },
    groceryStatus,
    archivedPlans: 1,
  };
}

const LINK: GroceryListLink = {
  listId: 'list-1',
  listName: 'Sunday shop',
  createdAt: '2026-11-08T00:00:00.000Z',
  updatedAt: '2026-11-08T00:00:00.000Z',
  entries: [
    { recipeId: 'a', scale: 1 },
    { recipeId: 'b', scale: 1 },
  ],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('useMealPlan', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stays idle until enabled, then loads', async () => {
    const fetchMock = vi.fn(async () => json(planResponse([entry('a', 1)])));
    vi.stubGlobal('fetch', fetchMock);
    const { result, rerender } = renderHook(({ on }) => useMealPlan(on), { initialProps: { on: false } });
    expect(result.current.status).toBe('idle');
    expect(fetchMock).not.toHaveBeenCalled();
    rerender({ on: true });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.count).toBe(1);
    expect(result.current.selectedIds.has('a')).toBe(true);
    expect(result.current.scaleOf('a')).toBe(1);
    expect(result.current.unauthorized).toBe(false);
  });

  it('marks the plan unauthorized when the load is rejected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: 'unauthorized', message: 'Sign in again to load your Mealie lists.' }, 401)),
    );
    const { result } = renderHook(() => useMealPlan(true));
    await waitFor(() => expect(result.current.unauthorized).toBe(true));
    expect(result.current.status).toBe('error');
    expect(result.current.error).toMatch(/Sign in again/);
  });

  it('toggles optimistically, keeps later taps ahead of earlier responses, and then adopts the server plan', async () => {
    const patches: ReturnType<typeof deferred<Response>>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') return json(planResponse([entry('a', 1), entry('b', 1)], 'current', LINK));
        if (method === 'PATCH') {
          const pending = deferred<Response>();
          patches.push(pending);
          return pending.promise;
        }
        if (method === 'DELETE') return json(planResponse([entry('b', 1)], 'outdated', LINK));
        throw new Error(`unexpected ${method}`);
      }),
    );
    const { result } = renderHook(() => useMealPlan(true));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    act(() => {
      result.current.setScale('a', 2);
      result.current.setScale('a', 3);
    });
    expect(result.current.scaleOf('a')).toBe(3);
    expect(result.current.groceryStatus).toBe('outdated');
    await waitFor(() => expect(patches).toHaveLength(1));

    await act(async () => {
      patches[0]?.resolve(json(planResponse([entry('a', 2), entry('b', 1)], 'outdated', LINK)));
    });
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(result.current.scaleOf('a')).toBe(3);

    await act(async () => {
      patches[1]?.resolve(json(planResponse([entry('a', 3), entry('b', 1)], 'outdated', LINK)));
    });
    await waitFor(() => expect(result.current.plan?.entries[0]?.scale).toBe(3));
    expect(result.current.groceryStatus).toBe('outdated');

    act(() => result.current.toggle('a'));
    expect(result.current.selectedIds.has('a')).toBe(false);
    await waitFor(() => expect(result.current.plan?.entries.map((item) => item.recipeId)).toEqual(['b']));
  });

  it('recomputes grocery status locally, including a reorder that does not change it', async () => {
    const patch = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') return json(planResponse([entry('a', 1), entry('b', 1)], 'current', LINK));
        if (method === 'PUT') return json(planResponse([entry('b', 1), entry('a', 1)], 'current', LINK));
        if (method === 'PATCH') return patch.promise;
        throw new Error(`unexpected ${method}`);
      }),
    );
    const { result } = renderHook(() => useMealPlan(true));
    await waitFor(() => expect(result.current.groceryStatus).toBe('current'));

    act(() => result.current.move('a', 1));
    expect(result.current.plan?.entries.map((item) => item.recipeId)).toEqual(['b', 'a']);
    expect(result.current.groceryStatus).toBe('current');

    act(() => result.current.setScale('b', 2));
    expect(result.current.groceryStatus).toBe('outdated');
    expect(result.current.scaleOf('b')).toBe(2);

    const restored = planResponse(
      [entry('b', 1), entry('a', 1)],
      'current',
      LINK,
    );
    await act(async () => {
      patch.resolve(json(restored));
    });
    await waitFor(() => expect(result.current.groceryStatus).toBe('current'));
  });

  it('re-adds a meal at a given position and then saves that order', async () => {
    const sent: { method: string; body: unknown }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') return json(planResponse([entry('a', 1), entry('c', 1)]));
        sent.push({ method, body: init?.body ? JSON.parse(String(init.body)) : null });
        if (method === 'POST') return json(planResponse([entry('a', 1), entry('c', 1), entry('b', 2)]));
        if (method === 'PUT') return json(planResponse([entry('a', 1), entry('b', 2), entry('c', 1)]));
        throw new Error(`unexpected ${method}`);
      }),
    );
    const { result } = renderHook(() => useMealPlan(true));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    act(() => result.current.add('b', 2, 1));
    expect(result.current.plan?.entries.map((item) => item.recipeId)).toEqual(['a', 'b', 'c']);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map((call) => call.method)).toEqual(['POST', 'PUT']);
    expect(sent[1]?.body).toEqual({ recipeIds: ['a', 'b', 'c'] });
    await waitFor(() => expect(result.current.plan?.entries.map((item) => item.recipeId)).toEqual(['a', 'b', 'c']));
    expect(result.current.scaleOf('b')).toBe(2);
  });

  it('ignores a plan read that was sent before a change was saved', async () => {
    const reads: ReturnType<typeof deferred<Response>>[] = [];
    let first = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          if (first) {
            first = false;
            return json(planResponse([entry('a', 1)]));
          }
          const pending = deferred<Response>();
          reads.push(pending);
          return pending.promise;
        }
        if (method === 'POST') return json(planResponse([entry('a', 1), entry('b', 1)]));
        throw new Error(`unexpected ${method}`);
      }),
    );
    const { result } = renderHook(() => useMealPlan(true));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(reads).toHaveLength(1));
    act(() => result.current.add('b'));
    await waitFor(() => expect(result.current.plan?.entries.map((item) => item.recipeId)).toEqual(['a', 'b']));

    await act(async () => {
      reads[0]?.resolve(json(planResponse([entry('a', 1)])));
    });
    expect(result.current.plan?.entries.map((item) => item.recipeId)).toEqual(['a', 'b']);
  });

  it('re-fetches and sets an error when a mutation fails', async () => {
    const failed = deferred<Response>();
    let gets = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          gets += 1;
          return json(planResponse([entry('a', 1)]));
        }
        return failed.promise;
      }),
    );
    const { result } = renderHook(() => useMealPlan(true));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    act(() => result.current.remove('a'));
    expect(result.current.count).toBe(0);

    await act(async () => {
      failed.resolve(json({ error: 'internal_error', message: 'nope' }, 500));
    });
    await waitFor(() => expect(result.current.error).toMatch(/unexpected error/));
    expect(gets).toBe(2);
    expect(result.current.count).toBe(1);
    expect(result.current.plan?.entries[0]?.recipeId).toBe('a');

    act(() => result.current.dismissError());
    expect(result.current.error).toBeNull();
  });

  it('sends one grocery request when build is called twice', async () => {
    const hold = deferred<Response>();
    let groceryCalls = 0;
    let mode = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (String(_input).endsWith('/grocery-list')) {
          groceryCalls += 1;
          mode = String(init?.body);
          return hold.promise;
        }
        return json(planResponse([entry('a', 1)]));
      }),
    );
    const { result } = renderHook(() => useMealPlan(true));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    let first: Promise<GroceryListResponse> | undefined;
    let second: Promise<GroceryListResponse> | undefined;
    act(() => {
      first = result.current.build('create');
      second = result.current.build('update');
    });
    expect(second).toBe(first);
    await waitFor(() => expect(groceryCalls).toBe(1));
    expect(mode).toBe(JSON.stringify({ mode: 'create' }));

    const built: GroceryListResponse = {
      ...planResponse([entry('a', 1)], 'current', { ...LINK, entries: [{ recipeId: 'a', scale: 1 }] }),
      list: { id: 'list-1', name: 'Sunday shop' },
      action: 'unchanged',
    };
    await act(async () => {
      hold.resolve(json(built));
      await first;
    });
    expect(groceryCalls).toBe(1);
    expect(result.current.groceryStatus).toBe('current');
    await expect(second).resolves.toMatchObject({ action: 'unchanged', list: { id: 'list-1', name: 'Sunday shop' } });
  });

  it('rejects a failed build and leaves the mutation error empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/grocery-list')) {
          return json({ error: 'grocery_list_gone', message: 'The grocery list for this plan was deleted in Mealie.' }, 404);
        }
        return json(planResponse([entry('a', 1)], 'outdated', LINK));
      }),
    );
    const { result } = renderHook(() => useMealPlan(true));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await expect(result.current.build('update')).rejects.toMatchObject({ kind: 'grocery_list_gone' });
    expect(result.current.error).toBeNull();
    expect(result.current.count).toBe(1);
  });

  it('re-reads a visible plan when nothing is in flight', async () => {
    let gets = 0;
    const patch = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          gets += 1;
          return json(planResponse([entry('a', gets === 1 ? 1 : 4)]));
        }
        return patch.promise;
      }),
    );
    const { result } = renderHook(() => useMealPlan(true));
    await waitFor(() => expect(result.current.scaleOf('a')).toBe(1));

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(gets).toBe(1);

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(gets).toBe(2));
    await waitFor(() => expect(result.current.scaleOf('a')).toBe(4));

    act(() => result.current.setScale('a', 2));
    const midFlight = gets;
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(gets).toBe(midFlight);
    patch.resolve(json(planResponse([entry('a', 2)])));
  });

  it('sends one reset, with deleteGroceryList only when asked', async () => {
    const hold = deferred<Response>();
    const calls: { url: string; body: string | null; contentType: string | null }[] = [];
    let resets = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') return json(planResponse([entry('a', 1)], 'current', LINK));
        resets += 1;
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(input),
          body: typeof init?.body === 'string' ? init.body : null,
          contentType: headers.get('Content-Type'),
        });
        if (resets === 1) return hold.promise;
        return json(planResponse([]));
      }),
    );
    const { result } = renderHook(() => useMealPlan(true));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    let first: Promise<ResetPlanResponse> | undefined;
    let second: Promise<ResetPlanResponse> | undefined;
    act(() => {
      first = result.current.reset({ deleteGroceryList: true });
      second = result.current.reset();
    });
    expect(second).toBe(first);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      url: '/api/meal-plan/reset',
      body: JSON.stringify({ deleteGroceryList: true }),
      contentType: 'application/json',
    });
    expect(result.current.count).toBe(1);

    const cleared: ResetPlanResponse = {
      ...planResponse([]),
      deletedList: { id: 'list-1', name: 'Sunday shop' },
    };
    await act(async () => {
      hold.resolve(json(cleared));
      await first;
    });
    expect(resets).toBe(1);
    expect(result.current.count).toBe(0);
    expect(result.current.plan?.groceryList).toBeUndefined();
    await expect(second).resolves.toMatchObject({ deletedList: { id: 'list-1', name: 'Sunday shop' } });

    let kept: Promise<ResetPlanResponse> | undefined;
    act(() => {
      kept = result.current.reset();
    });
    await act(async () => {
      await kept;
    });
    expect(resets).toBe(2);
    expect(calls[1]).toEqual({ url: '/api/meal-plan/reset', body: null, contentType: null });
  });

  it('leaves the plan in place when reset fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'POST') {
          return json({ error: 'mealie_unavailable', message: 'Mealie is unavailable right now.' }, 503);
        }
        return json(planResponse([entry('a', 1)], 'current', LINK));
      }),
    );
    const { result } = renderHook(() => useMealPlan(true));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await expect(result.current.reset({ deleteGroceryList: true })).rejects.toMatchObject({ kind: 'mealie_unavailable' });
    expect(result.current.count).toBe(1);
    expect(result.current.plan?.groceryList?.listId).toBe('list-1');
    expect(result.current.error).toBeNull();
  });
});
