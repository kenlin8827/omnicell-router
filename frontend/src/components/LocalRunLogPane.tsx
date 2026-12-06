/**
 * The local-run / build log well. The inline box stays a 260px preview; the
 * enlarge button opens the same lines in a dialog at a readable size. Run
 * logs replay from the runner's on-disk snapshot (ADR-0043 §5); build logs
 * stay memory-only.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Copy, Maximize2 } from 'lucide-react';
import type { LocalRunLogLine } from '../lib/api';
import { copyToClipboard } from '../lib/clipboard';
import { useI18n } from '../i18n/I18nContext';
import { Dialog } from './Dialog';
import { useToast } from './ToastProvider';

const lineColor = (stream: LocalRunLogLine['stream']): string =>
  stream === 'stderr' ? 'var(--accent-amber)' : stream === 'gateway' ? 'var(--text-dim)' : 'var(--text-main)';

export const LocalRunLogPane: React.FC<{
  lines: LocalRunLogLine[];
  /** Dialog title — the drawer's own label (`runLogs` / `runBuildLogs`). */
  title: string;
}> = ({ lines, title }) => {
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
          <button
            type="button"
            className="btn btn-sm"
            title={t('localModels.runLogsExpand')}
            aria-label={t('localModels.runLogsExpand')}
            onClick={() => setOpen(true)}
            style={{ flexShrink: 0, alignSelf: 'flex-start', margin: 4, minHeight: 0, height: 22, padding: '0 5px' }}
          >
            <Maximize2 size={12} />
          </button>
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
            <button type="button" className="btn btn-sm" onClick={() => void copy()} style={{ minHeight: 0, height: 24, padding: '0 8px' }}>
              <Copy size={12} />
              <span>{t('localModels.runCopy')}</span>
            </button>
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
