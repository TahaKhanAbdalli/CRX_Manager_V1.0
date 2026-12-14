/**
 * Rebates.tsx — Manufacturer Rebate Program & Claims Management
 *
 * Track rebate programs from manufacturers, create claims against orders,
 * and reconcile payments received.
 */
import { useEffect, useRef, useState , useCallback } from 'react';
import { Plus, DollarSign, TrendingUp, FileText, Trash2, Pencil } from 'lucide-react';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Badge from '../components/ui/Badge';
import Input from '../components/ui/Input';
import Modal from '../components/ui/Modal';
import ConfirmModal from '../components/ui/ConfirmModal';
import DataTable, { type Column } from '../components/ui/DataTable';
import PageHeader from '../components/ui/PageHeader';
import { useToast } from '../components/ui/Toast';
import { useAuth } from '../contexts/AuthContext';
import { sanitizeError, supabase, checkMutationResult, assertRpcResult, hasRpcCode, RpcErrorCodes } from '../lib/db';
import { runCriticalAction } from '../lib/criticalAction';
import { fetchAllRows } from '../lib/pagedRead';
import { Sentry } from '../lib/sentry';
import { logActivity } from '../lib/activityLogger';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import { generateIdempotencyKey, getIdempotencyBindingRejection, getIdempotencyMismatchResult } from '../lib/idempotency';
import { parseLocalDate } from '../lib/dateUtils';
import { computeSeason } from '../utils/season';
import { formatExactCents, formatUSD as fmt } from '../lib/money';
import { isWholeCentDollarInput, MONEY_PRECISION_MESSAGE, parseDollarsToCents } from '../lib/parseCents';
import type { RebateProgram, RebateClaim, RebateClaimStatus } from '../types';
import { ProductOptionDetails, productOptionLabel, type ProductOptionPresentationModel } from '../components/products/ProductOptionPresentation';
import { toSentryError } from '../lib/sentryError';

type RebatePickerProduct = ProductOptionPresentationModel & {
  vendor: string | null;
  manufacturer: string | null;
};

type TabKey = 'programs' | 'claims';
type ClaimLoadState = 'loading' | 'ready' | 'unavailable';

interface ProgramRow extends RebateProgram {
  [k: string]: unknown;
  product_name?: string;
}

interface ClaimRow extends RebateClaim {
  [k: string]: unknown;
  program_name?: string;
  manufacturer?: string;
  farm_name?: string;
  product_name?: string;
  order_number?: string;
}

const REBATE_TYPE_LABELS: Record<string, string> = {
  per_unit: 'Per Unit',
  percentage: 'Percentage',
  volume_tier: 'Volume Tier',
  flat: 'Flat',
};

const NO_CLAIMS = { emptyTitle: 'No rebate claims', emptyDescription: 'Create a claim to submit for manufacturer rebate.' };
const CLAIM_EMPTY_STATES = {
  loading: NO_CLAIMS,
  ready: NO_CLAIMS,
  unavailable: { emptyTitle: 'Could not load rebate claims', emptyDescription: 'Refresh the page to try again.' },
};

export default function RebatesAccess() {
  const { profile, role } = useAuth();
  return role === 'sales_rep' ? <SalesRepRebates key={profile?.id} /> : <Rebates />;
}

function SalesRepRebates() {
  const [access, setAccess] = useState<'checking' | 'ready' | 'unavailable'>('checking');

  useEffect(() => {
    let current = true;
    // This read-only helper arrived with #2706, which requires #2632. Wait for the database protections before mounting.
    const checkAccess = async () => {
      try {
        const { data, error } = await supabase.rpc('_activity_row_hidden_from_caller', {
          p_event_type: 'rebate_claim_created',
          p_related_entity_type: 'rebate_claim',
        });
        if (error) throw error;
        const hidden = assertRpcResult<boolean>(data, '_activity_row_hidden_from_caller');
        if (current) setAccess(hidden === false ? 'ready' : 'unavailable');
      } catch {
        if (current) setAccess('unavailable');
      }
    };
    void checkAccess();
    return () => { current = false; };
  }, []);

  if (access === 'ready') return <Rebates />;
  return <p role="status">{access === 'checking' ? 'Checking Rebates access…' : 'Rebates is unavailable right now. Refresh to try again.'}</p>;
}

function formatClaimTotal(amounts: number[]): string {
  let total = 0n;
  for (const cents of amounts) {
    if (!Number.isSafeInteger(cents)) return 'Unavailable';
    total += BigInt(cents);
  }
  return formatExactCents(total);
}

