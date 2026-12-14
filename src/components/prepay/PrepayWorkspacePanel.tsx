/**
 * PrepayWorkspace — Split-panel workspace for applying prepay buckets
 * to unpaid invoices. Fully manual — bookkeeper has 100% control.
 *
 * Layout: Left panel (prepay buckets by check) | Right panel (unpaid invoices)
 * Bottom toolbar: Save Allocations | Reset
 */
import { useEffect, useState, useCallback, useRef } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import {
  ArrowLeft, ArrowRight, CheckCircle2, DollarSign, RotateCcw, Save,
} from 'lucide-react';
import Card from '../ui/Card';
import Button from '../ui/Button';
import Badge from '../ui/Badge';
import Input from '../ui/Input';
import Modal from '../ui/Modal';
import { LoadFailedState } from '../ui/EmptyState';
import { useToast } from '../ui/Toast';
import { useAuth } from '../../contexts/AuthContext';
import { supabase, assertRpcResult } from '../../lib/db';
import type { Json } from '../../types/supabase';
import { runCriticalAction } from '../../lib/criticalAction';
import { useIdempotencyKey } from '../../hooks/useIdempotencyKey';
import { getIdempotencyBindingRejection } from '../../lib/idempotency';
import { MONEY_PRECISION_MESSAGE, parseDollarsToCents } from '../../lib/parseCents';
import { localToday, todayInBusinessTz } from '../../lib/dateUtils';
import { earlyPayMissedText, prepayFullCents } from '../../lib/earlyPay';
import { formatCents as fmt } from '../../lib/money';
import { fetchAllRows, pageWithList } from '../../lib/pagedRead';
import { Sentry } from '../../lib/sentry';
import { CUSTOMER_PARAM } from '../../hooks/useCustomerParam';

interface PrepayBucket {
  id: string;
  customer_id: string;
  reference_number: string | null;
  bucket_label: string | null;
  original_amount_cents: number;
  balance_cents: number;
  created_at: string;
}

interface UnpaidInvoice {
  id: string;
  invoice_number: string;
  invoice_type?: string;
  total_amount_cents: number;
  balance_cents: number;
  discount_earned_cents?: number | null;
  due_date: string | null;
  created_at: string;
}

interface PendingAllocation {
  prepay_credit_id: string;
  invoice_id: string;
  amount_cents: number;
}


type EarlyPayOffers = Record<string, { offerCents: number; discountDate: string }>;

// M5 (Mason's review MED 4): "Full" pays an invoice with an open early-pay offer in full WITH its discount. Only
// offers the database still says can be earned; a failed read leaves Full as it was (the whole rest).
async function readEarlyPayOffers(loaded: UnpaidInvoice[]): Promise<EarlyPayOffers> {
  const offers: EarlyPayOffers = {};
  const offered = loaded.filter((i) => i.invoice_type === 'chemical_sale' && (i.discount_earned_cents ?? 0) > 0).map((i) => i.id);
  for (let i = 0; i < offered.length; i += 500) {
    const { data: ep, error: epError } = await supabase.rpc('get_invoice_early_pay', { p_invoice_ids: offered.slice(i, i + 500) });
    let rows: Array<{ invoice_id: string; offer_cents: number; discount_date: string | null; taken_cents: number; blocked: string | null }> | null = null;
    if (!epError) { try { rows = assertRpcResult(ep, 'get_invoice_early_pay'); } catch { rows = null; } }
    for (const r of Array.isArray(rows) ? rows : []) {
      if (r.offer_cents > 0 && r.discount_date && r.taken_cents === 0 && !r.blocked) offers[r.invoice_id] = { offerCents: r.offer_cents, discountDate: r.discount_date };
    }
  }
  return offers;
}

