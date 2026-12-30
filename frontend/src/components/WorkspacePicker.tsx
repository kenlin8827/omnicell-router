import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FolderRoot, GitBranch } from 'lucide-react';
import { Combobox, type ComboboxOption } from './Combobox';
import { ProjectPicker } from './ProjectPicker';
import { WorktreeDialog, looseSamePath } from './WorktreeDialog';
import { api, type ProjectItem, type WorktreeItem } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { ICON_SIZE } from '../lib/icon-size';

export interface WorkspaceSelection {
  projectId: string;
  /** Absolute handoff directory; '' means "the selected project's main space". */
  workspacePath: string;
}

export interface WorkspacePickerProps {
  projects: ProjectItem[];
  projectId: string;
  workspacePath: string;
  /** Project axis and workspace axis in ONE update — the parent stores both. */
  onChange: (next: WorkspaceSelection) => void;
  onProjectsChange?: (projects: ProjectItem[], activeId: string | null) => void;
  /** Project combo placeholder (the workspace combo has its own). */
  placeholder?: string;
  buttonHeight?: number;
}

/**
 * Project + workspace in one row: the project combo decides WHICH repository, the
 * workspace combo picks a checkout inside it — the main space (the project's own
 * path) or a linked `git worktree`. Worktrees are derived live from the backend,
 * never stored; a non-git project hides the workspace axis entirely and the
 * selection stays the project path, exactly as before this component existed.
 */
