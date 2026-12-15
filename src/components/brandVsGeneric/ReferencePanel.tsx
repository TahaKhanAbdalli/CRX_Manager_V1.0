import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { cmpNamedLabel, cmpProductLabel, cmpSizeOption } from '../../lib/brandVsGeneric';
import type { CmpManagement as Choices, CmpSize as Size } from '../../types';
import { useAuth } from '../../contexts/AuthContext';
import { useIdempotencyKey } from '../../hooks/useIdempotencyKey';
import { assertRpcResult, hasRpcCode, RpcErrorCodes, supabaseUntyped } from '../../lib/db';
import { isDefinitiveRpcRejection } from '../../lib/idempotency';
import Button from '../ui/Button';
import Dropdown from '../ui/Dropdown';
import ConfirmModal from '../ui/ConfirmModal';
import { useToast } from '../ui/Toast';

type Chemical = Choices['references'][number];
type Copy = Choices['copies'][number];
type Parent = Choices['generic_parents'][number];
type Dependency = Parent['impact']['references'][number] | Parent['impact']['copies'][number];
type Change = {
  title: string; details: string[]; args: Record<string, unknown>;
  operation: 'set_cmp_generic_parent' | 'set_cmp_reference_generic' | 'set_cmp_copy';
};

const sizeText = (size: Size) => cmpProductLabel(size);
const wrapIdentity = (text: string) => <span className="break-all">{text}</span>;

function familyName(id: string | null, choices: Choices, size?: Size | null) {
  return id ? choices.generic_parents.find(p => p.parent_id === id)?.parent_name
    ?? (size?.parent_id === id ? size.parent_name : null) ?? 'name unavailable' : 'none';
}

function familyHistory(pick: Chemical | Copy, choices: Choices) {
  const product = pick.product ? (() => {
    const size = pick.product!;
    const pack = size.container_size && size.container_unit ? `${size.container_size} ${size.container_unit}` : size.unit;
    return `Product ID ${size.product_id} · ${[pack, size.parent_name, size.product_name].filter(Boolean).join(' · ')}`;
  })() : 'No active saved product';
  const picked = pick.picked_parent_id ?? pick.product?.parent_id ?? null;
  const current = pick.current_parent_id;
  return `${product} · Picked family ID ${picked ?? 'none'} · ${familyName(picked, choices, pick.product)} · Current family ID ${current ?? 'none'} · ${familyName(current, choices, pick.product)}`;
}

function impactedChoice(row: Dependency, saved: Chemical | Copy | undefined, choices: Choices) {
  const productId = saved?.product?.product_id ?? row.product_id;
  return [productId ? `Product ID ${productId}` : 'No saved product',
    `Picked family ID ${row.picked_parent_id ?? saved?.picked_parent_id ?? 'none'}`,
    familyName(row.picked_parent_id ?? saved?.picked_parent_id ?? null, choices),
    `Current family ID ${row.current_parent_id ?? 'none'}`,
    familyName(row.current_parent_id, choices)].join(' · ');
}

function parentChange(parent: Parent, choices: Choices): Change {
  const effect = (row: Dependency, saved?: Chemical | Copy) => {
    const status = !row.eligible ? row.problem ?? 'Unavailable' : parent.enabled ? 'Will be unavailable' : 'Will be available';
    return `${saved?.product ? sizeText(saved.product) : 'Saved size'} — ${status}`;
  };
  const details = [
    ...parent.impact.references.map(row => {
      const saved = choices.references.find(p => p.acid_ingredient_id === row.acid_ingredient_id);
      return `Reference for ${saved ? cmpNamedLabel(saved.acid_name, saved.acid_ingredient_id) : 'unavailable chemical'} · ${impactedChoice(row, saved, choices)} · ${effect(row, saved)}`;
    }),
    ...parent.impact.copies.map(row => {
      const saved = choices.copies.find(p => p.brand_parent_id === row.brand_parent_id);
      return `Copy for ${saved ? cmpNamedLabel(saved.parent_name, saved.brand_parent_id) : 'unavailable brand'} · ${impactedChoice(row, saved, choices)} · ${effect(row, saved)}`;
    }),
  ];
  return {
    operation: 'set_cmp_generic_parent',
    title: parent.enabled ? `Withdraw ${cmpNamedLabel(parent.parent_name, parent.parent_id)} as a generic?` : `Confirm ${cmpNamedLabel(parent.parent_name, parent.parent_id)} as a generic?`,
    details: [
      parent.enabled ? 'All sizes leave the generic list. Existing choices stay saved.' : 'Only eligible sizes can be used as generics.',
      'Automatic copy matches may change.', ...(details.length ? details : ['No saved references or copy selections are affected.']),
    ],
    args: { p_parent_id: parent.parent_id, p_enabled: !parent.enabled, p_expected_impact: parent.impact, p_expected_row_version: parent.row_version },
  };
}

