---
name: new-page
description: Scaffold a new page in CRX Manager with its lazy import and entry in the shared page list (which drives the route and the permission registry), sidebar nav link, and documentation updates. Use when the user wants to add a new page or screen to the app.
---

# Add New Page

Scaffold a complete new page with all the wiring CRX Manager requires — component file,
lazy import, **one entry in the shared page list `src/appPages.tsx`** (the router and the
permission registry both read it), sidebar nav link, and doc updates.

The page entry is not optional: `ProtectedRoute` is **fail-closed**. A route with no
permission entry is redirected away. Because the router and `PAGE_PERMISSIONS` are both
built from the same entry, they cannot disagree.

## Step 1: Gather Requirements

Ask the user (skip if they already described it):
- **Page name** — What should the page be called? (e.g., "Tote Tracking")
- **Route path** — What URL path? (e.g., `/tote-tracking`)
- **Nav category** — Which sidebar group? Read the category list in
  `src/components/layout/Sidebar.tsx` and offer the real ones rather than guessing.
- **Role access** — Who can see it? (`admin`, `sales_rep`, `applicator`, `driver`)
- **Purpose** — One sentence about what the page does

## Step 2: Create the Page Component

Create `src/pages/<PageName>.tsx` from the starter below that matches the page, so it starts in
the app-wide Style D look (`docs/workflows/UI_PATTERNS.md` › Style D, `DESIGN.md`). Rename it,
swap in the page's own table, columns and words, and delete what the page does not use (unused
imports fail `npm run lint`). Never start from a bare `<h1>` or a hand-styled box.

Pick the starter:
- **A. List page** (office): customers, invoices, orders. `PageHeader large`, one green action,
  `DataTable` inside a `Card`, which draws the loading, empty and "Couldn't load" states itself.
- **B. Settings or record page** (office): sections the person edits. `PageHeader large`,
  `SectionJumpBar` when there are more than about three sections, one `SectionCard` per section,
  label-left rows, a Save per sub-part that stays disabled until it changes.
- **C. Phone screen** (driver, applicator): `PhoneHeader`, one white list, `PinnedAction` at the
  bottom, wrapped in `.phone-touch`.

All three compile against the real kit (checked 2026-12-14 with `tsc` and a render test).

### A. List page

```tsx
import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import PageHeader from '../components/ui/PageHeader';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import DataTable, { type Column } from '../components/ui/DataTable';
import { filteredEmptyProps } from '../components/ui/filteredEmpty';
import { supabase } from '../lib/db';
import { fetchAllRows, pageWithList } from '../lib/pagedRead';
import { Sentry } from '../lib/sentry';

interface Row {
  id: string;
  farm_name: string;
  assigned_tier: number | null;
}

export default function CustomerAccounts() {
  const navigate = useNavigate();
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [search, setSearch] = useState('');

  // Only the newest read may change the list: a slow older read must not overwrite a newer one.
  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(false);
    // A plain read stops at 1,000 rows; a list the person searches must be read completely.
    // pageWithList: a page with no list is a failed read, never "no customers".
    const { data, error } = await fetchAllRows<Row>((from, to) => pageWithList(supabase
      .from('customers')
      .select('id, farm_name, assigned_tier', { count: 'exact' })
      .eq('is_active', true)
      .order('farm_name')
      .order('id')
      .range(from, to)));
    if (seq !== loadSeqRef.current) return;
    if (error) {
      Sentry.captureException(error, { tags: { source: 'fetch', action: 'load_customers' } });
      setLoadError(true);
    } else {
      setRows(data ?? []);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const columns: Column<Row>[] = [
    { key: 'farm_name', header: 'Customer', sortable: true },
    { key: 'assigned_tier', header: 'Tier', className: 'text-right tabular-nums', render: (r) => r.assigned_tier ?? '' },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        large
        title="Customer"
        accent="Accounts"
        subtitle="Active customers and their pricing tier"
        actions={
          <Button icon={<Plus className="w-4 h-4" />} onClick={() => navigate('/customers/new')}>
            New customer
          </Button>
        }
      />
      <Card>
        <DataTable
          data={rows}
          columns={columns}
          searchable
          searchKeys={['farm_name']}
          searchPlaceholder="Search customers"
          searchValue={search}
          onSearchChange={setSearch}
          loading={loading}
          loadError={loadError}
          onRetry={() => void load()}
          onRowClick={(r) => navigate(`/customers/${r.id}`)}
          mobileRow={(r) => (
            <button
              type="button"
              onClick={() => navigate(`/customers/${r.id}`)}
              className="flex min-h-11 w-full items-center justify-between gap-3 px-4 py-2 text-left"
            >
              <span className="font-medium">{r.farm_name}</span>
              {r.assigned_tier != null && <span className="text-sm text-gray-600">Tier {r.assigned_tier}</span>}
            </button>
          )}
          {...(rows.length > 0 ? filteredEmptyProps('customers', () => setSearch('')) : {
            emptyTitle: 'No customers yet',
            emptyDescription: 'Customers you add show up here with their pricing tier.',
          })}
        />
      </Card>
    </div>
  );
}
```

