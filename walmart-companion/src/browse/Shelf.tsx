import type { RecipeSummary } from '../../shared/types.ts';
import { RecipeCard } from './RecipeCard.tsx';
import './browse.css';

export function Shelf({
  title,
  recipes,
  selectedIds,
  onOpen,
  onToggle,
  onSeeAll,
  onShuffle,
}: {
  title: string;
  recipes: readonly RecipeSummary[];
  selectedIds: ReadonlySet<string>;
  onOpen: (recipe: RecipeSummary) => void;
  onToggle: (recipe: RecipeSummary) => void;
  onSeeAll: () => void;
  onShuffle?: () => void;
}) {
  if (recipes.length === 0) return null;
  return (
    <section className="rb-shelf">
      <div className="rb-shelf-head">
        <h2>{title}</h2>
        <div className="rb-shelf-actions">
          {onShuffle ? (
            <button type="button" className="rb-text-btn" aria-label={`Shuffle ${title}`} onClick={onShuffle}>
              Shuffle
            </button>
          ) : null}
          <button type="button" className="rb-text-btn" aria-label={`See all ${title}`} onClick={onSeeAll}>
            See all
          </button>
        </div>
      </div>
      <div className="rb-shelf-row">
        {recipes.map((recipe) => (
          <div className="rb-shelf-item" key={recipe.id}>
            <RecipeCard
              recipe={recipe}
              selected={selectedIds.has(recipe.id)}
              onOpen={() => onOpen(recipe)}
              onToggle={() => onToggle(recipe)}
            />
          </div>
        ))}
      </div>
    </section>
  );
}
