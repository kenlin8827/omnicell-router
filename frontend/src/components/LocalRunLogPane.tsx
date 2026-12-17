/**
 * The local-run / build log well. The inline box stays a 260px preview; the
 * enlarge button opens the same lines in a dialog at a readable size. Run
 * logs replay from the runner's on-disk snapshot (ADR-0043 §5); build logs
 * stay memory-only.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Copy, Loader2, Maximize2, Trash2 } from 'lucide-react';
import type { LocalRunLogLine } from '../lib/api';
import { copyToClipboard } from '../lib/clipboard';
import { useI18n } from '../i18n/I18nContext';
import { useConfirm } from './ConfirmProvider';
import { Dialog } from './Dialog';
import { useToast } from './ToastProvider';

const lineColor = (stream: LocalRunLogLine['stream']): string =>
  stream === 'stderr' ? 'var(--accent-amber)' : stream === 'gateway' ? 'var(--text-dim)' : 'var(--text-main)';

/**
 * The confirmed clear action for ONE run transcript (memory ring + on-disk
 * snapshot). It lives beside the section header, not over the log text, and is
 * shared by the run page, the monitor history row and the enlarged dialog.
 */
export const ClearRunLogButton: React.FC<{
  onClear: () => Promise<void>;
  /** Icon-only (header row) unless the label is asked for (dialog header). */
  showLabel?: boolean;
  style?: React.CSSProperties;
}> = ({ onClear, showLabel, style }) => {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const [clearing, setClearing] = useState(false);

  const clear = async () => {
    const ok = await confirmDialog({
      title: t('localModels.runLogsClearConfirmTitle'),
      description: t('localModels.runLogsClearConfirmDesc'),
      danger: true,
      confirmLabel: t('localModels.runLogsClear'),
    });
    if (!ok) return;
    setClearing(true);
    try {
      await onClear();
      toast.success(t('localModels.runLogsCleared'));
    } catch (err) {
      toast.error(`${t('localModels.runLogsClearFailed')} ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setClearing(false);
    }
  };

  return (
    <button
      type="button"
      className="btn btn-sm"
      title={t('localModels.runLogsClear')}
      aria-label={t('localModels.runLogsClear')}
      onClick={() => void clear()}
      disabled={clearing}
      style={{ minHeight: 0, height: showLabel ? 24 : 22, padding: showLabel ? '0 8px' : '0 5px', ...style }}
    >
      {clearing ? <Loader2 size={12} /> : <Trash2 size={12} />}
      {showLabel && <span>{t('localModels.runLogsClear')}</span>}
    </button>
  );
};

export const LocalRunLogPane: React.FC<{
  lines: LocalRunLogLine[];
  /** Dialog title — the drawer's own label (`runLogs` / `runBuildLogs`). */
  title: string;
  /** Offer the confirmed clear in the enlarged dialog too (run logs only). */
  onClear?: () => Promise<void>;
}> = ({ lines, title, onClear }) => {
  const { t } = useI18n();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  // Follow the tail while the reader is already there. A scroll up pauses it
  // so a poll cannot yank a line they stopped to read.
  const follow = useRef(true);

  useEffect(() => {
    if (!open) follow.current = true;
  }, [open]);

  useEffect(() => {
    const el = open ? scroller.current : preview.current;
    if (!el || !follow.current) return;
    el.scrollTop = el.scrollHeight;
  }, [open, lines]);

  const copy = async () => {
    const ok = await copyToClipboard(lines.map((line) => line.text).join('\n'));
    if (ok) toast.success(t('localModels.runCopied'));
    else toast.error(t('localModels.runCopyFailed'));
  };


  const rows = lines.length === 0 ? (
    <span style={{ color: 'var(--text-dim)' }}>{t('localModels.runLogsEmpty')}</span>
  ) : (
    lines.map((line) => (
      <div key={line.id} style={{ color: lineColor(line.stream) }}>{line.text}</div>
    ))
  );

  return (
    <>
      <div className="sub-card" style={{ display: 'flex', maxHeight: 260, padding: 0, overflow: 'hidden' }}>
        <div
          ref={preview}
          tabIndex={0}
          role="log"
          aria-label={title}
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          }}
          style={{
            flex: 1,
            minWidth: 0,
            overflowY: 'auto',
            padding: '8px 12px',
            fontFamily: 'var(--font-mono)',
            fontSize: 'var(--text-2xs)',
            lineHeight: 'var(--leading-normal)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
          }}
        >
          {rows}
        </div>
        {lines.length > 0 && (
          <div style={{ flexShrink: 0, alignSelf: 'flex-start', display: 'flex', flexDirection: 'column', gap: 4, margin: 4 }}>
            <button
              type="button"
              className="btn btn-sm"
              title={t('localModels.runLogsExpand')}
              aria-label={t('localModels.runLogsExpand')}
              onClick={() => setOpen(true)}
              style={{ minHeight: 0, height: 22, padding: '0 5px' }}
            >
              <Maximize2 size={12} />
            </button>
          </div>
        )}
      </div>
      {open && (
        <Dialog
          title={title}
          onClose={() => setOpen(false)}
          closeLabel={t('common.close')}
          width={960}
          maxSize={{ width: '92vw', height: '86vh' }}
          headerActions={(
            <>
              {onClear && <ClearRunLogButton onClear={onClear} showLabel />}
              <button type="button" className="btn btn-sm" onClick={() => void copy()} style={{ minHeight: 0, height: 24, padding: '0 8px' }}>
                <Copy size={12} />
                <span>{t('localModels.runCopy')}</span>
              </button>
            </>
          )}
        >
          <div
            ref={scroller}
            tabIndex={0}
            role="log"
            aria-label={title}
            onScroll={(e) => {
              const el = e.currentTarget;
              follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
            }}
            style={{
              flex: '1 1 0',
              minHeight: 0,
              overflowY: 'auto',
              fontFamily: 'var(--font-mono)',
              fontSize: 'var(--text-base)',
              lineHeight: 'var(--leading-snug)',
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
            }}
          >
            {rows}
          </div>
        </Dialog>
      )}
    </>
  );
};
