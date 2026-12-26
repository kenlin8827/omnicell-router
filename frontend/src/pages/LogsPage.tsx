import React, { useState, useEffect, useCallback, useRef } from 'react';
import { ScrollText, RefreshCw, Eraser } from 'lucide-react';
import { api, type LogLine } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { useConfirm } from '../components/ConfirmProvider';
import { useToast } from '../components/ToastProvider';
import { Combobox } from '../components/Combobox';
import { Switch } from '../components/Switch';

import { FONT_MONO } from '../lib/fonts';
import { ICON_SIZE } from '../lib/icon-size';
const LEVEL_COLORS: Record<string, string> = {
  trace: 'var(--text-dim)',
  debug: 'var(--text-dim)',
  info: 'var(--accent)',
  warn: 'var(--accent-amber)',
  error: '#ef4444',
  fatal: '#dc2626',
};

const TAIL_OPTIONS = [100, 200, 500, 1000, 2000, 5000];

export const LogsPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const [lines, setLines] = useState<LogLine[]>([]);
  const [file, setFile] = useState('');
  const [exists, setExists] = useState(true);
  const [size, setSize] = useState(0);
  const [tail, setTail] = useState(500);
  const [level, setLevel] = useState<string>('');
  const [q, setQ] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const [loading, setLoading] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getLogs(tail, level || undefined, q || undefined);
      setLines(res.lines);
      setFile(res.file);
      setExists(res.exists);
      setSize(res.size);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  }, [tail, level, q]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    const timer = setInterval(loadData, 3000);
    return () => clearInterval(timer);
  }, [loadData]);

  useEffect(() => {
    if (autoScroll && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [lines, autoScroll]);

  const handleClear = useCallback(async () => {
    const ok = await confirmDialog({
      title: t('logs.clearConfirmTitle'),
      description: t('logs.clearConfirmDesc'),
      danger: true,
      confirmLabel: t('logs.clear'),
    });
    if (!ok) return;
    try {
      const res = await api.clearLogs();
      if (res.warning) toast.error(t('logs.clearWarning') + ' ' + res.warning);
      else if (!res.cleared) toast.info(t('logs.clearNothing'));
      else toast.success(t('logs.clearDone'));
      loadData();
    } catch (err: any) {
      toast.error(t('logs.clearFailed') + ' ' + (err?.message || err));
    }
  }, [confirmDialog, toast, t, loadData]);

  const sizeLabel = size > 1024 * 1024
    ? `${(size / 1024 / 1024).toFixed(2)} MB`
    : size > 1024
      ? `${(size / 1024).toFixed(1)} KB`
      : `${size} B`;

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="card-header">
        <div className="card-title">
          <ScrollText size={ICON_SIZE['lg']} color="var(--accent)" />
          <span>{t('logs.title')}</span>
          {exists && (
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontFamily: FONT_MONO, marginLeft: '8px' }}>
              {file} · {sizeLabel}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <button className="btn btn-sm btn-danger" onClick={handleClear} disabled={!exists || loading}>
            <Eraser size={ICON_SIZE['xs']} />
            <span>{t('logs.clear')}</span>
          </button>
          <button className="btn btn-sm" onClick={loadData} disabled={loading}>
            <RefreshCw size={ICON_SIZE['xs']} style={loading ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
            <span>{t('logs.refresh')}</span>
          </button>
        </div>
      </div>

      {/* Toolbar */}
      <div style={{ display: 'flex', gap: '8px', padding: '0 14px 12px 14px', flexWrap: 'wrap', alignItems: 'center' }}>
        <Combobox
          value={level}
          onChange={setLevel}
          options={[
            { value: '', label: t('logs.levelAll') },
            { value: 'info', label: 'INFO+' },
            { value: 'warn', label: 'WARN+' },
            { value: 'error', label: 'ERROR+' },
          ]}
          style={{ fontSize: 'var(--text-sm)', padding: '5px 10px', width: '140px' }}
        />
        <Combobox
          value={String(tail)}
          onChange={v => setTail(parseInt(v, 10))}
          options={TAIL_OPTIONS.map(n => ({ value: String(n), label: t('logs.tailLines').replace('{n}', String(n)) }))}
          style={{ fontSize: 'var(--text-sm)', padding: '5px 10px', width: '150px' }}
        />
        <input
          type="text"
          className="input"
          value={q}
          onChange={e => setQ(e.target.value)}
          placeholder={t('logs.searchPlaceholder')}
          style={{ fontSize: 'var(--text-sm)', padding: '5px 10px', flex: 1, minWidth: '180px' }}
        />
        <label
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            // Match the 30px height of the neighbouring `.btn-sm` controls so
            // the switch sits on their line and keeps a 30px hit area.
            minHeight: 30,
            padding: '0 6px',
            fontSize: 'var(--text-xs)',
            color: autoScroll ? 'var(--text-main)' : 'var(--text-dim)',
            cursor: 'pointer',
            userSelect: 'none',
            whiteSpace: 'nowrap',
          }}
        >
          <Switch size="sm" checked={autoScroll} onChange={setAutoScroll} />
          <span>{t('logs.autoScroll')}</span>
        </label>
      </div>

      {/* Body */}
      {!exists ? (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '32px 14px', textAlign: 'center', color: 'var(--text-dim)', fontSize: 'var(--text-md)' }}>
          <div style={{ marginBottom: '6px' }}>{t('logs.noFile')}</div>
          <div style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)' }}>{file}</div>
        </div>
      ) : (
        <div
          ref={bodyRef}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            background: 'var(--bg-elev)',
            borderTop: '1px solid var(--divider)',
            padding: '8px 0',
          }}
        >
          {lines.length === 0 ? (
            <div style={{ padding: '24px', textAlign: 'center', color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>
              {t('logs.empty')}
            </div>
          ) : (
            lines.map((line, idx) => (
              <div
                key={idx}
                style={{
                  display: 'flex',
                  gap: '10px',
                  padding: '2px 14px',
                  fontFamily: FONT_MONO,
                  fontSize: 'var(--text-sm)',
                  lineHeight: 'var(--leading-normal)',
                  borderBottom: '1px solid var(--divider)',
                }}
              >
                {line.time !== undefined && (
                  <span style={{ color: 'var(--text-dim)', flexShrink: 0 }}>
                    {new Date(line.time).toLocaleTimeString('en-US', { hour12: false })}.
                    {String(line.time % 1000).padStart(3, '0')}
                  </span>
                )}
                {line.level && (
                  <span
                    style={{
                      color: LEVEL_COLORS[line.level] || 'var(--text-dim)',
                      fontWeight: 'var(--font-semibold)',
                      minWidth: '44px',
                      flexShrink: 0,
                    }}
                  >
                    {line.level.toUpperCase()}
                  </span>
                )}
                <span style={{ flex: 1, wordBreak: 'break-all', color: 'var(--text-muted)', whiteSpace: 'pre-wrap' }}>
                  {line.msg ?? line.raw}
                </span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
