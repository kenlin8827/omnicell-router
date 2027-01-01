/**
 * Generated mihomo proxy core config (ADR-0022).
 *
 * The file is the sidecar's runtime config, not the gateway's config.yaml.
 * Subscription URLs and the controller secret belong in that file — mihomo
 * cannot fetch a provider or authenticate its controller without them — and
 * must not be copied into logs. `mihomoConfigSummary` is the only string
 * that is safe to log.
 */
import { parse, stringify } from 'yaml';
import net from 'node:net';
import {
  DEFAULT_MIHOMO_GROUP,
  PRIMARY_PROXY_TARGET,
  DEFAULT_MIHOMO_GROUP_INTERVAL_SEC,
  DEFAULT_MIHOMO_GROUP_TOLERANCE_MS,
  DEFAULT_MIHOMO_SUB_INTERVAL_SEC,
  DEFAULT_MIHOMO_TEST_URL,
  MIHOMO_GROUP_INTERVAL_MAX_SEC,
  MIHOMO_GROUP_INTERVAL_MIN_SEC,
} from '../config/defaults.js';
import type {
  MihomoCustomRule,
  MihomoDnsConfig,
  MihomoGroupType,
  MihomoLoadBalanceStrategy,
  MihomoManualNode,
  MihomoProxyGroupConfig,
  MihomoRuleProvider,
  MihomoRuleTarget,
  MihomoSubscription,
} from '../config/types.js';
import {
  sanitizeMihomoDnsDirectCountry,
  sanitizeMihomoDnsDirectNameservers,
  sanitizeMihomoDnsNameservers,
  sanitizeMihomoDnsSplitMode,
} from './mihomo-dns.js';
import { renderableSubscriptionIds, resolveRenderableGroups, sanitizeGroupType, sanitizeLoadBalanceStrategy } from './mihomo-groups.js';
import { manualNodeMapping } from './manual-node-spec.js';
import { mihomoAuthParts, mihomoMixedAuthEntry, mihomoRouteAuthEntry, mihomoRouteAuthParts, mihomoTunUpstreamAuthParts, MIHOMO_ROUTE_USER_PREFIX, MIHOMO_TUN_UPSTREAM_USER_PREFIX } from './mihomo-auth.js';
import { ruleSetRelativePath } from './mihomo-rulesets.js';

// The field table in `manual-node-spec` owns both directions; these names stay
// re-exported here because the generated-config module is where callers look.
export { MANUAL_NODE_FORM_KEYS, manualNodeFields, manualNodeMapping } from './manual-node-spec.js';

export interface MihomoTunInput {
  /** Ingress proxy port the TUN traffic is handed to (HTTP outbound). */
  ingressPort: number;
  /** Sealed loopback HTTP listener used by the ingress proxy's direct egress
   *  to bypass TUN (no routing loop). */
  directPort: number;
  /** Sealed loopback mixed listener for the configured manual outbound proxy.
   *  `upstreamUrl` is never logged; mihomo owns the remote endpoint dial. */
  upstreamPort?: number;
  upstreamUrl?: string;
  /** Primary first, followed by other URL-mode endpoints. Never logged. */
  upstreamUrls?: string[];
  /** Loopback SOCKS5 inlet (CONNECT + UDP ASSOCIATE) owned by the ingress proxy. */
  socksPort?: number;
  /**
   * UDP forwarding switch (same meaning as `ingressProxy.forward.udp`):
   *   `reject` (default) → drop captured UDP so QUIC falls back to TCP
   *   `proxy` / `direct`  → hand captured UDP to the ingress SOCKS5 inlet,
   *                         which applies the configured UDP egress
   */
  udpForward?: 'reject' | 'proxy' | 'direct';
  ingressProxyName?: string;
  directListenerName?: string;
  socksProxyName?: string;
}

export interface RenderMihomoInput {
  mixedPort: number;
  /** mihomo outbound mode; omitted = 'rule'. */
  routingMode?: 'rule' | 'global' | 'direct';
  controllerPort: number;
  /** Required. Written into the file, never into a log line. */
  secret: string;
  group?: string;
  /** Group picker mode; omitted = 'select' (the console's manual picker). */
  groupType?: MihomoGroupType;
  /** Load-balance strategy for the main group when `groupType === 'load-balance'`. */
  groupStrategy?: MihomoLoadBalanceStrategy;
  /** Custom proxy group names included inside the main group (DAG, cycle-checked). */
  mainGroupGroups?: string[];
  /** Delay-test cadence (seconds) for automatic groups; omitted = 300. */
  groupInterval?: number;
  /** `url-test` tolerance (ms); omitted = 50. */
  groupTolerance?: number;
  /** Health-check / delay-test URL; omitted = the factory default. */
  testUrl?: string;
  subscriptions?: MihomoSubscription[];
  /** Hand-authored nodes, rendered into `proxies:` and added to the group. */
  manualNodes?: MihomoManualNode[];
  /** Operator-authored proxy groups beyond the main `group`. */
  groups?: MihomoProxyGroupConfig[];
  /** Operator-authored rules, rendered before the final MATCH. */
  rules?: MihomoCustomRule[];
  /** Mihomo-mode model-split route targets (ADR-0022 amendment 2026-12-28):
   *  distinct `proxy.routes[].endpoint` group names. Each resolves to the main
   *  group or a custom group and becomes a derived `IN-USER` rule + a per-group
   *  `authentication` entry, so the gateway can steer a model to a group by
   *  dialing the mixed port with that group's credential. Dangling names are
   *  skipped (the resolver then rides the default mixed port). Empty/absent in
   *  URL mode — manual endpoints never reach this file. */
  routeGroups?: string[];
  /** Target for the final MATCH rule (default 'PROXY' → main group). */
  matchTarget?: MihomoRuleTarget;
  /** Offline-managed rule-set providers rendered as `type: file` when referenced. */
  ruleProviders?: MihomoRuleProvider[];
  /** DNS upstream + leak policy; omitted = the shipped encrypted defaults. */
  dns?: MihomoDnsConfig;
  /** Global Proxy TUN capture layer (built-in, gateway-owned). */
  tun?: MihomoTunInput;
}

