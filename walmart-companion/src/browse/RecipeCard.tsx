import type { RecipeSummary } from '../../shared/types.ts';
import { formatCardMeta } from './labels.ts';
import { RecipePhoto } from './RecipePhoto.tsx';
import './browse.css';

export function RecipeCard({
  recipe,
  selected,
  onOpen,
  onToggle,
}: {
  recipe: RecipeSummary;
  selected: boolean;
  onOpen: () => void;
  onToggle: () => void;
}) {
  const meta = formatCardMeta(recipe);
  const toggleLabel = selected ? `Remove ${recipe.name} from meal plan` : `Add ${recipe.name} to meal plan`;
  return (
    <article className={selected ? 'rb-card rb-card-selected' : 'rb-card'}>
      <button type="button" className="rb-card-open" aria-label={recipe.name} onClick={onOpen}>
        <RecipePhoto recipe={recipe} size="min" />
        <span className="rb-card-body">
          <span className="rb-card-name">{recipe.name}</span>
          {meta ? <span className="rb-card-meta">{meta}</span> : null}
          {recipe.book ? <span className="rb-card-book">{recipe.book}</span> : null}
        </span>
      </button>
      <button
        type="button"
        className="rb-card-toggle"
        aria-pressed={selected}
        aria-label={toggleLabel}
        onClick={onToggle}
      >
        <span aria-hidden="true">{selected ? '✓' : '+'}</span>
      </button>
    </article>
  );
}
