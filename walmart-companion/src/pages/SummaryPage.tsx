import { useState } from 'react';
import { WalmartLink } from '../components/WalmartLink.tsx';
import { sessionCounts, type BrowserSession } from '../lib/shoppingSession.ts';
import { WALMART_CART_URL } from '../lib/walmartLinks.ts';
import { isAndroid, WALMART_APP_INTENT_URL, type NavMode } from '../lib/walmartNav.ts';

type SummaryPageProps = {
  session: BrowserSession;
  navMode: NavMode;
  onReview: () => void;
  onFinishPending: () => void;
  onNewSession: () => void;
  onBackToLists: () => void;
};

function FinishShopping({ mode }: { mode: NavMode }) {
  return (
    <section className="stack finish-shopping">
      <h2>Finish shopping</h2>
      <WalmartLink className="btn btn-search" href={WALMART_CART_URL} mode={mode}>
        Open Walmart cart
      </WalmartLink>
      {isAndroid() ? (
        <>
          <a className="btn btn-ghost" href={WALMART_APP_INTENT_URL}>Open Walmart app</a>
          <p className="nav-hint">Opens the Walmart app to add extras and schedule pickup or delivery.</p>
        </>
      ) : null}
    </section>
  );
}

export function SummaryPage({
  session,
  navMode,
  onReview,
  onFinishPending,
  onNewSession,
  onBackToLists,
}: SummaryPageProps) {
  const [confirming, setConfirming] = useState(false);
  const counts = sessionCounts(session);
  const finished = counts.pending === 0;

  return (
    <div className="stack">
      {finished ? <FinishShopping mode={navMode} /> : null}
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
      {finished ? null : <FinishShopping mode={navMode} />}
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
