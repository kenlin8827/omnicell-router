import React, { useEffect, useMemo, useRef, useState } from 'react';
import { GitBranch, Maximize2, Minimize2 } from 'lucide-react';
import { api, type SessionRecord, type TraceRecord } from '../../../../lib/api';
import { copyToClipboard } from '../../../../lib/clipboard';
import { formatSessionId } from '../../../../lib/format';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { useToast } from '../../../../components/ToastProvider';
import { Dialog } from '../../../../components/Dialog';
import { IdSourceBadge } from '../../components/cells';
import { buildSwitchTimeline } from '../../domain';
import { TimelineSummaryCard } from './TimelineSummaryCard';
import { TimelineSwitchTrail } from './TimelineSwitchTrail';
import { TimelineRequestDetail } from './TimelineRequestDetail';
import { ICON_SIZE } from '../../../../lib/icon-size';

/**
 * Request-detail dialog for ONE session. Mounted per open (keyed by session
 * id), fetches the traces on mount, and seeds its fold states from the entry
 * intent: the switch badge opens the trail, the Detail button opens the
 * request detail.
 */
export const TimelineDialog: React.FC<{
  session: SessionRecord;
  initialDetailOpen: boolean;
  onClose: () => void;
}> = ({ session, initialDetailOpen, onClose }) => {
  const { t } = useI18n();
  const toast = useToast();
  const [traces, setTraces] = useState<TraceRecord[]>([]);
  const [summaryOpen, setSummaryOpen] = useState(initialDetailOpen);
  const [trailOpen, setTrailOpen] = useState(!initialDetailOpen);
  const [detailOpen, setDetailOpen] = useState(initialDetailOpen);
  const [detailFull, setDetailFull] = useState(false);
  // Request-detail order: false = chronological, true = newest first. Reset
  // per open (component mounts per open).
  const [detailDesc, setDetailDesc] = useState(true);

  // The fetch runs ONCE per session. Callbacks are read through refs so a
  // re-render of the i18n/toast providers (new `t` identity) never refetches
  // the trace list or retargets the close callback.
  const tRef = useRef(t);
  tRef.current = t;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    let alive = true;
    api
      .getSessionTraces(session.id)
      .then((loaded) => {
        if (alive) setTraces(loaded);
      })
      .catch((err) => {
        console.error(err);
        if (!alive) return;
        toastRef.current.error(tRef.current('sessions.switchLoadFailed'));
        onCloseRef.current();
      });
    return () => {
      alive = false;
    };
  }, [session.id]);

  // Derived from the loaded traces and the CURRENT language, so a language
  // switch re-localizes the trail without a network round trip.
  const events = useMemo(() => buildSwitchTimeline(traces, t), [traces, t]);

  return (
    <Dialog
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <GitBranch size={ICON_SIZE['md']} color="var(--accent)" />
          {t('sessions.detailTitle')}
        </span>
      }
      subtitle={
        <>
          <span style={{ fontFamily: FONT_MONO, wordBreak: 'break-all' }}>
            {/* Same minting-side marker as the table row, IN FRONT of the id
                for the same reason (it labels the value that follows). The
                dialog keeps the WORD beside the icon: it is where the
                operator decides whether the id's length is the client's
                choice or the gateway's, and a bare tooltip would hide it. */}
            {session.idSource && (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  marginRight: 8,
                  verticalAlign: 'middle',
                }}
              >
                <IdSourceBadge source={session.idSource} t={t} />
                <span
                  style={{
                    fontFamily: 'inherit',
                    fontSize: 'var(--text-2xs)',
                    letterSpacing: 'var(--tracking-caps)',
                    textTransform: 'uppercase',
                    color:
                      session.idSource === 'client'
                        ? 'var(--accent)'
                        : 'var(--text-dim)',
                  }}
                >
                  {t(
                    session.idSource === 'client'
                      ? 'sessions.idSourceClient'
                      : 'sessions.idSourceGateway'
                  )}
                </span>
              </span>
            )}
            {session.id}
          </span>
          {/* The row can only afford a truncated prefix of a client-minted
              conversation id; this dialog is where the FULL value is
              readable and copyable (ADR-0002 §1). */}
          {session.clientRefs?.map(ref => (
            <span
              key={`${ref.kind}:${ref.id}`}
              title={t('sessions.clientRefTooltip', { kind: ref.kind, id: ref.id })}
              style={{ cursor: 'copy', fontFamily: FONT_MONO, wordBreak: 'break-all' }}
              onClick={async () => {
                const ok = await copyToClipboard(ref.id);
                if (ok) toast.success(t('sessions.copiedClientRef'));
                else toast.error(t('sessions.copyFailed'));
              }}
            >
              {ref.kind} · {ref.id}
            </span>
          ))}
          {(session.agentRole === 'subagent' || session.parentSessionId) && (
            <span
              title={t('sessions.subagentChipTip', {
                agent: session.agentId ?? '—',
                parent: session.parentSessionId ?? '—',
              })}
              style={{
                cursor: session.parentSessionId ? 'copy' : 'default',
                fontFamily: FONT_MONO,
                wordBreak: 'break-all',
              }}
              onClick={
                session.parentSessionId
                  ? async () => {
                      const ok = await copyToClipboard(session.parentSessionId!);
                      if (ok) toast.success(t('sessions.copiedSessionId'));
                      else toast.error(t('sessions.copyFailed'));
                    }
                  : undefined
              }
            >
              {t('sessions.subagentChip', {
                id: session.parentSessionId
                  ? formatSessionId(session.parentSessionId)
                  : (session.agentId ?? '—'),
              })}
            </span>
          )}
        </>
      }
      onClose={onClose}
      closeLabel={t('common.close')}
      width={1080}
      maxSize={detailFull ? { width: '90vw', height: '90vh' } : { height: '88vh' }}
      headerActions={
        <button
          type="button"
          className="btn btn-xs"
          style={{ display: 'flex', alignItems: 'center' }}
          onClick={() => setDetailFull((f) => !f)}
          title={detailFull ? t('captures.collapse') : t('captures.expand')}
          aria-label={detailFull ? t('captures.collapse') : t('captures.expand')}
        >
          {detailFull ? <Minimize2 size={ICON_SIZE['xs']} /> : <Maximize2 size={ICON_SIZE['sm']} />}
        </button>
      }
    >
      <TimelineSummaryCard
        session={session}
        open={summaryOpen}
        onToggle={() => setSummaryOpen((v) => !v)}
        traces={traces}
        detailDesc={detailDesc}
      />
      <TimelineSwitchTrail
        session={session}
        events={events}
        open={trailOpen}
        onToggle={() => setTrailOpen((v) => !v)}
      />
      {traces.length > 0 && (
        <TimelineRequestDetail
          traces={traces}
          detailOpen={detailOpen}
          onToggle={() => setDetailOpen((v) => !v)}
          detailDesc={detailDesc}
          onToggleDesc={() => setDetailDesc((d) => !d)}
        />
      )}
    </Dialog>
  );
};
