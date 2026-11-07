import type { ShoppingItem, ShoppingItemsResponse } from '../../shared/types.ts';

export const DEMO_LIST_ID = 'demo';
export const DEMO_LIST_NAME = 'Demo: 5 ingredients';

export function demoItems(): ShoppingItem[] {
  return [
    {
      id: 'demo-chicken',
      listId: DEMO_LIST_ID,
      name: 'boneless skinless chicken breast',
      nameSource: 'food',
      quantityText: '1.5 lb',
      label: 'Meat',
      searchTerm: 'boneless skinless chicken breast',
      recipeNames: ['Weeknight chicken'],
      rawDisplay: '1.5 lb boneless skinless chicken breast',
    },
    {
      id: 'demo-milk',
      listId: DEMO_LIST_ID,
      name: '2% milk',
      nameSource: 'food',
      quantityText: '1 gal',
      label: 'Dairy',
      searchTerm: '2% milk',
    },
    {
      id: 'demo-half',
      listId: DEMO_LIST_ID,
      name: 'half & half',
      nameSource: 'food',
      quantityText: '1 pt',
      note: 'for coffee',
      label: 'Dairy',
      searchTerm: 'half & half',
    },
    {
      id: 'demo-jalapeno',
      listId: DEMO_LIST_ID,
      name: 'jalapeño peppers',
      nameSource: 'food',
      quantityText: '3',
      label: 'Produce',
      searchTerm: 'jalapeño peppers',
    },
    {
      id: 'demo-broth',
      listId: DEMO_LIST_ID,
      name: 'low-sodium chicken broth',
      nameSource: 'food',
      quantityText: '2 cans',
      note: '32 oz; vegetable broth OK',
      searchTerm: 'low-sodium chicken broth',
      rawDisplay: '2 cans low-sodium chicken broth',
      checkedInMealie: true,
    },
  ];
}

export function demoItemsResponse(fetchedAt: string): ShoppingItemsResponse {
  return {
    listId: DEMO_LIST_ID,
    listName: DEMO_LIST_NAME,
    items: demoItems(),
    fetchedAt,
  };
}
