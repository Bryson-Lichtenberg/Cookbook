import type { IngredientUnit, RecipeIngredientLine } from '../../shared/types.ts';
import { formatIngredient, formatQuantity, groupBySection } from '../../src/browse/ingredients.ts';

const cup: IngredientUnit = {
  name: 'cup',
  pluralName: 'cups',
  abbreviation: 'c',
  useAbbreviation: false,
  fraction: true,
};

const tablespoon: IngredientUnit = {
  name: 'tablespoon',
  pluralName: 'tablespoons',
  abbreviation: 'tbsp',
  useAbbreviation: true,
  fraction: true,
};

function line(partial: Partial<RecipeIngredientLine> & Pick<RecipeIngredientLine, 'display'>): RecipeIngredientLine {
  return { ...partial };
}

describe('ingredient formatting', () => {
  it('formats fractions, large numbers, and plain decimals', () => {
    expect(formatQuantity(0.5, true)).toBe('½');
    expect(formatQuantity(1 / 3, true)).toBe('⅓');
    expect(formatQuantity(2 / 3, true)).toBe('⅔');
    expect(formatQuantity(0.25, true)).toBe('¼');
    expect(formatQuantity(0.75, true)).toBe('¾');
    expect(formatQuantity(0.125, true)).toBe('⅛');
    expect(formatQuantity(0.375, true)).toBe('⅜');
    expect(formatQuantity(0.625, true)).toBe('⅝');
    expect(formatQuantity(0.875, true)).toBe('⅞');
    expect(formatQuantity(1.5, true)).toBe('1½');
    expect(formatQuantity(2.25, true)).toBe('2¼');
    expect(formatQuantity(1.505, true)).toBe('1½');
    expect(formatQuantity(1.5, false)).toBe('1.5');
    expect(formatQuantity(2, true)).toBe('2');
    expect(formatQuantity(1.1, true)).toBe('1.1');
    expect(formatQuantity(8.3, false)).toBe('8.3');
    expect(formatQuantity(10.2, true)).toBe('10');
    expect(formatQuantity(10.6, false)).toBe('11');
  });

  it('scales quantities and falls back to the Mealie display', () => {
    expect(
      formatIngredient(
        line({
          quantity: 1,
          unit: cup,
          food: 'onion',
          foodPlural: 'onions',
          note: 'diced',
          display: '1 cup onion, diced',
        }),
        1,
      ),
    ).toEqual({ amount: '1 cup', text: 'onion, diced' });

    expect(
      formatIngredient(
        line({
          quantity: 1,
          unit: cup,
          food: 'onion',
          foodPlural: 'onions',
          note: 'diced',
          display: '1 cup onion, diced',
        }),
        1.5,
      ),
    ).toEqual({ amount: '1½ cups', text: 'onions, diced' });

    expect(
      formatIngredient(
        line({ quantity: 2, unit: tablespoon, food: 'oil', display: '2 tbsp oil' }),
        1,
      ),
    ).toEqual({ amount: '2 tbsp', text: 'oil' });

    expect(formatIngredient(line({ display: 'Salt to taste' }), 1)).toEqual({
      amount: '',
      text: 'Salt to taste',
    });
    expect(formatIngredient(line({ display: 'Salt to taste' }), 2)).toEqual({
      amount: '',
      text: 'Salt to taste',
    });
    expect(
      formatIngredient(line({ food: 'salt', note: 'to taste', display: 'salt' }), 3),
    ).toEqual({ amount: '', text: 'salt, to taste' });
    expect(
      formatIngredient(line({ quantity: 1, unit: cup, display: '1 cup mystery' }), 2),
    ).toEqual({ amount: '2 cups', text: '1 cup mystery' });
    expect(
      formatIngredient(line({ quantity: 1, unit: cup, display: '1 cup mystery' }), 1),
    ).toEqual({ amount: '', text: '1 cup mystery' });
  });

  it('groups consecutive lines by section', () => {
    const sauce = line({ section: 'Sauce', display: 'a' });
    const sauceAgain = line({ section: 'Sauce', display: 'b' });
    const topping = line({ section: 'Topping', display: 'c' });
    const plain = line({ display: 'd' });
    const plainAgain = line({ display: 'e' });
    const sauceLater = line({ section: 'Sauce', display: 'f' });

    expect(groupBySection([sauce, sauceAgain, topping, plain, plainAgain])).toEqual([
      { section: 'Sauce', lines: [sauce, sauceAgain] },
      { section: 'Topping', lines: [topping] },
      { section: undefined, lines: [plain, plainAgain] },
    ]);
    expect(groupBySection([sauce, topping, sauceLater]).map((group) => group.section)).toEqual([
      'Sauce',
      'Topping',
      'Sauce',
    ]);
  });
});
