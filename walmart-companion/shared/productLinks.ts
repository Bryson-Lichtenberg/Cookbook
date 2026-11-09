// Product-link parsing and add-to-cart links, shared by the server and the UI.
// Owned by the orchestrator. Workers must not change this file; request changes instead.

import type { Retailer } from './types.ts';

export type ProductLink = {
  retailer: Retailer;
  productId: string;
  productName: string;
  productUrl: string;
};

export type ProductLinkResult =
  | { ok: true; link: ProductLink }
  /** A Walmart short link. Only the server can follow it; pass `url` to `parseProductLink` once resolved. */
  | { ok: false; reason: 'short_link'; url: string }
  | { ok: false; reason: 'no_link' | 'unsupported_site' | 'not_product' };

export const SHORT_LINK_HOSTS: readonly string[] = ['walmrt.us'];
export const MAX_PICK_QUANTITY = 24;
/** Items per add-to-cart link; keeps each URL well under phone browser limits. */
export const CART_LINK_MAX_ITEMS = 25;
export const WALMART_ADD_TO_CART_BASE = 'https://affil.walmart.com/cart/addToCart';

const RETAILER_HOSTS: Record<string, Retailer> = {
  'walmart.com': 'walmart',
  'www.walmart.com': 'walmart',
  'samsclub.com': 'samsclub',
  'www.samsclub.com': 'samsclub',
};
const PRODUCT_ORIGIN: Record<Retailer, string> = {
  walmart: 'https://www.walmart.com',
  samsclub: 'https://www.samsclub.com',
};
const PRODUCT_ID_RE = /^\d{5,15}$/;
const MAX_NAME_LENGTH = 200;

/** First http(s) URL in pasted text, e.g. "Check out this item https://www.walmart.com/ip/…". */
export function findUrl(text: string): URL | null {
  const match = /https?:\/\/[^\s<>"']+/i.exec(text);
  if (!match) return null;
  try {
    return new URL(match[0].replace(/[).,;!?]+$/, ''));
  } catch {
    return null;
  }
}

export function parseProductLink(text: string): ProductLinkResult {
  const url = findUrl(text);
  if (!url) return { ok: false, reason: 'no_link' };
  const host = url.hostname.toLowerCase();
  if (SHORT_LINK_HOSTS.includes(host)) return { ok: false, reason: 'short_link', url: url.toString() };
  if (host === 'goto.walmart.com') {
    const inner = url.searchParams.get('u');
    return inner ? parseProductLink(inner) : { ok: false, reason: 'not_product' };
  }
  const retailer = RETAILER_HOSTS[host];
  if (!retailer) return { ok: false, reason: 'unsupported_site' };
  const parts = url.pathname.split('/').filter((part) => part !== '');
  if (parts[0]?.toLowerCase() !== 'ip') return { ok: false, reason: 'not_product' };
  const rest = parts.slice(1);
  const idIndex = rest.findLastIndex((part) => PRODUCT_ID_RE.test(part));
  if (idIndex < 0) return { ok: false, reason: 'not_product' };
  const productId = rest[idIndex] ?? '';
  const slug = idIndex > 0 ? (rest[idIndex - 1] ?? '') : '';
  return {
    ok: true,
    link: {
      retailer,
      productId,
      productName: nameFromSlug(slug),
      productUrl: `${PRODUCT_ORIGIN[retailer]}/ip/${productId}`,
    },
  };
}

function nameFromSlug(slug: string): string {
  let text = slug;
  try {
    text = decodeURIComponent(slug);
  } catch {
    // Keep the raw slug when it is not valid percent-encoding.
  }
  if (PRODUCT_ID_RE.test(text) || text.toLowerCase() === 'seort') return '';
  return text.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH);
}

export type CartEntry = { productId: string; quantity: number };

/**
 * Walmart's public add-to-cart links, `CART_LINK_MAX_ITEMS` entries each. Opening one adds the items to (or raises
 * their quantity in) whatever Walmart cart that browser is signed in to. Repeated product ids are summed.
 */
export function walmartAddToCartUrls(entries: readonly CartEntry[]): string[] {
  const totals = new Map<string, number>();
  for (const { productId, quantity } of entries) {
    if (!PRODUCT_ID_RE.test(productId)) continue;
    const qty = Math.min(MAX_PICK_QUANTITY, Math.max(1, Math.trunc(quantity) || 1));
    totals.set(productId, Math.min(MAX_PICK_QUANTITY, (totals.get(productId) ?? 0) + qty));
  }
  const items = [...totals].map(([id, qty]) => `${id}|${qty}`);
  const urls: string[] = [];
  for (let start = 0; start < items.length; start += CART_LINK_MAX_ITEMS) {
    urls.push(`${WALMART_ADD_TO_CART_BASE}?items=${items.slice(start, start + CART_LINK_MAX_ITEMS).join(',')}`);
  }
  return urls;
}
