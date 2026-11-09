import { useEffect, useRef, useState } from 'react';
import type { ProductPick, Retailer, ShoppingItem, ShoppingItemsResponse, ShoppingListSummary } from '../shared/types.ts';
import {
  ClientError,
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
  isUnchanged,
  jumpTo,
  markAddedToCart,
  markFetched,
  markSearched,
  openSavedSession,
  previewMerge,
  retailerOf,
  setRetailer,
  setSearchOverride,
  showSummary,
  type BrowserSession,
  type SessionSource,
} from './lib/shoppingSession.ts';
import {
  forgetRetailer,
  loadRetailerPrefs,
  rememberedRetailer,
  rememberRetailer,
  saveRetailerPrefs,
  type RetailerPrefs,
} from './lib/retailerPrefs.ts';
import { getProductPicks, removeProductPick, saveProductPick } from './lib/productPicksApi.ts';
import { pickSaveKey } from './lib/productPicks.ts';
import { DEFAULT_RETAILER } from './lib/retailers.ts';
import { deleteSession, loadLastSession, loadSession, saveSession } from './lib/storage.ts';
import { loadNavMode, saveNavMode, type NavMode } from './lib/walmartNav.ts';
import { formatClockTime } from './lib/time.ts';
import { SessionBar } from './components/SessionBar.tsx';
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
      back: 'lists' | 'shop' | 'summary';
    }
  | { kind: 'shop' }
  | { kind: 'summary' };

/** Minimum gap between automatic change checks, so tab switches do not hammer Mealie. */
const AUTO_CHECK_INTERVAL_MS = 15_000;

function isListGone(error: unknown): boolean {
  return error instanceof ClientError && error.kind === 'list_not_found';
}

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

export type OpenListRequest = {
  id: string;
  name: string;
  nonce: number;
};

export type CloseListRequest = {
  id: string;
  nonce: number;
};

type ShopAppProps = {
  /** Bumped by the other tabs after they sign in, so the shop re-reads the session and lists. */
  signInNonce?: number;
  /** A list to open, e.g. the grocery list just built from the meal plan. */
  openListRequest?: OpenListRequest | null;
  /** Mealie list id linked to the current meal plan. */
  planListId?: string | null;
  /** Deletes that Mealie list and empties the meal plan. The parent then sends closeListRequest. */
  onClearPlanList?: () => Promise<void>;
  /** Drop the stored shopping session after the plan's list was deleted. */
  closeListRequest?: CloseListRequest | null;
  onAuthChange?: (signedIn: boolean) => void;
};