function savedChoiceLabel(pick: Chemical | Copy, choices: Choices) {
  if (pick.product || pick.picked_parent_id || pick.current_parent_id) return familyHistory(pick, choices);
  if (!('brand_parent_id' in pick)) return 'No reference for ' + cmpNamedLabel(pick.acid_name, pick.acid_ingredient_id);
  return pick.mode === 'automatic' ? 'Automatic matching for ' + cmpNamedLabel(pick.parent_name, pick.brand_parent_id)
    : 'Show no copy for ' + cmpNamedLabel(pick.parent_name, pick.brand_parent_id);
}

function proposedChoice(pick: Chemical | Copy, choices: Choices, choice: string, size?: Size) {
  if (size) return familyHistory({ ...pick, product: size, picked_parent_id: size.parent_id, current_parent_id: size.parent_id }, choices);
  if ('brand_parent_id' in pick) return choice === 'automatic' ? 'Automatic matching' : choice === 'suppressed' ? 'Show no copy' : null;
  return choice === 'clear' ? 'Clear reference' : null;
}

function sizeChangeDetails(pick: Chemical | Copy, choices: Choices, choice: string, size?: Size) {
  const copy = 'brand_parent_id' in pick;
  const saved = savedChoiceLabel(pick, choices);
  const next = proposedChoice(pick, choices, choice, size);
  if (!next) return null;
  const details = [`Current choice · ${saved}`, `New choice · ${next}`];
  if ((pick.picked_parent_id ?? pick.product?.parent_id ?? null) !== (size?.parent_id ?? null)) {
    details.push(`Family changes · Saved family ID ${pick.picked_parent_id ?? pick.product?.parent_id ?? 'none'} · Current family ID ${pick.current_parent_id ?? 'none'} → Proposed family ID ${size?.parent_id ?? 'none'}`);
  }
  details.push(copy ? 'Applies to every size of this brand.' : 'Applies to all brands that use this chemical.');
  return { copy, next, details };
}

function sizeChange(pick: Chemical | Copy, choices: Choices, choice: string, size?: Size): Change | null {
  const info = sizeChangeDetails(pick, choices, choice, size);
  if (!info) return null;
  const { details } = info;
  const args = { p_expected_row_version: pick.row_version, p_product_id: size?.product_id ?? null, p_expected_parent_id: size?.parent_id ?? null };
  if ('brand_parent_id' in pick) return {
    operation: 'set_cmp_copy',
    title: `Change the copy for ${cmpNamedLabel(pick.parent_name, pick.brand_parent_id)}?`,
    details,
    args: { ...args, p_brand_parent_id: pick.brand_parent_id, p_mode: size ? 'selected' : choice },
  };
  return {
    operation: 'set_cmp_reference_generic',
    title: `Change the reference for ${cmpNamedLabel(pick.acid_name, pick.acid_ingredient_id)}?`,
    details,
    args: { ...args, p_acid_ingredient_id: pick.acid_ingredient_id },
  };
}

function specialChoices(copy: boolean, activeCopy: boolean) {
  if (!copy) return [{ value: 'clear', label: 'Clear reference' }];
  return [{ value: 'automatic', label: 'Automatic matching' }, ...(activeCopy ? [{ value: 'suppressed', label: 'Show no copy' }] : [])];
}

function sameSizeChoice(pick: Chemical | Copy, copy: boolean, choice: string, size?: Size) {
  if (size) return pick.product?.product_id === choice && pick.product.parent_id === size.parent_id;
  return copy && 'brand_parent_id' in pick ? pick.mode === choice : !pick.product;
}

