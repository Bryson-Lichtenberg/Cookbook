import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  GroceryListResponse,
  GroceryStatus,
  MealPlan,
  MealPlanEntry,
  MealPlanResponse,
  ResetPlanResponse,
} from '../../shared/types.ts';
import { explainError, isUnauthorized } from '../lib/api.ts';
import {
  addPlanRecipe,
  buildGroceryList,
  getMealPlan,
  groceryStatusFor,
  removePlanRecipe,
  reorderPlan,
  resetPlan,
  updatePlanRecipe,
} from './mealPlanApi.ts';

export type MealPlanState = {
  status: 'idle' | 'loading' | 'ready' | 'error';
  plan: MealPlan | null;
  groceryStatus: GroceryStatus;
  archivedPlans: number;
  error: string | null;
  unauthorized: boolean;
  selectedIds: ReadonlySet<string>;
  count: number;
  scaleOf: (recipeId: string) => number | null;
  toggle: (recipeId: string) => void;
  add: (recipeId: string, scale?: number, index?: number) => void;
  remove: (recipeId: string) => void;
  setScale: (recipeId: string, scale: number) => void;
  move: (recipeId: string, delta: -1 | 1) => void;
  reset: (options?: { deleteGroceryList?: boolean }) => Promise<ResetPlanResponse>;
  build: (mode: 'create' | 'update') => Promise<GroceryListResponse>;
  refresh: () => Promise<void>;
  dismissError: () => void;
};

function sameScale(left: number, right: number): boolean {
  return Math.round(left * 1000) === Math.round(right * 1000);
}

