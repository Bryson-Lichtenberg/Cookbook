import { useState } from 'react';
import type { ProductPick, ShoppingItem } from '../../shared/types.ts';
import { MAX_PICK_QUANTITY, walmartAddToCartUrls } from '../../shared/productLinks.ts';
import { explainError } from '../lib/api.ts';
import {
  pickFor,
  pickLabel,
  quickAddChunks,
  quickAddCandidates,
  quickAddHeading,
  quickAddLinkLabel,
  indexPicks,
  type QuickAddChunk,
} from '../lib/productPicks.ts';
import { canRemember, effectiveRetailer, type RetailerPrefs } from '../lib/retailerPrefs.ts';
import { retailerName } from '../lib/retailers.ts';
import type { BrowserSession } from '../lib/shoppingSession.ts';
import type { NavMode } from '../lib/walmartNav.ts';
import { WalmartLink } from './WalmartLink.tsx';

const LINK_HINT = 'On the product page, tap Share → Copy link (or copy the address bar), then paste it here.';

type QuickAddProps = {
  chunks: readonly QuickAddChunk[];
  mode: NavMode;
  onAddToCart: (itemIds: readonly string[]) => void;
  className?: string;
};

export function QuickAdd({ chunks, mode, onAddToCart, className = 'card quick-add' }: QuickAddProps) {
  if (chunks.length === 0) return null;
  const count = chunks.reduce((sum, chunk) => sum + chunk.itemIds.length, 0);
  return (
    <section className={className} aria-label="Remembered Walmart products">
      <p>{quickAddHeading(count)}</p>
      {chunks.map((chunk, index) => (
        <WalmartLink
          key={`${index}:${chunk.itemIds.join(',')}`}
          className="btn btn-primary"
          href={chunk.url}
          mode={mode}
          onOpen={() => onAddToCart(chunk.itemIds)}
        >
          {quickAddLinkLabel(index, chunk.itemIds.length, chunks.length)}
        </WalmartLink>
      ))}
    </section>
  );
}

export function quickAddFor(
  session: BrowserSession,
  prefs: RetailerPrefs,
  picks: readonly ProductPick[],
): QuickAddChunk[] {
  if (session.source !== 'mealie') return [];
  return quickAddChunks(quickAddCandidates(session, prefs, indexPicks(picks)));
}

type ItemProductPickProps = {
  session: BrowserSession;
  prefs: RetailerPrefs;
  picks: readonly ProductPick[];
  item: ShoppingItem;
  mode: NavMode;
  onSavePick: (item: ShoppingItem, link: string, quantity: number) => Promise<ProductPick>;
  onForgetPick: (pick: ProductPick) => Promise<void>;
  onAddToCart: (itemIds: readonly string[]) => void;
  onSearch: (itemId: string) => void;
};

function clampQuantity(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_PICK_QUANTITY, Math.max(1, Math.trunc(value)));
}