function ClaimTotals({ claims, state }: { claims: ClaimRow[]; state: ClaimLoadState }) {
  const pending = claims.filter((claim) => claim.status === 'pending' || claim.status === 'submitted');
  const paidAmounts = claims.filter((claim) => claim.status === 'paid')
    .map((claim) => claim.paid_amount_cents ?? claim.claim_amount_cents);
  const status = { loading: 'Loading…', ready: null, unavailable: 'Unavailable' }[state];

  return (
    <>
      <Card>
        <div className="flex items-center gap-3 mb-1">
          <div className="w-10 h-10 rounded-lg bg-amber-50 flex items-center justify-center">
            <DollarSign className="w-5 h-5 text-amber-600" />
          </div>
          <span className="text-sm text-secondary">Pending Claims</span>
        </div>
        <p className="text-2xl font-semibold font-heading text-amber-600">
          {status ?? formatClaimTotal(pending.map((claim) => claim.claim_amount_cents))}
        </p>
        {state === 'ready' && <p className="text-xs text-secondary">{pending.length} claims</p>}
      </Card>
      <Card>
        <div className="flex items-center gap-3 mb-1">
          <div className="w-10 h-10 rounded-lg bg-crx-green-light flex items-center justify-center">
            <TrendingUp className="w-5 h-5 text-crx-green" />
          </div>
          <span className="text-sm text-secondary">Rebates Received</span>
        </div>
        <p className="text-2xl font-semibold font-heading text-crx-green">{status ?? formatClaimTotal(paidAmounts)}</p>
      </Card>
    </>
  );
}

