import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { NutritionBasis, RecipeDetail as RecipeDetailData, RecipeNote, RecipeSummary } from '../../shared/types.ts';
import { explainError } from '../lib/api.ts';
import { formatIngredient, groupBySection } from './ingredients.ts';
import { formatPerServing, formatScale, formatYield, planScale, sourceLine } from './labels.ts';
import { RecipePhoto } from './RecipePhoto.tsx';
import { getRecipe } from './recipesApi.ts';
import './browse.css';

type DetailTab = 'ingredients' | 'instructions' | 'equipment' | 'nutrition';

type LoadState =
  | { phase: 'loading'; recipe: null; error: null }
  | { phase: 'ready'; recipe: RecipeDetailData; error: null }
  | { phase: 'error'; recipe: null; error: string };

function noteKind(title: string): 'import' | 'timing' | 'source' | 'other' {
  const normalized = title.trim().toLowerCase();
  if (normalized === 'import review') return 'import';
  if (normalized === 'timing') return 'timing';
  if (normalized === 'source notes') return 'source';
  return 'other';
}

function basisCopy(basis: NutritionBasis): string {
  if (basis === 'per serving') return 'Per serving, as printed in the cookbook';
  if (basis === 'per recipe') return 'For the whole recipe, as printed';
  return "The cookbook doesn't say whether these are per serving or per recipe, so this recipe is left out of calorie and protein filters.";
}

function Callout({ note }: { note: RecipeNote }) {
  return (
    <aside className="rb-callout">
      <strong>{note.title}</strong>
      <p>{note.text}</p>
    </aside>
  );
}

function focusable(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, summary')].filter(
    (element) => !element.hasAttribute('disabled') && element.tabIndex !== -1,
  );
}

