import type {
  NameSource,
  Retailer,
  SessionItem,
  SessionItemStatus,
  ShoppingItem,
  ShoppingItemsResponse,
} from '../../shared/types.ts';
import { cleanSearchTerm } from './searchTerms.ts';

export type SessionSource = 'demo' | 'mealie';
export type SessionView = 'lists' | 'shop' | 'summary' | 'review';

/** Browser session stored under `walmart-companion:v1:session:<listId>`. */
export type BrowserSession = {
  version: 1;
  listId: string;
  listName: string;
  source: SessionSource;
  createdAt: string;
  updatedAt: string;
  fetchedAt: string;
  items: ShoppingItem[];
  statuses: Record<string, SessionItem>;
  activeItemId: string | null;
  removedItems: ShoppingItem[];
  /** Which screen to reopen. Additive so a reload restores the shopper, summary, or lists. */
  view: SessionView;
  /** Ids whose display fields changed on the last merge. */
  changedItemIds: string[];
};

export type SessionCounts = {
  gotIt: number;
  skipped: number;
  pending: number;
  removed: number;
  done: number;
  total: number;
};

export type MergePreview = {
  added: ShoppingItem[];
  removed: ShoppingItem[];
  changed: ShoppingItem[];
  /** Got-it items whose quantity changed. The merge sets them back to pending. */
  requantified: { item: ShoppingItem; before: string }[];
};

const NAME_SOURCES: readonly NameSource[] = ['food', 'note', 'display', 'fallback'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNameSource(value: unknown): value is NameSource {
  return typeof value === 'string' && NAME_SOURCES.includes(value as NameSource);
}

function isItemStatus(value: unknown): value is SessionItemStatus {
  return value === 'pending' || value === 'got-it' || value === 'skipped';
}

export function isRetailer(value: unknown): value is Retailer {
  return value === 'walmart' || value === 'samsclub';
}

function isView(value: unknown): value is SessionView {
  return value === 'lists' || value === 'shop' || value === 'summary' || value === 'review';
}

function isSource(value: unknown): value is SessionSource {
  return value === 'demo' || value === 'mealie';
}

export function parseShoppingItem(value: unknown): ShoppingItem | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || typeof value.listId !== 'string') return null;
  if (typeof value.name !== 'string' || typeof value.quantityText !== 'string') return null;
  if (typeof value.searchTerm !== 'string' || !isNameSource(value.nameSource)) return null;

  const item: ShoppingItem = {
    id: value.id,
    listId: value.listId,
    name: value.name,
    nameSource: value.nameSource,
    quantityText: value.quantityText,
    searchTerm: value.searchTerm,
  };
  if (typeof value.foodId === 'string') item.foodId = value.foodId;
  if (typeof value.note === 'string') item.note = value.note;
  if (typeof value.label === 'string') item.label = value.label;
  if (typeof value.checkedInMealie === 'boolean') item.checkedInMealie = value.checkedInMealie;
  if (typeof value.rawDisplay === 'string') item.rawDisplay = value.rawDisplay;
  if (Array.isArray(value.recipeNames)) {
    const names: string[] = [];
    for (const entry of value.recipeNames) {
      if (typeof entry !== 'string') return null;
      names.push(entry);
    }
    item.recipeNames = names;
  }
  return item;
}

function parseSessionItem(value: unknown): SessionItem | null {
  if (!isRecord(value) || typeof value.itemId !== 'string' || !isItemStatus(value.status)) return null;
  const item: SessionItem = { itemId: value.itemId, status: value.status };
  if (typeof value.searchOverride === 'string') item.searchOverride = value.searchOverride;
  if (isRetailer(value.retailer)) item.retailer = value.retailer;
  if (typeof value.lastSearchedAt === 'string') item.lastSearchedAt = value.lastSearchedAt;
  if (typeof value.addedToCartAt === 'string') item.addedToCartAt = value.addedToCartAt;
  if (typeof value.updatedAt === 'string') item.updatedAt = value.updatedAt;
  return item;
}