### B. Settings or record page

```tsx
import { useState } from 'react';
import { Building2, Receipt } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import SectionCard from '../components/ui/SectionCard';
import SectionJumpBar from '../components/ui/SectionJumpBar';
import Button from '../components/ui/Button';
import Input from '../components/ui/Input';
import Dropdown from '../components/ui/Dropdown';

const TERMS = [
  { value: 'net30', label: 'Net 30' },
  { value: 'season_end', label: 'Season end' },
];

export default function CompanySettings() {
  const [legalName, setLegalName] = useState('');
  const [savedLegalName, setSavedLegalName] = useState('');
  const [terms, setTerms] = useState<string | null>('net30');
  const [savedTerms, setSavedTerms] = useState<string | null>('net30');
  const businessDirty = legalName !== savedLegalName;
  const termsDirty = terms !== savedTerms;

  return (
    <div className="space-y-6">
      <PageHeader large title="Company" accent="Settings" subtitle="Applies to every quote, invoice and PDF" />
      <SectionJumpBar
        sections={[
          { id: 'company', label: 'Company' },
          { id: 'invoices', label: 'Invoice defaults' },
        ]}
      />
      <SectionCard id="company" icon={<Building2 className="w-5 h-5" />} title="Company">
        <div className="flex items-center justify-between border-b border-gray-200 pb-2">
          <h3 className="text-lg font-semibold">Business details</h3>
          <Button size="sm" disabled={!businessDirty} onClick={() => setSavedLegalName(legalName)}>
            Save
          </Button>
        </div>
        <div className="divide-y divide-gray-100">
          <div className="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:gap-3">
            <span className="text-sm font-medium text-gray-600 sm:w-[220px] sm:shrink-0">Legal name</span>
            <Input aria-label="Legal name" value={legalName} onChange={(e) => setLegalName(e.target.value)} />
          </div>
        </div>
      </SectionCard>
      <SectionCard id="invoices" icon={<Receipt className="w-5 h-5" />} title="Invoice defaults">
        <div className="flex items-center justify-between border-b border-gray-200 pb-2">
          <h3 className="text-lg font-semibold">Terms</h3>
          <Button size="sm" disabled={!termsDirty} onClick={() => setSavedTerms(terms)}>
            Save
          </Button>
        </div>
        <div className="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:gap-3">
          <span className="text-sm font-medium text-gray-600 sm:w-[220px] sm:shrink-0">Payment terms</span>
          <Dropdown aria-label="Payment terms" value={terms} onChange={setTerms} options={TERMS} />
        </div>
      </SectionCard>
    </div>
  );
}
```

Each Save here only copies its sub-part's values so the template runs; a real page saves through an RPC or
`.update()` with `checkMutationResult()`, shows "Saving…" on the button, then a toast saying
what changed, and warns before leaving with unsaved changes (`UI_PATTERNS.md` › Controls and
feedback).

### C. Phone screen

