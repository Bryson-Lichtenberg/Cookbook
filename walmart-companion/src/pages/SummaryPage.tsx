import { useState } from 'react';
import type { ProductPick, Retailer, ShoppingItem } from '../../shared/types.ts';
import { QuickAdd, quickAddFor } from '../components/ProductPicks.tsx';
import { WalmartLink } from '../components/WalmartLink.tsx';
import type { QuickAddChunk } from '../lib/productPicks.ts';
import { effectiveRetailer, type RetailerPrefs } from '../lib/retailerPrefs.ts';
import { RETAILERS, retailerCartUrl, retailerName } from '../lib/retailers.ts';
import { sessionCounts, statusLabel, statusOf, type BrowserSession } from '../lib/shoppingSession.ts';
import { isAndroid, WALMART_APP_INTENT_URL, type NavMode } from '../lib/walmartNav.ts';

type SummaryPageProps = {
  session: BrowserSession;
  prefs: RetailerPrefs;
  picks: readonly ProductPick[];
  navMode: NavMode;
  onReview: () => void;
  onFinishPending: () => void;
  onNewSession: () => void;
  onAddToCart: (itemIds: readonly string[]) => void;
};

type StoreGroup = { retailer: Retailer; items: ShoppingItem[] };

function groupByStore(session: BrowserSession, prefs: RetailerPrefs): StoreGroup[] {
  return RETAILERS.map((retailer) => ({
    retailer,
    items: session.items.filter((item) => effectiveRetailer(session, prefs, item) === retailer),
  })).filter((group) => group.items.length > 0);
}

function itemCount(count: number): string {
  return count === 1 ? '1 item' : `${count} items`;
}

function FinishShopping({
  mode,
  stores,
  chunks,
  onAddToCart,
}: {
  mode: NavMode;
  stores: readonly Retailer[];
  chunks: readonly QuickAddChunk[];
  onAddToCart: (itemIds: readonly string[]) => void;
}) {
  return (
    <section className="stack finish-shopping">
      <h2>Finish shopping</h2>
      <QuickAdd chunks={chunks} mode={mode} onAddToCart={onAddToCart} className="quick-add" />
      {stores.map((retailer) => (
        <WalmartLink
          key={retailer}
          className={`btn btn-search btn-search-${retailer}`}
          href={retailerCartUrl(retailer)}
          mode={mode}
        >
          Open {retailerName(retailer)} cart
        </WalmartLink>
      ))}
      {stores.includes('walmart') && isAndroid() ? (
        <>
          <a className="btn btn-ghost" href={WALMART_APP_INTENT_URL}>Open Walmart app</a>
          <p className="nav-hint">Opens the Walmart app to add extras and schedule pickup or delivery.</p>
        </>
      ) : null}
    </section>
  );
}

function StoreGroups({ session, groups }: { session: BrowserSession; groups: readonly StoreGroup[] }) {
  return (
    <section className="stack" aria-label="Items by store">
      {groups.map(({ retailer, items }) => {
        const got = items.filter((item) => statusOf(session, item.id) === 'got-it').length;
        const skipped = items.filter((item) => statusOf(session, item.id) === 'skipped').length;
        const pending = items.length - got - skipped;
        return (
          <details key={retailer} className="card store-group">
            <summary>
              <span className="store-group-title">
                {retailerName(retailer)} — {itemCount(items.length)}
              </span>
              <span className="store-group-meta">
                {got} got it · {skipped} skipped · {pending} pending
              </span>
            </summary>
            <ul className="store-items">
              {items.map((item) => {
                const status = statusOf(session, item.id);
                return (
                  <li key={item.id}>
                    <span>{item.name}</span>
                    <span className="item-marks">
                      <span className={`badge badge-${status}`}>{statusLabel(status)}</span>
                      {session.statuses[item.id]?.addedToCartAt ? <span className="badge">Sent to cart</span> : null}
                    </span>
                  </li>
                );
              })}
            </ul>
          </details>
        );
      })}
    </section>
  );
}

export function SummaryPage({
  session,
  prefs,
  picks,
  navMode,
  onReview,
  onFinishPending,
  onNewSession,
  onAddToCart,
}: SummaryPageProps) {
  const [confirming, setConfirming] = useState(false);
  const counts = sessionCounts(session);
  const finished = counts.pending === 0;
  const groups = groupByStore(session, prefs);
  const stores: Retailer[] = groups.length > 0 ? groups.map((group) => group.retailer) : ['walmart'];
  const chunks = quickAddFor(session, prefs, picks);

  return (
    <div className="stack">
      {finished ? <FinishShopping mode={navMode} stores={stores} chunks={chunks} onAddToCart={onAddToCart} /> : null}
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
      {finished ? null : <FinishShopping mode={navMode} stores={stores} chunks={chunks} onAddToCart={onAddToCart} />}
      {groups.length > 0 ? <StoreGroups session={session} groups={groups} /> : null}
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
        Got it is your own confirmation that you handled the item. Stores show where you chose to shop, not
        what is in a cart. This app cannot see your Walmart or Sam's Club cart. Sent to cart means you tapped
        an add-to-cart link; Walmart may still have refused an item.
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
            Start a new session for this list? Got it, skipped, search edits, and trip-only store choices will be
            cleared. Remembered stores and Mealie will not be changed.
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
    </div>
  );
}
