import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRecipeIndex } from '../../src/browse/useRecipeIndex.ts';

const chili = {
  id: '1',
  slug: 'chili',
  name: 'Chili',
  tags: [],
  tools: [],
  facets: [],
  foods: [],
  createdAt: '2026-01-01T00:00:00.000Z',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function indexBody(name = 'Chili', stale = false) {
  return { recipes: [{ ...chili, name }], fetchedAt: '2026-11-08T00:00:00.000Z', stale };
}

function Probe({ enabled }: { enabled: boolean }) {
  const state = useRecipeIndex(enabled);
  return (
    <div>
      <span data-testid="status">{state.status}</span>
      <span data-testid="count">{state.recipes.length}</span>
      <span data-testid="unauth">{String(state.unauthorized)}</span>
      <span data-testid="name">{state.bySlug.get('chili')?.name ?? ''}</span>
      <span data-testid="error">{state.error ?? ''}</span>
      <button type="button" onClick={() => void state.refresh()}>
        Refresh
      </button>
    </div>
  );
}

describe('useRecipeIndex', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('waits until enabled, then indexes recipes by slug', async () => {
    const fetchMock = vi.fn(async () => json(indexBody()));
    vi.stubGlobal('fetch', fetchMock);
    const view = render(<Probe enabled={false} />);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('status')).toHaveTextContent('idle');

    view.rerender(<Probe enabled />);
    expect(await screen.findByTestId('name')).toHaveTextContent('Chili');
    expect(screen.getByTestId('status')).toHaveTextContent('ready');
    expect(screen.getByTestId('unauth')).toHaveTextContent('false');
    expect(fetchMock).toHaveBeenCalled();
  });

  it('marks a 401 and keeps recipes when a later refresh fails', async () => {
    const user = userEvent.setup({ delay: null });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: 'unauthorized', message: 'Sign in again to load your Mealie lists.' }, 401)),
    );
    const denied = render(<Probe enabled />);
    expect(await screen.findByTestId('unauth')).toHaveTextContent('true');
    expect(screen.getByTestId('status')).toHaveTextContent('error');
    expect(screen.getByTestId('count')).toHaveTextContent('0');
    denied.unmount();

    let calls = 0;
    let release: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        calls += 1;
        if (calls === 1) return Promise.resolve(json(indexBody()));
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }),
    );
    render(<Probe enabled />);
    expect(await screen.findByTestId('name')).toHaveTextContent('Chili');
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(screen.getByTestId('status')).toHaveTextContent('ready');
    expect(screen.getByTestId('count')).toHaveTextContent('1');
    release?.(json({ error: 'mealie_unavailable', message: 'Mealie is unavailable right now.' }, 503));
    expect(await screen.findByTestId('error')).toHaveTextContent('Mealie is unavailable right now.');
    expect(screen.getByTestId('count')).toHaveTextContent('1');
    expect(screen.getByTestId('status')).toHaveTextContent('ready');
    expect(screen.getByTestId('name')).toHaveTextContent('Chili');
  });

  it('refreshes quietly when the tab returns after a minute', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    const fetchMock = vi.fn(async () => json(indexBody()));
    vi.stubGlobal('fetch', fetchMock);
    render(<Probe enabled />);
    expect(await screen.findByTestId('name')).toHaveTextContent('Chili');
    const firstCalls = fetchMock.mock.calls.length;

    document.dispatchEvent(new Event('visibilitychange'));
    expect(fetchMock).toHaveBeenCalledTimes(firstCalls);

    now += 60_001;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(fetchMock.mock.calls.length).toBeGreaterThan(firstCalls);
  });
});
