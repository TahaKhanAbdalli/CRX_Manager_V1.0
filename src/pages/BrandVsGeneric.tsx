import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { RefreshCw, X } from 'lucide-react';
import ComparisonRow from '../components/brandVsGeneric/ComparisonRow';
import ReferencePanel from '../components/brandVsGeneric/ReferencePanel';
import Button from '../components/ui/Button';
import Card from '../components/ui/Card';
import Input from '../components/ui/Input';
import SearchableSelect from '../components/ui/SearchableSelect';
import Dropdown from '../components/ui/Dropdown';
import SplitHeading from '../components/ui/SplitHeading';
import { useToast } from '../components/ui/Toast';
import { useAuth } from '../contexts/AuthContext';
import { assertRpcResult, supabase, supabaseUntyped } from '../lib/db';
import {
  cmpEditors, cmpNamedLabel, cmpStaleSwapIdentities, parseCmpRate, selectCmpRows,
} from '../lib/brandVsGeneric';
import type { CmpComparison, CmpRow, CmpMode, CmpOptions, CmpRateEdit, CmpSort, CmpSwap } from '../types';

interface Selection { ids: string[]; category: string; names?: Record<string, string> }
interface Scenario { rates: CmpRateEdit[]; swaps: (CmpSwap & { parentId: string })[] }
const empty: Scenario = { rates: [], swaps: [] };
const optionsOf = (values: string[]) => values.map(value => ({ value, label: value }));

// Reserve the login before dispatch. Closing a panel or renewing a token cannot
// release another save's reservation; its own settlement is the only release.
const outstanding = new Map<string, Set<Promise<void>>>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function reserveWrite(scope: string, send: () => Promise<void>) {
  if (outstanding.has(scope)) return null;
  const writes = new Set<Promise<void>>();
  outstanding.set(scope, writes);
  const task = send();
  const settle = () => {
    writes.delete(done);
    if (!writes.size && outstanding.get(scope) === writes) outstanding.delete(scope);
    listeners.forEach(listener => listener());
  };
  const done = task.then(settle, settle);
  writes.add(done);
  listeners.forEach(listener => listener());
  return task;
}

function useRevision() {
  const { session, profile, role, reloadProfile } = useAuth();
  const [revision, bump] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [verified, setVerified] = useState({ attempt: 0, ok: true });
  const reload = useCallback(() => bump(n => n + 1), []);
  const recheck = useCallback(() => setAttempt(n => n + 1), []);
  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange(event => {
      if (event !== 'INITIAL_SESSION') recheck();
    });
    return () => data.subscription.unsubscribe();
  }, [recheck]);
  // The global provider preserves forms on silent refresh and does not expose a
  // pending flag. Await our own explicit check before starting fresh server reads.
  useEffect(() => {
    if (!attempt) return;
    let cancelled = false;
    void reloadProfile().catch(() => false).then(ok => {
      if (!cancelled) setVerified({ attempt, ok });
    });
    return () => { cancelled = true; };
  }, [attempt, reloadProfile]);
  const scope = JSON.stringify([profile?.id, session?.user.last_sign_in_at]);
  const refresh = JSON.stringify([attempt, revision, role, session?.expires_at, profile?.updated_at]);
  const checking = verified.attempt !== attempt;
  const denied = !checking && !verified.ok;
  return { scope, refresh, reload, recheck, checking, denied };
}