export function ItemProductPick({
  session,
  prefs,
  picks,
  item,
  mode,
  onSavePick,
  onForgetPick,
  onAddToCart,
  onSearch,
}: ItemProductPickProps) {
  const retailer = effectiveRetailer(session, prefs, item);
  const pick = session.source === 'mealie' && canRemember(item) ? pickFor(indexPicks(picks), item, retailer) : undefined;
  const [formOpen, setFormOpen] = useState(false);
  const [link, setLink] = useState('');
  const [quantityText, setQuantityText] = useState('1');
  const [saving, setSaving] = useState(false);
  const [forgetting, setForgetting] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  if (session.source !== 'mealie' || !canRemember(item)) return null;

  const store = retailerName(retailer);
  const showForm = pick === undefined || formOpen;
  const addUrl = pick?.retailer === 'walmart'
    ? walmartAddToCartUrls([{ productId: pick.productId, quantity: pick.quantity }])[0]
    : undefined;

  async function onSave() {
    setSaving(true);
    setNotice(null);
    try {
      const saved = await onSavePick(item, link, clampQuantity(Number(quantityText)));
      if (saved.retailer === retailer) {
        setNotice({ tone: 'ok', text: 'Saved. Next time, add it in one tap.' });
        setFormOpen(false);
        setLink('');
      } else {
        setNotice({
          tone: 'ok',
          text: `Saved for ${retailerName(saved.retailer)}. Switch this item's store to use it.`,
        });
        setFormOpen(true);
      }
    } catch (error) {
      setNotice({ tone: 'error', text: explainError(error) });
    } finally {
      setSaving(false);
    }
  }

  async function onForget() {
    if (!pick) return;
    setForgetting(true);
    setNotice(null);
    try {
      await onForgetPick(pick);
      setFormOpen(false);
      setLink('');
      setQuantityText('1');
    } catch (error) {
      setNotice({ tone: 'error', text: explainError(error) });
    } finally {
      setForgetting(false);
    }
  }

  function onChange() {
    setLink('');
    setQuantityText(String(pick?.quantity ?? 1));
    setNotice(null);
    setFormOpen(true);
  }

  return (
    <>
      {pick ? (
        <section className="card pick-card" aria-label={`Your usual ${store} product`}>
          <h3>Your usual {store} product</h3>
          <p className="pick-name">{pickLabel(pick)}</p>
          {pick.retailer === 'walmart' ? <p className="pick-qty">Adds {pick.quantity}</p> : null}
          {addUrl ? (
            <WalmartLink className="btn btn-primary" href={addUrl} mode={mode} onOpen={() => onAddToCart([item.id])}>
              Add to Walmart cart
            </WalmartLink>
          ) : (
            <WalmartLink className="btn btn-primary" href={pick.productUrl} mode={mode} onOpen={() => onSearch(item.id)}>
              Open product
            </WalmartLink>
          )}
          <div className="pick-actions">
            {addUrl ? (
              <WalmartLink className="btn btn-ghost btn-compact" href={pick.productUrl} mode={mode} onOpen={() => onSearch(item.id)}>
                View product
              </WalmartLink>
            ) : null}
            <button type="button" className="btn btn-ghost btn-compact" onClick={onChange} disabled={saving || forgetting}>
              Change
            </button>
            <button type="button" className="btn btn-ghost btn-compact" onClick={() => void onForget()} disabled={saving || forgetting}>
              Forget
            </button>
          </div>
        </section>
      ) : null}
      {showForm ? (
        <details className="card pick-form" open={formOpen}>
          <summary
            role="button"
            aria-expanded={formOpen}
            onClick={(event) => {
              event.preventDefault();
              setFormOpen((open) => !open);
            }}
          >
            Remember the product you picked
          </summary>
          <form
            className="pick-fields"
            onSubmit={(event) => {
              event.preventDefault();
              void onSave();
            }}
          >
            <p className="hint">{LINK_HINT}</p>
            <div>
              <label htmlFor={`product-link-${item.id}`}>Product link</label>
              <input
                id={`product-link-${item.id}`}
                type="text"
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={link}
                onChange={(event) => setLink(event.target.value)}
              />
            </div>
            <div>
              <label htmlFor={`pick-quantity-${item.id}`}>Packages to add</label>
              <input
                id={`pick-quantity-${item.id}`}
                type="number"
                inputMode="numeric"
                min={1}
                max={MAX_PICK_QUANTITY}
                step={1}
                value={quantityText}
                onChange={(event) => {
                  const raw = event.target.value;
                  if (raw.trim() === '') {
                    setQuantityText('');
                    return;
                  }
                  const parsed = Number(raw);
                  if (!Number.isFinite(parsed)) return;
                  setQuantityText(String(clampQuantity(parsed)));
                }}
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={saving || forgetting}>
              Save product
            </button>
          </form>
        </details>
      ) : null}
      {notice ? (
        <p className={notice.tone === 'error' ? 'alert' : 'hint'} role="status">{notice.text}</p>
      ) : null}
    </>
  );
}