export interface RenderedMihomoConfig {
  yaml: string;
  group: string;
  providerNames: string[];
  /** Present when the TUN capture layer was rendered. */
  tun?: {
    ingressProxyName: string;
    directListenerName: string;
    socksProxyName?: string;
    upstreamProxyName?: string;
    upstreamListenerName?: string;
  };
}

const TUN_INGRESS_BASE_NAME = 'OCR-INGRESS';
const TUN_DIRECT_BASE_NAME = 'ocr-direct';
const TUN_SOCKS_BASE_NAME = 'OCR-SOCKS';
const TUN_UPSTREAM_BASE_NAME = 'OCR-UPSTREAM';
const TUN_UPSTREAM_LISTENER_NAME = 'ocr-upstream';

/**
 * Whether a row from the core's live rule table (`GET /rules`) is one of the
 * rules the gateway injects for TUN capture — the sealed-listener bypass
 * (`InName` / `InType`), the compound TUN routing rules (`AND`), and the
 * per-URL upstream listener users (`IN-USER,ocr-upstream-…,<outbound>`, one per
 * configured TUN upstream URL). Operator rule types (MIHOMO_CUSTOM_RULE_TYPES)
 * can never produce these, so the console can group them apart without guessing
 * from proxy names; the payload check keeps the match even if a future core
 * renames the rule type.
 */
export function isGatewayTunRule(rule: { type: string; payload: string }): boolean {
  // Live cores spell the type "InUser"; rendered configs spell it "IN-USER".
  const type = rule.type.trim().toLowerCase().replace(/-/g, '');
  if (type === 'inname' || type === 'intype' || type === 'and') return true;
  if (type === 'inuser' && rule.payload.trim().startsWith(MIHOMO_TUN_UPSTREAM_USER_PREFIX)) return true;
  return /\(\s*in-?type\s*,\s*tun\s*\)/i.test(rule.payload);
}

/**
 * Whether a live rule row is a gateway-derived model-split route rule
 * (`IN-USER,<ocr-route-…>,<group>`, ADR-0022 amendment 2026-12-28). Like the TUN
 * layer these are injected by the gateway, not operator-authored, so the console
 * groups them apart from editable rules. The username prefix is the stable
 * marker even if a future core renames the rule type.
 */
export function isGatewayRouteRule(rule: { type: string; payload: string }): boolean {
  // Live cores report the type as "InUser"; rendered configs spell it
  // "IN-USER". Accept both, like isGatewayTunRule tolerates IN-TYPE/InType.
  return rule.type.trim().toLowerCase().replace(/-/g, '') === 'inuser'
    && rule.payload.trim().startsWith(MIHOMO_ROUTE_USER_PREFIX);
}

/**
 * LAN-only names are the fake-ip exemptions and have no public answer to
 * encrypt; they stay on the OS resolver. Every public name follows
 * `nameserver`, which by default is dialed through the outbound proxy.
 */
const LOCAL_DNS_POLICY: Record<string, string> = {
  '+.lan': 'system',
  '+.local': 'system',
  localhost: 'system',
  '+.localhost': 'system',
};

/** Append the outbound proxy/group fragment (`#name`) to each encrypted
 *  resolver so a DNS query rides the tunnel instead of the local network. */
function resolveDnsNameservers(dns: MihomoDnsConfig | undefined, outbound: string): string[] {
  const viaProxy = dns?.viaProxy !== false;
  return sanitizeMihomoDnsNameservers(dns?.nameservers).map((server) => (
    viaProxy && server !== 'system' ? `${server}#${outbound}` : server
  ));
}

/** Domestic/direct resolvers are pinned to `#DIRECT` (except `system`) so TUN
 *  capture sends them straight out the physical interface instead of looping. */
function resolveDirectDnsNameservers(dns: MihomoDnsConfig | undefined): string[] {
  return sanitizeMihomoDnsDirectNameservers(dns?.directNameservers).map((server) => (
    server === 'system' ? 'system' : `${server}#DIRECT`
  ));
}

