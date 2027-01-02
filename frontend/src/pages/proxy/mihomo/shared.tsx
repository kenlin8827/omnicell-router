/** Shared types, constants and small presentational helpers for the proxy core panel. */
import React from 'react';
import { CheckCircle2, Globe, XCircle, Loader2 } from 'lucide-react';
import { BrandIcon } from '../../../components/BrandIcons';
import { InfoTip } from '../../../components/InfoTip';
import { ProviderLogo } from '../../../components/ProviderLogo';
import { logoPlateStyle } from '../../../lib/logo-plate';
import { DEFAULT_MIHOMO_TEST_URL } from '../../../lib/defaults';
import type { MihomoCustomRule, MihomoDnsConfig, MihomoGroupType, MihomoLoadBalanceStrategy, MihomoManualNode, MihomoNodeSource, MihomoProxyGroupConfig, MihomoRuleProvider, MihomoRoutingMode, MihomoSubscription } from '../../../lib/api';
import { delayColor } from '../../../lib/delay';
import { useI18n } from '../../../i18n/I18nContext';
import { ICON_SIZE } from '../../../lib/icon-size';

export type ProxyMode = 'url' | 'mihomo';
export type Tab = 'dashboard' | 'general' | 'groups' | 'subscriptions' | 'nodes' | 'rules' | 'dns' | 'logs';

export const MIHOMO_EGRESS_PATH = '/proxy/egress';

/** Proxy core sections live under `/proxy/egress/mihomo/<section>`, so the URL
 *  names which surface owns the section while staying under the one outbound
 *  page. `/proxy/egress/clash/<section>` is the retired spelling: parsed here so
 *  EgressPage can redirect it to the canonical address. */
export const MIHOMO_SECTION_PATH = `${MIHOMO_EGRESS_PATH}/mihomo`;

export const isMihomoTab = (value: string | undefined): value is Tab =>
  value === 'dashboard' || value === 'general' || value === 'groups' || value === 'subscriptions'
  || value === 'nodes' || value === 'rules' || value === 'dns' || value === 'logs';

export const mihomoTabPath = (tab: Tab): string => `${MIHOMO_SECTION_PATH}/${tab}`;

export type EgressRoute =
  | { kind: 'root' }
  | { kind: 'mihomo'; tab: Tab; legacy?: boolean; openTest?: boolean }
  | { kind: 'invalid' };

/** Parse the `*` splat below `/proxy/egress`. Only the bare page and an explicit
 *  `/mihomo/<valid section>` are canonical; the retired `/clash/<valid section>`
 *  spelling resolves to the same tab flagged `legacy` so EgressPage rewrites
 *  the address. The retired `test` section (endpoint probe now a dialog on the
 *  nodes page) lands on nodes flagged `openTest` so old links still open it.
 *  Everything else is normalized by EgressPage (`root` in URL mode, dashboard
 *  in proxy core mode). */
export const parseEgressRoute = (splat: string | undefined): EgressRoute => {
  const segments = (splat ?? '').split('/').filter(Boolean);
  if (segments.length === 0) return { kind: 'root' };
  if (segments.length === 2 && (segments[0] === 'mihomo' || segments[0] === 'clash')) {
    if (segments[1] === 'test') return { kind: 'mihomo', tab: 'nodes', legacy: true, openTest: true };
    if (isMihomoTab(segments[1])) return { kind: 'mihomo', tab: segments[1], legacy: segments[0] === 'clash' };
  }
  return { kind: 'invalid' };
};

/** Which route an endpoint probe takes: through a proxy core node, or the
 *  machine's own egress (the OS system proxy when set, direct otherwise). */
export type ProbeRoute = 'tunnel' | 'machine';

/** One connectivity-check outcome, keyed by `<route>|<url>` in `urlProbes` so
 *  switching routes never erases the other route's answer. `via`/`proxy` say how
 *  the machine route left this box: directly, or through the OS system proxy. */
export type UrlProbe = { state: 'testing' | 'ok' | 'fail'; ms?: number; node?: string; via?: 'direct' | 'system-proxy'; proxy?: string; error?: string };

