import React, { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRightLeft, GitBranch } from 'lucide-react';
import type { SessionRecord } from '../../../../lib/api';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { Dialog } from '../../../../components/Dialog';
import { Descriptions } from '../../../../components/Descriptions';
import { ICON_SIZE } from '../../../../lib/icon-size';
import { modelFullRef } from '../../domain';
import { LastActiveCell } from '../../components/cells';
import { useSessionMessageTree } from '../../hooks/useSessionMessageTree';
import { HandoffBar, HandoffExportButton, HandoffResultNote } from './HandoffBar';
import { useSessionHandoff } from './useSessionHandoff';

/** Mono value cell shared by the handoff summary's description list. */
const STAT_VALUE: React.CSSProperties = {
  fontFamily: FONT_MONO,
  fontSize: 'var(--text-xs)',
  color: 'var(--text-main)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

/**
 * Standalone handoff dialog — the surface the list / card action bar opens.
 * It hosts the SAME {@link HandoffBar} the transcript dialog keeps in its
 * footer (one component, two entries), so the migrate / export pipeline reads
 * and behaves identically wherever it is opened from. The transcript gates
 * the handoff exactly as in the transcript dialog: no transcript or an
 * incomplete one means there is nothing to hand off, and the footer is
 * omitted. The body is the handoff's confirmation: the conversation's first
 * prompt plus the transcript facts (model, turns, messages, tool calls, media,
 * last active), so the operator knows what is leaving without opening the
 * transcript reader first.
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
  // What the operator is about to hand off: message count, tool calls and the
  // distinct media items the transcript references. Derived from the SAME tree
  // that gates the handoff, so the summary can never disagree with the gate.
  const stats = useMemo(() => {
    if (!tree) return null;
    let messages = 0;
    let toolCalls = 0;
    const media = new Set<string>();
    for (const node of Object.values(tree.nodes)) {
      if (node.kind === 'user' || node.kind === 'assistant' || node.kind === 'system') messages += 1;
      if (node.kind === 'tool_call') toolCalls += 1;
      for (const key of node.media ?? []) media.add(key);
    }
    return { messages, toolCalls, media: media.size };
  }, [tree]);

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
      // 860: the shared bar's one-line width (150px target picker + the 460px
      // workspace slot + mode-menu button + 20px dialog padding each side).
      // Measured: the bar wraps onto two rows once the card drops below
      // ~780px (zh) — the workspace slot's 460px basis is what forces the
      // wrap, so 860 leaves the slack a longer locale's button needs.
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
            gap: 12,
            minWidth: 0,
            fontSize: 'var(--text-sm)',
            color: 'var(--text-dim)',
            lineHeight: 'var(--leading-normal)',
          }}
        >
          {/* The standalone dialog opens without the transcript reader behind
              it (that is MessagesDialog's job), so the body must still say
              WHICH conversation and HOW MUCH of it is being handed off. The
              first prompt is the session's human-readable title; the facts
              grid mirrors the list row's vocabulary. */}
          {session.firstUserMessage && (
            <div
              style={{
                border: '1px solid var(--divider)',
                borderRadius: 8,
                background: 'var(--bg-elev)',
                padding: '9px 12px',
                fontFamily: FONT_MONO,
                fontSize: 'var(--text-sm)',
                color: 'var(--text-main)',
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
              }}
            >
              {session.firstUserMessage}
            </div>
          )}
          <Descriptions
            column={2}
            items={[
              {
                key: 'model',
                label: t('sessions.thCurrent'),
                children: (
                  <span
                    title={modelFullRef(session.currentModel, session.currentProvider)}
                    style={STAT_VALUE}
                  >
                    {modelFullRef(session.currentModel, session.currentProvider)}
                  </span>
                ),
              },
              {
                key: 'turns',
                label: t('sessions.thTurns'),
                title: t('sessions.thTurnsTip'),
                children: <span style={STAT_VALUE}>{session.turnCount}</span>,
              },
              {
                key: 'messages',
                label: t('sessions.handoffStatMessages'),
                children: (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <span style={STAT_VALUE}>{stats?.messages ?? 0}</span>
                    {tree.branched && (
                      <span
                        title={t('sessions.messagesBranched')}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          flexShrink: 0,
                          color: 'var(--accent-amber)',
                          fontSize: 'var(--text-2xs)',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        <GitBranch size={ICON_SIZE['xs']} />
                        {t('sessions.messagesBranched')}
                      </span>
                    )}
                  </span>
                ),
              },
              {
                key: 'toolCalls',
                label: t('sessions.msgToolCall'),
                children: <span style={STAT_VALUE}>{stats?.toolCalls ?? 0}</span>,
              },
              {
                key: 'media',
                label: t('sessions.handoffStatMedia'),
                children: <span style={STAT_VALUE}>{stats?.media ?? 0}</span>,
              },
              {
                key: 'active',
                label: t('sessions.thActive'),
                children: (
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-main)', whiteSpace: 'nowrap' }}>
                    <LastActiveCell at={session.lastActiveAt} inline />
                  </span>
                ),
              },
            ]}
          />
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