function usePicker(refresh: string | null, scope: string, permission: Promise<boolean> | null) {
  const [load, setLoad] = useState<{ refresh: string; options: CmpOptions | null } | null>(null);
  useEffect(() => {
    if (refresh === null) return;
    let cancelled = false;
    async function fetchOptions(revision: string) {
      // A closed panel still owns an access decision. Do not start a new read until it settles.
      if (permission && !(await permission)) {
        if (!cancelled) setLoad({ refresh: revision, options: null });
        return;
      }
      while (outstanding.has(scope)) await Promise.all(outstanding.get(scope) ?? []);
      if (cancelled) return;
      try {
        const { data, error } = await supabaseUntyped.rpc('list_cmp_options');
        if (error) throw error;
        const options = assertRpcResult<CmpOptions>(data, 'list_cmp_options');
        if (!Array.isArray(options.brands)) throw new Error('Invalid picker result');
        if (!cancelled) setLoad({ refresh: revision, options: { ...options } });
      } catch {
        if (!cancelled) setLoad({ refresh: revision, options: null });
      }
    }
    void fetchOptions(refresh);
    return () => { cancelled = true; };
  }, [refresh, scope, permission]);
  return load?.refresh === refresh ? load.options : undefined;
}

function reconcile(scenario: Scenario, options: CmpOptions, selection: Selection, latest?: CmpComparison | null): Scenario {
  // A category read can include packages and chemicals added since the picker was loaded.
  if (latest) {
    const retained = latest.rows.filter(row => selection.category
      ? row.category === selection.category : selection.ids.includes(row.parent_id));
    const parents = new Set(retained.map(row => row.parent_id));
    const sizes = new Map(retained.map(row => [row.product_id, row]));
    const rates = scenario.rates.filter(rate => parents.has(rate.parent_id));
    const swaps = scenario.swaps.filter(swap => {
      const size = sizes.get(swap.brand_product_id);
      return size?.parent_id === swap.parentId && size.components.some(c => c.acid_ingredient_id === swap.acid_ingredient_id);
    });
    return rates.length === scenario.rates.length && swaps.length === scenario.swaps.length ? scenario : { rates, swaps };
  }

  const retained = options.brands.filter(b => selection.category ? b.category === selection.category : selection.ids.includes(b.parent_id));
  const parents = new Map(retained.map(b => [b.parent_id, b]));
  const rates = scenario.rates.filter(rate => parents.has(rate.parent_id));
  const swaps = scenario.swaps.filter(swap => {
    const parent = parents.get(swap.parentId);
    // The chosen candidate can itself become invalid. Keep sending it so the server explains why.
    return parent?.can_build && parent.sizes.some(size => size.product_id === swap.brand_product_id)
      && parent.chemicals.some(chemical => chemical.id === swap.acid_ingredient_id);
  });
  return rates.length === scenario.rates.length && swaps.length === scenario.swaps.length ? scenario : { rates, swaps };
}

interface Query {
  options: CmpOptions;
  selection: Selection;
  tier: number;
  revision: number;
}

function droppedRates(comparison: CmpComparison, drafts: CmpRateEdit[]) {
  const dropped = new Set(comparison.dropped_rate_parent_ids);
  for (const draft of drafts) {
    const latest = comparison.rows.find(row => row.parent_id === draft.parent_id);
    if (latest?.approved_rate?.unit !== draft.unit) dropped.add(draft.parent_id);
  }
  return dropped;
}

async function fetchComparison(query: Query, scenario: Scenario) {
  const { data, error } = await supabaseUntyped.rpc('get_brand_vs_generic', {
    p_parent_ids: query.selection.ids, p_category: query.selection.category || null, p_tier: query.tier,
    p_rates: scenario.rates.flatMap(item => {
      const rate = parseCmpRate(item.rate);
      return rate ? [{ ...item, rate }] : [];
    }),
    p_swaps: scenario.swaps.map(({ brand_product_id, acid_ingredient_id, product_id }) =>
      ({ brand_product_id, acid_ingredient_id, product_id })),
  });
  if (error) throw error;
  return assertRpcResult<CmpComparison>(data, 'get_brand_vs_generic');
}

