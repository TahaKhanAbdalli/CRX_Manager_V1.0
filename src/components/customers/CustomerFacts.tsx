import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Edit3, Plus, RefreshCw, X } from 'lucide-react';
import { assertRpcResult, supabase } from '../../lib/db';
import { generateIdempotencyKey } from '../../lib/idempotency';
import { factValueToText } from '../../lib/factValue';
import { formatLocalDate } from '../../lib/dateUtils';
import { logActivity } from '../../lib/activityLogger';
import { Sentry } from '../../lib/sentry';
import { useToast } from '../ui/Toast';
import Badge from '../ui/Badge';
import Button from '../ui/Button';
import Card from '../ui/Card';
import Input from '../ui/Input';
import Modal from '../ui/Modal';
import { toSentryError } from '../../lib/sentryError';

type FactCategory = 'product_preference' | 'constraint' | 'operating_preference' | 'agronomy' | 'relationship' | 'communication';
type FactStatus = 'pending_review' | 'verified' | 'rejected';
interface CustomerFact { id: string; customer_id: string; category: FactCategory; fact_key: string; value_text: string | null; value_json: unknown; confidence: number | null; status: FactStatus; expires_at: string | null; superseded_at: string | null; review_note: string | null; created_at: string; }
interface FactDraft { category: FactCategory; factKey: string; valueText: string; confidence: string; expiresAt: string; saveVerified: boolean; }
const categories: { value: FactCategory; label: string }[] = [
  { value: 'product_preference', label: 'Product preference' }, { value: 'constraint', label: 'Constraint' },
  { value: 'operating_preference', label: 'Operating preference' }, { value: 'agronomy', label: 'Agronomy' },
  { value: 'relationship', label: 'Relationship' }, { value: 'communication', label: 'Communication' },
];
const blankDraft = (): FactDraft => ({ category: 'product_preference', factKey: '', valueText: '', confidence: '', expiresAt: '', saveVerified: false });
const label = (value: string) => value.replace(/_/g, ' ');
const errorMessage = (error: unknown, fallback: string) => error instanceof Error ? error.message : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message : fallback;

