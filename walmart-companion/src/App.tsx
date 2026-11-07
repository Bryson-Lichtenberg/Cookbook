import { useEffect, useRef, useState } from 'react';
import type { ShoppingItemsResponse, ShoppingListSummary } from '../shared/types.ts';
import {
  explainError,
  getListItems,
  getSessionStatus,
  getShoppingLists,
  isOffline,
  isUnauthorized,
  login,
  logout,
} from './lib/api.ts';
import { DEMO_LIST_ID, demoItemsResponse } from './lib/demoItems.ts';
import {
  activeItem,
  applyMerge,
  applyStatus,
  backToLists,
  clearSearchOverride,
  createSession,
  enterReview,
  finishPending,
  goBack,
  jumpTo,
  markSearched,
  openSavedSession,
  setSearchOverride,
  showSummary,
  type BrowserSession,
  type SessionSource,
} from './lib/shoppingSession.ts';
import { loadLastSession, loadSession, saveSession } from './lib/storage.ts';
import { loadNavMode, saveNavMode, type NavMode } from './lib/walmartNav.ts';
import { formatClockTime } from './lib/time.ts';
import { ListPickerPage } from './pages/ListPickerPage.tsx';
import { MergePage } from './pages/MergePage.tsx';
import { ShopPage } from './pages/ShopPage.tsx';
import { SummaryPage } from './pages/SummaryPage.tsx';

type ConnectionState = 'checking' | 'in' | 'out' | 'unreachable';

type Phase =
  | { kind: 'lists' }
  | {
      kind: 'merge';
      fresh: ShoppingItemsResponse;
      saved: BrowserSession;
      source: SessionSource;
      back: 'lists' | 'shop';
    }
  | { kind: 'shop' }
  | { kind: 'summary' };

function screenFor(session: BrowserSession | null): Phase {
  if (!session) return { kind: 'lists' };
  if (session.view === 'summary') return { kind: 'summary' };
  if (session.view === 'shop' || session.view === 'review') return { kind: 'shop' };
  return { kind: 'lists' };
}

function connectionLabel(state: ConnectionState): string {
  if (state === 'checking') return 'Checking connection…';
  if (state === 'in') return 'Connected';
  if (state === 'out') return 'Not signed in';
  return 'Companion unreachable';
}

function now(): string {
  return new Date().toISOString();
}

