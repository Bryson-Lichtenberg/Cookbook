export const WALMART_CART_URL = 'https://www.walmart.com/cart';

/** User-tapped Walmart search. Never opened automatically and never framed. */
export function walmartSearchUrl(term: string): string {
  const url = new URL('https://www.walmart.com/search');
  url.searchParams.set('q', term.trim());
  return url.toString();
}
