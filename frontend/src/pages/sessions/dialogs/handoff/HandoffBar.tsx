import React from 'react';
import { createPortal } from 'react-dom';
import { ArrowRightLeft, Check, ChevronDown, Download, Search } from 'lucide-react';
import { useI18n } from '../../../../i18n/I18nContext';
import { Combobox } from '../../../../components/Combobox';
import { WorkspacePicker } from '../../../../components/WorkspacePicker';
import { BrandIcon } from '../../../../components/BrandIcons';
import { DROPDOWN_PANEL_Z, dropdownOptionStyle, dropdownSurfaceStyle } from '../../../../components/dropdown';
import { FONT_MONO } from '../../../../lib/fonts';
import { ICON_SIZE } from '../../../../lib/icon-size';
import type { SessionHandoffResult } from '../../../../lib/api';
import { HANDOFF_MODE_ROWS, HANDOFF_TARGET_LABELS } from '../../constants';
import type { SessionHandoffController } from './useSessionHandoff';

/**
 * The handoff bar — target client, working directory and the migrate
 * mode-menu button (ADR-0039). ONE component serves every surface that hands a session
 * off: the transcript dialog keeps it as its footer, and the standalone
 * handoff dialog (opened from the list / card action bar) renders the same
 * bar. It returns the two footer groups directly (no flex wrapper of its
 * own), so a shared Dialog footer lays them out exactly like the former
 * footerLeft/footerRight slots: target on the left, workspace + migrate on
 * the right, each as one non-wrapping unit that the footer itself wraps when
 * space runs out.
 */
