import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { MealPlanEntry, RecipeSummary } from '../../shared/types.ts';
import { ClientError, explainError } from '../lib/api.ts';
import type { MealPlanState } from './useMealPlan.ts';
import { defaultListName, planTotals, portionsFor, stepScale } from './servings.ts';
import './plan.css';

function recipeImageUrl(
  recipe: { id: string; image?: string },
  size: 'tiny' | 'min' | 'original',
): string | null {
  if (!recipe.image) return null;
  return `/api/recipe-images/${recipe.id}/${size}?v=${encodeURIComponent(recipe.image)}`;
}

function recipeInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toLocaleUpperCase() : '?';
}

function sameScale(left: number, right: number): boolean {
  return Math.round(left * 1000) === Math.round(right * 1000);
}

function countNoun(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function theseMeals(count: number): string {
  return count === 1 ? 'this 1 meal' : `these ${count} meals`;
}

function summaryText(
  totals: { meals: number; servings: number; unknown: number },
  recipesLoading: boolean,
): string {
  const meals = countNoun(totals.meals, 'meal', 'meals');
  const unknown = recipesLoading ? 0 : totals.unknown;
  if (recipesLoading && totals.servings === 0) return meals;
  const about = `${meals} · about ${countNoun(totals.servings, 'serving', 'servings')}`;
  if (unknown > 0) return `${about} · ${unknown} without a serving count`;
  return about;
}

function multiplierText(scale: number): string | null {
  const rounded = Math.round(scale * 1000) / 1000;
  if (rounded === 1) return null;
  return `${rounded}×`;
}

function TrashIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M5 7h14M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-8 0 .8 12.2a1 1 0 0 0 1 .8h6.4a1 1 0 0 0 1-.8L17 7"
      />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        d="M10 11v6M14 11v6"
      />
    </svg>
  );
}

function isGone(error: unknown): boolean {
  return error instanceof ClientError && error.kind === 'grocery_list_gone';
}

function Thumb({ recipe }: { recipe: RecipeSummary }) {
  const [failed, setFailed] = useState(false);
  const src = failed ? null : recipeImageUrl(recipe, 'min');
  if (!src) return <span>{recipeInitial(recipe.name)}</span>;
  return <img src={src} alt="" onError={() => setFailed(true)} />;
}

function PlanCard({
  recipe,
  entry,
  index,
  total,
  onOpenRecipe,
  onScale,
  onRemove,
  onMove,
}: {
  recipe: RecipeSummary;
  entry: MealPlanEntry;
  index: number;
  total: number;
  onOpenRecipe: (recipe: RecipeSummary) => void;
  onScale: (recipeId: string, scale: number) => void;
  onRemove: (recipeId: string) => void;
  onMove: (recipeId: string, delta: -1 | 1) => void;
}) {
  const less = stepScale(recipe.yield, entry.scale, -1);
  const more = stepScale(recipe.yield, entry.scale, 1);
  const portions = portionsFor(recipe.yield, entry.scale);
  const multiplier = multiplierText(entry.scale);
  return (
    <li className="mp-card">
      <div className="mp-head">
        <div className="mp-thumb" aria-hidden="true">
          <Thumb recipe={recipe} />
        </div>
        <div className="mp-id">
          <button type="button" className="mp-name" onClick={() => onOpenRecipe(recipe)}>
            {recipe.name}
          </button>
          {recipe.book ? <p className="mp-book">{recipe.book}</p> : null}
        </div>
      </div>
      <div className="mp-controls">
        <div className="mp-stepper">
          <button
            type="button"
            className="mp-step"
            aria-label={`Fewer servings of ${recipe.name}`}
            disabled={sameScale(less, entry.scale)}
            onClick={() => onScale(entry.recipeId, less)}
          >
            −
          </button>
          <p className="mp-portions">
            <span className="mp-portions-label">{portions.label}</span>
            {multiplier ? <span className="mp-mult">{multiplier}</span> : null}
          </p>
          <button
            type="button"
            className="mp-step"
            aria-label={`More servings of ${recipe.name}`}
            disabled={sameScale(more, entry.scale)}
            onClick={() => onScale(entry.recipeId, more)}
          >
            +
          </button>
        </div>
        <div className="mp-actions">
          <button
            type="button"
            className="mp-icon"
            aria-label={`Move ${recipe.name} up`}
            disabled={index === 0}
            onClick={() => onMove(entry.recipeId, -1)}
          >
            <span aria-hidden="true">↑</span>
          </button>
          <button
            type="button"
            className="mp-icon"
            aria-label={`Move ${recipe.name} down`}
            disabled={index === total - 1}
            onClick={() => onMove(entry.recipeId, 1)}
          >
            <span aria-hidden="true">↓</span>
          </button>
          <button
            type="button"
            className="mp-icon mp-icon-danger"
            aria-label={`Remove ${recipe.name}`}
            onClick={() => onRemove(entry.recipeId)}
          >
            <TrashIcon />
          </button>
        </div>
      </div>
    </li>
  );
}