/** Rule types the renderer can evaluate. GEOIP / GEOSITE need the geo
 *  databases the proxy core panel downloads (the backend refuses to save or
 *  start a geo-rule list without them). The backend drops anything outside
 *  this list, so the editor must not offer it either. */
export const RULE_TYPE_OPTIONS: { value: string; label: string }[] = [
  { value: 'DOMAIN', label: 'DOMAIN' },
  { value: 'DOMAIN-SUFFIX', label: 'DOMAIN-SUFFIX' },
  { value: 'DOMAIN-KEYWORD', label: 'DOMAIN-KEYWORD' },
  { value: 'IP-CIDR', label: 'IP-CIDR' },
  { value: 'IP-CIDR6', label: 'IP-CIDR6' },
  { value: 'GEOIP', label: 'GEOIP' },
  { value: 'GEOSITE', label: 'GEOSITE' },
  { value: 'RULE-SET', label: 'RULE-SET' },
  { value: 'DST-PORT', label: 'DST-PORT' },
  { value: 'SRC-PORT', label: 'SRC-PORT' },
  { value: 'PROCESS-NAME', label: 'PROCESS-NAME' },
  { value: 'PROCESS-PATH', label: 'PROCESS-PATH' },
];

/** Payload syntax differs per type; an example beats an empty box. */
export const RULE_PAYLOADS: Record<string, string> = {
  DOMAIN: 'example.com',
  'DOMAIN-SUFFIX': 'example.com',
  'DOMAIN-KEYWORD': 'google',
  'IP-CIDR': '192.168.0.0/16',
  'IP-CIDR6': '2001:db8::/32',
  GEOIP: 'CN',
  GEOSITE: 'cn',
  'RULE-SET': 'provider-id',
  'DST-PORT': '443',
  'SRC-PORT': '1024-65535',
  'PROCESS-NAME': 'chrome.exe',
  'PROCESS-PATH': 'C:/Apps/app.exe',
};

export interface ProxyShape {
  enabled?: boolean;
  mode?: ProxyMode;
  url?: string;
  includes?: string[];
  excludes?: string[];
  mihomo?: {
    /** Derived by the backend from `proxy.mode`; read-only here. */
    enabled?: boolean;
    /** Whether the core should be RUNNING — orthogonal to `mode`. Tri-state:
     *  absent = follow the mode (pre-split behaviour). */
    autoStart?: boolean;
    binaryPath?: string;
    mixedPort?: number;
    controllerPort?: number;
    controllerSecret?: string;
    subscriptions?: MihomoSubscription[];
    selectedGroup?: string;
    selectedNodes?: Record<string, string>;
    groups?: MihomoProxyGroupConfig[];
    routingMode?: MihomoRoutingMode;
    groupType?: MihomoGroupType;
    groupStrategy?: MihomoLoadBalanceStrategy;
    mainGroupGroups?: string[];
    groupInterval?: number;
    groupTolerance?: number;
    /** Health-check / delay-test URL; absent = the factory default. */
    testUrl?: string;
    /** Operator-authored rules, rendered ahead of the final MATCH. */
    rules?: MihomoCustomRule[];
    /** Fallback target for the final MATCH rule (default `'PROXY'`). */
    matchTarget?: string;
    /** Offline-managed rule-set providers referenced by RULE-SET rows. */
    ruleProviders?: MihomoRuleProvider[];
    /** Hand-authored nodes written into the generated config (ADR-0022). */
    manualNodes?: MihomoManualNode[];
    /** Upstream DNS + leak policy written into the generated config. */
    dns?: MihomoDnsConfig;
  };
}

export const fieldLabel: React.CSSProperties = {
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
  marginBottom: '4px',
  display: 'block',
};

/** The custom-rule row grid, shared by its header and its edit rows so the two
 *  never drift apart. `minmax(0, 1fr)` — not `1fr` — for the payload cell: an
 *  `<input>` carries a browser min-width (~20 characters), which cannot shrink
 *  and used to push the move/delete buttons past the card's right edge. The
 *  action cell is `auto` so the three buttons always fit their own track. */