// S4 (Taha 2026-12-08, warn): an apply that pays an invoice down to its open offer saves even if the offer was
// withdrawn or can no longer be earned before the save; say what is still owed. A failed read only skips the warning.
async function warnMissedDiscounts(expected: Map<string, { offerCents: number; number: string }>,
  warn: (text: string) => void): Promise<void> {
  if (expected.size === 0) return;
  const { data, error } = await supabase.rpc('get_invoice_early_pay', { p_invoice_ids: [...expected.keys()].slice(0, 500) });
  if (error) return;
  let rows: Array<{ invoice_id: string; offer_cents: number; taken_cents: number; blocked: string | null; discount_date: string | null }>;
  try { rows = assertRpcResult(data, 'get_invoice_early_pay'); } catch { return; }
  for (const r of Array.isArray(rows) ? rows : []) {
    const want = expected.get(r.invoice_id);
    const text = want ? earlyPayMissedText(r, want.offerCents) : null;
    if (want && text) warn(`${want.number}: ${text}`);
  }
}

export default function PrepayWorkspacePanel() {
  const { profile } = useAuth();
  const { toast } = useToast();
  const batchApplyIdem = useIdempotencyKey('batch_apply_prepayments', profile?.id || '');
  const navigate = useNavigate();
  // The chosen customer lives in the address (?customer=), shared with the other Prepay Credits
  // and A/R tabs, so it carries between tabs and survives a refresh.
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedCustomerId = searchParams.get(CUSTOMER_PARAM) || '';
  const setSelectedCustomerId = useCallback((id: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (id) next.set(CUSTOMER_PARAM, id);
      else next.delete(CUSTOMER_PARAM);
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const [customers, setCustomers] = useState<{ id: string; farm_name: string }[]>([]);
  const [customersFailed, setCustomersFailed] = useState(false);
  // Bumped by Try again to read the customer list once more.
  const [customersAttempt, setCustomersAttempt] = useState(0);
  const [buckets, setBuckets] = useState<PrepayBucket[]>([]);
  const [invoices, setInvoices] = useState<UnpaidInvoice[]>([]);
  // M5: open early-pay offers that a prepay applied today can still take (get_invoice_early_pay), by invoice id.
  const [earlyPayOffers, setEarlyPayOffers] = useState<EarlyPayOffers>({});
  const [pendingAllocations, setPendingAllocations] = useState<PendingAllocation[]>([]);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  // The last load failed: an error shows instead of the Apply panels.
  const [loadFailed, setLoadFailed] = useState(false);
  // Only the newest customer's load may set state.
  const loadSeq = useRef(0);

  // Apply modal state
  const [applyBucket, setApplyBucket] = useState<PrepayBucket | null>(null);
  const [applyAmounts, setApplyAmounts] = useState<Record<string, string>>({});

  // Fetch every active customer with a prepay balance, page by page: one read
  // stops silently at the server's 1,000-row cap. (A search picker cannot keep
  // the prepay-balance condition, so this stays a complete list.)
  useEffect(() => {
    let cancelled = false;
    void fetchAllRows<{ id: string; farm_name: string }>((from, to) => pageWithList(supabase
      .from('customers')
      .select('id, farm_name', { count: 'exact' })
      .gt('prepay_balance_cents', 0)
      .eq('is_active', true)
      .order('farm_name')
      .order('id')
      .range(from, to)))
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error || !data) {
          Sentry.captureException(error ?? new Error('prepay customer list returned no data'), { tags: { source: 'fetch', page: 'prepay_workspace' } });
          toast('error', 'Failed to load customers with prepay balances');
          setCustomers([]);
          setCustomersFailed(true);
          return;
        }
        setCustomers(data);
        setCustomersFailed(false);
      });
    return () => { cancelled = true; };
  }, [toast, customersAttempt]);

  const fetchData = useCallback(async () => {
    if (!selectedCustomerId) {
      // A load still running for the previous customer must not refill the panels.
      loadSeq.current += 1;
      setLoading(false);
      setLoadFailed(false);
      setBuckets([]);
      setInvoices([]);
      return;
    }
    const seq = ++loadSeq.current;
    setLoading(true);

    // Both lists are read page by page (one request stops at the server's row cap).
    const [bucketsRes, invoicesRes] = await Promise.all([
      fetchAllRows<PrepayBucket>((from, to) => pageWithList(supabase
        .from('prepay_credits')
        .select('id, customer_id, reference_number, bucket_label, original_amount_cents, balance_cents, created_at', { count: 'exact' })
        .eq('customer_id', selectedCustomerId)
        .gt('balance_cents', 0)
        .order('created_at', { ascending: true })
        .order('id')
        .range(from, to))),
      fetchAllRows((from, to) => pageWithList(supabase
        .from('invoices')
        .select('id, invoice_number, invoice_type, total_amount_cents, balance_cents, discount_earned_cents, due_date, created_at', { count: 'exact' })
        .eq('customer_id', selectedCustomerId)
        // 'overdue' too: the daily cron (06:00 UTC) flips past-due posted invoices to 'overdue', and
        // apply_prepay_to_invoice accepts both (same fix as PaymentAllocation, U1 #41).
        .in('status', ['posted', 'overdue'])
        .gt('balance_cents', 0)
        .is('deleted_at', null)
        .order('due_date', { ascending: true })
        .order('id')
        .range(from, to))),
    ]);
    // Another customer was picked while this one loaded.
    if (seq !== loadSeq.current) return;

    if (bucketsRes.error) toast('error', 'Failed to load prepay credits');
    if (invoicesRes.error) toast('error', 'Failed to load invoices');
    // A failed read clears BOTH lists: applying credits against half a picture is unsafe.
    const failed = Boolean(bucketsRes.error || invoicesRes.error || !bucketsRes.data || !invoicesRes.data);
    const loaded = failed ? [] : ((invoicesRes.data ?? []) as UnpaidInvoice[]);
    const offers = await readEarlyPayOffers(loaded);
    if (seq !== loadSeq.current) return;
    setEarlyPayOffers(offers);
    setBuckets(failed ? [] : (bucketsRes.data ?? []));
    setInvoices(loaded);
    setLoadFailed(failed);
    setLoading(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCustomerId]);

  useEffect(() => {
    fetchData();
    setPendingAllocations([]);
  }, [fetchData]);

  // Calculate pending amounts per bucket and per invoice
  const pendingByBucket = (bucketId: string) =>
    pendingAllocations.filter((a) => a.prepay_credit_id === bucketId).reduce((s, a) => s + a.amount_cents, 0);

  const pendingByInvoice = (invoiceId: string) =>
    pendingAllocations.filter((a) => a.invoice_id === invoiceId).reduce((s, a) => s + a.amount_cents, 0);

  // Group buckets by reference_number (check #)
  const checkGroups = buckets.reduce<Record<string, PrepayBucket[]>>((acc, b) => {
    const key = b.reference_number || 'No Check #';
    if (!acc[key]) acc[key] = [];
    acc[key].push(b);
    return acc;
  }, {});

  const handleOpenApply = (bucket: PrepayBucket) => {
    setApplyBucket(bucket);
    setApplyAmounts({});
  };

  const handleConfirmApply = () => {
    if (!applyBucket) return;
    const newAllocations: PendingAllocation[] = [];
    let totalApplied = 0;
    const bucketRemaining = applyBucket.balance_cents - pendingByBucket(applyBucket.id);

    for (const [invoiceId, amountStr] of Object.entries(applyAmounts)) {
      const cents = parseDollarsToCents(amountStr || '0');
      if (cents === null) {
        const invNumber = invoices.find((i) => i.id === invoiceId)?.invoice_number;
        toast('error', invNumber ? `${invNumber}: ${MONEY_PRECISION_MESSAGE}` : MONEY_PRECISION_MESSAGE);
        return;
      }
      if (cents <= 0) continue;
      totalApplied += cents;
      newAllocations.push({
        prepay_credit_id: applyBucket.id,
        invoice_id: invoiceId,
        amount_cents: cents,
      });
    }

    if (totalApplied > bucketRemaining) {
      toast('error', `Total ($${(totalApplied / 100).toFixed(2)}) exceeds bucket balance (${fmt(bucketRemaining)})`);
      return;
    }

    // Validate per-invoice caps
    for (const alloc of newAllocations) {
      const inv = invoices.find((i) => i.id === alloc.invoice_id);
      if (!inv) continue;
      const invRemaining = inv.balance_cents - pendingByInvoice(inv.id);
      if (alloc.amount_cents > invRemaining) {
        toast('error', `Amount exceeds remaining balance for ${inv.invoice_number}`);
        return;
      }
    }

    setPendingAllocations((prev) => [...prev, ...newAllocations]);
    setApplyBucket(null);
    toast('success', `Staged ${fmt(totalApplied)} in allocations`);
  };

  const handleApplyFull = (invoiceId: string) => {
    if (!applyBucket) return;
    const bucketRemaining = applyBucket.balance_cents - pendingByBucket(applyBucket.id);
    const inv = invoices.find((i) => i.id === invoiceId);
    if (!inv) return;
    const full = prepayFullCents({ balanceCents: inv.balance_cents, pendingCents: pendingByInvoice(inv.id), bucketCents: bucketRemaining },
      earlyPayOffers[inv.id] ?? null, todayInBusinessTz());
    setApplyAmounts((prev) => ({ ...prev, [invoiceId]: (full.cents / 100).toFixed(2) }));
  };

  const handleSave = async () => {
    if (!pendingAllocations.length) return;
    // The invoices this batch pays down to exactly their open early-pay offer (Full with the discount).
    const discountFills = new Map(invoices.flatMap((inv) => {
      const offer = earlyPayOffers[inv.id];
      return offer && pendingByInvoice(inv.id) === inv.balance_cents - offer.offerCents
        ? [[inv.id, { offerCents: offer.offerCents, number: inv.invoice_number }] as const] : [];
    }));
    await runCriticalAction({
      action: async () => {
        const key = batchApplyIdem.getKey();
        const { data, error } = await supabase.rpc('batch_apply_prepayments', {
          p_allocations: pendingAllocations.map((a) => ({
            prepay_credit_id: a.prepay_credit_id,
            invoice_id: a.invoice_id,
            amount_cents: a.amount_cents,
          })) as Json,
          p_performed_by: profile?.id as string,
          p_idempotency_key: key,
        });
        if (error) {
          // Refused as another batch's retry key: nothing was applied, so start the next try fresh.
          // Only 'intent' and 'actor' prove nothing committed under this key; a 'receipt' refusal keeps it.
          const bindingRejection = getIdempotencyBindingRejection(error);
          if (bindingRejection === 'intent' || bindingRejection === 'actor') batchApplyIdem.resetKey();
          // A changed batch after a lost reply: the earlier batch already applied, so show current balances and
          // keep this batch pending for review.
          if (bindingRejection === 'intent') {
            await fetchData();
            throw new Error('An earlier batch already went through. Balances have been refreshed; review the pending allocations before saving again.');
          }
          throw error;
        }
        const result = assertRpcResult<{ applied_count: number; total_applied_cents: number }>(data, 'batch_apply_prepayments');
        batchApplyIdem.resetKey();
        toast('success', `Applied ${fmt(result.total_applied_cents)} across ${result.applied_count} allocation(s)`);
        void warnMissedDiscounts(discountFills, (text) => toast('warning', text));
        setPendingAllocations([]);
        fetchData();
      },
      toast,
      setLoading: setSaving,
      successMessage: '',
      sentryTag: 'batch_apply_prepayments',
    });
  };

  const handleReset = () => {
    setPendingAllocations([]);
    toast('info', 'All pending allocations cleared');
  };

  const today = localToday();
  const totalPending = pendingAllocations.reduce((s, a) => s + a.amount_cents, 0);

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center gap-3">
        <button aria-label="Back to prepayments" onClick={() => navigate('/prepay?tab=manager')} className="p-2 rounded-lg hover:bg-gray-100 transition-colors">
          <ArrowLeft className="w-5 h-5 text-secondary" />
        </button>
        <div>
          <h2 className="text-xl font-semibold font-heading text-nav-dark">Prepay Workspace</h2>
          <p className="text-sm text-secondary">Manually allocate prepay buckets to invoices</p>
        </div>
      </div>

      {/* Customer Selector */}
      <Card>
        <label htmlFor="prepay-workspace-customer" className="text-sm font-medium text-nav-dark">Customer</label>
        <select
          id="prepay-workspace-customer"
          value={selectedCustomerId}
          onChange={(e) => setSelectedCustomerId(e.target.value)}
          disabled={customersFailed}
          className="mt-1 w-full max-w-md px-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
        >
          <option value="">Select a customer with prepay balance...</option>
          {customers.map((c) => (
            <option key={c.id} value={c.id}>{c.farm_name}</option>
          ))}
        </select>
        {customersFailed && (
          <p role="alert" className="mt-2 text-sm text-red-600">
            Customers with prepay balances could not be loaded.{' '}
            <button
              type="button"
              className="underline font-medium"
              onClick={() => { setCustomersFailed(false); setCustomersAttempt((n) => n + 1); }}
            >
              Try again
            </button>
          </p>
        )}
      </Card>

      {selectedCustomerId && !loading && loadFailed && (
        <Card>
          <LoadFailedState title="This customer's credits and invoices could not be loaded" onRetry={() => { void fetchData(); }} />
        </Card>
      )}

      {selectedCustomerId && !loading && !loadFailed && (
        <>
          {/* Split Panel */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Left: Prepay Buckets */}
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-nav-dark flex items-center gap-2">
                <DollarSign className="w-4 h-4 text-crx-green" /> Prepay Buckets
                <Badge variant="success">{fmt(buckets.reduce((s, b) => s + b.balance_cents, 0))}</Badge>
              </h3>

              {Object.entries(checkGroups).map(([checkRef, group]) => {
                const groupTotal = group.reduce((s, b) => s + b.balance_cents, 0);
                const groupPending = group.reduce((s, b) => s + pendingByBucket(b.id), 0);
                const fullyApplied = groupTotal - groupPending <= 0;

                return (
                  <Card key={checkRef}>
                    <div className="flex items-center justify-between mb-3">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-nav-dark">
                          Check #{checkRef}
                        </span>
                        {fullyApplied ? (
                          <Badge variant="success"><CheckCircle2 className="w-3 h-3 mr-1" />Fully Allocated</Badge>
                        ) : (
                          <Badge variant="default">{fmt(groupTotal - groupPending)} remaining</Badge>
                        )}
                      </div>
                    </div>
                    <div className="space-y-2">
                      {group.map((bucket) => {
                        const remaining = bucket.balance_cents - pendingByBucket(bucket.id);
                        return (
                          <div key={bucket.id} className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                            <div>
                              <div className="flex items-center gap-2">
                                <Badge variant="info">{bucket.bucket_label || 'General'}</Badge>
                                <span className="text-sm font-medium text-nav-dark">{fmt(remaining)}</span>
                                {pendingByBucket(bucket.id) > 0 && (
                                  <span className="text-xs text-amber-600">(-{fmt(pendingByBucket(bucket.id))} staged)</span>
                                )}
                              </div>
                              <p className="text-xs text-secondary mt-1">Original: {fmt(bucket.original_amount_cents)}</p>
                            </div>
                            {remaining > 0 && (
                              <Button
                                size="sm"
                                variant="secondary"
                                icon={<ArrowRight className="w-3 h-3" />}
                                onClick={() => handleOpenApply(bucket)}
                                showChevron={false}
                              >
                                Apply
                              </Button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </Card>
                );
              })}

              {buckets.length === 0 && (
                <Card>
                  <p className="text-sm text-secondary text-center py-4">No prepay buckets with balance for this customer.</p>
                </Card>
              )}
            </div>

            {/* Right: Unpaid Invoices */}
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-nav-dark flex items-center gap-2">
                <DollarSign className="w-4 h-4 text-red-600" /> Unpaid Invoices
                <Badge variant="error">{fmt(invoices.reduce((s, i) => s + i.balance_cents, 0))}</Badge>
              </h3>

              {invoices.map((inv) => {
                const pending = pendingByInvoice(inv.id);
                const effectiveBalance = inv.balance_cents - pending;
                const isOverdue = inv.due_date && inv.due_date < today;
                const isCovered = effectiveBalance <= 0;

                return (
                  <Card key={inv.id}>
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-nav-dark">{inv.invoice_number}</span>
                          {isCovered ? (
                            <Badge variant="success">Covered</Badge>
                          ) : isOverdue ? (
                            <Badge variant="error">Overdue</Badge>
                          ) : pending > 0 ? (
                            <Badge variant="warning">Partial</Badge>
                          ) : null}
                        </div>
                        <p className="text-xs text-secondary mt-1">
                          Due: {inv.due_date ? new Date(inv.due_date + 'T00:00:00').toLocaleDateString() : 'N/A'}
                          {' | '}Total: {fmt(inv.total_amount_cents)}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className={`text-sm font-semibold ${isCovered ? 'text-crx-green' : 'text-red-600'}`}>
                          {fmt(effectiveBalance)}
                        </p>
                        {pending > 0 && (
                          <p className="text-xs text-amber-600">-{fmt(pending)} staged</p>
                        )}
                      </div>
                    </div>
                  </Card>
                );
              })}

              {invoices.length === 0 && (
                <Card>
                  <p className="text-sm text-secondary text-center py-4">No unpaid invoices for this customer.</p>
                </Card>
              )}
            </div>
          </div>

          {/* Bottom Toolbar */}
          {pendingAllocations.length > 0 && (
            <div className="sticky bottom-0 bg-white border-t border-gray-200 p-4 -mx-4 flex items-center justify-between shadow-lg rounded-t-xl">
              <div className="text-sm text-secondary">
                <strong className="text-nav-dark">{pendingAllocations.length}</strong> allocation(s) staged
                {' '}totaling <strong className="text-crx-green">{fmt(totalPending)}</strong>
              </div>
              <div className="flex gap-2">
                <Button variant="ghost" icon={<RotateCcw className="w-4 h-4" />} onClick={handleReset} showChevron={false}>
                  Reset
                </Button>
                <Button icon={<Save className="w-4 h-4" />} onClick={handleSave} loading={saving}>
                  Save Allocations
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      {loading && (
        <div className="flex items-center justify-center py-12">
          <div className="w-8 h-8 border-4 border-crx-green border-t-transparent rounded-full animate-spin" />
        </div>
      )}

      {/* Apply Modal */}
      <Modal open={!!applyBucket} onClose={() => setApplyBucket(null)} title={`Apply: ${applyBucket?.bucket_label || 'General'}`}>
        {applyBucket && (
          <div className="space-y-4">
            <div className="bg-gray-50 p-3 rounded-lg">
              <div className="flex justify-between text-sm">
                <span className="text-secondary">Available in this bucket</span>
                <span className="font-semibold text-crx-green">
                  {fmt(applyBucket.balance_cents - pendingByBucket(applyBucket.id))}
                </span>
              </div>
              {applyBucket.reference_number && (
                <p className="text-xs text-secondary mt-1">Check #{applyBucket.reference_number}</p>
              )}
            </div>

            <div className="space-y-3 max-h-64 overflow-y-auto">
              {invoices.map((inv) => {
                const invRemaining = inv.balance_cents - pendingByInvoice(inv.id);
                if (invRemaining <= 0) return null;
                return (
                  <div key={inv.id} className="flex items-center gap-3 p-3 bg-gray-50 rounded-lg">
                    <div className="flex-1">
                      <p className="text-sm font-medium text-nav-dark">{inv.invoice_number}</p>
                      <p className="text-xs text-secondary">
                        Remaining: {fmt(invRemaining)}
                        {inv.due_date && inv.due_date < today && <span className="text-red-600 ml-1">(overdue)</span>}
                      </p>
                      {earlyPayOffers[inv.id] && todayInBusinessTz() <= earlyPayOffers[inv.id].discountDate && (
                        <p className="text-xs text-emerald-800">
                          Full takes the {fmt(earlyPayOffers[inv.id].offerCents)} early-pay discount (pays {fmt(Math.max(invRemaining - earlyPayOffers[inv.id].offerCents, 0))}).
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Input
                        type="number"
                        step="0.01"
                        min="0"
                        value={applyAmounts[inv.id] || ''}
                        onChange={(e) => setApplyAmounts((prev) => ({ ...prev, [inv.id]: e.target.value }))}
                        placeholder="0.00"
                        className="w-28"
                      />
                      <button
                        onClick={() => handleApplyFull(inv.id)}
                        className="text-xs text-crx-green hover:underline whitespace-nowrap"
                      >
                        Full
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <Button variant="ghost" onClick={() => setApplyBucket(null)}>Cancel</Button>
              <Button onClick={handleConfirmApply} icon={<ArrowRight className="w-4 h-4" />}>
                Stage Allocations
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
