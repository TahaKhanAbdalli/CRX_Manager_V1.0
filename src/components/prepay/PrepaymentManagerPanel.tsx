/**
 * PrepaymentManager — Prepay credit balances, apply remaining, application history
 *
 * Sprint 11: Financial Workflows
 */
import { useEffect, useState, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { DollarSign, Zap, RefreshCw, Plus, ArrowRight, X, ChevronDown, ChevronUp, Pencil, Trash2 } from 'lucide-react';
import Card from '../ui/Card';
import Button from '../ui/Button';
import Badge from '../ui/Badge';
import Input from '../ui/Input';
import DataTable, { type Column } from '../ui/DataTable';
import { LoadFailedState } from '../ui/EmptyState';
import Modal from '../ui/Modal';
import ConfirmModal from '../ui/ConfirmModal';
import CustomerSearchPicker from '../customers/CustomerSearchPicker';
import { useToast } from '../ui/Toast';
import { useAuth } from '../../contexts/AuthContext';
import { sanitizeError, supabase, assertRpcResult } from '../../lib/db';
import { useIdempotencyKey } from '../../hooks/useIdempotencyKey';
import { useCustomerParam } from '../../hooks/useCustomerParam';
import { exportToCSV, fmtCSV } from '../../lib/csvExport';
import { runCriticalAction } from '../../lib/criticalAction';
import { Sentry } from '../../lib/sentry';
import { MONEY_PRECISION_MESSAGE, parseDollarsToCents } from '../../lib/parseCents';
import { logActivity } from '../../lib/activityLogger';
import { formatCents as fmt } from '../../lib/money';
import { getIdempotencyBindingRejection } from '../../lib/idempotency';
import { duplicateCheckMessage, readDuplicateOutcome, showDuplicateRefusal, useTwoTapRecordAnyway, type DuplicateOutcome } from '../../lib/paymentDuplicate';
import { fetchAllRows, fetchAllRowsForIds, pageWithList } from '../../lib/pagedRead';
import { toSentryError } from '../../lib/sentryError';

interface CustomerPrepay {
  [k: string]: unknown;
  id: string;
  farm_name: string;
  prepay_balance_cents: number;
  unpaid_invoice_count: number;
  unpaid_balance_cents: number;
}

interface PrepayCredit {
  id: string;
  customer_id: string;
  original_amount_cents: number;
  balance_cents: number;
  reference_number: string | null;
  bucket_label: string | null;
  notes: string | null;
  payment_method: string | null;
  source_type: string | null;
  source_reference: string | null;
  allocation_set_id: string | null;
  created_at: string;
}

/** A Prepayment Manager check (not a payment's overpayment): its amounts are locked and it is deleted whole (M9). */
const isPrepaymentCheck = (credit: PrepayCredit) => credit.source_type === 'check' && !credit.allocation_set_id;
const CHECK_AMOUNT_LOCKED_HINT = 'Check amounts are locked. To correct a mistyped check, delete the whole check and enter it again.';
/** A payment's overpayment: its payment records its amount, so it is never edited or deleted here; the payment is voided. */
const isOverpayment = (credit: PrepayCredit) => credit.source_type === 'overpayment';
/** M14: a Chem Man opening balance. Its amount is fixed; an unused one may be deleted (it goes to $0). */
const isOpeningCredit = (credit: PrepayCredit) => credit.source_type === 'opening_balance';
const OPENING_LOCKED_HINT = "An opening balance's amount can't be edited. Too high and unused? Delete it and enter it again. Too low? Add the missing part as another opening balance on the customer's Financials.";
const sourceLabel = (credit: PrepayCredit) => (isOpeningCredit(credit) ? 'Opening balance' : credit.source_type || credit.payment_method || '—');
const OVERPAYMENT_LOCKED_HINT = 'Overpayment amounts come from their payment. To undo one, void the payment.';
const CREDIT_COLUMNS = 'id, customer_id, original_amount_cents, balance_cents, reference_number, bucket_label, notes, payment_method, source_type, source_reference, allocation_set_id, created_at';
/** The parts of one Prepayment Manager check: its buckets share the check's reference and entry time. */
const checkParts = (credit: PrepayCredit, all: PrepayCredit[]) => all.filter((c) => isPrepaymentCheck(c)
  && c.customer_id === credit.customer_id && c.source_reference === credit.source_reference && c.created_at === credit.created_at);

/** One validated check, frozen: what Record Anyway resends. */
interface CheckSaveRequest {
  customerId: string;
  referenceNumber: string;
  splits: { label: string; amount_cents: number }[];
  totalCents: number;
  bucketCount: number;
}
type CheckSaveOutcome = { status: 'saved' } | { status: 'duplicate'; outcome: DuplicateOutcome } | { status: 'abandoned' };

interface BucketSplit {
  label: string;
  amount: string; // dollar string
}

export default function PrepaymentManagerPanel() {
  const { profile } = useAuth();
  const { toast } = useToast();
  const navigate = useNavigate();
  const applyPrepayIdem = useIdempotencyKey('apply_remaining_prepayments', profile?.id || '');
  const batchApplyIdem = useIdempotencyKey('batch_apply_all_prepayments', profile?.id || '');
  const splitCheckIdem = useIdempotencyKey('create_prepay_check_splits', profile?.id || '');

  // Codex P2 fix (PR #59, 2026-05-16): scope edit/delete idempotency keys per
  // credit_id. The page-scoped useIdempotencyKey shared a single key across
  // all credits — if an admin edited credit A, the response was lost, then
  // they opened credit B and edited it, both requests would carry the same
  // key. The server's idempotency cache would replay credit A's "success"
  // for credit B's request, returning success without mutating credit B.
  // Map<credit_id, key> + per-credit reset closes that gap. Pattern is local
  // to this page since other useIdempotencyKey callsites already have
  // single-entity intents per click.
  const editKeysRef = useRef<Map<string, string>>(new Map());
  const deleteKeysRef = useRef<Map<string, string>>(new Map());
  const getScopedKey = useCallback((map: Map<string, string>, operation: string, creditId: string): string => {
    let key = map.get(creditId);
    if (!key) {
      key = `${operation}:${profile?.id || ''}:${creditId}:${crypto.randomUUID()}`;
      map.set(creditId, key);
    }
    return key;
  }, [profile?.id]);
  const resetScopedKey = useCallback((map: Map<string, string>, creditId: string): void => {
    map.delete(creditId);
  }, []);

  const [customers, setCustomers] = useState<CustomerPrepay[]>([]);
  const [loading, setLoading] = useState(true);
  // The last load failed: an error shows instead of $0 totals and an empty table.
  const [loadFailed, setLoadFailed] = useState(false);
  const [applying, setApplying] = useState<string | null>(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const [confirmCustomer, setConfirmCustomer] = useState<CustomerPrepay | null>(null);
  const [showBatchConfirm, setShowBatchConfirm] = useState(false);
  const [batchApplying, setBatchApplying] = useState(false);

  // Individual credits drill-down
  const [expandedCustomer, setExpandedCustomer] = useState<string | null>(null);
  const [customerCredits, setCustomerCredits] = useState<PrepayCredit[]>([]);
  const [loadingCredits, setLoadingCredits] = useState(false);
  const [creditsFailed, setCreditsFailed] = useState(false);
  // Only the latest opened customer's read may set the credits.
  const creditsSeq = useRef(0);

  // Edit credit modal
  const [editCredit, setEditCredit] = useState<PrepayCredit | null>(null);
  const [editForm, setEditForm] = useState({ balance: '', reference_number: '', bucket_label: '', notes: '' });
  const [savingEdit, setSavingEdit] = useState(false);

  // Delete credit modal
  const [deleteCredit, setDeleteCredit] = useState<PrepayCredit | null>(null);
  const [deleteReason, setDeleteReason] = useState('');
  // A check's parts, read by the check itself (the credits list can stop at the row cap): null while loading.
  const [deleteParts, setDeleteParts] = useState<PrepayCredit[] | null>(null);
  const [deletePartsFailed, setDeletePartsFailed] = useState(false);
  const deletePartsSeq = useRef(0);
  const [savingDelete, setSavingDelete] = useState(false);

  // (Assign-to-booking earmark modal removed 2026-06-14 — earmark engine shelved:
  // docs/roadmap/shelved-earmark-engine/)

  // Split Check modal state
  const [showNewCheck, setShowNewCheck] = useState(false);
  // The check's customer picker searches every active customer; this is the chosen one's name.
  const [checkCustomerName, setCheckCustomerName] = useState('');
  const [bucketLabels, setBucketLabels] = useState<string[]>([]);
  const [checkForm, setCheckForm] = useState({ customer_id: '', reference_number: '', total: '' });
  const [bucketSplits, setBucketSplits] = useState<BucketSplit[]>([{ label: '', amount: '' }]);
  const [savingCheck, setSavingCheck] = useState(false);
  // The database refused a check it already holds a receipt for. The frozen request is what Record Anyway resends
  // (same retry key, same details) with the database's token.
  const [duplicateCheck, setDuplicateCheck] = useState<{ outcome: DuplicateOutcome; request: CheckSaveRequest } | null>(null);
  const recordAnyway = useTwoTapRecordAnyway(duplicateCheck?.outcome);
  // Bumped by every Save click and by closing the warning: a late reply for an earlier attempt may not open it.
  const checkAttemptRef = useRef(0);

  // The A/R screens' shared customer box (?customer=, carried between tabs): narrows the table to that customer.
  const { customerId, customerLabel, setCustomer } = useCustomerParam();
  const shownCustomers = customerId ? customers.filter((c) => c.id === customerId) : customers;

  // Only the newest load may set state; a refresh after an apply is several reads.
  const loadSeq = useRef(0);
  const fetchCustomers = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    // A failed read shows an error with no rows or totals, so neither the
    // summary nor the CSV can show a short list as if it were complete.
    const fail = () => {
      toast('error', 'Failed to load prepayments');
      setCustomers([]);
      setLoadFailed(true);
      setLoading(false);
    };

    // Every customer with a prepay balance, page by page (was the first 500).
    const { data: custData, error } = await fetchAllRows<{ id: string; farm_name: string; prepay_balance_cents: number }>((from, to) => pageWithList(supabase
      .from('customers')
      .select('id, farm_name, prepay_balance_cents', { count: 'exact' })
      .gt('prepay_balance_cents', 0)
      .eq('is_active', true)
      .order('farm_name')
      .order('id')
      .range(from, to)));
    if (seq !== loadSeq.current) return;
    if (error || !custData) { fail(); return; }
    const customerRows = custData;

    // Their unpaid invoices in one paged read per chunk of customers (was one
    // unchecked read per customer, whose failure counted as "no unpaid invoices").
    const { data: invData, error: invError } = await fetchAllRowsForIds(customerRows.map((c) => c.id), (idChunk, from, to) => pageWithList(supabase
      .from('invoices')
      .select('id, customer_id, balance_cents', { count: 'exact' })
      .in('customer_id', idChunk)
      // 'overdue' too: the daily cron (06:00 UTC) flips past-due posted invoices to 'overdue', and
      // they still owe money (same fix as PaymentAllocation, U1 #41).
      .in('status', ['posted', 'overdue'])
      .gt('balance_cents', 0)
      .is('deleted_at', null)
      .order('id')
      .range(from, to)));
    if (seq !== loadSeq.current) return;
    if (invError || !invData) { fail(); return; }
    const unpaidByCustomer = new Map<string, { count: number; cents: number }>();
    for (const inv of (invData || []) as Array<{ customer_id: string; balance_cents: number | null }>) {
      const sum = unpaidByCustomer.get(inv.customer_id) ?? { count: 0, cents: 0 };
      sum.count += 1;
      sum.cents += inv.balance_cents ?? 0;
      unpaidByCustomer.set(inv.customer_id, sum);
    }

    setCustomers(customerRows.map((c) => ({
      id: c.id,
      farm_name: c.farm_name,
      prepay_balance_cents: c.prepay_balance_cents || 0,
      unpaid_invoice_count: unpaidByCustomer.get(c.id)?.count ?? 0,
      unpaid_balance_cents: unpaidByCustomer.get(c.id)?.cents ?? 0,
    })));
    setLoadFailed(false);
    setLoading(false);
  }, [toast]);

  useEffect(() => {
    fetchCustomers();
  }, [fetchCustomers]);

  // Fetch individual credits for a customer
  const fetchCredits = useCallback(async (customerId: string) => {
    const seq = ++creditsSeq.current;
    setLoadingCredits(true);
    // Never show the previously opened customer's credits (with Edit and Delete) under this one.
    setCustomerCredits([]);
    setCreditsFailed(false);
    const { data, error } = await supabase
      .from('prepay_credits')
      .select(CREDIT_COLUMNS)
      .eq('customer_id', customerId)
      .order('created_at', { ascending: false });
    // Another customer was opened (or this one closed) while this loaded.
    if (seq !== creditsSeq.current) return;
    if (error || !data) {
      toast('error', 'Failed to load credits');
      setCreditsFailed(true);
    } else {
      setCustomerCredits(data as PrepayCredit[]);
    }
    setLoadingCredits(false);
  }, [toast]);

  const closeCredits = useCallback(() => {
    // A read still running for the closed customer must not fill the list.
    creditsSeq.current += 1;
    setExpandedCustomer(null);
    setCustomerCredits([]);
    setCreditsFailed(false);
    setLoadingCredits(false);
  }, []);

  // Another customer picked in the box hides the open one: its credits (with Edit and Delete) must close too.
  const openCustomer = expandedCustomer && (!customerId || expandedCustomer === customerId) ? expandedCustomer : null;
  useEffect(() => {
    if (expandedCustomer && !openCustomer) closeCredits();
  }, [expandedCustomer, openCustomer, closeCredits]);

  const toggleExpand = (customerId: string) => {
    if (expandedCustomer === customerId) {
      closeCredits();
    } else {
      setExpandedCustomer(customerId);
      fetchCredits(customerId);
    }
  };

  // Edit credit
  const openEdit = (credit: PrepayCredit) => {
    setEditCredit(credit);
    setEditForm({
      balance: (credit.balance_cents / 100).toFixed(2),
      reference_number: credit.reference_number || '',
      bucket_label: credit.bucket_label || '',
      notes: credit.notes || '',
    });
  };

  const handleSaveEdit = async () => {
    if (!editCredit) return;
    // A Prepayment Manager check's or an overpayment's amount is locked: send no balance (null keeps it), so notes and
    // reference still save even if the balance moved since the modal opened (Sol r14 MED 19).
    const locked = isPrepaymentCheck(editCredit) || isOverpayment(editCredit) || isOpeningCredit(editCredit);
    const newBalanceCents = locked ? 0 : parseDollarsToCents(editForm.balance);
    // null = refused for excess precision. Never let it through as 0: the RPC
    // would wipe this live prepay bucket's balance to $0.
    if (newBalanceCents === null) {
      toast('error', MONEY_PRECISION_MESSAGE);
      return;
    }
    if (isNaN(newBalanceCents) || newBalanceCents < 0) {
      toast('error', 'Balance must be a non-negative number');
      return;
    }

    await runCriticalAction({
      action: async () => {
        const editKey = getScopedKey(editKeysRef.current, 'edit_prepay_credit', editCredit.id);
        const { data, error } = await supabase.rpc('edit_prepay_credit', {
          p_credit_id: editCredit.id,
          p_new_balance_cents: locked ? undefined : newBalanceCents,
          p_reference_number: editForm.reference_number || undefined,
          p_bucket_label: editForm.bucket_label || undefined,
          p_notes: editForm.notes || undefined,
          p_performed_by: profile?.id,
          p_idempotency_key: editKey,
        });
        if (error) {
          // Refused as another request's retry key: nothing was edited, so start the next try fresh.
          // Only 'intent' and 'actor' prove nothing committed under this key; a 'receipt' refusal keeps it.
          const bindingRejection = getIdempotencyBindingRejection(error);
          if (bindingRejection === 'intent' || bindingRejection === 'actor') resetScopedKey(editKeysRef.current, editCredit.id);
          throw error;
        }
        const result = assertRpcResult<{ success: boolean }>(data, 'edit_prepay_credit');
        if (!result?.success) throw new Error('Edit failed');
        resetScopedKey(editKeysRef.current, editCredit.id);
      },
      toast,
      setLoading: setSavingEdit,
      successMessage: `Updated prepay credit ${editCredit.reference_number || editCredit.id.slice(0, 8)}`,
      sentryTag: 'edit_prepay_credit',
      onSuccess: () => {
        setEditCredit(null);
        fetchCredits(editCredit.customer_id);
        fetchCustomers();
      },
    });
  };

  // Delete credit
  const openDelete = async (credit: PrepayCredit) => {
    const seq = ++deletePartsSeq.current;
    setDeleteCredit(credit);
    setDeleteReason('');
    setDeleteParts(null);
    setDeletePartsFailed(false);
    if (!isPrepaymentCheck(credit)) return;
    // Every part of this check (same customer, reference and entry time), however long the customer's list is.
    let query = supabase.from('prepay_credits').select(CREDIT_COLUMNS)
      .eq('customer_id', credit.customer_id).eq('source_type', 'check').is('allocation_set_id', null)
      .eq('created_at', credit.created_at);
    query = credit.source_reference === null ? query.is('source_reference', null) : query.eq('source_reference', credit.source_reference);
    const { data, error } = await query;
    if (seq !== deletePartsSeq.current) return;
    if (error || !data) setDeletePartsFailed(true);
    else setDeleteParts(checkParts(credit, data as PrepayCredit[]));
  };

  const handleConfirmDelete = async () => {
    if (!deleteCredit || !deleteReason.trim()) {
      toast('error', 'A reason is required to delete a prepay credit');
      return;
    }

    const wholeCheck = isPrepaymentCheck(deleteCredit);
    let deletedMessage = `Deleted prepay credit ${deleteCredit.reference_number || deleteCredit.id.slice(0, 8)} (${fmt(deleteCredit.balance_cents)})`;
    await runCriticalAction({
      action: async () => {
        const deleteKey = getScopedKey(deleteKeysRef.current, 'delete_prepay_credit', deleteCredit.id);
        const { data, error } = await supabase.rpc('delete_prepay_credit', {
          p_credit_id: deleteCredit.id,
          p_reason: deleteReason.trim(),
          p_performed_by: profile?.id,
          p_idempotency_key: deleteKey,
        });
        if (error) {
          // Refused as another request's retry key: nothing was deleted, so start the next try fresh.
          // Only 'intent' and 'actor' prove nothing committed under this key; a 'receipt' refusal keeps it.
          const bindingRejection = getIdempotencyBindingRejection(error);
          if (bindingRejection === 'intent' || bindingRejection === 'actor') resetScopedKey(deleteKeysRef.current, deleteCredit.id);
          throw error;
        }
        const result = assertRpcResult<{ success: boolean; credit_ids?: string[]; deleted_balance_cents?: number }>(data, 'delete_prepay_credit');
        if (!result?.success) throw new Error('Delete failed');
        resetScopedKey(deleteKeysRef.current, deleteCredit.id);
        if (wholeCheck) {
          const parts = result.credit_ids?.length ?? 1;
          deletedMessage = `Deleted the whole check ${deleteCredit.reference_number || deleteCredit.id.slice(0, 8)}: all ${parts} part${parts === 1 ? '' : 's'} (${fmt(result.deleted_balance_cents ?? deleteCredit.balance_cents)})`;
        }
      },
      toast,
      setLoading: setSavingDelete,
      sentryTag: 'delete_prepay_credit',
      onSuccess: () => {
        toast('success', deletedMessage);
        setDeleteCredit(null);
        fetchCredits(deleteCredit.customer_id);
        fetchCustomers();
      },
    });
  };

  // (openBooking / handleSaveBooking earmark handlers removed 2026-06-14 — the
  // booking-prepay earmark engine is shelved: docs/roadmap/shelved-earmark-engine/)

  // Fetch bucket labels for the New Check modal
  // A failed read says so under the bucket pickers instead of offering no buckets.
  const [labelsFailed, setLabelsFailed] = useState(false);
  const [labelsAttempt, setLabelsAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    supabase
      .from('app_settings')
      .select('setting_value')
      .eq('setting_key', 'prepay_bucket_labels')
      .maybeSingle()
      .then(({ data, error }) => {
        if (cancelled) return;
        // A failed read offers no labels at all, not ones left from an earlier read.
        if (error) {
          setBucketLabels([]);
          setLabelsFailed(true);
          return;
        }
        if (!data?.setting_value) {
          setBucketLabels([]);
          setLabelsFailed(false);
          return;
        }
        // A malformed setting is a failed read too, not an empty list of buckets.
        let labels: unknown;
        try {
          labels = JSON.parse(data.setting_value as string);
        } catch {
          labels = null;
        }
        if (!Array.isArray(labels) || !labels.every((l) => typeof l === 'string')) {
          setBucketLabels([]);
          setLabelsFailed(true);
          return;
        }
        setBucketLabels(labels);
        setLabelsFailed(false);
      });
    return () => { cancelled = true; };
  }, [labelsAttempt]);

  const labelsFailedNote = labelsFailed ? (
    <p role="alert" className="mt-1 text-xs text-red-600">
      Bucket labels could not be loaded.{' '}
      <button
        type="button"
        className="underline font-medium"
        onClick={() => { setLabelsFailed(false); setLabelsAttempt((n) => n + 1); }}
      >
        Try again
      </button>
    </p>
  ) : null;

  // Closing or reopening the form ends the save in flight as the one on screen: a late warning is ignored.
  const closeNewCheck = () => {
    checkAttemptRef.current += 1;
    setShowNewCheck(false);
  };

  const openNewCheck = () => {
    checkAttemptRef.current += 1;
    // Codex P2 fix (PR #59, 2026-05-16): reset the splitCheckIdem key on
    // every modal open. Without this, if check A succeeds but the response
    // is lost, then the admin edits the still-open form for a different
    // customer/reference and submits check B, both calls share the same
    // page-scoped key and the server replays A's cached success without
    // creating check B's credits or updating B's customer balance.
    // Superseded 2026-10-15 (20261016060000): the server now binds each receipt to the actor and
    // the exact request, so check B under A's retained key is refused (and the key retired) rather
    // than replayed. The key is therefore NOT reset on open: an unresolved check A reopened and
    // resubmitted unchanged replays its receipt instead of creating its credits twice.
    setCheckForm({ customer_id: '', reference_number: '', total: '' });
    setCheckCustomerName('');
    setBucketSplits([{ label: '', amount: '' }]);
    setShowNewCheck(true);
  };

  const handleSaveCheck = async () => {
    if (!checkForm.customer_id || !checkForm.reference_number || !checkForm.total) {
      toast('error', 'Fill in customer, check #, and total amount');
      return;
    }
    const totalCents = parseDollarsToCents(checkForm.total);
    if (totalCents === null) { toast('error', `Check total: ${MONEY_PRECISION_MESSAGE}`); return; }
    if (totalCents <= 0) { toast('error', 'Total must be positive'); return; }

    const validSplits = bucketSplits.filter((s) => s.label && parseFloat(s.amount) > 0);
    if (validSplits.length === 0) { toast('error', 'Add at least one bucket split'); return; }

    // M3: use per-split exact cents to avoid float rounding mismatch. A split
    // with more than two decimals is refused by name — before this, it would
    // have been truncated and the user told only that the totals disagreed.
    const splitAmountsCents: number[] = [];
    for (const s of validSplits) {
      const c = parseDollarsToCents(s.amount);
      if (c === null) { toast('error', `Split "${s.label}": ${MONEY_PRECISION_MESSAGE}`); return; }
      splitAmountsCents.push(c);
    }
    const splitTotal = splitAmountsCents.reduce((sum, c) => sum + c, 0);
    // Money is already integer cents here, so the totals must match exactly.
    if (splitTotal !== totalCents) {
      toast('error', `Splits total ($${(splitTotal / 100).toFixed(2)}) must equal check total ($${checkForm.total})`);
      return;
    }

    await submitCheck({
      customerId: checkForm.customer_id,
      referenceNumber: checkForm.reference_number,
      splits: validSplits.map((s, i) => ({ label: s.label, amount_cents: splitAmountsCents[i] })),
      totalCents,
      bucketCount: validSplits.length,
    }, ++checkAttemptRef.current);
  };

  // `token` is Record Anyway: the same request again with the database's duplicate token.
  const submitCheck = async (request: CheckSaveRequest, attempt: number, token?: string) => {
    if (checkAttemptRef.current !== attempt) return;
    const outcome = await runCriticalAction<CheckSaveOutcome>({
      action: async () => {
        // M6: Use atomic RPC — inserts all credits + updates customer balance in one transaction.
        // RPC restored 2026-05-11 (was never applied originally) — see migration
        // 20260511020000_create_prepay_check_splits.sql for history.
        const splitKey = splitCheckIdem.getKey();
        const performedBy = (await supabase.auth.getUser()).data.user?.id;
        if (!performedBy) throw new Error('Not authenticated');
        // The form may have been closed or reopened while the sign-in was read: send nothing then.
        if (checkAttemptRef.current !== attempt) return { status: 'abandoned' };
        const { data, error } = await supabase.rpc('create_prepay_check_splits', {
          p_customer_id: request.customerId,
          p_reference_number: request.referenceNumber,
          p_splits: request.splits,
          p_expected_total_cents: request.totalCents,
          p_performed_by: performedBy,
          p_confirm_duplicate_token: token,
          p_idempotency_key: splitKey,
        });
        if (error) {
          // A duplicate refusal rolled back: nothing saved, the retry key stays for Record Anyway. Read the
          // code and detail BEFORE the error is wrapped (wrapping keeps only the message).
          const duplicate = readDuplicateOutcome(error);
          if (duplicate) return { status: 'duplicate', outcome: duplicate };
          // Refused as another request's retry key: no credit was created, so start the next try fresh.
          // Only 'intent' and 'actor' prove nothing committed under this key; a 'receipt' refusal keeps it.
          const bindingRejection = getIdempotencyBindingRejection(error);
          if (bindingRejection === 'intent' || bindingRejection === 'actor') splitCheckIdem.resetKey();
          throw new Error(error.message);
        }
        const result = assertRpcResult<{ success: boolean; credit_ids: string[]; total_cents: number; split_count: number }>(data, 'create_prepay_check_splits');
        splitCheckIdem.resetKey();
        // Audit #27: surface prepay creation in activity feed.
        if (profile) {
          await logActivity({
            event: 'prepay_check_created',
            description: `Prepay check #${request.referenceNumber} (${fmt(result.total_cents)}) split into ${result.split_count} bucket(s)`,
            performedBy: profile.id,
            entityType: 'customer',
            entityId: request.customerId,
            customerId: request.customerId,
          });
        }
        return { status: 'saved' };
      },
      toast,
      setLoading: setSavingCheck,
      sentryTag: 'split_check',
    });
    if (!outcome) { setDuplicateCheck(null); return; }
    if (outcome.status === 'abandoned') return;
    if (outcome.status === 'saved') {
      toast('success', `Check #${request.referenceNumber} split into ${request.bucketCount} bucket(s)`);
      setDuplicateCheck(null);
      setShowNewCheck(false);
      fetchCustomers();
    } else {
      setDuplicateCheck(null);
      showDuplicateRefusal(outcome.outcome, checkAttemptRef.current === attempt, (refused) => setDuplicateCheck({ outcome: refused, request }), toast);
    }
  };

  const handleApply = async (customer: CustomerPrepay) => {
    setConfirmCustomer(customer);
    setShowConfirm(true);
  };

  const confirmApply = async () => {
    if (!confirmCustomer || !profile) return;
    setApplying(confirmCustomer.id);
    setShowConfirm(false);

    try {
      // F1: scoped by customer. This key is now RETAINED across an ambiguous reply so
      // the retry can replay, but the panel lists every customer and applying to B
      // without leaving the page would otherwise reuse A's unresolved key —
      // check_idempotency matches on key plus operation only and would hand back A's
      // receipt while the screen reported it against B. getKeyFor/resetKeyFor take the
      // scope explicitly, so an in-flight attempt cannot be re-scoped by a re-render.
      // p_customer_id is the only part of this payload a retry can vary, so the
      // customer id binds the request completely (Codex round-4 MEDIUM).
      const applyScope = confirmCustomer.id;
      const applyKey = applyPrepayIdem.getKeyFor(applyScope);
      const { data, error } = await supabase.rpc('apply_remaining_prepayments', {
        p_customer_id: confirmCustomer.id,
        p_performed_by: profile.id,
        p_idempotency_key: applyKey,
      });
      if (error) throw error;
      const result = assertRpcResult<{ applied_count: number; applied_cents: number; remaining_prepay_cents: number }>(data, 'apply_remaining_prepayments');
      applyPrepayIdem.resetKeyFor(applyScope);
      // Audit #27: surface prepay application in activity feed.
      if (profile && result.applied_count > 0) {
        await logActivity({
          event: 'prepay_applied',
          description: `Applied ${fmt(result.applied_cents)} prepay to ${result.applied_count} invoice(s) for ${confirmCustomer.farm_name}`,
          performedBy: profile.id,
          entityType: 'customer',
          entityId: confirmCustomer.id,
          customerId: confirmCustomer.id,
        });
      }
      toast(
        'success',
        `Applied ${fmt(result.applied_cents)} to ${result.applied_count} invoice(s). Remaining: ${fmt(result.remaining_prepay_cents)}`,
      );
      fetchCustomers();
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'apply_remaining_prepayments' } });
      toast('error', sanitizeError(err));
    }
    setApplying(null);
  };

  const confirmBatchApply = async () => {
    setShowBatchConfirm(false);
    setBatchApplying(true);
    try {
      const batchKey = batchApplyIdem.getKey();
      const { data, error } = await supabase.rpc('batch_apply_all_prepayments', {
        p_performed_by: profile?.id,
        p_idempotency_key: batchKey,
      });
      if (error) throw error;
      const result = assertRpcResult<{ total_customers: number; total_applied_cents: number; details: unknown[] }>(data, 'batch_apply_all_prepayments');
      batchApplyIdem.resetKey();
      // Audit #27: surface batch prepay run in activity feed.
      if (profile && result.total_customers > 0) {
        await logActivity({
          event: 'prepay_batch_applied',
          description: `Batch prepay run: applied ${fmt(result.total_applied_cents)} across ${result.total_customers} customer(s)`,
          performedBy: profile.id,
        });
      }
      if (result.total_customers === 0) {
        toast('info', 'No prepayments could be applied (no customers with both prepay credits and unpaid invoices)');
      } else {
        toast(
          'success',
          `Applied ${fmt(result.total_applied_cents)} across ${result.total_customers} customer(s)`,
        );
      }
      fetchCustomers();
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'batch_apply_all_prepayments' } });
      toast('error', sanitizeError(err));
    }
    setBatchApplying(false);
  };

  const totalPrepay = customers.reduce((s, c) => s + c.prepay_balance_cents, 0);
  const totalUnpaid = customers.reduce((s, c) => s + c.unpaid_balance_cents, 0);
  // A customer's prepay only pays that customer's invoices, so add up each customer's smaller
  // figure. The smaller of the two grand totals overstated it (one customer's spare prepay
  // counted against another customer's invoices).
  const potentialApply = customers.reduce((s, c) => s + Math.min(c.prepay_balance_cents, c.unpaid_balance_cents), 0);

  const columns: Column<CustomerPrepay>[] = [
    {
      key: 'farm_name',
      header: 'Customer',
      sortable: true,
      render: (r) => (
        <button
          onClick={(e) => { e.stopPropagation(); toggleExpand(r.id); }}
          className="flex items-center gap-2 font-medium text-nav-dark hover:text-crx-green transition-colors text-left"
        >
          {expandedCustomer === r.id ? <ChevronUp className="w-4 h-4 text-secondary" /> : <ChevronDown className="w-4 h-4 text-secondary" />}
          {r.farm_name}
        </button>
      ),
    },
    {
      key: 'prepay_balance_cents',
      header: 'Prepay Balance',
      sortable: true,
      render: (r) => <span className="font-medium text-crx-green">{fmt(r.prepay_balance_cents)}</span>,
    },
    {
      key: 'unpaid_invoice_count',
      header: 'Unpaid Invoices',
      render: (r) => r.unpaid_invoice_count > 0 ? (
        <Badge variant="warning">{r.unpaid_invoice_count} invoice(s)</Badge>
      ) : (
        <span className="text-secondary">None</span>
      ),
    },
    {
      key: 'unpaid_balance_cents',
      header: 'Unpaid Balance',
      sortable: true,
      render: (r) => r.unpaid_balance_cents > 0 ? (
        <span className="text-red-600 font-medium">{fmt(r.unpaid_balance_cents)}</span>
      ) : (
        <span className="text-crx-green">$0.00</span>
      ),
    },
    {
      key: 'id',
      header: '',
      render: (r) => (
        <div className="flex gap-1.5">
          <Button
            size="sm"
            variant="primary"
            icon={<ArrowRight className="w-3 h-3" />}
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              navigate(`/prepay?tab=workspace&customer=${r.id}`);
            }}
            showChevron={false}
          >
            Allocate
          </Button>
          {r.unpaid_invoice_count > 0 && (
            <Button
              size="sm"
              variant="secondary"
              icon={<Zap className="w-3 h-3" />}
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                handleApply(r);
              }}
              loading={applying === r.id}
              // codex-driven hunt cycle 5: apply_remaining_prepayments is hard-disabled
              // server-side (RAISE guard) pending the reserved-pool redesign, so this
              // one-click apply always failed. Disable it and route users to Allocate
              // (the working per-bucket flow) until the redesign lands.
              disabled
              title="One-click apply is temporarily disabled pending the reserved-pool redesign — use Allocate to apply this customer's credits per bucket."
              showChevron={false}
            >
              Quick
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold font-heading text-nav-dark">Prepayment Manager</h2>
          <p className="text-sm text-secondary mt-1">Apply prepay credits to outstanding invoices</p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="primary"
            size="sm"
            icon={<Plus className="w-4 h-4" />}
            onClick={openNewCheck}
          >
            New Check
          </Button>
          {customers.some((c) => c.unpaid_invoice_count > 0) && profile?.role === 'admin' && (
            <Button
              variant="secondary"
              size="sm"
              icon={<Zap className="w-4 h-4" />}
              onClick={() => setShowBatchConfirm(true)}
              loading={batchApplying}
              // codex-driven hunt cycle 5: batch_apply_all_prepayments is hard-disabled
              // server-side (RAISE guard) pending the reserved-pool redesign, so "Apply
              // All" always failed. Disable until the redesign lands; use Allocate per
              // customer in the meantime.
              disabled
              title="Bulk apply is temporarily disabled pending the reserved-pool redesign — use Allocate to apply each customer's credits per bucket."
            >
              Apply All
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            icon={<RefreshCw className="w-4 h-4" />}
            onClick={fetchCustomers}
            showChevron={false}
          >
            Refresh
          </Button>
          <Button
            variant="secondary"
            size="sm"
            // A failed or unfinished load must not export as if it were the whole list.
            disabled={loadFailed || loading}
            onClick={() =>
              exportToCSV(
                // Only the rows on screen: a one-customer view must not export other farms.
                shownCustomers as unknown as Record<string, unknown>[],
                [
                  { key: 'farm_name', header: 'Customer' },
                  { key: 'prepay_balance_cents', header: 'Prepay Balance ($)', format: (v: unknown) => fmtCSV((Number(v) || 0) / 100) },
                  { key: 'unpaid_invoice_count', header: 'Unpaid Invoices' },
                  { key: 'unpaid_balance_cents', header: 'Unpaid Balance ($)', format: (v: unknown) => fmtCSV((Number(v) || 0) / 100) },
                ],
                'prepayments',
              )
            }
          >
            Export CSV
          </Button>
        </div>
      </div>

      {/* A failed load shows no totals or table: $0 would read as "no prepay to apply". */}
      {loadFailed && !loading ? (
        <Card>
          <LoadFailedState title="Prepayments could not be loaded" onRetry={() => { void fetchCustomers(); }} />
        </Card>
      ) : (
      <>
      {/* Summary Cards: hidden while loading, where $0 would read as "no prepay". */}
      {!loading && (
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card>
          <div className="flex items-center gap-3 mb-2">
            <div className="w-10 h-10 rounded-lg bg-crx-green-light flex items-center justify-center">
              <DollarSign className="w-5 h-5 text-crx-green" />
            </div>
            <span className="text-sm text-secondary">Total Prepay Credits</span>
          </div>
          <p className="text-2xl font-semibold font-heading text-crx-green">{fmt(totalPrepay)}</p>
          <p className="text-xs text-secondary mt-1">{customers.length} customer(s) with prepay balances</p>
        </Card>
        <Card>
          <div className="flex items-center gap-3 mb-2">
            <div className="w-10 h-10 rounded-lg bg-red-50 flex items-center justify-center">
              <DollarSign className="w-5 h-5 text-red-600" />
            </div>
            <span className="text-sm text-secondary">Total Unpaid Invoices</span>
          </div>
          <p className="text-2xl font-semibold font-heading text-red-600">{fmt(totalUnpaid)}</p>
          <p className="text-xs text-secondary mt-1">
            {customers.reduce((s, c) => s + c.unpaid_invoice_count, 0)} invoice(s)
          </p>
        </Card>
        <Card>
          <div className="flex items-center gap-3 mb-2">
            <div className="w-10 h-10 rounded-lg bg-blue-50 flex items-center justify-center">
              <Zap className="w-5 h-5 text-blue-600" />
            </div>
            <span className="text-sm text-secondary">Potential Apply</span>
          </div>
          <p className="text-2xl font-semibold font-heading text-blue-600">
            {fmt(potentialApply)}
          </p>
          <p className="text-xs text-secondary mt-1">could be applied (one-click apply is off; use Allocate)</p>
        </Card>
      </div>
      )}

      {/* Data Table */}
      <Card padding={false}>
        <div className="p-5">
          <div className="mb-4 w-full sm:w-72">
            <label htmlFor="prepayments-customer" className="block text-sm font-medium text-nav-dark mb-1">Customer</label>
            <CustomerSearchPicker
              id="prepayments-customer"
              value={customerId}
              selectedLabel={customerLabel}
              onSelect={(customer) => setCustomer(customer)}
              placeholder="All customers"
              ariaLabel="Prepayments customer"
            />
          </div>
          <DataTable
            data={shownCustomers as unknown as Record<string, unknown>[]}
            columns={columns as unknown as Column<Record<string, unknown>>[]}
            searchable
            searchPlaceholder="Search customers..."
            searchKeys={['farm_name']}
            emptyTitle={customerId ? 'No prepay balance for this customer' : 'No prepay balances'}
            emptyDescription={customerId ? 'Clear the customer box to see every customer with prepay' : 'No customers currently have prepay credit balances'}
            loading={loading}
          />

          {/* Expanded credits for selected customer */}
          {openCustomer && (
            <div className="mt-4 border-t border-gray-100 pt-4">
              <h3 className="text-sm font-semibold text-nav-dark mb-3">
                Individual Credits — {customers.find((c) => c.id === openCustomer)?.farm_name}
              </h3>
              {loadingCredits ? (
                <p className="text-sm text-secondary py-4 text-center">Loading credits...</p>
              ) : creditsFailed ? (
                <LoadFailedState title="This customer's credits could not be loaded" onRetry={() => { void fetchCredits(openCustomer); }} />
              ) : customerCredits.length === 0 ? (
                <p className="text-sm text-secondary py-4 text-center">No prepay credit records found for this customer</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-gray-100">
                        <th className="text-left py-2 px-3 text-secondary font-medium">Date</th>
                        <th className="text-left py-2 px-3 text-secondary font-medium">Ref #</th>
                        <th className="text-left py-2 px-3 text-secondary font-medium">Bucket</th>
                        <th className="text-right py-2 px-3 text-secondary font-medium">Original</th>
                        <th className="text-right py-2 px-3 text-secondary font-medium">Balance</th>
                        <th className="text-left py-2 px-3 text-secondary font-medium">Source</th>
                        <th className="text-left py-2 px-3 text-secondary font-medium">Notes</th>
                        <th className="text-right py-2 px-3 text-secondary font-medium">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {customerCredits.map((cr) => (
                        <tr key={cr.id} className="border-b border-gray-50 hover:bg-gray-50/50">
                          <td className="py-2 px-3 text-secondary">{new Date(cr.created_at).toLocaleDateString()}</td>
                          <td className="py-2 px-3 font-medium">{cr.reference_number || '—'}</td>
                          <td className="py-2 px-3">
                            <div className="flex flex-wrap items-center gap-1">
                              {cr.bucket_label && <Badge variant="default">{cr.bucket_label}</Badge>}
                              {!cr.bucket_label && '—'}
                            </div>
                          </td>
                          <td className="py-2 px-3 text-right">{fmt(cr.original_amount_cents)}</td>
                          <td className={`py-2 px-3 text-right font-medium ${cr.balance_cents > 0 ? 'text-crx-green' : 'text-secondary'}`}>
                            {fmt(cr.balance_cents)}
                          </td>
                          <td className="py-2 px-3 text-secondary">{sourceLabel(cr)}</td>
                          <td className="py-2 px-3 text-secondary max-w-[200px] truncate" title={cr.notes || ''}>{cr.notes || '—'}</td>
                          <td className="py-2 px-3 text-right">
                            {profile?.role === 'admin' && (
                              <div className="flex justify-end gap-1">
                                <button
                                  onClick={() => openEdit(cr)}
                                  className="p-1.5 text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                                  title="Edit credit"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                                {cr.balance_cents > 0 && !isOverpayment(cr) && (!isOpeningCredit(cr) || cr.balance_cents === cr.original_amount_cents) && (
                                  <button
                                    onClick={() => { void openDelete(cr); }}
                                    className="p-1.5 text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                                    title="Delete credit"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </Card>
      </>
      )}

      {/* Edit Credit Modal */}
      <Modal open={!!editCredit} onClose={() => setEditCredit(null)} title="Edit Prepay Credit">
        {editCredit && (
          <div className="space-y-4">
            <div className="bg-gray-50 p-3 rounded-lg text-sm space-y-1">
              <div className="flex justify-between">
                <span className="text-secondary">Credit ID</span>
                <span className="font-mono text-xs">{editCredit.id.slice(0, 8)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-secondary">Current Balance</span>
                <span className="font-medium text-crx-green">{fmt(editCredit.balance_cents)}</span>
              </div>
            </div>
            {isPrepaymentCheck(editCredit) || isOverpayment(editCredit) || isOpeningCredit(editCredit) ? (
              <div>
                <span className="text-sm font-medium text-nav-dark">Balance</span>
                <p className="mt-1 text-sm font-medium" data-testid="locked-check-balance">{fmt(editCredit.balance_cents)}</p>
                <p className="mt-1 text-xs text-secondary">{isOverpayment(editCredit) ? OVERPAYMENT_LOCKED_HINT : isOpeningCredit(editCredit) ? OPENING_LOCKED_HINT : CHECK_AMOUNT_LOCKED_HINT}</p>
              </div>
            ) : (
              <Input
                label="Balance ($)"
                type="number"
                step="0.01"
                min="0"
                value={editForm.balance}
                onChange={(e) => setEditForm({ ...editForm, balance: e.target.value })}
              />
            )}
            <Input
              label="Reference #"
              value={editForm.reference_number}
              onChange={(e) => setEditForm({ ...editForm, reference_number: e.target.value })}
              placeholder="Check or reference number"
            />
            <div>
              <label className="text-sm font-medium text-nav-dark">Bucket Label</label>
              <select
                value={editForm.bucket_label}
                onChange={(e) => setEditForm({ ...editForm, bucket_label: e.target.value })}
                className="mt-1 w-full px-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              >
                <option value="">No bucket</option>
                {bucketLabels.map((l) => (
                  <option key={l} value={l}>{l}</option>
                ))}
              </select>
              {labelsFailedNote}
            </div>
            <Input
              label="Notes"
              value={editForm.notes}
              onChange={(e) => setEditForm({ ...editForm, notes: e.target.value })}
              placeholder="Optional notes"
            />
            <div className="flex justify-end gap-3 pt-2">
              <Button variant="ghost" onClick={() => setEditCredit(null)}>Cancel</Button>
              <Button onClick={handleSaveEdit} loading={savingEdit} icon={<Pencil className="w-4 h-4" />}>
                Save Changes
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Delete Credit Confirmation Modal */}
      <Modal open={!!deleteCredit} onClose={() => setDeleteCredit(null)}
        title={deleteCredit && isPrepaymentCheck(deleteCredit) ? 'Delete Whole Check' : 'Delete Prepay Credit'}>
        {deleteCredit && (
          <div className="space-y-4">
            <p className="text-sm text-secondary">
              {isPrepaymentCheck(deleteCredit)
                ? 'This deletes the whole check: every part of it goes to $0 together. The records remain for audit purposes. A check that was applied to an invoice or refunded cannot be deleted.'
                : 'This will zero out the balance for this prepay credit. The record remains for audit purposes.'}
            </p>
            <div className="bg-red-50 p-3 rounded-lg text-sm space-y-1">
              <div className="flex justify-between">
                <span className="text-secondary">Reference</span>
                <span className="font-medium">{deleteCredit.reference_number || deleteCredit.id.slice(0, 8)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-secondary">Bucket</span>
                <span>{deleteCredit.bucket_label || '—'}</span>
              </div>
              {isPrepaymentCheck(deleteCredit) ? (() => {
                const parts = deleteParts ?? [];
                const total = parts.reduce((sum, c) => sum + c.balance_cents, 0);
                return (
                  <div className="flex justify-between">
                    <span className="text-secondary">Whole check to remove</span>
                    <span className="font-medium text-red-600" data-testid="whole-check-total">
                      {deletePartsFailed ? 'Could not load this check. Close and try again.'
                        : deleteParts === null ? 'Loading…'
                        : `${fmt(total)} (${parts.length} part${parts.length === 1 ? '' : 's'})`}
                    </span>
                  </div>
                );
              })() : (
                <div className="flex justify-between">
                  <span className="text-secondary">Balance to Remove</span>
                  <span className="font-medium text-red-600">{fmt(deleteCredit.balance_cents)}</span>
                </div>
              )}
            </div>
            <Input
              label="Reason *"
              value={deleteReason}
              onChange={(e) => setDeleteReason(e.target.value)}
              placeholder="Why is this credit being deleted?"
              required
            />
            <div className="flex justify-end gap-3 pt-2">
              <Button variant="ghost" onClick={() => setDeleteCredit(null)}>Cancel</Button>
              <Button
                onClick={handleConfirmDelete}
                loading={savingDelete}
                disabled={isPrepaymentCheck(deleteCredit) && deleteParts === null}
                icon={<Trash2 className="w-4 h-4" />}
                className="bg-red-600 hover:bg-red-700 text-white"
              >
                {isPrepaymentCheck(deleteCredit) ? 'Delete Whole Check' : 'Delete Credit'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* (Assign-to-Booking earmark modal removed 2026-06-14 — earmark engine shelved
          for a reserved-pool redesign: docs/roadmap/shelved-earmark-engine/) */}

      {/* Batch Apply All Confirmation */}
      <Modal open={showBatchConfirm} onClose={() => setShowBatchConfirm(false)} title="Apply All Prepayments">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            Apply prepay credits for <strong>all {customers.filter((c) => c.unpaid_invoice_count > 0).length}</strong> customer(s) with
            both prepay balances and unpaid invoices? Credits will be applied to the oldest invoices first.
          </p>
          <div className="bg-gray-50 p-3 rounded-lg space-y-2">
            <div className="flex justify-between text-sm">
              <span className="text-secondary">Total Prepay Credits</span>
              <span className="font-medium text-crx-green">{fmt(totalPrepay)}</span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-secondary">Total Unpaid Invoices</span>
              <span className="font-medium text-red-600">{fmt(totalUnpaid)}</span>
            </div>
            <hr />
            <div className="flex justify-between text-sm font-semibold">
              <span>Estimated Apply</span>
              <span>{fmt(potentialApply)}</span>
            </div>
          </div>
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => setShowBatchConfirm(false)}>Cancel</Button>
            <Button onClick={confirmBatchApply} icon={<Zap className="w-4 h-4" />} loading={batchApplying}>
              Apply All
            </Button>
          </div>
        </div>
      </Modal>

      {/* Per-Customer Confirmation Modal */}
      <Modal open={showConfirm} onClose={() => setShowConfirm(false)} title="Apply Prepayments">
        {confirmCustomer && (
          <div className="space-y-4">
            <p className="text-sm text-secondary">
              Apply prepay credits for <strong>{confirmCustomer.farm_name}</strong> to their oldest
              unpaid invoices?
            </p>
            <div className="bg-gray-50 p-3 rounded-lg space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-secondary">Prepay Balance</span>
                <span className="font-medium text-crx-green">{fmt(confirmCustomer.prepay_balance_cents)}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-secondary">Unpaid Invoices</span>
                <span className="font-medium text-red-600">{fmt(confirmCustomer.unpaid_balance_cents)}</span>
              </div>
              <hr />
              <div className="flex justify-between text-sm font-semibold">
                <span>Will Apply</span>
                <span>{fmt(Math.min(confirmCustomer.prepay_balance_cents, confirmCustomer.unpaid_balance_cents))}</span>
              </div>
            </div>
            <div className="flex justify-end gap-3">
              <Button variant="ghost" onClick={() => setShowConfirm(false)}>Cancel</Button>
              <Button onClick={confirmApply} icon={<Zap className="w-4 h-4" />}>
                Apply Prepayments
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Split Check Modal */}
      <ConfirmModal
        open={duplicateCheck !== null}
        onClose={() => { checkAttemptRef.current += 1; setDuplicateCheck(null); }}
        onConfirm={() => recordAnyway.confirm(() => {
          const refusal = duplicateCheck?.outcome.refusal;
          if (!duplicateCheck || !refusal) return;
          const { request } = duplicateCheck;
          void submitCheck(request, checkAttemptRef.current, refusal.token);
        })}
        title="Possible Duplicate Payment"
        message={duplicateCheck ? duplicateCheckMessage(duplicateCheck.outcome, duplicateCheck.request.referenceNumber) : ''}
        confirmLabel={recordAnyway.label}
        variant="warning"
        loading={savingCheck}
      />

      <Modal open={showNewCheck && duplicateCheck === null} onClose={closeNewCheck} title="New Check — Split Into Buckets">
        <div className="space-y-4">
          {/* Fields lock while a save is in flight, so Record Anyway can only resend what is on screen. */}
          <fieldset disabled={savingCheck} className="m-0 min-w-0 border-0 p-0 space-y-4">
          <div>
            <label htmlFor="split-check-customer" className="text-sm font-medium text-nav-dark">Customer *</label>
            <CustomerSearchPicker
              id="split-check-customer"
              value={checkForm.customer_id}
              selectedLabel={checkCustomerName}
              onSelect={(customer) => {
                setCheckForm((prev) => ({ ...prev, customer_id: customer?.id ?? '' }));
                setCheckCustomerName(customer?.farm_name ?? '');
              }}
              placeholder="Select customer..."
              ariaLabel="Check customer"
              className="mt-1 w-full"
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <Input
              label="Check # *"
              value={checkForm.reference_number}
              onChange={(e) => setCheckForm({ ...checkForm, reference_number: e.target.value })}
              placeholder="4521"
            />
            <Input
              label="Total Amount *"
              type="number"
              step="0.01"
              min="0"
              value={checkForm.total}
              onChange={(e) => setCheckForm({ ...checkForm, total: e.target.value })}
              placeholder="10000.00"
            />
          </div>

          {/* Bucket Splits */}
          <div>
            <label className="text-sm font-medium text-nav-dark mb-2 block">Bucket Splits</label>
            <div className="space-y-2">
              {bucketSplits.map((split, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <select
                    value={split.label}
                    onChange={(e) => {
                      const updated = [...bucketSplits];
                      updated[idx] = { ...updated[idx], label: e.target.value };
                      setBucketSplits(updated);
                    }}
                    className="flex-1 px-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                  >
                    <option value="">Select bucket...</option>
                    {bucketLabels.map((l) => (
                      <option key={l} value={l}>{l}</option>
                    ))}
                  </select>
                  <Input
                    type="number"
                    step="0.01"
                    min="0"
                    value={split.amount}
                    onChange={(e) => {
                      const updated = [...bucketSplits];
                      updated[idx] = { ...updated[idx], amount: e.target.value };
                      setBucketSplits(updated);
                    }}
                    placeholder="0.00"
                    className="w-32"
                  />
                  {bucketSplits.length > 1 && (
                    <button
                      onClick={() => setBucketSplits(bucketSplits.filter((_, i) => i !== idx))}
                      className="p-2 text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>
              ))}
            </div>
            {labelsFailedNote}
            <button
              onClick={() => setBucketSplits([...bucketSplits, { label: '', amount: '' }])}
              className="mt-2 text-sm text-crx-green hover:underline flex items-center gap-1"
            >
              <Plus className="w-3 h-3" /> Add Bucket
            </button>
          </div>

          {/* Split Total Check */}
          {checkForm.total && (
            <div className="bg-gray-50 p-3 rounded-lg">
              <div className="flex justify-between text-sm">
                <span className="text-secondary">Check Total</span>
                <span className="font-medium">${parseFloat(checkForm.total || '0').toFixed(2)}</span>
              </div>
              <div className="flex justify-between text-sm mt-1">
                <span className="text-secondary">Split Total</span>
                <span className={`font-medium ${
                  Math.abs(bucketSplits.reduce((s, b) => s + parseFloat(b.amount || '0'), 0) - parseFloat(checkForm.total || '0')) < 0.01
                    ? 'text-crx-green' : 'text-red-600'
                }`}>
                  ${bucketSplits.reduce((s, b) => s + parseFloat(b.amount || '0'), 0).toFixed(2)}
                </span>
              </div>
            </div>
          )}
          </fieldset>

          <div className="flex justify-end gap-3 pt-2">
            <Button variant="ghost" onClick={closeNewCheck}>Cancel</Button>
            <Button onClick={handleSaveCheck} loading={savingCheck} icon={<Plus className="w-4 h-4" />}>
              Save Check
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