/** Filter value that groups every row without a provenance label. */
// The rules cards own their vertical rhythm: every child shares one centre line and
// the parent's flex gap supplies the space below the header, so `.card-header`'s
// own 12px trail (meant for cards whose body is not a flex column) is dropped.
// Every cell carries the head's own horizontal padding: the head row is a separate
// table, so a body cell without it shifts its content 10px away from the label above.
export const RULE_CELL: React.CSSProperties = { padding: '6px 10px' };

export const RULES_CARD_HEADER: React.CSSProperties = {
  marginBottom: 0,
  minHeight: 32,
  alignItems: 'center',
};
export const MANUAL_RULE_SOURCE = '__manual__';
export const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

/** Candidate endpoints for the endpoint connectivity dialog. The built-in
 *  presets are a catalogue; operator-added sites live beside them in this
 *  browser only. The field stays free text either way, because the right
 *  endpoint is whatever is reachable from BOTH this machine and the selected
 *  nodes. Google's two presets carry the official multicolor G
 *  (`google.color.svg`); Gemini keeps the provider glyph, which IS the Gemini
 *  sparkle. A custom site has no brand glyph, so it gets a neutral globe on
 *  the same plate. */
export type EndpointMark = { kind: 'provider'; id: string } | { kind: 'brand'; name: string } | { kind: 'globe' };
export type TestSite = { id: string; label: string; url: string; logo: EndpointMark };
/** An operator-defined test site. The label is optional on input and falls
 *  back to the host, so every stored site has both. */
export type CustomTestSite = { id: string; label: string; url: string };
export const TEST_URL_PRESETS: TestSite[] = [
  { id: 'google204', label: 'Google 204', url: DEFAULT_MIHOMO_TEST_URL, logo: { kind: 'brand', name: 'google' } },
  { id: 'google', label: 'Google', url: 'https://www.google.com', logo: { kind: 'brand', name: 'google' } },
  { id: 'youtube', label: 'YouTube', url: 'https://www.youtube.com/generate_204', logo: { kind: 'brand', name: 'youtube' } },
  { id: 'cloudflare204', label: 'Cloudflare 204', url: 'https://cp.cloudflare.com/generate_204', logo: { kind: 'provider', id: 'cloudflare-workers-ai' } },
  { id: 'github', label: 'GitHub', url: 'https://github.com', logo: { kind: 'brand', name: 'github' } },
  { id: 'x', label: 'X (Twitter)', url: 'https://x.com', logo: { kind: 'brand', name: 'x' } },
  { id: 'telegram', label: 'Telegram', url: 'https://telegram.org', logo: { kind: 'brand', name: 'telegram' } },
  { id: 'discord', label: 'Discord', url: 'https://discord.com', logo: { kind: 'brand', name: 'discord' } },
  { id: 'wikipedia', label: 'Wikipedia', url: 'https://www.wikipedia.org', logo: { kind: 'brand', name: 'wikipedia' } },
  { id: 'steam', label: 'Steam', url: 'https://store.steampowered.com', logo: { kind: 'brand', name: 'steam' } },
  { id: 'openai', label: 'OpenAI', url: 'https://api.openai.com/v1/models', logo: { kind: 'provider', id: 'openai' } },
  { id: 'anthropic', label: 'Anthropic', url: 'https://api.anthropic.com/v1/models', logo: { kind: 'provider', id: 'anthropic' } },
  { id: 'gemini', label: 'Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/models', logo: { kind: 'provider', id: 'google' } },
];

/** A short default roster — the full catalogue stays one tick away in the
 *  manage dialog instead of turning the tab into a wall of cards. */
export const DEFAULT_TEST_PRESET_IDS = ['google204', 'cloudflare204', 'github', 'openai', 'anthropic', 'gemini'];
/** Browser-local site preferences. The selection key predates custom sites and
 *  keeps its name so an existing selection survives the upgrade. */