function renderDnsConfig(
  dns: MihomoDnsConfig | undefined,
  outbound: string,
  opts: {
    tun: boolean;
    extraFakeIpFilter?: string[];
    extraPolicy?: Record<string, string>;
  },
): Record<string, unknown> {
  const splitMode = sanitizeMihomoDnsSplitMode(dns?.splitMode);
  const directCountry = sanitizeMihomoDnsDirectCountry(dns?.directCountry)
    ?? ((dns?.splitMode as string | undefined) === 'cn-direct' || (dns?.splitMode as string | undefined) === 'cn-fallback'
      ? 'CN'
      : undefined);
  const overseas = resolveDnsNameservers(dns, outbound);
  const direct = resolveDirectDnsNameservers(dns);
  const basePolicy: Record<string, string | string[]> = {
    ...LOCAL_DNS_POLICY,
    ...(opts.extraPolicy ?? {}),
  };
  const base: Record<string, unknown> = {
    enable: true,
    ipv6: opts.tun,
    ...(opts.tun ? {
      'enhanced-mode': 'fake-ip',
      'fake-ip-range': '198.18.0.1/16',
      'fake-ip-range6': 'fc00::/18',
      'fake-ip-filter': [
        '*.lan',
        '*.local',
        'localhost',
        '*.localhost',
        ...(opts.extraFakeIpFilter ?? []),
      ],
    } : {}),
    'proxy-server-nameserver': ['system'],
  };
  if (splitMode === 'geo-fallback' && directCountry) {
    return {
      ...base,
      'direct-nameserver': direct,
      nameserver: direct,
      fallback: overseas,
      'fallback-filter': {
        geoip: true,
        'geoip-code': directCountry,
        ipcidr: ['240.0.0.0/4'],
      },
      'nameserver-policy': {
        ...basePolicy,
        'geosite:private': 'system',
        ...(directCountry === 'CN' ? {
          'geosite:cn': direct,
          'geosite:gfw': overseas,
          'geosite:geolocation-!cn': overseas,
        } : {}),
      },
    };
  }
  if (splitMode === 'rules' || splitMode === 'geo-fallback') {
    return {
      ...base,
      'respect-rules': true,
      'direct-nameserver': direct,
      nameserver: overseas,
      'nameserver-policy': {
        ...basePolicy,
        ...(directCountry ? { 'geosite:private': 'system' } : {}),
        ...(directCountry === 'CN' ? { 'geosite:cn': direct } : {}),
      },
    };
  }
  return {
    ...base,
    nameserver: overseas,
    // The resolver behind every DIRECT dial, in BOTH modes (default `system`).
    // A direct connection is plaintext on the local network anyway, so
    // resolving its name there leaks nothing the connection itself does not —
    // and it is exactly how the gateway's own direct dials resolve without TUN.
    // Without this, `nameserver` was the only resolver: with the group on
    // DIRECT, or on an unreachable node, the encrypted upstreams (1.1.1.1 /
    // 8.8.8.8) cannot be reached from networks that block them, the core
    // resolves NO name, and under TUN that is the whole machine offline — the
    // gateway's own sealed direct egress included. With it, a dead upstream
    // degrades exactly as it does without TUN: only destinations that need the
    // proxy fail. Proxied names still never resolve locally (the node resolves
    // them remotely), so leak protection is unchanged.
    'direct-nameserver': direct,
    'nameserver-policy': basePolicy,
  };
}

function assertPort(label: string, value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${label} must be an integer between 1 and 65535`);
  }
  return value;
}

function assertRuleSafeName(label: string, value: string): string {
  const name = value.trim();
  if (!name || /[,\r\n]/.test(name)) throw new Error(`${label} is invalid`);
  return name;
}

function uniqueProxyName(base: string, reserved: Set<string>): string {
  // Group and node names collide case-insensitively in the config sanitizer, so
  // the generated TUN helper must avoid a differently-cased operator name too.
  const used = new Set([...reserved].map((name) => name.toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  throw new Error('no free tun ingress proxy name');
}

/** Origin + path only. Query tokens and userinfo are dropped. */
export function redactSubscriptionUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return 'invalid-subscription-url';
  }
}

/**
 * One-line description safe for logs and the boot banner. Contains ports,
 * the group name and the provider count — never the secret or a subscription URL.
 */
export function mihomoConfigSummary(rendered: RenderedMihomoConfig, ports: { mixedPort: number; controllerPort: number }): string {
  return `mixed=${ports.mixedPort} controller=${ports.controllerPort} group=${rendered.group} providers=${rendered.providerNames.length} secret=set${rendered.tun ? ' tun=on' : ''}`;
}

/** A raw pasted mapping is the operator's whole proxy definition: emit it
 *  verbatim (the sanitizer already canonicalized and validated its identity). */
function renderRawProxy(node: MihomoManualNode): Record<string, unknown> | null {
  if (!node.yaml) return null;
  try {
    const parsed = parse(node.yaml);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}


function renderManualProxy(node: MihomoManualNode): Record<string, unknown> {
  return renderRawProxy(node) ?? manualNodeMapping(node);
}

/**
 * Cadence written into the generated group AND its provider health-check. The
 * interval bounds the failure-detection window (a dead member keeps serving
 * traffic until the next cycle), so an explicit value is clamped to the same
 * bounds the loader enforces — a hand-built input must not smuggle 0 s.
 */
function resolveGroupInterval(input: RenderMihomoInput): number {
  const raw = input.groupInterval;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.min(MIHOMO_GROUP_INTERVAL_MAX_SEC, Math.max(MIHOMO_GROUP_INTERVAL_MIN_SEC, Math.round(raw)));
  }
  return DEFAULT_MIHOMO_GROUP_INTERVAL_SEC;
}
/**
 * The main proxy group the gateway generates. `select` keeps `DIRECT` as a
 * manual escape hatch; the automatic modes must NOT — a direct route measures
 * ~0 ms, so `url-test` would pick it every cycle and silently bypass the
 * tunnel, and `fallback` would hand everything to it the moment a node failed.
 * Manual nodes are concrete proxies, so they join every group type.
 */
function renderGroup(
  input: RenderMihomoInput,
  group: string,
  use: string[],
  manualNames: string[],
  mainGroupGroups: string[],
): Record<string, unknown> {
  const type: MihomoGroupType = sanitizeGroupType(input.groupType);
  if (type === 'select') {
    return {
      name: group,
      type: 'select',
      ...(use.length ? { use } : {}),
      proxies: [...mainGroupGroups, ...manualNames, 'DIRECT'],
    };
  }
  const allProxies = [...mainGroupGroups, ...manualNames];
  // Never emit an empty automatic group (mihomo rejects groups with neither
  // `use` nor `proxies`), e.g. when every subscription is disabled.
  if (use.length === 0 && allProxies.length === 0) {
    return {
      name: group,
      type: 'select',
      proxies: ['DIRECT'],
    };
  }
  return {
    name: group,
    type,
    ...(use.length ? { use } : {}),
    ...(allProxies.length ? { proxies: allProxies } : {}),
    url: input.testUrl ?? DEFAULT_MIHOMO_TEST_URL,
    interval: resolveGroupInterval(input),
    ...(type === 'url-test' ? { tolerance: input.groupTolerance ?? DEFAULT_MIHOMO_GROUP_TOLERANCE_MS } : {}),
    ...(type === 'load-balance' ? { strategy: sanitizeLoadBalanceStrategy(input.groupStrategy) } : {}),
  };
}

interface PreparedCustomGroup {
  name: string;
  type: MihomoGroupType;
  strategy?: MihomoLoadBalanceStrategy;
  use: string[];
  proxies: string[];
  /** Group-level regex filter (either exact-name patterns for picked nodes or
   *  operator regex for whole-subscription `use`). */
  filter?: string;
  /** Optional exclude-filter regex for whole-subscription `use`. */
  excludeFilter?: string;
}

/**
 * One exact-name regex for a picked subscription node. mihomo splits a
 * group's `filter` on backticks into separate regexes and matches them against
 * each provider node name, so regex metacharacters are escaped and a backtick
 * inside the name becomes `\x60` (the delimiter itself must never survive).
 */
function filterPatternForNode(name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/`/g, '\\x60');
  return `^${escaped}$`;
}

