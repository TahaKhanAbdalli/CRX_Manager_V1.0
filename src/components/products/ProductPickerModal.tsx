import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Search } from 'lucide-react';
import Modal from '../ui/Modal';
import { ProductSearchResultRow } from './ProductSearchResultRow';
import { useProductParents } from '../../lib/productParents';
import { listProductUseTimingOptions } from '../../lib/productUseTimings';
import type { Product, UseTimingOption } from '../../types';

// Rows shown per "Show more" press, and the category toggles.
const PRODUCT_PICKER_PAGE = 50;
const PRODUCT_CATEGORY_FILTERS = ['All', 'Herbicide', 'Fungicide', 'Insecticide', 'Adjuvant', 'Fertilizer', 'Seed treatment'] as const;
type ProductCategoryFilter = typeof PRODUCT_CATEGORY_FILTERS[number];
// Fertilizer covers Foliar, Liquid and Dry Water Soluble Fertilizer; the rest match exactly (any case).
const matchesProductCategory = (category: string | null | undefined, filter: ProductCategoryFilter) => {
  if (filter === 'All') return true;
  const c = (category ?? '').trim().toLowerCase();
  return filter === 'Fertilizer' ? c.includes('fertilizer') : c === filter.toLowerCase();
};

const chipClass = (on: boolean) => `inline-flex h-11 items-center rounded-full border px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-crx-green focus-visible:ring-offset-2 md:h-10 ${on ? 'border-crx-green bg-crx-green-light text-crx-green' : 'border-gray-300 bg-white text-nav-dark hover:bg-gray-50'}`;

interface ProductPickerModalProps {
  open: boolean;
  onClose: () => void;
  /** The whole active product list (read with fetchAllRows); the picker searches it locally. */
  products: Product[];
  onPick: (product: Product) => void;
  keepOpen: boolean;
  onKeepOpenChange: (keep: boolean) => void;
  /** A change (e.g. the next line after a keep-open pick) clears the typed search. */
  resetKey?: string;
  /** Right-hand detail per row, e.g. the tier price. */
  trailing?: (product: Product) => ReactNode;
}

/**
 * The product picker the quote builder and crop programs share: local search, category toggles and the
 * products' use-timing tags (Pre-Emerge Soybean, Post-Emerge Corn...) so a rep can narrow without typing
 * (Mason, 2026-12-15).
 */
