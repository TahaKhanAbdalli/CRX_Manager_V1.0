import { useEffect, useRef, useState, type ClipboardEvent } from 'react';
import Button from '../ui/Button';
import ConfirmModal from '../ui/ConfirmModal';
import Input from '../ui/Input';
import { checkMutationResult, supabase } from '../../lib/db';
import type { CustomerFinancingAccounts } from '../../types';

const FIELDS = [
  { name: 'cfa_account_number', label: 'CFA' },
  { name: 'john_deere_financial_account_number', label: 'John Deere Financial' },
  { name: 'dll_account_number', label: 'DLL' },
] as const;

const COLUMNS = 'cfa_account_number,john_deere_financial_account_number,dll_account_number,row_version';
const MAX_LENGTH = 128;
const LENGTH_ERROR = `An account number can contain up to ${MAX_LENGTH} characters.`;
const REQUEST_TIMEOUT_MS = 15_000;

function pastedAccountError(event: ClipboardEvent<HTMLInputElement>): string | null {
  const pasted = event.clipboardData.getData('text/plain');
  if (/[\r\n]/.test(pasted)) return 'Paste just one line for each account number.';

  const { value, selectionStart, selectionEnd } = event.currentTarget;
  const nextValue = value.slice(0, selectionStart ?? 0) + pasted + value.slice(selectionEnd ?? 0);
  return [...nextValue.trim()].length > MAX_LENGTH ? LENGTH_ERROR : null;
}

function readAccounts(customerId: string) {
  return supabase.from('customer_financing_accounts').select(COLUMNS).eq('customer_id', customerId);
}

function equalValues(left: CustomerFinancingAccounts, right: CustomerFinancingAccounts) {
  return FIELDS.every(({ name }) => left[name] === right[name]);
}

function isInvalidAccountNumberError(error: unknown) {
  return typeof error === 'object' && error !== null
    && 'code' in error && error.code === '23514'
    && 'message' in error && error.message === 'FINANCING_ACCOUNT_NUMBER_INVALID';
}

const EMPTY_ACCOUNTS: CustomerFinancingAccounts = {
  cfa_account_number: null,
  john_deere_financial_account_number: null,
  dll_account_number: null,
};

type SavedAccounts = CustomerFinancingAccounts & { row_version: number };

interface Props {
  customerId: string;
  onDirtyChange: (dirty: boolean) => void;
  onSavingChange: (saving: boolean) => void;
}

export default function CustomerFinancingSection({ customerId, onDirtyChange, onSavingChange }: Props) {
  const [open, setOpen] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => onSavingChange(false), [onSavingChange]);

  return (
    <div className="border-t border-gray-200 pt-4 print:hidden">
      <h3 className="font-semibold text-nav-dark">Financing accounts</h3>
      <Button
        type="button"
        variant="secondary"
        className="mt-2"
        aria-expanded={open}
        aria-controls="customer-financing-details"
        disabled={open && dirty}
        onClick={() => setOpen(!open)}
      >
        {open ? 'Hide account numbers' : 'Show account numbers'}
      </Button>
      <div id="customer-financing-details" hidden={!open}>
        {dirty && <p className="mt-2 text-sm text-secondary">Save or discard your edits before hiding the account numbers.</p>}
        {open && <FinancingEditor
          customerId={customerId}
          onDirtyChange={setDirty}
          onSavingChange={onSavingChange}
        />}
      </div>
    </div>
  );
}