export function RecipeDetail({
  slug,
  summary,
  inPlan,
  scale,
  onToggle,
  onClose,
}: {
  slug: string;
  summary?: RecipeSummary;
  inPlan: boolean;
  scale: number | null;
  onToggle: (recipe: RecipeSummary) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [tab, setTab] = useState<DetailTab>('ingredients');
  const [load, setLoad] = useState<LoadState>({ phase: 'loading', recipe: null, error: null });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    let ignore = false;
    setLoad({ phase: 'loading', recipe: null, error: null });
    setTab('ingredients');
    getRecipe(slug).then(
      (recipe) => {
        if (!ignore) setLoad({ phase: 'ready', recipe, error: null });
      },
      (caught: unknown) => {
        if (!ignore) setLoad({ phase: 'error', recipe: null, error: explainError(caught) });
      },
    );
    return () => {
      ignore = true;
    };
  }, [slug, attempt]);

  useEffect(() => {
    backRef.current?.focus();
  }, [slug]);

  useEffect(() => {
    if (load.phase === 'ready') titleRef.current?.focus();
  }, [load.phase, slug]);

  const recipe = load.phase === 'ready' ? load.recipe : null;
  const shown = recipe ?? summary;
  const factor = planScale(scale);
  const tools = recipe?.tools ?? [];
  const nutrition = recipe?.nutritionDetail;
  const showNutrition = Boolean(nutrition && (nutrition.values.length > 0 || nutrition.rawText?.trim()));
  const tabs: { id: DetailTab; label: string }[] = [
    { id: 'ingredients', label: 'Ingredients' },
    { id: 'instructions', label: 'Instructions' },
  ];
  if (tools.length > 0) tabs.push({ id: 'equipment', label: 'Tools' });
  if (showNutrition) tabs.push({ id: 'nutrition', label: 'Nutrition' });
  const active = tabs.some((item) => item.id === tab) ? tab : 'ingredients';
  const heading = shown?.name ?? 'Recipe';
  const meta = shown ? formatPerServing(shown.nutrition) : null;
  const time = shown?.timeText ?? (typeof shown?.totalMinutes === 'number' ? `${shown.totalMinutes} min` : null);
  const yieldLabel = shown?.yield ? formatYield(shown.yield, factor) : null;
  const origin = shown ? sourceLine(shown) : null;
  const toggleRecipe = recipe ?? summary;

  function onTabKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const index = tabs.findIndex((item) => item.id === active);
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const next = tabs[(index + delta + tabs.length) % tabs.length];
    if (!next) return;
    setTab(next.id);
    document.getElementById(`${titleId}-tab-${next.id}`)?.focus();
  }

  function onDialogKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Tab') return;
    const root = dialogRef.current;
    if (!root) return;
    const items = focusable(root);
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div
      className="rb-detail"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      ref={dialogRef}
      onKeyDown={onDialogKeyDown}
    >
      <div className="rb-detail-inner">
        <div className="rb-detail-main">
          <div className="rb-hero">
            <RecipePhoto
              recipe={{ id: shown?.id ?? slug, image: shown?.image, book: shown?.book }}
              size="original"
              ratio="16 / 10"
            />
            <button ref={backRef} type="button" className="rb-back" aria-label="Back" onClick={onClose}>
              <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
                <path
                  d="M14.5 5.5 8 12l6.5 6.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>
          <div className="rb-detail-body">
            <h2 id={titleId} tabIndex={-1} ref={titleRef}>
              {heading}
            </h2>
            {origin ? <p className="rb-detail-source">{origin}</p> : null}
            {time || yieldLabel || meta ? (
              <div className="rb-meta-row">
                {time ? <span className="rb-meta-chip">{time}</span> : null}
                {yieldLabel ? <span className="rb-meta-chip">{yieldLabel}</span> : null}
                {meta ? <span className="rb-meta-chip">{meta}</span> : null}
              </div>
            ) : null}
            {load.phase === 'loading' ? <div className="rb-detail-skeleton" aria-hidden="true" /> : null}
            {load.phase === 'error' ? (
              <div className="rb-error" role="alert">
                <p>{load.error}</p>
                <button type="button" onClick={() => setAttempt((value) => value + 1)}>
                  Retry
                </button>
              </div>
            ) : null}
            {recipe ? (
              <>
                <div className="rb-tabs" role="tablist" aria-label="Recipe sections" onKeyDown={onTabKey}>
                  {tabs.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="rb-tab"
                      role="tab"
                      id={`${titleId}-tab-${item.id}`}
                      aria-controls={`${titleId}-panel-${item.id}`}
                      aria-selected={active === item.id}
                      tabIndex={active === item.id ? 0 : -1}
                      onClick={() => setTab(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <div
                  role="tabpanel"
                  id={`${titleId}-panel-${active}`}
                  aria-labelledby={`${titleId}-tab-${active}`}
                >
                  {active === 'ingredients' ? (
                    <IngredientPanel recipe={recipe} factor={factor} inPlan={inPlan} />
                  ) : null}
                  {active === 'instructions' ? <InstructionPanel recipe={recipe} /> : null}
                  {active === 'equipment' ? (
                    <ul className="rb-tools">
                      {tools.map((tool) => (
                        <li key={tool}>{tool}</li>
                      ))}
                    </ul>
                  ) : null}
                  {active === 'nutrition' && nutrition ? <NutritionPanel detail={nutrition} /> : null}
                </div>
              </>
            ) : null}
          </div>
        </div>
        <footer className="rb-detail-footer">
          <button
            type="button"
            className={inPlan ? 'rb-plan-btn rb-plan-btn-in' : 'rb-plan-btn'}
            aria-label={inPlan ? 'Remove from Meal Plan' : undefined}
            disabled={!toggleRecipe}
            onClick={() => {
              if (toggleRecipe) onToggle(toggleRecipe);
            }}
          >
            {inPlan ? '✓ In Meal Plan' : 'Add to Meal Plan'}
          </button>
          {recipe?.mealieUrl ? (
            <a
              className="rb-mealie"
              href={recipe.mealieUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open in Mealie"
            >
              Mealie ↗
            </a>
          ) : null}
        </footer>
      </div>
    </div>
  );
}

function IngredientPanel({
  recipe,
  factor,
  inPlan,
}: {
  recipe: RecipeDetailData;
  factor: number;
  inPlan: boolean;
}) {
  const groups = groupBySection(recipe.ingredients);
  const reviews = recipe.notes.filter((note) => noteKind(note.title) === 'import');
  return (
    <div>
      {inPlan && factor !== 1 ? (
        <p className="rb-scale-note">Quantities for your plan: {formatScale(factor)}× the recipe</p>
      ) : null}
      {groups.map((group, groupIndex) => (
        <section key={`${group.section ?? 'recipe'}-${groupIndex}`}>
          {group.section ? <h3 className="rb-group">{group.section}</h3> : null}
          {group.lines.map((line, index) => {
            const formatted = formatIngredient(line, factor);
            return (
              <div key={`${group.section ?? 'recipe'}-${index}`} className={formatted.amount ? 'rb-ing' : 'rb-ing rb-ing-plain'}>
                {formatted.amount ? <span className="rb-ing-amount">{formatted.amount}</span> : null}
                <span className="rb-ing-text">{formatted.text}</span>
              </div>
            );
          })}
        </section>
      ))}
      {reviews.map((note) => (
        <details key={note.text} className="rb-review">
          <summary>Review before cooking</summary>
          <p>{note.text}</p>
        </details>
      ))}
    </div>
  );
}

function InstructionPanel({ recipe }: { recipe: RecipeDetailData }) {
  const groups = groupBySection(recipe.steps);
  const above = recipe.notes.filter((note) => {
    const kind = noteKind(note.title);
    return kind === 'timing' || kind === 'source';
  });
  const below = recipe.notes.filter((note) => noteKind(note.title) === 'other');
  let start = 1;
  return (
    <div>
      {above.map((note) => (
        <Callout key={note.title} note={note} />
      ))}
      {groups.map((group) => {
        const listStart = start;
        start += group.lines.length;
        return (
          <section key={group.section ?? `steps-${listStart}`}>
            {group.section ? <h3 className="rb-group">{group.section}</h3> : null}
            <ol className="rb-steps" start={listStart}>
              {group.lines.map((step) => (
                <li key={`${listStart}-${step.text}`}>{step.text}</li>
              ))}
            </ol>
          </section>
        );
      })}
      {below.map((note) => (
        <Callout key={note.title} note={note} />
      ))}
    </div>
  );
}

function NutritionPanel({ detail }: { detail: NonNullable<RecipeDetailData['nutritionDetail']> }) {
  return (
    <div>
      <p className="rb-basis">{basisCopy(detail.basis)}</p>
      {detail.values.length > 0 ? (
        <table className="rb-nutrition">
          <tbody>
            {detail.values.map((row) => (
              <tr key={row.label}>
                <th scope="row">{row.label}</th>
                <td>{row.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {detail.rawText ? <p className="rb-printed">As printed: {detail.rawText}</p> : null}
    </div>
  );
}