export function parseBrowserSession(value: unknown): BrowserSession | null {
  if (!isRecord(value) || value.version !== 1) return null;
  if (typeof value.listId !== 'string' || typeof value.listName !== 'string') return null;
  if (!isSource(value.source)) return null;
  if (typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') return null;
  if (typeof value.fetchedAt !== 'string') return null;
  if (!Array.isArray(value.items) || !Array.isArray(value.removedItems)) return null;
  if (!isRecord(value.statuses)) return null;

  const items: ShoppingItem[] = [];
  for (const entry of value.items) {
    const item = parseShoppingItem(entry);
    if (!item) return null;
    items.push(item);
  }
  const removedItems: ShoppingItem[] = [];
  for (const entry of value.removedItems) {
    const item = parseShoppingItem(entry);
    if (!item) return null;
    removedItems.push(item);
  }

  const statuses: Record<string, SessionItem> = {};
  for (const [key, entry] of Object.entries(value.statuses)) {
    const parsed = parseSessionItem(entry);
    if (parsed) statuses[key] = parsed;
  }

  let activeItemId: string | null = null;
  if (typeof value.activeItemId === 'string' || value.activeItemId === null) {
    activeItemId = value.activeItemId;
  }
  const changedItemIds = Array.isArray(value.changedItemIds)
    ? value.changedItemIds.filter((id): id is string => typeof id === 'string')
    : [];
  const view = isView(value.view) ? value.view : items.length > 0 ? 'shop' : 'lists';

  return {
    version: 1,
    listId: value.listId,
    listName: value.listName,
    source: value.source,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    fetchedAt: value.fetchedAt,
    items,
    statuses,
    activeItemId,
    removedItems,
    view,
    changedItemIds,
  };
}

function cloneItem(item: ShoppingItem): ShoppingItem {
  const copy: ShoppingItem = { ...item };
  if (item.recipeNames) copy.recipeNames = [...item.recipeNames];
  return copy;
}

function touch(session: BrowserSession, now: string, patch: Partial<BrowserSession>): BrowserSession {
  return { ...session, ...patch, version: 1, updatedAt: now };
}

function blank(value: string | undefined): string {
  return (value ?? '').trim();
}

function recipeKey(names: readonly string[] | undefined): string {
  return (names ?? []).join('\n');
}

export function sameDisplay(left: ShoppingItem, right: ShoppingItem): boolean {
  return (
    left.name === right.name &&
    left.nameSource === right.nameSource &&
    left.quantityText === right.quantityText &&
    blank(left.note) === blank(right.note) &&
    blank(left.label) === blank(right.label) &&
    Boolean(left.checkedInMealie) === Boolean(right.checkedInMealie) &&
    left.searchTerm === right.searchTerm &&
    blank(left.rawDisplay) === blank(right.rawDisplay) &&
    recipeKey(left.recipeNames) === recipeKey(right.recipeNames)
  );
}

export function statusOf(session: BrowserSession, itemId: string): SessionItemStatus {
  return session.statuses[itemId]?.status ?? 'pending';
}

export function statusLabel(status: SessionItemStatus): string {
  if (status === 'got-it') return 'Got it';
  if (status === 'skipped') return 'Skipped';
  return 'Pending';
}

export function sessionCounts(session: BrowserSession): SessionCounts {
  let gotIt = 0;
  let skipped = 0;
  let pending = 0;
  for (const item of session.items) {
    const status = statusOf(session, item.id);
    if (status === 'got-it') gotIt += 1;
    else if (status === 'skipped') skipped += 1;
    else pending += 1;
  }
  return {
    gotIt,
    skipped,
    pending,
    removed: session.removedItems.length,
    done: gotIt + skipped,
    total: session.items.length,
  };
}

export function activeItem(session: BrowserSession): ShoppingItem | null {
  if (session.items.length === 0) return null;
  return session.items.find((item) => item.id === session.activeItemId) ?? session.items[0] ?? null;
}

export function activePosition(session: BrowserSession): number {
  const index = session.items.findIndex((item) => item.id === session.activeItemId);
  if (index >= 0) return index + 1;
  return session.items.length > 0 ? 1 : 0;
}

export function searchPhrase(session: BrowserSession, item: ShoppingItem): string {
  const override = session.statuses[item.id]?.searchOverride;
  if (override !== undefined) return override;
  return item.nameSource === 'food' ? item.searchTerm : cleanSearchTerm(item.searchTerm);
}

export function wasSearched(session: BrowserSession, itemId: string): boolean {
  return typeof session.statuses[itemId]?.lastSearchedAt === 'string';
}

export function createSession(input: {
  listId: string;
  listName: string;
  source: SessionSource;
  items: readonly ShoppingItem[];
  fetchedAt: string;
  now?: string;
}): BrowserSession {
  const now = input.now ?? new Date().toISOString();
  const items = input.items.map(cloneItem);
  const statuses: Record<string, SessionItem> = {};
  for (const item of items) {
    statuses[item.id] = { itemId: item.id, status: 'pending', updatedAt: now };
  }
  return {
    version: 1,
    listId: input.listId,
    listName: input.listName,
    source: input.source,
    createdAt: now,
    updatedAt: now,
    fetchedAt: input.fetchedAt,
    items,
    statuses,
    activeItemId: items[0]?.id ?? null,
    removedItems: [],
    view: items.length > 0 ? 'shop' : 'summary',
    changedItemIds: [],
  };
}

/** Next item with `status`, searching forward from `fromId` and wrapping. Skips `fromId`. */
export function nextIdWithStatus(
  items: readonly ShoppingItem[],
  statuses: Readonly<Record<string, SessionItem>>,
  fromId: string | null,
  status: SessionItemStatus,
): string | null {
  if (items.length === 0) return null;
  const start = fromId === null ? -1 : items.findIndex((item) => item.id === fromId);
  if (start < 0) {
    for (const item of items) {
      if ((statuses[item.id]?.status ?? 'pending') === status) return item.id;
    }
    return null;
  }
  for (let step = 1; step < items.length; step += 1) {
    const item = items[(start + step) % items.length];
    if (item && (statuses[item.id]?.status ?? 'pending') === status) return item.id;
  }
  return null;
}

export function previousItemId(items: readonly ShoppingItem[], fromId: string | null): string | null {
  if (items.length === 0) return null;
  const start = fromId === null ? 0 : items.findIndex((item) => item.id === fromId);
  const index = start <= 0 ? items.length - 1 : start - 1;
  return items[index]?.id ?? null;
}

export function previousIdWithStatus(
  items: readonly ShoppingItem[],
  statuses: Readonly<Record<string, SessionItem>>,
  fromId: string | null,
  status: SessionItemStatus,
): string | null {
  if (items.length === 0) return null;
  const start = fromId === null ? -1 : items.findIndex((item) => item.id === fromId);
  if (start < 0) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item && (statuses[item.id]?.status ?? 'pending') === status) return item.id;
    }
    return null;
  }
  for (let step = 1; step < items.length; step += 1) {
    const item = items[(start - step + items.length) % items.length];
    if (item && (statuses[item.id]?.status ?? 'pending') === status) return item.id;
  }
  return null;
}

