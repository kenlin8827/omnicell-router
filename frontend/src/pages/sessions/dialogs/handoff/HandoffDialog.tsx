import React from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRightLeft } from 'lucide-react';
import type { SessionRecord } from '../../../../lib/api';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { Dialog } from '../../../../components/Dialog';
import { ICON_SIZE } from '../../../../lib/icon-size';
import { useSessionMessageTree } from '../../hooks/useSessionMessageTree';
import { HandoffBar, HandoffExportButton, HandoffResultNote } from './HandoffBar';
import { useSessionHandoff } from './useSessionHandoff';

/**
 * Standalone handoff dialog — the surface the list / card action bar opens.
 * It hosts the SAME {@link HandoffBar} the transcript dialog keeps in its
 * footer (one component, two entries), so the migrate / export pipeline reads
 * and behaves identically wherever it is opened from. The transcript gates
 * the handoff exactly as in the transcript dialog: no transcript or an
 * incomplete one means there is nothing to hand off, and the footer is
 * omitted.
 */
export const HandoffDialog: React.FC<{ session: SessionRecord; onClose: () => void }> = ({
  session,
  onClose,
}) => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const h = useSessionHandoff(session.id);
  const { tree, loading, error } = useSessionMessageTree(session.id);
  const close = () => {
    h.closeModeMenu();
    h.closeSummarizer();
    onClose();
  };
  const hasHandoff = Boolean(tree && !tree.incomplete);

  return (
    <Dialog
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <ArrowRightLeft size={ICON_SIZE['md']} color="var(--accent)" />
          {t('sessions.handoffTitle')}
        </span>
      }
      subtitle={<span style={{ fontFamily: FONT_MONO, wordBreak: 'break-all' }}>{session.id}</span>}
      headerActions={hasHandoff ? <HandoffExportButton ctrl={h} /> : undefined}
      onClose={close}
      closeLabel={t('common.close')}
      // 860: the shared bar's one-line width (target picker + 460px workspace
      // picker + mode-menu button + 20px dialog padding each side); 820 wrapped
      // the bar onto two rows by 3px.
      width={860}
      footer={hasHandoff ? <HandoffBar ctrl={h} hideTitle /> : undefined}
    >
      {loading ? (
        <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('common.loading')}</div>
      ) : error ? (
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
          <span
            style={{
              fontFamily: FONT_MONO,
              fontSize: 'var(--text-xs)',
              color: 'var(--text-dim)',
              wordBreak: 'break-all',
            }}
          >
            {error}
          </span>
        </div>
      ) : !tree ? (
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
              close();
              navigate('/settings?section=snapshots');
            }}
          >
            {t('sessions.messagesOpenSnapshotSettings')}
          </button>
        </div>
      ) : (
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
          <span>{t('sessions.handoffHint')}</span>
          {tree.incomplete && (
            <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent-amber)' }}>
              {t('sessions.handoffBlockedIncomplete')}
            </span>
          )}
          {h.result && <HandoffResultNote result={h.result} />}
        </div>
      )}
    </Dialog>
  );
};