export const WorkspacePicker: React.FC<WorkspacePickerProps> = ({
  projects,
  projectId,
  workspacePath,
  onChange,
  onProjectsChange,
  placeholder,
  buttonHeight,
}) => {
  const { t } = useI18n();
  const [dialogOpen, setDialogOpen] = useState(false);
  // The worktree listing tagged with the project it belongs to. `null`, or a listing for
  // ANOTHER project, means "not known yet": the axis renders optimistically with the
  // main-space row and worktrees are appended when the fetch lands — waiting for it hid
  // the combo and popped it in. Reconciliation must likewise wait for a listing that
  // belongs to this project (before it lands a selected worktree would look deleted —
  // reopen of the dialog is the common case).
  const [listing, setListing] = useState<{
    projectId: string;
    isGitRepo: boolean;
    worktrees: WorktreeItem[];
  } | null>(null);

  const project = useMemo(() => projects.find((p) => p.id === projectId) ?? null, [projects, projectId]);

  // Parents pass inline callbacks, so hold the latest in a ref — effects and async handlers must
  // not capture a stale one and neither should a changing identity re-trigger them.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const load = useCallback(async () => {
    if (!project) {
      setListing(null);
      return;
    }
    try {
      const data = await api.listWorktrees(project.id);
      setListing({
        projectId: project.id,
        isGitRepo: data.isGitRepo,
        worktrees: data.worktrees.filter((w) => !looseSamePath(w.path, project.path)),
      });
    } catch {
      // The main space stays selectable; only the worktree extension is missing.
      setListing({ projectId: project.id, isGitRepo: false, worktrees: [] });
    }
  }, [project]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadedFor = listing?.projectId ?? null;
  const isGitRepo = project && listing?.projectId === project.id ? listing.isGitRepo : null;
  const worktrees = useMemo(
    () => (project && listing?.projectId === project.id ? listing.worktrees : []),
    [project, listing]
  );

  const options: ComboboxOption[] = useMemo(() => {
    if (!project) return [];
    // The path is the row's `sublabel` (never `meta`): the panel rows show it inline
    // on that second line, so they carry no hover bubble — `tip` would equal the
    // sublabel and Combobox would collapse the row to one line with the path on the
    // hover tip. The closed trigger's path bubble comes from the wrapper's `data-tip`
    // (`selectedValue`), which the open panel suppresses.
    // Every row leads with a glyph so the trigger (which re-renders the selected row's
    // icon) also says whether the handoff lands in the project's own checkout or a
    // linked worktree: FolderRoot = main space, GitBranch = worktree (the same glyph
    // WorktreeDialog stamps on its rows, so the two surfaces read as one vocabulary).
    const rows: ComboboxOption[] = [
      {
        value: project.path,
        label: t('worktrees.main'),
        sublabel: project.path,
        icon: <FolderRoot size={ICON_SIZE['sm']} color="var(--text-dim)" style={{ flexShrink: 0 }} />,
      },
    ];
    for (const w of worktrees) {
      rows.push({
        value: w.path,
        label: w.name,
        sublabel: `${w.branch ?? t('worktrees.detached')} · ${w.path}`,
        icon: <GitBranch size={ICON_SIZE['sm']} color="var(--text-dim)" style={{ flexShrink: 0 }} />,
        ...(w.locked ? { badge: t('worktrees.locked') } : {}),
      });
    }
    return rows;
  }, [project, worktrees, t]);

  const selectedValue = options.some((o) => o.value === workspacePath)
    ? workspacePath
    : (project?.path ?? '');
  // The axis renders while the project is not CONFIRMED non-git (unknown = listing in
  // flight, main space already selectable); its presence decides whether the project
  // combo is CAPPED (below) or may fill the row alone.
  const hasWorkspaceAxis = !!project && isGitRepo !== false;

  // A selected worktree that vanished (deleted here, or by git behind our back) falls back to the
  // main space. Only against a listing loaded FOR THIS project — see `loadedFor`.
  useEffect(() => {
    if (!project || !workspacePath) return;
    if (loadedFor !== project.id) return;
    if (options.some((o) => o.value === workspacePath)) return;
    onChangeRef.current({ projectId: project.id, workspacePath: project.path });
  }, [project, workspacePath, loadedFor, options]);

  const emit = (nextProjectId: string, nextPath: string): void => {
    onChangeRef.current({ projectId: nextProjectId, workspacePath: nextPath });
  };

  const handleMutated = (list: WorktreeItem[]): void => {
    if (!project) return;
    setListing({
      projectId: project.id,
      isGitRepo: true,
      worktrees: list.filter((w) => !looseSamePath(w.path, project.path)),
    });
  };

  return (
    <>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', minWidth: 0 }}>
        <ProjectPicker
          projects={projects}
          value={projectId}
          onChange={(id) => emit(id, projects.find((p) => p.id === id)?.path ?? '')}
          onProjectsChange={onProjectsChange}
          placeholder={placeholder}
          buttonHeight={buttonHeight}
          // With the workspace axis visible the pair shares the row 3:2 — the project
          // unit (input + gap + manage button) leads, the workspace axis follows, and
          // both scale with the row (handoff footer slot, harness 460px row, narrow
          // drawers) instead of one axis pinning the other: project names run longer
          // than the axis's "main space" label. The max 360 / 240 are the SAME 3:2, so
          // they clamp together and never leave dead width; the workspace axis's 120
          // floor is the only hard stop. Left uncapped the project swallowed every
          // spare pixel (a 266px-wide input around a 15-character name while the
          // workspace sat on its floor); capped at 200 it truncated project names while
          // the workspace took the slack. Without the axis the combo still fills the
          // row alone, so the cap would only open a hole.
          rootStyle={{ flex: '3 1 0', minWidth: 0, ...(hasWorkspaceAxis ? { maxWidth: 360 } : {}) }}
          comboboxContainerStyle={{ flex: 1, minWidth: 0 }}
        />
        {hasWorkspaceAxis && (
          <>
            {/* Takes 2 shares of the 3:2 row (max 240 — clamps with the project unit's
                360, so the pair never leaves dead width) and gives width up last: the
                120 floor is where a long worktree name starts truncating, and the
                wrapper's tooltip then carries the full absolute path, which is the fact
                the session lands in. The trigger itself carries no tip, so the closest
                `[data-tip]` ancestor is this wrapper (instant themed bubble, unlike the
                OS-delayed native title). */}
            <div style={{ flex: '2 1 0', minWidth: 120, maxWidth: 240 }} data-tip={selectedValue || undefined}>
              <Combobox
                value={selectedValue}
                onChange={(v) => emit(projectId, v)}
                options={options}
                placeholder={t('worktrees.selectPlaceholder')}
                panelMinWidth={320}
              />
            </div>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setDialogOpen(true)}
              data-tip={t('worktrees.manage')}
              aria-label={t('worktrees.manage')}
              style={{ ...(buttonHeight ? { height: buttonHeight } : {}), flexShrink: 0, display: 'inline-flex', alignItems: 'center' }}
            >
              <GitBranch size={ICON_SIZE['sm']} />
            </button>
          </>
        )}
      </div>
      {project && (
        <WorktreeDialog
          open={dialogOpen}
          project={project}
          selectedPath={selectedValue}
          onClose={() => setDialogOpen(false)}
          onMutated={handleMutated}
          onCreated={(path) => emit(projectId, path)}
        />
      )}
    </>
  );
};
