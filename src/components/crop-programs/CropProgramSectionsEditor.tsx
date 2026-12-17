import { useEffect, useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import Button from '../ui/Button';
import Combobox from '../ui/Combobox';
import Dropdown from '../ui/Dropdown';
import NumberBox from '../quotes/NumberBox';
import ProductSearchPicker from '../products/ProductSearchPicker';
import ProductPickerModal from '../products/ProductPickerModal';
import { supabase } from '../../lib/db';
import { fetchAllRows, pageWithList } from '../../lib/pagedRead';
import { PRODUCT_COLUMNS } from '../../lib/costFields';
import { Sentry } from '../../lib/sentry';
import { SECTION_NAME_SUGGESTIONS } from '../../lib/quoteSectionPasses';
import { pickedProgramRate, type ProgramItem } from '../../lib/cropProgramHelpers';
import { unitOptionsForForm, isKnownUnit } from '../../lib/units';
import { emptyProgramSection, type ProgramFormSection } from '../../lib/cropProgramSections';
import type { Product, ProductSearchResult, UnitConversion } from '../../types';

/** The picker's query already returns product_form; the unit rule needs it. */
type PickedProduct = ProductSearchResult & Pick<Product, 'product_form'>;

// The quote's section names (so a program's passes read the same once added to a quote), plus the program-only ones.
const SECTION_SUGGESTIONS = [...SECTION_NAME_SUGGESTIONS, 'Insecticide', 'Fertilizer'];

interface Props {
  sections: ProgramFormSection[];
  onChange: (sections: ProgramFormSection[]) => void;
  unitConversions: UnitConversion[];
}

/**
 * The crop program editor's sections: a free-typed name with the quote's suggestions, and products picked with
 * the same picker as the quote screen (category and timing toggles, keep open to add several) (Mason, 2026-12-15).
 */
export default function CropProgramSectionsEditor({ sections, onChange, unitConversions }: Props) {
  const [products, setProducts] = useState<Product[] | null>(null);
  const [productsFailed, setProductsFailed] = useState(false);
  const [loadTry, setLoadTry] = useState(0);
  const [pickerFor, setPickerFor] = useState<string | null>(null);
  const [keepOpen, setKeepOpen] = useState(true);

  // The picker searches the whole active list locally, as the quote screen does.
  useEffect(() => {
    let live = true;
    fetchAllRows((from, to) => pageWithList(supabase
      .from('products')
      .select(`${PRODUCT_COLUMNS}, product_family:product_families(name)`, { count: 'exact' })
      .eq('is_active', true)
      .order('product_name')
      .order('id')
      .range(from, to)))
      .then(({ data, error }) => {
        if (!live) return;
        if (error || !data) {
          Sentry.captureException(new Error(error?.message ?? 'products read returned no list'), { tags: { source: 'fetch', page: 'crop_programs' } });
          setProductsFailed(true);
          return;
        }
        setProducts(data as Product[]);
      })
      .catch((err: unknown) => {
        if (!live) return;
        Sentry.captureException(err, { tags: { source: 'fetch', page: 'crop_programs' } });
        setProductsFailed(true);
      });
    return () => { live = false; };
  }, [loadTry]);

  const setSection = (key: string, change: (section: ProgramFormSection) => ProgramFormSection) =>
    onChange(sections.map((section) => (section.key === key ? change(section) : section)));
  const setItem = (key: string, idx: number, change: Partial<ProgramItem>) =>
    setSection(key, (section) => ({ ...section, items: section.items.map((item, i) => (i === idx ? { ...item, ...change } : item)) }));

  const pickInto = (key: string, product: Product) => {
    setSection(key, (section) => ({
      ...section,
      items: [...section.items, {
        product_id: product.id, product_name: product.product_name, section_name: section.name, notes: '',
        ...pickedProgramRate({ product_id: '', rate: 0, rate_unit: '' }, product),
      }],
    }));
    if (!keepOpen) setPickerFor(null);
  };

  const changeProduct = (key: string, idx: number, product: PickedProduct | null) => {
    const item = sections.find((s) => s.key === key)?.items[idx];
    if (!item) return;
    // A different product never keeps the old rate number (#3537); clearing blanks rate and unit.
    const rate = product ? pickedProgramRate(item, product) : { rate: 0, rate_unit: '' };
    // The staff note stays: relinking a missing product to its replacement must not wipe it (Sol, 2026-12-16).
    setItem(key, idx, { ...rate, product_id: product?.id ?? '', product_name: product?.product_name ?? '' });
  };

  const unitOptions = (current: string) => [
    // A legacy unit not in the list stays offered while it is saved.
    ...(current && !isKnownUnit(unitConversions, null, current) ? [{ value: current, label: `${current} (existing)` }] : []),
    ...unitOptionsForForm(unitConversions, null).map((uc) => ({ value: uc.unit, label: uc.unit })),
  ];
  const pickerSection = sections.find((s) => s.key === pickerFor);

  return (
    <div className="space-y-4">
      {productsFailed && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-red-700">
          <span>Products could not be loaded, so Add products is off.</span>
          <Button variant="secondary" size="sm" showChevron={false} onClick={() => { setProductsFailed(false); setLoadTry((n) => n + 1); }}>
            Try again
          </Button>
        </div>
      )}
      {sections.map((section, sIdx) => (
        <div key={section.key} className="rounded-xl border border-gray-200 bg-white">
          <div className="flex flex-wrap items-center gap-2 border-b border-gray-100 px-3 py-2">
            <Combobox
              value={section.name}
              onChange={(name) => setSection(section.key, (s) => ({ ...s, name }))}
              options={SECTION_SUGGESTIONS}
              aria-label={`Name of section ${sIdx + 1}`}
              placeholder="Section name, e.g. Pre-emerge corn"
              wrapperClassName="relative min-w-0 flex-1 sm:flex-none sm:w-72"
            />
            <Button
              variant="secondary"
              size="sm"
              showChevron={false}
              icon={<Plus className="w-4 h-4" />}
              onClick={() => setPickerFor(section.key)}
              disabled={!products}
              className="min-h-11 md:min-h-10"
            >
              Add products
            </Button>
            <button
              type="button"
              onClick={() => onChange(sections.length > 1 ? sections.filter((s) => s.key !== section.key) : [emptyProgramSection()])}
              className="ml-auto inline-flex h-11 w-11 md:h-10 md:w-10 items-center justify-center rounded-lg text-gray-400 hover:text-red-600 hover:bg-red-50"
              aria-label={`Remove section ${section.name || sIdx + 1}`}
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
          {section.items.length === 0 ? (
            <p className="px-3 py-3 text-sm text-secondary">No products yet. Choose Add products.</p>
          ) : (
            <div className="divide-y divide-gray-100">
              {section.items.map((item, idx) => {
                const name = item.product_name || `item ${idx + 1}`;
                // Stable per-row names: a product name changes on relink, and two sections can hold the same product.
                const row = `item ${idx + 1} in ${section.name.trim() || `section ${sIdx + 1}`}`;
                return (
                  <div key={idx} className="grid grid-cols-2 items-end gap-2 px-3 py-2 md:grid-cols-12">
                    <div className="col-span-2 md:col-span-4">
                      <span className="mb-1 block text-xs font-medium text-secondary">Product</span>
                      <ProductSearchPicker<PickedProduct>
                        value={item.product_id}
                        selectedLabel={item.product_name}
                        onSelect={(prod) => changeProduct(section.key, idx, prod)}
                        ariaLabel={`Product for ${row}`}
                        browseOnFocus
                      />
                    </div>
                    <div className="col-span-1 md:col-span-2">
                      <label className="mb-1 block text-xs font-medium text-secondary" htmlFor={`${section.key}-rate-${idx}`}>Rate per acre</label>
                      <NumberBox
                        key={item.product_id}
                        id={`${section.key}-rate-${idx}`}
                        aria-label={`Rate for ${row}`}
                        inputMode="decimal"
                        value={item.rate || ''}
                        onText={(text) => setItem(section.key, idx, { rate: parseFloat(text) || 0 })}
                        className="h-11 md:h-10 w-full rounded-lg border border-gray-300 px-2 text-right text-base md:text-sm tabular-nums [appearance:textfield] focus:border-crx-green focus:outline-none focus:ring-2 focus:ring-crx-green/20 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                        placeholder="0"
                      />
                    </div>
                    <div className="col-span-1 md:col-span-2">
                      <Dropdown
                        label="Unit"
                        value={item.rate_unit || null}
                        onChange={(unit) => setItem(section.key, idx, { rate_unit: unit })}
                        options={unitOptions(item.rate_unit)}
                        placeholder="Unit"
                        noHelperRow
                      />
                    </div>
                    <div className="col-span-2 md:col-span-3">
                      <label className="mb-1 block text-xs font-medium text-secondary" htmlFor={`${section.key}-note-${idx}`}>Staff note</label>
                      <input
                        id={`${section.key}-note-${idx}`}
                        aria-label={`Staff note for ${row}`}
                        value={item.notes}
                        onChange={(e) => setItem(section.key, idx, { notes: e.target.value })}
                        className="h-11 md:h-10 w-full rounded-lg border border-gray-300 px-2 text-base md:text-sm focus:border-crx-green focus:outline-none focus:ring-2 focus:ring-crx-green/20"
                        placeholder="Optional"
                      />
                    </div>
                    <div className="col-span-2 flex justify-end md:col-span-1">
                      <button
                        type="button"
                        onClick={() => setSection(section.key, (s) => ({ ...s, items: s.items.filter((_, i) => i !== idx) }))}
                        className="inline-flex h-11 w-11 md:h-10 md:w-10 items-center justify-center rounded-lg text-gray-400 hover:text-red-600 hover:bg-red-50"
                        aria-label={`Remove ${name}`}
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ))}
      <Button variant="ghost" showChevron={false} icon={<Plus className="w-4 h-4" />} onClick={() => onChange([...sections, emptyProgramSection()])} className="min-h-11 md:min-h-10">
        Add a section
      </Button>
      <ProductPickerModal
        open={!!pickerSection && !!products}
        onClose={() => setPickerFor(null)}
        products={products ?? []}
        onPick={(product) => pickerSection && pickInto(pickerSection.key, product)}
        keepOpen={keepOpen}
        onKeepOpenChange={setKeepOpen}
        resetKey={String(pickerSection?.items.length ?? 0)}
      />
    </div>
  );
}