export function App() {
  const [session, setSession] = useState<BrowserSession | null>(() => loadLastSession());
  const [phase, setPhase] = useState<Phase>(() => screenFor(loadLastSession()));
  const [auth, setAuth] = useState<ConnectionState>('checking');
  const [lists, setLists] = useState<ShoppingListSummary[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [overview, setOverview] = useState(false);
  const [navMode, setNavMode] = useState<NavMode>(() => loadNavMode());

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  function commit(next: BrowserSession) {
    sessionRef.current = next;
    saveSession(next);
    setSession(next);
  }

  function move(next: Phase) {
    phaseRef.current = next;
    if (next.kind !== 'shop') setOverview(false);
    setPhase(next);
  }

  useEffect(() => {
    const persist = () => {
      const current = sessionRef.current;
      if (current) saveSession(current);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') persist();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', persist);
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const restored = loadLastSession();
      sessionRef.current = restored;
      setSession(restored);
      const next = screenFor(restored);
      phaseRef.current = next;
      setOverview(false);
      setPhase(next);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', persist);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const status = await getSessionStatus();
        if (cancelled) return;
        setAuth(status.authenticated ? 'in' : 'out');
        if (!status.authenticated) return;
        try {
          const data = await getShoppingLists();
          if (cancelled) return;
          setLists(data.lists);
        } catch (error) {
          if (cancelled) return;
          if (isUnauthorized(error)) setAuth('out');
          else setListError(explainError(error));
        }
      } catch (error) {
        if (cancelled) return;
        setAuth('unreachable');
        setListError(explainError(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function showPasscode() {
    setAuth('out');
    setLists([]);
    const current = sessionRef.current;
    if (current && current.view !== 'lists') commit(backToLists(current, now()));
    move({ kind: 'lists' });
  }

  async function onLogin(passcode: string) {
    setLoginError(null);
    setBusy('Signing in…');
    try {
      await login(passcode);
      setAuth('in');
      setBusy('Loading lists…');
      const data = await getShoppingLists();
      setLists(data.lists);
      setListError(null);
    } catch (error) {
      if (isUnauthorized(error)) setAuth('out');
      setLoginError(explainError(error));
    } finally {
      setBusy(null);
    }
  }

  async function onLogout() {
    setBusy('Signing out…');
    try {
      await logout();
      setAuth('out');
      setLists([]);
      move({ kind: 'lists' });
    } catch (error) {
      setListError(explainError(error));
    } finally {
      setBusy(null);
    }
  }

  function onDemo() {
    const fresh = demoItemsResponse(now());
    const saved = loadSession(DEMO_LIST_ID);
    if (saved) {
      const back = phaseRef.current.kind === 'shop' ? 'shop' : 'lists';
      move({ kind: 'merge', fresh, saved, source: 'demo', back });
      return;
    }
    const next = createSession({
      listId: fresh.listId,
      listName: fresh.listName,
      source: 'demo',
      items: fresh.items,
      fetchedAt: fresh.fetchedAt,
    });
    commit(next);
    setBanner(null);
    setListError(null);
    move({ kind: 'shop' });
  }

  function onResume() {
    const current = sessionRef.current;
    if (!current) return;
    const opened = openSavedSession(current, now());
    commit(opened);
    setBanner(null);
    move(opened.view === 'summary' ? { kind: 'summary' } : { kind: 'shop' });
  }

  function continueOffline(saved: BrowserSession) {
    const opened = saved.view === 'shop' || saved.view === 'review' || saved.view === 'summary'
      ? saved
      : openSavedSession(saved, now());
    commit(opened);
    setBanner(`Mealie offline — using saved list from ${formatClockTime(saved.fetchedAt)}`);
    move(opened.view === 'summary' ? { kind: 'summary' } : { kind: 'shop' });
  }

  async function onOpenList(list: ShoppingListSummary) {
    setListError(null);
    setBusy('Loading list…');
    try {
      const fresh = await getListItems(list.id);
      const saved = loadSession(fresh.listId);
      if (!saved && fresh.items.length === 0) {
        setListError('This list has no items.');
        return;
      }
      if (saved) {
        move({ kind: 'merge', fresh, saved, source: 'mealie', back: 'lists' });
        return;
      }
      const next = createSession({
        listId: fresh.listId,
        listName: fresh.listName,
        source: 'mealie',
        items: fresh.items,
        fetchedAt: fresh.fetchedAt,
      });
      commit(next);
      setBanner(null);
      move({ kind: 'shop' });
    } catch (error) {
      if (isUnauthorized(error)) {
        setLoginError(explainError(error));
        showPasscode();
        return;
      }
      const saved = loadSession(list.id);
      if (saved && isOffline(error)) {
        continueOffline(saved);
        return;
      }
      setListError(explainError(error));
    } finally {
      setBusy(null);
    }
  }

  async function onRefresh() {
    const current = sessionRef.current;
    if (!current || current.source !== 'mealie') return;
    setBusy('Loading list…');
    try {
      const fresh = await getListItems(current.listId);
      move({ kind: 'merge', fresh, saved: current, source: 'mealie', back: 'shop' });
    } catch (error) {
      if (isUnauthorized(error)) {
        setLoginError(explainError(error));
        showPasscode();
        return;
      }
      if (isOffline(error)) {
        setBanner(`Mealie offline — using saved list from ${formatClockTime(current.fetchedAt)}`);
        return;
      }
      setBanner(explainError(error));
    } finally {
      setBusy(null);
    }
  }

  function onResumeUpdates() {
    const current = phaseRef.current;
    if (current.kind !== 'merge') return;
    const next = applyMerge(current.saved, current.fresh, now());
    commit(next);
    setBanner(null);
    move(next.view === 'summary' ? { kind: 'summary' } : { kind: 'shop' });
  }

  function onStartFresh() {
    const current = phaseRef.current;
    if (current.kind !== 'merge') return;
    const next = createSession({
      listId: current.fresh.listId,
      listName: current.fresh.listName,
      source: current.source,
      items: current.fresh.items,
      fetchedAt: current.fresh.fetchedAt,
    });
    commit(next);
    setBanner(null);
    move(next.items.length === 0 ? { kind: 'summary' } : { kind: 'shop' });
  }

  function onCancelMerge() {
    const current = phaseRef.current;
    if (current.kind !== 'merge') return;
    move(current.back === 'shop' ? { kind: 'shop' } : { kind: 'lists' });
  }

  function onMark(status: 'got-it' | 'skipped') {
    const current = sessionRef.current;
    const item = current ? activeItem(current) : null;
    if (!current || !item) return;
    const next = applyStatus(current, item.id, status, now());
    commit(next);
    setOverview(false);
    move(next.view === 'summary' ? { kind: 'summary' } : { kind: 'shop' });
  }

  function onBackItem() {
    const current = sessionRef.current;
    if (!current) return;
    const next = goBack(current, now());
    if (next === current) return;
    commit(next);
  }

  function onJump(itemId: string) {
    const current = sessionRef.current;
    if (!current) return;
    commit(jumpTo(current, itemId, now()));
    setOverview(false);
    move({ kind: 'shop' });
  }

  function onPhrase(itemId: string, value: string) {
    const current = sessionRef.current;
    if (!current) return;
    commit(setSearchOverride(current, itemId, value, now()));
  }

  function onResetPhrase(itemId: string) {
    const current = sessionRef.current;
    if (!current) return;
    const next = clearSearchOverride(current, itemId, now());
    if (next === current) return;
    commit(next);
  }

  function onSearch(itemId: string) {
    const current = sessionRef.current;
    if (!current) return;
    commit(markSearched(current, itemId, now()));
  }

  function onSummary() {
    const current = sessionRef.current;
    if (!current) return;
    commit(showSummary(current, now()));
    move({ kind: 'summary' });
  }

  function onReview() {
    const current = sessionRef.current;
    if (!current) return;
    const next = enterReview(current, now());
    if (!next) return;
    commit(next);
    move({ kind: 'shop' });
  }

  function onFinishPending() {
    const current = sessionRef.current;
    if (!current) return;
    const next = finishPending(current, now());
    commit(next);
    move(next.view === 'summary' ? { kind: 'summary' } : { kind: 'shop' });
  }

  function onNewSession() {
    const current = sessionRef.current;
    if (!current) return;
    const next = createSession({
      listId: current.listId,
      listName: current.listName,
      source: current.source,
      items: current.items,
      fetchedAt: current.fetchedAt,
    });
    commit(next);
    setBanner(null);
    move(next.items.length === 0 ? { kind: 'summary' } : { kind: 'shop' });
  }

  function onNavMode(mode: NavMode) {
    setNavMode(mode);
    saveNavMode(mode);
  }

  function onBackToLists() {
    const current = sessionRef.current;
    if (!current) {
      move({ kind: 'lists' });
      return;
    }
    commit(backToLists(current, now()));
    move({ kind: 'lists' });
  }

  let body = null;
  if (phase.kind === 'merge') {
    body = (
      <MergePage
        saved={phase.saved}
        fresh={phase.fresh}
        onResume={onResumeUpdates}
        onFresh={onStartFresh}
        onCancel={onCancelMerge}
      />
    );
  } else if ((phase.kind === 'shop' || phase.kind === 'summary') && session) {
    body = phase.kind === 'shop' ? (
      <ShopPage
        session={session}
        busy={busy !== null}
        overview={overview}
        onPhrase={onPhrase}
        onResetPhrase={onResetPhrase}
        onSearch={onSearch}
        onGotIt={() => onMark('got-it')}
        onSkip={() => onMark('skipped')}
        onBack={onBackItem}
        onJump={onJump}
        onSummary={onSummary}
        onRefresh={() => void onRefresh()}
        onOpenOverview={() => setOverview(true)}
        onCloseOverview={() => setOverview(false)}
        navMode={navMode}
        onNavMode={onNavMode}
      />
    ) : (
      <SummaryPage
        session={session}
        navMode={navMode}
        onReview={onReview}
        onFinishPending={onFinishPending}
        onNewSession={onNewSession}
        onBackToLists={onBackToLists}
      />
    );
  } else {
    body = (
      <ListPickerPage
        showLogin={auth === 'out'}
        showLogout={auth === 'in'}
        lists={auth === 'in' ? lists : []}
        listError={listError}
        busy={busy}
        loginError={loginError}
        resume={session}
        onLogin={(passcode) => void onLogin(passcode)}
        onLogout={() => void onLogout()}
        onOpenList={(list) => void onOpenList(list)}
        onDemo={onDemo}
        onResume={onResume}
        navMode={navMode}
        onNavMode={onNavMode}
      />
    );
  }

  const shopping = phase.kind === 'shop';

  return (
    <div className={shopping ? 'shell shell-shop' : 'shell'}>
      <header className={shopping ? 'top top-compact' : 'top'}>
        <h1>Walmart Shopping</h1>
        <p className="connection" role="status">{connectionLabel(auth)}</p>
      </header>
      <main className="main">
        {banner && phase.kind !== 'lists' && phase.kind !== 'merge' ? (
          <p className="banner" role="status">{banner}</p>
        ) : null}
        {body}
      </main>
    </div>
  );
}
