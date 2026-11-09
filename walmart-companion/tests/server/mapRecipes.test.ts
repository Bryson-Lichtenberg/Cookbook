import type { RecipeDetail, RecipeFacet } from '../../shared/types.ts';
import { mapRecipe } from '../../server/recipes.ts';

const ID = '11111111-1111-4111-8111-111111111111';

function recipe(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID,
    slug: 'sample-recipe',
    name: 'Sample',
    createdAt: '2026-01-02T03:04:05.000Z',
    tags: [],
    tools: [],
    recipeIngredient: [],
    recipeInstructions: [],
    notes: [],
    recipeServings: 0,
    ...overrides,
  };
}

function mapped(raw: unknown, links?: { mealiePublicUrl?: string; groupSlug?: string }): RecipeDetail {
  const detail = mapRecipe(raw, links);
  expect(detail).not.toBeNull();
  if (!detail) throw new Error('missing recipe');
  return detail;
}

function facet(detail: RecipeDetail, group: RecipeFacet['group'], value: string): RecipeFacet | undefined {
  return detail.facets.find((item) => item.group === group && item.value === value);
}

describe('recipe mapping', () => {
  it('shortens book titles at the colon and drops a trailing Cookbook', () => {
    expect(mapped(recipe({ extras: { sourceBookTitle: 'Stealth Health: Indulgent & Nostalgic Foods, Made Healthier' } })).book).toBe(
      'Stealth Health',
    );
    expect(mapped(recipe({ extras: { sourceBookTitle: 'Stealth Health Meal Prep Cookbook' } })).book).toBe('Stealth Health Meal Prep');
    expect(mapped(recipe({ extras: { sourceBookTitle: 'Stealth Health Slow Cooker Cookbook' } })).book).toBe('Stealth Health Slow Cooker');
    expect(mapped(recipe({ extras: { sourceBookTitle: 'Fit Foodie Cookbook v2' } })).book).toBe('Fit Foodie Cookbook v2');
    expect(mapped(recipe({ extras: { sourceBookTitle: 'Creami Cravings: The Ultimate Ninja Creami Recipe Book' } })).book).toBe(
      'Creami Cravings',
    );
    expect(mapped(recipe({ extras: { sourceBookTitle: 'SHRED DONUTS' } })).book).toBe('SHRED DONUTS');
    expect(mapped(recipe({ extras: { sourceBookTitle: 'Consolidation test fixture (not a cookbook)' } })).book).toBe(
      'Consolidation test fixture (not a cookbook)',
    );
    expect(mapped(recipe()).book).toBeUndefined();
  });

  it('folds Dessert and Desserts and dedupes tags', () => {
    const detail = mapped(
      recipe({
        extras: { sourceSection: 'dessert' },
        tags: [{ name: 'Dessert' }, { name: 'Desserts' }, { name: 'Meals' }, { name: '  meals  ' }],
      }),
    );
    expect(detail.section).toBe('Desserts');
    expect(detail.tags).toEqual(['Desserts', 'Meals']);
  });

  it('picks yield from servings, then yield quantity, then items', () => {
    expect(mapped(recipe({ recipeServings: 4, recipeYieldQuantity: 6, recipeYield: 'donuts' })).yield).toEqual({
      quantity: 4,
      unit: 'servings',
    });
    expect(mapped(recipe({ recipeServings: 0, recipeYieldQuantity: 6, recipeYield: 'donuts' })).yield).toEqual({
      quantity: 6,
      unit: 'donuts',
    });
    expect(mapped(recipe({ recipeServings: 0, recipeYieldQuantity: 6, recipeYield: '  ' })).yield).toEqual({
      quantity: 6,
      unit: 'items',
    });
    expect(mapped(recipe({ recipeServings: 0, recipeYieldQuantity: 0 })).yield).toBeUndefined();
  });

  it('parses header time only after Mealie times, using the upper bound', () => {
    const header = mapped(
      recipe({
        notes: [{ title: 'Timing', text: 'Header cook time 15–20 minutes. Bake after that.' }],
      }),
    );
    expect(header.timeText).toBe('15–20 min');
    expect(header.totalMinutes).toBe(20);

    const hours = mapped(recipe({ notes: [{ title: 'timing', text: 'Header cook time 3–4 hours.' }] }));
    expect(hours.timeText).toBe('3–4 hr');
    expect(hours.totalMinutes).toBe(240);

    const ignored = mapped(
      recipe({
        prepTime: '5 minutes',
        notes: [{ title: 'Timing', text: 'Header cook time 30 minutes.' }],
      }),
    );
    expect(ignored.timeText).toBe('5 min');
    expect(ignored.totalMinutes).toBe(5);

    const buried = mapped(
      recipe({
        notes: [{ title: 'Timing', text: 'Bake first. Header cook time 30 minutes.' }],
      }),
    );
    expect(buried.totalMinutes).toBeUndefined();

    const wrongTitle = mapped(recipe({ notes: [{ title: 'Notes', text: 'Header cook time 30 minutes.' }] }));
    expect(wrongTitle.totalMinutes).toBeUndefined();

    expect(mapped(recipe({ totalTime: '30 mins' })).timeText).toBe('30 min');
    expect(mapped(recipe({ totalTime: '1 hr' }))).toMatchObject({ timeText: '1 hr', totalMinutes: 60 });
    expect(mapped(recipe({ totalTime: '6-7 hours' }))).toMatchObject({ timeText: '6–7 hr', totalMinutes: 420 });
    expect(mapped(recipe({ totalTime: '1 Hour and 30 Minutes' }))).toMatchObject({ timeText: '90 min', totalMinutes: 90 });
    expect(mapped(recipe({ cookTime: '4 - 6 hours' }))).toMatchObject({ timeText: '4–6 hr', totalMinutes: 360 });
    expect(mapped(recipe({ prepTime: '10 minutes', cookTime: '20 minutes' }))).toMatchObject({
      timeText: '30 min',
      totalMinutes: 30,
    });
    expect(mapped(recipe({ prepTime: '20-30 minutes', cookTime: '6-7 hours' }))).toMatchObject({
      timeText: '380–450 min',
      totalMinutes: 450,
    });
  });

  it('reads nutrition basis and plain numbers without recalculating', () => {
    const detail = mapped(
      recipe({
        extras: { nutritionBasis: 'per serving', nutritionRawText: 'Per serving / 515 Calories' },
        nutrition: {
          calories: '515',
          proteinContent: '47.5',
          carbohydrateContent: '12',
          fatContent: '10',
          saturatedFatContent: null,
          transFatContent: '',
          unsaturatedFatContent: '2',
          fiberContent: '3',
          sugarContent: '1 g',
          sodiumContent: '200',
          cholesterolContent: '  ',
        },
      }),
    );
    expect(detail.nutrition).toEqual({ basis: 'per serving', calories: 515, proteinGrams: 47.5 });
    expect(detail.nutritionDetail).toEqual({
      basis: 'per serving',
      rawText: 'Per serving / 515 Calories',
      values: [
        { label: 'Calories', value: '515' },
        { label: 'Protein', value: '47.5 g' },
        { label: 'Carbohydrates', value: '12 g' },
        { label: 'Fat', value: '10 g' },
        { label: 'Unsaturated fat', value: '2 g' },
        { label: 'Fiber', value: '3 g' },
        { label: 'Sugar', value: '1 g' },
        { label: 'Sodium', value: '200 mg' },
      ],
    });

    const perRecipe = mapped(
      recipe({ extras: { nutritionBasis: 'per recipe' }, nutrition: { calories: '900', proteinContent: '80' } }),
    );
    expect(perRecipe.nutrition).toEqual({ basis: 'per recipe', calories: 900, proteinGrams: 80 });
    expect(facet(perRecipe, 'use', 'High protein')).toBeUndefined();

    const unknown = mapped(recipe({ extras: { nutritionBasis: 'per bowl' }, nutrition: { calories: '10' } }));
    expect(unknown.nutrition?.basis).toBe('unknown');

    const missing = mapped(recipe({ nutrition: { calories: '100', proteinContent: '47 g' } }));
    expect(missing.nutrition).toEqual({ basis: 'unknown', calories: 100 });
    expect(missing.nutrition?.proteinGrams).toBeUndefined();
    expect(missing.nutritionDetail?.values).toEqual([
      { label: 'Calories', value: '100' },
      { label: 'Protein', value: '47 g' },
    ]);
    expect(mapped(recipe()).nutrition).toBeUndefined();
  });

  it('assigns every meal, method, and use facet from the contract', () => {
    const meals: { label: string; value: string; where?: 'tag' | 'section' }[] = [
      { label: 'Breakfast', value: 'Breakfast' },
      { label: 'Meals', value: 'Main' },
      { label: 'Proteins', value: 'Main' },
      { label: 'Burgers', value: 'Main' },
      { label: 'Pasta & Rice Dishes', value: 'Main' },
      { label: 'Pizza & Flatbreads', value: 'Main' },
      { label: 'Pizzas & Breads', value: 'Main' },
      { label: 'Sandwiches, Wraps & Quesadillas', value: 'Main' },
      { label: 'Burritos and More', value: 'Main' },
      { label: 'Chicken', value: 'Main' },
      { label: 'Chicken Nuggets', value: 'Main' },
      { label: 'Dinner', value: 'Main' },
      { label: 'Lunch', value: 'Main' },
      { label: 'Sushi & Spring Rolls', value: 'Main' },
      { label: 'Crunch Wraps & Tacos', value: 'Main' },
      { label: '500 Calorie Meal Prep', value: 'Main' },
      { label: 'Meal Prep Dishes', value: 'Main' },
      { label: 'Desserts', value: 'Dessert' },
      { label: 'Sundae Fun Day', value: 'Dessert' },
      { label: 'Splendid Soft Serve', value: 'Dessert' },
      { label: 'Crunchy Cereal Creations', value: 'Dessert' },
      { label: 'Base Flavors', value: 'Dessert' },
      { label: 'Quick Snacks', value: 'Snack' },
      { label: 'Sides', value: 'Sauce & side' },
      { label: 'Low Cal Sauces', value: 'Sauce & side' },
      { label: 'French Fries', value: 'Sauce & side' },
      { label: 'Coffee', value: 'Drink' },
      { label: 'Smoothies & Drinks', value: 'Drink' },
    ];
    for (const meal of meals) {
      const detail = mapped(recipe({ extras: { sourceSection: meal.label } }));
      expect(facet(detail, 'meal', meal.value)).toEqual({ group: 'meal', value: meal.value, inferred: false });
    }
    for (const quiet of ['Recipes', 'Fan Favorites', 'Unique Twists', 'Miscellaneous']) {
      expect(mapped(recipe({ extras: { sourceSection: quiet } })).facets.filter((item) => item.group === 'meal')).toEqual([]);
    }
    expect(facet(mapped(recipe({ tags: [{ name: 'Dessert' }] })), 'meal', 'Dessert')?.inferred).toBe(false);
    expect(facet(mapped(recipe({ tags: [{ name: 'Ninja Creami' }] })), 'meal', 'Dessert')).toEqual({
      group: 'meal',
      value: 'Dessert',
      inferred: false,
    });
    expect(facet(mapped(recipe({ tools: [{ name: 'Ninja Creami' }] })), 'meal', 'Dessert')).toBeUndefined();

    for (const tool of ['Slow Cooker', 'Air Fryer', 'Ninja Creami', 'Blender', 'Waffle Maker', 'Donut Pan']) {
      const detail = mapped(recipe({ tools: [{ name: tool }] }));
      expect(facet(detail, 'method', tool)).toEqual({ group: 'method', value: tool, inferred: false });
    }
    expect(mapped(recipe({ tools: [{ name: 'Food Processor' }] })).facets.filter((item) => item.group === 'method')).toEqual([]);
  });

  it('marks instruction and freezer flags as inferred and keeps structured flags literal', () => {
    const oven = mapped(recipe({ recipeInstructions: [{ text: 'Preheat the oven and bake for 10 minutes.' }] }));
    expect(facet(oven, 'method', 'Oven')).toEqual({ group: 'method', value: 'Oven', inferred: true });
    expect(facet(oven, 'method', 'No-cook')).toBeUndefined();

    const stove = mapped(recipe({ recipeInstructions: [{ text: 'Simmer in a skillet over medium heat.' }] }));
    expect(facet(stove, 'method', 'Stovetop')).toEqual({ group: 'method', value: 'Stovetop', inferred: true });

    const both = mapped(recipe({ recipeInstructions: [{ text: 'Bake, then simmer in a pot.' }] }));
    expect(facet(both, 'method', 'Oven')?.inferred).toBe(true);
    expect(facet(both, 'method', 'Stovetop')?.inferred).toBe(true);

    const raw = mapped(recipe({ recipeInstructions: [{ text: 'Stir together and serve.' }] }));
    expect(facet(raw, 'method', 'No-cook')).toEqual({ group: 'method', value: 'No-cook', inferred: true });
    expect(facet(mapped(recipe({ recipeInstructions: [{ text: 'Mash the potatoes.' }] })), 'method', 'Stovetop')).toBeUndefined();

    const cooker = mapped(
      recipe({ tools: [{ name: 'Slow Cooker' }], recipeInstructions: [{ text: 'Serve warm.' }] }),
    );
    expect(facet(cooker, 'method', 'Slow Cooker')?.inferred).toBe(false);
    expect(facet(cooker, 'method', 'No-cook')).toBeUndefined();

    const prepBook = mapped(recipe({ extras: { sourceBookTitle: 'Stealth Health Meal Prep Cookbook' } }));
    expect(facet(prepBook, 'use', 'Meal prep')).toEqual({ group: 'use', value: 'Meal prep', inferred: false });
    expect(facet(mapped(recipe({ extras: { sourceBookTitle: 'MEAL PREPPED' } })), 'use', 'Meal prep')?.inferred).toBe(false);
    expect(
      facet(mapped(recipe({ extras: { sourceSection: '500 Calorie Meal Prep' } })), 'use', 'Meal prep')?.inferred,
    ).toBe(false);
    expect(facet(mapped(recipe({ extras: { sourceSection: 'Meal Prep Dishes' } })), 'use', 'Meal prep')?.inferred).toBe(false);
    expect(facet(mapped(recipe({ extras: { sourceBookTitle: 'Stealth Health Slow Cooker Cookbook' } })), 'use', 'Meal prep')).toBe(
      undefined,
    );

    expect(facet(mapped(recipe({ totalTime: '30 minutes' })), 'use', 'Quick')).toEqual({
      group: 'use',
      value: 'Quick',
      inferred: false,
    });
    expect(facet(mapped(recipe({ totalTime: '15-20 minutes' })), 'use', 'Quick')).toBeTruthy();
    expect(facet(mapped(recipe({ totalTime: '31 minutes' })), 'use', 'Quick')).toBeUndefined();
    expect(facet(mapped(recipe({ totalTime: '20-45 minutes' })), 'use', 'Quick')).toBeUndefined();

    const protein = mapped(
      recipe({ extras: { nutritionBasis: 'per serving' }, nutrition: { proteinContent: '35', calories: '400' } }),
    );
    expect(facet(protein, 'use', 'High protein')).toEqual({ group: 'use', value: 'High protein', inferred: false });
    expect(
      facet(
        mapped(recipe({ extras: { nutritionBasis: 'per serving' }, nutrition: { proteinContent: '34.9' } })),
        'use',
        'High protein',
      ),
    ).toBeUndefined();
    expect(
      facet(mapped(recipe({ extras: { nutritionBasis: 'unknown' }, nutrition: { proteinContent: '40' } })), 'use', 'High protein'),
    ).toBeUndefined();

    const freezer = mapped(recipe({ notes: [{ title: 'Storage', text: 'Store leftovers in the freezer.' }] }));
    expect(facet(freezer, 'use', 'Freezer-friendly')).toEqual({ group: 'use', value: 'Freezer-friendly', inferred: true });
    expect(
      facet(
        mapped(recipe({ recipeInstructions: [{ text: 'Put the pint in the freezer overnight.' }] })),
        'use',
        'Freezer-friendly',
      ),
    ).toBeUndefined();
    expect(
      facet(
        mapped(recipe({ recipeInstructions: [{ text: 'Add to a gallon freezer bag and marinate.' }] })),
        'use',
        'Freezer-friendly',
      ),
    ).toBeUndefined();
    expect(
      facet(
        mapped(recipe({ notes: [{ title: 'Prep', text: 'Place the burritos in the freezer for meal prep.' }] })),
        'use',
        'Freezer-friendly',
      ),
    ).toBeTruthy();
  });

  it('drops TEST recipes and maps the detail fields', () => {
    expect(mapRecipe(recipe({ tags: [{ name: 'TEST' }] }))).toBeNull();
    expect(mapRecipe(recipe({ tags: [{ name: 'test' }] }))).toBeNull();
    expect(mapRecipe(recipe({ tags: [{ name: 'Testing' }] }))).not.toBeNull();

    const detail = mapped(
      recipe({
        image: 'EUeQ',
        description: '  A short one. ',
        dateAdded: '2026-01-01',
        createdAt: '',
        extras: { sourcePdfPages: '29', sourceSection: 'Breakfast' },
        recipeIngredient: [
          {
            quantity: 0,
            title: 'Sauce',
            note: '  to taste  ',
            display: 'salt to taste',
            food: { name: 'Salt', pluralName: null },
            unit: null,
          },
          {
            quantity: 1.5,
            title: ' Sauce ',
            note: '',
            display: '1.5 cups chicken breasts',
            food: { name: 'Chicken Breast', pluralName: 'chicken breasts' },
            unit: {
              name: 'cup',
              pluralName: 'cups',
              abbreviation: 'c',
              useAbbreviation: false,
              fraction: true,
            },
          },
          {
            quantity: 2,
            display: '2 tsp pepper',
            food: { name: 'salt' },
            unit: { name: 'teaspoon', useAbbreviation: true, fraction: false },
          },
        ],
        recipeInstructions: [
          { title: ' Batter ', text: '  Whisk it. ' },
          { title: '', text: '   ' },
          { title: 'Bake', text: 'Bake it.' },
        ],
        notes: [
          { title: 'Storage', text: 'Keep it cold.' },
          { title: ' ', text: 'nope' },
          { title: 'Empty', text: '   ' },
        ],
      }),
      { mealiePublicUrl: 'http://mealie.example/', groupSlug: 'home' },
    );
    expect(detail.image).toBe('EUeQ');
    expect(detail.description).toBe('A short one.');
    expect(detail.createdAt).toBe('2026-01-01');
    expect(detail.sourcePages).toBe('29');
    expect(detail.mealieUrl).toBe('http://mealie.example/g/home/r/sample-recipe');
    expect(detail.foods).toEqual(['salt', 'chicken breast']);
    expect(detail.ingredients).toEqual([
      { section: 'Sauce', note: 'to taste', display: 'salt to taste', food: 'Salt' },
      {
        section: 'Sauce',
        quantity: 1.5,
        display: '1.5 cups chicken breasts',
        food: 'Chicken Breast',
        foodPlural: 'chicken breasts',
        unit: { name: 'cup', pluralName: 'cups', abbreviation: 'c', useAbbreviation: false, fraction: true },
      },
      {
        quantity: 2,
        display: '2 tsp pepper',
        food: 'salt',
        unit: { name: 'teaspoon', useAbbreviation: true, fraction: false },
      },
    ]);
    expect(detail.steps).toEqual([
      { section: 'Batter', text: 'Whisk it.' },
      { section: 'Bake', text: 'Bake it.' },
    ]);
    expect(detail.notes).toEqual([{ title: 'Storage', text: 'Keep it cold.' }]);
    expect(mapped(recipe()).mealieUrl).toBeUndefined();
    expect(mapped(recipe({ image: '  ' })).image).toBeUndefined();
  });
});