export const HandoffBar: React.FC<{
  ctrl: SessionHandoffController;
  /** The host dialog already titles the surface with the same caption —
   *  omit the bar's leading label so it is not stated twice. */
  hideTitle?: boolean;
}> = ({ ctrl, hideTitle }) => {
  const { t } = useI18n();
  return (
    <>
      {/* Left group: caption + target client picker. Content-sized and CAPPED:
          the target list is seven client names (metadata labels), so the picker never
          needs more than 150 px and must not absorb the footer's spare width
          (measured 232 px around a "Pi" trigger at the 860 px dialog width)
          — that width belongs to the workspace picker next door, whose
          project names and worktree paths actually need it. */}
      <div style={{ flex: '0 1 auto', minWidth: 0, maxWidth: '100%' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            // ONE line, never an internal wrap: the Dialog footer wraps the
            // two slots as whole units when space runs out. A slot that also
            // wrapped internally staircased at desktop width (measured: a
            // 167 px slot stacked the label above the target picker while
            // the footer still had 735 px to spend). Same shrink discipline
            // as the right slot: the label is fixed, the target picker may
            // give up width — without `minWidth: 0` the combobox's content
            // width wins over the footer's and overflows the card.
            minWidth: 0,
            maxWidth: '100%',
          }}
        >
          {!hideTitle && (
            <span style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-sm)', flexShrink: 0 }}>
              {t('sessions.handoffTitle')}
            </span>
          )}
          {/* Definite `width`, not `flex-basis`: the footer's intrinsic
              sizing honours a width but ignores a basis, so a basis-only
              picker collapsed to its trigger text (measured: 63 px). It
              neither grows nor shrinks past 150 px: that fits the longest
              client label ("Claude Code") with its icon and chevron, and keeps
              the footer's spare width for the workspace picker. */}
          <div style={{ width: 150, minWidth: 0 }}>
            <Combobox
              value={ctrl.target}
              onChange={ctrl.changeTarget}
              options={[
                { value: 'pi', label: HANDOFF_TARGET_LABELS.pi, icon: <BrandIcon name="pi" size={14} /> },
                { value: 'omp', label: HANDOFF_TARGET_LABELS.omp, icon: <BrandIcon name="omp" size={14} /> },
                { value: 'opencode', label: HANDOFF_TARGET_LABELS.opencode, icon: <BrandIcon name="opencode" size={14} /> },
                { value: 'claude', label: HANDOFF_TARGET_LABELS.claude, icon: <BrandIcon name="claude" size={14} /> },
                { value: 'codex', label: HANDOFF_TARGET_LABELS.codex, icon: <BrandIcon name="codex" size={14} /> },
                { value: 'gemini-cli', label: HANDOFF_TARGET_LABELS['gemini-cli'], icon: <BrandIcon name="gemini-cli" size={14} /> },
                { value: 'qwen-code', label: HANDOFF_TARGET_LABELS['qwen-code'], icon: <BrandIcon name="qwen-code" size={14} /> },
              ]}
            />
          </div>
        </div>
      </div>
      {/* Right group: workspace picker, migrate mode-menu button and the mode /
          summarizer dropdown portals. It GROWS into the footer's leftover
          width — pinning both groups to their content left a dead hole
          between them (measured ~125 px at the 860 px dialog width) — and the
          workspace picker wrapper below takes that width (up to 560 px), so
          the bar fills the footer edge to edge. */}
      <div style={{ flex: '1 1 auto', marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, maxWidth: '100%' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            // ONE line as well — the picker and its button are one control
            // pair, and an internally wrapping slot broke them onto two
            // rows inside a 282 px box while the footer had plenty of room.
            // The Dialog footer wraps this whole slot instead when space
            // runs out. `flex: 1 1 auto` hands the right group's growth to
            // the picker wrapper inside (measured: without it the wrapper
            // stayed at 460 px and the bar ended 62 px short of the card
            // edge). `minWidth: 0` keeps both children shrinkable: a bare
            // `width: 340` on the picker wrapper once clipped the button
            // past the card at a 400 px viewport, so the picker keeps a
            // 260 px width and gives width up first.
            flex: '1 1 auto',
            minWidth: 0,
            maxWidth: '100%',
          }}
        >
          {/* The working directory comes from the console's PROJECT + WORKSPACE
              axes, never a typed path: pi/omp/claude bucket sessions by exactly this
              directory, so a typo files the conversation under a project that
              does not exist. The picker also owns "new project" / "new
              worktree", so the operator never has to leave this dialog. */}
          {/* Definite `width` for the same reason as the target picker: the
              footer's intrinsic sizing ignores `flex-basis`. 460 px fits the
              project combo, the workspace combo and both manage buttons on
              one line (measured); below that the Dialog footer wraps this
              whole slot onto its own row. */}
          <div style={{ flex: '1 1 auto', width: 460, minWidth: 0, maxWidth: 560 }} data-tip={t('sessions.handoffHint')}>
            <WorkspacePicker
              projects={ctrl.projects}
              projectId={ctrl.projectId}
              workspacePath={ctrl.workspacePath}
              onChange={ctrl.changeProject}
              onProjectsChange={ctrl.changeProjects}
              placeholder={t('sessions.handoffDirPlaceholder')}
            />
          </div>
          {/* Generic action trigger, not a mode label: the button names the
              ACTION (`Migrate…`), and the three modes — each an execution
              choice with its own explanation — live in the menu it opens.
              Picking a mode runs the migration in it (compact first asks for
              its summarizer, anchored to this same button); a single click
              on the trigger never writes anything. */}
          <button
            ref={ctrl.migrateBtnRef}
            type="button"
            className="btn btn-primary"
            disabled={ctrl.busy || !ctrl.dir}
            aria-haspopup="menu"
            aria-expanded={ctrl.modeMenuOpen}
            data-tip={ctrl.dir || undefined}
            // Native title only for the DISABLED-without-prerequisite state: browsers show it
            // without dispatching mouse events, and the instant data-tip bubble cannot
            // answer on a control that swallows them. Enabled hovering gets the themed
            // bubble with the exact destination instead of two stacked tooltips.
            title={!ctrl.busy && !ctrl.dir ? t('sessions.handoffPickProjectFirst') : undefined}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}
            onClick={ctrl.toggleModeMenu}
          >
            <ArrowRightLeft size={ICON_SIZE['sm']} />
            {ctrl.busy
              ? ctrl.mode === 'compact'
                ? t('sessions.handoffSummarizing')
                : t('sessions.handoffRunning')
              : t('sessions.handoffMigrate')}
            <ChevronDown size={ICON_SIZE['sm']} />
          </button>
          {ctrl.modeMenuOpen && ctrl.modeMenuPos && createPortal(
            <div
              ref={ctrl.modeMenuRef}
              role="menu"
              aria-label={t('sessions.handoffModeMenuTip')}
              style={{
                position: 'fixed',
                ...ctrl.modeMenuPos,
                zIndex: DROPDOWN_PANEL_Z,
                ...dropdownSurfaceStyle,
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                minWidth: 320,
                maxWidth: 380,
              }}
            >
              {HANDOFF_MODE_ROWS.map((row) => {
                const RowIcon = row.icon;
                return (
                  <button
                    key={row.value}
                    type="button"
                    role="menuitem"
                    onMouseEnter={() => ctrl.setModeMenuHover(row.value)}
                    onClick={() => ctrl.selectMode(row.value)}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'stretch',
                      gap: 3,
                      padding: '8px 10px',
                      border: 'none',
                      borderRadius: 6,
                      background: ctrl.modeMenuHover === row.value ? 'var(--accent-bg)' : 'transparent',
                      color: 'var(--text-main)',
                      textAlign: 'left',
                      whiteSpace: 'normal',
                      cursor: 'pointer',
                    }}
                  >
                    <span
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 'var(--text-sm)',
                        fontWeight: 'var(--font-semibold)',
                      }}
                    >
                      <RowIcon size={ICON_SIZE['sm']} />
                      {t(row.labelKey)}
                    </span>
                    <span
                      style={{
                        fontSize: 'var(--text-xs)',
                        color: 'var(--text-dim)',
                        lineHeight: 'var(--leading-normal)',
                      }}
                    >
                      {t(row.hintKey)}
                    </span>
                  </button>
                );
              })}
            </div>,
            document.body
          )}
          {ctrl.summarizerFor && ctrl.summarizerPos && createPortal(
            <div
              ref={ctrl.summarizerPanelRef}
              role="menu"
              aria-label={t('sessions.handoffModelPlaceholder')}
              style={{
                position: 'fixed',
                ...ctrl.summarizerPos,
                zIndex: DROPDOWN_PANEL_Z,
                ...dropdownSurfaceStyle,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                minWidth: 320,
                maxWidth: 380,
              }}
            >
              {/* The pick IS the run: state it up front so the cost is
                  never a surprise. */}
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                {ctrl.summarizerFor === 'export'
                  ? t('sessions.handoffModelPanelHintExport')
                  : t('sessions.handoffModelPanelHintMigrate')}
              </span>
              <div style={{ position: 'relative' }}>
                <Search
                  size={ICON_SIZE['xs']}
                  style={{
                    position: 'absolute',
                    left: 9,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--text-dim)',
                    pointerEvents: 'none',
                  }}
                />
                <input
                  ref={ctrl.summarizerInputRef}
                  className="input"
                  value={ctrl.summarizerFilter}
                  placeholder={t('sessions.handoffModelPlaceholder')}
                  onChange={(e) => ctrl.setSummarizerFilter(e.target.value)}
                  style={{ fontSize: 'var(--text-sm)', padding: '6px 10px', paddingLeft: 26, width: '100%' }}
                />
              </div>
              <div
                role="listbox"
                style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 300 }}
              >
                {ctrl.summarizerOptions.map((o, i) => (
                  <div
                    key={o.value}
                    role="option"
                    aria-selected={ctrl.model === o.value}
                    onMouseEnter={() => ctrl.setSummarizerHover(i)}
                    onClick={() => ctrl.pickSummarizer(o.value)}
                    style={{
                      ...dropdownOptionStyle,
                      background: ctrl.summarizerHover === i ? 'var(--accent-bg)' : 'transparent',
                      cursor: 'pointer',
                    }}
                  >
                    <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {o.label}
                      </span>
                      {o.sublabel && (
                        <span
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            fontSize: 'var(--text-2xs)',
                            lineHeight: 'var(--leading-14)',
                            color: 'var(--text-dim)',
                          }}
                        >
                          {o.sublabel}
                        </span>
                      )}
                    </span>
                    {ctrl.model === o.value ? <Check size={ICON_SIZE['sm']} color="var(--accent)" /> : null}
                  </div>
                ))}
                {ctrl.summarizerOptions.length === 0 && (
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', padding: '6px 10px' }}>
                    {t('common.noResults')}
                  </span>
                )}
              </div>
            </div>,
            document.body
          )}
        </div>
      </div>
    </>
  );
};

