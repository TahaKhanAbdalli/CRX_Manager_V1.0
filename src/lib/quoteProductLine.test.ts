import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { Product } from '../types';
import { assignQuoteProduct, rateSwitchNote } from './quoteProductLine';

const product: Product = {
  id: 'new-product', product_name: 'Liquid test product', is_active: true,
  sku: null, category: null, use_timings: [], vendor: null, manufacturer: null,
  container_size: null, container_unit: null, container_type: null,
  epa_registration: null, is_rup: false, signal_word: null, rei_hours: null, phi_days: null,
  product_form: 'liquid', inventory_unit: 'Gal', unit_size: '2.5 Gal',
  current_cost: 4, tier1_price: 10, tier2_price: 0, tier3_price: null, pricing_version: 1,
  tier1_price_per_acre: null, tier2_price_per_acre: null, tier3_price_per_acre: null,
  suggested_rate: '32 fl oz', rate_per_acre: 32, rate_unit: 'fl oz',
  max_label_rate: null, max_label_rate_unit: null,
  notes: 'Legacy note', quoting_notes: ' Quote note ', internal_notes: 'Staff only',
  created_at: '', updated_at: '',
};

describe('hand picker field mapping (proof 4)', () => {
  // Expectations come from QuoteBuilder.assignProduct, before its recalculation or picker logic.
  it('matches hand-entered fields on a new line with a stated zero tier price', () => {
    const { product: assigned, ...mapped } = assignQuoteProduct({
      _key: 'blank', product_id: '', actual_rate: null, acres: null, sort_order: 1, total_price: 0,
    }, product, 2);
    expect(assigned).toBe(product);
    expect(mapped).toEqual({
      _key: 'blank', acres: null, actual_rate: 32, current_cost: 4, notes: 'Quote note',
      price_override: null, price_per_unit: 0, price_unit: 'Gal', product_id: 'new-product',
      rate_unit: 'fl oz', sort_order: 1, suggested_rate: '32 fl oz', total_price: 0, unit_size: 'Gal',
    });
  });

  it('matches the hand picker when swapping a seed product onto a saved line', () => {
    const saved = {
      _key: 'existing', id: 'saved-row', product_id: 'old-product', product, sort_order: 3,
      notes: 'Old note', actual_rate: 12, rate_unit: 'oz', acres: 40, acres_source: 'typed',
      acres_confirmed: true, price_override: 21, current_cost: 8, calc_mode: 'units_direct' as const, total_units_needed: 15,
    };
    const seed: Product = {
      ...product, id: 'seed', product_form: 'seed', inventory_unit: 'Lb', rate_per_acre: null,
      current_cost: null, quoting_notes: ' ', notes: ' Seed note ', suggested_rate: '',
    };
    const { product: assigned, ...mapped } = assignQuoteProduct(saved, seed, 3);
    expect(assigned).toBe(seed);
    expect(mapped).toEqual({
      _key: 'existing', acres: 40, acres_confirmed: true, acres_source: 'typed', actual_rate: null,
      calc_mode: 'rate_acres', current_cost: 0, id: 'saved-row', notes: 'Seed note',
      price_override: null, price_per_unit: 10, price_unit: 'Lb', product_id: 'seed',
      rate_unit: 'Lb', sort_order: 3, suggested_rate: null, total_units_needed: null, unit_size: 'Lb',
    });
    expect(saved.price_override).toBe(21);
  });

  it('uses an each product’s stock spelling and keeps its explicit zero rate', () => {
    const each: Product = { ...product, id: 'each', product_form: 'each', inventory_unit: 'eA', rate_per_acre: 0 };
    expect(assignQuoteProduct({ actual_rate: 12 }, each, 1)).toEqual({
      actual_rate: 0, product_id: 'each', product: each, notes: 'Quote note', price_per_unit: 10,
      price_override: null, current_cost: 4, suggested_rate: '32 fl oz', rate_unit: 'eA',
      unit_size: 'eA', price_unit: 'eA',
    });
  });
});

