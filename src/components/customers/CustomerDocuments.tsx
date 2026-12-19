import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import { AlertTriangle, Archive, Download, FileText, RefreshCw, RotateCcw, Trash2, Upload } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { assertRpcResult, checkMutationResult, hasRpcCode, RpcErrorCodes, supabase } from '../../lib/db';
import { logActivity } from '../../lib/activityLogger';
import { downloadCustomerDocumentFile, uploadCustomerDocumentFile } from '../../lib/customerDocumentFiles';
import { isDefinitiveRpcRejection } from '../../lib/idempotency';
import { useIdempotencyKey } from '../../hooks/useIdempotencyKey';
import { useLatestRef } from '../../hooks/useLatestRef';
import { Sentry } from '../../lib/sentry';
import { useToast } from '../ui/Toast';
import Badge from '../ui/Badge';
import Button from '../ui/Button';
import Card, { CardHeader } from '../ui/Card';
import ConfirmModal from '../ui/ConfirmModal';
import Input from '../ui/Input';
import { toSentryError } from '../../lib/sentryError';

// Mirrors the bucket limits and supabase/functions/customer-document-files/logic.ts; keep all three in step.
const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024;
const ALLOWED_MIME_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'] as const;
const DOCUMENT_TYPES = ['license', 'permit', 'contract', 'map', 'invoice_copy', 'other'] as const;

type DocumentType = (typeof DOCUMENT_TYPES)[number];
type AllowedMimeType = (typeof ALLOWED_MIME_TYPES)[number];

interface CustomerDocumentRow {
  id: string;
  customer_id: string;
  document_type: DocumentType;
  storage_path: string;
  filename: string;
  mime_type: AllowedMimeType;
  size_bytes: number;
  effective_date: string | null;
  expiration_date: string | null;
  notes: string | null;
  created_at: string;
  deleted_at: string | null;
}

interface CustomerDocumentsProps {
  customerId: string;
  userId: string;
  open?: boolean;
}

interface UploadAttempt {
  retryRefused?: boolean;
  file: Pick<File, 'name' | 'type' | 'size'>;
  selection: number;
  path: string;
  edits: { documentType: number; effectiveDate: number; expirationDate: number; notes: number };
  fields: { document_type: DocumentType; effective_date: string | null; expiration_date: string | null; notes: string | null };
}

async function findUpload(customerId: string, userId: string, path: string) {
  const { data, error } = await supabase.from('customer_documents')
    .select('id, document_type')
    .eq('customer_id', customerId).eq('uploaded_by', userId).eq('storage_path', path)
    .is('deleted_at', null).limit(1);
  if (error) throw error;
  return data?.[0];
}

class UploadRefused extends Error {}

async function saveUpload(customerId: string, userId: string, attempt: UploadAttempt) {
  const { file, path, fields } = attempt;
  try {
    const result = await supabase.from('customer_documents').insert({
      customer_id: customerId, storage_path: path, filename: file.name, mime_type: file.type,
      size_bytes: file.size, uploaded_by: userId, source: 'rep', ...fields,
    }).select().single();
    checkMutationResult(result, 'Save customer document');
    return result.data;
  } catch (error) {
    // Only a refused insert settles the write. A refused receipt read can follow a committed save.
    const code = (error as { code?: string } | null)?.code;
    if (code !== '23505' && isDefinitiveRpcRejection(error)) {
      throw new UploadRefused(code === '42501'
        ? 'You do not have permission to save this document. Check with an admin.'
        : 'The server refused this document save. Check the details or contact an admin.');
    }
    const saved = await findUpload(customerId, userId, path);
    if (saved) return saved;
    if (code === '23505') {
      throw new UploadRefused('This upload already exists but is no longer visible. Refresh and check with an admin.');
    }
    throw error;
  }
}

async function possibleDuplicate(customerId: string, file: File) {
  const { data, error } = await supabase.from('customer_documents').select('id')
    .eq('customer_id', customerId).eq('filename', file.name).eq('size_bytes', file.size)
    .is('deleted_at', null).limit(1);
  if (error || !data) throw new Error('Could not check for a previous upload. Try again.');
  return data.length > 0;
}

const errorMessage = (error: unknown, fallback: string) => (
  error instanceof Error && error.message ? error.message : fallback
);

