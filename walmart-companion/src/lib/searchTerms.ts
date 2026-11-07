const UNITS = new Set([
  'lb',
  'lbs',
  'oz',
  'ounce',
  'ounces',
  'pound',
  'pounds',
  'g',
  'kg',
  'mg',
  'ml',
  'l',
  'liter',
  'liters',
  'litre',
  'litres',
  'cup',
  'cups',
  'tbsp',
  'tablespoon',
  'tablespoons',
  'tsp',
  'teaspoon',
  'teaspoons',
  'pt',
  'pint',
  'pints',
  'qt',
  'quart',
  'quarts',
  'gal',
  'gallon',
  'gallons',
  'can',
  'cans',
  'pkg',
  'pkgs',
  'package',
  'packages',
  'bag',
  'bags',
  'bunch',
  'bunches',
  'clove',
  'cloves',
  'head',
  'heads',
  'slice',
  'slices',
  'piece',
  'pieces',
  'pack',
  'packs',
  'jar',
  'jars',
  'bottle',
  'bottles',
  'box',
  'boxes',
  'carton',
  'cartons',
  'dozen',
]);

// Quantity, then a required space, so "2% milk", "7up", and "7-Up" stay intact.
const QUANTITY_PREFIX =
  /^(\d+\s+\d+\s*\/\s*\d+|\d+\s*\/\s*\d+|\d+\.\d+|\d+)(?=\s)\s+(.+)$/;
const UNIT_PREFIX = /^([A-Za-z]+)\s+(.+)$/;

/**
 * Trim, collapse whitespace, and strip one leading quantity plus an optional
 * known unit. Used only when a search phrase still has a quantity prefix.
 * The server already sends a clean name for Mealie items.
 */
export function cleanSearchTerm(input: string): string {
  const trimmed = input.trim().replace(/\s+/g, ' ');
  if (trimmed === '') return '';

  const match = QUANTITY_PREFIX.exec(trimmed);
  if (!match) return trimmed;

  const rest = match[2]?.trim() ?? '';
  if (rest === '' || UNITS.has(rest.toLowerCase())) return trimmed;

  const unitMatch = UNIT_PREFIX.exec(rest);
  if (!unitMatch) return rest;

  const unit = unitMatch[1]?.toLowerCase() ?? '';
  const afterUnit = unitMatch[2]?.trim() ?? '';
  if (UNITS.has(unit) && afterUnit !== '') return afterUnit;
  return rest;
}