export const TEST_SITES_STORAGE_KEY = 'ocr_proxy_test_presets';
export const CUSTOM_TEST_SITES_STORAGE_KEY = 'ocr_proxy_test_custom_sites';
const CUSTOM_SITE_LOGO: EndpointMark = { kind: 'globe' };
/** Custom site ids carry a prefix no preset uses, so the two rosters can
 *  never collide and a stored selection stays unambiguous. */
export const CUSTOM_SITE_ID = 'custom:';
export const newCustomTestSiteId = (): string =>
  `${CUSTOM_SITE_ID}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** The full site roster in display order: built-in presets first, then the
 *  operator's own sites in the order they were added. */
export const allTestSites = (customSites: readonly CustomTestSite[]): TestSite[] => [
  ...TEST_URL_PRESETS,
  ...customSites.map(site => ({ ...site, logo: CUSTOM_SITE_LOGO })),
];

/** Browser-local visibility preference. Absent or malformed = defaults; an
 *  explicit `[]` stays empty (the operator unticked everything on purpose).
 *  Ids are not validated here because custom ids are only known to the caller;
 *  unknown ids are dropped when the roster is assembled. */
export const loadVisibleTestSiteIds = (): string[] => {
  try {
    const raw = localStorage.getItem(TEST_SITES_STORAGE_KEY);
    if (raw === null) return [...DEFAULT_TEST_PRESET_IDS];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_TEST_PRESET_IDS];
    return Array.from(new Set(parsed.filter((v): v is string => typeof v === 'string' && v !== '')));
  } catch {
    return [...DEFAULT_TEST_PRESET_IDS];
  }
};

/** Browser-local custom sites. Malformed entries are dropped one by one, so a
 *  single damaged row never wipes the operator's list. */
export const loadCustomTestSites = (): CustomTestSite[] => {
  try {
    const raw = localStorage.getItem(CUSTOM_TEST_SITES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const sites: CustomTestSite[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const { id, label, url } = item as Record<string, unknown>;
      if (typeof id !== 'string' || typeof label !== 'string' || typeof url !== 'string') continue;
      const normalized = normalizeTestSiteUrl(url);
      if (!id.startsWith(CUSTOM_SITE_ID) || !normalized) continue;
      if (sites.some(site => site.id === id || site.url === normalized)) continue;
      sites.push({ id, label: label.trim() || endpointHost(normalized), url: normalized });
    }
    return sites;
  } catch {
    return [];
  }
};

export const persistTestSites = (visibleIds: string[], customSites: CustomTestSite[]): void => {
  try {
    localStorage.setItem(TEST_SITES_STORAGE_KEY, JSON.stringify(visibleIds));
    localStorage.setItem(CUSTOM_TEST_SITES_STORAGE_KEY, JSON.stringify(customSites));
  } catch { /* best-effort */ }
};

/** Parse an operator-typed address into a probe URL. Only http(s) targets with
 *  a host and no embedded credentials are accepted (the backend's
 *  `parseRequestTestUrl` refuses the same shapes); a bare host gets `https://`
 *  prepended. Returns the canonical href (`new URL` normalisation) or null
 *  when invalid. */
export const normalizeTestSiteUrl = (input: string): string | null => {
  const raw = input.trim();
  if (!raw) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
};

/** Card subtitle: the host the probe will actually reach. */
export const endpointHost = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Endpoint mark at one weight for both sources: ProviderLogo draws its own
 *  plate, so a colored brand icon gets the identical plate (a bare `img` would
 *  read as a different size in the same grid). `globe` is the neutral mark of
 *  an operator-defined site, which has no brand glyph. */
export const EndpointLogo: React.FC<{ mark: EndpointMark; size?: number }> = ({ mark, size = ENDPOINT_LOGO_PX }) => {
  if (mark.kind === 'provider') return <ProviderLogo providerId={mark.id} logoMap={{}} size={size} />;
  if (mark.kind === 'globe') {
    return (
      <div style={logoPlateStyle(size)}>
        <Globe size={Math.round(size * 0.56)} style={{ color: 'var(--text-dim)' }} />
      </div>
    );
  }
  return (
    <div
      style={logoPlateStyle(size)}
    >
      <BrandIcon name={mark.name} size={Math.round(size * 0.72)} fallback={null} />
    </div>
  );
};

