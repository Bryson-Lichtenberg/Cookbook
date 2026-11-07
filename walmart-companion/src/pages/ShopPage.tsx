import { useEffect, useState } from 'react';
import type { ShoppingItem } from '../../shared/types.ts';
import { copyText } from '../lib/clipboard.ts';
import { showsRawDisplay } from '../lib/itemDetails.ts';
import {
  activeItem,
  activePosition,
  searchPhrase,
  sessionCounts,
  statusLabel,
  statusOf,
  wasSearched,
  type BrowserSession,
} from '../lib/shoppingSession.ts';
import { WALMART_CART_URL, walmartSearchUrl } from '../lib/walmartLinks.ts';
import type { NavMode } from '../lib/walmartNav.ts';
import { ItemOverview } from '../components/ItemOverview.tsx';
import { NavModeField } from '../components/NavModeField.tsx';
import { ProgressBar } from '../components/ProgressBar.tsx';
import { WalmartLink } from '../components/WalmartLink.tsx';

type ShopPageProps = {
  session: BrowserSession;
  busy: boolean;
  overview: boolean;
  onPhrase: (itemId: string, value: string) => void;
  onResetPhrase: (itemId: string) => void;
  onSearch: (itemId: string) => void;
  onGotIt: () => void;
  onSkip: () => void;
  onBack: () => void;
  onJump: (itemId: string) => void;
  onSummary: () => void;
  onRefresh: () => void;
  onCloseOverview: () => void;
  onOpenOverview: () => void;
  navMode: NavMode;
  onNavMode: (mode: NavMode) => void;
};

export function ShopPage({
  session,
  busy,
  overview,
  onPhrase,
  onResetPhrase,
  onSearch,
  onGotIt,
  onSkip,
  onBack,
  onJump,
  onSummary,
  onRefresh,
  onCloseOverview,
  onOpenOverview,
  navMode,
  onNavMode,
}: ShopPageProps) {
  const item = activeItem(session);
  if (!item) return <p>This list has no items.</p>;
  return (
    <ShopItem
      key={item.id}
      session={session}
      item={item}
      busy={busy}
      overview={overview}
      onPhrase={onPhrase}
      onResetPhrase={onResetPhrase}
      onSearch={onSearch}
      onGotIt={onGotIt}
      onSkip={onSkip}
      onBack={onBack}
      onJump={onJump}
      onSummary={onSummary}
      onRefresh={onRefresh}
      onCloseOverview={onCloseOverview}
      onOpenOverview={onOpenOverview}
      navMode={navMode}
      onNavMode={onNavMode}
    />
  );
}

type ShopItemProps = ShopPageProps & { item: ShoppingItem };

function ShopItem({
  session,
  item,
  busy,
  overview,
  onPhrase,
  onResetPhrase,
  onSearch,
  onGotIt,
  onSkip,
  onBack,
  onJump,
  onSummary,
  onRefresh,
  onCloseOverview,
  onOpenOverview,
  navMode,
  onNavMode,
}: ShopItemProps) {
  const [copyNote, setCopyNote] = useState<string | null>(null);
  const phrase = searchPhrase(session, item);
  const status = statusOf(session, item.id);
  const counts = sessionCounts(session);
  const position = activePosition(session);
  const searched = wasSearched(session, item.id);
  const hasOverride = session.statuses[item.id]?.searchOverride !== undefined;

  useEffect(() => {
    setCopyNote(null);
  }, [item.id]);

  async function onCopy() {
    const ok = await copyText(phrase);
    setCopyNote(ok ? 'Copied' : 'Copy failed — long-press the search box');
  }

  return (
    <>
      <div className="shop" aria-hidden={overview ? true : undefined}>
        <p className="shop-kicker" aria-live="polite">
          <span className="eyebrow">{session.listName}</span>
          <span className="step">Item {position} of {counts.total}</span>
        </p>
        <ProgressBar done={counts.done} total={counts.total} />
        <h2 className="item-name">{item.name}</h2>
        {item.quantityText.trim() !== '' ? <p className="need">Need: {item.quantityText}</p> : null}
        <div>
          <label htmlFor="search-phrase">Search phrase</label>
          <input
            id="search-phrase"
            type="text"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={phrase}
            onChange={(event) => onPhrase(item.id, event.target.value)}
          />
        </div>
        <div className="search-row">
          <WalmartLink
            className="btn btn-search"
            href={walmartSearchUrl(phrase.trim() || item.name)}
            mode={navMode}
            onOpen={() => onSearch(item.id)}
          >
            {searched ? 'Search again' : 'Search Walmart'}
          </WalmartLink>
          <button type="button" className="btn btn-ghost btn-copy" onClick={() => void onCopy()}>
            Copy search
          </button>
        </div>
        {copyNote ? <p role="status">{copyNote}</p> : null}
        <div className="shop-meta">
          <div className="badges">
            <span className={`badge badge-${status}`}>{statusLabel(status)}</span>
            {item.checkedInMealie ? <span className="badge">Checked in Mealie</span> : null}
            {session.changedItemIds.includes(item.id) ? <span className="badge">Changed in Mealie</span> : null}
          </div>
          {session.view === 'review' ? <p className="hint">Reviewing skipped items</p> : null}
          {item.note && item.note.trim() !== '' ? <p>Note: {item.note}</p> : null}
          {item.label && item.label.trim() !== '' ? <p>Label: {item.label}</p> : null}
          {item.recipeNames && item.recipeNames.length > 0 ? <p>For: {item.recipeNames.join(', ')}</p> : null}
          {item.nameSource !== 'food' ? (
            <p className="hint">Check the search phrase. This name did not come from a Mealie food.</p>
          ) : null}
          {showsRawDisplay(item) ? <p className="details">Details: {item.rawDisplay}</p> : null}
        </div>
        <div className="secondary-actions">
          {hasOverride ? (
            <button type="button" className="btn btn-ghost btn-compact" onClick={() => onResetPhrase(item.id)}>
              Reset search phrase
            </button>
          ) : null}
          <button type="button" className="btn btn-ghost btn-compact" onClick={onOpenOverview}>
            View all items
          </button>
          <button type="button" className="btn btn-ghost btn-compact" onClick={onSummary}>
            View summary
          </button>
          {session.source === 'mealie' ? (
            <button type="button" className="btn btn-ghost btn-compact" onClick={onRefresh} disabled={busy}>
              Refresh from Mealie
            </button>
          ) : null}
          <WalmartLink className="btn btn-ghost btn-compact" href={WALMART_CART_URL} mode={navMode}>
            Open Walmart cart
          </WalmartLink>
        </div>
        <NavModeField mode={navMode} onChange={onNavMode} />
        {busy ? <p role="status">Loading list…</p> : null}
      </div>
      {overview ? null : (
        <div className="action-bar">
          <button type="button" className="btn btn-ghost btn-back" onClick={onBack}>Back</button>
          <button type="button" className="btn btn-good" onClick={onGotIt}>Got it</button>
          <button type="button" className="btn btn-skip" onClick={onSkip}>Skip</button>
        </div>
      )}
      {overview ? <ItemOverview session={session} onJump={onJump} onClose={onCloseOverview} /> : null}
    </>
  );
}
