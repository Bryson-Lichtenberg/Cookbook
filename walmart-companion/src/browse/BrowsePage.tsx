import { useEffect, useMemo, useRef, useState } from 'react';
import type { RecipeSummary } from '../../shared/types.ts';
import { FilterBar } from './FilterBar.tsx';
import {
  EMPTY_FILTERS,
  SHELVES,
  applyFilters,
  createEmptyFilters,
  facetOptions,
  isFiltering,
  shelfRecipes,
  type BrowseFilters,
} from './filters.ts';
import { RecipeCard } from './RecipeCard.tsx';
import { Shelf } from './Shelf.tsx';
import type { RecipeIndexState } from './useRecipeIndex.ts';
import './browse.css';

const PAGE_SIZE = 24;

function RecipeGrid({
  recipes,
  selectedIds,
  onOpen,
  onToggle,
}: {
  recipes: readonly RecipeSummary[];
  selectedIds: ReadonlySet<string>;
  onOpen: (recipe: RecipeSummary) => void;
  onToggle: (recipe: RecipeSummary) => void;
}) {
  const [shown, setShown] = useState(PAGE_SIZE);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const recipeKey = recipes.map((recipe) => recipe.id).join('\n');

  useEffect(() => {
    setShown(PAGE_SIZE);
  }, [recipeKey]);

  useEffect(() => {
    const node = sentinelRef.current;
    if (!node || shown >= recipes.length || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setShown((count) => count + PAGE_SIZE);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [shown, recipes.length, recipeKey]);

  const visible = recipes.slice(0, shown);
  return (
    <>
      <div className="rb-grid">
        {visible.map((recipe) => (
          <RecipeCard
            key={recipe.id}
            recipe={recipe}
            selected={selectedIds.has(recipe.id)}
            onOpen={() => onOpen(recipe)}
            onToggle={() => onToggle(recipe)}
          />
        ))}
      </div>
      {shown < recipes.length ? (
        <>
          <div ref={sentinelRef} className="rb-sentinel" aria-hidden="true" />
          <div className="rb-more-row">
            <button type="button" className="rb-more" onClick={() => setShown((count) => count + PAGE_SIZE)}>
              Show more
            </button>
          </div>
        </>
      ) : null}
    </>
  );
}

export function BrowsePage({
  index,
  selectedIds,
  onToggle,
  onOpenRecipe,
}: {
  index: RecipeIndexState;
  selectedIds: ReadonlySet<string>;
  onToggle: (recipe: RecipeSummary) => void;
  onOpenRecipe: (recipe: RecipeSummary) => void;
}) {
  const [filters, setFilters] = useState<BrowseFilters>(EMPTY_FILTERS);
  const [panelOpen, setPanelOpen] = useState(false);
  const [discoverSeed, setDiscoverSeed] = useState(1);
  const filtering = isFiltering(filters);
  const options = useMemo(() => facetOptions(index.recipes), [index.recipes]);
  const results = useMemo(
    () => (filtering ? applyFilters(index.recipes, filters) : applyFilters(index.recipes, EMPTY_FILTERS)),
    [filtering, filters, index.recipes],
  );
  const shelves = useMemo(
    () =>
      SHELVES.map((shelf) => ({
        shelf,
        recipes: shelfRecipes(index.recipes, shelf, shelf.id === 'discover' ? discoverSeed : shelf.seeAll.seed),
      })).filter((entry) => entry.recipes.length > 0),
    [index.recipes, discoverSeed],
  );

  const showSkeleton = index.recipes.length === 0 && (index.status === 'loading' || index.status === 'idle');
  const showError = index.recipes.length === 0 && index.status === 'error';

  function clearFilters() {
    setFilters(createEmptyFilters());
    setPanelOpen(false);
  }

  return (
    <div className="rb-page">
      {index.stale && index.recipes.length > 0 ? (
        <p className="rb-stale" role="status">
          Mealie is offline — showing saved recipes
        </p>
      ) : null}
      <FilterBar
        filters={filters}
        options={options}
        open={panelOpen}
        resultCount={filtering && !showSkeleton && !showError ? results.length : null}
        onToggleOpen={() => setPanelOpen((open) => !open)}
        onChange={setFilters}
        onClear={clearFilters}
      />
      {showSkeleton ? (
        <div className="rb-grid" aria-busy="true">
          <p className="rb-sr">Loading recipes</p>
          {Array.from({ length: 6 }, (_, indexNumber) => (
            <div key={indexNumber} className="rb-skeleton" />
          ))}
        </div>
      ) : null}
      {showError ? (
        <div className="rb-error" role="alert">
          <p>{index.error ?? 'Recipes could not be loaded.'}</p>
          <button type="button" onClick={() => void index.refresh()}>
            Retry
          </button>
        </div>
      ) : null}
      {!showSkeleton && !showError && !filtering ? (
        <>
          {shelves.map(({ shelf, recipes }) => (
            <Shelf
              key={shelf.id}
              title={shelf.title}
              recipes={recipes}
              selectedIds={selectedIds}
              onOpen={onOpenRecipe}
              onToggle={onToggle}
              onSeeAll={() => {
                setFilters(shelf.id === 'discover' ? { ...shelf.seeAll, seed: discoverSeed } : shelf.seeAll);
                setPanelOpen(false);
              }}
              onShuffle={shelf.shuffle ? () => setDiscoverSeed((seed) => seed + 1) : undefined}
            />
          ))}
          <section>
            <h2 className="rb-section-title">All recipes ({index.recipes.length})</h2>
            <RecipeGrid
              recipes={results}
              selectedIds={selectedIds}
              onOpen={onOpenRecipe}
              onToggle={onToggle}
            />
          </section>
        </>
      ) : null}
      {!showSkeleton && !showError && filtering ? (
        results.length > 0 ? (
          <RecipeGrid recipes={results} selectedIds={selectedIds} onOpen={onOpenRecipe} onToggle={onToggle} />
        ) : (
          <div className="rb-empty">
            <p>No recipes match.</p>
            <button type="button" onClick={clearFilters}>
              Clear filters
            </button>
          </div>
        )
      ) : null}
    </div>
  );
}
