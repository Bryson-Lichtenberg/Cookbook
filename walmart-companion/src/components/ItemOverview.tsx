import type { BrowserSession } from '../lib/shoppingSession.ts';
import { statusLabel, statusOf } from '../lib/shoppingSession.ts';
import { effectiveRetailer, type RetailerPrefs } from '../lib/retailerPrefs.ts';
import { DEFAULT_RETAILER, retailerName } from '../lib/retailers.ts';

type ItemOverviewProps = {
  session: BrowserSession;
  prefs: RetailerPrefs;
  onJump: (itemId: string) => void;
  onClose: () => void;
};

export function ItemOverview({ session, prefs, onJump, onClose }: ItemOverviewProps) {
  return (
    <div className="overlay stack" role="dialog" aria-modal="true" aria-label="All items">
      <button type="button" className="btn btn-ghost" onClick={onClose}>
        Close
      </button>
      <h2>All items</h2>
      <div className="stack">
        {session.items.map((item) => {
          const status = statusOf(session, item.id);
          const changed = session.changedItemIds.includes(item.id);
          const retailer = effectiveRetailer(session, prefs, item);
          return (
            <button
              key={item.id}
              type="button"
              className="overview-row"
              aria-current={item.id === session.activeItemId ? 'true' : undefined}
              onClick={() => onJump(item.id)}
            >
              <span>{item.name}</span>
              <span className="badges">
                {retailer !== DEFAULT_RETAILER ? (
                  <span className={`badge badge-store-${retailer}`}>{retailerName(retailer)}</span>
                ) : null}
                <span className={`badge badge-${status}`}>{statusLabel(status)}</span>
                {changed ? <span className="badge">Changed</span> : null}
              </span>
            </button>
          );
        })}
      </div>
      {session.removedItems.length > 0 ? (
        <section>
          <h3>Removed from Mealie</h3>
          <ul className="plain-list">
            {session.removedItems.map((item) => (
              <li key={item.id}>{item.name}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
