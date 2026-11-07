import type { ShoppingItem } from '../../shared/types.ts';
import { mapShoppingItems } from '../../server/mapItems.ts';

const LIST = 'c9ef1722-de84-47d5-8778-603febff5d1d';

function mapOne(raw: unknown, recipes: Record<string, string> = {}): ShoppingItem {
  const items = mapShoppingItems([raw], LIST, new Map(Object.entries(recipes)));
  const item = items[0];
  if (!item) throw new Error('expected an item');
  return item;
}

describe('mapShoppingItems', () => {
  it('passes the Mealie food id through only for food-named items', () => {
    const linked = mapOne({ id: 'a', food: { id: ' food-123 ', name: 'ground beef' }, foodId: 'food-123' });
    expect(linked.foodId).toBe('food-123');
    const noId = mapOne({ id: 'b', food: { name: 'salt' } });
    expect(noId).not.toHaveProperty('foodId');
    const unnamedFood = mapOne({ id: 'c', food: { id: 'food-9', name: '  ' }, note: 'paper towels' });
    expect(unnamedFood.nameSource).toBe('note');
    expect(unnamedFood).not.toHaveProperty('foodId');
  });

  it('uses food, then note, then display with the leading number removed, then a fallback', () => {
    const fromFood = mapOne({
      id: 'food',
      food: { name: '  sea   salt ' },
      note: 'fine  grind',
      display: '1 sea salt',
      quantity: 1,
    });
    expect(fromFood.name).toBe('sea salt');
    expect(fromFood.nameSource).toBe('food');
    expect(fromFood.note).toBe('fine grind');
    expect(fromFood.searchTerm).toBe('sea salt');
    expect(fromFood.rawDisplay).toBe('1 sea salt');

    const fromNote = mapOne({
      id: 'note',
      food: null,
      note: '  olive   oil ',
      display: '1 olive oil',
      quantity: 1,
    });
    expect(fromNote.name).toBe('olive oil');
    expect(fromNote.nameSource).toBe('note');
    expect(fromNote.note).toBeUndefined();
    expect(fromNote.searchTerm).toBe('olive oil');

    const fromDisplay = mapOne({
      id: 'display',
      food: null,
      note: '   ',
      display: '1 xanthan gum',
      quantity: 1,
    });
    expect(fromDisplay.name).toBe('xanthan gum');
    expect(fromDisplay.nameSource).toBe('display');
    expect(fromDisplay.note).toBeUndefined();
    expect(fromDisplay.rawDisplay).toBe('1 xanthan gum');
    expect(fromDisplay.searchTerm).toBe('xanthan gum');

    const decimal = mapOne({ id: 'decimal', food: null, note: '', display: '1.5 lb butter' });
    expect(decimal.name).toBe('lb butter');
    expect(decimal.nameSource).toBe('display');

    const percent = mapOne({ id: 'percent', food: null, note: null, display: '2% milk' });
    expect(percent.name).toBe('2% milk');
    expect(percent.nameSource).toBe('display');

    const withUnit = mapOne({
      id: 'unit',
      food: null,
      note: '',
      display: '1.5 lb butter',
      quantity: 1.5,
      unit: { name: 'pound', abbreviation: 'lb', useAbbreviation: true },
    });
    expect(withUnit.name).toBe('butter');
    expect(withUnit.nameSource).toBe('display');
    expect(withUnit.quantityText).toBe('1.5 lb');

    const unitNotRepeated = mapOne({
      id: 'unit-2',
      food: null,
      note: '',
      display: '2 pounding mix',
      quantity: 2,
      unit: { name: 'pound' },
    });
    expect(unitNotRepeated.name).toBe('pounding mix');

    const onlyNumber = mapOne({ id: 'number', food: null, note: '', display: '3' });
    expect(onlyNumber.name).toBe('Unnamed item');
    expect(onlyNumber.nameSource).toBe('fallback');
    expect(onlyNumber.rawDisplay).toBe('3');

    const empty = mapOne({ id: 'empty', food: null, note: null, display: '   ' });
    expect(empty.name).toBe('Unnamed item');
    expect(empty.nameSource).toBe('fallback');
    expect(empty.note).toBeUndefined();
    expect(empty.rawDisplay).toBeUndefined();
    expect(empty.label).toBeUndefined();
    expect(empty.quantityText).toBe('');
  });

  it('formats quantities and chooses abbreviation or plural unit text', () => {
    expect(mapOne({ id: 'one', quantity: 1, unit: null }).quantityText).toBe('1');
    expect(mapOne({ id: 'int', quantity: 2, unit: null }).quantityText).toBe('2');
    expect(mapOne({ id: 'half', quantity: 1.5, unit: null }).quantityText).toBe('1.5');
    expect(mapOne({ id: 'quarter', quantity: 0.25, unit: null }).quantityText).toBe('0.25');
    expect(mapOne({ id: 'zero', quantity: 0, unit: null }).quantityText).toBe('');
    expect(mapOne({ id: 'negative', quantity: -1, unit: null }).quantityText).toBe('');

    const abbrev = {
      name: 'pound',
      pluralName: 'pounds',
      abbreviation: 'lb',
      pluralAbbreviation: 'lbs',
      useAbbreviation: true,
    };
    expect(mapOne({ id: 'abbr-one', quantity: 1, unit: abbrev }).quantityText).toBe('1 lb');
    expect(mapOne({ id: 'abbr-plural', quantity: 2, unit: abbrev }).quantityText).toBe('2 lbs');
    expect(mapOne({ id: 'abbr-fraction', quantity: 1.5, unit: abbrev }).quantityText).toBe('1.5 lbs');

    const named = {
      name: 'can',
      pluralName: 'cans',
      abbreviation: 'c',
      pluralAbbreviation: 'cs',
      useAbbreviation: false,
    };
    expect(mapOne({ id: 'name-one', quantity: 1, unit: named }).quantityText).toBe('1 can');
    expect(mapOne({ id: 'name-plural', quantity: 2, unit: named }).quantityText).toBe('2 cans');

    const missingPluralAbbr = { name: 'teaspoon', pluralName: 'teaspoons', abbreviation: 'tsp', useAbbreviation: true };
    expect(mapOne({ id: 'tsp', quantity: 2, unit: missingPluralAbbr }).quantityText).toBe('2 tsp');

    const blankAbbr = {
      name: 'cup',
      pluralName: 'cups',
      abbreviation: ' ',
      pluralAbbreviation: '',
      useAbbreviation: true,
    };
    expect(mapOne({ id: 'cups', quantity: 2, unit: blankAbbr }).quantityText).toBe('2 cups');

    expect(mapOne({ id: 'zero-unit', quantity: 0, unit: named }).quantityText).toBe('');
    expect(mapOne({ id: 'unit-only', unit: { name: 'bunch', useAbbreviation: false } }).quantityText).toBe('bunch');
    expect(
      mapOne({
        id: 'unit-only-plural-not-used',
        unit: { name: 'bunch', pluralName: 'bunches', useAbbreviation: false },
      }).quantityText,
    ).toBe('bunch');
  });

  it('rounds scaled quantities to three decimals', () => {
    expect(mapOne({ id: 'a', quantity: 1 / 3, display: '' }).quantityText).toBe('0.333');
    expect(mapOne({ id: 'b', quantity: 2.0000000001, display: '' }).quantityText).toBe('2');
  });

  it('keeps labels, checked state, and resolved recipe names', () => {
    const item = mapOne(
      {
        id: 'salt',
        food: { name: 'salt' },
        label: { name: '  Spices ' },
        checked: true,
        recipeReferences: [{ recipeId: 'known' }, { recipeId: 'missing' }, { recipeId: 'known' }],
        display: '1 salt',
      },
      { known: 'Vanilla Creami' },
    );
    expect(item.label).toBe('Spices');
    expect(item.checkedInMealie).toBe(true);
    expect(item.recipeNames).toEqual(['Vanilla Creami']);
    expect(item.listId).toBe(LIST);

    const unlabeled = mapOne({ id: 'plain', food: { name: 'milk' }, label: null, checked: false });
    expect(unlabeled.label).toBeUndefined();
    expect(unlabeled.checkedInMealie).toBe(false);
    expect(unlabeled.recipeNames).toBeUndefined();
  });

  it('sorts unchecked before checked, then position, label, name, and id', () => {
    const items = mapShoppingItems(
      [
        { id: 'e', food: { name: 'Eggs' }, position: 0, checked: true, label: { name: 'Dairy' } },
        { id: 'b', food: { name: 'Banana' }, position: 1, checked: false, label: { name: 'Produce' } },
        { id: 'c', food: { name: 'Zucchini' }, position: 1, checked: false, label: null },
        { id: 'a', food: { name: 'apple' }, position: 1, checked: false, label: { name: 'Produce' } },
        { id: 'd', food: { name: 'Dates' }, position: 1, checked: false, label: { name: 'dairy' } },
        { id: 'f', food: { name: 'Figs' }, position: 0, checked: false },
      ],
      LIST,
      new Map(),
    );
    expect(items.map((item) => item.id)).toEqual(['f', 'd', 'a', 'b', 'c', 'e']);
  });

  it('skips entries without an id, counts them, and still returns the rest', () => {
    const lines: string[] = [];
    const items = mapShoppingItems(
      [{ food: { name: 'ghost' } }, { id: '   ' }, { id: 'salt', food: null, note: '', display: '1 salt' }, 'nope', null],
      LIST,
      new Map(),
      (line) => lines.push(line),
    );
    expect(items.map((item) => item.name)).toEqual(['salt']);
    expect(lines).toEqual(['skipped 4 shopping item(s) missing id']);
  });
});