export function useMealPlan(enabled: boolean): MealPlanState {
  const [status, setStatus] = useState<MealPlanState['status']>(enabled ? 'loading' : 'idle');
  const [plan, setPlan] = useState<MealPlan | null>(null);
  const [groceryStatus, setGroceryStatus] = useState<GroceryStatus>('none');
  const [archivedPlans, setArchivedPlans] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [unauthorized, setUnauthorized] = useState(false);

  const planRef = useRef<MealPlan | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const pendingRef = useRef(0);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const buildRef = useRef<Promise<GroceryListResponse> | null>(null);
  const resetRef = useRef<Promise<ResetPlanResponse> | null>(null);
  const loadGen = useRef(0);

  function adopt(response: MealPlanResponse, clearError = false) {
    loadGen.current += 1;
    planRef.current = response.plan;
    setPlan(response.plan);
    setGroceryStatus(response.groceryStatus);
    setArchivedPlans(response.archivedPlans);
    setStatus('ready');
    setUnauthorized(false);
    if (clearError) setError(null);
  }

  function applyLocal(next: MealPlan) {
    planRef.current = next;
    setPlan(next);
    setGroceryStatus(groceryStatusFor(next));
    setStatus('ready');
  }

  function queueIdle(): boolean {
    return pendingRef.current === 0 && buildRef.current === null && resetRef.current === null;
  }

  function restore(snapshot: MealPlan | null) {
    if (!snapshot || !queueIdle()) return;
    planRef.current = snapshot;
    setPlan(snapshot);
    setGroceryStatus(groceryStatusFor(snapshot));
    setStatus('ready');
  }

  function enqueue(task: () => Promise<MealPlanResponse>, snapshot: MealPlan | null) {
    loadGen.current += 1;
    pendingRef.current += 1;
    const job = queueRef.current.then(async () => {
      try {
        const response = await task();
        pendingRef.current -= 1;
        if (queueIdle()) adopt(response);
      } catch (caught) {
        pendingRef.current -= 1;
        setError(explainError(caught));
        if (isUnauthorized(caught)) setUnauthorized(true);
        const gen = ++loadGen.current;
        try {
          const fresh = await getMealPlan();
          if (gen === loadGen.current && queueIdle()) adopt(fresh);
        } catch (refreshError) {
          if (isUnauthorized(refreshError)) setUnauthorized(true);
          if (gen === loadGen.current && queueIdle()) {
            if (snapshot) restore(snapshot);
            else if (!planRef.current) {
              setStatus('error');
              setError(explainError(refreshError));
            }
          }
        }
      }
    });
    queueRef.current = job.then(
      () => undefined,
      () => undefined,
    );
  }

  function add(recipeId: string, scale?: number, index?: number) {
    const current = planRef.current;
    if (current?.entries.some((entry) => entry.recipeId === recipeId)) return;
    let order: string[] | null = null;
    let next: MealPlan | null = null;
    if (current) {
      const entry: MealPlanEntry = {
        recipeId,
        scale: scale ?? 1,
        addedAt: new Date().toISOString(),
      };
      const entries = [...current.entries, entry];
      if (index !== undefined && index >= 0 && index < current.entries.length) {
        entries.splice(entries.length - 1, 1);
        entries.splice(index, 0, entry);
        order = entries.map((item) => item.recipeId);
      }
      next = { ...current, entries };
      applyLocal(next);
    }
    enqueue(() => addPlanRecipe(recipeId, scale), current);
    if (order) {
      const ids = order;
      enqueue(() => reorderPlan(ids), next);
    }
  }

  function remove(recipeId: string) {
    const current = planRef.current;
    if (current && !current.entries.some((entry) => entry.recipeId === recipeId)) return;
    if (current) {
      applyLocal({
        ...current,
        entries: current.entries.filter((entry) => entry.recipeId !== recipeId),
      });
    }
    enqueue(() => removePlanRecipe(recipeId), current);
  }

  function setScale(recipeId: string, scale: number) {
    const current = planRef.current;
    if (!current) return;
    const entry = current.entries.find((item) => item.recipeId === recipeId);
    if (!entry || sameScale(entry.scale, scale)) return;
    applyLocal({
      ...current,
      entries: current.entries.map((item) => (item.recipeId === recipeId ? { ...item, scale } : item)),
    });
    enqueue(() => updatePlanRecipe(recipeId, scale), current);
  }

  function move(recipeId: string, delta: -1 | 1) {
    const current = planRef.current;
    if (!current) return;
    const index = current.entries.findIndex((entry) => entry.recipeId === recipeId);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= current.entries.length) return;
    const entries = current.entries.slice();
    const [item] = entries.splice(index, 1);
    if (!item) return;
    entries.splice(target, 0, item);
    applyLocal({ ...current, entries });
    enqueue(() => reorderPlan(entries.map((entry) => entry.recipeId)), current);
  }

  function toggle(recipeId: string) {
    if (planRef.current?.entries.some((entry) => entry.recipeId === recipeId)) remove(recipeId);
    else add(recipeId);
  }

  function reset(options?: { deleteGroceryList?: boolean }): Promise<ResetPlanResponse> {
    if (resetRef.current) return resetRef.current;
    const promise = queueRef.current.then(async () => {
      try {
        const response = await resetPlan(options);
        adopt(response, true);
        return response;
      } catch (caught) {
        if (isUnauthorized(caught)) setUnauthorized(true);
        throw caught;
      }
    });
    resetRef.current = promise;
    queueRef.current = promise.then(
      () => undefined,
      () => undefined,
    );
    void promise.then(
      () => {
        if (resetRef.current === promise) resetRef.current = null;
      },
      () => {
        if (resetRef.current === promise) resetRef.current = null;
      },
    );
    return promise;
  }

  function build(mode: 'create' | 'update'): Promise<GroceryListResponse> {
    if (buildRef.current) return buildRef.current;
    const promise = queueRef.current.then(async () => {
      try {
        const response = await buildGroceryList(mode);
        adopt(response);
        return response;
      } catch (caught) {
        if (isUnauthorized(caught)) setUnauthorized(true);
        throw caught;
      }
    });
    buildRef.current = promise;
    queueRef.current = promise.then(
      () => undefined,
      () => undefined,
    );
    void promise.then(
      () => {
        if (buildRef.current === promise) buildRef.current = null;
      },
      () => {
        if (buildRef.current === promise) buildRef.current = null;
      },
    );
    return promise;
  }

  async function refresh() {
    if (!planRef.current) setStatus((current) => (current === 'ready' ? current : 'loading'));
    await queueRef.current;
    const gen = ++loadGen.current;
    try {
      const response = await getMealPlan();
      if (gen !== loadGen.current || !queueIdle()) return;
      adopt(response, true);
    } catch (caught) {
      if (isUnauthorized(caught)) setUnauthorized(true);
      if (gen === loadGen.current) {
        setError(explainError(caught));
        if (!planRef.current) setStatus('error');
      }
      throw caught;
    }
  }

  useEffect(() => {
    if (!enabled) return undefined;
    const gen = ++loadGen.current;
    if (!planRef.current) setStatus('loading');
    let active = true;
    getMealPlan().then(
      (response) => {
        if (!active || gen !== loadGen.current || !queueIdle()) return;
        adopt(response, true);
      },
      (caught: unknown) => {
        if (!active || gen !== loadGen.current) return;
        if (isUnauthorized(caught)) setUnauthorized(true);
        setError(explainError(caught));
        if (!planRef.current) setStatus('error');
      },
    );
    return () => {
      active = false;
    };
  }, [enabled]);

  useEffect(() => {
    function onVisibility() {
      if (document.visibilityState !== 'visible') return;
      if (!enabledRef.current || !queueIdle()) return;
      const gen = ++loadGen.current;
      getMealPlan().then(
        (response) => {
          if (gen !== loadGen.current || !queueIdle()) return;
          adopt(response);
        },
        (caught: unknown) => {
          if (gen !== loadGen.current) return;
          if (isUnauthorized(caught)) {
            setUnauthorized(true);
            setError(explainError(caught));
          }
        },
      );
    }
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const selectedIds = useMemo(
    () => new Set(plan?.entries.map((entry) => entry.recipeId) ?? []),
    [plan],
  );

  return {
    status,
    plan,
    groceryStatus,
    archivedPlans,
    error,
    unauthorized,
    selectedIds,
    count: plan?.entries.length ?? 0,
    scaleOf(recipeId: string) {
      return planRef.current?.entries.find((entry) => entry.recipeId === recipeId)?.scale ?? null;
    },
    toggle,
    add,
    remove,
    setScale,
    move,
    reset,
    build,
    refresh,
    dismissError() {
      setError(null);
    },
  };
}