function MissingCard({
  entry,
  recipesLoading,
  onRemove,
}: {
  entry: MealPlanEntry;
  recipesLoading: boolean;
  onRemove: (recipeId: string) => void;
}) {
  if (recipesLoading) {
    return (
      <li className="mp-card">
        <div className="mp-skeleton" role="status" aria-label="Loading recipe" />
      </li>
    );
  }
  return (
    <li className="mp-card">
      <div className="mp-missing">
        <p>This recipe is no longer in Mealie</p>
        <button type="button" className="mp-secondary" onClick={() => onRemove(entry.recipeId)}>
          Remove
        </button>
      </div>
    </li>
  );
}

export function MealPlanPage({
  mealPlan,
  recipesById,
  recipesLoading,
  onOpenRecipe,
  onBrowse,
  onShopList,
  onListDeleted,
}: {
  mealPlan: MealPlanState;
  recipesById: ReadonlyMap<string, RecipeSummary>;
  recipesLoading: boolean;
  onOpenRecipe: (recipe: RecipeSummary) => void;
  onBrowse: () => void;
  onShopList: (list: { id: string; name: string }) => void;
  onListDeleted?: (listId: string) => void;
}): JSX.Element {
  const [confirm, setConfirm] = useState<'create' | 'reset' | null>(null);
  const [busy, setBusy] = useState<'build' | 'reset' | null>(null);
  const [buildError, setBuildError] = useState<unknown>(null);
  const [resetError, setResetError] = useState<unknown>(null);
  const [readyFor, setReadyFor] = useState<{ planId: string; list: { id: string; name: string } } | null>(null);
  const [removed, setRemoved] = useState<{ recipeId: string; name: string; scale: number; index: number } | null>(null);
  const busyRef = useRef(false);
  useEffect(() => {
    if (!removed) return undefined;
    const timer = window.setTimeout(() => setRemoved(null), 6000);
    return () => window.clearTimeout(timer);
  }, [removed]);

  function removeMeal(recipeId: string, name: string, scale: number) {
    const index = mealPlan.plan?.entries.findIndex((entry) => entry.recipeId === recipeId) ?? -1;
    setRemoved({ recipeId, name, scale, index });
    mealPlan.remove(recipeId);
  }

  function undoRemoval() {
    if (!removed) return;
    const meal = removed;
    setRemoved(null);
    mealPlan.add(meal.recipeId, meal.scale, meal.index);
  }

  const plan = mealPlan.plan;
  const entries = plan?.entries ?? [];
  const totals = planTotals(entries, recipesById);
  const locked = busy !== null;
  const link = plan?.groceryList;
  const gone = isGone(buildError) && mealPlan.groceryStatus === 'outdated';

  async function runBuild(mode: 'create' | 'update') {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy('build');
    setBuildError(null);
    try {
      const response = await mealPlan.build(mode);
      setConfirm(null);
      if (plan) setReadyFor({ planId: plan.id, list: response.list });
      onShopList(response.list);
    } catch (caught) {
      setConfirm(null);
      setBuildError(caught);
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  function cancelReset() {
    setConfirm(null);
    setResetError(null);
  }

  async function runReset(deleteGroceryList: boolean) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy('reset');
    setResetError(null);
    try {
      const response = deleteGroceryList
        ? await mealPlan.reset({ deleteGroceryList: true })
        : await mealPlan.reset();
      setConfirm(null);
      if (deleteGroceryList && response.deletedList) onListDeleted?.(response.deletedList.id);
    } catch (caught) {
      setResetError(caught);
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  const readyList = readyFor && plan && readyFor.planId === plan.id ? readyFor.list : null;
  const shopList = mealPlan.groceryStatus === 'current' && link
    ? { id: link.listId, name: link.listName }
    : mealPlan.groceryStatus === 'none'
      ? readyList
      : null;

  let groceryCopy: JSX.Element | null = null;
  let groceryActions: JSX.Element;
  if (shopList && mealPlan.groceryStatus !== 'outdated') {
    groceryCopy = (
      <p className="mp-status-line">
        <span className="mp-success-title">✓ Grocery list ready</span>
        <span className="mp-list-name">{shopList.name}</span>
      </p>
    );
    groceryActions = (
      <div className="mp-grocery-actions">
        <button
          type="button"
          className="mp-primary"
          disabled={locked}
          onClick={() => onShopList(shopList)}
        >
          Shop this list
        </button>
      </div>
    );
  } else if (mealPlan.groceryStatus === 'outdated' && link) {
    groceryCopy = (
      <>
        <p className="mp-lead">{`Your plan changed after you built “${link.listName}”.`}</p>
        {gone ? (
          <p className="mp-alert" role="alert">{explainError(buildError)}</p>
        ) : (
          <p className="mp-hint">
            Update only changes this plan&apos;s recipes on that list and leaves anything else on it alone.
          </p>
        )}
      </>
    );
    groceryActions = (
      <div className="mp-grocery-actions">
        {gone ? null : (
          <button
            type="button"
            className="mp-primary"
            disabled={locked}
            onClick={() => void runBuild('update')}
          >
            Update that list
          </button>
        )}
        <button
          type="button"
          className={gone ? 'mp-primary' : 'mp-secondary'}
          disabled={locked}
          onClick={() => void runBuild('create')}
        >
          Create a new list
        </button>
      </div>
    );
  } else if (confirm === 'create') {
    groceryCopy = (
      <p className="mp-lead">
        {`Create “${defaultListName()}” in Mealie from ${theseMeals(entries.length)}? Mealie combines matching ingredients.`}
      </p>
    );
    groceryActions = (
      <div className="mp-grocery-actions">
        <button type="button" className="mp-primary" disabled={locked} onClick={() => void runBuild('create')}>
          Create list
        </button>
        <button type="button" className="mp-secondary" disabled={locked} onClick={() => setConfirm(null)}>
          Cancel
        </button>
      </div>
    );
  } else {
    groceryActions = (
      <div className="mp-grocery-actions">
        <button type="button" className="mp-primary" disabled={locked} onClick={() => setConfirm('create')}>
          Build Grocery List
        </button>
      </div>
    );
  }

  const undoStatus = removed ? (
    <p className="mp-undo" role="status" aria-label={`Removed ${removed.name}. Undo`}>
      <span className="mp-undo-text">{`Removed ${removed.name}.`}</span>
      <button type="button" className="mp-undo-btn" onClick={undoRemoval}>
        Undo
      </button>
    </p>
  ) : null;

  return (
    <div className={entries.length > 0 ? 'mp-page mp-has-bar' : 'mp-page'}>
      <header className="mp-top">
        <h2>Meal Plan</h2>
      </header>
      <div className="mp-body">
        {mealPlan.error ? (
          <div className="mp-banner" role="alert">
            <p>{mealPlan.error}</p>
            <button type="button" className="mp-dismiss" onClick={mealPlan.dismissError}>
              Dismiss
            </button>
          </div>
        ) : null}
        {!plan ? (
          mealPlan.status === 'error' ? null : <p role="status">Loading your meal plan…</p>
        ) : entries.length === 0 ? (
          <>
            {undoStatus}
            <p className="mp-note">Your next grocery batch — not tied to any dates.</p>
            <div className="mp-empty">
              <p className="mp-empty-title">No meals in your plan yet</p>
              <button type="button" className="mp-primary" onClick={onBrowse}>
                Browse recipes
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="mp-summary">{summaryText(totals, recipesLoading)}</p>
            <p className="mp-note">Your next grocery batch — not tied to any dates.</p>
            {undoStatus}
            <ul className="mp-list">
              {entries.map((entry, index) => {
                const recipe = recipesById.get(entry.recipeId);
                if (!recipe) {
                  return (
                    <MissingCard
                      key={entry.recipeId}
                      entry={entry}
                      recipesLoading={recipesLoading}
                      onRemove={(recipeId) => removeMeal(recipeId, 'this recipe', entry.scale)}
                    />
                  );
                }
                return (
                  <PlanCard
                    key={entry.recipeId}
                    recipe={recipe}
                    entry={entry}
                    index={index}
                    total={entries.length}
                    onOpenRecipe={onOpenRecipe}
                    onScale={mealPlan.setScale}
                    onRemove={(recipeId) => removeMeal(recipeId, recipe.name, entry.scale)}
                    onMove={mealPlan.move}
                  />
                );
              })}
            </ul>
            <div className="mp-reset">
              {confirm === 'reset' ? (
                <div className="mp-confirm">
                  <p>
                    {link
                      ? `This empties your Meal Plan and deletes “${link.listName}” from Mealie, including anything you added to that list by hand.`
                      : 'This empties your Meal Plan.'}
                  </p>
                  {resetError ? <p className="mp-alert" role="alert">{explainError(resetError)}</p> : null}
                  {link ? (
                    <button type="button" className="mp-danger" disabled={locked} onClick={() => void runReset(true)}>
                      Clear plan and list
                    </button>
                  ) : (
                    <button type="button" className="mp-danger" disabled={locked} onClick={() => void runReset(false)}>
                      Clear Meal Plan
                    </button>
                  )}
                  {link ? (
                    <button type="button" className="mp-secondary" disabled={locked} onClick={() => void runReset(false)}>
                      Keep the list
                    </button>
                  ) : null}
                  <button type="button" className="mp-secondary" disabled={locked} onClick={cancelReset}>
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="mp-secondary"
                  disabled={locked}
                  onClick={() => {
                    setConfirm('reset');
                    setResetError(null);
                  }}
                >
                  Clear Meal Plan
                </button>
              )}
            </div>
          </>
        )}
      </div>
      {entries.length > 0 ? (
        <section className="mp-grocery" aria-label="Grocery list">
          {busy === 'build' ? <p className="mp-building" role="status">Building your grocery list…</p> : null}
          {buildError && !gone ? <p className="mp-alert" role="alert">{explainError(buildError)}</p> : null}
          {groceryCopy ? <div className="mp-grocery-copy">{groceryCopy}</div> : null}
          {groceryActions}
        </section>
      ) : null}
    </div>
  );
}