export function applyStatus(
  session: BrowserSession,
  itemId: string,
  status: 'got-it' | 'skipped',
  now: string,
): BrowserSession {
  const current = session.statuses[itemId] ?? { itemId, status: 'pending' as const };
  const statuses: Record<string, SessionItem> = {
    ...session.statuses,
    [itemId]: { ...current, itemId, status, updatedAt: now },
  };
  if (session.view === 'review') {
    const next = nextIdWithStatus(session.items, statuses, itemId, 'skipped');
    if (status === 'got-it' && !next) {
      return touch(session, now, { statuses, activeItemId: itemId, view: 'summary' });
    }
    return touch(session, now, { statuses, activeItemId: next ?? itemId, view: 'review' });
  }
  const next = nextIdWithStatus(session.items, statuses, itemId, 'pending');
  if (!next) return touch(session, now, { statuses, activeItemId: itemId, view: 'summary' });
  return touch(session, now, { statuses, activeItemId: next, view: 'shop' });
}

export function goBack(session: BrowserSession, now: string): BrowserSession {
  if (session.view === 'review') {
    const prev = previousIdWithStatus(session.items, session.statuses, session.activeItemId, 'skipped');
    if (!prev || prev === session.activeItemId) return session;
    return touch(session, now, { activeItemId: prev, view: 'review' });
  }
  const prev = previousItemId(session.items, session.activeItemId);
  if (!prev || prev === session.activeItemId) return session;
  return touch(session, now, { activeItemId: prev, view: 'shop' });
}