function useComparison(admin: boolean, options: CmpOptions | null | undefined, selection: Selection, tier: number) {
  const { toast } = useToast();
  const [scenario, setScenario] = useState(empty);
  const [revision, bump] = useState(0);
  const [editors, setEditors] = useState<{ request: Query; data: CmpComparison } | null>(null);
  const [snapshot, setSnapshot] = useState<{ request: Query; data: CmpComparison } | null>(null);
  const [failure, setFailure] = useState<{ request: Query; roleChanged: boolean } | null>(null);
  // A newer comparison supersedes this picker's size and chemical list. Use its
  // membership for retained brands even while the next selection is loading.
  const confirmed = editors && editors.request.options === options ? editors.data : undefined;
  const latest = editors?.request.selection === selection ? confirmed : undefined;
  const scoped = useMemo(() => options ? reconcile(scenario, options, selection, confirmed) : scenario, [options, selection, scenario, confirmed]);
  const ready = scoped === scenario;
  function edit(next: Scenario, reprice = true) {
    setScenario(next);
    if (reprice) bump(n => n + 1);
  }
  useEffect(() => {
    if (ready) return;
    edit(scoped);
    toast('warning', 'A brand, package size or chemical left this selection. Its what-if edits were removed.');
  }, [ready, scoped, toast]);

  // Invalid typing is local. A subsequent real request will omit all invalid drafts.
  const readDrafts = useEffectEvent(() => scenario);
  const request = useMemo(() => {
    if (!options || !ready || (!selection.ids.length && !selection.category)) return null;
    return { options, selection, tier, revision };
  }, [options, ready, selection, tier, revision]);

  useLayoutEffect(() => {
    setSnapshot(previous => previous?.request === request ? previous : null);
    if (!options) setEditors(null);
  }, [request, options]);
  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    async function compare(current: Query) {
      try {
        const comparison = await fetchComparison(current, readDrafts());
        if (cancelled) return;
        if (comparison.is_admin !== admin || !Array.isArray(comparison.rows)) {
          setFailure({ request: current, roleChanged: comparison.is_admin !== admin });
          return;
        }
        const drafts = readDrafts();
        const dropped = droppedRates(comparison, drafts.rates);
        if (dropped.size) {
          toast('warning', 'An approved rate unit changed or is unavailable. The affected what-if rate was reset.');
          edit({ ...drafts, rates: drafts.rates.filter(rate => !dropped.has(rate.parent_id)) });
        }
        setEditors({ request: current, data: cmpEditors(comparison) });
        setSnapshot({ request: current, data: comparison });
      } catch {
        if (!cancelled) setFailure({ request: current, roleChanged: false });
      }
    }
    const timer = window.setTimeout(() => void compare(request), readDrafts().rates.length ? 250 : 0);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [request, admin, toast]);

  const failed = failure?.request === request;
  const pending = !!request && !failed && snapshot?.request !== request;
  const data = request && !failed ? (pending ? latest : snapshot?.data) : undefined;
  return { scenario, edit, data, pending, failed, roleChanged: failed && failure.roleChanged };
}

function sortChoices(mode: CmpMode, admin: boolean) {
  const metrics = mode === 'price' ? [
    { value: 'price_savings', label: 'Highest selling savings' },
    { value: 'brand_price', label: 'Lowest brand price per acre' },
    { value: 'benchmark_price', label: 'Lowest generic price per acre' },
    { value: 'price_percent', label: 'Highest percent off brand price' },
    { value: 'price_complete', label: 'Complete selling prices first' },
  ] : [
    { value: 'cost_savings', label: 'Highest cost savings' },
    { value: 'brand_cost', label: 'Lowest brand cost per acre' },
    { value: 'benchmark_cost', label: 'Lowest generic cost per acre' },
    { value: 'cost_percent', label: 'Highest percent off brand cost' },
    { value: 'cost_complete', label: 'Complete costs first' },
  ];
  return [{ value: 'name', label: 'Brand A-Z' }, ...metrics, ...(admin ? [
    { value: 'profit', label: 'Highest generic profit per acre' },
    { value: 'margin', label: 'Highest generic margin' },
    { value: 'brand_profit', label: 'Highest brand profit per acre' },
    { value: 'brand_margin', label: 'Highest brand margin' },
    { value: 'profit_difference', label: 'Highest profit gain' },
  ] : [])];
}

