import type { ShoppingItemsResponse } from '../../shared/types.ts';
import type { BrowserSession } from '../lib/shoppingSession.ts';
import { isMajorChange, isUnchanged, previewMerge, statusOf } from '../lib/shoppingSession.ts';

type MergePageProps = {
  saved: BrowserSession;
  fresh: ShoppingItemsResponse;
  onResume: () => void;
  onFresh: () => void;
  onCancel: () => void;
};

export function MergePage({ saved, fresh, onResume, onFresh, onCancel }: MergePageProps) {
  const preview = previewMerge(saved, fresh.items);
  const major = isMajorChange(saved, preview);
  const freshIds = new Set(fresh.items.map((item) => item.id));
  const reopened = new Set(preview.requantified.map((entry) => entry.item.id));
  const kept = saved.items.filter(
    (item) => freshIds.has(item.id) && !reopened.has(item.id) && statusOf(saved, item.id) !== 'pending',
  ).length;
  const keptText = `${kept} checked or skipped ${kept === 1 ? 'item' : 'items'}`;
  const keepLabel = `Update and keep progress (${preview.added.length} new, ${preview.removed.length} removed, ${preview.changed.length} changed)`;
  const unchanged = isUnchanged(preview);

  const keepButton = (
    <button type="button" className={major ? 'btn btn-ghost' : 'btn btn-primary'} onClick={onResume}>
      {keepLabel}
    </button>
  );
  const freshButton = (
    <button type="button" className={major ? 'btn btn-primary' : 'btn btn-ghost'} onClick={onFresh}>
      {`Start fresh with the new list (${fresh.items.length} items)`}
    </button>
  );

  return (
    <div className="card stack">
      <h2>{major ? `${fresh.listName} changed a lot in Mealie` : `${fresh.listName} changed in Mealie`}</h2>
      {major ? (
        <p>
          Most of your saved items are no longer on this list, so starting fresh is recommended. Keeping progress would
          carry over {keptText}.
        </p>
      ) : (
        <p>Updating keeps {keptText} unchanged. Nothing changes until you choose.</p>
      )}
      {unchanged ? <p>Nothing in the list changed.</p> : null}
      {preview.added.length > 0 ? (
        <p>New: {preview.added.map((item) => item.name).join(', ')}</p>
      ) : null}
      {preview.removed.length > 0 ? (
        <p>Removed: {preview.removed.map((item) => item.name).join(', ')}</p>
      ) : null}
      {preview.changed.length > 0 ? (
        <p>Changed: {preview.changed.map((item) => item.name).join(', ')}</p>
      ) : null}
      {preview.requantified.length > 0 ? (
        <p className="hint">
          Quantity changed after you checked it, so it goes back to the to-buy list:{' '}
          {preview.requantified
            .map(({ item, before }) => `${item.name} (${before || 'no amount'} → ${item.quantityText || 'no amount'})`)
            .join(', ')}
        </p>
      ) : null}
      {major ? freshButton : keepButton}
      {major ? keepButton : freshButton}
      <button type="button" className="btn btn-ghost" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}