export function jumpTo(session: BrowserSession, itemId: string, now: string): BrowserSession {
  if (!session.items.some((item) => item.id === itemId)) return session;
  return touch(session, now, { activeItemId: itemId, view: 'shop' });
}

export function enterReview(session: BrowserSession, now: string): BrowserSession | null {
  const first = session.items.find((item) => statusOf(session, item.id) === 'skipped');
  if (!first) return null;
  return touch(session, now, { view: 'review', activeItemId: first.id });
}

export function showSummary(session: BrowserSession, now: string): BrowserSession {
  return touch(session, now, { view: 'summary' });
}

export function backToLists(session: BrowserSession, now: string): BrowserSession {
  return touch(session, now, { view: 'lists' });
}

export function finishPending(session: BrowserSession, now: string): BrowserSession {
  const next = session.items.find((item) => statusOf(session, item.id) === 'pending');
  if (!next) return touch(session, now, { view: 'summary' });
  return touch(session, now, { view: 'shop', activeItemId: next.id });
}

export function openSavedSession(session: BrowserSession, now: string): BrowserSession {
  if (session.view === 'shop' || session.view === 'review' || session.view === 'summary') return session;
  const pending = session.items.some((item) => statusOf(session, item.id) === 'pending');
  const view: SessionView = session.items.length > 0 && pending ? 'shop' : 'summary';
  return touch(session, now, { view });
}

export function setSearchOverride(
  session: BrowserSession,
  itemId: string,
  override: string,
  now: string,
): BrowserSession {
  const current = session.statuses[itemId] ?? { itemId, status: 'pending' as const };
  return touch(session, now, {
    statuses: {
      ...session.statuses,
      [itemId]: { ...current, itemId, searchOverride: override, updatedAt: now },
    },
  });
}

export function clearSearchOverride(session: BrowserSession, itemId: string, now: string): BrowserSession {
  const current = session.statuses[itemId];
  if (!current || current.searchOverride === undefined) return session;
  const next: SessionItem = { ...current, updatedAt: now };
  delete next.searchOverride;
  return touch(session, now, {
    statuses: { ...session.statuses, [itemId]: next },
  });
}

/** The trip's store for an item: this session's choice, else the remembered one, else Walmart. */
export function retailerOf(session: BrowserSession, itemId: string, remembered?: Retailer): Retailer {
  return session.statuses[itemId]?.retailer ?? remembered ?? 'walmart';
}

/** Sets or clears (`null`) this session's store choice. Never changes status. */
export function setRetailer(
  session: BrowserSession,
  itemId: string,
  retailer: Retailer | null,
  now: string,
): BrowserSession {
  const current = session.statuses[itemId] ?? { itemId, status: 'pending' as const };
  if ((current.retailer ?? null) === retailer) return session;
  const next: SessionItem = { ...current, itemId, updatedAt: now };
  if (retailer === null) delete next.retailer;
  else next.retailer = retailer;
  return touch(session, now, { statuses: { ...session.statuses, [itemId]: next } });
}

/**
 * Marks each listed item Got it, using the same per-item transitions as `applyStatus`
 * (including moving to the summary when the last pending item is finished), and records the tap.
 */
export function markAddedToCart(session: BrowserSession, itemIds: readonly string[], now: string): BrowserSession {
  const wanted = new Set(itemIds);
  let next = session;
  for (const item of session.items) {
    if (!wanted.has(item.id)) continue;
    next = applyStatus(next, item.id, 'got-it', now);
    const current = next.statuses[item.id];
    if (!current) continue;
    next = {
      ...next,
      statuses: {
        ...next.statuses,
        [item.id]: { ...current, addedToCartAt: now },
      },
    };
  }
  return next;
}

/** Records the search tap. Does not change status. */
export function markSearched(session: BrowserSession, itemId: string, now: string): BrowserSession {
  const current = session.statuses[itemId] ?? { itemId, status: 'pending' as const };
  return touch(session, now, {
    statuses: {
      ...session.statuses,
      [itemId]: { ...current, itemId, status: current.status, lastSearchedAt: now, updatedAt: now },
    },
  });
}