export default function ProductPickerModal({
  open, onClose, products, onPick, keepOpen, onKeepOpenChange, resetKey, trailing,
}: ProductPickerModalProps) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<ProductCategoryFilter>('All');
  const [timing, setTiming] = useState<string | null>(null);
  const [rowCount, setRowCount] = useState(PRODUCT_PICKER_PAGE);
  const [timingOptions, setTimingOptions] = useState<UseTimingOption[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // Arrow keys walk the search box and the result rows; Enter on a row picks it. The filters stay on Tab.
  const moveFocus = (e: KeyboardEvent, from: 'search' | 'list') => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>(':scope > button') ?? []);
    const at = from === 'search' ? -1 : rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'ArrowDown' ? Math.min(at + 1, rows.length - 1) : at - 1;
    if (next < 0) { if (from === 'list') { e.preventDefault(); searchRef.current?.focus(); } return; }
    e.preventDefault();
    rows[next]?.focus();
  };
  // A parent's name or nickname finds its sizes (PAR-1).
  const { index: parentIndex } = useProductParents();

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setCategory('All');
    setTiming(null);
  }, [open]);
  useEffect(() => { setQuery(''); }, [resetKey]);

  // The timing toggles are a convenience: a failed read leaves them out and the picker still works.
  useEffect(() => {
    if (!open || timingOptions.length > 0) return;
    let live = true;
    listProductUseTimingOptions()
      .then((options) => { if (live) setTimingOptions(options.filter((o) => o.is_active)); })
      .catch(() => {});
    return () => { live = false; };
  }, [open, timingOptions.length]);

  // Only timings some loaded product carries, so a toggle never leads to an empty list.
  const timingChoices = useMemo(() => {
    const used = new Set(products.flatMap((p) => p.use_timings ?? []));
    return timingOptions.filter((o) => used.has(o.code));
  }, [products, timingOptions]);

  const filtered = useMemo(() => {
    const narrowed = products.filter((p) => matchesProductCategory(p.category, category)
      && (timing === null || (p.use_timings ?? []).includes(timing)));
    if (!query.trim()) return narrowed;
    const q = query.trim().toLowerCase();
    return narrowed.filter(
      (p) =>
        p.product_name.toLowerCase().includes(q) ||
        (p.sku && p.sku.toLowerCase().includes(q)) ||
        (p.category && p.category.toLowerCase().includes(q)) ||
        (p.vendor && p.vendor.toLowerCase().includes(q)) ||
        parentIndex.get(p.id)?.name.toLowerCase().includes(q) ||
        parentIndex.get(p.id)?.nickname?.toLowerCase().includes(q)
    );
  }, [parentIndex, products, query, category, timing]);
  useEffect(() => {
    setRowCount(PRODUCT_PICKER_PAGE);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query, category, timing, open, resetKey]);
  const left = Math.max(0, filtered.length - rowCount);
  const timingLabel = timingChoices.find((o) => o.code === timing)?.label;
  const narrowedBy = [category !== 'All' ? category : null, timingLabel].filter(Boolean).join(' · ');

  return (
    <Modal open={open} onClose={onClose} title="Select" accent="Product" maxWidth="max-w-2xl">
      <div className="space-y-3">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => moveFocus(e, 'search')}
            aria-label="Search products"
            className="w-full pl-9 pr-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
            placeholder="Search by name, SKU, category, or vendor..."
            data-autofocus
          />
        </div>
        <label className="inline-flex items-center gap-2 text-sm text-secondary cursor-pointer">
          <input
            type="checkbox"
            checked={keepOpen}
            onChange={(e) => onKeepOpenChange(e.target.checked)}
            className="rounded border-gray-300 text-crx-green focus:ring-crx-green"
          />
          Keep open to add several
        </label>
        <div role="group" aria-label="Product category" className="flex flex-wrap gap-2">
          {PRODUCT_CATEGORY_FILTERS.map((filter) => (
            <button key={filter} type="button" aria-pressed={category === filter} onClick={() => setCategory(filter)} className={chipClass(category === filter)}>
              {filter}
            </button>
          ))}
        </div>
        {timingChoices.length > 0 && (
          <div role="group" aria-label="Product timing" className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-secondary">Timing</span>
            <button type="button" aria-pressed={timing === null} onClick={() => setTiming(null)} className={chipClass(timing === null)}>
              Any
            </button>
            {timingChoices.map((option) => (
              <button key={option.code} type="button" aria-pressed={timing === option.code} onClick={() => setTiming(option.code)} className={chipClass(timing === option.code)}>
                {option.label}
              </button>
            ))}
          </div>
        )}
        <div ref={listRef} onKeyDown={(e) => moveFocus(e, 'list')} className="max-h-80 overflow-y-auto divide-y divide-gray-50">
          {filtered.length === 0 ? (
            <p className="text-sm text-secondary py-4 text-center">
              {narrowedBy ? `No products found in ${narrowedBy}. Try ${[category !== 'All' ? 'All' : null, timingLabel ? 'Any timing' : null].filter(Boolean).join(' and ')}.` : 'No products found'}
            </p>
          ) : (
            filtered.slice(0, rowCount).map((p) => (
              <ProductSearchResultRow key={p.id} product={p} onClick={() => onPick(p)} trailing={trailing?.(p)} />
            ))
          )}
          {left > 0 && (
            <button
              type="button"
              onClick={() => {
                setRowCount(rowCount + PRODUCT_PICKER_PAGE);
                // The button leaves once nothing is left; focus then moves to the last row instead of the page.
                if (left <= PRODUCT_PICKER_PAGE) {
                  requestAnimationFrame(() => (listRef.current?.lastElementChild as HTMLElement | null)?.focus());
                }
              }}
              className="min-h-11 w-full px-3 py-2 text-sm font-medium text-crx-green hover:bg-gray-50 hover:underline md:min-h-10"
            >
              Show {PRODUCT_PICKER_PAGE} more ({left} left)
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
