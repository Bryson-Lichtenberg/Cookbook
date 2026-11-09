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
  | 'recipe_not_found'
  | 'plan_empty'
  | 'grocery_list_gone'
  | 'invalid_product_link'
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

// Recipes (read from Mealie, cached by the server).

export type FacetGroup = 'meal' | 'method' | 'use';

/**
 * A browse filter value. `inferred: false` means it comes straight from a Mealie tool, tag or the
 * cookbook/section the recipe was printed in. `inferred: true` means it was derived from instruction
 * text and must be labeled as such in the UI.
 */
export type RecipeFacet = {
  group: FacetGroup;
  value: string;
  inferred: boolean;
};

export type NutritionBasis = 'per serving' | 'per recipe' | 'unknown';

export type RecipeNutritionSummary = {
  basis: NutritionBasis;
  calories?: number;
  proteinGrams?: number;
};

/** What one batch (scale 1) makes, e.g. `{ quantity: 10, unit: 'servings' }` or `{ quantity: 6, unit: 'donuts' }`. */
export type RecipeYield = {
  quantity: number;
  unit: string;
};

export type RecipeSummary = {
  id: string;
  slug: string;
  name: string;
  /** Mealie image cache key. Absent when the recipe has no photo. */
  image?: string;
  /** Short display name of the source cookbook. */
  book?: string;
  /** Cookbook section, display-normalized. */
  section?: string;
  /** Mealie tags, display-normalized and de-duplicated. */
  tags: string[];
  /** Mealie tools (equipment). */
  tools: string[];
  yield?: RecipeYield;
  /** Minutes from Mealie times or the printed header time; the upper bound of a range. */
  totalMinutes?: number;
  /** Short human time, e.g. "30 min" or "15–20 min". */
  timeText?: string;
  nutrition?: RecipeNutritionSummary;
  facets: RecipeFacet[];
  /** Lowercased Mealie food names, for ingredient search. */
  foods: string[];
  /** ISO-8601 time the recipe was created in Mealie. */
  createdAt: string;
};

export type RecipeIndexResponse = {
  recipes: RecipeSummary[];
  fetchedAt: string;
  /** True when Mealie was unreachable and the server answered from its saved copy. */
  stale: boolean;
};

export type IngredientUnit = {
  name: string;
  pluralName?: string;
  abbreviation?: string;
  useAbbreviation: boolean;
  /** Mealie's "display as fraction" setting for the unit. */
  fraction: boolean;
};

export type RecipeIngredientLine = {
  /** Mealie ingredient title, the sub-heading this line starts or belongs to. */
  section?: string;
  /** Present only when Mealie has a quantity greater than 0. */
  quantity?: number;
  unit?: IngredientUnit;
  food?: string;
  foodPlural?: string;
  note?: string;
  /** Mealie's own display string at scale 1. */
  display: string;
};

export type RecipeStep = {
  section?: string;
  text: string;
};

export type RecipeNote = {
  title: string;
  text: string;
};

export type RecipeNutritionDetail = {
  basis: NutritionBasis;
  /** The nutrition text as printed in the cookbook, when recorded. */
  rawText?: string;
  /** Non-empty Mealie nutrition values in a fixed order, e.g. `{ label: 'Protein', value: '47 g' }`. */
  values: { label: string; value: string }[];
};

export type RecipeDetail = RecipeSummary & {
  description?: string;
  ingredients: RecipeIngredientLine[];
  steps: RecipeStep[];
  notes: RecipeNote[];
  nutritionDetail?: RecipeNutritionDetail;
  /** Link to the recipe in Mealie's own UI, when the public Mealie URL is configured. */
  mealieUrl?: string;
  /** Source PDF page(s), e.g. "29". */
  sourcePages?: string;
};

export type RecipeDetailResponse = {
  recipe: RecipeDetail;
};

/** Image sizes served by `GET /api/recipe-images/:recipeId/:size`. */
export type RecipeImageSize = 'tiny' | 'min' | 'original';