export function previewMerge(session: BrowserSession, freshItems: readonly ShoppingItem[]): MergePreview {
  const oldById = new Map(session.items.map((item) => [item.id, item]));
  const freshIds = new Set(freshItems.map((item) => item.id));
  const added: ShoppingItem[] = [];
  const changed: ShoppingItem[] = [];
  const requantified: MergePreview['requantified'] = [];
  for (const item of freshItems) {
    const previous = oldById.get(item.id);
    if (!previous) added.push(item);
    else if (!sameDisplay(previous, item)) {
      changed.push(item);
      if (previous.quantityText !== item.quantityText && statusOf(session, item.id) === 'got-it') {
        requantified.push({ item, before: previous.quantityText });
      }
    }
  }
  const removed = session.items.filter((item) => !freshIds.has(item.id));
  return { added, removed, changed, requantified };
}

export function isUnchanged(preview: MergePreview): boolean {
  return preview.added.length === 0 && preview.removed.length === 0 && preview.changed.length === 0;
}

/** More than half of the saved items are gone, so the saved progress mostly no longer applies. */
export function isMajorChange(session: BrowserSession, preview: MergePreview): boolean {
  return session.items.length > 0 && preview.removed.length * 2 > session.items.length;
}

/**
 * Records a fetch that found no changes. `updatedAt` stays the time of the last shopping progress.
 * Food IDs are copied from `freshItems` so sessions saved before IDs were sent pick them up.
 */
export function markFetched(
  session: BrowserSession,
  fetchedAt: string,
  freshItems: readonly ShoppingItem[] = [],
): BrowserSession {
  const foodIds = new Map(freshItems.map((item) => [item.id, item.foodId]));
  let patched = false;
  const items = session.items.map((item) => {
    const foodId = foodIds.get(item.id);
    if (!foodIds.has(item.id) || foodId === item.foodId) return item;
    patched = true;
    const copy = cloneItem(item);
    if (foodId === undefined) delete copy.foodId;
    else copy.foodId = foodId;
    return copy;
  });
  return patched ? { ...session, fetchedAt, items } : { ...session, fetchedAt };
}

/**
 * Match by item id only. Unchanged and changed items keep their status, except a got-it item whose
 * quantity changed goes back to pending so the extra amount is not missed. New items are pending.
 */
export function applyMerge(
  session: BrowserSession,
  fresh: ShoppingItemsResponse,
  now: string,
): BrowserSession {
  const preview = previewMerge(session, fresh.items);
  const freshIds = new Set(fresh.items.map((item) => item.id));
  const oldIds = new Set(session.items.map((item) => item.id));
  const requantifiedIds = new Set(preview.requantified.map((entry) => entry.item.id));
  const statuses: Record<string, SessionItem> = {};
  for (const item of fresh.items) {
    if (!oldIds.has(item.id)) {
      statuses[item.id] = { itemId: item.id, status: 'pending', updatedAt: now };
      continue;
    }
    const existing = session.statuses[item.id];
    if (!existing) {
      statuses[item.id] = { itemId: item.id, status: 'pending', updatedAt: now };
    } else if (requantifiedIds.has(item.id)) {
      statuses[item.id] = { ...existing, itemId: item.id, status: 'pending', updatedAt: now };
    } else {
      statuses[item.id] = { ...existing, itemId: item.id };
    }
  }
  const removedItems = [
    ...session.removedItems.filter(
      (item) => !freshIds.has(item.id) && !preview.removed.some((gone) => gone.id === item.id),
    ),
    ...preview.removed.map(cloneItem),
  ];
  const items = fresh.items.map(cloneItem);
  const activeStillThere = session.activeItemId !== null && freshIds.has(session.activeItemId);
  const firstPending = items.find((item) => (statuses[item.id]?.status ?? 'pending') === 'pending');
  const activeItemId = activeStillThere ? session.activeItemId : (firstPending?.id ?? items[0]?.id ?? null);
  return {
    ...session,
    listName: fresh.listName,
    updatedAt: now,
    fetchedAt: fresh.fetchedAt,
    items,
    statuses,
    activeItemId,
    removedItems,
    changedItemIds: preview.changed.map((item) => item.id),
    view: items.length > 0 ? 'shop' : 'summary',
    version: 1,
  };
}