function SizeChoice({ pick, choices, review, choice, setChoice }: {
  choices: Choices;
  pick: Chemical | Copy; review: (change: Change) => void; choice: string; setChoice: (value: string) => void;
}) {
  const copy = 'brand_parent_id' in pick;
  const size = pick.candidates.find(s => s.product_id === choice);
  const activeCopy = 'brand_parent_id' in pick && pick.is_active;
  const special = specialChoices(copy, activeCopy);
  const saved = savedChoiceLabel(pick, choices);
  const proposed = size ? { ...pick, product: size, picked_parent_id: size.parent_id, current_parent_id: size.parent_id } : null;
  const next = proposed ? familyHistory(proposed, choices) : special.find(s => s.value === choice)?.label;
  const same = sameSizeChoice(pick, copy, choice, size);
  function preview() {
    if (!next || same) return;
    const change = sizeChange(pick, choices, choice, size);
    if (change) review(change);
  }
  return (
    <>
      <p>Saved · {saved}</p>
      {pick.problem && <p role="alert" className="text-red-700">{pick.problem}</p>}
      {!pick.candidates.length && <p>No eligible sizes. Check the reviewed generics and label strengths.</p>}
      {copy && pick.mode === 'automatic' && pick.candidates.length > 1 && <p>Several copies match, admin picks.</p>}
      <Dropdown aria-label={copy ? 'Generic copy' : 'Reference size'} label={copy ? 'Generic copy' : 'Reference size'}
        placeholder="Choose a change" value={next ? choice : ''} onChange={setChoice}
        helper={wrapIdentity(proposed ? familyHistory(proposed, choices) : familyHistory(pick, choices))}
        options={[...pick.candidates.map(cmpSizeOption), ...special]} />
      <Button variant="secondary" onClick={preview} disabled={!next || same}>{copy ? 'Review copy' : 'Review reference'}</Button>
    </>
  );
}

async function saveChange(change: Change, key: string) {
  const args = { ...change.args, p_idempotency_key: key };
  let result: { success: boolean };
  if (change.operation === 'set_cmp_generic_parent') {
    const { data, error } = await supabaseUntyped.rpc('set_cmp_generic_parent', args);
    if (error) throw error;
    result = assertRpcResult(data, 'set_cmp_generic_parent');
  } else if (change.operation === 'set_cmp_copy') {
    const { data, error } = await supabaseUntyped.rpc('set_cmp_copy', args);
    if (error) throw error;
    result = assertRpcResult(data, 'set_cmp_copy');
  } else {
    const { data, error } = await supabaseUntyped.rpc('set_cmp_reference_generic', args);
    if (error) throw error;
    result = assertRpcResult(data, 'set_cmp_reference_generic');
  }
  if (result.success !== true) throw new Error('Save unconfirmed');
}

interface PanelProps {
  onSaved: () => void;
  submit?: (send: () => Promise<void>) => Promise<void> | null;
  revision?: string;
  blocked?: boolean;
  onDetached?: () => void;
  onRead?: (decision: Promise<boolean>) => void;
  onUncertain?: () => void;
}

