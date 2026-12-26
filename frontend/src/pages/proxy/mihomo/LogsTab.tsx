import React from 'react';
import { RefreshCw, Trash2 } from 'lucide-react';
import { useMihomoPanel } from './context';
import { ICON_SIZE } from '../../../lib/icon-size';

export const LogsTab: React.FC = () => {
  const { t, clearCoreLogs, coreLogs, logFollowRef, logScrollRef, refreshLogs, status } = useMihomoPanel();
  return (
    <>
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '10px', flex: 1, minHeight: 0 }}>
            <div className="card-header" style={{ marginBottom: 0 }}>
              <div className="card-title">
                <span>{t('proxy.tabLogs')}</span>
                {coreLogs.length > 0 && <span className="badge">{coreLogs.length}</span>}
              </div>
              <div style={{ display: 'flex', gap: '6px' }}>
                <button className="btn btn-sm" onClick={() => void refreshLogs()}>
                  <RefreshCw size={ICON_SIZE['xs']} />
                  <span>{t('common.refresh')}</span>
                </button>
                <button className="btn btn-sm" disabled={coreLogs.length === 0} onClick={() => void clearCoreLogs()}>
                  <Trash2 size={ICON_SIZE['xs']} />
                  <span>{t('common.clear')}</span>
                </button>
              </div>
            </div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
              {t('proxy.logsHint')}
            </div>
            {/* The pane follows the tail unless the operator scrolls up; a
                memory-only ring, so an empty pane after a crash still shows the
                process's last words. */}
            <div
              ref={logScrollRef}
              onScroll={e => {
                const el = e.currentTarget;
                logFollowRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
              }}
              style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '10px 12px', background: 'var(--well-bg)', border: '1px solid var(--card-border)', borderRadius: '8px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', lineHeight: 'var(--leading-normal)'}}
            >
              {coreLogs.length === 0 ? (
                <div style={{ color: 'var(--text-dim)', fontFamily: 'inherit' }}>
                  {status?.adopted && status?.running ? t('proxy.logsAdopted') : t('proxy.logsEmpty')}
                </div>
              ) : coreLogs.map(line => (
                <div
                  key={line.id}
                  style={{
                    display: 'flex',
                    gap: '10px',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    color: line.stream === 'stderr' ? 'var(--accent-rose)' : line.stream === 'gateway' ? 'var(--text-dim)' : 'var(--text)',
                  }}
                >
                  <span style={{ flexShrink: 0, color: 'var(--text-dim)' }}>{new Date(line.ts).toLocaleTimeString()}</span>
                  <span>{line.text}</span>
                </div>
              ))}
            </div>
          </div>
    </>
  );
};
