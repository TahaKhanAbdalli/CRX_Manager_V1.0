/**
 * CropPrograms.tsx — Reusable crop program templates
 * GAP FIX #19: Crop Program Templates
 *
 * Admins maintain templates of products and rates. Office staff can apply
 * templates to fill sections and items on a quote.
 *
 * Stored in app_settings as JSON (no new table needed).
 */
import { useEffect, useState , useCallback, useRef } from 'react';
import { Plus, Copy, Pencil, Trash2, Sprout, Save, ChevronDown, ChevronUp } from 'lucide-react';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Input from '../components/ui/Input';
import Dropdown from '../components/ui/Dropdown';
import CropProgramSectionsEditor from '../components/crop-programs/CropProgramSectionsEditor';
import { compareProgramsForList, duplicateSectionName, unsavedRowSection, emptyProgramSection, programItems, programSections, type ProgramFormSection } from '../lib/cropProgramSections';
import Modal from '../components/ui/Modal';
import UnsavedChangesModal from '../components/ui/UnsavedChangesModal';
import Badge from '../components/ui/Badge';
import SplitHeading from '../components/ui/SplitHeading';
import { useToast } from '../components/ui/Toast';
import { useAuth } from '../contexts/AuthContext';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import { supabase, checkMutationResult } from '../lib/db';
import { runCriticalAction } from '../lib/criticalAction';
import { Sentry } from '../lib/sentry';
import { logActivity } from '../lib/activityLogger';
import HelpTip from '../components/ui/HelpTip';
import { LoadFailedState } from '../components/ui/EmptyState';
import { computeSeason } from '../utils/season';
import { firstItemMissingRate, type ProgramItem } from '../lib/cropProgramHelpers';
import type { UnitConversion } from '../types';

interface CropProgram {
  id: string;
  name: string;
  description: string;
  crop_type: string;
  season: string;
  is_active: boolean;
  items: ProgramItem[];
  created_at: string;
  updated_at?: string; // missing on some older saved programs
}

const CROP_TYPES = ['Corn', 'Soybeans', 'Wheat', 'Cotton', 'Hay/Forage', 'Other'];
function getSeasonChoices(): string[] {
  // Season year = crop year ending Sep 30. Uses centralized computeSeason().
  const base = computeSeason();
  return [String(base - 1), String(base), String(base + 1)];
}
const SEASONS = getSeasonChoices();

