import { cleanSearchTerm } from '../../src/lib/searchTerms.ts';

describe('cleanSearchTerm', () => {
  it('strips a leading quantity and a known unit', () => {
    expect(cleanSearchTerm('1.5 lb chicken breast')).toBe('chicken breast');
    expect(cleanSearchTerm('1/2 cup sugar')).toBe('sugar');
    expect(cleanSearchTerm('2 cans black beans')).toBe('black beans');
    expect(cleanSearchTerm('1 1/2 cups flour')).toBe('flour');
    expect(cleanSearchTerm('  1.5   lb   chicken   breast ')).toBe('chicken breast');
  });

  it('leaves product names that only look numeric', () => {
    expect(cleanSearchTerm('2% milk')).toBe('2% milk');
    expect(cleanSearchTerm('  2%   milk ')).toBe('2% milk');
    expect(cleanSearchTerm('7up')).toBe('7up');
    expect(cleanSearchTerm('7-Up')).toBe('7-Up');
    expect(cleanSearchTerm('half & half')).toBe('half & half');
    expect(cleanSearchTerm('jalapeño')).toBe('jalapeño');
    expect(cleanSearchTerm('   jalapeño   ')).toBe('jalapeño');
  });

  it('keeps a term that is only a number', () => {
    expect(cleanSearchTerm('2')).toBe('2');
    expect(cleanSearchTerm('1/2')).toBe('1/2');
    expect(cleanSearchTerm('8.5')).toBe('8.5');
    expect(cleanSearchTerm('  42  ')).toBe('42');
  });

  it('does not return empty when stripping would remove the whole term', () => {
    expect(cleanSearchTerm('1.5 lb')).toBe('1.5 lb');
    expect(cleanSearchTerm('2 cans')).toBe('2 cans');
    expect(cleanSearchTerm('')).toBe('');
    expect(cleanSearchTerm('   ')).toBe('');
  });
});