/**
 * Defensive empty-group pruning on the render boundary. Only enabled
 * subscriptions contribute providers (resolveRenderableGroups, shared with the
 * runtime route resolver); if a nested group's sole member chain was backed by
 * disabled subscriptions, fixpoint pruning drops the whole dead chain so mihomo
 * never rejects the document.
 */
function prepareCustomGroups(
  input: RenderMihomoInput,
  mainGroup: string,
): { customGroups: PreparedCustomGroup[]; mainGroupGroups: string[] } {
  const resolved = resolveRenderableGroups({
    selectedGroup: mainGroup,
    groupType: input.groupType,
    mainGroupGroups: input.mainGroupGroups,
    groups: input.groups,
    subscriptions: input.subscriptions,
    manualNodes: input.manualNodes,
  });
  const customGroups: PreparedCustomGroup[] = [];
  for (const group of resolved.groups) {
    if (group.use && group.use.length > 0) {
      customGroups.push({
        name: group.name,
        type: group.type,
        ...(group.strategy ? { strategy: group.strategy } : {}),
        use: group.use,
        proxies: group.proxies ?? [],
        ...(group.filter ? { filter: group.filter } : {}),
        ...(group.excludeFilter ? { excludeFilter: group.excludeFilter } : {}),
      });
      continue;
    }
    const use: string[] = [];
    const filterParts: string[] = [];
    const picks = group.subscriptionNodes ?? {};
    for (const id of renderableSubscriptionIds(input.subscriptions)) {
      const names = picks[id];
      if (!names || names.length === 0) continue;
      use.push(id);
      for (const nodeName of names) filterParts.push(filterPatternForNode(nodeName));
    }
    const filter = filterParts.join('`');
    customGroups.push({
      name: group.name,
      type: group.type,
      ...(group.strategy ? { strategy: group.strategy } : {}),
      use,
      proxies: group.proxies ?? [],
      ...(filter ? { filter } : {}),
    });
  }
  return { customGroups, mainGroupGroups: resolved.mainGroupGroups };
}

/** A custom group. Unlike the main `select` group it carries `DIRECT` only
 *  when the operator put it in the member list; automatic groups never do. */
function renderCustomGroup(input: RenderMihomoInput, custom: PreparedCustomGroup): Record<string, unknown> {
  const common = {
    name: custom.name,
    type: custom.type,
    ...(custom.use.length ? { use: custom.use } : {}),
    ...(custom.filter ? { filter: custom.filter } : {}),
    ...(custom.excludeFilter ? { 'exclude-filter': custom.excludeFilter } : {}),
    ...(custom.proxies.length ? { proxies: custom.proxies } : {}),
  };
  if (custom.type === 'select') {
    return common;
  }
  return {
    ...common,
    url: input.testUrl ?? DEFAULT_MIHOMO_TEST_URL,
    interval: resolveGroupInterval(input),
    ...(custom.type === 'url-test' ? { tolerance: input.groupTolerance ?? DEFAULT_MIHOMO_GROUP_TOLERANCE_MS } : {}),
    ...(custom.type === 'load-balance' ? { strategy: sanitizeLoadBalanceStrategy(custom.strategy) } : {}),
  };
}

