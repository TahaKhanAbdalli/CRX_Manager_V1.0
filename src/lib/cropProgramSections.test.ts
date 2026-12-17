import { describe, expect, it } from 'vitest';
import { compareProgramsForList, duplicateSectionName, unsavedRowSection, programItems, programSections } from './cropProgramSections';

const item = (section_name: string, product_id: string) => ({ product_id, product_name: product_id, rate: 1, rate_unit: 'gal', section_name, notes: '' });

describe('crop program sections', () => {
  it('groups saved items by section in first-seen order and saves them back flat under each section name', () => {
    const saved = [item('Burndown', 'a'), item('Pre-emerge corn', 'b'), item('Burndown', 'c')];
    const sections = programSections(saved);
    expect(sections.map((s) => [s.name, s.items.map((i) => i.product_id)])).toEqual([['Burndown', ['a', 'c']], ['Pre-emerge corn', ['b']]]);
    // Renaming a section renames every item in it; names are trimmed.
    sections[0].name = '  Burndown early ';
    expect(programItems(sections).map((i) => [i.section_name, i.product_id])).toEqual([
      ['Burndown early', 'a'], ['Burndown early', 'c'], ['Pre-emerge corn', 'b'],
    ]);
  });

  it('starts an empty program with one blank section', () => {
    expect(programSections([])).toEqual([expect.objectContaining({ name: '', items: [] })]);
  });

  it('finds two product-holding sections that share a name, ignoring case and spaces', () => {
    const sections = programSections([item('Fungicide corn', 'a'), item('Pre-emerge', 'b')]);
    expect(duplicateSectionName(sections)).toBeNull();
    sections[1].name = ' fungicide CORN ';
    expect(duplicateSectionName(sections)).toBe('fungicide CORN');
    // An empty section is dropped on save, so it cannot merge anything.
    expect(duplicateSectionName([...programSections([item('Burndown', 'a')]), { key: 'k', name: 'Burndown', items: [] }])).toBeNull();
  });

  it('counts an unnamed section as "Program pass", the name quote import gives it', () => {
    const sections = programSections([item('', 'a'), item('program PASS', 'b')]);
    expect(duplicateSectionName(sections)).toBe('program PASS');
    expect(duplicateSectionName(programSections([item('', 'a'), item('Burndown', 'b')]))).toBeNull();
  });

  it('finds a row with no product that still holds a typed note or rate, which a save would drop (#4127)', () => {
    const blank = { ...item('Burndown', ''), notes: '', rate: 0 };
    expect(unsavedRowSection(programSections([item('Burndown', 'a'), blank]))).toBeNull();
    expect(unsavedRowSection(programSections([item('Burndown', 'a'), { ...blank, notes: 'Spray early' }]))).toBe('Burndown');
    expect(unsavedRowSection(programSections([item('', 'a'), { ...blank, section_name: '', rate: 2 }]))).toBe('Section 1');
  });

  it('reads an older saved item with no section name as an unnamed section', () => {
    const legacy = [{ ...item('', 'a'), section_name: undefined as unknown as string }];
    expect(programSections(legacy).map((s) => [s.name, s.items[0].section_name])).toEqual([['', '']]);
  });
});

describe('compareProgramsForList', () => {
  it('sorts a mix of dated and undated programs without crashing: active first, newest first, undated last', () => {
    const programs = [
      { id: 'old-undated', is_active: true },
      { id: 'inactive-new', is_active: false, updated_at: '2026-12-15T00:00:00Z' },
      { id: 'older', is_active: true, updated_at: '2026-01-01T00:00:00Z' },
      { id: 'newer', is_active: true, updated_at: '2026-12-01T00:00:00Z' },
      { id: 'inactive-undated', is_active: false, updated_at: null },
    ];
    expect([...programs].sort(compareProgramsForList).map((p) => p.id))
      .toEqual(['newer', 'older', 'old-undated', 'inactive-new', 'inactive-undated']);
  });
});