// Meal plan (stored by the server in STATE_DIR/meal-plan.json).

export type MealPlanEntry = {
  recipeId: string;
  /** Batch multiplier sent to Mealie as recipeIncrementQuantity. 1 = the recipe as printed. */
  scale: number;
  addedAt: string;
};

export type GroceryListLink = {
  listId: string;
  listName: string;
  createdAt: string;
  updatedAt: string;
  /** The plan entries the list was last built from. */
  entries: { recipeId: string; scale: number }[];
};

export type MealPlan = {
  id: string;
  createdAt: string;
  updatedAt: string;
  entries: MealPlanEntry[];
  groceryList?: GroceryListLink;
};

/** `current`: the linked list matches the plan. `outdated`: the plan changed after the list was built. */
export type GroceryStatus = 'none' | 'current' | 'outdated';

export type MealPlanResponse = {
  plan: MealPlan;
  groceryStatus: GroceryStatus;
  archivedPlans: number;
};

export type AddPlanRecipeRequest = {
  recipeId: string;
  scale?: number;
};

export type UpdatePlanRecipeRequest = {
  scale: number;
};

export type ReorderPlanRequest = {
  recipeIds: string[];
};

export type GroceryListRequest = {
  mode: 'create' | 'update';
};

/** Body of `POST /api/meal-plan/reset`. An empty body keeps the linked Mealie list. */
export type ResetPlanRequest = {
  deleteGroceryList?: boolean;
};

export type ResetPlanResponse = MealPlanResponse & {
  /** The linked Mealie list that was deleted (or was already gone). */
  deletedList?: { id: string; name: string };
};

export type GroceryListResponse = MealPlanResponse & {
  list: { id: string; name: string };
  action: 'created' | 'updated' | 'unchanged';
};

export type Retailer = 'walmart' | 'samsclub';

// Product picks (stored by the server in STATE_DIR/product-picks.json). One per key and retailer.

export type ProductPick = {
  /** `food:<Mealie food id>` or `name:<normalized item name>`, the same keys as remembered stores. */
  key: string;
  retailer: Retailer;
  /** Walmart US item id or Sam's Club product id: the number at the end of a `/ip/` link. */
  productId: string;
  /** Readable name from the link's slug. Empty when the link had no slug. */
  productName: string;
  /** Canonical product page, e.g. `https://www.walmart.com/ip/10450114`. */
  productUrl: string;
  /** Packages the add-to-cart link adds. Whole number from 1 to 24. */
  quantity: number;
  /** Shopping item name when saved, so the stored entry is readable. */
  itemName: string;
  updatedAt: string;
};

export type ProductPicksResponse = {
  picks: ProductPick[];
};

/** Body of `POST /api/product-picks`. The retailer comes from the link's site. */
export type SaveProductPickRequest = {
  key: string;
  itemName: string;
  /** Pasted text containing a product link; surrounding share text is ignored. */
  link: string;
  quantity?: number;
};

export type SaveProductPickResponse = ProductPicksResponse & {
  pick: ProductPick;
};

/** Body of `POST /api/product-picks/remove`. Removing a missing pick succeeds. */
export type RemoveProductPickRequest = {
  key: string;
  retailer: Retailer;
};

// Browser-only session state (localStorage). Never sent to the server.

export type SessionItemStatus = 'pending' | 'got-it' | 'skipped';

export type SessionItem = {
  itemId: string;
  status: SessionItemStatus;
  searchOverride?: string;
  /** Store chosen for this trip only. Unset means the remembered preference, else Walmart. */
  retailer?: Retailer;
  /** Set when the user tapped a store search. Informational only; never implies Got it. */
  lastSearchedAt?: string;
  /** Set when the user tapped an add-to-cart link that included this item. Walmart may still have refused it. */
  addedToCartAt?: string;
  updatedAt?: string;
};