describe('rate after a product switch (PR 8, Mason 2026-12-08)', () => {
  const typed = { product_id: 'old-product', actual_rate: 32 };
  it('loads the new product default rate, never the old typed rate', () => {
    expect(assignQuoteProduct(typed, { ...product, rate_per_acre: 1 }, 1).actual_rate).toBe(1);
    expect(assignQuoteProduct(typed, { ...product, rate_per_acre: null }, 1).actual_rate).toBeNull();
  });
  it('loads the replacement rate and unit together', () => {
    const switched = assignQuoteProduct({ product_id: 'other', actual_rate: 32, rate_unit: 'fl oz' }, { ...product, rate_per_acre: 0.25, rate_unit: 'Gal' }, 1);
    expect([switched.actual_rate, switched.rate_unit]).toEqual([0.25, 'Gal']);
  });
  it('uses the catalog unit on first assignment, including when there is no default rate', () => {
    const unassigned = { product_id: '', actual_rate: 5, rate_unit: 'Lb' };
    const noDefault = assignQuoteProduct(unassigned, { ...product, rate_per_acre: null, rate_unit: null }, 1);
    expect([noDefault.actual_rate, noDefault.rate_unit]).toEqual([5, null]);
    const unitOnly = assignQuoteProduct(unassigned, { ...product, rate_per_acre: null, rate_unit: 'Gal' }, 1);
    expect([unitOnly.actual_rate, unitOnly.rate_unit]).toEqual([5, 'Gal']);
    const withDefault = assignQuoteProduct(unassigned, { ...product, rate_per_acre: 24 }, 1);
    expect([withDefault.actual_rate, withDefault.rate_unit]).toEqual([24, 'fl oz']);
  });
  it('never copies suggested_rate into the rate', () => {
    const line = assignQuoteProduct({ actual_rate: null }, { ...product, rate_per_acre: null, suggested_rate: '24 fl oz' }, 1);
    expect(line.actual_rate).toBeNull();
    expect(line.suggested_rate).toBe('24 fl oz');
  });
  it('words the note', () => {
    const before = { actual_rate: 32, rate_unit: 'fl oz' };
    expect(rateSwitchNote(before, { actual_rate: 1, rate_unit: 'pt' })).toBe('Rate changed from 32 fl oz to 1 pt');
    expect(rateSwitchNote(before, { actual_rate: null, rate_unit: 'pt' })).toBe('Enter a rate for this product');
    expect(rateSwitchNote(before, { actual_rate: 32, rate_unit: 'fl oz' })).toBeUndefined();
    expect(rateSwitchNote({ actual_rate: null, rate_unit: null }, { actual_rate: 1, rate_unit: 'pt' })).toBeUndefined();
    expect(rateSwitchNote({ actual_rate: null, rate_unit: null }, { actual_rate: null, rate_unit: null })).toBe('Enter a rate for this product');
    expect(rateSwitchNote({ actual_rate: null, rate_unit: null }, { actual_rate: 1, rate_unit: 'pt' }, true)).toBe('Typed quantity cleared. Quantity now uses 1 pt per acre');
    expect(rateSwitchNote(before, { actual_rate: null, rate_unit: 'pt' }, true)).toBe('Typed quantity cleared. Enter a rate for this product');
  });
  it('a replacement drops a typed quantity and works it out from rate and acres (Mason 2026-12-12, #3563)', () => {
    const typedQty = { product_id: 'old-product', actual_rate: null, calc_mode: 'units_direct' as const, total_units_needed: 10 };
    const line = assignQuoteProduct(typedQty, product, 1);
    expect([line.calc_mode, line.total_units_needed, line.actual_rate]).toEqual(['rate_acres', null, 32]);
    // A blank line's typed quantity has no old product to belong to, so it stays.
    const fresh = assignQuoteProduct({ ...typedQty, product_id: '' }, product, 1);
    expect([fresh.calc_mode, fresh.total_units_needed]).toEqual(['units_direct', 10]);
  });
});

function parse(file: string) {
  return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

function find<T extends ts.Node>(root: ts.Node, test: (node: ts.Node) => node is T): T {
  const walk = (node: ts.Node): T | undefined => test(node) ? node : ts.forEachChild(node, walk);
  const found = walk(root);
  if (!found) throw new Error(`Expected matching declaration in ${root.getSourceFile().fileName}`);
  return found;
}

function variable(root: ts.Node, name: string) {
  const declaration = find(root, (node): node is ts.VariableDeclaration =>
    ts.isVariableDeclaration(node) && node.name.getText() === name);
  if (!declaration.initializer) throw new Error(`Expected initializer for ${name}`);
  return declaration.initializer;
}

function functionBody(source: ts.SourceFile, name: string) {
  return find(source, (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name);
}

function returnedObject(root: ts.Node) {
  const result = find(root, (node): node is ts.ReturnStatement => ts.isReturnStatement(node)).expression;
  if (!result || !ts.isObjectLiteralExpression(result)) throw new Error('Expected a returned object literal');
  return result;
}

function fields(object: ts.Expression) {
  if (!ts.isObjectLiteralExpression(object)) throw new Error('Expected a field object literal');
  const printer = ts.createPrinter({ removeComments: true });
  return Object.fromEntries(object.properties.map((property) => {
    if (ts.isSpreadAssignment(property)) return ['...', property.expression.getText()];
    if (ts.isShorthandPropertyAssignment(property)) return [property.name.text, property.name.text];
    if (!ts.isPropertyAssignment(property)) throw new Error('Expected a plain field assignment');
    const value = ts.isAsExpression(property.initializer) ? property.initializer.expression : property.initializer;
    return [property.name.getText(), printer.printNode(ts.EmitHint.Expression, value, object.getSourceFile()).replace(/\s+/g, ' ')];
  }));
}

it('starts buildLine with the same defaults as QuoteBuilder.makeEmptyItem', () => {
  const hand = fields(returnedObject(functionBody(parse('src/pages/QuoteBuilder.tsx'), 'makeEmptyItem')));
  const builder = functionBody(parse('src/lib/quoteProgramImport.ts'), 'buildLine');
  // Keys are assigned later when the passes are appended.
  expect({ _key: 'nextKey()', ...fields(variable(builder, 'empty')) }).toEqual(hand);
});