export default function CustomerFacts({ customerId, userId }: { customerId: string; userId: string }) {
  const { toast } = useToast();
  const [facts, setFacts] = useState<CustomerFact[]>([]); const [loading, setLoading] = useState(true); const [historyOpen, setHistoryOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false); const [draft, setDraft] = useState<FactDraft>(blankDraft()); const [saving, setSaving] = useState(false);
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({}); const [correcting, setCorrecting] = useState<CustomerFact | null>(null); const [correction, setCorrection] = useState({ valueText: '', confidence: '', expiresAt: '' });
  const [loadError, setLoadError] = useState(false);
  // Route reuse (customers/:id → customers/:otherId) must never show one customer's facts under another —
  // the sequence counter discards out-of-order responses and ID changes clear state before reloading.
  const requestSeq = useRef(0);
  const addDraftSeq = useRef(0);
  // Retry-safe idempotency: one key per action intent (fact + verb), kept across failed attempts so a
  // retry after a network timeout replays the committed result instead of double-mutating; cleared on success.
  const intentKeys = useRef<Record<string, string>>({});
  const keyForIntent = (intent: string) => { intentKeys.current[intent] ??= generateIdempotencyKey('customer_fact', `${userId}:${intent}`); return intentKeys.current[intent]; };
  const clearIntent = (intent: string) => { delete intentKeys.current[intent]; };
  const loadFacts = useCallback(async () => { const seq = ++requestSeq.current; setLoading(true); setLoadError(false); try { const { data, error } = await supabase.from('customer_facts').select('id, customer_id, category, fact_key, value_text, value_json, confidence, status, expires_at, superseded_at, review_note, created_at').eq('customer_id', customerId).order('created_at', { ascending: false }); if (seq !== requestSeq.current) return; if (error) throw error; setFacts((data || []) as CustomerFact[]); } catch (error: unknown) { if (seq !== requestSeq.current) return; setFacts([]); setLoadError(true); Sentry.captureException(toSentryError(error), { extra: { context: 'CustomerFacts.load' } }); toast('error', errorMessage(error, 'Failed to load customer facts')); } finally { if (seq === requestSeq.current) setLoading(false); } }, [customerId, toast]);
  useEffect(() => { setFacts([]); setReviewNotes({}); intentKeys.current = {}; void loadFacts(); }, [loadFacts]);
  // eslint-disable-next-line react-hooks/purity -- display grouping only; a fact that expires while the panel is open moves to history on the next reload, and the server enforces expiry
  const isCurrent = (fact: CustomerFact) => fact.status === 'verified' && !fact.superseded_at && (!fact.expires_at || new Date(fact.expires_at).getTime() > Date.now());
  const current = useMemo(() => facts.filter(isCurrent), [facts]); const pending = useMemo(() => facts.filter((fact) => fact.status === 'pending_review'), [facts]); const history = useMemo(() => facts.filter((fact) => !isCurrent(fact) && fact.status !== 'pending_review'), [facts]);
  const openAdd = () => {
    addDraftSeq.current += 1;
    setDraft(blankDraft());
    setAddOpen(true);
  };
  // Retry-safe fact intake: log_customer_fact (live 2026-08-07, version 20260807220323) replays a
  // committed call on the same idempotency key instead of double-logging the fact (CRM audit §4).
  const saveFact = async () => {
    const factKey = draft.factKey.trim().toLowerCase();
    const validKey = /^[a-z0-9]+(?:_[a-z0-9]+)*$/.test(factKey);
    const confidence = draft.confidence === '' ? null : Number(draft.confidence);
    if (!validKey) { toast('error', 'Fact key must be a lowercase slug, such as preferred_brand'); return; }
    if (!draft.valueText.trim()) { toast('error', 'Add the fact value'); return; }
    if (confidence !== null && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
      toast('error', 'Confidence must be between 0 and 1');
      return;
    }

    const intent = `add:${draft.category}:${factKey}`;
    const submittedDraft = addDraftSeq.current;
    setSaving(true);
    try {
      const { data, error } = await supabase.rpc('log_customer_fact', {
        p_customer_id: customerId,
        p_category: draft.category,
        p_fact_key: factKey,
        p_value_text: draft.valueText.trim(),
        p_value_json: null,
        p_confidence: confidence as number,
        p_expires_at: (draft.expiresAt ? new Date(`${draft.expiresAt}T00:00:00`).toISOString() : null) as string,
        p_save_verified: draft.saveVerified,
        p_idempotency_key: keyForIntent(intent),
      });
      if (error) throw error;
      const saved = assertRpcResult<{ success: boolean; fact_id: string }>(data, 'log_customer_fact');
      clearIntent(intent);
      await logActivity({
        event: 'fact_added',
        description: `Added ${label(draft.category)} fact: ${factKey}`,
        performedBy: userId,
        entityType: 'customer_fact',
        entityId: saved.fact_id,
        customerId,
      });
      toast('success', draft.saveVerified ? 'Verified fact saved' : 'Fact saved for review');
      if (addDraftSeq.current === submittedDraft) setAddOpen(false);
      await loadFacts();
    } catch (error: unknown) {
      Sentry.captureException(toSentryError(error), { extra: { context: 'CustomerFacts.add' } });
      toast('error', errorMessage(error, 'Failed to save fact'));
    } finally {
      setSaving(false);
    }
  };
  const review = async (fact: CustomerFact, verdict: 'verified' | 'rejected') => { const intent = `review:${fact.id}:${verdict}`; setSaving(true); try { const { data, error } = await supabase.rpc('review_customer_fact', { p_fact_id: fact.id, p_verdict: verdict, p_review_note: reviewNotes[fact.id]?.trim() || undefined, p_idempotency_key: keyForIntent(intent) }); if (error) throw error; assertRpcResult<{ success: boolean }>(data, 'review_customer_fact'); clearIntent(intent); await logActivity({ event: 'fact_reviewed', description: `${verdict === 'verified' ? 'Verified' : 'Rejected'} fact: ${fact.fact_key}`, performedBy: userId, entityType: 'customer_fact', entityId: fact.id, customerId }); toast('success', verdict === 'verified' ? 'Fact verified' : 'Fact rejected'); await loadFacts(); } catch (error: unknown) { Sentry.captureException(toSentryError(error), { extra: { context: 'CustomerFacts.review' } }); toast('error', errorMessage(error, 'Failed to review fact')); } finally { setSaving(false); } };
  // supersede_customer_fact's p_confidence and p_expires_at are SQL-nullable, but the Supabase type generator can't express nullable required args — hence the narrowing casts below.
  const supersede = async () => { if (!correcting) return; const confidence = correction.confidence === '' ? null : Number(correction.confidence); if (!correction.valueText.trim() || (confidence !== null && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1))) { toast('error', 'Enter a value and a confidence from 0 to 1'); return; } const expiresAt = correction.expiresAt ? new Date(`${correction.expiresAt}T00:00:00`).toISOString() : null; if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) { toast('error', 'Expiration must be in the future — clear it or pick a later date'); return; } const intent = `supersede:${correcting.id}`; setSaving(true); try { const { data, error } = await supabase.rpc('supersede_customer_fact', { p_fact_id: correcting.id, p_value_text: correction.valueText.trim(), p_value_json: null, p_confidence: confidence as number, p_expires_at: expiresAt as string, p_idempotency_key: keyForIntent(intent) }); if (error) throw error; assertRpcResult<{ success: boolean }>(data, 'supersede_customer_fact'); clearIntent(intent); await logActivity({ event: 'fact_superseded', description: `Corrected fact: ${correcting.fact_key}`, performedBy: userId, entityType: 'customer_fact', entityId: correcting.id, customerId }); toast('success', 'Corrected fact saved'); setCorrecting(null); await loadFacts(); } catch (error: unknown) { Sentry.captureException(toSentryError(error), { extra: { context: 'CustomerFacts.supersede' } }); toast('error', errorMessage(error, 'Failed to correct fact')); } finally { setSaving(false); } };
  // An expired verified fact still holds the one-current-fact-per-key slot in the database,
  // so renewal goes through the same supersession RPC with a fresh expiry.
  // eslint-disable-next-line react-hooks/purity -- only decides whether to show the Renew button; the supersession RPC is the authority
  const isRenewable = (fact: CustomerFact) => fact.status === 'verified' && !fact.superseded_at && Boolean(fact.expires_at) && new Date(fact.expires_at as string).getTime() <= Date.now();
  const openCorrection = (fact: CustomerFact, renewing = false) => { setCorrecting(fact); setCorrection({ valueText: factValueToText(fact.value_text, fact.value_json), confidence: fact.confidence?.toString() || '', expiresAt: renewing || !fact.expires_at ? '' : formatLocalDate(new Date(fact.expires_at)) }); };
  const grouped = (items: CustomerFact[]) => categories.map((category) => ({ ...category, facts: items.filter((fact) => fact.category === category.value) })).filter((group) => group.facts.length > 0);
  const factRow = (fact: CustomerFact, actions: 'current' | 'pending' | 'history') => <div key={fact.id} className="border-t border-gray-100 px-4 py-3"><div className="flex flex-wrap items-start justify-between gap-2"><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><span className="font-medium text-nav-dark">{label(fact.fact_key)}</span>{fact.confidence !== null && <Badge variant="default">{Math.round(fact.confidence * 100)}% confidence</Badge>}{fact.expires_at && <Badge variant="warning">Expires {new Date(fact.expires_at).toLocaleDateString()}</Badge>}</div><p className="mt-1 whitespace-pre-wrap text-sm text-secondary">{factValueToText(fact.value_text, fact.value_json)}</p>{fact.review_note && <p className="mt-1 text-xs text-gray-500">Review note: {fact.review_note}</p>}</div>{actions === 'current' && <Button variant="ghost" size="sm" className="min-h-11" icon={<Edit3 className="h-4 w-4" />} showChevron={false} onClick={() => openCorrection(fact)}>Correct</Button>}{actions === 'history' && isRenewable(fact) && <Button variant="ghost" size="sm" className="min-h-11" icon={<RefreshCw className="h-4 w-4" />} showChevron={false} onClick={() => openCorrection(fact, true)}>Renew</Button>}</div>{actions === 'pending' && <div className="mt-3 flex flex-col gap-2 sm:flex-row"><Input aria-label={`Review note for ${fact.fact_key}`} placeholder="Optional review note" value={reviewNotes[fact.id] || ''} onChange={(event) => setReviewNotes({ ...reviewNotes, [fact.id]: event.target.value })} /><div className="flex gap-2"><Button size="sm" className="min-h-11" loading={saving} icon={<Check className="h-4 w-4" />} showChevron={false} onClick={() => void review(fact, 'verified')}>Verify</Button><Button size="sm" className="min-h-11" variant="secondary" loading={saving} icon={<X className="h-4 w-4" />} showChevron={false} onClick={() => void review(fact, 'rejected')}>Reject</Button></div></div>}</div>;
  return <><Card padding={false}><div className="flex items-center justify-end gap-3 p-4 sm:p-5"><Button size="sm" icon={<Plus className="h-4 w-4" />} showChevron={false} onClick={openAdd}>Add Fact</Button></div>{loading ? <div className="space-y-2 px-4 pb-4">{[1, 2].map((item) => <div key={item} className="h-16 animate-pulse rounded-lg bg-gray-100" />)}</div> : loadError ? <div className="px-4 pb-4"><p className="text-sm text-secondary">Couldn't load customer knowledge.</p><Button variant="secondary" size="sm" className="mt-2 min-h-11" icon={<RefreshCw className="h-4 w-4" />} showChevron={false} onClick={() => void loadFacts()}>Try again</Button></div> : <>{current.length === 0 ? <p className="px-4 pb-4 text-sm text-secondary">No current verified facts yet.</p> : grouped(current).map((group) => <section key={group.value}><p className="bg-gray-50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-secondary">{group.label}</p>{group.facts.map((fact) => factRow(fact, 'current'))}</section>)}{pending.length > 0 && <section><p className="bg-amber-50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-amber-800">Needs review ({pending.length})</p>{pending.map((fact) => factRow(fact, 'pending'))}</section>}{history.length > 0 && <section className="border-t border-gray-100"><button type="button" aria-expanded={historyOpen} className="flex min-h-11 w-full items-center justify-between px-4 text-sm font-medium text-secondary" onClick={() => setHistoryOpen(!historyOpen)}>History ({history.length}) {historyOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}</button>{historyOpen && history.map((fact) => factRow(fact, 'history'))}</section>}</>}</Card><Modal open={addOpen} onClose={() => setAddOpen(false)} title="Add" accent="Customer Fact" size="large" footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => setAddOpen(false)}>Cancel</Button><Button loading={saving} onClick={() => void saveFact()}>{draft.saveVerified ? 'Save as Verified' : 'Save for Review'}</Button></div>}><div className="space-y-4"><div className="grid grid-cols-1 gap-4 sm:grid-cols-2"><label className="text-sm font-medium text-secondary">Category<select value={draft.category} onChange={(event) => setDraft({ ...draft, category: event.target.value as FactCategory })} className="mt-1 min-h-11 w-full rounded-lg border border-gray-200 px-3 text-sm">{categories.map((category) => <option key={category.value} value={category.value}>{category.label}</option>)}</select></label><Input label="Fact key" placeholder="preferred_brand" value={draft.factKey} onChange={(event) => setDraft({ ...draft, factKey: event.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })} /><Input label="Confidence (0–1)" type="number" min="0" max="1" step="0.1" value={draft.confidence} onChange={(event) => setDraft({ ...draft, confidence: event.target.value })} /><Input label="Expires on" type="date" value={draft.expiresAt} onChange={(event) => setDraft({ ...draft, expiresAt: event.target.value })} /></div><div><label htmlFor="customer-fact-value" className="mb-1 block text-sm font-medium text-secondary">Value</label><textarea id="customer-fact-value" value={draft.valueText} onChange={(event) => setDraft({ ...draft, valueText: event.target.value })} rows={4} className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm" /></div><label className="flex min-h-11 items-center gap-2 rounded-lg border border-gray-200 px-3 text-sm text-nav-dark"><input type="checkbox" checked={draft.saveVerified} onChange={() => setDraft({ ...draft, saveVerified: !draft.saveVerified })} className="h-4 w-4 accent-crx-green" />Save as verified (otherwise it needs review)</label></div></Modal><Modal open={Boolean(correcting)} onClose={() => setCorrecting(null)} title="Correct" accent="Customer Fact" size="large" footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => setCorrecting(null)}>Cancel</Button><Button loading={saving} onClick={() => void supersede()}>Save Correction</Button></div>}><div className="space-y-4"><Input label="Corrected value" value={correction.valueText} onChange={(event) => setCorrection({ ...correction, valueText: event.target.value })} /><Input label="Confidence (0–1)" type="number" min="0" max="1" step="0.1" value={correction.confidence} onChange={(event) => setCorrection({ ...correction, confidence: event.target.value })} /><Input label="Expires on (leave blank if it doesn't expire)" type="date" value={correction.expiresAt} onChange={(event) => setCorrection({ ...correction, expiresAt: event.target.value })} /></div></Modal></>;
}
