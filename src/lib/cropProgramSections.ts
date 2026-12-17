import type { ProgramItem } from './cropProgramHelpers';

/** One section of a program while editing; saved flat as items carrying section_name. */
export interface ProgramFormSection {
  key: string;
  name: string;
  items: ProgramItem[];
}

export const emptyProgramSection = (): ProgramFormSection => ({ key: crypto.randomUUID(), name: '', items: [] });

/** Saved items to sections, in the order each section first appears. */
export function programSections(items: ProgramItem[]): ProgramFormSection[] {
  const byName = new Map<string, ProgramFormSection>();
  for (const item of items) {
    const name = typeof item.section_name === 'string' ? item.section_name : ''; // older saves may lack it
    const section = byName.get(name) ?? { key: crypto.randomUUID(), name, items: [] };
    section.items.push({ ...item, section_name: name });
    byName.set(name, section);
  }
  return byName.size ? [...byName.values()] : [emptyProgramSection()];
}

/** Sections back to the saved flat item list; every item takes its section's (trimmed) name. */
export const programItems = (sections: ProgramFormSection[]): ProgramItem[] =>
  sections.flatMap((section) => section.items.map((item) => ({ ...item, section_name: section.name.trim() })));


/**
 * The first name two product-holding sections share (ignoring case and spaces), else null.
 * Saved flat, they would merge into one pass, and quote import also groups names case-blind.
 */
export function duplicateSectionName(sections: ProgramFormSection[]): string | null {
  const seen = new Set<string>();
  for (const section of sections) {
    if (!section.items.some((i) => i.product_id)) continue;
    // Quote import names an unnamed pass "Program pass" (quoteProgramImport.ts), so a blank name counts as that.
    const name = section.name.trim() || 'Program pass';
    const key = name.toLowerCase();
    if (seen.has(key)) return name;
    seen.add(key);
  }
  return null;
}

/** The section of the first row with no product that still holds a staff note or rate (a save drops such rows), else null. */
export function unsavedRowSection(sections: ProgramFormSection[]): string | null {
  const at = sections.findIndex((s) => s.items.some((i) => !i.product_id && (i.rate || i.notes?.trim())));
  return at < 0 ? null : sections[at].name.trim() || `Section ${at + 1}`;
}

/** List order: active first, then newest edit. Older saved programs may have no updated_at; they sort last instead of crashing the page. */
export const compareProgramsForList = (
  a: { is_active: boolean; updated_at?: string | null },
  b: { is_active: boolean; updated_at?: string | null },
): number => (a.is_active !== b.is_active ? (a.is_active ? -1 : 1) : (b.updated_at ?? '').localeCompare(a.updated_at ?? ''));