/** Header action shared by both handoff surfaces: download the session as
 *  JSONL in the mode / working directory picked on the bar (ADR-0039 §4b). */
export const HandoffExportButton: React.FC<{ ctrl: SessionHandoffController }> = ({ ctrl }) => {
  const { t } = useI18n();
  return (
    <button
      ref={ctrl.exportBtnRef}
      type="button"
      className="btn btn-secondary btn-icon-md"
      disabled={!ctrl.dir}
      data-tip={ctrl.dir ? t('sessions.handoffExportHint') : undefined}
      title={!ctrl.dir ? t('sessions.handoffPickProjectFirst') : undefined}
      aria-label={t('sessions.handoffExport')}
      onClick={ctrl.onExportClick}
    >
      <Download size={ICON_SIZE['sm']} />
    </button>
  );
};

/** Result of a run (migrate or export): where the session landed, what the
 *  chosen mode trimmed / summarized, and media the store could not resolve. */
export const HandoffResultNote: React.FC<{ result: SessionHandoffResult }> = ({ result }) => {
  const { t } = useI18n();
  return (
    <div
      style={{
        flexShrink: 0,
        marginTop: 8,
        fontFamily: FONT_MONO,
        fontSize: 'var(--text-2xs)',
        color: 'var(--accent-emerald)',
        overflowWrap: 'anywhere',
      }}
    >
      {t('sessions.handoffLocation', { path: result.location })}
      {result.compression?.kind === 'trim' && (
        <div style={{ color: 'var(--text-muted)' }}>
          {t('sessions.handoffTrimmed', {
            think: String(result.compression.thinkingParts),
            img: String(result.compression.imageParts),
            tools: String(result.compression.truncatedToolResults),
            before: String(result.compression.charsBefore),
            after: String(result.compression.charsAfter),
          })}
        </div>
      )}
      {result.compression?.kind === 'compact' && (
        <div style={{ color: 'var(--text-muted)' }}>
          {t('sessions.handoffSummarized', {
            n: String(result.compression.messagesBefore),
            model: result.compression.model,
            before: String(result.compression.charsBefore),
            after: String(result.compression.charsAfter),
          })}
        </div>
      )}
      {result.skippedMedia.length > 0 && (
        <div style={{ color: 'var(--accent-amber)' }}>
          {t('sessions.handoffSkippedMedia', { n: String(result.skippedMedia.length) })}
        </div>
      )}
    </div>
  );
};
