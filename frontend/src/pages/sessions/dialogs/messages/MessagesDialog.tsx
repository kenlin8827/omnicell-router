import React from 'react';
import { useNavigate } from 'react-router-dom';
import { MessagesSquare } from 'lucide-react';
import type { SessionRecord } from '../../../../lib/api';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { Dialog } from '../../../../components/Dialog';
import { SessionMessageView } from '../../../../components/SessionMessageView';
import { HandoffBar, HandoffExportButton, HandoffResultNote } from '../handoff/HandoffBar';
import { useSessionHandoff } from '../handoff/useSessionHandoff';
import { useSessionMessageTree } from '../../hooks/useSessionMessageTree';
import { ICON_SIZE } from '../../../../lib/icon-size';

/**
 * Message / transcript dialog (ADR-0039) — its own surface. Two parts: the
 * message-level list/tree of what was SAID, and the handoff actions that turn
 * this conversation into a NEW session in pi/omp/opencode/claude/codex. Kept separate from
 * the request-detail dialog because stacking the two produced a scroller
 * inside a scroller.
 *
 * The handoff part is the shared {@link HandoffBar} (with the header's
 * {@link HandoffExportButton} and the {@link HandoffResultNote} result
 * line): the standalone handoff dialog opened from the list / card action
 * bar hosts the very same component, so the pipeline has one implementation.
 */
export const MessagesDialog: React.FC<{ session: SessionRecord; onClose: () => void }> = ({
  session,
  onClose,
}) => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const h = useSessionHandoff(session.id);
  // Non-404 load failure for the transcript dialog (404 = genuinely no transcript).
  const { tree: messageTree, loading: messagesLoading, error: messagesError } = useSessionMessageTree(session.id);

  const close = () => {
    h.closeModeMenu();
    h.closeSummarizer();
    onClose();
  };
  const hasHandoff = Boolean(messageTree && !messageTree.incomplete);

  return (
    <Dialog
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <MessagesSquare size={ICON_SIZE['md']} color="var(--accent)" />
          {t('sessions.messagesDialogTitle')}
        </span>
      }
      subtitle={<span style={{ fontFamily: FONT_MONO, wordBreak: 'break-all' }}>{session.id}</span>}
      // JSONL export lives in the HEADER, not the footer: it is a read-plane
      // action on the transcript (download a copy), while the footer is the
      // handoff pipeline's own row. The SAME session file a pi/omp/claude/codex migration
      // would write — downloaded instead of filed under the client's home.
      // OpenCode has no JSONL session format, so it exports the pi flavor.
      headerActions={hasHandoff ? <HandoffExportButton ctrl={h} /> : undefined}
      onClose={close}
      closeLabel={t('common.close')}
      width={960}
      maxSize={{ height: '88vh' }}
      // Handoff lives in the dialog FOOTER, not in the body flow: it is the
      // action of this dialog, must stay reachable while the transcript
      // scrolls, and is hidden entirely when there is nothing to hand off.
      footer={hasHandoff ? <HandoffBar ctrl={h} /> : undefined}
    >
      {messagesLoading ? (
        <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('common.loading')}</div>
      ) : messagesError ? (
        // A genuine load failure — say it failed (with the reason) rather than
        // reusing the "no transcript" empty state, which would be a lie.
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            fontSize: 'var(--text-sm)',
            color: 'var(--accent-rose)',
            lineHeight: 'var(--leading-normal)',
          }}
        >
          <span>{t('sessions.messagesLoadFailed')}</span>
          <span style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', wordBreak: 'break-all' }}>
            {messagesError}
          </span>
        </div>
      ) : !messageTree ? (
        // The snapshot plane is opt-in (`sessionSnapshots.enabled`), so an
        // absent transcript is the NORMAL case for a session that predates it
        // or ran while the plane was off — say so instead of an empty box,
        // and make the hint actionable (it names a page the operator can
        // actually open, not just a settings section they must hunt for).
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            fontSize: 'var(--text-sm)',
            color: 'var(--text-dim)',
            lineHeight: 'var(--leading-normal)',
          }}
        >
          <span>{t('sessions.messagesNoTranscript')}</span>
          <span style={{ fontSize: 'var(--text-xs)' }}>{t('sessions.messagesNoTranscriptHint')}</span>
          <button
            type="button"
            className="btn"
            style={{ alignSelf: 'flex-start', marginTop: 2 }}
            onClick={() => {
              onClose();
              navigate('/settings?section=snapshots');
            }}
          >
            {t('sessions.messagesOpenSnapshotSettings')}
          </button>
        </div>
      ) : (
        // The transcript IS the dialog: it fills the whole body and owns the
        // only scroller. No wrapper card (that made the reading area sit in a
        // box inside a box) and no max-height of its own (the Dialog body
        // already hands over the remaining space, see its flex `1 1 auto`).
        <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' }}>
          <SessionMessageView tree={messageTree} />
          {h.result && <HandoffResultNote result={h.result} />}
          {messageTree.incomplete && (
            <div style={{ flexShrink: 0, marginTop: 8, fontSize: 'var(--text-2xs)', color: 'var(--accent-amber)' }}>
              {t('sessions.handoffBlockedIncomplete')}
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
};
