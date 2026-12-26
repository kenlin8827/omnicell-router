import React from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search } from 'lucide-react';
import { useI18n } from '../../../../i18n/I18nContext';
import { Combobox } from '../../../../components/Combobox';
import { WorkspacePicker } from '../../../../components/WorkspacePicker';
import { BrandIcon } from '../../../../components/BrandIcons';
import { DROPDOWN_PANEL_Z, dropdownOptionStyle, dropdownSurfaceStyle } from '../../../../components/dropdown';
import { HANDOFF_MODE_ROWS } from '../../constants';
import type { SessionHandoffController } from './useSessionHandoff';
import { ICON_SIZE } from '../../../../lib/icon-size';

/** Transcript dialog footer-left: handoff title + target client picker. */
export const HandoffTargetSlot: React.FC<{ ctrl: SessionHandoffController }> = ({ ctrl }) => {
  const { t } = useI18n();
  return (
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
      <span style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-sm)', flexShrink: 0 }}>
        {t('sessions.handoffTitle')}
      </span>
      {/* Definite `width`, not `flex-basis`: the footer's intrinsic
          sizing honours a width but ignores a basis, so a basis-only
          picker collapsed to its trigger text (measured: 63 px). */}
      <div style={{ flex: '1 1 auto', width: 120, minWidth: 0, maxWidth: 160 }}>
        <Combobox
          value={ctrl.target}
          onChange={ctrl.changeTarget}
          options={[
            { value: 'pi', label: 'Pi', icon: <BrandIcon name="pi" size={14} /> },
            { value: 'omp', label: 'Oh My Pi', icon: <BrandIcon name="omp" size={14} /> },
            { value: 'opencode', label: 'OpenCode', icon: <BrandIcon name="opencode" size={14} /> },
          ]}
        />
      </div>
    </div>
  );
};

/** Transcript dialog footer-right: workspace picker, migrate split button and
 *  the mode / summarizer dropdown portals. */
export const HandoffActionSlot: React.FC<{ ctrl: SessionHandoffController }> = ({ ctrl }) => {
  const { t } = useI18n();
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        // ONE line as well — the picker and its button are one control
        // pair, and an internally wrapping slot broke them onto two
        // rows inside a 282 px box while the footer had plenty of room.
        // The Dialog footer wraps this whole slot instead when space
        // runs out. `minWidth: 0` keeps both children shrinkable: a
        // bare `width: 340` on the picker wrapper once clipped the
        // button past the card at a 400 px viewport, so the picker
        // keeps a 260 px width and gives width up first.
        minWidth: 0,
        maxWidth: '100%',
      }}
    >
      {/* The working directory comes from the console's PROJECT + WORKSPACE
          axes, never a typed path: pi/omp bucket sessions by exactly this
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
          buttonHeight={30}
        />
      </div>
      {/* Split control: the main half RUNS the migration in the mode
          the button names (the glyph is the last confirmation of what
          is about to be written); the chevron opens the mode list —
          the mode lives ON the action instead of occupying a
          separate segmented control, and the menu is where each
          mode's full explanation fits. `stretch` keeps both halves
          one height. Compact defers its ONE remaining choice to
          click time: the click opens the summarizer menu anchored
          here, and picking a model starts the run with it. */}
      <span style={{ display: 'inline-flex', alignItems: 'stretch', flexShrink: 0 }}>
        <button
          ref={ctrl.migrateBtnRef}
          type="button"
          className="btn btn-primary"
          disabled={ctrl.busy || !ctrl.dir}
          data-tip={ctrl.dir || undefined}
          // Native title only for the DISABLED-without-prerequisite state: browsers show it
          // without dispatching mouse events, and the instant data-tip bubble cannot
          // answer on a control that swallows them. Enabled hovering gets the themed
          // bubble with the exact destination instead of two stacked tooltips.
          title={!ctrl.busy && !ctrl.dir ? t('sessions.handoffPickProjectFirst') : undefined}
          style={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }}
          onClick={ctrl.onMigrateClick}
        >
          {React.createElement(ctrl.modeRow.icon, { size: 13 })}
          {ctrl.busy
            ? ctrl.mode === 'compact'
              ? t('sessions.handoffSummarizing')
              : t('sessions.handoffRunning')
            : t(ctrl.modeRow.labelKey)}
        </button>
        <button
          ref={ctrl.modeMenuBtnRef}
          type="button"
          className="btn btn-primary"
          disabled={ctrl.busy}
          aria-haspopup="menu"
          aria-expanded={ctrl.modeMenuOpen}
          aria-label={t('sessions.handoffModeMenuTip')}
          data-tip={t('sessions.handoffModeMenuTip')}
          style={{ borderTopLeftRadius: 0, borderBottomLeftRadius: 0, borderLeft: '1px solid rgba(0,0,0,0.25)', padding: '0 7px' }}
          onClick={ctrl.toggleModeMenu}
        >
          <ChevronDown size={ICON_SIZE['sm']} />
        </button>
      </span>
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
            const current = ctrl.mode === row.value;
            return (
              <button
                key={row.value}
                type="button"
                role="menuitemradio"
                aria-checked={current}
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
                  background: current || ctrl.modeMenuHover === row.value ? 'var(--accent-bg)' : 'transparent',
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
                  <span style={{ marginLeft: 'auto', display: 'inline-flex' }}>
                    {current ? <Check size={ICON_SIZE['sm']} color="var(--accent)" /> : null}
                  </span>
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
      )}              </div>
  );
};