function ResultsSummary({ scenario, reset, pending, data, ranked, labelFor }: {
  labelFor: (id: string) => string;
  scenario: Scenario; reset: () => void; pending: boolean; data: CmpComparison | null | undefined;
  ranked: ReturnType<typeof selectCmpRows>;
}) {
  const { rates, swaps } = scenario;
  return <>
    {(rates.length > 0 || swaps.length > 0) && (
      <div className="flex flex-wrap items-center gap-2 rounded-lg bg-amber-50 px-3 py-1 text-sm text-amber-900">
        Unsaved what-ifs · {rates.length} rate edits · {swaps.length} generic swaps
        <Button variant="ghost" size="sm" onClick={reset}>Reset all what-ifs</Button>
      </div>
    )}
    {pending && <p role="status">Updating comparisons…</p>}
    {!pending && data && <>
      {data.unknown_category && <p role="alert">Unknown category · {data.unknown_category}</p>}
      {data.unknown_parent_ids.map(id => <p role="alert" key={id}>Unavailable brand · {labelFor(id)}</p>)}
      {data.duplicate_parent_ids.map(id => <p role="alert" key={id}>Duplicate brand · {labelFor(id)}</p>)}
      <p role="status" className="text-sm text-secondary">{ranked.rows.length} shown · {ranked.filtered} matching · {ranked.total} total package sizes</p>
      {ranked.filtered === 0 && <p>No package sizes match this selection and its filters.</p>}
    </>}
  </>;
}

function useReturnCheck(selection: Selection, options: CmpOptions | null | undefined, comparison: ReturnType<typeof useComparison>, refresh: string) {
  const [returning, setReturning] = useState(false);
  const previousRefresh = useRef(refresh);
  const selected = !!selection.category || selection.ids.length > 0;
  const ready = !!options && (!selected || (!!comparison.data && !comparison.pending));
  useLayoutEffect(() => {
    if (previousRefresh.current === refresh) return;
    previousRefresh.current = refresh;
    if (selected) setReturning(true);
  }, [refresh, selected]);
  useEffect(() => { if (ready) setReturning(false); }, [ready]);
  return { waiting: returning && !ready, setReturning };
}

function useCatalog(admin: boolean, selection: Selection, tier: number) {
  const { scope, refresh, reload: invalidate, recheck, checking, denied } = useRevision();
  const [management, setManagement] = useState(false);
  const [permission, setPermission] = useState<Promise<boolean> | null>(null);
  const saving = useSyncExternalStore(subscribe, () => outstanding.has(scope));
  const manage = admin && management;
  const blocked = checking || saving || denied;
  const holdPanel = saving || (manage && checking);
  const options = usePicker(manage || blocked ? null : refresh, scope, permission);
  const comparison = useComparison(admin, options, selection, tier);
  const unavailable = denied || (!manage && (options === null || comparison.failed));
  const { waiting, setReturning } = useReturnCheck(selection, options, comparison, refresh);
  const close = useCallback(() => {
    if (outstanding.has(scope)) return;
    setReturning(true);
    setManagement(false);
    invalidate();
  }, [invalidate, scope, setReturning]);
  const toggle = () => { if (manage) close(); else if (!blocked) setManagement(true); };
  const retry = () => {
    // An unresolved panel decision must survive Refresh. A settled refusal can be retried.
    setReturning(true);
    if (unavailable) setPermission(null);
    if (denied || comparison.roleChanged) recheck();
    else invalidate();
  };
  const panel = manage && <ReferencePanel revision={refresh} blocked={blocked}
    onSaved={invalidate} submit={send => reserveWrite(scope, send)} onDetached={invalidate}
    onRead={setPermission} />;
  const visibleOptions = unavailable || waiting ? undefined : options;
  const loading = !unavailable && !saving && (checking || (!manage && !visibleOptions));
  return { ...comparison, unavailable, options: visibleOptions,
    reload: retry, retry, panel, manage, toggle, loading, saving, holdPanel, locked: holdPanel || (!manage && blocked) };
}

