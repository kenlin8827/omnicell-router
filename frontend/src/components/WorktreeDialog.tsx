import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Eraser,
  FolderPlus,
  GitBranch,
  Lock,
  LockOpen,
  Plus,
  Trash2,
} from 'lucide-react';
import { Dialog } from './Dialog';
import { Combobox, type ComboboxOption } from './Combobox';
import { SegGroup } from './SegGroup';
import { api, type ProjectBranchItem, type ProjectItem, type WorktreeItem } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from './ToastProvider';
import { useConfirm } from './ConfirmProvider';

export interface WorktreeDialogProps {
  open: boolean;
  project: ProjectItem;
  /** Workspace path currently selected in the footer combo — rendered as the active row. */
  selectedPath: string;
  onClose: () => void;
  /** Any list-changing operation, with the fresh listing (the picker re-renders from it). */
  onMutated: (worktrees: WorktreeItem[]) => void;
  /** A new worktree was created — the caller selects it. */
  onCreated: (path: string) => void;
}

/** Same location, allowing for separator/case drift between git and request spellings. */
export function looseSamePath(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  const na = norm(a);
  const nb = norm(b);
  const windowsStyle = /^[A-Za-z]:[\\/]/.test(a) || /^[A-Za-z]:[\\/]/.test(b) || a.startsWith('\\\\') || b.startsWith('\\\\');
  return windowsStyle ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/** Split an absolute path into its parent directory (no trailing separator) and last segment. */
function splitPath(p: string): { dir: string; base: string; sep: string } {
  const norm = p.replace(/[\\/]+$/, '') || p;
  const sep = norm.includes('\\') ? '\\' : '/';
  const idx = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  if (idx <= 0) return { dir: norm.slice(0, idx + 1), base: norm.slice(idx + 1), sep };
  return { dir: norm.slice(0, idx), base: norm.slice(idx + 1), sep };
}

/** Branch → a path segment that git and the OS both accept. */
function branchSegment(branch: string): string {
  return branch.trim().replace(/[\\/:*?"<>|\s]+/g, '-');
}

export const WorktreeDialog: React.FC<WorktreeDialogProps> = ({
  open,
  project,
  selectedPath,
  onClose,
  onMutated,
  onCreated,
}) => {
  const { t } = useI18n();
  const toast = useToast();
  const confirm = useConfirm();

  const [loading, setLoading] = useState(false);
  const [isGitRepo, setIsGitRepo] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [root, setRoot] = useState('');
  const [worktrees, setWorktrees] = useState<WorktreeItem[]>([]);
  const [branches, setBranches] = useState<ProjectBranchItem[]>([]);
  const [rowBusy, setRowBusy] = useState<string | null>(null);

  // Create form
  const [isAdding, setIsAdding] = useState(false);
  const [mode, setMode] = useState<'existing' | 'new'>('new');
  const [existingBranch, setExistingBranch] = useState('');
  const [newBranchName, setNewBranchName] = useState('');
  const [baseRef, setBaseRef] = useState('');
  const [wtPath, setWtPath] = useState('');
  const [pathTouched, setPathTouched] = useState(false);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [wt, br] = await Promise.all([
        api.listWorktrees(project.id),
        api.listProjectBranches(project.id).catch(() => null),
      ]);
      setIsGitRepo(wt.isGitRepo);
      setLoadError(wt.error ?? null);
      setRoot(wt.root ?? project.path);
      setWorktrees(wt.worktrees);
      if (br) setBranches(br.branches);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [project.id, project.path, toast]);

  useEffect(() => {
    if (!open) return;
    setIsAdding(false);
    setFormError(null);
    setPathTouched(false);
    setExistingBranch('');
    setNewBranchName('');
    setWtPath('');
    void load();
  }, [open, load]);

  // A stable default base ref: the checked-out branch, else the first one.
  useEffect(() => {
    if (baseRef) return;
    const current = branches.find((b) => b.current)?.name ?? branches[0]?.name;
    if (current) setBaseRef(current);
  }, [branches, baseRef]);

  /** Linked rows the picker offers: everything except the checkout that IS the project path. */
  const linked = useMemo(
    () => worktrees.filter((w) => !looseSamePath(w.path, project.path)),
    [worktrees, project.path]
  );

  const branchOptions: ComboboxOption[] = useMemo(
    () =>
      branches.map((b) => ({
        value: b.name,
        label: b.name,
        ...(b.current ? { meta: t('worktrees.current') } : {}),
      })),
    [branches, t]
  );

  // Path default: a sibling of the repository root, `<root>-<branch>`. Recomputed until the
  // operator edits the field themselves.
  const derivedBranch = mode === 'existing' ? existingBranch : newBranchName;
  useEffect(() => {
    if (!isAdding || pathTouched) return;
    const { dir, base, sep } = splitPath(root || project.path);
    const stem = derivedBranch.trim();
    const dirPart = dir.endsWith('/') || dir.endsWith('\\') ? dir : `${dir}${sep}`;
    setWtPath(`${dirPart}${base}${stem ? `-${branchSegment(stem)}` : ''}`);
  }, [isAdding, pathTouched, derivedBranch, root, project.path]);

  const openAddForm = (): void => {
    setIsAdding(true);
    setFormError(null);
    setPathTouched(false);
    setExistingBranch('');
    setNewBranchName('');
    // mode stays where the operator left it
  };

  const handleCreate = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const branch = mode === 'existing' ? existingBranch : newBranchName.trim();
    if (!branch || !wtPath.trim()) {
      setFormError(t('common.requiredFields'));
      return;
    }
    setFormBusy(true);
    setFormError(null);
    try {
      const before = new Set(worktrees.map((w) => w.path));
      const list = await api.createWorktree(project.id, {
        path: wtPath.trim(),
        branch,
        createBranch: mode === 'new',
        baseRef: mode === 'new' ? baseRef || undefined : undefined,
      });
      setWorktrees(list);
      onMutated(list);
      const created = list.find((w) => !before.has(w.path));
      if (created) onCreated(created.path);
      toast.success(t('worktrees.created'));
      setIsAdding(false);
      setPathTouched(false);
      setExistingBranch('');
      setNewBranchName('');
      setWtPath('');
      // A new branch now exists; refresh the branch list so the next create can reuse it.
      void api
        .listProjectBranches(project.id)
        .then((r) => setBranches(r.branches))
        .catch(() => undefined);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormBusy(false);
    }
  };

  const removeEntry = async (entry: WorktreeItem, force: boolean): Promise<void> => {
    setRowBusy(entry.path);
    try {
      const list = await api.removeWorktree(project.id, { path: entry.path, force });
      setWorktrees(list);
      onMutated(list);
      toast.success(t('worktrees.removed'));
    } catch (err) {
      const code = (err as Error & { code?: string }).code;
      if (code === 'dirty' && !force) {
        setRowBusy(null);
        const ok = await confirm({
          title: t('worktrees.remove'),
          description: t('worktrees.forceRemoveConfirm', { name: entry.name }),
          confirmLabel: t('worktrees.remove'),
          danger: true,
        });
        if (ok) await removeEntry(entry, true);
        return;
      }
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRowBusy(null);
    }
  };

  const handleDelete = async (entry: WorktreeItem): Promise<void> => {
    const ok = await confirm({
      title: t('worktrees.remove'),
      description: t('worktrees.removeConfirm', { name: entry.name }),
      confirmLabel: t('worktrees.remove'),
      danger: true,
    });
    if (ok) await removeEntry(entry, false);
  };

  const toggleLock = async (entry: WorktreeItem): Promise<void> => {
    setRowBusy(entry.path);
    try {
      const list = await api.setWorktreeLock(project.id, { path: entry.path, locked: !entry.locked });
      setWorktrees(list);
      onMutated(list);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRowBusy(null);
    }
  };

  const handlePrune = async (): Promise<void> => {
    try {
      const list = await api.pruneWorktrees(project.id);
      setWorktrees(list);
      onMutated(list);
      toast.success(t('worktrees.pruned'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  if (!open) return null;

  const hasPrunable = linked.some((w) => w.prunable);

  return (
    <Dialog
      title={t('worktrees.title')}
      subtitle={
        <>
          <span>{t('worktrees.subtitle')}</span>
          <span style={{ fontFamily: 'var(--font-mono)' }}>{project.name} — {project.path}</span>
        </>
      }
      onClose={onClose}
      closeLabel={t('combobox.close')}
      width={660}
      footerLeft={
        hasPrunable ? (
          <button className="btn btn-sm" onClick={() => void handlePrune()} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Eraser size={13} aria-hidden />
            <span>{t('worktrees.prune')}</span>
          </button>
        ) : undefined
      }
      footerRight={
        <button className="btn btn-sm" onClick={onClose}>
          {t('combobox.close')}
        </button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', paddingBottom: '6px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--font-semibold)', color: 'var(--text-main)' }}>
            {t('worktrees.title')} ({linked.length})
          </span>
          {!isAdding && isGitRepo && (
            <button
              className="btn btn-sm btn-primary"
              onClick={openAddForm}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            >
              <Plus size={13} aria-hidden />
              <span>{t('worktrees.create')}</span>
            </button>
          )}
        </div>

        {!isGitRepo && !loading ? (
          <div
            style={{
              padding: '18px',
              textAlign: 'center',
              color: 'var(--text-dim)',
              fontSize: 'var(--text-sm)',
              border: '1px dashed var(--card-border)',
              borderRadius: '8px',
            }}
          >
            {loadError || t('worktrees.noGit')}
          </div>
        ) : (
          <>
            {isAdding && (
              <form
                onSubmit={(e) => void handleCreate(e)}
                style={{
                  padding: '14px',
                  borderRadius: '8px',
                  border: '1px solid var(--card-border)',
                  background: 'var(--surface-hover)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '12px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-md)', fontWeight: 'var(--font-semibold)' }}>
                  <FolderPlus size={14} color="var(--accent)" />
                  <span>{t('worktrees.create')}</span>
                </div>

                {formError && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '6px 10px',
                      borderRadius: '6px',
                      background: 'color-mix(in srgb, var(--accent-rose) 10%, transparent)',
                      color: 'var(--accent-rose)',
                      fontSize: 'var(--text-sm)',
                    }}
                  >
                    <AlertCircle size={13} style={{ flexShrink: 0 }} />
                    <span>{formError}</span>
                  </div>
                )}

                <SegGroup
                  value={mode}
                  onChange={(v) => setMode(v === 'existing' ? 'existing' : 'new')}
                  size="sm"
                  options={[
                    { value: 'new', label: t('worktrees.newBranch') },
                    { value: 'existing', label: t('worktrees.existingBranch') },
                  ]}
                />

                {mode === 'existing' ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('worktrees.branch')} *</label>
                    <Combobox
                      value={existingBranch}
                      onChange={setExistingBranch}
                      options={branchOptions}
                      placeholder={t('worktrees.branchPlaceholder')}
                      panelMinWidth={240}
                    />
                  </div>
                ) : (
                  <>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('worktrees.branchName')} *</label>
                      <input
                        type="text"
                        className="input"
                        value={newBranchName}
                        onChange={(e) => setNewBranchName(e.target.value)}
                        placeholder={t('worktrees.branchNamePlaceholder')}
                        disabled={formBusy}
                        style={{ fontSize: 'var(--text-sm)', padding: '6px 10px', fontFamily: 'var(--font-mono)' }}
                      />
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('worktrees.baseBranch')}</label>
                      <Combobox
                        value={baseRef}
                        onChange={setBaseRef}
                        options={branchOptions}
                        placeholder={t('worktrees.branchPlaceholder')}
                        panelMinWidth={240}
                      />
                    </div>
                  </>
                )}

                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('worktrees.path')} *</label>
                  <input
                    type="text"
                    className="input"
                    value={wtPath}
                    onChange={(e) => {
                      setWtPath(e.target.value);
                      setPathTouched(true);
                    }}
                    disabled={formBusy}
                    style={{ fontSize: 'var(--text-sm)', padding: '6px 10px', fontFamily: 'var(--font-mono)' }}
                  />
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('worktrees.pathHelp')}</span>
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setIsAdding(false);
                      setFormError(null);
                    }}
                    disabled={formBusy}
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="submit"
                    className="btn btn-sm btn-primary"
                    disabled={formBusy || !(mode === 'existing' ? existingBranch : newBranchName.trim()) || !wtPath.trim()}
                  >
                    {formBusy ? t('projects.validating') : t('projects.save')}
                  </button>
                </div>
              </form>
            )}

            {loading && linked.length === 0 ? (
              <div style={{ padding: '24px', textAlign: 'center', color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>
                {t('common.loading')}
              </div>
            ) : linked.length === 0 ? (
              <div
                style={{
                  padding: '24px',
                  textAlign: 'center',
                  color: 'var(--text-dim)',
                  fontSize: 'var(--text-sm)',
                  border: '1px dashed var(--card-border)',
                  borderRadius: '8px',
                }}
              >
                {t('worktrees.noLinked')}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '2px 2px 6px 2px' }}>
                {linked.map((w) => {
                  const isSelected = looseSamePath(w.path, selectedPath);
                  const busy = rowBusy === w.path;
                  return (
                    <div
                      key={w.path}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '11px 14px',
                        borderRadius: '8px',
                        border: `1px solid ${isSelected ? 'var(--accent)' : 'var(--card-border)'}`,
                        background: isSelected ? 'var(--surface-hover)' : 'var(--card-bg)',
                        gap: 12,
                        boxSizing: 'border-box',
                        opacity: busy ? 0.6 : 1,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                        <GitBranch size={18} color={isSelected ? 'var(--accent)' : 'var(--text-dim)'} style={{ flexShrink: 0 }} />
                        <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, gap: 2 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--font-semibold)', color: 'var(--text-main)' }}>
                              {w.name}
                            </span>
                            <span className="chip" style={{ fontSize: 'var(--text-2xs)', padding: '1px 6px', fontFamily: 'var(--font-mono)' }}>
                              {w.branch ?? t('worktrees.detached')}
                            </span>
                            {w.locked && (
                              <span className="chip" style={{ fontSize: 'var(--text-2xs)', padding: '1px 6px', color: 'var(--text-dim)' }}>
                                {t('worktrees.locked')}
                              </span>
                            )}
                            {w.prunable && (
                              <span
                                className="chip"
                                style={{ fontSize: 'var(--text-2xs)', padding: '1px 6px', color: 'var(--accent-rose)', borderColor: 'var(--accent-rose)' }}
                              >
                                {t('worktrees.prunable')}
                              </span>
                            )}
                          </div>
                          <span
                            style={{
                              fontSize: 'var(--text-xs)',
                              color: 'var(--text-dim)',
                              fontFamily: 'var(--font-mono)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={w.path}
                          >
                            {w.path}
                          </span>
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        <button
                          className="btn btn-sm btn-ghost"
                          onClick={() => void toggleLock(w)}
                          disabled={busy}
                          title={w.locked ? t('worktrees.unlock') : t('worktrees.lock')}
                          aria-label={w.locked ? t('worktrees.unlock') : t('worktrees.lock')}
                          style={{ padding: '4px', color: 'var(--text-dim)' }}
                        >
                          {w.locked ? <LockOpen size={13} /> : <Lock size={13} />}
                        </button>
                        <button
                          className="btn btn-sm btn-ghost"
                          onClick={() => void handleDelete(w)}
                          disabled={busy}
                          title={t('worktrees.remove')}
                          aria-label={t('worktrees.remove')}
                          style={{ padding: '4px', color: 'var(--text-dim)' }}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
};