```tsx
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import PhoneHeader from '../components/ui/PhoneHeader';
import PinnedAction from '../components/ui/PinnedAction';

const LINES = [
  { id: '1', name: 'Roundup PowerMax 3', unit: '2.5 gal jugs', qty: 12 },
  { id: '2', name: 'Class Act NG', unit: 'Bulk gal', qty: 240 },
];

export default function DeliveryStopScreen() {
  const navigate = useNavigate();
  const [step, setStep] = useState(1);
  return (
    <div className="phone-touch flex min-h-screen flex-col bg-cream">
      <PhoneHeader
        title="Henderson Farms"
        eyebrow="DEL-00412 · Stop 3 of 8"
        back={{ label: 'My route', onClick: () => navigate('/my-route') }}
        steps={{ labels: ['Arrive', 'Unload', 'Sign', 'Done'], current: step }}
      />
      <div className="flex-1 p-4">
        <ul className="divide-y divide-gray-100 overflow-hidden rounded-xl border border-gray-200 bg-white">
          {LINES.map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-3 px-4 py-3">
              <div>
                <p className="font-medium">{l.name}</p>
                <p className="text-sm text-gray-600">{l.unit}</p>
              </div>
              <span className="text-2xl font-bold tabular-nums">{l.qty}</span>
            </li>
          ))}
        </ul>
      </div>
      <PinnedAction onClick={() => setStep(2)}>Next: signature</PinnedAction>
    </div>
  );
}
```

Add `useState`/`useEffect`, `supabase`/`checkMutationResult` from `../lib/db`, or `useAuth`
from `../contexts/AuthContext` **only when the page uses them**.

Key rules:
- Use Tailwind CSS only (brand color: `crx-green` / `#1A7A50`; see `DESIGN.md`), the shared kit
  in `src/components/ui/`, and never a native `<select>` or date input (`Dropdown`, `DatePicker`)
- Lucide React icons only, never emoji; follow `DESIGN.md` › Looks generated: avoid
- Every data read has loading, empty and "Couldn't load" states (`DataTable`, `Skeleton`,
  `EmptyState`, `LoadFailedState`); report read errors to Sentry, never `console.error`
- Export as `default` function (required for lazy loading)
- `src/lib/db.ts` is the only Supabase client; call `assertRpcResult()` after RPCs and
  `checkMutationResult()` after `.update()` / `.delete()`
- Before opening the PR, run the UI rulebook checklist at the top of `docs/workflows/UI_PATTERNS.md`

## Step 3: Wire Up the Route

Every signed-in page lives in **one shared list, `src/appPages.tsx`**. The router
(`App.tsx`) builds its routes from it, the permission registry (`PAGE_PERMISSIONS` in
`src/lib/pagePermissions.ts`) is derived from it, and the sidebar takes each link's role
gate from it. Do **not** add routes to `App.tsx` or entries to `PAGE_PERMISSIONS` by hand.

### 3a. Add the lazy import to `src/appPages.tsx`

Find the lazy import block and add:

```typescript
const PageName = lazy(() => import('./pages/PageName'));
// Only if the page has a separate detail screen:
const PageNameDetail = lazy(() => import('./pages/PageNameDetail'));
```

### 3b. Add the page entry to `APP_PAGES` (REQUIRED)

Add one entry, under the matching category comment. The entry's position is the order the
Settings permission screen and the command palette show it in:

```tsx
{
  key: 'route-path', label: 'Page Title', category: 'Sell & Deliver', roles: ['admin', 'sales_rep'],
  routes: [
    { path: 'route-path', element: <PageName /> },
    { path: 'route-path/:id', element: <PageNameDetail /> },
  ],
},
```

- `key` is the permission and deny-list key, and must be the first segment of the address.
- `roles` is who may open it; the router wraps every route in `ProtectedRoute` with it.
- `label` and `category` name and group it on the Settings permission screen and in the
  command palette. Leave both out only for a page every listed role always sees and that can
  never be denied (like Team Board); it is then exempt from the deny list.
- `routes` paths are relative (no leading slash). The **first** route is the page's own
  address, where Settings, the command palette and the sidebar link. A route that fewer roles
  may open sets its own `roles` (see `deliveries/new`).
