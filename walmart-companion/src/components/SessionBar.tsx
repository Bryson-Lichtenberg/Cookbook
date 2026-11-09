import { useState } from 'react';
import type { BrowserSession } from '../lib/shoppingSession.ts';
import { formatClockTime } from '../lib/time.ts';

type SessionBarProps = {
  session: BrowserSession;
  busy: boolean;
  hasUpdate: boolean;
  listGone: boolean;
  onRefresh: () => void;
  onReviewUpdate: () => void;
  onChangeList: () => void;
  planListId?: string | null;
  onClearPlanList?: () => Promise<void>;
};

function sameListId(listId: string, planListId: string | null | undefined): boolean {
  if (!planListId) return false;
  return listId.toLowerCase() === planListId.toLowerCase();
}

export function SessionBar({
  session,
  busy,
  hasUpdate,
  listGone,
  onRefresh,
  onReviewUpdate,
  onChangeList,
  planListId = null,
  onClearPlanList,
}: SessionBarProps) {
  const [confirming, setConfirming] = useState(false);
  const [clearing, setClearing] = useState(false);
  const mealie = session.source === 'mealie';
  const canClear = mealie && onClearPlanList !== undefined && sameListId(session.listId, planListId);
  const locked = busy || clearing;

  async function confirmClear() {
    if (!onClearPlanList || clearing) return;
    setClearing(true);
    try {
      await onClearPlanList();
      setConfirming(false);
    } catch {
      // The shop records the error on its banner and keeps this session.
    } finally {
      setClearing(false);
    }
  }

  return (
    <div className="session-bar">
      <div className="session-actions">
        {mealie ? (
          <button type="button" className="btn btn-ghost btn-compact" onClick={onRefresh} disabled={locked}>
            Refresh from Mealie
          </button>
        ) : null}
        <button type="button" className="btn btn-ghost btn-compact" onClick={onChangeList} disabled={locked}>
          Change list
        </button>
      </div>
      {canClear && !confirming ? (
        <button
          type="button"
          className="btn btn-ghost btn-compact btn-danger-text"
          onClick={() => setConfirming(true)}
          disabled={locked}
        >
          Clear list
        </button>
      ) : null}
      {confirming ? (
        <div className="confirm stack session-clear" role="group" aria-label="Clear list">
          <p>
            {`Delete “${session.listName}” from Mealie and clear your Meal Plan? Anything you added to this list by hand is removed too.`}
          </p>
          <button type="button" className="btn btn-danger" onClick={() => void confirmClear()} disabled={locked}>
            Clear list and Meal Plan
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setConfirming(false)} disabled={locked}>
            Cancel
          </button>
        </div>
      ) : null}
      {mealie ? <p className="sync-note">Synced with Mealie {formatClockTime(session.fetchedAt)}</p> : null}
      {hasUpdate && !listGone ? (
        <div className="update-note" role="status">
          <span>{session.listName} changed in Mealie.</span>
          <button type="button" className="btn btn-primary btn-compact" onClick={onReviewUpdate} disabled={locked}>
            Review changes
          </button>
        </div>
      ) : null}
      {listGone ? (
        <p className="alert" role="alert">
          {session.listName} no longer exists in Mealie. Tap Change list to pick another list.
        </p>
      ) : null}
    </div>
  );
}
