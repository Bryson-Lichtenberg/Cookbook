import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RecipeSummary } from '../../shared/types.ts';
import { explainError, isUnauthorized } from '../lib/api.ts';
import { getRecipeIndex } from './recipesApi.ts';

const REFRESH_AFTER_MS = 60_000;

export type RecipeIndexState = {
  status: 'idle' | 'loading' | 'ready' | 'error';
  recipes: RecipeSummary[];
  byId: ReadonlyMap<string, RecipeSummary>;
  bySlug: ReadonlyMap<string, RecipeSummary>;
  error: string | null;
  unauthorized: boolean;
  stale: boolean;
  fetchedAt: string | null;
  refresh: () => Promise<void>;
};

export function useRecipeIndex(enabled: boolean): RecipeIndexState {
  const [status, setStatus] = useState<RecipeIndexState['status']>('idle');
  const [recipes, setRecipes] = useState<RecipeSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [unauthorized, setUnauthorized] = useState(false);
  const [stale, setStale] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);

  const recipesRef = useRef(recipes);
  recipesRef.current = recipes;
  const loadedAtRef = useRef<number | null>(null);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    const quiet = recipesRef.current.length > 0;
    if (!quiet) {
      setStatus('loading');
      setError(null);
    }
    try {
      const response = await getRecipeIndex();
      if (!mountedRef.current || generation !== generationRef.current) return;
      recipesRef.current = response.recipes;
      loadedAtRef.current = Date.now();
      setRecipes(response.recipes);
      setStale(response.stale);
      setFetchedAt(response.fetchedAt);
      setError(null);
      setUnauthorized(false);
      setStatus('ready');
    } catch (caught) {
      if (!mountedRef.current || generation !== generationRef.current) return;
      loadedAtRef.current = Date.now();
      setUnauthorized(isUnauthorized(caught));
      const message = explainError(caught);
      if (recipesRef.current.length === 0) {
        setStatus('error');
        setError(message);
      } else {
        setStatus('ready');
        setError(message);
      }
    }
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    void refresh();
    return undefined;
  }, [enabled, refresh]);

  useEffect(() => {
    if (!enabled) return undefined;
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const loadedAt = loadedAtRef.current;
      if (loadedAt == null) return;
      if (Date.now() - loadedAt <= REFRESH_AFTER_MS) return;
      void refresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [enabled, refresh]);

  const byId = useMemo(() => new Map(recipes.map((recipe) => [recipe.id, recipe])), [recipes]);
  const bySlug = useMemo(() => new Map(recipes.map((recipe) => [recipe.slug, recipe])), [recipes]);

  return { status, recipes, byId, bySlug, error, unauthorized, stale, fetchedAt, refresh };
}