function resolveRuleTarget(
  rawTarget: string | undefined,
  mainGroup: string,
  customByKey: ReadonlyMap<string, string>,
  manualByKey: ReadonlyMap<string, string>,
): string {
  const trimmed = typeof rawTarget === 'string' ? rawTarget.trim() : '';
  const upper = trimmed.toUpperCase();
  if (!upper || upper === 'PROXY') return mainGroup;
  if (upper === 'DIRECT' || upper === 'REJECT') return upper;
  const lower = trimmed.toLowerCase();
  return customByKey.get(lower) ?? manualByKey.get(lower) ?? mainGroup;
}

/**
 * `TYPE,payload,target` rows, emitted BEFORE the catch-all so they can actually
 * win. `PROXY` is a symbolic target here and becomes the live group name, so
 * renaming the group never orphans a rule. IP rules carry `no-resolve`: without
 * it every IP rule forces mihomo to resolve a candidate hostname first, which
 * both costs a DNS round-trip and lets a resolved IP match a rule that the
 * operator wrote against literal addresses. `GEOIP,PRIVATE` also carries
 * `no-resolve`; country `GEOIP` rows (e.g. `CN`) deliberately do NOT — matching
 * a CONNECT hostname against the country database is the whole point. Geo
 * payloads are normalized to the spelling mihomo expects (country codes
 * upper-case, geosite categories lower-case). `RULE-SET` rows keep the exact
 * provider id and are omitted if the provider is not active in this render.
 */
function renderCustomRules(
  input: RenderMihomoInput,
  customGroupNames: readonly string[],
  manualNames: readonly string[],
  activeRuleProviderIds: ReadonlySet<string>,
): string[] {
  const group = input.group || DEFAULT_MIHOMO_GROUP;
  const customByKey = new Map(customGroupNames.map((name) => [name.toLowerCase(), name]));
  // Manual node names containing commas cannot be safely encoded in mihomo's
  // comma-delimited `TYPE,PAYLOAD,TARGET` rule lines.
  const manualByKey = new Map(
    manualNames.filter((name) => !name.includes(',')).map((name) => [name.toLowerCase(), name]),
  );
  const out: string[] = [];
  for (const rule of input.rules ?? []) {
    const trimmedPayload = rule.type === 'RULE-SET' ? rule.payload.trim() : rule.payload;
    if (rule.type === 'RULE-SET' && !activeRuleProviderIds.has(trimmedPayload)) continue;
    const target = resolveRuleTarget(rule.target, group, customByKey, manualByKey);
    const payload = rule.type === 'GEOIP'
      ? trimmedPayload.toUpperCase()
      : rule.type === 'GEOSITE' ? trimmedPayload.toLowerCase() : trimmedPayload;
    const noResolve = (rule.type === 'IP-CIDR' || rule.type === 'IP-CIDR6' || (rule.type === 'GEOIP' && payload === 'PRIVATE'))
      ? ',no-resolve'
      : '';
    out.push(`${rule.type},${payload},${target}${noResolve}`);
  }
  return out;
}

/**
 * Derived model-split route layer (ADR-0022 amendment 2026-12-28, mihomo mode).
 * Each requested group name resolves to the main group (symbolic `PROXY` or its
 * actual name) or a custom group; a dangling name is skipped so the resolver
 * falls back to the default mixed port. For every resolved group this emits one
 * `IN-USER,<username>,<group>` rule and one per-group `authentication` entry,
 * both derived from the controller secret via the shared credential helper. The
 * rules sit AHEAD of operator rules so a routed model is forced to its group
 * regardless of host rules, and `IN-USER` only matches the specific route user —
 * normal mixed-port traffic (the base `ocr` user) is untouched. No extra listener
 * or port: the gateway dials the same mixed port with the group's credential.
 */
function renderRouteRules(
  input: RenderMihomoInput,
  mainGroup: string,
  customGroupNames: readonly string[],
): { rules: string[]; authEntries: string[] } {
  const customByKey = new Map(customGroupNames.map((name) => [name.toLowerCase(), name]));
  const mainLower = mainGroup.toLowerCase();
  const seen = new Set<string>();
  const rules: string[] = [];
  const authEntries: string[] = [];
  for (const raw of input.routeGroups ?? []) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) continue;
    const lower = name.toLowerCase();
    const target = (name === PRIMARY_PROXY_TARGET || lower === 'proxy' || lower === mainLower)
      ? mainGroup
      : customByKey.get(lower);
    // Dangling group, or a name that cannot be encoded in a comma-delimited rule.
    if (!target || target.includes(',')) continue;
    const { username } = mihomoRouteAuthParts(input.secret, target);
    if (seen.has(username)) continue;
    seen.add(username);
    rules.push(`IN-USER,${username},${target}`);
    authEntries.push(mihomoRouteAuthEntry(input.secret, target));
  }
  return { rules, authEntries };
}

interface TunUpstreamEndpoint {
  mapping: Record<string, unknown>;
  host: string;
  port: number;
  loopback: boolean;
}

