import React, { useMemo, useState } from 'react';
import { FolderCog, Plus } from 'lucide-react';
import type { ProjectItem } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { Combobox, type ComboboxOption } from './Combobox';
import { InfoTip } from './InfoTip';
import { ProjectsDialog } from './ProjectsDialog';
import { ICON_SIZE } from '../lib/icon-size';

export interface ProjectPickerProps {
  projects: ProjectItem[];
  value: string;
  onChange: (projectId: string) => void;
  /** Called when projects are added, deleted, or active project changes via the built-in dialog. */
  onProjectsChange?: (projects: ProjectItem[], activeId: string | null) => void;
  /** Optional external manage handler; when provided, skips rendering an internal ProjectsDialog. */
  onManage?: () => void;
  placeholder?: string;
  /** Show text label next to the manage icon button (e.g. in page toolbars). */
  showManageLabel?: boolean;
  comboboxContainerStyle?: React.CSSProperties;
  /** Outer row style — lets a composing picker (WorkspacePicker) make this one share a flex row. */
  rootStyle?: React.CSSProperties;
  buttonHeight?: number;
}

/** Keep current selection if it still exists; otherwise fall back to activeId or the first project. */
export function reconcileProjectSelection(
  currentId: string | null | undefined,
  projects: ProjectItem[],
  activeId: string | null
): string {
  if (currentId && projects.some((p) => p.id === currentId)) {
    return currentId;
  }
  return activeId ?? projects[0]?.id ?? '';
}

export const ProjectPicker: React.FC<ProjectPickerProps> = ({
  projects,
  value,
  onChange,
  onProjectsChange,
  onManage,
  placeholder,
  showManageLabel = false,
  comboboxContainerStyle,
  rootStyle,
  buttonHeight,
}) => {
  const { t } = useI18n();
  const [dialogOpen, setDialogOpen] = useState(false);

  const options: ComboboxOption[] = useMemo(
    () =>
      projects.map((p) => ({
        value: p.id,
        label: p.name || p.path,
        // The path rides its own line under the name: inline `meta` would sit
        // beside the name and widen the row, and `tip` equal to the sublabel
        // would collapse the row to one line with the path on a hover bubble.
        sublabel: p.path,
      })),
    [projects]
  );
  const selected = projects.find((p) => p.id === value);
  // The closed trigger shows the name, so hover carries the hidden path; the
  // trigger drops it while the panel is open (Combobox emits an empty data-tip
  // there). A nameless project already shows its path — nothing to bubble.
  const triggerTip = selected?.name ? selected.path : undefined;

  const openManage = () => {
    if (onManage) {
      onManage();
    } else {
      setDialogOpen(true);
    }
  };

  return (
    <>
      {projects.length === 0 ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minHeight: buttonHeight ?? 'var(--control-h-md)', ...rootStyle }}>
          <button
            type="button"
            className="btn"
            onClick={openManage}
            style={{
              ...(buttonHeight ? { height: buttonHeight } : {}),
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <Plus size={ICON_SIZE['sm']} />
            <span>{t('projects.add')}</span>
          </button>
          <InfoTip text={t('harness.noProjectsAvailable')} variant="warning" />
        </div>
      ) : (
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', ...rootStyle }} data-tip={triggerTip}>
          <div style={comboboxContainerStyle ?? { flex: 1, minWidth: 0 }}>
            <Combobox
              value={value}
              onChange={onChange}
              options={options}
              placeholder={placeholder ?? t('harness.selectProjectPlaceholder')}
              panelMinWidth={280}
            />
          </div>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={openManage}
            data-tip={t('harness.manageProjects')}
            aria-label={t('harness.manageProjects')}
            style={
              buttonHeight || showManageLabel
                ? {
                    ...(buttonHeight ? { height: buttonHeight } : {}),
                    padding: '0 6px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                  }
                : undefined
            }
          >
            <FolderCog size={ICON_SIZE['sm']} />
            {showManageLabel && <span style={{ fontSize: 'var(--text-sm)' }}>{t('projects.title')}</span>}
          </button>
        </div>
      )}

      {!onManage && (
        <ProjectsDialog
          open={dialogOpen}
          onClose={() => setDialogOpen(false)}
          onProjectsChange={onProjectsChange}
        />
      )}
    </>
  );
};
