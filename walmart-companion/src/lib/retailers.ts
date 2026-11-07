import type { Retailer } from '../../shared/types.ts';
import { WALMART_CART_URL, walmartSearchUrl } from './walmartLinks.ts';

export const RETAILERS: readonly Retailer[] = ['walmart', 'samsclub'];
export const DEFAULT_RETAILER: Retailer = 'walmart';
export const SAMS_CLUB_CART_URL = 'https://www.samsclub.com/cart';

const NAMES: Record<Retailer, string> = {
  walmart: 'Walmart',
  samsclub: "Sam's Club",
};

export function retailerName(retailer: Retailer): string {
  return NAMES[retailer];
}

/** User-tapped Sam's Club search. Same `?q=` shape as Walmart; never opened automatically. */
export function samsClubSearchUrl(term: string): string {
  const url = new URL('https://www.samsclub.com/search');
  url.searchParams.set('q', term.trim());
  return url.toString();
}

export function retailerSearchUrl(retailer: Retailer, term: string): string {
  return retailer === 'samsclub' ? samsClubSearchUrl(term) : walmartSearchUrl(term);
}

export function retailerCartUrl(retailer: Retailer): string {
  return retailer === 'samsclub' ? SAMS_CLUB_CART_URL : WALMART_CART_URL;
}