function visibleRows(editing: string | null, data: CmpComparison | undefined, ranked: CmpRow[]) {
  // Keep only the active editor outside the ranked list when it crosses a page boundary.
  const extra = editing && data?.rows.find(row => row.product_id === editing);
  const outside = extra && !ranked.includes(extra) ? extra : null;
  return { rows: outside ? [...ranked, outside] : ranked, outside };
}

function groupOptions(groups: string[], group: string) {
  const choices = [{ value: '', label: 'All groups' }, ...optionsOf(groups)];
  if (group && !groups.includes(group)) choices.push({ value: group, label: group + ' (unavailable)' });
  return choices;
}

function refreshStaleSwaps({ swaps, refreshed, data, pending, options, retry }: {
  swaps: CmpSwap[]; refreshed: Set<string>; data: CmpComparison | undefined; pending: boolean;
  options: CmpOptions | null | undefined; retry: () => void;
}) {
  const active = new Set(swaps.map(swap => JSON.stringify([swap.acid_ingredient_id, swap.product_id])));
  for (const identity of refreshed) if (!active.has(identity)) refreshed.delete(identity);
  if (!data || pending || !options || !swaps.length) return;
  const stale = new Set(cmpStaleSwapIdentities(swaps, data, options));
  for (const identity of active) if (!stale.has(identity)) refreshed.delete(identity);
  let refreshPicker = false;
  for (const identity of stale) {
    if (!refreshed.has(identity)) { refreshed.add(identity); refreshPicker = true; }
  }
  if (refreshPicker) retry();
}

function SelectionCard({ options, selection, tier, mode, admin, data, labelFor, choose, setTier, setMode, setSort, setPage }: {
  options: CmpOptions; selection: Selection; tier: number; mode: CmpMode; admin: boolean; data?: CmpComparison;
  labelFor: (id: string) => string; choose: (next: Selection) => void; setTier: (value: number) => void;
  setMode: (value: CmpMode) => void; setSort: (value: CmpSort) => void; setPage: (value: number) => void;
}) {
  const selected = !!selection.category || selection.ids.length > 0;
  return <Card className="space-y-3">
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[2fr_1.5fr_1fr_1fr]">
      <SearchableSelect key={JSON.stringify(selection)} label="Add a brand" placeholder="Search by brand or chemical" value=""
        options={options.brands.filter(b => !selection.ids.includes(b.parent_id)).map(b => ({
          value: b.parent_id, label: cmpNamedLabel(b.parent_name, b.parent_id), sublabel: b.chemicals.map(c => cmpNamedLabel(c.name, c.id)).join(', '),
        }))}
        onChange={id => { if (id) choose({ ids: [...selection.ids, id], category: '' }); }} />
      <Dropdown label="Or compare a category" placeholder="Choose a category" value={selection.category || null}
        options={optionsOf(options.categories)} onChange={category => choose({ ids: [], category })} />
      <Dropdown label="Selling tier" value={String(tier)} options={[1, 2, 3].map(n => ({ value: String(n), label: 'Tier ' + n }))}
        onChange={value => { setTier(Number(value)); setPage(1); }} />
      {admin && <Dropdown label="Compare by" options={[{ value: 'price', label: 'Selling price' }, { value: 'cost', label: 'Cost' }]}
        value={mode} onChange={value => {
          const next = value === 'price' ? 'price' : 'cost'; setMode(next); setSort(next === 'price' ? 'price_savings' : 'cost_savings'); setPage(1);
        }} />}
    </div>
    {selected && <div className="flex flex-wrap items-center gap-2">
      {selection.ids.map(id => {
        const label = labelFor(id);
        return <Button key={id} variant="secondary" size="sm" aria-label={`Remove ${label}`}
          onClick={() => choose({ ids: selection.ids.filter(other => other !== id), category: '' })}>
          {label} {data?.unknown_parent_ids.includes(id) && '(unavailable)'} {data?.duplicate_parent_ids.includes(id) && '(duplicate)'} <X aria-hidden size={14} />
        </Button>;
      })}
      <Button variant="ghost" size="sm" onClick={() => choose({ ids: [], category: '' })}>Clear selection</Button>
    </div>}
    {!selected && <p className="text-sm text-secondary">Add one or more brands, or choose a whole category. Each package size has its own comparison.</p>}
  </Card>;
}