function ChoiceColumns({ choices, parent, chemical, brand, parentId, chemicalId, brandId, referenceSize, copySize,
  setParentId, setChemicalId, setBrandId, setReferenceSize, setCopySize, setChange }: {
  choices: Choices; parent?: Parent; chemical?: Chemical; brand?: Copy; parentId: string; chemicalId: string; brandId: string;
  referenceSize: string; copySize: string; setParentId: (value: string) => void; setChemicalId: (value: string) => void;
  setBrandId: (value: string) => void; setReferenceSize: (value: string) => void; setCopySize: (value: string) => void; setChange: (value: Change) => void;
}) {
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <div className="min-w-0 space-y-2">
        <Dropdown label="Reviewed generics" placeholder="Choose a product family" value={parentId || null}
          options={choices.generic_parents.map(p => ({ value: p.parent_id,
            label: p.parent_name + (p.enabled ? ' · Confirmed' : '') + (p.is_active ? '' : ' · Inactive'),
            description: `Family ID ${p.parent_id} · ${p.parent_name}` }))}
          helper={wrapIdentity(parent ? `Family ID ${parent.parent_id} · ${parent.parent_name} · ${parent.is_active ? 'active' : 'inactive'}` : 'Each family option includes its full family ID.')}
          onChange={setParentId} />
        {parent?.enabled && <Button variant="secondary" onClick={() => setChange(parentChange(parent, choices))}>Review withdrawal</Button>}
        {parent && !parent.enabled && parent.is_active && <Button variant="secondary" onClick={() => setChange(parentChange(parent, choices))}>Review confirmation</Button>}
        {parent && !parent.enabled && !parent.is_active && <p role="status">This family is inactive and cannot be confirmed as a generic.</p>}
      </div>
      <div className="min-w-0 space-y-2">
        <Dropdown label="Chemical" placeholder="Choose a chemical" value={chemicalId || null}
          options={choices.references.map(p => ({ value: p.acid_ingredient_id,
            label: p.acid_name, description: `Chemical ID ${p.acid_ingredient_id} · ${p.acid_name}` }))}
          helper={wrapIdentity(chemical ? `Chemical ID ${chemical.acid_ingredient_id} · ${chemical.acid_name}` : 'Each chemical option includes its full chemical ID.')}
          onChange={value => { setChemicalId(value); setReferenceSize(''); }} />
        {chemical && <SizeChoice key={chemicalId} pick={chemical} choices={choices} choice={referenceSize} setChoice={setReferenceSize} review={setChange} />}
      </div>
      <div className="min-w-0 space-y-2">
        <Dropdown label="Brand" placeholder="Choose a brand" value={brandId || null}
          options={choices.copies.map(p => ({ value: p.brand_parent_id,
            label: p.parent_name, description: `Brand family ID ${p.brand_parent_id} · ${p.parent_name} · ${p.is_active ? 'active' : 'inactive'}` }))}
          helper={wrapIdentity(brand ? `Brand family ID ${brand.brand_parent_id} · ${brand.parent_name} · ${brand.is_active ? 'active' : 'inactive'}` : 'Each brand option includes its full family ID.')}
          onChange={value => { setBrandId(value); setCopySize(''); }} />
        {!choices.copies.length && <p>No matching copies or saved choices.</p>}
        {brand && <SizeChoice key={brandId} pick={brand} choices={choices} choice={copySize} setChoice={setCopySize} review={setChange} />}
      </div>
    </div>
  );
}

function ChoiceConfirmation({ change, close, saving, uncertain, save }: {
  change: Change | null; close: () => void; saving: boolean; uncertain: boolean; save: () => void;
}) {
  if (!change) return null;
  const message = [
    'This changes shared comparisons for everyone.',
    ...change.details,
    ...(uncertain ? ['The save could not be confirmed. Retry this same change or reload to check what was saved.'] : []),
  ].join(' | ');
  return <ConfirmModal open title={change.title} message={message} onClose={close} onConfirm={save}
    variant="warning" loading={saving} cancelLabel={uncertain ? 'Reload choices' : 'Cancel'}
    confirmLabel={uncertain ? 'Retry same save' : 'Save for everyone'} />;
}

function ChoicePanel(props: {
  choices: Choices; parent?: Parent; chemical?: Chemical; brand?: Copy; parentId: string; chemicalId: string; brandId: string;
  referenceSize: string; copySize: string; setParentId: (value: string) => void; setChemicalId: (value: string) => void;
  setBrandId: (value: string) => void; setReferenceSize: (value: string) => void; setCopySize: (value: string) => void;
  setChange: (value: Change) => void; change: Change | null; close: () => void; saving: boolean; uncertain: boolean; save: () => void;
}) {
  return <>
    <ChoiceColumns {...props} />
    <ChoiceConfirmation change={props.change} close={props.close} saving={props.saving} uncertain={props.uncertain} save={props.save} />
  </>;
}

