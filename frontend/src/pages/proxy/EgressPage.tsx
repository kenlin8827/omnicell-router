/**
 * Outbound proxy — the endpoint-selection half of the capability, and the one
 * page for the whole outbound scope.
 *
 * One page-level card fills the page. A single toolbar line holds the master
 * switch and the mode selector; both commit immediately. The selected mode
 * renders the panel below — the URL field (with its own Save button) for
 * `manual`, or ClashPanel for `mihomo` embedded inside the same card and
 * stretched to the remaining height (binary lifecycle, subscriptions, nodes,
 * rules, connectivity checks; ADR-0022 amendment). ClashPanel is its own
 * component with its own `proxy.mihomo` draft and merge-on-write save, so it
 * stays maintainable on its own; the core's lifecycle is independent of the
 * outbound mode (ADR-0022). The retired `/proxy/clash` route redirects here.
 *
 * Both surfaces write the same `proxy:` section of the config file, so a save
 * re-reads the document and merges only the fields owned here.
 */
import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, Save } from 'lucide-react';
import { InfoTip } from '../../components/InfoTip';
import { Switch } from '../../components/Switch';
import { SegGroup } from '../../components/SegGroup';
import { ClashPanel } from './ClashPanel';
import { api } from '../../lib/api';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';

type ProxyMode = 'manual' | 'mihomo';

/** Loose on purpose: the rest of the section (mihomo block, patterns) belongs to
 *  sibling pages and must survive a save here byte-for-byte. */
interface ProxyShape {
  enabled?: boolean;
  mode?: ProxyMode;
  url?: string;
  includes?: string[];
  excludes?: string[];
  mihomo?: Record<string, unknown>;
}

const fieldLabel: React.CSSProperties = {
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
  marginBottom: '4px',
  display: 'block',
};

export const EgressPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const [proxy, setProxy] = useState<ProxyShape | null>(null);
  const proxyRef = useRef<ProxyShape | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  const inflight = useRef(0);

  // Only the fields this page owns enter the dirty check: a node selection saved
  // in the Clash panel must not light up "unsaved changes" here.
  const keyOf = (p: ProxyShape) =>
    JSON.stringify({ enabled: p.enabled ?? false, mode: p.mode ?? 'manual', url: p.url ?? '' });
  const draftKey = proxy ? keyOf(proxy) : null;
  const dirty = savedKey !== null && draftKey !== null && savedKey !== draftKey;

  useEffect(() => {
    api.getConfig().then(cfg => {
      const next = (cfg.proxy || {}) as ProxyShape;
      if (!next.mode) next.mode = 'manual';
      proxyRef.current = next;
      setProxy(next);
      setSavedKey(keyOf(next));
      setLoading(false);
    }).catch(console.error);
  }, []);

  const patch = (partial: Partial<ProxyShape>) => {
    const next = { ...(proxyRef.current || {}), ...partial };
    proxyRef.current = next;
    setProxy(next);
  };

  // Toolbar controls (master switch, mode) apply optimistically and commit in
  // the background on a serialized chain; merge-on-write re-reads the config so
  // a mihomo block or a pattern list edited on a sibling page since this page
  // loaded is not rolled back to a stale copy. Rapid toggles never block input:
  // each queued write reads the latest draft, so the last one wins.
  const persist = (partial: Partial<ProxyShape>, notify: boolean) => {
    if (!proxyRef.current) return;
    const previous = { ...proxyRef.current };
    patch(partial);
    inflight.current += 1;
    setSaving(true);
    saveChain.current = saveChain.current.then(async () => {
      try {
        const cfg = await api.getConfig();
        const latest = (cfg.proxy || {}) as ProxyShape;
        const draft = proxyRef.current || {};
        const next: ProxyShape = {
          ...latest,
          enabled: draft.enabled ?? false,
          mode: draft.mode ?? 'manual',
          url: draft.url ?? '',
        };
        await api.saveConfig({ proxy: next });
        setSavedKey(keyOf(next));
        if (notify) toast.success(t('proxy.savedNotice'));
      } catch (err: any) {
        const cur = proxyRef.current;
        if (cur) {
          const revert: Partial<ProxyShape> = {};
          for (const key of Object.keys(partial) as (keyof ProxyShape)[]) {
            if (cur[key] === partial[key]) (revert as Record<string, unknown>)[key] = previous[key];
          }
          if (Object.keys(revert).length) patch(revert);
        }
        toast.error(err?.message ? String(err.message) : String(err));
      } finally {
        inflight.current -= 1;
        if (inflight.current === 0) setSaving(false);
      }
    });
  };

  const handleSave = () => persist({}, true);

  if (loading || !proxy) {
    return <div style={{ color: 'var(--text-dim)' }}>{t('common.loading')}</div>;
  }

  const mode: ProxyMode = proxy.mode === 'mihomo' ? 'mihomo' : 'manual';
  const showClash = mode === 'mihomo';

  const handleMode = (v: string) => {
    const nextMode = v as ProxyMode;
    if (nextMode === mode) return;
    persist({ mode: nextMode }, false);
  };

  return (
    <div
      className="card"
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: '12px', overflow: 'hidden' }}
    >
      {/* One toolbar line: master switch and mode picker (which also picks the
          panel below); both commit immediately. */}
      <div
        className="card-header"
        style={{ marginBottom: 0, flexShrink: 0, gap: '16px', flexWrap: 'wrap', justifyContent: 'flex-start' }}
      >
        <div className="card-title">
          <ArrowLeftRight size={18} color="var(--accent)" />
          <span>{t('proxy.title')}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'stretch', gap: '10px', flexWrap: 'wrap' }}>
          <label
            style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}
          >
            <span aria-hidden="true" className={`switch-state${proxy.enabled ? ' on' : ''}`}>
              {t(proxy.enabled ? 'proxy.stateOn' : 'proxy.stateOff')}
            </span>
            <Switch
              checked={proxy.enabled ?? false}
              onChange={v => persist({ enabled: v }, false)}
            />
          </label>
          <SegGroup
            value={mode}
            onChange={handleMode}
            options={[
              { value: 'manual', label: t('proxy.modeManual') },
              { value: 'mihomo', label: t('proxy.modeMihomo') },
            ]}
          />
          {mode === 'manual' && <InfoTip text={t('proxy.saveHintMode')} />}
        </div>
      </div>

      {showClash ? (
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <ClashPanel mode={mode} />
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxWidth: '720px' }}>
          <label style={fieldLabel}>{t('proxy.url')}</label>
          <input
            type="text"
            placeholder="http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080"
            value={proxy.url || ''}
            onChange={e => patch({ url: e.target.value })}
            className="input"
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <button className="btn btn-primary btn-sm" onClick={() => void handleSave()} disabled={saving || !dirty}>
              <Save size={14} />
              <span>{t('proxy.saveSettings')}</span>
            </button>
            {dirty && <InfoTip variant="warning" text={t('proxy.unsaved')} />}
          </div>
        </div>
      )}
    </div>
  );
};