export default function CropPrograms() {
  const { profile, role } = useAuth();
  const { toast } = useToast();
  const [programs, setPrograms] = useState<CropProgram[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingProgram, setEditingProgram] = useState<CropProgram | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);
  const [unitConversions, setUnitConversions] = useState<UnitConversion[]>([]);

  useEffect(() => {
    supabase.from('unit_conversions').select('*').order('unit').then(({ data, error }) => {
      if (error) { Sentry.captureException(error, { tags: { source: 'fetch', action: 'load_unit_conversions' } }); return; }
      setUnitConversions((data || []) as UnitConversion[]);
    });
  }, []);

  // Form state
  const [formName, setFormName] = useState('');
  const [formDesc, setFormDesc] = useState('');
  const [formCrop, setFormCrop] = useState('Corn');
  const [formSeason, setFormSeason] = useState(SEASONS[1]);
  const [formSections, setFormSections] = useState<ProgramFormSection[]>([]);
  // The form as it was opened. Every product edit makes a new sections array, so the same array means no edit.
  const [opened, setOpened] = useState<unknown[]>([]);
  const productsUntouched = editingProgram !== null && opened.includes(formSections);
  const isDirty = modalOpen && [formName, formDesc, formCrop, formSeason, formSections].some((value, i) => value !== opened[i]);
  const blocker = useUnsavedChanges(isDirty);
  const [saving, setSaving] = useState(false);
  const [formSaving, setFormSaving] = useState(false);
  const savingRef = useRef(false);
  const writeBusy = saving || formSaving;

  const isAdmin = role === 'admin';
  useEffect(() => {
    if (isAdmin) return;
    setModalOpen(false);
    setDeleteConfirm(null);
  }, [isAdmin]);

  // Only the newest read may change the list or its error state: saving rewrites the whole
  // list, so a slow older read must never replace a newer one.
  const loadSeqRef = useRef(0);
  // The setting's updated_at as last loaded or saved by this tab; a save only wins if it still matches.
  const loadedStampRef = useRef<string | null>(null);
  const fetchPrograms = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const { data, error } = await supabase
      .from('app_settings')
      .select('*')
      .eq('setting_key', 'crop_programs')
      .maybeSingle();
    if (seq !== loadSeqRef.current) return;
    if (!error) loadedStampRef.current = data?.updated_at ?? null;

    if (error) {
      Sentry.captureException(error);
      toast('error', 'Failed to load crop programs.');
      setLoadError(true);
      setLoading(false);
      return;
    }

    if (data?.setting_value) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.setting_value);
      } catch {
        parsed = undefined;
      }
      // Unreadable saved programs must not look like an empty list: a save would overwrite them.
      if (!Array.isArray(parsed)) {
        Sentry.captureException(new Error('crop_programs setting is not a JSON array'));
        toast('error', 'Failed to load crop programs.');
        setLoadError(true);
        setLoading(false);
        return;
      }
      setPrograms(parsed as CropProgram[]);
    }
    setLoadError(false);
    setLoading(false);
  }, [toast]);

  useEffect(() => {
    fetchPrograms();
  }, [fetchPrograms]);

  const retryPrograms = () => {
    setLoading(true);
    void fetchPrograms();
  };

  const savePrograms = async (updated: CropProgram[]) => {
    if (!isAdmin) throw new Error('Administrator access is required to change crop programs');
    if (savingRef.current) throw new Error('A crop program change is already saving');
    savingRef.current = true;
    setSaving(true);
    try {
      const value = JSON.stringify(updated);
      const stamp = loadedStampRef.current;

      if (stamp) {
        // Always differs from the loaded stamp, so a same-millisecond save still moves it.
        const nextStamp = new Date(Math.max(Date.now(), Date.parse(stamp) + 1)).toISOString();
        // Only replace the list this tab loaded; 0 rows means another admin saved since.
        const updateResult = await supabase
          .from('app_settings')
          .update({ setting_value: value, updated_by: profile?.id, updated_at: nextStamp })
          .eq('setting_key', 'crop_programs')
          .eq('updated_at', stamp)
          .select();
        if (!updateResult.error && updateResult.data?.length === 0) {
          throw new Error('Crop programs were changed by someone else. Reload the page, then redo your change.');
        }
        checkMutationResult(updateResult, 'Update crop programs setting');
        loadedStampRef.current = updateResult.data?.[0]?.updated_at ?? null;
      } else {
        const insertResult = await supabase.from('app_settings').insert({
          setting_key: 'crop_programs',
          setting_value: value,
          updated_by: profile?.id,
        }).select();
        checkMutationResult(insertResult, 'Create crop programs setting');
        loadedStampRef.current = insertResult.data?.[0]?.updated_at ?? null;
      }
      setPrograms(updated);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const openForm = (prog: CropProgram | null, start: Pick<CropProgram, 'name' | 'description' | 'crop_type' | 'season'>, sections: ProgramFormSection[]) => {
    setOpened([start.name, start.description, start.crop_type, start.season, sections]);
    setEditingProgram(prog);
    setFormName(start.name);
    setFormDesc(start.description);
    setFormCrop(start.crop_type);
    setFormSeason(start.season);
    setFormSections(sections);
    setModalOpen(true);
  };
  const openNew = () => openForm(null, { name: '', description: '', crop_type: 'Corn', season: SEASONS[1] }, [emptyProgramSection()]);
  const openEdit = (prog: CropProgram) => openForm(prog, prog, programSections(prog.items));

  const handleDuplicate = async (prog: CropProgram) => {
    const dup: CropProgram = {
      ...prog,
      id: crypto.randomUUID(),
      name: `${prog.name} (Copy)`,
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      items: prog.items.map((item) => ({ ...item })),
    };
    await runCriticalAction({
      action: () => savePrograms([...programs, dup]),
      toast,
      successMessage: `Program duplicated as "${dup.name}"`,
      sentryTag: 'duplicate_crop_program',
    });
  };

  const handleDelete = async (progId: string) => {
    const updated = programs.filter((p) => p.id !== progId);
    await runCriticalAction({
      action: () => savePrograms(updated),
      toast,
      successMessage: 'Program deleted',
      sentryTag: 'delete_crop_program',
      onSuccess: () => setDeleteConfirm(null),
    });
  };

  const handleSave = async () => {
    if (!formName.trim()) {
      toast('error', 'Program name is required');
      return;
    }
    const formItems: ProgramItem[] = programItems(formSections);
    if (formItems.filter((i) => i.product_id).length === 0) {
      toast('error', 'Add at least one product');
      return;
    }
    // One unnamed pass still saves (older programs have one; a quote loads it as "Program pass"); two would merge.
    const unnamed = formSections.filter((s) => !s.name.trim() && s.items.some((i) => i.product_id));
    if (!productsUntouched && unnamed.length > 1) {
      toast('error', 'Two sections have no name. Name them so they stay separate passes.');
      return;
    }
    const twice = duplicateSectionName(formSections);
    if (!productsUntouched && twice) {
      toast('error', `Two sections are named "${twice}". Give each section its own name, or put the products in one section.`);
      return;
    }

    const unsaved = unsavedRowSection(formSections);
    if (unsaved) {
      toast('error', `A row in "${unsaved}" has a rate or staff note but no product. Choose its product or remove the row.`);
      return;
    }

    const missing = firstItemMissingRate(formItems);
    if (missing >= 0) {
      toast('error', `Enter a rate and unit for ${formItems[missing].product_name || `item ${missing + 1}`}`);
      return;
    }

    const now = new Date().toISOString();
    // An older program can hold mixed-up sections; unless its products were edited, they save as stored.
    const cleanItems = productsUntouched ? editingProgram.items : formItems.filter((i) => i.product_id);

    await runCriticalAction({
      action: async () => {
        if (editingProgram) {
          const updated = programs.map((p) =>
            p.id === editingProgram.id
              ? { ...p, name: formName, description: formDesc, crop_type: formCrop, season: formSeason, items: cleanItems, updated_at: now }
              : p
          );
          await savePrograms(updated);
          if (profile) {
            await logActivity({ event: 'program_updated', description: `Crop program "${formName}" updated`, performedBy: profile.id, entityType: 'setting', entityId: editingProgram.id });
          }
        } else {
          const newProg: CropProgram = {
            id: crypto.randomUUID(),
            name: formName,
            description: formDesc,
            crop_type: formCrop,
            season: formSeason,
            is_active: true,
            items: cleanItems,
            created_at: now,
            updated_at: now,
          };
          await savePrograms([...programs, newProg]);
          if (profile) {
            await logActivity({ event: 'program_created', description: `Crop program "${formName}" created with ${cleanItems.length} products`, performedBy: profile.id, entityType: 'setting', entityId: newProg.id });
          }
        }
      },
      toast,
      setLoading: setFormSaving,
      successMessage: editingProgram ? 'Program updated' : 'Program created',
      sentryTag: editingProgram ? 'update_crop_program' : 'create_crop_program',
      onSuccess: () => {
        setModalOpen(false);
      },
    });
  };

  const toggleActive = async (progId: string) => {
    const updated = programs.map((p) =>
      p.id === progId ? { ...p, is_active: !p.is_active, updated_at: new Date().toISOString() } : p
    );
    await runCriticalAction({
      action: () => savePrograms(updated),
      toast,
      sentryTag: 'toggle_crop_program',
    });
  };

  const filtered = programs.sort(compareProgramsForList);

  if (loading) {
    return (
      <div className="space-y-4">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="h-24 bg-gray-100 rounded-xl animate-pulse" />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1">
          <SplitHeading title="Crop" accent="Programs" />
          <HelpTip text="Build reusable programs for jobs and quotes. On a job, choose Load Program. On a quote, choose the customer first. Then choose Add a crop program and review the sections and prices. Add the products and save. If a product is missing or inactive, an admin can edit the program and choose the product again." />
        </span>
        {/* Saving rewrites the whole program list, so it must never start from a list that failed to load.
            (Until a read finishes, the page renders only the loading skeleton above, so no save can start early.) */}
        {isAdmin && !loadError && !modalOpen && (
          <Button icon={<Plus className="w-4 h-4" />} onClick={openNew} disabled={writeBusy}>
            New Program
          </Button>
        )}
      </div>

      {isAdmin && modalOpen ? (
        // A full-width panel, not a dialog: the product picker opens over it without stacking two dialogs.
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <h2 className="text-lg font-semibold font-heading text-nav-dark">{editingProgram ? `Edit ${editingProgram.name}` : 'New crop program'}</h2>
            <div className="phone-touch flex gap-3">
              <Button variant="ghost" onClick={() => setModalOpen(false)} disabled={writeBusy}>Cancel</Button>
              <Button icon={<Save className="w-4 h-4" />} onClick={handleSave} loading={writeBusy}>
                {editingProgram ? 'Save Changes' : 'Create Program'}
              </Button>
            </div>
          </div>
          <fieldset disabled={writeBusy} className="phone-touch space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Input label="Program Name" value={formName} onChange={(e) => setFormName(e.target.value)} placeholder="e.g. 2027 Corn Program" />
              <Input label="Description" value={formDesc} onChange={(e) => setFormDesc(e.target.value)} placeholder="Optional description" />
              <Dropdown label="Crop Type" value={formCrop} onChange={setFormCrop} options={CROP_TYPES.map((c) => ({ value: c, label: c }))} />
              <Dropdown label="Season" value={formSeason} onChange={setFormSeason} options={SEASONS.map((y) => ({ value: y, label: y }))} />
            </div>
            <div className="border-t border-gray-100 pt-4">
              <h3 className="mb-3 text-sm font-semibold text-nav-dark">Sections and products</h3>
              <CropProgramSectionsEditor sections={formSections} onChange={setFormSections} unitConversions={unitConversions} />
            </div>
          </fieldset>
        </Card>
      ) : loadError ? (
        <Card>
          <LoadFailedState onRetry={retryPrograms} />
        </Card>
      ) : filtered.length === 0 ? (
        <Card>
          <div className="text-center py-12">
            <Sprout className="w-12 h-12 text-gray-300 mx-auto mb-3" />
            <p className="text-secondary text-sm">No crop programs yet</p>
            {isAdmin && (
              <>
                <p className="text-xs text-gray-400 mt-1">
                  Create a program template to quickly fill in jobs for common crop applications
                </p>
                <Button className="mt-4" icon={<Plus className="w-4 h-4" />} onClick={openNew} disabled={writeBusy}>
                  Create First Program
                </Button>
              </>
            )}
          </div>
        </Card>
      ) : (
        <div className="space-y-3">
          {filtered.map((prog) => (
            <Card key={prog.id} className={!prog.is_active ? 'opacity-60' : ''}>
              <div className="flex items-start justify-between">
                <div
                  className="flex-1 cursor-pointer"
                  role="button"
                  tabIndex={0}
                  onClick={() => setExpandedId(expandedId === prog.id ? null : prog.id)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setExpandedId(expandedId === prog.id ? null : prog.id); } }}
                >
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-lg bg-crx-green-light flex items-center justify-center">
                      <Sprout className="w-5 h-5 text-crx-green" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="font-semibold text-nav-dark">{prog.name}</h3>
                        <Badge variant={prog.is_active ? 'success' : 'default'}>
                          {prog.is_active ? 'Active' : 'Inactive'}
                        </Badge>
                      </div>
                      <p className="text-xs text-secondary mt-0.5">
                        {prog.crop_type} &middot; {prog.season} &middot; {prog.items.length} product{prog.items.length !== 1 ? 's' : ''}
                      </p>
                      {prog.description && (
                        <p className="text-xs text-gray-400 mt-1">{prog.description}</p>
                      )}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setExpandedId(expandedId === prog.id ? null : prog.id)}
                    className="p-1.5 rounded-lg text-gray-400 hover:text-nav-dark hover:bg-gray-100 transition-colors"
                    aria-label={expandedId === prog.id ? 'Collapse program' : 'Expand program'}
                  >
                    {expandedId === prog.id ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                  </button>
                  {isAdmin && (
                    <>
                      <button
                        onClick={() => openEdit(prog)}
                        disabled={writeBusy}
                        className="p-1.5 rounded-lg text-gray-400 hover:text-crx-green hover:bg-crx-green-light transition-colors"
                        title="Edit"
                        aria-label="Edit"
                      >
                        <Pencil className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleDuplicate(prog)}
                        disabled={writeBusy}
                        className="p-1.5 rounded-lg text-gray-400 hover:text-blue-600 hover:bg-blue-50 transition-colors"
                        title="Duplicate"
                        aria-label="Duplicate"
                      >
                        <Copy className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => setDeleteConfirm(prog.id)}
                        disabled={writeBusy}
                        className="p-1.5 rounded-lg text-gray-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                        title="Delete"
                        aria-label="Delete"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Expanded product list */}
              {expandedId === prog.id && (
                <div className="mt-4 border-t border-gray-100 pt-4">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-gray-100">
                        <th className="px-3 py-2 text-left font-medium text-secondary">Section</th>
                        <th className="px-3 py-2 text-left font-medium text-secondary">Product</th>
                        <th className="px-3 py-2 text-left font-medium text-secondary">Rate</th>
                        <th className="px-3 py-2 text-left font-medium text-secondary">Notes</th>
                      </tr>
                    </thead>
                    <tbody>
                      {prog.items.map((item, idx) => (
                        <tr key={idx} className="border-b border-gray-50">
                          <td className="px-3 py-2 text-secondary">{item.section_name}</td>
                          <td className="px-3 py-2 font-medium text-nav-dark">{item.product_name}</td>
                          <td className="px-3 py-2 font-mono text-sm">
                            {item.rate} {item.rate_unit}
                          </td>
                          <td className="px-3 py-2 text-gray-400">{item.notes || '-'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {isAdmin && (
                    <div className="flex justify-end mt-3">
                      <button
                        onClick={() => toggleActive(prog.id)}
                        disabled={writeBusy}
                        className="text-xs text-secondary hover:text-crx-green underline"
                      >
                        {prog.is_active ? 'Deactivate' : 'Activate'} Program
                      </button>
                    </div>
                  )}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}

      {/* Delete confirmation */}
      <Modal open={isAdmin && !!deleteConfirm} onClose={() => { if (!writeBusy) setDeleteConfirm(null); }} title="Delete Program?">
        <p className="text-sm text-secondary">
          This will permanently delete this crop program template. This action cannot be undone.
        </p>
        <div className="flex justify-end gap-3 mt-6">
          <Button variant="ghost" onClick={() => setDeleteConfirm(null)} disabled={writeBusy}>Cancel</Button>
          <Button variant="secondary" onClick={() => deleteConfirm && handleDelete(deleteConfirm)} loading={writeBusy}>
            Delete
          </Button>
        </div>
      </Modal>

      <UnsavedChangesModal
        open={blocker.state === 'blocked'}
        onStay={() => blocker.reset?.()}
        onLeave={() => blocker.proceed?.()}
      />
    </div>
  );
}
