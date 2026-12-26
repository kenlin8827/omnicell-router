/**
 * Outbound proxy — the endpoint-selection half of the capability, and the one
 * page for the whole outbound scope.
 *
 * One page-level card fills the page. A single toolbar line holds the master
 * switch and the mode selector; both commit immediately. The selected mode
 * renders the panel below — the URL field (with its own Save button) for
 * `manual`, or MihomoPanel for `mihomo` embedded inside the same card and
 * stretched to the remaining height (binary lifecycle, subscriptions, nodes,
 * rules, connectivity checks; ADR-0022 amendment). MihomoPanel is its own
 * component with its own `proxy.mihomo` draft and merge-on-write save, so it
 * stays maintainable on its own; the core's lifecycle is independent of the
 * outbound mode (ADR-0022). Retired addresses (`/proxy/clash`, `/proxy-clash`
 * and the `/proxy/egress/clash/<section>` spelling) redirect here.
 *
 * Each proxy core section is a sub-route (`/proxy/egress/mihomo/<section>`);
 * manual mode keeps the bare `/proxy/egress` address, while proxy core mode
 * canonicalizes the bare path to `/proxy/egress/mihomo/dashboard`. Unknown
 * segments fall back to the dashboard, matching the other routed-tab pages in
 * the console.
 *
 * Both surfaces write the same `proxy:` section of the config file, so a save
 * re-reads the document and merges only the fields owned here.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Send, Save } from 'lucide-react';
import { InfoTip } from '../../components/InfoTip';
import { Switch } from '../../components/Switch';
import { SegGroup } from '../../components/SegGroup';
import { MihomoPanel } from './MihomoPanel';
import { MIHOMO_EGRESS_PATH, mihomoTabPath, parseEgressRoute } from './mihomo/shared';
import { api } from '../../lib/api';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';
import { ICON_SIZE } from '../../lib/icon-size';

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

/** Shared height for the header toolbar controls: the standard `md` tier
 *  (36px, same as `.btn` / `.input` / `--control-h-md`). Pinned on the switch's
 *  row and the mode SegGroup so they stay edge-aligned; matches the panel's own
 *  `md` switches and fields rather than sitting a step short of them. The `md`
 *  switch body (30px) is centred inside that frame. */
const TOOLBAR_CONTROL_HEIGHT = 36;

export const EgressPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const navigate = useNavigate();
  const { '*': splat } = useParams();
  const [proxy, setProxy] = useState<ProxyShape | null>(null);
  const proxyRef = useRef<ProxyShape | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  const inflight = useRef(0);

  // Only the fields this page owns enter the dirty check: a node selection saved
  // in the proxy core panel must not light up "unsaved changes" here.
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

  // Keep the URL and the visible panel aligned: manual mode owns the bare
  // address, proxy core mode owns an explicit `/mihomo/<section>` segment (the
  // retired `/clash/<section>` spelling rewrites to it). Runs after the config
  // resolves so a deep link under the wrong mode corrects itself once.
  useEffect(() => {
    if (loading || !proxy) return;
    const route = parseEgressRoute(splat);
    const mode: ProxyMode = proxy.mode === 'mihomo' ? 'mihomo' : 'manual';
    if (mode === 'manual') {
      if (route.kind !== 'root') navigate(MIHOMO_EGRESS_PATH, { replace: true });
      return;
    }
    if (route.kind !== 'mihomo') navigate(mihomoTabPath('dashboard'), { replace: true });
    else if (route.legacy) navigate(mihomoTabPath(route.tab), { replace: true });
  }, [loading, proxy, splat, navigate]);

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
  const showMihomo = mode === 'mihomo';

  const handleMode = (v: string) => {
    const nextMode = v as ProxyMode;
    if (nextMode === mode) return;
    persist({ mode: nextMode }, false);
  };

  return (
    <div
      className="card"
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: '18px', overflow: 'hidden' }}
    >
      {/* One toolbar line: master switch and mode picker (which also picks the
          panel below); both commit immediately. */}
      <div
        className="card-header"
        style={{ marginBottom: 0, flexShrink: 0, gap: '16px', flexWrap: 'wrap', justifyContent: 'flex-start' }}
      >
        <div className="card-title">
          <Send size={ICON_SIZE['lg']} color="var(--accent)" />
          <span>{t('proxy.title')}</span>
        </div>
        <div className="egress-toolbar" style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <label
            style={{ display: 'inline-flex', alignItems: 'center', gap: '10px', height: TOOLBAR_CONTROL_HEIGHT, cursor: 'pointer' }}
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
            size="md"
            value={mode}
            onChange={handleMode}
            height={TOOLBAR_CONTROL_HEIGHT}
            options={[
              { value: 'manual', label: t('proxy.modeManual') },
              { value: 'mihomo', label: t('proxy.modeMihomo') },
            ]}
          />
          {mode === 'manual' && <InfoTip text={t('proxy.saveHintMode')} />}
        </div>
        {/* MihomoPanel portals its live-node pill here, at the header's leading
            edge: controls stay left, status answers on the right. */}
        {showMihomo && (
          <div
            ref={setHeaderSlot}
            style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', minWidth: 0, maxWidth: '100%' }}
          />
        )}
      </div>

      {showMihomo ? (
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <MihomoPanel mode={mode} headerSlot={headerSlot} />
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', maxWidth: '720px', paddingTop: '6px' }}>
          <label style={fieldLabel}>{t('proxy.url')}</label>
          <input
            type="text"
            placeholder="http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080"
            value={proxy.url || ''}
            onChange={e => patch({ url: e.target.value })}
            className="input"
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', paddingTop: '4px' }}>
            <button className="btn btn-primary" onClick={() => void handleSave()} disabled={saving || !dirty}>
              <Save size={ICON_SIZE['sm']} />
              <span>{t('proxy.saveSettings')}</span>
            </button>
            {dirty && <InfoTip variant="warning" text={t('proxy.unsaved')} />}
          </div>
        </div>
      )}
    </div>
  );
};