function AdminChoices({ actor, onSaved, submit, onDetached, onRead, onUncertain, revision = '', blocked = false }: PanelProps & { actor: string }) {
  const { toast } = useToast();
  const [attempt, setAttempt] = useState(0);
  const [choices, setChoices] = useState<Choices | 'failed' | null>(null);
  const [loadedRevision, setLoadedRevision] = useState('');
  const [referenceSize, setReferenceSize] = useState('');
  const [copySize, setCopySize] = useState('');
  const [parentId, setParentId] = useState('');
  const [chemicalId, setChemicalId] = useState('');
  const [brandId, setBrandId] = useState('');
  const [change, setChange] = useState<Change | null>(null);
  const [saving, setSaving] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const inFlight = useRef(false);
  const active = useRef(false);
  const { getKey, resetKey } = useIdempotencyKey('cmp_choice', actor, JSON.stringify([change?.operation, change?.args]));

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const discardPreview = useEffectEvent(() => {
    // Keep the exact intent and receipt for uncertain saves. Unsaved changes must
    // review the current impact before confirmation after a renewal.
    if (!uncertain && !inFlight.current) setChange(null);
  });
  useEffect(() => {
    setChoices(null);
    if (blocked) return;
    discardPreview();
    let cancelled = false;
    async function load() {
      try {
        const { data, error } = await supabaseUntyped.rpc('list_cmp_reference_generics');
        if (error) throw error;
        const result = assertRpcResult<Choices>(data, 'list_cmp_reference_generics');
        if (![result.generic_parents, result.references, result.copies].every(Array.isArray)) throw new Error('Invalid management response');
        if (!cancelled) { setChoices(result); setLoadedRevision(revision); }
        return true;
      } catch {
        if (!cancelled) {
          setChoices('failed');
          setLoadedRevision(revision);
        }
        return false;
      }
    }
    const decision = load();
    onRead?.(decision);
    return () => { cancelled = true; };
  }, [attempt, onRead, revision, blocked]);

  function retryLoad() {
    setChoices(null);
    setAttempt(n => n + 1);
  }

  function reload() {
    setChange(null);
    setUncertain(false);
    setChoices(null);
    setAttempt(n => n + 1);
    onSaved();
  }

  async function save() {
    if (!change || inFlight.current || blocked || loadedRevision !== revision) return;
    inFlight.current = true;
    setSaving(true);
    try {
      const send = async () => saveChange(change, getKey());
      const write = submit ? submit(send) : send();
      if (!write) return;
      await write;
      if (!active.current) return;
      resetKey();
      toast('success', 'Comparison choice saved. Reloading current choices.');
    } catch (error) {
      if (!active.current) return;
      if (!isDefinitiveRpcRejection(error)) {
        setUncertain(true);
        toast('warning', 'Shared change unconfirmed. Retry the same save or reload the current choices.');
        if (onUncertain) onUncertain();
        else if (!onRead) onSaved();
        return;
      }
      toast('error', hasRpcCode(error, RpcErrorCodes.CMP_STALE) || hasRpcCode(error, RpcErrorCodes.CMP_IMPACT_CHANGED)
        ? 'Another change affected this choice. Review the latest choices before trying again.'
        : 'The change was refused. Check access and the latest eligible sizes.');
    } finally {
      inFlight.current = false;
      if (active.current) setSaving(false);
      else onDetached?.();
    }
    reload();
  }

  if (blocked) return null;
  if (!choices || revision !== loadedRevision) return <p role="status">Loading reference generics…</p>;
  if (choices === 'failed') return (
    <section aria-label="Reference generics" role="alert" className="space-y-2">
      <p>Reference generics are unavailable. Your selections are kept.</p>
      <Button variant="secondary" onClick={retryLoad}>Retry reference choices</Button>
    </section>
  );

  const parent = choices.generic_parents.find(p => p.parent_id === parentId);
  const chemical = choices.references.find(p => p.acid_ingredient_id === chemicalId);
  const brand = choices.copies.find(p => p.brand_parent_id === brandId);
  const close = () => { if (!inFlight.current) { if (uncertain) reload(); else setChange(null); } };
  return (
    <section aria-label="Reference generics" className="space-y-3 rounded-xl border border-gray-200 bg-white p-4 text-sm text-nav-dark">
      <p>These choices apply to everyone’s comparisons. They leave Product Master and quotes unchanged.</p>
      <p className="text-secondary">When a product combines several forms of one chemical and no verified label tolerance is available, their strengths must add up to an exact match for a generic copy.</p>
      <ChoicePanel choices={choices} parent={parent} chemical={chemical} brand={brand} parentId={parentId} chemicalId={chemicalId} brandId={brandId}
        referenceSize={referenceSize} copySize={copySize} setParentId={setParentId} setChemicalId={setChemicalId} setBrandId={setBrandId}
        setReferenceSize={setReferenceSize} setCopySize={setCopySize} setChange={setChange} change={change} close={close}
        saving={saving} uncertain={uncertain} save={() => void save()} />    </section>
  );
}

export default function ReferencePanel(props: PanelProps) {
  const { profile, role, loading, deniedPages } = useAuth();
  if (loading || role !== 'admin' || !profile?.is_active || deniedPages.includes('brand-vs-generic')) return null;
  return <AdminChoices key={profile.id} actor={profile.id} {...props} />;
}
