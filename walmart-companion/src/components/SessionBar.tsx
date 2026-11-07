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
};

export function SessionBar({
  session,
  busy,
  hasUpdate,
  listGone,
  onRefresh,
  onReviewUpdate,
  onChangeList,
}: SessionBarProps) {
  const mealie = session.source === 'mealie';
  return (
    <div className="session-bar">
      <div className="session-actions">
        {mealie ? (
          <button type="button" className="btn btn-ghost btn-compact" onClick={onRefresh} disabled={busy}>
            Refresh from Mealie
          </button>
        ) : null}
        <button type="button" className="btn btn-ghost btn-compact" onClick={onChangeList} disabled={busy}>
          Change list
        </button>
      </div>
      {mealie ? <p className="sync-note">Synced with Mealie {formatClockTime(session.fetchedAt)}</p> : null}
      {hasUpdate && !listGone ? (
        <div className="update-note" role="status">
          <span>{session.listName} changed in Mealie.</span>
          <button type="button" className="btn btn-primary btn-compact" onClick={onReviewUpdate} disabled={busy}>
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
