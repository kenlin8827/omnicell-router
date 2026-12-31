import React from 'react';
import { Archive, ArrowRightLeft, BarChart3, Eye, Gauge, MessagesSquare, Trash2 } from 'lucide-react';
import type { SessionRecord } from '../../../lib/api';
import { useI18n } from '../../../i18n/I18nContext';
import type { SessionRowActions } from '../types';

/**
 * The shared icon action bar for a session, rendered identically by the table
 * row (sticky right column) and the card header. One component keeps the
 * action set, order, tooltips and danger colouring from drifting between the
 * two views when a new action is added.
 *
 * Buttons (not `role="button"` spans) so keyboard focus and activation work
 * for free; the styling lives in `.session-row-action` (styles/index.css).
 */
export const SessionActions: React.FC<{
  session: SessionRecord;
  captureOn: boolean;
  actions: SessionRowActions;
  size?: number;
}> = ({ session: s, captureOn, actions, size = 13 }) => {
  const { t } = useI18n();
  return (
    <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12 }}>
      <button
        type="button"
        className="session-row-action"
        aria-label={t('sessions.viewDetail')}
        title={t('sessions.viewDetail')}
        onClick={() => actions.onViewDetail(s)}
      >
        <Eye size={size} />
      </button>
      <button
        type="button"
        className="session-row-action"
        aria-label={t('sessions.viewUsage')}
        title={t('sessions.viewUsage')}
        onClick={() => actions.onViewUsage(s)}
      >
        <BarChart3 size={size} />
      </button>
      <button
        type="button"
        className="session-row-action"
        aria-label={t('sessions.openContext')}
        title={t('sessions.openContext')}
        onClick={() => actions.onOpenContext(s)}
      >
        <Gauge size={size} />
      </button>
      <button
        type="button"
        className="session-row-action session-row-action-danger"
        aria-label={t('sessions.deleteSession')}
        title={t('sessions.deleteSession')}
        onClick={() => actions.onDelete(s)}
      >
        <Trash2 size={size} />
      </button>
      {captureOn && (
        <button
          type="button"
          className="session-row-action"
          aria-label={t('sessions.jumpToCapture')}
          title={t('sessions.jumpToCapture')}
          onClick={() => actions.onJumpCapture(s)}
        >
          <Archive size={size} />
        </button>
      )}
      {/* Direct entry to the message-level transcript + handoff (ADR-0039) —
          its OWN dialog. Without this the feature was reachable only by
          scrolling the request-detail dialog past two expanded cards, which
          read as "not implemented". */}
      <button
        type="button"
        className="session-row-action"
        aria-label={t('sessions.openMessages')}
        title={t('sessions.openMessages')}
        onClick={() => actions.onOpenMessages(s)}
      >
        <MessagesSquare size={size} />
      </button>
      {/* Standalone entry to the handoff pipeline (ADR-0039): the SAME shared
          HandoffBar the transcript dialog keeps in its footer, opened without
          the transcript scroll in front of it. The action bar is shared by
          the table row and the card header, so both views get it at once. */}
      <button
        type="button"
        className="session-row-action"
        aria-label={t('sessions.handoffTitle')}
        title={t('sessions.handoffTitle')}
        onClick={() => actions.onOpenHandoff(s)}
      >
        <ArrowRightLeft size={size} />
      </button>
    </span>
  );
};