/** Endpoint mark size: one constant so every card's plate stays identical. */
export const ENDPOINT_LOGO_PX = 48;

/** The answer to a reachability probe, spelled once. Every place that asks the
 *  question — a preset card or the custom endpoint row — must render the same
 *  outcome line, or the operator reads two different vocabularies for one
 *  measurement. `route` picks the wording: `ms` is a round trip through the
 *  tunnel, or the machine's own egress. */
export const ProbeStatus: React.FC<{ probe?: UrlProbe; route: ProbeRoute }> = ({ probe, route }) => {
  const { t } = useI18n();
  const okKey = route === 'machine' ? 'proxy.connMachineOk' : 'proxy.connOk';
  const failKey = route === 'machine' ? 'proxy.connMachineFail' : 'proxy.connFail';
  const timedOut = probe?.error === 'timeout';
  const errorText = timedOut ? t('proxy.testUrlTimeout') : (probe?.error ?? 'error');
  // Untested: keep the line's height so a result landing later does not shift
  // the card, but paint nothing — a lone "—" reads as a missing value, not as
  // "not probed yet", and it was the noisiest mark on every untested card.
  if (!probe) return <div aria-hidden style={{ minHeight: 18 }} />;
  return (
    <div style={{ minHeight: 18, fontSize: 'var(--text-xs)', display: 'flex', alignItems: 'center', gap: 6 }} title={timedOut ? undefined : probe?.error}>
      {probe?.state === 'testing' && <><Loader2 size={ICON_SIZE['xs']} style={SPIN} /><span style={{ color: 'var(--text-dim)' }}>{t('proxy.testUrlRunning')}</span></>}
      {probe?.state === 'ok' && (
        <>
          <CheckCircle2 size={ICON_SIZE['sm']} style={{ color: 'var(--accent-emerald)' }} />
          <span style={{ color: delayColor({ state: 'measured', ms: probe.ms, at: 0 }), fontVariantNumeric: 'tabular-nums' }}>
            {t(okKey, { ms: probe.ms ?? 0 })}
          </span>
          {route === 'machine' && probe.proxy && (
            <span style={{ color: 'var(--text-dim)' }}>{t('proxy.connMachineViaProxy', { proxy: probe.proxy })}</span>
          )}
        </>
      )}
      {probe?.state === 'fail' && (
        <>
          <XCircle size={ICON_SIZE['sm']} style={{ color: 'var(--accent-rose)' }} />
          <span style={{ color: 'var(--accent-rose)' }}>{t(failKey, { error: errorText })}</span>
          {timedOut && (
            <InfoTip text={t(route === 'machine' ? 'proxy.testUrlTimeoutMachineHint' : 'proxy.testUrlTimeoutHint')} />
          )}
          {route === 'machine' && probe.proxy && (
            <span style={{ color: 'var(--text-dim)' }}>{t('proxy.connMachineViaProxy', { proxy: probe.proxy })}</span>
          )}
        </>
      )}
    </div>
  );
};

/** Header of one `.sub-card` block on a proxy core tab: icon + label, so every
 *  section reads at the same weight instead of the old flat run of fields. */
export const sectionTitle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  fontSize: 'var(--text-md)',
  fontWeight: 'var(--font-semibold)',
};

/** Backend mihomo codes → localized copy. The sidecar/binary layers speak
 *  English codes; the console never shows their raw message. */
