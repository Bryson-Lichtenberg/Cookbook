import { showsRawDisplay } from '../../src/lib/itemDetails.ts';

describe('showsRawDisplay', () => {
  it('hides a raw display that only repeats the name or the quantity plus the name', () => {
    expect(showsRawDisplay({ name: 'salt', quantityText: '1', rawDisplay: '1 salt' })).toBe(false);
    expect(showsRawDisplay({ name: 'salt', quantityText: '1', rawDisplay: '1  Salt' })).toBe(false);
    expect(showsRawDisplay({ name: 'salt', quantityText: '1', rawDisplay: 'salt' })).toBe(false);
    expect(showsRawDisplay({ name: 'salt', quantityText: '1', rawDisplay: '1 kosher salt' })).toBe(true);
    expect(showsRawDisplay({ name: 'salt', quantityText: '', rawDisplay: '1 salt' })).toBe(true);
  });
});