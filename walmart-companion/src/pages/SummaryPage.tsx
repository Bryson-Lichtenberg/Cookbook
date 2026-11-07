import { useState } from 'react';
import { sessionCounts, type BrowserSession } from '../lib/shoppingSession.ts';
import { WALMART_CART_URL } from '../lib/walmartLinks.ts';

type SummaryPageProps = {
  session: BrowserSession;
  onReview: () => void;
  onFinishPending: () => void;
  onNewSession: () => void;
  onBackToLists: () => void;
};

export function SummaryPage({
  session,
  onReview,
  onFinishPending,
  onNewSession,
  onBackToLists,
}: SummaryPageProps) {
  const [confirming, setConfirming] = useState(false);
  const counts = sessionCounts(session);

  return (
    <div className="stack">
      <h2>{session.listName}</h2>
      <dl className="counts">
        <div>
          <dt>Got it</dt>
          <dd>{counts.gotIt}</dd>
        </div>
        <div>
          <dt>Skipped</dt>
          <dd>{counts.skipped}</dd>
        </div>
        <div>
          <dt>Pending</dt>
          <dd>{counts.pending}</dd>
        </div>
        {counts.removed > 0 ? (
          <div>
            <dt>Removed</dt>
            <dd>{counts.removed}</dd>
          </div>
        ) : null}
      </dl>
      {session.removedItems.length > 0 ? (
        <section className="card">
          <h3>Removed from Mealie</h3>
          <ul className="plain-list">
            {session.removedItems.map((item) => (
              <li key={item.id}>{item.name}</li>
            ))}
          </ul>
        </section>
      ) : null}
      <p>
        Got it is your own confirmation that you handled the item. This app cannot see your Walmart cart.
      </p>
      <button type="button" className="btn btn-primary" onClick={onReview} disabled={counts.skipped === 0}>
        Review skipped
      </button>
      <button type="button" className="btn btn-ghost" onClick={onFinishPending} disabled={counts.pending === 0}>
        Finish pending
      </button>
      <a className="btn btn-search" href={WALMART_CART_URL} target="_blank" rel="noopener noreferrer">
        Open Walmart cart
      </a>
      {confirming ? (
        <div className="confirm stack">
          <p>
            Start a new session for this list? Got it, skipped, and search edits will be cleared. Mealie will not be changed.
          </p>
          <button type="button" className="btn btn-good" onClick={onNewSession}>
            Confirm new session
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </div>
      ) : (
        <button type="button" className="btn btn-ghost" onClick={() => setConfirming(true)}>
          New session
        </button>
      )}
      <button type="button" className="btn btn-ghost" onClick={onBackToLists}>
        Back to lists
      </button>
    </div>
  );
}