function Comparison({ admin }: { admin: boolean }) {
  const [selection, setSelection] = useState<Selection>({ ids: [], category: '' });
  const [tier, setTier] = useState(1);
  const [mode, setMode] = useState<CmpMode>('price');
  const [search, setSearch] = useState('');
  const [group, setGroup] = useState('');
  const [sort, setSort] = useState<CmpSort>('name');
  const [option, setOption] = useState<'build' | 'copy'>('build');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [editing, setEditing] = useState<string | null>(null);
  const refreshedSwapIdentities = useRef(new Set<string>());
  const { scenario, edit, data, pending, unavailable, options, reload, retry, panel, manage, toggle, loading, saving, holdPanel, locked } = useCatalog(admin, selection, tier);
  useEffect(() => {
    refreshStaleSwaps({ swaps: scenario.swaps, refreshed: refreshedSwapIdentities.current, data, pending, options, retry });
  }, [data, pending, options, scenario.swaps, retry]);
  useEffect(() => { if (!data) setEditing(null); }, [data]);
  useEffect(() => {
    if (!admin) {
      setMode('price');
      setSort('name');
    }
  }, [admin]);
  const { rates, swaps } = scenario;
  const invalidParentIds = new Set(rates.filter(r => !parseCmpRate(r.rate)).map(r => r.parent_id));
  const ranked = selectCmpRows(data?.rows ?? [], { search, group, sort: pending ? 'name' : sort, option, page, pageSize, invalidParentIds });
  const selected = selection.category || selection.ids.length > 0;

  const shown = visibleRows(editing, data, ranked.rows);
  const labelFor = (id: string) => {
    const brands = options?.brands ?? [];
    const brand = brands.find(b => b.parent_id === id);
    return brand ? cmpNamedLabel(brand.parent_name, id) : selection.names?.[id] ?? id;
  };
  function choose(next: Selection) {
    if (!options) return;
    setEditing(null);
    setPage(1);
    setSelection({ ...next, names: Object.fromEntries(next.ids.map(id => [id, labelFor(id)])) });
  }

  return (
    <div className="phone-touch space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SplitHeading title="Brand vs" accent="Generic" />
        <div className="flex flex-wrap gap-2">
          {admin && <Button variant="secondary" aria-expanded={manage} disabled={locked} onClick={toggle}>Reference generics</Button>}
          <Button variant="secondary" icon={<RefreshCw size={16} />} disabled={holdPanel} onClick={reload}>Refresh</Button>
        </div>
      </div>
      {panel}
      {saving && <p role="status">Saving shared choice…</p>}
      {loading && <p role="status">Loading comparison choices…</p>}
      {unavailable && (
        <div role="alert" className="space-y-2 rounded-xl border border-red-200 bg-white p-4">
          <p>Comparison unavailable. Check your access and try again.</p>
          <Button variant="secondary" onClick={() => void retry()}>Try again</Button>
          {selected && <Button variant="ghost" onClick={() => {
            setSelection({ ids: [], category: '' }); setPage(1); void retry();
          }}>Clear selection and reload choices</Button>}
        </div>
      )}
      {options !== null && options !== undefined && <SelectionCard options={options} selection={selection} tier={tier} mode={mode} admin={admin} data={data ?? undefined} labelFor={labelFor} choose={choose} setTier={setTier} setMode={setMode} setSort={setSort} setPage={setPage} />}
      {options && selected && (
        <div className="space-y-3">
          <div className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <Input label="Filter results" placeholder="Brand or chemical" value={search}
              onChange={e => { setSearch(e.target.value); setPage(1); }} />
            <Dropdown label="Mode of action" placeholder="All groups" value={group || null} options={groupOptions(options.groups, group)}
              onChange={value => { setGroup(value); setPage(1); }} />
            <Dropdown label="Sort by" value={sort} options={sortChoices(mode, admin)} onChange={value => { setSort(value as CmpSort); setPage(1); }} />
            <Dropdown label="Rank against brand" value={option} disabled={sort === 'name' || sort.startsWith('brand_')}
              options={[{ value: 'build', label: 'Build' }, { value: 'copy', label: 'Generic copy' }]}
              onChange={value => { setOption(value === 'copy' ? 'copy' : 'build'); setPage(1); }} />
            <Dropdown label="Per page" options={optionsOf(['5', '10', '25', '50'])} value={String(pageSize)}
              onChange={value => { setPageSize(Number(value)); setPage(1); }} />
          </div>
          {admin && data && <p className="text-sm text-secondary">Product margin excludes commissions, application expenses, excluded adjuvants and other costs outside the catalog.</p>}
          <ResultsSummary labelFor={labelFor} scenario={scenario} reset={() => edit(empty)} pending={pending} data={data} ranked={ranked} />
          {shown.rows.map(row => (
            <ComparisonRow key={row.product_id} row={row} options={options} admin={admin} mode={mode}
              pending={pending} outside={shown.outside === row}
              draft={rates.find(rate => rate.parent_id === row.parent_id)?.rate}
              swaps={swaps.filter(swap => swap.brand_product_id === row.product_id)}
              onEditing={active => setEditing(active ? row.product_id : null)}
              onRate={draft => {
                const unit = row.approved_rate?.unit;
                const next = rates.filter(rate => rate.parent_id !== row.parent_id);
                if (draft !== null && unit) next.push({ parent_id: row.parent_id, unit, rate: draft });
                edit({ swaps, rates: next }, draft === null || !!parseCmpRate(draft));
              }}
              onSwap={(acidId, productId) => {
                const next = swaps.filter(swap => swap.brand_product_id !== row.product_id || swap.acid_ingredient_id !== acidId);
                if (productId) next.push({ parentId: row.parent_id, brand_product_id: row.product_id, acid_ingredient_id: acidId, product_id: productId });
                edit({ rates, swaps: next });
              }} />
          ))}
          {ranked.pageCount > 1 && <nav aria-label="Comparison pages" className="flex items-center justify-center gap-3">
            <Button variant="secondary" disabled={ranked.page <= 1} onClick={() => setPage(ranked.page - 1)}>Previous</Button>
            Page {ranked.page} of {ranked.pageCount}
            <Button variant="secondary" disabled={ranked.page >= ranked.pageCount} onClick={() => setPage(ranked.page + 1)}>Next</Button>
          </nav>}
        </div>
      )}
    </div>
  );
}

export default function BrandVsGeneric() {
  const { session, profile, role, deniedPages, loading } = useAuth();
  if (loading) return <p role="status">Checking comparison access…</p>;
  if (!session || !profile?.is_active || session.user.id !== profile.id || (role !== 'admin' && role !== 'sales_rep')
      || deniedPages.includes('brand-vs-generic')) return <p role="alert">Comparison access unavailable.</p>;
  const access = [profile.id, session.user.last_sign_in_at];
  return <Comparison key={JSON.stringify(access)} admin={role === 'admin'} />;
}