export const CORE_ERROR_KEYS: Record<string, string> = {
  'not-running': 'proxy.notRunning',
  'ambiguous-node': 'proxy.nodeAmbiguous',
  'dns-timeout': 'proxy.dnsTestTimeout',
  'dns-disabled': 'proxy.dnsTestDisabled',
  'ip-purity-timeout': 'proxy.ipPurityTimeout',
  'ip-purity-proxy': 'proxy.ipPurityProxyFailed',
  'ip-purity-upstream': 'proxy.ipPurityFailed',
  timeout: 'proxy.nodeTestTimeout',
  disabled: 'proxy.errDisabled',
  'port-collision': 'proxy.errPortCollision',
  'port-in-use': 'proxy.errPortInUse',
  'import-failed': 'proxy.errImport',
  'geo-missing': 'proxy.errGeoMissing',
  'geo-download-failed': 'proxy.errGeoDownload',
  'geo-download-too-large': 'proxy.errGeoDownload',
  'ruleset-missing': 'proxy.errRuleSetMissing',
  'ruleset-in-use': 'proxy.errRuleSetInUse',
  'ruleset-download-failed': 'proxy.errRuleSetDownload',
  'ruleset-download-too-large': 'proxy.errRuleSetDownload',
  'ruleset-invalid-content': 'proxy.errRuleSetInvalidContent',
  'dns-country-required': 'proxy.dnsDirectCountryRequired',
  // Endpoint names must share the mihomo group-name charset so a route target
  // survives a mode switch (ADR-0022 amendment 2026-12-28).
  'endpoint-name-invalid': 'proxy.endpointNameInvalid',
  'group-empty': 'proxy.errGroupEmpty',
  'group-cycle': 'proxy.errGroupCycle',
  'group-mixed-subscription': 'proxy.errGroupMixedSub',
  'group-invalid': 'proxy.errGroupInvalid',
  'binary-missing': 'proxy.errBinaryMissing',
  'spawn-failed': 'proxy.errStart',
  'reload-failed': 'proxy.errReload',
  'release-lookup-failed': 'proxy.errInstall',
  'download-failed': 'proxy.errInstall',
  'download-too-large': 'proxy.errInstall',
  // An interrupted transfer and a bad checksum are different complaints: the
  // first is retryable (the next click resumes from the `.part`), the second
  // means the host served something that is not the published release file.
  // A cancel is an interruption too, so it must never read as a failure.
  'download-incomplete': 'proxy.errInstallInterrupted',
  'download-aborted': 'proxy.errInstallInterrupted',
  'checksum-failed': 'proxy.errInstallChecksum',
  'asset-missing': 'proxy.errUnsupported',
  'unsupported-platform': 'proxy.errUnsupported',
  'unpack-failed': 'proxy.errUnpack',
  // Lifecycle failures the sidecar reports as a plain result. Without these the
  // toast would print the backend's English diagnostic instead of localized copy.
  'not-ready': 'proxy.errNotReady',
  'probe-blocked': 'proxy.errProbeBlocked',
  'spawn-exited': 'proxy.errSpawnExited',
  'kill-failed': 'proxy.errKillFailed',
  'pid-unknown': 'proxy.errPidUnknown',
  unauthorized: 'proxy.errUnauthorized',
  'node-not-found': 'proxy.nodeNotFound',
  'no-node': 'proxy.nodeNone',
};

/** Localized copy for a thrown error or failed result that speaks a mapped
 *  backend code (`code` from save-config 400s, `reasonCode` from OcApiError),
 *  or undefined when no key covers it — callers then show the raw message.
 *  Both egress modes and the core panel share this so the console never leaks
 *  the backend's English diagnostics. */
export function coreErrorText(
  err: { code?: unknown; reasonCode?: unknown } | null | undefined,
  t: (key: string) => string,
): string | undefined {
  const code = typeof err?.code === 'string' ? err.code : typeof err?.reasonCode === 'string' ? err.reasonCode : undefined;
  const key = code ? CORE_ERROR_KEYS[code] : undefined;
  return key ? t(key) : undefined;
}

/** Stable filter key for a node origin: subscriptions are keyed by their id,
 *  manual/built-in rows by their kind. */
export function nodeSourceKey(source: MihomoNodeSource): string {
  return source.kind === 'subscription' ? `sub:${source.id ?? ''}` : source.kind;
}

/** Rule-set byte size for provider rows, catalog entries and content pages. */
export const formatSize = (bytes: number): string => {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
};