function formatDate(value: string | null, dateOnly = false): string {
  if (!value) return '—';
  const parsed = dateOnly ? new Date(`${value}T00:00:00`) : new Date(value);
  return Number.isNaN(parsed.getTime()) ? '—' : parsed.toLocaleDateString();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function expirationStatus(expirationDate: string | null): 'expired' | 'soon' | null {
  if (!expirationDate) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const expiration = new Date(`${expirationDate}T00:00:00`);
  const daysUntil = Math.ceil((expiration.getTime() - today.getTime()) / 86_400_000);
  if (daysUntil < 0) return 'expired';
  if (daysUntil <= 30) return 'soon';
  return null;
}

function isAllowedMimeType(value: string): value is AllowedMimeType {
  return (ALLOWED_MIME_TYPES as readonly string[]).includes(value);
}

function uploadProblem(file: File | null, effective: string, expiration: string) {
  if (!file || !isAllowedMimeType(file.type) || file.size <= 0 || file.size > MAX_FILE_SIZE_BYTES) {
    return 'Choose a non-empty PDF, JPEG, PNG, or WebP file up to 20 MB.';
  }
  return effective && expiration && expiration < effective ? 'Expiration date cannot be before the effective date.' : null;
}

export default function CustomerDocuments({ customerId, userId, open = true }: CustomerDocumentsProps) {
  const { profile } = useAuth();
  const { toast } = useToast();
  const [documents, setDocuments] = useState<CustomerDocumentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [documentType, setDocumentType] = useState<DocumentType>('other');
  const [effectiveDate, setEffectiveDate] = useState('');
  const [expirationDate, setExpirationDate] = useState('');
  const [notes, setNotes] = useState('');
  const submitting = useRef(false);
  const [uncertain, setUncertain] = useState<UploadAttempt[]>([]);
  const visible = useLatestRef(open);
  // CustomerDetail keys this form by customer and actor. Retire pending checks on sign-out or navigation.
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, [customerId, userId]);
  const [duplicate, setDuplicate] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [documentToDelete, setDocumentToDelete] = useState<CustomerDocumentRow | null>(null);
  // Admins only (KI-07): list removed documents to download or restore them.
  const [showRemoved, setShowRemoved] = useState(false);
  // Another customer opens on its current documents, not the removed view.
  const [viewCustomerId, setViewCustomerId] = useState(customerId);
  if (viewCustomerId !== customerId) {
    setViewCustomerId(customerId);
    setShowRemoved(false);
  }
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const { getKeyFor: getRemoveKeyFor, resetKeyFor: resetRemoveKeyFor } = useIdempotencyKey(
    'soft_delete_customer_document',
    userId,
  );
  const requestSeq = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const fileSelectionSeq = useRef(0);
  const draftEdits = useRef({ documentType: 0, effectiveDate: 0, expirationDate: 0, notes: 0 });

  const loadDocuments = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setLoadError(false);
    try {
      const query = supabase
        .from('customer_documents')
        .select('id, customer_id, document_type, storage_path, filename, mime_type, size_bytes, effective_date, expiration_date, notes, created_at, deleted_at')
        .eq('customer_id', customerId);
      const documentResult = await (showRemoved ? query.not('deleted_at', 'is', null) : query.is('deleted_at', null))
        .order('expiration_date', { ascending: true, nullsFirst: false })
        .order('created_at', { ascending: false });

      if (seq !== requestSeq.current) return;
      if (documentResult.error) throw documentResult.error;

      setDocuments((documentResult.data ?? []) as CustomerDocumentRow[]);
    } catch (error: unknown) {
      if (seq !== requestSeq.current) return;
      setDocuments([]);
      setLoadError(true);
      Sentry.captureException(toSentryError(error), {
        extra: { context: 'CustomerDocuments.load' },
      });
      toast('error', errorMessage(error, 'Failed to load customer documents'));
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [customerId, showRemoved, toast]);
  const currentList = useLatestRef(loadDocuments);

  useEffect(() => {
    if (!open) return;
    setDocuments([]);
    void loadDocuments();
  }, [loadDocuments, open]);

  // Admins and sales reps remove documents of ANY customer (Mason, 2026-10-13;
  // soft_delete_customer_document enforces the same rule since 20261013220000).
  const canDelete = profile?.role === 'admin' || profile?.role === 'sales_rep';
  const isAdmin = profile?.role === 'admin';

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    fileSelectionSeq.current += 1;
    const file = event.target.files?.[0] ?? null;
    if (!file) {
      setSelectedFile(null);
      return;
    }
    if (!isAllowedMimeType(file.type)) {
      setSelectedFile(null);
      event.target.value = '';
      toast('error', 'Choose a PDF, JPEG, PNG, or WebP file.');
      return;
    }
    if (file.size > MAX_FILE_SIZE_BYTES) {
      setSelectedFile(null);
      event.target.value = '';
      toast('error', 'Documents must be 20 MB or smaller.');
      return;
    }
    if (file.size <= 0) {
      setSelectedFile(null);
      event.target.value = '';
      toast('error', 'That file is empty — choose a file with content.');
      return;
    }
    setSelectedFile(file);
  };

  const prepare = async (file: File, confirmed: boolean) => {
    const selection = fileSelectionSeq.current;
    const draft = {
      selection, edits: { ...draftEdits.current },
      file: { name: file.name, size: file.size, type: file.type },
      fields: {
        document_type: documentType, effective_date: effectiveDate || null,
        expiration_date: expirationDate || null, notes: notes.trim() || null,
      },
    };
    const pending = uncertain.some((item) => item.file.name === file.name && item.file.size === file.size);
    if (!confirmed && (await possibleDuplicate(customerId, file) || pending)) {
      if (fileSelectionSeq.current === selection) setDuplicate(file);
      return;
    }
    if (!active.current) return;
    return { ...draft, path: await uploadCustomerDocumentFile(customerId, file) };
  };

  const upload = async (attempt: UploadAttempt, retry: boolean) => {
    // Keep the exact submission. The unique path also covers a first insert that is still running.
    let saved;
    try {
      const existing = retry ? await findUpload(customerId, userId, attempt.path) : undefined;
      if (!active.current && !existing) {
        toast('warning', retry
          ? 'Document retry stopped when the customer page closed. Check Documents before uploading again.'
          : 'Upload stopped when the customer page closed. The document was not saved.');
        return;
      }
      saved = existing ?? await saveUpload(customerId, userId, attempt);
      if (!saved) throw new Error('Could not confirm this upload. Try again.');
    } catch (error) {
      if (retry && error instanceof UploadRefused) {
        // Retire the action, but still check for a copy: the first write may have committed.
        setUncertain((prior) => prior.map((item) => item === attempt ? { ...item, retryRefused: true } : item));
        throw new UploadRefused(`${error.message} Check Documents for the first save before uploading again.`);
      }
      if (!retry && !(error instanceof UploadRefused)) setUncertain((prior) => [...prior, attempt]);
      throw error;
    }
    setUncertain((prior) => prior.filter((item) => item !== attempt));
    await logActivity({
      event: 'document_uploaded',
      description: `Uploaded ${saved.document_type.replace(/_/g, ' ')} document: ${attempt.file.name}`,
      performedBy: userId,
      entityType: 'customer_document',
      entityId: saved.id,
      customerId,
    });
  };

  const handleUpload = async (retry?: UploadAttempt, confirmed?: File) => {
    if (submitting.current || !open || documentToDelete || (confirmed && confirmed !== selectedFile)) return;
    const problem = retry ? null : uploadProblem(selectedFile, effectiveDate, expirationDate);
    if (problem) {
      toast('error', problem);
      return;
    }

    submitting.current = true;
    setSaving(true);
    try {
      const attempt = retry ?? (selectedFile && await prepare(selectedFile, Boolean(confirmed)));
      if (!attempt) return;
      await upload(attempt, Boolean(retry));
      if (!active.current) return;
      clearSubmittedFields(attempt);
      toast('success', 'Document uploaded');
      // The new file is a current document: leave the removed view so the admin sees it.
      setShowRemoved(false);
      if (visible.current && !showRemoved) await loadDocuments();
    } catch (error: unknown) {
      Sentry.captureException(toSentryError(error), {
        extra: { context: 'CustomerDocuments.upload' },
      });
      toast('error', errorMessage(error, 'Failed to upload document'));
      // A save can fail in the browser after the row committed; refresh so the
      // list shows what the server holds before anyone uploads a duplicate.
      if (active.current && visible.current) void currentList.current();
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  const clearSubmittedFields = ({ selection, edits }: UploadAttempt) => {
    if (fileSelectionSeq.current === selection) {
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
    // Keep edits made for the next document and clear fields still from this upload.
    if (draftEdits.current.documentType === edits.documentType) setDocumentType('other');
    if (draftEdits.current.effectiveDate === edits.effectiveDate) setEffectiveDate('');
    if (draftEdits.current.expirationDate === edits.expirationDate) setExpirationDate('');
    if (draftEdits.current.notes === edits.notes) setNotes('');
  };

  const handleDownload = async (document: CustomerDocumentRow) => {
    setDownloadingId(document.id);
    try {
      await downloadCustomerDocumentFile(document.id, document.filename, document.mime_type);
    } catch (error: unknown) {
      Sentry.captureException(toSentryError(error), {
        extra: { context: 'CustomerDocuments.download', documentId: document.id },
      });
      toast('error', errorMessage(error, 'Failed to download document'));
      // The document may have been removed elsewhere; drop stale rows from the list.
      if (active.current && visible.current) void currentList.current();
    } finally {
      setDownloadingId(null);
    }
  };

  // A direct update under the admin policy; guard_customer_document_update lets only an
  // active admin clear both removal columns and nothing else (20261222100000).
  const handleRestore = async (document: CustomerDocumentRow) => {
    setRestoringId(document.id);
    try {
      const result = await supabase
        .from('customer_documents')
        .update({ deleted_at: null, deleted_by: null })
        .eq('id', document.id)
        .eq('customer_id', customerId)
        .not('deleted_at', 'is', null)
        .select('id');
      checkMutationResult(result, 'Restore customer document');
      await logActivity({
        event: 'document_restored',
        description: `Restored ${document.document_type.replace(/_/g, ' ')} document: ${document.filename}`,
        performedBy: userId,
        entityType: 'customer_document',
        entityId: document.id,
        customerId,
      });
      setDocuments((current) => current.filter((row) => row.id !== document.id));
      toast('success', 'Document restored');
    } catch (error: unknown) {
      Sentry.captureException(toSentryError(error), {
        extra: { context: 'CustomerDocuments.restore', documentId: document.id },
      });
      toast('error', errorMessage(error, 'Failed to restore document'));
      void loadDocuments();
    } finally {
      setRestoringId(null);
    }
  };

  const handleDelete = async () => {
    if (!documentToDelete) return;
    setDeletingId(documentToDelete.id);
    // One retained key per document: a retry after a lost response replays the
    // server's receipt instead of failing on an already-removed row.
    const idempotencyKey = getRemoveKeyFor(documentToDelete.id);
    try {
      // An RPC, not a direct UPDATE: the rep SELECT policy hides soft-deleted
      // rows, so PostgreSQL refuses a rep's UPDATE that produces one.
      // The customer goes with the document: the server scopes on it, so a
      // stale documentToDelete from a customer this page no longer shows is
      // refused there rather than removed.
      const { data, error } = await supabase.rpc('soft_delete_customer_document', {
        p_document_id: documentToDelete.id,
        p_customer_id: customerId,
        p_idempotency_key: idempotencyKey,
      });
      if (error) throw error;
      const result = assertRpcResult<{ document_id?: unknown; customer_id?: unknown }>(data, 'soft_delete_customer_document');
      // The activity row is filed under this page's customer, so the server
      // must confirm both the document and the customer it belongs to.
      // UUIDs compare case-insensitively: PostgreSQL returns lowercase, a route
      // parameter may not be.
      const sameId = (value: unknown, expected: string) => (
        typeof value === 'string' && value.toLowerCase() === expected.toLowerCase()
      );
      if (!sameId(result.document_id, documentToDelete.id) || !sameId(result.customer_id, customerId)) {
        throw new Error('The server confirmed a different document; refresh and try again.');
      }
      resetRemoveKeyFor(documentToDelete.id);
      await logActivity({
        event: 'document_removed',
        description: `Removed ${documentToDelete.document_type.replace(/_/g, ' ')} document: ${documentToDelete.filename}`,
        performedBy: userId,
        entityType: 'customer_document',
        entityId: documentToDelete.id,
        customerId,
      });
      setDocuments((current) => current.filter((document) => document.id !== documentToDelete.id));
      toast('success', 'Document removed');
      setDocumentToDelete(null);
    } catch (error: unknown) {
      // A definitive refusal did no work, so the key is retired; an uncertain
      // failure keeps it so the next click replays the original attempt.
      if (isDefinitiveRpcRejection(error)) resetRemoveKeyFor(documentToDelete.id);
      if (hasRpcCode(error, RpcErrorCodes.CUSTOMER_DOCUMENT_NOT_FOUND)) {
        toast('error', 'That document was already removed or is no longer available.');
        setDocumentToDelete(null);
        void loadDocuments();
        return;
      }
      Sentry.captureException(toSentryError(error), {
        extra: { context: 'CustomerDocuments.delete', documentId: documentToDelete.id },
      });
      toast('error', errorMessage(error, 'Failed to remove document'));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div hidden={!open} className="space-y-4">
      <Card>
        <CardHeader title="Add" accent="Document" />
        {uncertain.filter((attempt) => !attempt.retryRefused).map((attempt) => (
          <div key={attempt.path} className="mb-3 text-sm text-secondary">
            <p role="status">Save unconfirmed for {attempt.file.name}. Retry uses the original file and details. Stay on this customer until the save is confirmed.</p>
            <Button variant="secondary" className="min-h-11" disabled={saving} onClick={() => void handleUpload(attempt)}>
              Retry save for {attempt.file.name}
            </Button>
          </div>
        ))}
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void handleUpload(); }}>
          <div>
            <label htmlFor="customer-document-file" className="mb-1 block text-sm font-medium text-secondary">File</label>
            <input
              id="customer-document-file"
              type="file"
              ref={fileInputRef}
              accept="application/pdf,image/jpeg,image/png,image/webp"
              onChange={handleFileChange}
              className="min-h-11 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-nav-dark file:mr-3 file:rounded file:border-0 file:bg-gray-100 file:px-3 file:py-1 file:text-sm"
            />
            <p className="mt-1 text-xs text-secondary">PDF, JPEG, PNG, or WebP up to 20 MB.</p>
            {selectedFile && <p className="mt-1 text-sm text-nav-dark">Selected: {selectedFile.name} ({formatBytes(selectedFile.size)})</p>}
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label htmlFor="customer-document-type" className="mb-1 block text-sm font-medium text-secondary">Document type</label>
              <select id="customer-document-type" value={documentType} onChange={(event) => {
                  draftEdits.current.documentType += 1;
                  setDocumentType(event.target.value as DocumentType);
                }} className="min-h-11 w-full rounded-lg border border-gray-300 px-3 text-sm text-nav-dark">
                {DOCUMENT_TYPES.map((type) => <option key={type} value={type}>{type.replace('_', ' ')}</option>)}
              </select>
            </div>
            <Input label="Effective date" type="date" value={effectiveDate} onChange={(event) => {
                draftEdits.current.effectiveDate += 1;
                setEffectiveDate(event.target.value);
              }} />
            <Input label="Expiration date" type="date" value={expirationDate} onChange={(event) => {
                draftEdits.current.expirationDate += 1;
                setExpirationDate(event.target.value);
              }} />
          </div>
          <div>
            <label htmlFor="customer-document-notes" className="mb-1 block text-sm font-medium text-secondary">Notes <span className="font-normal">(optional)</span></label>
            <textarea id="customer-document-notes" value={notes} onChange={(event) => {
                draftEdits.current.notes += 1;
                setNotes(event.target.value);
              }} rows={3} className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-nav-dark focus:border-crx-green focus:outline-none focus:ring-2 focus:ring-crx-green/20" />
          </div>
          <div className="flex justify-end">
            <Button type="submit" loading={saving} disabled={!selectedFile} icon={<Upload className="h-4 w-4" />} showChevron={false} className="min-h-11">Upload document</Button>
          </div>
        </form>
      </Card>

      <Card padding={false}>
        <div className="flex items-center justify-end gap-3 p-4 sm:p-5">
          {isAdmin && (
            <Button type="button" variant="ghost" size="sm" icon={<Archive className="h-4 w-4" />} showChevron={false} disabled={saving || restoringId !== null} onClick={() => { setDocuments([]); setShowRemoved((current) => !current); }} className="min-h-11">
              {showRemoved ? 'Show current documents' : 'Show removed documents'}
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" icon={<RefreshCw className="h-4 w-4" />} showChevron={false} disabled={restoringId !== null} onClick={() => void loadDocuments()} className="min-h-11">Refresh</Button>
        </div>
        {loading ? (
          <div className="space-y-3 px-4 pb-5 sm:px-5">
            {[1, 2, 3].map((item) => <div key={item} className="h-28 animate-pulse rounded-lg bg-gray-100" />)}
          </div>
        ) : loadError ? (
          <div className="flex flex-col items-center gap-3 px-4 pb-5 text-center sm:px-5">
            <p className="text-sm text-secondary">We couldn&apos;t load this customer&apos;s documents.</p>
            <Button type="button" variant="secondary" size="sm" icon={<RefreshCw className="h-4 w-4" />} showChevron={false} onClick={() => void loadDocuments()} className="min-h-11">Try again</Button>
          </div>
        ) : documents.length === 0 ? (
          <div className="px-4 pb-5 text-sm text-secondary sm:px-5">{showRemoved ? 'No removed documents.' : 'No documents have been uploaded yet.'}</div>
        ) : (
          <div className="divide-y divide-gray-100">
            {documents.map((document) => {
              const status = expirationStatus(document.expiration_date);
              return (
                <div key={document.id} className="p-4 sm:p-5">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex min-w-0 gap-3">
                      <FileText className="mt-0.5 h-5 w-5 shrink-0 text-crx-green" />
                      <div className="min-w-0">
                        <p className="break-words font-medium text-nav-dark">{document.filename}</p>
                        <div className="mt-1 flex flex-wrap items-center gap-2">
                          <Badge variant="info">{document.document_type.replace('_', ' ')}</Badge>
                          {document.deleted_at && <Badge variant="expired">Removed {formatDate(document.deleted_at)}</Badge>}
                          {status === 'soon' && <Badge variant="warning"><AlertTriangle className="mr-1 h-3 w-3" />Expiring soon</Badge>}
                          {status === 'expired' && <Badge variant="expired">Expired</Badge>}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <Button type="button" variant="secondary" size="sm" aria-label={`Download ${document.filename}`} loading={downloadingId === document.id} icon={<Download className="h-4 w-4" />} showChevron={false} onClick={() => void handleDownload(document)} className="min-h-11">Download</Button>
                      {document.deleted_at ? (
                        isAdmin && <Button type="button" variant="secondary" size="sm" aria-label={`Restore ${document.filename}`} loading={restoringId === document.id} disabled={restoringId !== null} icon={<RotateCcw className="h-4 w-4" />} showChevron={false} onClick={() => void handleRestore(document)} className="min-h-11">Restore</Button>
                      ) : canDelete && <Button type="button" variant="ghost" size="sm" icon={<Trash2 className="h-4 w-4" />} showChevron={false} disabled={saving || Boolean(duplicate)} onClick={() => setDocumentToDelete(document)} aria-label={`Remove ${document.filename}`} className="min-h-11 text-red-600 hover:text-red-700">Remove</Button>}
                    </div>
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-3 text-xs text-secondary sm:grid-cols-4">
                    <div><span className="block font-medium text-nav-dark">Effective</span>{formatDate(document.effective_date, true)}</div>
                    <div><span className="block font-medium text-nav-dark">Expires</span>{formatDate(document.expiration_date, true)}</div>
                    <div><span className="block font-medium text-nav-dark">Size</span>{formatBytes(document.size_bytes)}</div>
                    <div><span className="block font-medium text-nav-dark">Uploaded</span>{formatDate(document.created_at)}</div>
                  </div>
                  {document.notes && <p className="mt-3 whitespace-pre-wrap text-sm text-secondary">{document.notes}</p>}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <ConfirmModal
        open={open && Boolean(duplicate)}
        onClose={() => setDuplicate(null)}
        onConfirm={() => { setDuplicate(null); if (duplicate) void handleUpload(undefined, duplicate); }}
        title="Upload another copy?"
        message={`A document named ${duplicate?.name} with the same size may already be saved. Check it before adding another copy.`}
        confirmLabel="Upload another copy"
        variant="warning"
      />
      <ConfirmModal
        open={open && Boolean(documentToDelete)}
        onClose={() => { if (!deletingId) setDocumentToDelete(null); }}
        onConfirm={() => void handleDelete()}
        title="Remove document"
        message={`Remove ${documentToDelete?.filename || 'this document'} from the customer record? The file will remain in storage and this record will be hidden.`}
        confirmLabel="Remove document"
        variant="danger"
        loading={Boolean(deletingId)}
      />
    </div>
  );
}
