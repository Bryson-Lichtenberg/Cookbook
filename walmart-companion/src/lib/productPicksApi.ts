import type {
  ProductPick,
  ProductPicksResponse,
  RemoveProductPickRequest,
  Retailer,
  SaveProductPickRequest,
  SaveProductPickResponse,
} from '../../shared/types.ts';
import { MAX_PICK_QUANTITY } from '../../shared/productLinks.ts';
import { ClientError, isRecord, request, UNEXPECTED_RESPONSE_TEXT } from './api.ts';

function badResponse(): ClientError {
  return new ClientError('bad_response', UNEXPECTED_RESPONSE_TEXT, 200);
}

function isRetailer(value: unknown): value is Retailer {
  return value === 'walmart' || value === 'samsclub';
}

function parsePick(value: unknown): ProductPick | null {
  if (!isRecord(value)) return null;
  if (typeof value.key !== 'string' || value.key.length === 0) return null;
  if (!isRetailer(value.retailer)) return null;
  if (typeof value.productId !== 'string' || value.productId.length === 0) return null;
  if (typeof value.productName !== 'string') return null;
  if (typeof value.productUrl !== 'string' || value.productUrl.length === 0) return null;
  if (typeof value.itemName !== 'string') return null;
  if (typeof value.updatedAt !== 'string' || value.updatedAt.length === 0) return null;
  if (!Number.isInteger(value.quantity)) return null;
  const quantity = value.quantity as number;
  if (quantity < 1 || quantity > MAX_PICK_QUANTITY) return null;
  return {
    key: value.key,
    retailer: value.retailer,
    productId: value.productId,
    productName: value.productName,
    productUrl: value.productUrl,
    quantity,
    itemName: value.itemName,
    updatedAt: value.updatedAt,
  };
}

function parsePicks(value: unknown): ProductPicksResponse | null {
  if (!isRecord(value) || !Array.isArray(value.picks)) return null;
  const picks: ProductPick[] = [];
  for (const entry of value.picks) {
    const pick = parsePick(entry);
    if (!pick) return null;
    picks.push(pick);
  }
  return { picks };
}

function parseSave(value: unknown): SaveProductPickResponse | null {
  const picks = parsePicks(value);
  if (!picks || !isRecord(value)) return null;
  const pick = parsePick(value.pick);
  if (!pick) return null;
  return { picks: picks.picks, pick };
}

export async function getProductPicks(): Promise<ProductPicksResponse> {
  const body = await request('/api/product-picks');
  const parsed = parsePicks(body);
  if (!parsed) throw badResponse();
  return parsed;
}

export async function saveProductPick(req: SaveProductPickRequest): Promise<SaveProductPickResponse> {
  const body = await request('/api/product-picks', {
    method: 'POST',
    body: JSON.stringify(req),
  });
  const parsed = parseSave(body);
  if (!parsed) throw badResponse();
  return parsed;
}

export async function removeProductPick(req: RemoveProductPickRequest): Promise<ProductPicksResponse> {
  const body = await request('/api/product-picks/remove', {
    method: 'POST',
    body: JSON.stringify(req),
  });
  const parsed = parsePicks(body);
  if (!parsed) throw badResponse();
  return parsed;
}
