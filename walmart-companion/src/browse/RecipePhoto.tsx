import { useState } from 'react';
import type { RecipeImageSize } from '../../shared/types.ts';
import { recipeImageUrl } from './recipesApi.ts';
import './browse.css';

function bookHue(book: string | undefined): number {
  const text = book?.trim() || 'Recipe';
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 33 + text.charCodeAt(index)) >>> 0;
  }
  return hash % 360;
}

function PlateIcon() {
  return (
    <svg className="rb-plate-icon" viewBox="0 0 64 64" aria-hidden="true">
      <ellipse cx="26" cy="36" rx="16" ry="13" fill="none" stroke="currentColor" strokeWidth="3" />
      <ellipse cx="26" cy="36" rx="8" ry="6.5" fill="none" stroke="currentColor" strokeWidth="2.5" />
      <path d="M48 14v30M43 14v12M53 14v12" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

function Placeholder({ book }: { book?: string }) {
  const hue = bookHue(book);
  return (
    <div
      className="rb-photo-fallback"
      style={{ background: `hsl(${hue} 42% 88%)`, color: `hsl(${hue} 32% 30%)` }}
    >
      <PlateIcon />
      {book ? <span className="rb-photo-book">{book}</span> : null}
    </div>
  );
}

export function RecipePhoto({
  recipe,
  size,
  ratio = '1 / 1',
}: {
  recipe: { id: string; image?: string; book?: string };
  size: RecipeImageSize;
  ratio?: string;
}) {
  const src = recipeImageUrl(recipe, size);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImage = Boolean(src) && failedSrc !== src;
  return (
    <div className="rb-photo" style={{ aspectRatio: ratio }}>
      {showImage && src ? (
        <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailedSrc(src)} />
      ) : (
        <Placeholder book={recipe.book} />
      )}
    </div>
  );
}