function sameListId(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function ShopApp({
  signInNonce = 0,
  openListRequest = null,
  planListId = null,
  onClearPlanList,
  closeListRequest = null,
  onAuthChange,
}: ShopAppProps = {}) {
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
  const [update, setUpdate] = useState<ShoppingItemsResponse | null>(null);
  const [listGone, setListGone] = useState(false);
  const [prefs, setPrefs] = useState<RetailerPrefs>(() => loadRetailerPrefs());
  const [picks, setPicks] = useState<ProductPick[]>([]);

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const lastCheckRef = useRef(0);
  const picksEpoch = useRef(0);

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

  function clearSyncNotices() {
    setUpdate(null);
    setListGone(false);
  }

  /** Quietly compares the open Mealie list with Mealie and offers the changes. Never applies them. */
  async function checkForChanges() {
    const current = sessionRef.current;
    const at = phaseRef.current.kind;
    if (!current || current.source !== 'mealie' || (at !== 'shop' && at !== 'summary')) return;
    if (Date.now() - lastCheckRef.current < AUTO_CHECK_INTERVAL_MS) return;
    lastCheckRef.current = Date.now();
    try {
      const fresh = await getListItems(current.listId);
      const latest = sessionRef.current;
      if (!latest || latest.listId !== fresh.listId) return;
      setListGone(false);
      if (isUnchanged(previewMerge(latest, fresh.items))) {
        commit(markFetched(latest, fresh.fetchedAt, fresh.items));
        setUpdate(null);
      } else {
        setUpdate(fresh);
      }
    } catch (error) {
      if (isListGone(error) && sessionRef.current?.listId === current.listId) setListGone(true);
    }
  }

  async function loadLists() {
    try {
      const data = await getShoppingLists();
      setLists(data.lists);
      setListError(null);
    } catch (error) {
      if (isUnauthorized(error)) setAuth('out');
      else setListError(explainError(error));
    }
  }

  useEffect(() => {
    const persist = () => {
      const current = sessionRef.current;
      if (current) saveSession(current);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') persist();
      else void checkForChanges();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', persist);
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const restoredPrefs = loadRetailerPrefs();
      prefsRef.current = restoredPrefs;
      setPrefs(restoredPrefs);
      const restored = loadLastSession();
      sessionRef.current = restored;
      setSession(restored);
      const next = screenFor(restored);
      phaseRef.current = next;
      setOverview(false);
      setPhase(next);
      void checkForChanges();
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
          return;
        }
        await checkForChanges();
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

  useEffect(() => {
    onAuthChange?.(auth === 'in');
  }, [auth, onAuthChange]);

  useEffect(() => {
    if (auth !== 'in') {
      setPicks((current) => (current.length === 0 ? current : []));
      return;
    }
    const epoch = picksEpoch.current + 1;
    picksEpoch.current = epoch;
    let cancelled = false;
    void (async () => {
      try {
        const data = await getProductPicks();
        if (cancelled || epoch !== picksEpoch.current) return;
        setPicks(data.picks);
      } catch {
        // Optional feature: keep the current list and do not surface an error.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [auth, signInNonce]);

  useEffect(() => {
    if (signInNonce === 0) return;
    let cancelled = false;
    void (async () => {
      try {
        const status = await getSessionStatus();
        if (cancelled) return;
        setAuth(status.authenticated ? 'in' : 'out');
        if (status.authenticated) await loadLists();
      } catch (error) {
        if (!cancelled) setListError(explainError(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [signInNonce]);

  const handledOpenRef = useRef(0);
  useEffect(() => {
    if (!openListRequest || openListRequest.nonce === handledOpenRef.current) return;
    handledOpenRef.current = openListRequest.nonce;
    setAuth('in');
    void onOpenList({ id: openListRequest.id, name: openListRequest.name });
  }, [openListRequest]);

  const handledCloseRef = useRef(0);
  useEffect(() => {
    if (!closeListRequest || closeListRequest.nonce === handledCloseRef.current) return;
    handledCloseRef.current = closeListRequest.nonce;
    const id = closeListRequest.id;
    deleteSession(id);
    const current = sessionRef.current;
    if (!current || !sameListId(current.listId, id)) return;
    if (current.listId !== id) deleteSession(current.listId);
    const listName = current.listName;
    sessionRef.current = null;
    setSession(null);
    setBanner(`Cleared “${listName}”.`);
    clearSyncNotices();
    move({ kind: 'lists' });
    if (auth === 'in') void loadLists();
  }, [closeListRequest]);

  function showPasscode() {
    setAuth('out');
    setLists([]);
    setBanner(null);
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
      setBanner(null);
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
      if (isUnchanged(previewMerge(saved, fresh.items))) {
        resumeSaved(markFetched(saved, fresh.fetchedAt, fresh.items));
        return;
      }
      move({ kind: 'merge', fresh, saved, source: 'demo', back: 'lists' });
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

  function resumeSaved(saved: BrowserSession) {
    const opened = openSavedSession(saved, now());
    commit(opened);
    setBanner(null);
    clearSyncNotices();
    move(opened.view === 'summary' ? { kind: 'summary' } : { kind: 'shop' });
  }

  function onResume() {
    const current = sessionRef.current;
    if (!current) return;
    resumeSaved(current);
    void checkForChanges();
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
      lastCheckRef.current = Date.now();
      if (saved) {
        if (isUnchanged(previewMerge(saved, fresh.items))) {
          resumeSaved(markFetched(saved, fresh.fetchedAt, fresh.items));
          return;
        }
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
      clearSyncNotices();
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
    const back = phaseRef.current.kind === 'summary' ? 'summary' : 'shop';
    setBusy('Loading list…');
    lastCheckRef.current = Date.now();
    try {
      const fresh = await getListItems(current.listId);
      const latest = sessionRef.current ?? current;
      clearSyncNotices();
      if (isUnchanged(previewMerge(latest, fresh.items))) {
        commit(markFetched(latest, fresh.fetchedAt, fresh.items));
        setBanner(`Up to date — ${fresh.items.length} items match Mealie.`);
        return;
      }
      setBanner(null);
      move({ kind: 'merge', fresh, saved: latest, source: 'mealie', back });
    } catch (error) {
      if (isUnauthorized(error)) {
        setLoginError(explainError(error));
        showPasscode();
        return;
      }
      if (isListGone(error)) {
        setBanner(null);
        setListGone(true);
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
    clearSyncNotices();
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
    clearSyncNotices();
    move(next.items.length === 0 ? { kind: 'summary' } : { kind: 'shop' });
  }

  function onCancelMerge() {
    const current = phaseRef.current;
    if (current.kind !== 'merge') return;
    move({ kind: current.back });
  }

  function onReviewUpdate() {
    const current = sessionRef.current;
    if (!current || !update || update.listId !== current.listId) return;
    const back = phaseRef.current.kind === 'summary' ? 'summary' : 'shop';
    move({ kind: 'merge', fresh: update, saved: current, source: 'mealie', back });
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

  function savePrefs(next: RetailerPrefs) {
    prefsRef.current = next;
    saveRetailerPrefs(next);
    setPrefs(next);
  }

  /** Trip-only choice. A choice that matches the remembered store is stored as "follow the preference". */
  function onRetailer(itemId: string, retailer: Retailer) {
    const current = sessionRef.current;
    const item = current?.items.find((entry) => entry.id === itemId);
    if (!current || !item) return;
    const fallback = rememberedRetailer(prefsRef.current, item) ?? DEFAULT_RETAILER;
    const next = setRetailer(current, itemId, retailer === fallback ? null : retailer, now());
    if (next !== current) commit(next);
  }

  function onRemember(itemId: string, remember: boolean) {
    const current = sessionRef.current;
    const item = current?.items.find((entry) => entry.id === itemId);
    if (!current || !item) return;
    const chosen = retailerOf(current, itemId, rememberedRetailer(prefsRef.current, item));
    const nextPrefs = remember
      ? rememberRetailer(prefsRef.current, item, chosen, now())
      : forgetRetailer(prefsRef.current, item);
    savePrefs(nextPrefs);
    const fallback = rememberedRetailer(nextPrefs, item) ?? DEFAULT_RETAILER;
    const next = setRetailer(current, itemId, chosen === fallback ? null : chosen, now());
    if (next !== current) commit(next);
  }

  function onSearch(itemId: string) {
    const current = sessionRef.current;
    if (!current) return;
    commit(markSearched(current, itemId, now()));
  }

  function replacePicks(next: ProductPick[]) {
    picksEpoch.current += 1;
    setPicks(next);
  }

  async function onSavePick(item: ShoppingItem, link: string, quantity: number): Promise<ProductPick> {
    const key = pickSaveKey(item);
    if (!key) throw new ClientError('bad_request', 'That request was not valid.', 400);
    const response = await saveProductPick({ key, itemName: item.name, link, quantity });
    replacePicks(response.picks);
    return response.pick;
  }

  async function onForgetPick(pick: ProductPick): Promise<void> {
    const response = await removeProductPick({ key: pick.key, retailer: pick.retailer });
    replacePicks(response.picks);
  }

  function onAddToCart(itemIds: readonly string[]) {
    const current = sessionRef.current;
    if (!current || itemIds.length === 0) return;
    const next = markAddedToCart(current, itemIds, now());
    commit(next);
    const count = itemIds.length;
    const noun = count === 1 ? 'item' : 'items';
    setBanner(
      `Sent ${count} ${noun} to your Walmart cart and marked them Got it. Check the cart for anything Walmart couldn't add.`,
    );
    setOverview(false);
    move(next.view === 'summary' ? { kind: 'summary' } : { kind: 'shop' });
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

  function clearPlanList(): Promise<void> {
    if (!onClearPlanList) return Promise.resolve();
    return onClearPlanList().catch((error: unknown) => {
      setBanner(explainError(error));
      throw error;
    });
  }

  function onBackToLists() {
    const current = sessionRef.current;
    if (current) commit(backToLists(current, now()));
    setBanner(null);
    clearSyncNotices();
    move({ kind: 'lists' });
    if (auth === 'in') void loadLists();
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
        prefs={prefs}
        picks={picks}
        busy={busy !== null}
        overview={overview}
        onPhrase={onPhrase}
        onResetPhrase={onResetPhrase}
        onRetailer={onRetailer}
        onRemember={onRemember}
        onSearch={onSearch}
        onSavePick={onSavePick}
        onForgetPick={onForgetPick}
        onAddToCart={onAddToCart}
        onGotIt={() => onMark('got-it')}
        onSkip={() => onMark('skipped')}
        onBack={onBackItem}
        onJump={onJump}
        onSummary={onSummary}
        onOpenOverview={() => setOverview(true)}
        onCloseOverview={() => setOverview(false)}
        navMode={navMode}
        onNavMode={onNavMode}
      />
    ) : (
      <SummaryPage
        session={session}
        prefs={prefs}
        picks={picks}
        navMode={navMode}
        onReview={onReview}
        onFinishPending={onFinishPending}
        onNewSession={onNewSession}
        onAddToCart={onAddToCart}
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
        {(phase.kind === 'shop' || phase.kind === 'summary') && session ? (
          <SessionBar
            session={session}
            busy={busy !== null}
            hasUpdate={update !== null && update.listId === session.listId}
            listGone={listGone}
            onRefresh={() => void onRefresh()}
            onReviewUpdate={onReviewUpdate}
            onChangeList={onBackToLists}
            planListId={planListId}
            onClearPlanList={onClearPlanList ? clearPlanList : undefined}
          />
        ) : null}
        {banner && phase.kind !== 'merge' ? (
          <p className="banner" role="status">{banner}</p>
        ) : null}
        {body}
      </main>
    </div>
  );
}