function FinancingEditor({ customerId, onDirtyChange, onSavingChange }: Props) {
  const [saved, setSaved] = useState<SavedAccounts | null>(null);
  const [draft, setDraft] = useState(EMPTY_ACCOUNTS);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const active = useRef(false);
  const inFlight = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const deadline = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let current = true;
    active.current = true;

    async function load() {
      try {
        const result = await readAccounts(customerId).abortSignal(controller.signal).maybeSingle();
        if (!current) return;
        if (result.error) {
          setLoadFailed(true);
        } else {
          setSaved(result.data);
          setDraft(result.data ?? EMPTY_ACCOUNTS);
        }
      } catch {
        if (current) setLoadFailed(true);
      } finally {
        window.clearTimeout(deadline);
        if (current) setLoading(false);
      }
    }

    void load();
    return () => {
      current = false;
      active.current = false;
      window.clearTimeout(deadline);
      controller.abort();
    };
  }, [customerId, loadAttempt]);

  const baseline = saved ?? EMPTY_ACCOUNTS;
  const dirty = !equalValues(draft, baseline);

  function reset() {
    setDraft(baseline);
    setError('');
    setMessage('');
    onDirtyChange(false);
  }

  function reload() {
    reset();
    setConflict(false);
    setLoading(true);
    setLoadFailed(false);
    setLoadAttempt((count) => count + 1);
  }

  function accept(row: SavedAccounts) {
    setSaved(row);
    setDraft(row);
    setMessage('Financing account numbers saved.');
    onDirtyChange(false);
  }

  async function recoverSave(values: CustomerFinancingAccounts) {
    try {
      const current = await readAccounts(customerId).abortSignal(AbortSignal.timeout(REQUEST_TIMEOUT_MS)).maybeSingle();
      if (!active.current) return;
      if (!current.error && current.data) {
        if (equalValues(current.data, values)) {
          accept(current.data);
          return;
        }
        if (current.data.row_version !== saved?.row_version) {
          setConflict(true);
          setError('Someone else saved these financing details. Reload the saved numbers before trying again.');
          return;
        }
      }
    } catch {
      // Keep the draft if the database cannot confirm the outcome.
    }

    if (active.current) setError('The save could not be confirmed and may still finish. Your edits are still here. Check your access and connection, then try saving again.');
  }

  async function save() {
    if (!dirty || conflict || inFlight.current) return;
    const values = {
      cfa_account_number: draft.cfa_account_number?.trim() || null,
      john_deere_financial_account_number: draft.john_deere_financial_account_number?.trim() || null,
      dll_account_number: draft.dll_account_number?.trim() || null,
    };
    if (equalValues(values, baseline)) {
      reset();
      return;
    }

    inFlight.current = true;
    setSaving(true);
    onSavingChange(true);
    setMessage('');
    setError('');
    try {
      const table = supabase.from('customer_financing_accounts');
      const mutation = saved
        ? table.update(values).eq('customer_id', customerId).eq('row_version', saved.row_version)
        : table.insert({ customer_id: customerId, ...values });
      const result = await mutation.select(COLUMNS)
        .abortSignal(AbortSignal.timeout(REQUEST_TIMEOUT_MS)).maybeSingle();
      if (!active.current) return;
      checkMutationResult(result, 'save financing account numbers');
      if (result.data) accept(result.data);
    } catch (saveError) {
      if (!active.current) return;
      if (isInvalidAccountNumberError(saveError)) {
        setError('An account number contains a character that is not allowed, such as a tab or hidden space. Retype the number and try again.');
        return;
      }
      await recoverSave(values);
    } finally {
      inFlight.current = false;
      if (active.current) {
        setSaving(false);
        onSavingChange(false);
      }
    }
  }

  if (loading) return <p className="mt-3 text-sm text-secondary" role="status">Loading account numbers…</p>;

  if (loadFailed) {
    return (
      <div className="mt-3 space-y-2">
        <p role="alert" className="text-sm text-red-700">Financing accounts could not be loaded.</p>
        <Button type="button" variant="secondary" onClick={reload}>Retry</Button>
      </div>
    );
  }

  return (
    <fieldset disabled={saving} className="mt-3 min-w-0 space-y-3">
      <legend className="sr-only">Financing account numbers</legend>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {FIELDS.map(({ name, label }) => (
          <Input
            key={name}
            id={name}
            label={label}
            value={draft[name] ?? ''}
            autoComplete="off"
            spellCheck={false}
            onPaste={(event) => {
              const pasteError = pastedAccountError(event);
              if (!pasteError) return;
              event.preventDefault();
              setError(pasteError);
            }}
            onChange={(event) => {
              const value = event.target.value;
              if ([...value.trim()].length > MAX_LENGTH) {
                setError(LENGTH_ERROR);
                return;
              }
              const next = { ...draft, [name]: value || null };
              setDraft(next);
              setMessage('');
              if (!conflict) setError('');
              onDirtyChange(!equalValues(next, baseline));
            }}
          />
        ))}
      </div>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="text-sm text-secondary">{message}</p>}
      <div className="flex flex-wrap gap-2">
        {conflict ? (
          <Button type="button" variant="secondary" onClick={() => setConfirmDiscard(true)}>Discard edits and reload</Button>
        ) : (
          <>
            <Button type="button" disabled={!dirty || saving} onClick={() => void save()}>
              {saving ? 'Saving…' : 'Save account numbers'}
            </Button>
            {dirty && <Button type="button" variant="secondary" onClick={() => setConfirmDiscard(true)}>Discard edits</Button>}
          </>
        )}
      </div>
      <ConfirmModal
        open={confirmDiscard}
        onClose={() => setConfirmDiscard(false)}
        onConfirm={() => {
          setConfirmDiscard(false);
          if (conflict) reload();
          else reset();
        }}
        title="Discard financing edits?"
        message="This clears the unsaved edits shown here. A save already sent may still finish."
        confirmLabel={conflict ? 'Discard edits and reload' : 'Discard edits'}
        cancelLabel="Keep editing"
      />
    </fieldset>
  );
}