- Suspense is centralized in `RouteShell`. **Do not add a per-route `<Suspense>` wrapper.**

`src/lib/pagePermissions.test.ts` fails if a route's address does not map to its page's key.

### 3c. Add the sidebar nav link

Navigation lives in `src/components/layout/Sidebar.tsx` (there is **no**
`src/components/AppLayout.tsx` nav list). Each role has its own tree —
`officeNavigation`, `applicatorNavigation`, `driverNavigation`, selected by
`getNavigationForRole`. Add the item to the correct category's `items` array:

```tsx
{ path: '/route-path', label: 'Page Title', icon: <IconName className="w-4 h-4" /> },
```

`path` must be a page's own address from `src/appPages.tsx` — anything else fails
`npm run typecheck`. Which roles see the link comes from that page's `roles`; there is no
`roles` field on sidebar items. The sidebar label may differ from the Settings label.
Use `w-4 h-4` for category sub-items and `w-5 h-5` for standalone top-level links, matching
the surrounding entries. Choose a Lucide icon that matches the page's purpose.

### 3d. Update the route baseline

`src/routeBaseline.test.tsx` records, for every route and role, who can open it, and every
role's sidebar. A new page changes that recording on purpose, so re-record it:

```bash
UPDATE_ROUTE_BASELINE=1 npx vitest run src/routeBaseline.test.tsx
```

Then read the diff of `src/routeBaseline.json`: it must show only the new page's own rows — its
routes, its sidebar link, and (for a page with a Settings label) its entry in `permissions.pages`
plus its key in `permissions.byRole` for each role that may open it. Nothing about any other page
may change. Say in the PR which rows changed and why.

## Step 4: Update Documentation

### pages-routes.md
Read `docs/reference/pages-routes.md` and add a new row:

| Route | Page Component | Description | Access |
|-------|---------------|-------------|--------|
| /route-path | PageName | One-line description | Role info |

**Do not put page counts in `CLAUDE.md` or `AGENTS.md`.** Volatile counts belong in
`docs/reference/`, and `npm run check:agent-guidance` fails when they appear in the
always-loaded agent files. If a total is stated in `docs/reference/pages-routes.md`,
update it there.

## Step 5: Verify

```bash
npm run lint && npm run typecheck && npm run test -- src/lib/pagePermissions.test.ts src/routeBaseline.test.tsx && npm run build
```

Then actually open the page — done means the changed behavior ran and was observed:
start the dev preview, navigate to the new route, confirm it renders, the sidebar link
appears for an allowed role, and the console is clean. Check the phone width too if the
page is field-facing. Fix any errors before reporting done.

## Step 6: Print Summary

```
=== New Page Created ===

Component: src/pages/PageName.tsx
Page entry: src/appPages.tsx 'route-path' (roles: ..., Settings: [category] / [label])
Routes:    /route-path, ... (App.tsx builds them; RouteShell handles suspense)
Nav:       Sidebar.tsx → [category] in [officeNavigation|applicatorNavigation|driverNavigation]
Icon:      [IconName] from lucide-react

Docs updated:
  - docs/reference/pages-routes.md (new entry)
  - src/routeBaseline.json (re-recorded; only the new page's rows changed)

Lint: PASS
Typecheck: PASS
pagePermissions + routeBaseline tests: PASS
Build: PASS
Rendered: /route-path opened, renders, console clean
```

## Safety Rules

- NEVER skip the lazy import — all pages must be lazy-loaded
- NEVER add a route to `App.tsx` or an entry to `PAGE_PERMISSIONS` by hand — add the page
  to `src/appPages.tsx`, which both read
- NEVER re-record `src/routeBaseline.json` without reading its diff — it is the proof that
  nobody else's access changed
- NEVER skip the nav link — pages must be discoverable
- NEVER add a per-route `<Suspense>`; `RouteShell` already provides it
- NEVER add a page/route count to `CLAUDE.md` or `AGENTS.md`
- NEVER use icons from outside lucide-react
- NEVER use CSS frameworks other than Tailwind
- NEVER commit automatically — the user decides when
