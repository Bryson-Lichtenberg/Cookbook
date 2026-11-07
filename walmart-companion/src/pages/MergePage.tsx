import type { ShoppingItemsResponse } from '../../shared/types.ts';
import type { BrowserSession } from '../lib/shoppingSession.ts';
import { previewMerge } from '../lib/shoppingSession.ts';

type MergePageProps = {
  saved: BrowserSession;
  fresh: ShoppingItemsResponse;
  onResume: () => void;
  onFresh: () => void;
  onCancel: () => void;
};

export function MergePage({ saved, fresh, onResume, onFresh, onCancel }: MergePageProps) {
  const preview = previewMerge(saved, fresh.items);
  const label = `Resume with updates (${preview.added.length} new, ${preview.removed.length} removed, ${preview.changed.length} changed)`;
  const unchanged = preview.added.length === 0 && preview.removed.length === 0 && preview.changed.length === 0;

  return (
    <div className="card stack">
      <h2>Saved session found</h2>
      <p>
        {fresh.listName} already has saved progress. Choose how to continue. Nothing is reset until you choose.
      </p>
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
      <button type="button" className="btn btn-primary" onClick={onResume}>
        {label}
      </button>
      <button type="button" className="btn btn-ghost" onClick={onFresh}>
        Start fresh
      </button>
      <button type="button" className="btn btn-ghost" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}