/** A manual proxy becomes a real mihomo outbound. The gateway only ever dials
 *  the sealed loopback listener, so the core's interface binding protects the
 *  remote proxy connection as well as its eventual origin connection. */
function tunUpstreamEndpoint(raw: string): TunUpstreamEndpoint {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('tun upstreamUrl is invalid');
  }
  const scheme = url.protocol === 'https:' ? 'https'
    : url.protocol === 'http:' ? 'http'
      : url.protocol === 'socks5:' || url.protocol === 'socks5h:' ? 'socks5'
        : null;
  if (!scheme) throw new Error('tun upstreamUrl must use http(s):// or socks5(h)://');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || (scheme === 'https' ? 443 : 80));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('tun upstreamUrl has an invalid endpoint');
  }
  // Rule lines are comma-delimited: a comma in the hostname would split the
  // `DOMAIN,<host>` sub-rule of the TUN DIRECT exemption into extra fields and
  // the core would reject the whole config.
  if (host.includes(',')) {
    throw new Error('tun upstreamUrl host cannot contain a comma');
  }
  let username: string | undefined;
  let password: string | undefined;
  try {
    username = url.username ? decodeURIComponent(url.username) : undefined;
    password = url.password ? decodeURIComponent(url.password) : undefined;
  } catch {
    throw new Error('tun upstreamUrl has invalid credentials');
  }
  const mapping: Record<string, unknown> = {
    type: scheme === 'socks5' ? 'socks5' : 'http',
    server: host,
    port,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(scheme === 'socks5' ? { udp: true } : {}),
    ...(scheme === 'https' ? { tls: true, ...(net.isIP(host) ? {} : { sni: host }) } : {}),
  };
  const loopback = host === 'localhost' || host.endsWith('.localhost') || host === '::1'
    || /^127\.\d+\.\d+\.\d+$/.test(host) || host === '0.0.0.0';
  return { mapping, host, port, loopback };
}

/** Last-resort DIRECT exemption for a stray raw dial to the proxy endpoint.
 *  It is host+port scoped (never a global port exemption) and follows the
 *  sealed listener rules, so normal gateway traffic still uses ocr-upstream. */
function tunEndpointDirectRule(endpoint: TunUpstreamEndpoint): string | null {
  if (endpoint.loopback) return null;
  const family = net.isIP(endpoint.host);
  const match = family === 4
    ? `IP-CIDR,${endpoint.host}/32`
    : family === 6
      ? `IP-CIDR6,${endpoint.host}/128`
      : `DOMAIN,${endpoint.host}`;
  return `AND,((IN-TYPE,TUN),(${match}),(DST-PORT,${endpoint.port})),DIRECT`;
}

