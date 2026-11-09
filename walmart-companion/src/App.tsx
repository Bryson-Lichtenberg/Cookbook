import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RecipeSummary } from '../shared/types.ts';
import { BrowsePage } from './browse/BrowsePage.tsx';
import { PlanCta } from './browse/PlanCta.tsx';
import { RecipeDetail } from './browse/RecipeDetail.tsx';
import { useRecipeIndex } from './browse/useRecipeIndex.ts';
import { BottomNav } from './components/BottomNav.tsx';
import { PasscodeForm } from './components/PasscodeForm.tsx';
import { explainError, login } from './lib/api.ts';
import { initialRoute, parseRoute, routeHash, saveLastTab, type Route, type Tab } from './lib/routes.ts';
import { MealPlanPage } from './plan/MealPlanPage.tsx';
import { useMealPlan } from './plan/useMealPlan.ts';
import { ShopApp, type CloseListRequest, type OpenListRequest } from './ShopApp.tsx';

export function App() {
  const [route, setRoute] = useState<Route>(() => initialRoute(window.location.hash));
  const [visited, setVisited] = useState<ReadonlySet<Tab>>(() => new Set([route.tab]));
  const [signedIn, setSignedIn] = useState(false);
  const [signInNonce, setSignInNonce] = useState(0);
  const [openListRequest, setOpenListRequest] = useState<OpenListRequest | null>(null);
  const [closeListRequest, setCloseListRequest] = useState<CloseListRequest | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const routeRef = useRef(route);
  const scrollRef = useRef<Record<Tab, number>>({ browse: 0, plan: 0, shop: 0 });
  const overlayPushedRef = useRef(false);

  const wantsRecipes = signedIn || visited.has('browse') || visited.has('plan');
  const index = useRecipeIndex(wantsRecipes);
  const mealPlan = useMealPlan(wantsRecipes);
  const needsSignIn = index.unauthorized || mealPlan.unauthorized;

  function apply(next: Route) {
    const current = routeRef.current;
    if (next.tab !== current.tab) scrollRef.current[current.tab] = window.scrollY;
    routeRef.current = next;
    setRoute(next);
    setVisited((seen) => (seen.has(next.tab) ? seen : new Set([...seen, next.tab])));
    saveLastTab(next.tab);
  }

  function navigate(next: Route, mode: 'push' | 'replace' = 'push') {
    const hash = routeHash(next);
    if (mode === 'push') window.history.pushState(null, '', hash);
    else window.history.replaceState(null, '', hash);
    apply(next);
  }

  useEffect(() => {
    if (window.location.hash !== routeHash(routeRef.current)) {
      window.history.replaceState(null, '', routeHash(routeRef.current));
    }
    const onPop = () => {
      const next = parseRoute(window.location.hash) ?? { tab: routeRef.current.tab, recipe: null };
      if (!next.recipe) overlayPushedRef.current = false;
      apply(next);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useLayoutEffect(() => {
    window.scrollTo(0, scrollRef.current[route.tab]);
  }, [route.tab]);

  useEffect(() => {
    const root = document.documentElement;
    if (route.recipe) root.classList.add('overlay-open');
    else root.classList.remove('overlay-open');
  }, [route.recipe]);

  useEffect(() => {
    if (!signedIn) return;
    if (index.unauthorized) void index.refresh().catch(() => undefined);
    if (mealPlan.unauthorized) void mealPlan.refresh().catch(() => undefined);
  }, [signedIn]);

  const onAuthChange = useCallback((value: boolean) => setSignedIn(value), []);

  function selectTab(tab: Tab) {
    if (tab === routeRef.current.tab && !routeRef.current.recipe) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    overlayPushedRef.current = false;
    navigate({ tab, recipe: null });
  }

  function openRecipe(recipe: RecipeSummary) {
    const tab = routeRef.current.tab === 'plan' ? 'plan' : 'browse';
    overlayPushedRef.current = true;
    navigate({ tab, recipe: recipe.slug });
  }

  function closeRecipe() {
    if (overlayPushedRef.current) {
      window.history.back();
      return;
    }
    navigate({ tab: routeRef.current.tab, recipe: null }, 'replace');
  }

  function toggleRecipe(recipe: RecipeSummary) {
    mealPlan.toggle(recipe.id);
  }

  function shopList(list: { id: string; name: string }) {
    setOpenListRequest({ id: list.id, name: list.name, nonce: Date.now() });
    overlayPushedRef.current = false;
    navigate({ tab: 'shop', recipe: null });
  }

  function listDeleted(listId: string) {
    setCloseListRequest({ id: listId, nonce: Date.now() });
  }

  async function clearPlanList() {
    const response = await mealPlan.reset({ deleteGroceryList: true });
    if (response.deletedList) listDeleted(response.deletedList.id);
  }

  async function onLogin(passcode: string) {
    setLoginBusy(true);
    setLoginError(null);
    try {
      await login(passcode);
      setSignInNonce((value) => value + 1);
      await Promise.all([index.refresh(), mealPlan.refresh().catch(() => undefined)]);
    } catch (error) {
      setLoginError(explainError(error));
    } finally {
      setLoginBusy(false);
    }
  }

  const signIn = (
    <div className="tab-signin">
      <h2>Sign in to see your recipes</h2>
      <PasscodeForm busy={loginBusy} error={loginError} onSubmit={(passcode) => void onLogin(passcode)} />
    </div>
  );

  const detailSummary = route.recipe ? index.bySlug.get(route.recipe) : undefined;

  return (
    <div className="app">
      <section className="tab-panel" hidden={route.tab !== 'browse'} aria-label="Browse">
        {visited.has('browse') ? (
          needsSignIn ? signIn : (
            <BrowsePage
              index={index}
              selectedIds={mealPlan.selectedIds}
              onToggle={toggleRecipe}
              onOpenRecipe={openRecipe}
            />
          )
        ) : null}
      </section>
      <section className="tab-panel" hidden={route.tab !== 'plan'} aria-label="Meal Plan">
        {visited.has('plan') ? (
          needsSignIn ? signIn : (
            <MealPlanPage
              mealPlan={mealPlan}
              recipesById={index.byId}
              recipesLoading={index.status === 'loading' || index.status === 'idle'}
              onOpenRecipe={openRecipe}
              onBrowse={() => selectTab('browse')}
              onShopList={shopList}
              onListDeleted={listDeleted}
            />
          )
        ) : null}
      </section>
      <section className="tab-panel tab-panel-shop" hidden={route.tab !== 'shop'} aria-label="Shop">
        <ShopApp
          signInNonce={signInNonce}
          openListRequest={openListRequest}
          onAuthChange={onAuthChange}
          planListId={mealPlan.plan?.groceryList?.listId ?? null}
          onClearPlanList={clearPlanList}
          closeListRequest={closeListRequest}
        />
      </section>
      {route.recipe && route.tab !== 'shop' ? (
        <RecipeDetail
          key={route.recipe}
          slug={route.recipe}
          summary={detailSummary}
          inPlan={detailSummary ? mealPlan.selectedIds.has(detailSummary.id) : false}
          scale={detailSummary ? mealPlan.scaleOf(detailSummary.id) : null}
          onToggle={toggleRecipe}
          onClose={closeRecipe}
        />
      ) : null}
      {route.tab === 'browse' && !route.recipe && !needsSignIn ? (
        <PlanCta count={mealPlan.count} onOpen={() => selectTab('plan')} />
      ) : null}
      <BottomNav tab={route.tab} planCount={mealPlan.count} onSelect={selectTab} />
    </div>
  );
}