function Rebates() {
  const { profile, role } = useAuth();
  const { toast } = useToast();
  const isAdmin = role === 'admin';
  // Per-claim idempotency keys: prevents double-submit on retry. New key per
  // distinct user intent (each claim creation, each transition).
  const keyUser = profile?.id || 'anon';
  const createClaimKey = useIdempotencyKey('create_rebate_claim', keyUser);
  const deleteProgramKey = useIdempotencyKey('delete_rebate_program', keyUser);
  // Transition keys scoped per (claimId, newStatus) so two concurrent admin
  // clicks on different claims don't collide on a page-scoped key (codex P2,
  // 2026-05-12) — without scoping, the second RPC's idempotency check would
  // return the first claim's cached payload and silently no-op the second
  // transition. Same intent retries still get the same key (retry safety).
  const transitionKeysRef = useRef<Map<string, string>>(new Map());
  const [tab, setTab] = useState<TabKey>('programs');
  const [programsLoading, setProgramsLoading] = useState(true);

  // Programs
  const [programs, setPrograms] = useState<ProgramRow[]>([]);
  const [programFilter, setProgramFilter] = useState<'all' | 'active' | 'expired' | 'closed'>('all');

  // Claims
  const [claims, setClaims] = useState<ClaimRow[]>([]);
  const [claimLoadState, setClaimLoadState] = useState<ClaimLoadState>('loading');
  const [claimFilter, setClaimFilter] = useState<'all' | 'pending' | 'submitted' | 'approved' | 'paid'>('all');

  // Shared lookups
  const [products, setProducts] = useState<RebatePickerProduct[]>([]);
  const [customers, setCustomers] = useState<{ id: string; farm_name: string }[]>([]);
  const [orders, setOrders] = useState<{ id: string; order_number: string; customer_id: string }[]>([]);

  // Program modal
  const [pModalOpen, setPModalOpen] = useState(false);
  const [pEditId, setPEditId] = useState<string | null>(null);
  const [pForm, setPForm] = useState({
    program_name: '',
    manufacturer: '',
    season: computeSeason(),
    product_id: '',
    rebate_type: 'per_unit' as string,
    rebate_amount: '',
    rebate_pct: '',
    min_volume: '',
    max_volume: '',
    start_date: '',
    end_date: '',
    notes: '',
  });

  // Claim modal
  const [cModalOpen, setCModalOpen] = useState(false);
  const [cForm, setCForm] = useState({
    program_id: '',
    order_id: '',
    customer_id: '',
    product_id: '',
    quantity: '',
    claim_amount_cents: '',
    notes: '',
  });

  const [saving, setSaving] = useState(false);

  // Confirm modal states
  const [deleteProgramConfirmOpen, setDeleteProgramConfirmOpen] = useState(false);
  const [deleteProgramTarget, setDeleteProgramTarget] = useState<{ id: string; name: string } | null>(null);
  const [deleteClaimConfirmOpen, setDeleteClaimConfirmOpen] = useState(false);
  const [deleteClaimTarget, setDeleteClaimTarget] = useState<{ id: string; number: string } | null>(null);

  useEffect(() => {
    if (isAdmin) return;
    setPModalOpen(false);
    setDeleteProgramConfirmOpen(false);
    setDeleteProgramTarget(null);
    setDeleteClaimConfirmOpen(false);
    setDeleteClaimTarget(null);
  }, [isAdmin]);

  const fetchLookups = async () => {
    const [prodRes, custRes, ordRes] = await Promise.all([
      fetchAllRows((from, to) => supabase.from('products').select('id, product_name, sku, vendor, manufacturer, unit_size, packaging_variant, container_size, container_unit, inventory_unit, return_policy, is_full_tote_only, product_family:product_families(name)', { count: 'exact' }).eq('is_active', true).order('product_name').order('id').range(from, to)),
      fetchAllRows((from, to) => supabase.from('customers').select('id, farm_name', { count: 'exact' }).order('farm_name').order('id').range(from, to)),
      fetchAllRows((from, to) => supabase.from('orders').select('id, order_number, customer_id', { count: 'exact' }).is('deleted_at', null).order('order_date', { ascending: false }).order('id').range(from, to)),
    ]);
    if (prodRes.error) {
      toast('error', 'Failed to load Products. Retry before saving a rebate.');
      Sentry.captureException(prodRes.error, { tags: { source: 'fetch', action: 'load_rebate_products' } });
    }
    if (custRes.error) toast('error', 'Failed to load customers');
    if (ordRes.error) toast('error', 'Failed to load orders');
    setProducts((prodRes.data || []) as unknown as RebatePickerProduct[]);
    setCustomers(custRes.data || []);
    setOrders(ordRes.data || []);
  };

  useEffect(() => {
    fetchLookups();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Totals load alongside programs. Each list ignores older responses from its own refreshes.
  const programFetchSeq = useRef(0);
  const claimFetchSeq = useRef(0);
  const fetchPrograms = useCallback(async () => {
    const seq = ++programFetchSeq.current;
    setProgramsLoading(true);
    const { data, error } = await fetchAllRows((from, to) => supabase
      .from('rebate_programs')
      .select('*, product:products(product_name)', { count: 'exact' })
      .order('start_date', { ascending: false })
      .order('id')
      .range(from, to));
    if (seq !== programFetchSeq.current) return;

    if (error) {
      toast('error', 'Failed to load rebate programs');
      Sentry.captureException(error);
    }
    const mapped = ((data || []) as Array<Record<string, unknown> & { product?: { product_name?: string } }>).map((p) => ({
      ...p,
      product_name: p.product?.product_name || null,
    })) as unknown as ProgramRow[];
    setPrograms(mapped);
    setProgramsLoading(false);
  }, [toast]);

  const fetchClaims = useCallback(async () => {
    const seq = ++claimFetchSeq.current;
    setClaimLoadState('loading');
    const { data, error } = await fetchAllRows((from, to) => supabase
      .from('rebate_claims')
      .select('*, program:rebate_programs(program_name, manufacturer), customer:customers(farm_name), product:products(product_name), order:orders(order_number)', { count: 'exact' })
      .order('created_at', { ascending: false })
      .order('id')
      .range(from, to));
    if (seq !== claimFetchSeq.current) return;

    if (error) {
      toast('error', 'Failed to load rebate claims');
      Sentry.captureException(error);
      setClaims([]);
      setClaimLoadState('unavailable');
      return;
    }
    const mapped = ((data || []) as Array<Record<string, unknown> & { program?: { program_name?: string; manufacturer?: string }; customer?: { farm_name?: string }; product?: { product_name?: string }; order?: { order_number?: string } }>).map((c) => ({
      ...c,
      program_name: c.program?.program_name || '',
      manufacturer: c.program?.manufacturer || '',
      farm_name: c.customer?.farm_name || '',
      product_name: c.product?.product_name || '',
      order_number: c.order?.order_number || '',
    })) as unknown as ClaimRow[];
    setClaims(mapped);
    setClaimLoadState('ready');
  }, [toast]);

  useEffect(() => {
    if (tab === 'programs') fetchPrograms();
    // Claim totals are visible on both tabs, including the initial Programs tab.
    fetchClaims();
  }, [tab, fetchPrograms, fetchClaims]);

  // ===== Program CRUD =====
  const openAddProgram = () => {
    setPEditId(null);
    setPForm({
      program_name: '',
      manufacturer: '',
      season: computeSeason(),
      product_id: '',
      rebate_type: 'per_unit',
      rebate_amount: '',
      rebate_pct: '',
      min_volume: '',
      max_volume: '',
      start_date: '',
      end_date: '',
      notes: '',
    });
    setPModalOpen(true);
  };

  const openEditProgram = (p: ProgramRow) => {
    if (!isAdmin) return;
    setPEditId(p.id);
    setPForm({
      program_name: p.program_name,
      manufacturer: p.manufacturer,
      season: p.season,
      product_id: p.product_id || '',
      rebate_type: p.rebate_type,
      rebate_amount: String(p.rebate_amount),
      rebate_pct: p.rebate_pct != null ? String(p.rebate_pct) : '',
      min_volume: p.min_volume != null ? String(p.min_volume) : '',
      max_volume: p.max_volume != null ? String(p.max_volume) : '',
      start_date: p.start_date,
      end_date: p.end_date,
      notes: p.notes || '',
    });
    setPModalOpen(true);
  };

  const handleSaveProgram = async () => {
    if (!isAdmin) return;
    if (!pForm.program_name || !pForm.manufacturer || !pForm.start_date || !pForm.end_date) {
      toast('error', 'Fill in required fields');
      return;
    }
    const payload = {
      program_name: pForm.program_name,
      manufacturer: pForm.manufacturer,
      season: pForm.season,
      product_id: pForm.product_id || null,
      rebate_type: pForm.rebate_type,
      rebate_amount: Number(pForm.rebate_amount) || 0,
      rebate_pct: pForm.rebate_pct ? Number(pForm.rebate_pct) : null,
      min_volume: pForm.min_volume ? Number(pForm.min_volume) : null,
      max_volume: pForm.max_volume ? Number(pForm.max_volume) : null,
      start_date: pForm.start_date,
      end_date: pForm.end_date,
      notes: pForm.notes || null,
    };

    await runCriticalAction({
      action: async () => {
        if (pEditId) {
          const result = await supabase.from('rebate_programs').update(payload).eq('id', pEditId).select();
          checkMutationResult(result, 'Update rebate program');
        } else {
          const result = await supabase.from('rebate_programs').insert(payload).select();
          checkMutationResult(result, 'Create rebate program');
          if (profile) logActivity({ event: 'rebate_program_created', description: `Rebate program "${pForm.program_name}" created`, performedBy: profile.id });
        }
      },
      toast,
      setLoading: setSaving,
      successMessage: pEditId ? 'Rebate program updated' : 'Rebate program created',
      sentryTag: pEditId ? 'update_rebate_program' : 'create_rebate_program',
      onSuccess: () => {
        setPModalOpen(false);
        fetchPrograms();
      },
    });
  };

  // ===== Claim CRUD =====
  const openAddClaim = () => {
    // Codex P2 fix (PR #59, 2026-05-16): reset the createClaimKey on every
    // modal open. Without this, if claim A succeeds but the response is
    // lost, then the user reopens or edits the form and submits claim B,
    // both calls share the same page-scoped key and the server replays
    // A's cached result without inserting claim B.
    createClaimKey.resetKey();
    setCForm({
      program_id: '',
      order_id: '',
      customer_id: '',
      product_id: '',
      quantity: '',
      claim_amount_cents: '',
      notes: '',
    });
    setCModalOpen(true);
  };

  const handleSaveClaim = async () => {
    if (!cForm.program_id || !cForm.quantity || !cForm.claim_amount_cents) {
      toast('error', 'Fill in required fields');
      return;
    }
    const quantity = Number(cForm.quantity);
    if (!/^\d*(?:\.\d{0,2})?$/.test(cForm.quantity) || !(quantity > 0 && quantity < 100_000_000)) {
      toast('error', 'Enter a quantity from 0.01 to 99,999,999.99 with up to two decimal places.');
      return;
    }
    const claimDollars = String(cForm.claim_amount_cents);
    const claimAmountCents = parseDollarsToCents(claimDollars);
    if (!isWholeCentDollarInput(claimDollars) || claimAmountCents === null || claimAmountCents <= 0) {
      toast('error', `Claim amount must be more than $0.00. ${MONEY_PRECISION_MESSAGE}`);
      return;
    }

    await runCriticalAction<{ claim_id: string; claim_number: string }>({
      action: async () => {
        // Atomic create via RPC — generates claim_number under counter row-lock
        // (audit #33: replaces the racy `count(*) + 1` pattern that could produce
        // duplicate claim numbers under concurrent inserts).
        const { data, error } = await supabase.rpc('create_rebate_claim', {
          p_program_id: cForm.program_id,
          p_quantity: quantity,
          p_claim_amount_cents: claimAmountCents,
          p_order_id: cForm.order_id || undefined,
          p_customer_id: cForm.customer_id || undefined,
          p_product_id: cForm.product_id || undefined,
          p_notes: cForm.notes || undefined,
          p_idempotency_key: createClaimKey.getKey(),
        });
        if (error) {
          // The key was used for a different claim (an edit after a lost reply) or by someone else:
          // nothing ran now, so retire it and reload. If that earlier attempt created a claim, say so instead of making
          // a second one under a fresh key.
          const bindingRejection = getIdempotencyBindingRejection(error);
          if (bindingRejection === 'intent' || bindingRejection === 'actor') {
            createClaimKey.resetKey();
            fetchClaims();
            const earlier = getIdempotencyMismatchResult(error, 'create_rebate_claim');
            if (typeof earlier?.claim_number === 'string') {
              setCModalOpen(false);
              throw new Error(`Claim ${earlier.claim_number} was already created by an earlier attempt. Open it to make changes.`);
            }
          }
          throw error;
        }
        const result = assertRpcResult<{ claim_id: string; claim_number: string }>(data, 'create_rebate_claim');
        if (profile) logActivity({ event: 'rebate_claim_created', description: `Rebate claim ${result.claim_number} created`, performedBy: profile.id });
        return result;
      },
      toast,
      setLoading: setSaving,
      sentryTag: 'create_rebate_claim',
      onSuccess: (result) => {
        createClaimKey.resetKey();
        setCModalOpen(false);
        fetchClaims();
        toast('success', `Claim ${result?.claim_number ?? ''} created`);
      },
    });
  };

  const updateClaimStatus = async (claimId: string, newStatus: RebateClaimStatus) => {
    if (!isAdmin) return;
    const scope = `${claimId}:${newStatus}`;
    let idempotencyKey = transitionKeysRef.current.get(scope);
    if (!idempotencyKey) {
      idempotencyKey = generateIdempotencyKey('transition_rebate_claim', profile?.id || 'anon');
      transitionKeysRef.current.set(scope, idempotencyKey);
    }
    await runCriticalAction({
      action: async () => {
        // Atomic state-machine transition via RPC — server validates the
        // transition under SELECT FOR UPDATE on the claim row (audit #33:
        // prevents lost-update from concurrent admin clicks).
        const { data, error } = await supabase.rpc('transition_rebate_claim', {
          p_claim_id: claimId,
          p_new_status: newStatus,
          p_idempotency_key: idempotencyKey,
        });
        if (error) {
          // A key used for another request or person retires (a transition cannot repeat: the body
          // refuses a claim no longer in the old status); reload so one an earlier attempt made shows.
          const bindingRejection = getIdempotencyBindingRejection(error);
          if (bindingRejection === 'intent' || bindingRejection === 'actor') {
            transitionKeysRef.current.delete(scope);
            fetchClaims();
          }
          if (hasRpcCode(error, RpcErrorCodes.INVALID_TRANSITION)) {
            throw new Error('This claim is no longer in the expected state — refresh and try again.');
          }
          throw error;
        }
        assertRpcResult<{ old_status: string; new_status: string }>(data, 'transition_rebate_claim');
        if (profile) logActivity({ event: 'rebate_claim_updated', description: `Rebate claim status → ${newStatus}`, performedBy: profile.id });
      },
      toast,
      successMessage: `Claim marked as ${newStatus}`,
      sentryTag: 'update_rebate_claim_status',
      onSuccess: () => {
        transitionKeysRef.current.delete(scope);
        fetchClaims();
      },
    });
  };

  // ===== Delete Program =====
  const handleDeleteProgram = (programId: string, programName: string) => {
    setDeleteProgramTarget({ id: programId, name: programName });
    setDeleteProgramConfirmOpen(true);
  };

  const doDeleteProgram = async () => {
    if (!isAdmin || !deleteProgramTarget) return;
    const { id: programId, name: programName } = deleteProgramTarget;
    setDeleteProgramConfirmOpen(false);
    setDeleteProgramTarget(null);
    try {
      // One database call deletes the claims and the program together, so a failure keeps both.
      // The key stays until the call is confirmed: a retry after a lost reply replays the saved result.
      const { data, error } = await supabase.rpc('delete_rebate_program', {
        p_program_id: programId,
        p_idempotency_key: deleteProgramKey.getKeyFor(programId),
      });
      if (error) throw error;
      assertRpcResult<{ program_id: string }>(data, 'delete_rebate_program');
      deleteProgramKey.resetKeyFor(programId);
      toast('success', `Rebate program "${programName}" deleted`);
      if (profile) logActivity({ event: 'rebate_program_deleted', description: `Rebate program "${programName}" deleted`, performedBy: profile.id });
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'delete_rebate_program' } });
      toast('error', sanitizeError(err));
    } finally {
      fetchPrograms();
      fetchClaims();
    }
  };

  // ===== Delete Claim =====
  const handleDeleteClaim = (claimId: string, claimNumber: string) => {
    setDeleteClaimTarget({ id: claimId, number: claimNumber });
    setDeleteClaimConfirmOpen(true);
  };

  const doDeleteClaim = async () => {
    if (!isAdmin || !deleteClaimTarget) return;
    const { id: claimId, number: claimNumber } = deleteClaimTarget;
    setDeleteClaimConfirmOpen(false);
    setDeleteClaimTarget(null);
    try {
      const result = await supabase.from('rebate_claims').delete().eq('id', claimId).select();
      checkMutationResult(result, 'Delete rebate claim');
      toast('success', `Claim ${claimNumber} deleted`);
      if (profile) logActivity({ event: 'rebate_claim_deleted', description: `Rebate claim ${claimNumber} deleted`, performedBy: profile.id });
      fetchClaims();
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'delete_rebate_claim' } });
      toast('error', sanitizeError(err));
    }
  };

  const filteredPrograms = programs.filter((p) => programFilter === 'all' || p.status === programFilter);
  const filteredClaims = claims.filter((c) => claimFilter === 'all' || c.status === claimFilter);

  const programColumns: Column<ProgramRow>[] = [
    {
      key: 'program_name',
      header: 'Program',
      sortable: true,
      render: (r) => (
        isAdmin ? (
          <button onClick={() => openEditProgram(r)} className="font-medium text-crx-green hover:underline text-left">
            {r.program_name}
          </button>
        ) : <span className="font-medium">{r.program_name}</span>
      ),
    },
    { key: 'manufacturer', header: 'Manufacturer', sortable: true },
    { key: 'product_name', header: 'Product', render: (r) => r.product_name || 'All products' },
    {
      key: 'rebate_type',
      header: 'Type',
      render: (r) => <Badge variant="default">{REBATE_TYPE_LABELS[r.rebate_type] || r.rebate_type}</Badge>,
    },
    {
      key: 'rebate_amount',
      header: 'Amount',
      render: (r) =>
        r.rebate_type === 'percentage'
          ? `${r.rebate_pct}%`
          : fmt(r.rebate_amount),
    },
    { key: 'season', header: 'Season', sortable: true },
    {
      key: 'start_date',
      header: 'Period',
      render: (r) =>
        `${parseLocalDate(r.start_date).toLocaleDateString()} – ${parseLocalDate(r.end_date).toLocaleDateString()}`,
    },
    {
      key: 'status',
      header: 'Status',
      render: (r) => (
        <Badge variant={r.status === 'active' ? 'success' : r.status === 'expired' ? 'warning' : 'default'}>
          {r.status}
        </Badge>
      ),
    },
    ...(isAdmin
      ? [
          {
            key: 'id' as string,
            header: 'Actions',
            render: (r: ProgramRow) => (
              <div className="flex items-center gap-1">
                <button
                  onClick={(e) => { e.stopPropagation(); openEditProgram(r); }}
                  className="p-1.5 text-gray-400 hover:text-crx-green rounded-lg hover:bg-gray-100 transition-colors"
                  title="Edit program"
                >
                  <Pencil className="w-4 h-4" />
                </button>
                <button
                  onClick={(e) => { e.stopPropagation(); handleDeleteProgram(r.id, r.program_name); }}
                  className="p-1.5 text-gray-400 hover:text-red-600 rounded-lg hover:bg-red-50 transition-colors"
                  title="Delete program"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ),
          },
        ]
      : []),
  ];

  const claimColumns: Column<ClaimRow>[] = [
    { key: 'claim_number', header: 'Claim #', sortable: true, render: (r) => <span className="font-medium">{r.claim_number}</span> },
    { key: 'program_name', header: 'Program', sortable: true },
    { key: 'manufacturer', header: 'Manufacturer' },
    { key: 'farm_name', header: 'Customer', render: (r) => r.farm_name || '-' },
    { key: 'order_number', header: 'Order', render: (r) => r.order_number || '-' },
    { key: 'quantity', header: 'Qty', render: (r) => r.quantity.toLocaleString() },
    { key: 'claim_amount_cents', header: 'Claim Amount', sortable: true, render: (r) => <span className="font-mono">{formatClaimTotal([r.claim_amount_cents])}</span> },
    {
      key: 'status',
      header: 'Status',
      render: (r) => (
        <Badge
          variant={
            r.status === 'paid'
              ? 'success'
              : r.status === 'approved'
                ? 'info'
                : r.status === 'rejected'
                  ? 'error'
                  : 'warning'
          }
        >
          {r.status}
        </Badge>
      ),
    },
    {
      key: 'id',
      header: 'Actions',
      render: (r: ClaimRow) => {
        return (
          <div className="flex items-center gap-1">
            {r.status === 'pending' && (
              <Button size="sm" variant="secondary" onClick={(e) => { e.stopPropagation(); updateClaimStatus(r.id, 'submitted'); }}>
                Submit
              </Button>
            )}
            {r.status === 'submitted' && (
              <Button size="sm" variant="secondary" onClick={(e) => { e.stopPropagation(); updateClaimStatus(r.id, 'approved'); }}>
                Approve
              </Button>
            )}
            {r.status === 'approved' && (
              <Button size="sm" variant="primary" onClick={(e) => { e.stopPropagation(); updateClaimStatus(r.id, 'paid'); }}>
                Mark Paid
              </Button>
            )}
            <button
              onClick={(e) => { e.stopPropagation(); handleDeleteClaim(r.id, r.claim_number); }}
              className="p-1.5 text-gray-400 hover:text-red-600 rounded-lg hover:bg-red-50 transition-colors"
              title="Delete claim"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        );
      },
    },
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Manufacturer"
        accent="Rebates"
        actions={(
          <div className="flex gap-2">
          {tab === 'programs' && isAdmin && (
            <Button icon={<Plus className="w-4 h-4" />} onClick={openAddProgram}>
              Add Program
            </Button>
          )}
          {tab === 'claims' && (
            <Button icon={<Plus className="w-4 h-4" />} onClick={openAddClaim}>
              New Claim
            </Button>
          )}
          </div>
        )}
      />

      {/* Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card>
          <div className="flex items-center gap-3 mb-1">
            <div className="w-10 h-10 rounded-lg bg-blue-50 flex items-center justify-center">
              <FileText className="w-5 h-5 text-blue-600" />
            </div>
            <span className="text-sm text-secondary">Active Programs</span>
          </div>
          <p className="text-2xl font-semibold font-heading text-nav-dark">
            {programs.filter((p) => p.status === 'active').length}
          </p>
        </Card>
        <ClaimTotals claims={claims} state={claimLoadState} />
      </div>

      {/* Tabs */}
      <div className="flex gap-1 bg-gray-100 p-1 rounded-lg w-fit">
        {([
          { key: 'programs' as TabKey, label: 'Programs' },
          { key: 'claims' as TabKey, label: 'Claims' },
        ]).map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`px-4 py-2 text-sm font-medium rounded-md transition-colors ${
              tab === t.key ? 'bg-white text-nav-dark shadow-sm' : 'text-secondary hover:text-nav-dark'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Filters */}
      {tab === 'programs' && (
        <div className="flex gap-2">
          {(['all', 'active', 'expired', 'closed'] as const).map((f) => (
            <button
              key={f}
              onClick={() => setProgramFilter(f)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                programFilter === f
                  ? 'bg-crx-green text-white border-crx-green'
                  : 'border-gray-200 text-secondary hover:border-crx-green hover:text-crx-green'
              }`}
            >
              {f.charAt(0).toUpperCase() + f.slice(1)}
            </button>
          ))}
        </div>
      )}

      {tab === 'claims' && (
        <div className="flex gap-2">
          {(['all', 'pending', 'submitted', 'approved', 'paid'] as const).map((f) => (
            <button
              key={f}
              onClick={() => setClaimFilter(f)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                claimFilter === f
                  ? 'bg-crx-green text-white border-crx-green'
                  : 'border-gray-200 text-secondary hover:border-crx-green hover:text-crx-green'
              }`}
            >
              {f.charAt(0).toUpperCase() + f.slice(1)}
            </button>
          ))}
        </div>
      )}

      {/* Tables */}
      <Card padding={false}>
        <div className="p-5">
          {tab === 'programs' && (
            <DataTable<ProgramRow>
              columns={programColumns}
              data={filteredPrograms}
              loading={programsLoading}
              searchable
              searchPlaceholder="Search programs..."
              searchKeys={['program_name', 'manufacturer']}
              emptyTitle="No rebate programs"
              emptyDescription="Programs appear here once an administrator adds them."
            />
          )}
          {tab === 'claims' && (
            <DataTable<ClaimRow>
              columns={claimColumns.filter((column) => isAdmin || column.key !== 'id')}
              data={filteredClaims}
              loading={claimLoadState === 'loading'}
              searchable
              searchPlaceholder="Search claims..."
              searchKeys={['claim_number', 'program_name', 'manufacturer', 'farm_name']}
              {...CLAIM_EMPTY_STATES[claimLoadState]}
            />
          )}
        </div>
      </Card>

      {/* ========== PROGRAM MODAL ========== */}
      <Modal open={isAdmin && pModalOpen} onClose={() => setPModalOpen(false)} title={pEditId ? 'Edit Rebate Program' : 'New Rebate Program'} size="large">
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <Input
              label="Program Name *"
              value={pForm.program_name}
              onChange={(e) => setPForm({ ...pForm, program_name: e.target.value })}
            />
            <Input
              label="Manufacturer *"
              value={pForm.manufacturer}
              onChange={(e) => setPForm({ ...pForm, manufacturer: e.target.value })}
            />
          </div>

          <div className="grid grid-cols-3 gap-4">
            <div>
              <label className="text-sm font-medium text-nav-dark">Product (optional)</label>
              <select
                value={pForm.product_id}
                onChange={(e) => setPForm({ ...pForm, product_id: e.target.value })}
                className="mt-1 w-full px-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              >
                <option value="">All products from manufacturer</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {productOptionLabel(p)}
                  </option>
                ))}
              </select>
              {products.find((product) => product.id === pForm.product_id) && (
                <ProductOptionDetails product={products.find((product) => product.id === pForm.product_id)!} />
              )}
            </div>
            <div>
              <label className="text-sm font-medium text-nav-dark">Rebate Type</label>
              <select
                value={pForm.rebate_type}
                onChange={(e) => setPForm({ ...pForm, rebate_type: e.target.value })}
                className="mt-1 w-full px-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              >
                <option value="per_unit">Per Unit ($)</option>
                <option value="percentage">Percentage (%)</option>
                <option value="volume_tier">Volume Tier</option>
                <option value="flat">Flat Amount</option>
              </select>
            </div>
            <Input
              label="Season"
              type="number"
              value={String(pForm.season)}
              onChange={(e) => setPForm({ ...pForm, season: Number(e.target.value) })}
            />
          </div>

          <div className="grid grid-cols-4 gap-4">
            <Input
              label="Rebate Amount ($)"
              type="number"
              value={pForm.rebate_amount}
              onChange={(e) => setPForm({ ...pForm, rebate_amount: e.target.value })}
            />
            <Input
              label="Rebate %"
              type="number"
              value={pForm.rebate_pct}
              onChange={(e) => setPForm({ ...pForm, rebate_pct: e.target.value })}
            />
            <Input
              label="Min Volume"
              type="number"
              value={pForm.min_volume}
              onChange={(e) => setPForm({ ...pForm, min_volume: e.target.value })}
            />
            <Input
              label="Max Volume"
              type="number"
              value={pForm.max_volume}
              onChange={(e) => setPForm({ ...pForm, max_volume: e.target.value })}
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <Input
              label="Start Date *"
              type="date"
              value={pForm.start_date}
              onChange={(e) => setPForm({ ...pForm, start_date: e.target.value })}
            />
            <Input
              label="End Date *"
              type="date"
              value={pForm.end_date}
              onChange={(e) => setPForm({ ...pForm, end_date: e.target.value })}
            />
          </div>

          <Input
            label="Notes"
            value={pForm.notes}
            onChange={(e) => setPForm({ ...pForm, notes: e.target.value })}
          />

          <div className="flex justify-end gap-3 pt-2">
            <Button variant="ghost" onClick={() => setPModalOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleSaveProgram} loading={saving}>
              {pEditId ? 'Save Changes' : 'Create Program'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Confirm Modals */}
      <ConfirmModal
        open={isAdmin && deleteProgramConfirmOpen}
        onClose={() => { setDeleteProgramConfirmOpen(false); setDeleteProgramTarget(null); }}
        onConfirm={doDeleteProgram}
        title="Delete Rebate Program"
        message={`Delete rebate program "${deleteProgramTarget?.name}"? This will also delete all claims under this program.`}
        confirmLabel="Delete Program"
        variant="danger"
      />
      <ConfirmModal
        open={isAdmin && deleteClaimConfirmOpen}
        onClose={() => { setDeleteClaimConfirmOpen(false); setDeleteClaimTarget(null); }}
        onConfirm={doDeleteClaim}
        title="Delete Rebate Claim"
        message={`Delete rebate claim ${deleteClaimTarget?.number}?`}
        confirmLabel="Delete Claim"
        variant="danger"
      />

      {/* ========== CLAIM MODAL ========== */}
      <Modal open={cModalOpen} onClose={() => setCModalOpen(false)} title="New Rebate Claim">
        <div className="space-y-4">
          <div>
            <label className="text-sm font-medium text-nav-dark">Rebate Program *</label>
            <select
              value={cForm.program_id}
              onChange={(e) => setCForm({ ...cForm, program_id: e.target.value })}
              className="mt-1 w-full px-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
            >
              <option value="">Select program...</option>
              {programs
                .filter((p) => p.status === 'active')
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.program_name} ({p.manufacturer})
                  </option>
                ))}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="text-sm font-medium text-nav-dark">Customer</label>
              <select
                value={cForm.customer_id}
                onChange={(e) => setCForm({ ...cForm, customer_id: e.target.value })}
                className="mt-1 w-full px-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              >
                <option value="">Optional...</option>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.farm_name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-sm font-medium text-nav-dark">Order</label>
              <select
                value={cForm.order_id}
                onChange={(e) => setCForm({ ...cForm, order_id: e.target.value })}
                className="mt-1 w-full px-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              >
                <option value="">Optional...</option>
                {orders.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.order_number}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="text-sm font-medium text-nav-dark">Product</label>
            <select
              value={cForm.product_id}
              onChange={(e) => setCForm({ ...cForm, product_id: e.target.value })}
              className="mt-1 w-full px-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
            >
              <option value="">Optional...</option>
              {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {productOptionLabel(p)}
                  </option>
                ))}
              </select>
              {products.find((product) => product.id === cForm.product_id) && (
                <ProductOptionDetails product={products.find((product) => product.id === cForm.product_id)!} />
              )}
          </div>

          <div className="grid grid-cols-2 gap-4">
            <Input
              label="Quantity *"
              type="number"
              min="0.01"
              step="0.01"
              value={cForm.quantity}
              onChange={(e) => setCForm({ ...cForm, quantity: e.target.value })}
            />
            <Input
              label="Claim Amount ($) *"
              type="number"
              value={cForm.claim_amount_cents}
              onChange={(e) => setCForm({ ...cForm, claim_amount_cents: e.target.value })}
            />
          </div>

          <Input
            label="Notes"
            value={cForm.notes}
            onChange={(e) => setCForm({ ...cForm, notes: e.target.value })}
          />

          <div className="flex justify-end gap-3 pt-2">
            <Button variant="ghost" onClick={() => setCModalOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleSaveClaim} loading={saving}>
              Create Claim
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
