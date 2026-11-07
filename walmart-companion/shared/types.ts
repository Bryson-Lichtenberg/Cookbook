// Shared API contract between the companion server and UI.
// Owned by the orchestrator. Workers must not change this file; request changes instead.

export type ShoppingListSummary = {
  id: string;
  name: string;
  /** Total items on the list (checked + unchecked), when the server could count them. */
  itemCount?: number;
};

export type ShoppingListsResponse = {
  lists: ShoppingListSummary[];
};

export type NameSource = 'food' | 'note' | 'display' | 'fallback';

export type ShoppingItem = {
  /** Stable Mealie shopping-list item ID. Session identity key. */
  id: string;
  listId: string;
  /** Best grounded human-readable name. Never invented. */
  name: string;
  /** Where `name` came from; anything other than 'food' deserves a "check this" hint. */
  nameSource: NameSource;
  /** Mealie food ID, when the item is linked to a food. Key for remembered store preferences. */
  foodId?: string;
  /** Quantity + unit for the shopper, e.g. "1.5 lb", "2 cans", "1". Empty string when unknown. */
  quantityText: string;
  note?: string;
  label?: string;
  checkedInMealie?: boolean;
  /** Initial Walmart search phrase, derived from `name`. The UI may override per session. */
  searchTerm: string;
  /** Names of recipes that contributed this item, when Mealie reports them. */
  recipeNames?: string[];
  /** Mealie's own `display` string, kept so unusual shapes stay visible. */
  rawDisplay?: string;
};

export type ShoppingItemsResponse = {
  listId: string;
  listName: string;
  items: ShoppingItem[];
  /** ISO-8601 timestamp of when the server fetched from Mealie. */
  fetchedAt: string;
};

export type SessionStatusResponse = {
  authenticated: boolean;
};

export type LoginRequest = {
  passcode: string;
};

export type ApiErrorCode =
  | 'unauthorized'
  | 'invalid_passcode'
  | 'rate_limited'
  | 'bad_request'
  | 'not_found'
  | 'list_not_found'
  | 'method_not_allowed'
  | 'forbidden_origin'
  | 'mealie_auth_failed'
  | 'mealie_unavailable'
  | 'mealie_bad_response'
  | 'internal_error';

export type ApiError = {
  error: ApiErrorCode;
  message: string;
  /** Only set with `rate_limited`. */
  retryAfterSeconds?: number;
};

// Browser-only session state (localStorage). Never sent to the server.

export type SessionItemStatus = 'pending' | 'got-it' | 'skipped';

export type Retailer = 'walmart' | 'samsclub';

export type SessionItem = {
  itemId: string;
  status: SessionItemStatus;
  searchOverride?: string;
  /** Store chosen for this trip only. Unset means the remembered preference, else Walmart. */
  retailer?: Retailer;
  /** Set when the user tapped a store search. Informational only; never implies Got it. */
  lastSearchedAt?: string;
  updatedAt?: string;
};