export function renderMihomoConfig(input: RenderMihomoInput): RenderedMihomoConfig {
  if (!input.secret) throw new Error('mihomo controller secret is required');
  if (input.mixedPort === input.controllerPort) {
    throw new Error('mihomo mixedPort and controllerPort must differ');
  }
  const group = input.group && input.group.trim() ? input.group.trim() : DEFAULT_MIHOMO_GROUP;
  const providers: Record<string, unknown> = {};
  const use: string[] = [];
  for (const sub of input.subscriptions ?? []) {
    if (sub.enabled === false) continue;
    providers[sub.id] = {
      type: 'http',
      url: sub.url,
      interval: sub.interval ?? DEFAULT_MIHOMO_SUB_INTERVAL_SEC,
      path: `./providers/${sub.id}.yaml`,
      // Forces the download through one proxy/group instead of the rule set.
      ...(sub.proxy ? { proxy: sub.proxy } : {}),
      // Disabled on purpose: the group's own url-test already walks every
      // member, so a second provider-level probe would only double the test
      // traffic. The cadence still comes from the shared resolver — the old
      // literal 300 was a drift twin of the default constant.
      'health-check': { enable: false, url: input.testUrl ?? DEFAULT_MIHOMO_TEST_URL, interval: resolveGroupInterval(input) },
    };
    use.push(sub.id);
  }
  const manual = input.manualNodes ?? [];
  const proxies = manual.map(renderManualProxy);
  const manualNames = manual.map((node) => node.name);
  const { customGroups, mainGroupGroups } = prepareCustomGroups(input, group);
  const customGroupNames = customGroups.map((custom) => custom.name);
  let tun: RenderedMihomoConfig['tun'];
  let tunFields: Record<string, unknown> = {};
  let tunRules: string[] = [];
  if (input.tun) {
    const ingressPort = assertPort('tun ingressPort', input.tun.ingressPort);
    const directPort = assertPort('tun directPort', input.tun.directPort);
    const upstreamPort = input.tun.upstreamPort !== undefined
      ? assertPort('tun upstreamPort', input.tun.upstreamPort)
      : undefined;
    const upstreamUrls = [...new Set((input.tun.upstreamUrls ?? (input.tun.upstreamUrl ? [input.tun.upstreamUrl] : []))
      .map(url => url.trim()).filter(Boolean))];
    if (upstreamUrls.length && upstreamPort === undefined) {
      throw new Error('tun upstreamUrl requires upstreamPort');
    }
    const upstreams = upstreamUrls.map(url => ({ url, endpoint: tunUpstreamEndpoint(url), auth: mihomoTunUpstreamAuthParts(input.secret, url) }));
    const udpForward = input.tun.udpForward ?? 'reject';
    // The SOCKS5 outlet is needed whenever TUN has any non-HTTP TCP or UDP to
    // hand over: `socksPort` is supplied by the sidecar for every TUN config,
    // while direct renderMihomoConfig callers that omit it keep the old shape
    // (HTTP ingress only, UDP rejected).
    const needsSocks = udpForward !== 'reject' || input.tun.socksPort != null;
    const socksPort = needsSocks ? assertPort('tun socksPort', input.tun.socksPort ?? NaN) : undefined;
    const allPorts = [
      input.mixedPort,
      input.controllerPort,
      ingressPort,
      directPort,
      ...(upstreamPort !== undefined ? [upstreamPort] : []),
      ...(socksPort ? [socksPort] : []),
    ];
    if (new Set(allPorts).size !== allPorts.length) {
      throw new Error('mihomo mixedPort, controllerPort, tun ingressPort, tun directPort, tun upstreamPort and tun socksPort must all differ');
    }
    const directListenerName = assertRuleSafeName('tun directListenerName', input.tun.directListenerName ?? TUN_DIRECT_BASE_NAME);
    if (directListenerName === TUN_UPSTREAM_LISTENER_NAME) {
      throw new Error('tun directListenerName collides with the upstream listener');
    }
    const ingressBase = assertRuleSafeName('tun ingressProxyName', input.tun.ingressProxyName ?? TUN_INGRESS_BASE_NAME);
    const reserved = new Set([
      'DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL',
      group,
      ...manualNames,
      ...use,
      ...customGroupNames,
    ]);
    const ingressProxyName = uniqueProxyName(ingressBase, reserved);
    reserved.add(ingressProxyName);
    let socksProxyName: string | undefined;
    if (socksPort) {
      const socksBase = assertRuleSafeName('tun socksProxyName', input.tun.socksProxyName ?? TUN_SOCKS_BASE_NAME);
      socksProxyName = uniqueProxyName(socksBase, reserved);
      proxies.push({
        name: socksProxyName,
        type: 'socks5',
        server: '127.0.0.1',
        port: socksPort,
        udp: true,
      });
    }
    const upstreamRoutes = upstreams.map(entry => {
      const name = uniqueProxyName(TUN_UPSTREAM_BASE_NAME, reserved);
      reserved.add(name);
      proxies.push({ name, ...entry.endpoint.mapping });
      return { ...entry, name };
    });
    const upstreamProxyName = upstreamRoutes[0]?.name;
    tun = {
      ingressProxyName,
      directListenerName,
      ...(socksProxyName ? { socksProxyName } : {}),
      ...(upstreamProxyName ? { upstreamProxyName, upstreamListenerName: TUN_UPSTREAM_LISTENER_NAME } : {}),
    };
    proxies.push({
      name: ingressProxyName,
      type: 'http',
      server: '127.0.0.1',
      port: ingressPort,
    });
    const auth = mihomoAuthParts(input.secret);
    tunFields = {
      listeners: [
        {
          name: directListenerName,
          type: 'mixed',
          port: directPort,
          listen: '127.0.0.1',
          udp: true,
          users: [{ username: auth.username, password: auth.password }],
        },
        ...(upstreamProxyName && upstreamPort !== undefined ? [{
          name: TUN_UPSTREAM_LISTENER_NAME,
          type: 'mixed',
          port: upstreamPort,
          listen: '127.0.0.1',
          udp: true,
          users: [...upstreamRoutes.map(({ auth: user }) => user), mihomoTunUpstreamAuthParts(input.secret, upstreamUrls[0], true)],
        }] : []),
      ],
      tun: {
        enable: true,
        stack: 'gvisor',
        'auto-route': true,
        'auto-detect-interface': true,
        // Loopback is already locally routed by every supported OS. Keep an
        // explicit exclusion as defence in depth; never exclude fake-ip space.
        'route-exclude-address': ['127.0.0.0/8', '::1/128'],
        // Hijack DNS on both transports: `any:53` covers UDP, the TCP spelling
        // is a separate entry (otherwise DNS-over-TCP leaks past the resolver).
        'dns-hijack': ['any:53', 'tcp://any:53'],
      },
      dns: renderDnsConfig(input.dns, upstreamProxyName ?? group, {
        tun: true,
        // A manual proxy must resolve to its real endpoint. Handing a fake
        // address to DIRECT would blackhole the last-resort exemption.
        extraFakeIpFilter: upstreams.map(({ endpoint }) => endpoint).filter(e => !e.loopback && net.isIP(e.host) === 0).map(e => e.host),
        extraPolicy: Object.fromEntries(upstreams.map(({ endpoint }) => endpoint).filter(e => !e.loopback && net.isIP(e.host) === 0).map(e => [e.host, 'system'])),
      }),
      sniffer: {
        enable: true,
        sniff: {
          HTTP: {
            ports: [80, '8080-8880'],
            'override-destination': true,
          },
          TLS: {
            ports: [443, 8443],
          },
        },
      },
    };
    // TUN UDP: either dropped (QUIC falls back to TCP) or handed to the OCR
    // SOCKS5 inlet so it follows the same `forward.udp` policy as system-proxy
    // SOCKS traffic. IN-TYPE limits the rule to the TUN inbound, so the OCR
    // proxy's own datagrams through the mixed port are never routed back.
    const udpToSocks = socksProxyName !== undefined && udpForward !== 'reject';
    const tunUdpRule = udpToSocks
      ? `AND,((NETWORK,UDP),(IN-TYPE,TUN)),${socksProxyName}`
      : 'AND,((NETWORK,UDP),(IN-TYPE,TUN)),REJECT';
    const endpointDirectRules = [...new Set(upstreams.map(({ endpoint }) => tunEndpointDirectRule(endpoint)).filter((rule): rule is string => rule !== null))];
    const protectedIngressRules = [
      `IN-NAME,${tun.directListenerName},DIRECT`,
      ...upstreamRoutes.map(({ auth: user, name }) => `IN-USER,${user.username},${name}`),
      ...(upstreamProxyName ? [`AND,((NETWORK,UDP),(IN-NAME,${TUN_UPSTREAM_LISTENER_NAME})),${upstreamProxyName}`] : []),
      ...(upstreamProxyName ? [`IN-NAME,${TUN_UPSTREAM_LISTENER_NAME},REJECT`] : []),
      ...endpointDirectRules,
    ];
    if (socksProxyName) {
      // TUN TCP: HTTP/HTTPS ports still enter the decrypting HTTP ingress (the
      // rules table decides MITM vs blind tunnel); every other TCP port is
      // raw TCP and would be unparseable there, so it goes to the SOCKS5 inlet
      // under `forward.tcp`. The direct listener bypasses TUN in both cases.
      tunRules = [
        ...protectedIngressRules,
        tunUdpRule,
        `AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,80)),${tun.ingressProxyName}`,
        `AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,443)),${tun.ingressProxyName}`,
        `AND,((NETWORK,TCP),(IN-TYPE,TUN)),${socksProxyName}`,
      ];
    } else {
      tunRules = [
        ...protectedIngressRules,
        tunUdpRule,
        `IN-TYPE,TUN,${tun.ingressProxyName}`,
      ];
    }
  }
  // Emit `rule-providers` strictly for enabled providers actually referenced by
  // a `RULE-SET` rule, always as `type: file` (offline-safe, zero load-time fetches).
  const referencedRuleSets = new Set(
    (input.rules ?? []).filter((rule) => rule.type === 'RULE-SET').map((rule) => rule.payload.trim()),
  );
  const ruleProvidersDoc: Record<string, unknown> = {};
  const activeRuleProviderIds = new Set<string>();
  for (const provider of input.ruleProviders ?? []) {
    if (provider.enabled === false) continue;
    if (!referencedRuleSets.has(provider.id)) continue;
    if (provider.format === 'mrs' && provider.behavior === 'classical') continue;
    ruleProvidersDoc[provider.id] = {
      type: 'file',
      behavior: provider.behavior,
      format: provider.format,
      path: ruleSetRelativePath(provider),
    };
    activeRuleProviderIds.add(provider.id);
  }
  const customByKey = new Map(customGroupNames.map((name) => [name.toLowerCase(), name]));
  const manualByKey = new Map(
    manualNames.filter((name) => !name.includes(',')).map((name) => [name.toLowerCase(), name]),
  );
  const matchTarget = resolveRuleTarget(input.matchTarget, group, customByKey, manualByKey);
  // Derived model-split route layer (mihomo mode only; empty in URL mode).
  const routeLayer = renderRouteRules(input, group, customGroupNames);
  const doc: Record<string, unknown> = {
    'mixed-port': input.mixedPort,
    'allow-lan': false,
    'bind-address': '127.0.0.1',
    // TUN capture relies on the rule table (direct bypass + ingress routing);
    // global/direct would bypass it and cut the loop-avoidance listener off.
    mode: tun ? 'rule' : (input.routingMode ?? 'rule'),
    'log-level': 'warning',
    // TUN capture must include IPv6 traffic or dual-stack hosts leak AAAA
    // connections straight out of the physical interface. Non-TUN configs keep
    // the historical IPv4-only shape.
    ipv6: tun !== undefined,
    'external-controller': `127.0.0.1:${input.controllerPort}`,
    secret: input.secret,
    // The mixed port is an internal hop: seal it so only the gateway (which
    // derives the credential from the controller secret) and clients explicitly
    // pointed at the ingress proxy can use it. Per-group route users follow the
    // base user; each pairs with a derived IN-USER rule below.
    authentication: [mihomoMixedAuthEntry(input.secret), ...routeLayer.authEntries],
    'unified-delay': true,
    profile: { 'store-selected': true },
    ...tunFields,
    ...(tun ? {} : {
      // Even without TUN the core resolves names for rules, provider refreshes
      // and health checks; pin those to the configured DNS policy.
      dns: renderDnsConfig(input.dns, group, { tun: false }),
    }),
    ...(proxies.length ? { proxies } : {}),
    'proxy-groups': [renderGroup(input, group, use, manualNames, mainGroupGroups), ...customGroups.map((custom) => renderCustomGroup(input, custom))],
    rules: [...tunRules, ...routeLayer.rules, ...renderCustomRules(input, customGroupNames, manualNames, activeRuleProviderIds), `MATCH,${matchTarget}`],
  };
  if (use.length) doc['proxy-providers'] = providers;
  if (activeRuleProviderIds.size > 0) doc['rule-providers'] = ruleProvidersDoc;
  return { yaml: stringify(doc), group, providerNames: use, ...(tun ? { tun } : {}) };
}
