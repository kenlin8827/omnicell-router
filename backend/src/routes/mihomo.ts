/**
 * Admin routes for the mihomo outbound core (ADR-0022).
 *
 * Mounted under /api/admin/proxy/mihomo/*, so the console auth preHandler
 * covers them. Responses never include the controller secret or a raw
 * subscription URL in an error string. The subscription list itself is
 * returned to the authenticated console — the operator edits those URLs.
 */
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import tls from 'node:tls';
import type { FastifyInstance } from 'fastify';
import { parse, stringify } from 'yaml';
import { loadConfig, mergeProxyConfig, sanitizeProxyConfig, saveConfig } from '../config/index.js';
import { osProxyBypasses, readOsProxyEndpoint } from '../ingress-proxy/global-proxy.js';
import { checkTunAvailability, clearTunCaptureState, readTunCaptureState } from '../ingress-proxy/global-tun.js';
import { withTunAutoRecoveryPaused } from '../ingress-proxy/global-tun-controller.js';
import type { OsProxyEndpoint } from '../ingress-proxy/global-proxy.js';
import { isManualNodeProtocol, manualNodeCatalog, sanitizeTypedNode } from '../egress-proxy/manual-node-spec.js';
import type {
  MihomoCustomRule,
  MihomoGroupType,
  MihomoManualNode,
  MihomoProxyGroupConfig,
  MihomoRuleProvider,
  MihomoRuleProviderBehavior,
  MihomoRuleProviderFormat,
  MihomoRuleTarget,
  MihomoSubscription,
  ProxyConfig,
} from '../config/types.js';
import {
  defaultMihomoBinaryPath,
  installMihomoBinary,
  resolveMihomoBinary,
  type InstallMihomoResult,
} from '../egress-proxy/mihomo-binary.js';
import { findWintunDll, installWintunDriver, type InstallWintunResult } from '../egress-proxy/wintun-driver.js';
import { liveIngressListenPorts } from '../ingress-proxy/ports.js';
import { MihomoClient, MihomoControllerError } from '../egress-proxy/mihomo-client.js';
import { parseRuleProbeTarget, probeMihomoRule } from '../egress-proxy/mihomo-rule-probe.js';
import { downloadMihomoGeoAssets, geoAssetsPresent, geoFetchFor, geoReport, mihomoConfigNeedsGeo, mihomoDnsSplitValidationError } from '../egress-proxy/mihomo-geo.js';
import {
  downloadMihomoRuleSets,
  missingRuleSets,
  referencedRuleSetIds,
  removeMihomoRuleSetFile,
  ruleSetFileInfo,
  ruleSetReport,
} from '../egress-proxy/mihomo-rulesets.js';
import { getRuleSetCatalogSwr, refreshRuleSetCatalog } from '../egress-proxy/mihomo-ruleset-catalog.js';
import { RuleSetContentError, previewMihomoCatalogRuleSetPage, readMihomoRuleSetPage } from '../egress-proxy/mihomo-ruleset-content.js';
import { clearMihomoCoreLogs, mihomoCoreLogsSince, clearMihomoDnsLogs, mihomoDnsLogsSince } from '../egress-proxy/mihomo-logs.js';
import { renewMihomoDnsCapture, startMihomoDnsCapture, stopMihomoDnsCapture } from '../egress-proxy/mihomo-dns-capture.js';
import { lookupIpGeo } from '../egress-proxy/ip-geo.js';
import { IpPurityError, queryIpPurity } from '../egress-proxy/ip-purity.js';
import { mihomoMixedProxyEndpoint } from '../egress-proxy/mihomo-auth.js';
import { MANUAL_NODE_FORM_KEYS, isGatewayTunRule, isGatewayRouteRule, manualNodeFields, manualNodeMapping, redactSubscriptionUrl } from '../egress-proxy/mihomo-config.js';
import { fetchSubscriptionYaml, importRulesFromText, importRulesFromYaml, readCachedProviderYaml } from '../egress-proxy/mihomo-rules-import.js';
import { parseSubscriptionProxyNodes } from '../egress-proxy/mihomo-subscription-nodes.js';
import {
  generatedMihomoConfigHasTun,
  getMihomoStatus,
  mihomoWorkDir,
  reconcileMihomoSidecar,
  restartMihomoSidecar,
  scrubTunFromGeneratedConfig,
  startMihomoSidecar,
  stopMihomoSidecar,
  type MihomoOpResult,
} from '../egress-proxy/mihomo-sidecar.js';
import {
  buildRegionDirectRules,
  DEFAULT_MIHOMO_GROUP,
  DEFAULT_MIHOMO_MIXED_PORT,
  DEFAULT_MIHOMO_TEST_URL,
  MIHOMO_CN_DIRECT_RULES,
  MIHOMO_DELAY_TIMEOUT_MS,
  MIHOMO_LAN_DIRECT_RULES,
  MIHOMO_NODE_PROBE_TIMEOUT_MS,
  MIHOMO_PRESET_BLACKLIST_RULES,
  MIHOMO_PRESET_WHITELIST_RULES,
  MIHOMO_RULE_PROVIDERS_MAX,
} from '../config/defaults.js';
import { PAC_PATH, buildPacScript } from '../egress-proxy/mihomo-pac.js';

/**
 * Asset transfers the gateway is running right now, keyed by transfer id (`core`,
 * `tun`, `geo:machine`, `geo:node`). The console needs an explicit stop because a
 * walk-away is INVISIBLE here: measured on Bun 1.3.14, a client that abandons a
 * hijacked NDJSON response fires no `close` on the request, the response or the
 * socket until the response ends, and a queued write callback never runs. So
 * the only reliable stop signal is the console saying so (ADR-0022), and it has
 * to reach the transfer it belongs to — never another one.
 */
const liveTransfers = new Map<string, AbortController>();

/** NDJSON streams: one core install, one TUN runtime install, one geo sync per egress route. */
const CORE_TRANSFER = 'core';
const TUN_TRANSFER = 'tun';
const geoTransferId = (route: 'machine' | 'node'): string => `geo:${route}`;
const ruleSetTransferId = (scope: string, route: 'machine' | 'node'): string => `ruleset:${scope}:${route}`;
const RULE_PROVIDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RULE_PROVIDER_BEHAVIORS = new Set<MihomoRuleProviderBehavior>(['domain', 'ipcidr', 'classical']);
const RULE_PROVIDER_FORMATS = new Set<MihomoRuleProviderFormat>(['mrs', 'yaml', 'text']);

/** Refusal when the config-boundary sanitizer drops a rule-set provider draft. */
const RULE_PROVIDER_REJECTED_MESSAGE =
  'rule-set provider was rejected: url must be a valid http(s) URL of at most 2048 characters without control characters, and name must be non-empty';

function parseRuleProviderDraft(
  body: Record<string, unknown>,
  fallback?: MihomoRuleProvider,
): { provider: MihomoRuleProvider | null; error?: string } {
  const id = typeof body.id === 'string' ? body.id.trim() : (fallback?.id ?? '');
  const name = typeof body.name === 'string' ? body.name.trim() : (fallback?.name ?? '');
  const url = typeof body.url === 'string' ? body.url.trim() : (fallback?.url ?? '');
  const behaviorRaw = typeof body.behavior === 'string' ? body.behavior.trim().toLowerCase() : (fallback?.behavior ?? 'domain');
  const formatRaw = typeof body.format === 'string' ? body.format.trim().toLowerCase() : (fallback?.format ?? 'yaml');
  if (!RULE_PROVIDER_ID_RE.test(id)) return { provider: null, error: 'id must match [A-Za-z0-9_-]{1,64}' };
  if (!name || name.length > 80) return { provider: null, error: 'name is required (max 80 chars)' };
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { provider: null, error: 'url must use http:// or https://' };
    }
  } catch {
    return { provider: null, error: 'url must be a valid http(s) URL' };
  }
  if (!RULE_PROVIDER_BEHAVIORS.has(behaviorRaw as MihomoRuleProviderBehavior)) {
    return { provider: null, error: 'behavior must be domain, ipcidr or classical' };
  }
  if (!RULE_PROVIDER_FORMATS.has(formatRaw as MihomoRuleProviderFormat)) {
    return { provider: null, error: 'format must be mrs, yaml or text' };
  }
  const behavior = behaviorRaw as MihomoRuleProviderBehavior;
  const format = formatRaw as MihomoRuleProviderFormat;
  if (format === 'mrs' && behavior === 'classical') {
    return { provider: null, error: 'mrs format does not support classical behavior' };
  }
  return {
    provider: {
      id,
      name,
      behavior,
      format,
      url,
      enabled: body.enabled !== undefined ? body.enabled !== false : (fallback?.enabled !== false),
    },
  };
}
/** One hostname label set — what the DNS test dialog accepts before it reaches the controller. */
const DNS_QUERY_NAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * One resumable asset transfer wired to one NDJSON response: the signal the
 * engine downloads under, a `send` that stops writing once the socket is gone,
 * and `finish` to end the response and unregister the transfer. The `close` listener
 * stays as a safety net for runtimes that do report a disconnect; it must skip a
 * normal end (`writableEnded`) and abort WITH a reason, so a stop surfaces as a
 * cancelled outcome instead of the engine's reasonless AbortError.
 */
function startAssetTransfer(raw: ServerResponse, transferId: string): {
  signal: AbortSignal;
  send: (evt: Record<string, unknown>) => void;
  finish: () => void;
} {
  let closed = false;
  const abort = new AbortController();
  liveTransfers.set(transferId, abort);
  raw.on('close', () => {
    closed = true;
    if (!raw.writableEnded) abort.abort(new Error('client disconnected'));
  });
  return {
    signal: abort.signal,
    send: (evt) => {
      if (closed) return;
      try {
        raw.write(`${JSON.stringify(evt)}\n`);
      } catch {
        closed = true;
      }
    },
    finish: () => {
      if (liveTransfers.get(transferId) === abort) liveTransfers.delete(transferId);
      if (!raw.writableEnded) raw.end();
    },
  };
}

function currentProxy(): ProxyConfig {
  return loadConfig().proxy ?? {};
}

function persistProxy(next: ProxyConfig): { success: boolean; error?: string } {
  return saveConfig({ proxy: mergeProxyConfig(currentProxy(), next) });
}

function clientOrNull(proxy: ProxyConfig): MihomoClient | null {
  const secret = (proxy.mihomo?.controllerSecret || '').trim();
  const port = proxy.mihomo?.controllerPort;
  if (!secret || !port) return null;
  return new MihomoClient({ port, secret });
}

function opBody(result: MihomoOpResult) {
  return { status: result.ok ? 'ok' as const : 'error' as const, ...result };
}

function badSubscription(message: string) {
  return { status: 'error' as const, message };
}


function normalizeDraft(body: any, id: string): MihomoSubscription {
  return {
    id,
    name: typeof body?.name === 'string' ? body.name : '',
    url: typeof body?.url === 'string' ? body.url : '',
    interval: typeof body?.interval === 'number' ? body.interval : undefined,
    ...(typeof body?.proxy === 'string' ? { proxy: body.proxy } : {}),
    enabled: body?.enabled !== false,
  };
}

/**
 * Whitelist one manual node through the shared field table, so the route and
 * the read path can never disagree about what a valid node is. A rejected row
 * names the offending field; the caller answers 400 for the console.
 */
function sanitizeNodeDraft(body: unknown, id: string): { node: MihomoManualNode | null; errorField?: string } {
  return sanitizeTypedNode((body ?? {}) as Record<string, unknown>, id);
}

/** One pasted document → proxy mappings. Accepts a single mapping, a list of
 *  them, or a Clash fragment carrying `proxies:` — the three shapes an
 *  operator copies out of a profile. */
function parseNodeYamlBatch(text: string): Record<string, unknown>[] | null {
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch {
    return null;
  }
  const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as { proxies?: unknown })
    : null;
  const items: unknown[] = Array.isArray(parsed)
    ? parsed
    : record && Array.isArray(record.proxies) ? record.proxies : [parsed];
  return items.filter((item): item is Record<string, unknown> =>
    Boolean(item) && typeof item === 'object' && !Array.isArray(item));
}

/** Empty/omitted → `undefined` (fall back to the persisted value); malformed
 *  or non-http(s) → null (caller answers 400). */
function parseRequestTestUrl(raw: unknown): string | null | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const value = raw.trim();
  try {
    const parsed = new URL(value);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

/** A raw mapping goes through the same sanitizer as a hand-edited config row,
 *  so identity/uniqueness rules cannot drift between the two entry points. */
function sanitizeNodeYamlDraft(draft: Record<string, unknown>, id: string): MihomoManualNode | null {
  const cleaned = sanitizeProxyConfig({ mihomo: { manualNodes: [{ id, yaml: stringify(draft) }] } });
  return cleaned.mihomo?.manualNodes?.[0] ?? null;
}

/** Every group name mihomo will expose in the generated config. */
function mihomoGroupNames(proxy: ProxyConfig): string[] {
  return [
    proxy.mihomo?.selectedGroup || DEFAULT_MIHOMO_GROUP,
    ...(proxy.mihomo?.groups ?? []).map((group) => group.name),
  ];
}

/** Names the core owns, or any generated group a proxy must not shadow. */
function nodeNameConflict(name: string, groups: readonly string[], others: MihomoManualNode[]): string | null {
  const upper = name.toUpperCase();
  if (['PROXY', 'DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'GLOBAL', 'COMPATIBLE'].includes(upper)
    || groups.some((group) => group.toUpperCase() === upper)) {
    return `node name "${name}" is reserved`;
  }
  if (others.some((node) => node.name.toLowerCase() === name.toLowerCase())) {
    return `node name "${name}" already exists`;
  }
  return null;
}

/**
 * Every stored reference to a manual node is its display name: custom-group
 * membership (`groups[].proxies`), the remembered per-group pick
 * (`selectedNodes` values) and a subscription's download route
 * (`subscriptions[].proxy`). Renaming the node without rewriting them would
 * make the next sanitize pass drop the membership and leave the other two
 * names dangling, so the rename write carries the rewritten references in the
 * same save. Matching is case-insensitive because mihomo names collide that
 * way and the loader resolves stored references the same way.
 */
function renameManualNodeRefs(proxy: ProxyConfig, oldName: string, newName: string): {
  groups: MihomoProxyGroupConfig[];
  selectedNodes: Record<string, string>;
  subscriptions: MihomoSubscription[];
  rules: MihomoCustomRule[];
  matchTarget?: string;
} {
  const oldKey = oldName.toLowerCase();
  const groups = (proxy.mihomo?.groups ?? []).map((group) => {
    if (!group.proxies?.some((item) => item.toLowerCase() === oldKey)) return group;
    const seen = new Set<string>();
    const proxies: string[] = [];
    for (const item of group.proxies) {
      const next = item.toLowerCase() === oldKey ? newName : item;
      const key = next.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      proxies.push(next);
    }
    return { ...group, proxies };
  });
  const selectedNodes = Object.fromEntries(
    Object.entries(proxy.mihomo?.selectedNodes ?? {}).map(([group, name]) => [group, name.toLowerCase() === oldKey ? newName : name]),
  );
  const subscriptions = (proxy.mihomo?.subscriptions ?? []).map((sub) => (
    typeof sub.proxy === 'string' && sub.proxy.toLowerCase() === oldKey ? { ...sub, proxy: newName } : sub
  ));
  const rules = (proxy.mihomo?.rules ?? []).map((rule) => (
    typeof rule.target === 'string' && rule.target.toLowerCase() === oldKey ? { ...rule, target: newName } : rule
  ));
  const matchTarget = typeof proxy.mihomo?.matchTarget === 'string' && proxy.mihomo.matchTarget.toLowerCase() === oldKey
    ? newName
    : proxy.mihomo?.matchTarget;
  return { groups, selectedNodes, subscriptions, rules, ...(matchTarget !== undefined ? { matchTarget } : {}) };
}

function manualNodeFailure() {
  return 'node needs a name, a protocol, server, port and the credentials that protocol requires (or a complete Clash proxy mapping)';
}

export function registerMihomoRoutes(app: FastifyInstance): void {
  // Proxy auto-config for clients that cannot take a bare host:port (browsers,
  // OS network preferences): one URL, no secrets, so it sits outside /api and
  // is whitelisted in the auth preHandler. It points at the INGRESS proxy — the
  // machine-wide entry — never at the sealed mixed port, so browser traffic
  // still passes the rule table. Generated on every fetch from the bound
  // ingress port while the listener is running, so a save that has not been
  // applied yet cannot point browsers at a port nothing is listening on.
  app.get(PAC_PATH, async (_req, reply) => {
    const proxyPort = liveIngressListenPorts(loadConfig().ingressProxy).port;
    reply.header('content-type', 'application/x-ns-proxy-autoconfig; charset=utf-8');
    reply.header('cache-control', 'no-store');
    return reply.send(buildPacScript({ proxyPort }));
  });

  app.get('/api/admin/proxy/mihomo/status', async () => {
    const status = await getMihomoStatus();
    const proxy = currentProxy();
    const configured = proxy.mihomo?.routingMode ?? 'rule';
    // The core is the only truth for what it is actually doing: an operator can
    // flip the mode from another client (or the core can fall back), so the
    // console shows the LIVE value when the controller answers and keeps the
    // configured one as the request/edit baseline.
    let live: 'rule' | 'global' | 'direct' | null = null;
    if (status.running) {
      const client = clientOrNull(proxy);
      if (client) {
        try {
          live = await client.routingMode();
        } catch {
          live = null;
        }
      }
    }
    return { status: 'ok', ...status, routingMode: configured, liveRoutingMode: live };
  });

  // The core's own output, captured from the process this gateway spawned, or
  // tailed from the supervisor's log file for a supervised core (ADR-0065).
  // Memory-only and deliberately independent of the controller: a core that
  // just died still has its last lines here. An adopted core was not spawned
  // by this process, so it contributes nothing.
  // `after` = the last row id the console holds; only newer rows come back.
  // A cursor the ring no longer contains answers `reset: true` with the full
  // tail, so an evicted (or cleared) history re-primes instead of appending.
  app.get('/api/admin/proxy/mihomo/logs', async (req) => {
    const after = (req.query as Record<string, unknown> | undefined)?.after;
    return {
      status: 'ok',
      ...mihomoCoreLogsSince(typeof after === 'string' && after ? after : undefined),
    };
  });

  app.delete('/api/admin/proxy/mihomo/logs', async () => {
    clearMihomoCoreLogs();
    return { status: 'ok' };
  });

  // DNS lookup lines are extracted from the core's debug output while a
  // time-bounded capture lease is active. Polling this endpoint renews the
  // lease; the lease timer restores `log-level: warning` when the console
  // stops polling. The ring is memory-only, like the core log ring.
  app.get('/api/admin/proxy/mihomo/dns-logs', async (req) => {
    const after = (req.query as Record<string, unknown> | undefined)?.after;
    const slice = mihomoDnsLogsSince(typeof after === 'string' && after ? after : undefined);
    const capture = renewMihomoDnsCapture();
    return { status: 'ok', ...slice, ...capture };
  });

  app.post('/api/admin/proxy/mihomo/dns-logs/capture', async (req, reply) => {
    const raw = (req.body as { active?: unknown } | null)?.active;
    if (raw !== undefined && typeof raw !== 'boolean') {
      return reply.status(400).send({ status: 'error', message: 'active must be a boolean' });
    }
    const active = raw !== false;
    if (!active) {
      return { status: 'ok', ...(await stopMihomoDnsCapture()) };
    }
    const proxy = currentProxy();
    const client = clientOrNull(proxy);
    if (!client) {
      return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    }
    const status = await getMihomoStatus();
    if (!status.running) {
      return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    }
    try {
      return { status: 'ok', ...(await startMihomoDnsCapture(client)) };
    } catch (err) {
      return reply.status(502).send(controllerFailure(err));
    }
  });

  app.delete('/api/admin/proxy/mihomo/dns-logs', async () => {
    clearMihomoDnsLogs();
    return { status: 'ok' };
  });

  // One-shot DNS lookup for the console's test dialog. It goes through the
  // live core's own resolver (`GET /dns/query`), so the configured nameservers
  // and viaProxy chain are what actually answer. A/AAAA answers get best-effort
  // geo metadata (ipwho.is via the core's node route); a failed lookup leaves
  // the address intact with `geo: null`.
  app.post('/api/admin/proxy/mihomo/dns-query', async (req, reply) => {
    const body = (req.body ?? {}) as { name?: unknown; type?: unknown; lang?: unknown };
    const name = typeof body.name === 'string' ? body.name.trim().replace(/\.$/, '').toLowerCase() : '';
    if (!name || !DNS_QUERY_NAME_RE.test(name)) {
      return reply.status(400).send({ status: 'error', message: 'invalid domain name' });
    }
    const type = body.type === undefined ? 'A' : typeof body.type === 'string' ? body.type.trim().toUpperCase() : '';
    if (type !== 'A' && type !== 'AAAA') {
      return reply.status(400).send({ status: 'error', message: 'type must be A or AAAA' });
    }
    const lang = typeof body.lang === 'string' ? body.lang.trim() : undefined;
    const proxy = currentProxy();
    const client = clientOrNull(proxy);
    if (!client || !(await getMihomoStatus()).running) {
      return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    }
    let result;
    try {
      result = await client.dnsQuery(name, type);
    } catch (err) {
      if (err instanceof MihomoControllerError && err.status === 500) {
        if (/context deadline exceeded|i\/o timeout/i.test(err.message)) {
          return reply.status(504).send({ status: 'error', code: 'dns-timeout', message: 'DNS query timed out' });
        }
        if (/DNS section is disabled/i.test(err.message)) {
          return reply.status(502).send({ status: 'error', code: 'dns-disabled', message: 'DNS section is disabled' });
        }
      }
      return reply.status(502).send(controllerFailure(err));
    }
    let geoFetch: typeof fetch | undefined;
    try {
      geoFetch = await geoFetchFor('node', {
        mixedPort: proxy.mihomo?.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT,
        secret: proxy.mihomo?.controllerSecret,
      });
    } catch {
      geoFetch = undefined;
    }
    const answers = await Promise.all(result.answers.map(async (answer) => {
      if (answer.type !== 'A' && answer.type !== 'AAAA') return { ...answer, geo: null };
      const geo = await lookupIpGeo(answer.data, { lang, fetchImpl: geoFetch });
      return { ...answer, geo };
    }));
    return { status: 'ok', name, type, rcode: result.rcode, answers };
  });

  // IP purity check for the console's proxy core panel. Runs through the
  // running core's mixed port (the selected node is the egress) and speaks the
  // site's challenge/signature protocol on one HTTP/2 session (ip-purity.ts).
  // Read-only: no config is written and no proxy credential appears in errors.
  app.post('/api/admin/proxy/mihomo/ip-purity', async (_req, reply) => {
    const proxy = currentProxy();
    const client = clientOrNull(proxy);
    if (!client || !(await getMihomoStatus()).running) {
      return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    }
    const mixedPort = proxy.mihomo?.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT;
    const proxyUrl = mihomoMixedProxyEndpoint(mixedPort, proxy.mihomo?.controllerSecret).url;
    try {
      const result = await queryIpPurity({ proxyUrl });
      return { status: 'ok', result };
    } catch (err) {
      if (err instanceof IpPurityError) {
        return reply
          .status(err.code === 'ip-purity-timeout' ? 504 : 502)
          .send({ status: 'error', code: err.code, message: err.message });
      }
      return reply.status(502).send({ status: 'error', code: 'ip-purity-upstream', message: 'IP purity lookup failed' });
    }
  });

  // Outbound mode (rule / global / direct) — the deliberate kill switch next to
  // "stop the core": direct keeps subscriptions updating and the controller
  // alive while traffic bypasses the tunnel. Persisted for the next start AND
  // hot-applied through PATCH /configs, so no restart rewrites the config file.
  app.post('/api/admin/proxy/mihomo/routing-mode', async (req, reply) => {
    const raw = (req.body as { mode?: unknown } | null)?.mode;
    if (raw !== 'rule' && raw !== 'global' && raw !== 'direct') {
      return reply.status(400).send({ status: 'error', message: 'mode must be rule, global or direct' });
    }
    if (raw !== 'rule' && readTunCaptureState()) {
      // TUN capture routes through the rule table; global/direct would bypass
      // the ingress redirect and the direct-bypass listener.
      return reply.status(409).send({ status: 'error', message: 'routing mode must stay rule while TUN capture is active' });
    }
    const proxy = currentProxy();
    const merged = mergeProxyConfig(proxy, { mihomo: { routingMode: raw } });
    const result = persistProxy(merged);
    if (!result.success) return reply.status(400).send({ status: 'error', message: result.error || 'save failed' });
    const client = clientOrNull(merged);
    const running = client ? (await getMihomoStatus()).running : false;
    if (!client || !running) {
      // Saved for the next start; nothing live to patch.
      return { status: 'ok', routingMode: raw, live: false };
    }
    try {
      await client.setRoutingMode(raw);
      return { status: 'ok', routingMode: raw, live: true };
    } catch (err) {
      const message = err instanceof MihomoControllerError ? err.message : String((err as Error)?.message ?? err);
      return { status: 'ok', routingMode: raw, live: false, warning: message };
    }
  });

  // Start/stop persist the INTENT, not just this one process operation. The
  // post-save reconcile reads `autoStart`, so without this write a core started
  // by hand would be killed by the next unrelated config save, and a core
  // stopped by hand would be resurrected by it.
  app.post('/api/admin/proxy/mihomo/start', async () => {
    const marked = persistProxy({ mihomo: { autoStart: true } });
    if (!marked.success) {
      return { status: 'error' as const, ok: false, error: marked.error ?? 'save failed' };
    }
    const result = await startMihomoSidecar();
    // A failed start must not leave a "should be running" flag behind, or every
    // later save would retry a missing/broken binary.
    if (!result.ok) persistProxy({ mihomo: { autoStart: false } });
    return opBody(result);
  });
  app.post('/api/admin/proxy/mihomo/stop', async () => {
    return withTunAutoRecoveryPaused(async () => {
      const result = await stopMihomoSidecar();
      // Only persist after the process is actually down: a failed stop that
      // marked the core as not-wanted would silently disarm auto-start.
      if (result.ok) {
        // Stopping the core tears down its TUN device; drop the capture marker
        // and scrub any stale TUN section from the generated config with it, so
        // the next reconcile/start never resurrects capture from disk.
        if (readTunCaptureState() !== null || generatedMihomoConfigHasTun()) {
          clearTunCaptureState();
          await scrubTunFromGeneratedConfig();
        }
        persistProxy({ mihomo: { autoStart: false } });
      }
      return opBody(result);
    });
  });
  app.post('/api/admin/proxy/mihomo/restart', async () => {
    const marked = persistProxy({ mihomo: { autoStart: true } });
    if (!marked.success) {
      return { status: 'error' as const, ok: false, error: marked.error ?? 'save failed' };
    }
    const result = await restartMihomoSidecar();
    if (!result.ok) persistProxy({ mihomo: { autoStart: false } });
    return opBody(result);
  });

  // Streaming install: a release binary is tens of MB, so the console needs a
  // percentage instead of a button that says "downloading…" for a minute.
  // Same NDJSON shape as the README translation: `progress` (bytes) events
  // then exactly one `result` carrying the plain install outcome.
  app.post('/api/admin/proxy/mihomo/install', async (req, reply) => {
    const version = typeof (req.body as { version?: unknown } | null)?.version === 'string'
      ? (req.body as { version: string }).version
      : undefined;
    const restart = (req.body as { restart?: unknown } | null)?.restart === true;
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const t = startAssetTransfer(raw, CORE_TRANSFER);
    let lastSent = 0;
    try {
      const result = await installMihomoBinary({
        version,
        ...(restart ? { restart: true } : {}),
        signal: t.signal,
        // Coalesce byte ticks: one event per 100ms is plenty for a progress bar
        // and keeps a fast link from flooding the socket.
        onProgress: (downloaded, total) => {
          const now = Date.now();
          if (now - lastSent < 100 && downloaded !== total) return;
          lastSent = now;
          t.send({ type: 'progress', downloaded, total });
        },
      });
      t.send({ type: 'result', status: result.ok ? 'ok' : 'error', ...result });
    } catch (err) {
      // An abort (disconnect, or shutdown mid-transfer) is a cancelled download,
      // not a mystery: the `.part` and its sidecar stay on disk, so the next
      // click resumes. Reporting it as `download-aborted` keeps the console on
      // the resume copy instead of leaking the engine's abort wording.
      const aborted = t.signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      t.send({ type: 'result', status: 'error', ok: false, code: aborted ? 'download-aborted' : 'install-failed', error: aborted ? 'download cancelled' : message });
    }
    t.finish();
  });

  // Console-side installer for the TUN capture runtime: fills whichever piece
  // `checkTunAvailability` reports missing so the operator never has to place
  // files by hand. MetaCubeX release archives carry only mihomo.exe, so the
  // Windows driver comes from the official Wintun archive (pinned SHA-256) and
  // lands beside the core executable. Same NDJSON shape and cancel registry as
  // the core install.
  app.post('/api/admin/proxy/tun/install', async (req, reply) => {
    const restart = (req.body as { restart?: unknown } | null)?.restart === true;
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const t = startAssetTransfer(raw, TUN_TRANSFER);
    let lastSent = 0;
    const progress = (asset: string) => (downloaded: number, total: number) => {
      const now = Date.now();
      if (now - lastSent < 100 && downloaded !== total) return;
      lastSent = now;
      t.send({ type: 'progress', stage: 'download', asset, downloaded, total });
    };
    const fail = (code: string, error: string, extra: Record<string, unknown> = {}) => {
      t.send({ type: 'result', status: 'error', ok: false, code, error, ...extra });
      t.finish();
    };
    const platform = process.platform;
    if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
      fail('platform-unsupported', `TUN capture is not supported on ${platform}`);
      return;
    }
    try {
      const proxy = currentProxy();
      const configured = (proxy.mihomo?.binaryPath || '').trim();
      let binaryPath = resolveMihomoBinary(configured).path;
      let core: InstallMihomoResult | undefined;
      if (!binaryPath) {
        const destPath = configured ? path.resolve(configured) : defaultMihomoBinaryPath(platform);
        core = await installMihomoBinary({
          destPath,
          ...(restart ? { restart: true } : {}),
          signal: t.signal,
          onProgress: progress('mihomo'),
        });
        if (!core.ok) {
          fail(core.code ?? 'install-failed', core.error || 'could not install the proxy core', { core });
          return;
        }
        binaryPath = core.path ?? destPath;
      }
      let driver: InstallWintunResult | undefined;
      if (platform === 'win32' && !findWintunDll(binaryPath)) {
        driver = await installWintunDriver({
          binaryPath,
          ...(restart ? { restart: true } : {}),
          signal: t.signal,
          onProgress: progress('wintun.dll'),
        });
        if (!driver.ok) {
          fail(driver.code ?? 'install-failed', driver.error || 'could not install the Wintun driver', { core, driver });
          return;
        }
      }
      const availability = await checkTunAvailability();
      t.send({
        type: 'result',
        status: 'ok',
        ok: true,
        ...(core ? { core } : {}),
        ...(driver ? { driver } : {}),
        available: availability.available,
        ...(availability.reason ? { reason: availability.reason } : {}),
      });
    } catch (err) {
      const aborted = t.signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      t.send({
        type: 'result',
        status: 'error',
        ok: false,
        code: aborted ? 'download-aborted' : 'install-failed',
        error: aborted ? 'download cancelled' : message,
      });
    }
    t.finish();
  });

  // Stop a transfer the operator walked away from. The console calls this when
  // it cancels or leaves the page (keepalive fetch) — see `liveTransfers` for
  // why a disconnect cannot be detected from the socket here. The abort carries
  // a reason so the engine reports `download-aborted`, and the `.part` plus its
  // sidecar stay on disk: the next click resumes from the bytes it has.
  app.post('/api/admin/proxy/mihomo/transfers/cancel', async (req) => {
    const body = (req.body ?? {}) as { transferId?: unknown };
    const transferId = typeof body.transferId === 'string' ? String(body.transferId) : '';
    const controller = liveTransfers.get(transferId);
    if (!controller) return { status: 'ok', cancelled: false };
    controller.abort(new Error('cancelled by the console'));
    return { status: 'ok', cancelled: true };
  });

  // The rule table the RUNNING core reports: the console shows what is in
  // effect instead of what the generated config was supposed to say. A dead
  // core has no table — 409 not-running, the same code every other
  // controller-backed action answers with.
  app.get('/api/admin/proxy/mihomo/rules', async (_req, reply) => {
    const client = clientOrNull(currentProxy());
    if (!client) return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    try {
      const rules = (await client.rules()).map((row) => ({ ...row, system: isGatewayTunRule(row) || isGatewayRouteRule(row) }));
      return { status: 'ok', rules };
    } catch {
      return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    }
  });

  // Active rule probe: opens a lightweight HTTP CONNECT tunnel through the
  // running core's loopback mixed port (no remote HTTP payload sent) and reads
  // the core's authoritative verdict from `/connections` and `/logs`.
  app.post('/api/admin/proxy/mihomo/rules/probe', async (req, reply) => {
    const body = (req.body ?? {}) as { target?: unknown; timeoutMs?: unknown };
    const target = parseRuleProbeTarget(body.target);
    if (!target) {
      return reply.status(400).send({
        status: 'error',
        message: 'invalid probe target (enter a URL, domain, host:port, or IP)',
      });
    }
    const proxy = currentProxy();
    const client = clientOrNull(proxy);
    if (!client || !(await getMihomoStatus()).running) {
      return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    }
    const mixedPort = proxy.mihomo?.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT;
    const secret = proxy.mihomo?.controllerSecret;
    const timeoutMs = requestedDelayTimeout(body.timeoutMs);
    const result = await probeMihomoRule({ target, client, mixedPort, secret, timeoutMs });
    return { status: 'ok', ...result };
  });

  // The direct/split presets the console offers. Served from the backend so the
  // rule rows have ONE declaration (a frontend copy would be a drift twin of
  // the seeded defaults) and the console never hardcodes a payload.
  app.get('/api/admin/proxy/mihomo/rules/presets', async (req) => {
    const rawCountry = (req.query as Record<string, unknown> | undefined)?.country;
    const country = typeof rawCountry === 'string' && /^[A-Za-z]{2}$/.test(rawCountry.trim())
      ? rawCountry.trim().toUpperCase()
      : undefined;
    return {
      status: 'ok',
      defaults: MIHOMO_LAN_DIRECT_RULES,
      cn: MIHOMO_CN_DIRECT_RULES,
      blacklist: {
        rules: MIHOMO_PRESET_BLACKLIST_RULES,
        matchTarget: 'PROXY',
        recommendedDnsSplitMode: 'rules' as const,
        recommendedDirectCountry: 'CN',
      },
      whitelist: {
        rules: MIHOMO_PRESET_WHITELIST_RULES,
        matchTarget: 'DIRECT',
        recommendedDnsSplitMode: 'rules' as const,
        recommendedDirectCountry: 'CN',
      },
      ...(country ? {
        region: {
          country,
          rules: buildRegionDirectRules(country),
          matchTarget: 'PROXY',
          recommendedDnsSplitMode: 'rules' as const,
          recommendedDirectCountry: country,
        },
      } : {}),
    };
  });

  // State of the geo databases GEOIP/GEOSITE rules are evaluated against.
  // Sizes only — no content, no path beyond the file names mihomo owns.
  app.get('/api/admin/proxy/mihomo/geo', async () => ({
    status: 'ok',
    ...geoReport(mihomoWorkDir()),
  }));

  // Explicit geo-data install. NDJSON for the same reason as the binary
  // download: two files, ~12 MB together, and a silent multi-second request is
  // indistinguishable from a hang. `progress` events carry the asset key and
  // byte counts, then exactly one `result`.
  //
  // `route` names the egress (ADR-0022): `machine` (the default) is the
  // machine's own network — OS system proxy when one is enabled, bypass list
  // honoured, direct otherwise — and `node` goes through the core's mixed
  // port, i.e. the selected node. The node route refuses while the core is down;
  // the machine route never needs the core.
  app.post('/api/admin/proxy/mihomo/geo', async (req, reply) => {
    const body = (req.body ?? {}) as { route?: unknown; refresh?: unknown; restart?: unknown };
    const requested = body.route;
    const route = requested === undefined ? 'machine' : requested === 'machine' || requested === 'node' ? requested : null;
    if (route === null) {
      return reply.status(400).send({ status: 'error', message: 'route must be machine or node' });
    }
    const refresh = body.refresh === true;
    const restart = body.restart === true;
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const t = startAssetTransfer(raw, geoTransferId(route));
    let lastSent = 0;
    try {
      const dir = mihomoWorkDir();
      let fetchImpl: typeof fetch | undefined;
      if (route === 'node' && (refresh || !geoAssetsPresent(dir))) {
        // The node route is the core's own exit; a configured controller is not
        // proof the mixed port is listening, so ask the live status.
        const status = await getMihomoStatus();
        if (!status.running) {
          t.send({ type: 'result', status: 'error', ok: false, code: 'not-running', present: false, files: geoReport(dir).files });
          t.finish();
          return;
        }
        const proxy = currentProxy();
        fetchImpl = await geoFetchFor('node', {
          mixedPort: proxy.mihomo?.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT,
          secret: proxy.mihomo?.controllerSecret,
        });
      } else if (route === 'machine') {
        fetchImpl = await geoFetchFor('machine', { osProxyReader });
      }
      const result = await downloadMihomoGeoAssets(dir, {
        fetchImpl,
        refresh,
        ...(restart ? { restart: true } : {}),
        signal: t.signal,
        // One event per 100ms is plenty for a progress bar and keeps a fast
        // link from flooding the socket.
        onProgress: (file, downloaded, total) => {
          const now = Date.now();
          if (now - lastSent < 100 && downloaded !== total) return;
          lastSent = now;
          t.send({ type: 'progress', file, downloaded, total });
        },
      });
      t.send({ type: 'result', status: result.ok ? 'ok' : 'error', ...result });
    } catch (err) {
      const aborted = t.signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      t.send({ type: 'result', status: 'error', ok: false, code: aborted ? 'download-aborted' : 'geo-download-failed', error: aborted ? 'download cancelled' : message, present: geoAssetsPresent(mihomoWorkDir()), files: geoReport(mihomoWorkDir()).files });
    }
    t.finish();
  });

  // Operator-authored rules. The body is the WHOLE ordered list: this is a rule
  // TABLE, so a patch-style merge would silently reorder or resurrect rows the
  // operator deleted. Sanitizing happens on the config boundary (whitelisted
  // types/targets, no separators in the payload), which is also why the saved
  // list — not the requested one — is echoed back.
  app.put('/api/admin/proxy/mihomo/rules', async (req, reply) => {
    const body = (req.body ?? {}) as { rules?: unknown; matchTarget?: unknown };
    if (!Array.isArray(body.rules)) {
      return reply.status(400).send({ status: 'error', message: 'rules must be an array' });
    }
    const proxy = currentProxy();
    const patch: NonNullable<ProxyConfig['mihomo']> = { rules: body.rules as MihomoCustomRule[] };
    if (typeof body.matchTarget === 'string') {
      patch.matchTarget = body.matchTarget.trim() as MihomoRuleTarget;
    }
    const merged = mergeProxyConfig(proxy, { mihomo: patch });
    const dir = mihomoWorkDir();
    // Geo rules and CN DNS split need the local geo databases; RULE-SET rows
    // need their offline-managed local files. Refuse BEFORE persisting so the
    // saved file and the running core never drift apart.
    const dnsError = mihomoDnsSplitValidationError(merged.mihomo?.dns);
    if (dnsError) {
      return reply.status(400).send({
        status: 'error',
        code: 'dns-country-required',
        message: dnsError,
      });
    }
    if (mihomoConfigNeedsGeo(merged.mihomo) && !geoAssetsPresent(dir)) {
      return reply.status(400).send({
        status: 'error',
        code: 'geo-missing',
        message: 'GEOIP/GEOSITE rules or geo-based DNS split need the geo databases — download them in the proxy core panel first',
      });
    }
    const missingSets = missingRuleSets(dir, merged.mihomo?.ruleProviders, merged.mihomo?.rules);
    if (missingSets.length > 0) {
      return reply.status(400).send({
        status: 'error',
        code: 'ruleset-missing',
        missing: missingSets,
        message: `RULE-SET rules need local rule-set files (${missingSets.join(', ')}) — download them in the proxy core panel first`,
      });
    }
    const result = persistProxy(merged);
    if (!result.success) return reply.status(400).send({ status: 'error', message: result.error || 'save failed' });
    const sidecar = await reconcileMihomoSidecar();
    return {
      status: 'ok',
      rules: merged.mihomo?.rules ?? [],
      matchTarget: merged.mihomo?.matchTarget ?? 'PROXY',
      sidecar: opBody(sidecar),
    };
  });

  // Import a subscription's own `rules:` as a DRAFT (nothing is saved here).
  // The console merges the rows into its editable list, so the operator reviews
  // and commits them through the PUT above — an import must never move traffic
  // on its own. Flattening rules live in mihomo-rules-import.ts; this route only
  // resolves the source and returns the counts to report.
  app.post('/api/admin/proxy/mihomo/rules/import', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const mapUnknownTarget = body.mapUnknownTarget !== false;
    let text: string;
    /** Where the imported document came from — the console says so out loud. */
    let fromCache = false;
    /** Subscription name used as the provenance label on imported rows. */
    let subscriptionName = '';
    if (body.source === 'text') {
      if (typeof body.text !== 'string' || !body.text.trim()) {
        return reply.status(400).send({ status: 'error', message: 'text is required' });
      }
      text = body.text;
    } else {
      const id = typeof body.subscriptionId === 'string' ? body.subscriptionId : '';
      const subscription = (currentProxy().mihomo?.subscriptions ?? []).find((item) => item.id === id);
      if (!subscription) {
        return reply.status(404).send({ status: 'error', message: 'subscription not found' });
      }
      subscriptionName = subscription.name.trim();
      // Prefer the core's own provider cache: it is the document the running
      // config actually uses, it works offline, and it is the only source when
      // this runtime rejects the airport's TLS chain.
      const cached = await readCachedProviderYaml(mihomoWorkDir(), id);
      if (cached) {
        text = cached;
        fromCache = true;
      } else {
        try {
          // The URL may carry a token: neither it nor the body is logged or echoed.
          text = await fetchSubscriptionYaml(subscription.url);
        } catch (err) {
          return reply.status(502).send({
            status: 'error',
            code: 'import-failed',
            message: err instanceof Error ? err.message : 'subscription fetch failed',
          });
        }
      }
    }
    const knownRuleProviders = new Set(
      (currentProxy().mihomo?.ruleProviders ?? [])
        .filter((provider) => provider.enabled !== false)
        .map((provider) => provider.id),
    );
    return {
      status: 'ok',
      source: body.source === 'text' ? 'text' : fromCache ? 'cache' : 'network',
      // Provenance is stamped at import time so a later batch cleanup can name
      // where a rule came from without asking the operator.
      ...(body.source === 'text'
        ? importRulesFromText(text, { mapUnknownTarget, sourceLabel: 'paste', knownRuleProviders })
        : importRulesFromYaml(text, {
            mapUnknownTarget,
            sourceLabel: subscriptionName || 'subscription',
            knownRuleProviders,
          })),
    };
  });

  // Offline-managed rule-set providers (`rule-providers` rendered as `type: file`).
  app.get('/api/admin/proxy/mihomo/rule-providers', async () => {
    const dir = mihomoWorkDir();
    const swr = getRuleSetCatalogSwr(dir, {
      fetchFactory: () => geoFetchFor('machine', { osProxyReader }),
    });
    return {
      status: 'ok',
      ...ruleSetReport(dir, currentProxy().mihomo?.ruleProviders),
      catalog: swr.catalog,
      catalogMeta: swr.catalogMeta,
    };
  });

  app.get('/api/admin/proxy/mihomo/rule-providers/catalog', async () => {
    const swr = getRuleSetCatalogSwr(mihomoWorkDir(), {
      fetchFactory: () => geoFetchFor('machine', { osProxyReader }),
    });
    return {
      status: 'ok',
      catalog: swr.catalog,
      catalogMeta: swr.catalogMeta,
    };
  });

  app.post('/api/admin/proxy/mihomo/rule-providers/catalog/refresh', async (req, reply) => {
    const body = (req.body ?? {}) as { route?: unknown };
    const requested = body.route;
    const route = requested === undefined ? 'machine' : requested === 'machine' || requested === 'node' ? requested : null;
    if (route === null) {
      return reply.status(400).send({ status: 'error', message: 'route must be machine or node' });
    }
    const proxy = currentProxy();
    if (route === 'node') {
      const status = await getMihomoStatus();
      if (!status.running) {
        return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
      }
    }
    const res = await refreshRuleSetCatalog(mihomoWorkDir(), {
      routeKey: route === 'node' ? 'node' : 'direct',
      fetchFactory: () => (
        route === 'node'
          ? geoFetchFor('node', {
            mixedPort: proxy.mihomo?.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT,
            secret: proxy.mihomo?.controllerSecret,
          })
          : geoFetchFor('machine', { osProxyReader })
      ),
    });
    return {
      status: res.ok ? 'ok' : 'error',
      ok: res.ok,
      catalog: res.catalog,
      catalogMeta: res.catalogMeta,
      ...(res.error ? { error: res.error } : {}),
    };
  });

  app.get('/api/admin/proxy/mihomo/rule-providers/catalog/:id/content', async (req, reply) => {
    const { id } = req.params as { id: string };
    const queryObj = (req.query ?? {}) as Record<string, unknown>;
    const requestedRoute = queryObj.route;
    const route = requestedRoute === undefined ? 'machine' : requestedRoute === 'machine' || requestedRoute === 'node' ? requestedRoute : null;
    if (route === null) {
      return reply.status(400).send({ status: 'error', message: 'route must be machine or node' });
    }
    const dir = mihomoWorkDir();
    const { catalog } = getRuleSetCatalogSwr(dir, { background: false });
    const entry = catalog.find((item) => item.id === id) ?? catalog.find((item) => item.id.toLowerCase() === id.toLowerCase());
    if (!entry) {
      return reply.status(404).send({ status: 'error', message: 'rule-set catalog entry not found' });
    }
    const configuredProviders = currentProxy().mihomo?.ruleProviders ?? [];
    const configuredShadow = configuredProviders.find((item) => item.id.toLowerCase() === entry.id.toLowerCase());
    const shadowMatchesEntry = Boolean(
      configuredShadow && configuredShadow.url === entry.url && configuredShadow.format === entry.format,
    );
    // The downloaded file is named after the configured provider id, which may
    // differ from the catalog id only by case (case-sensitive filesystems).
    const localProvider = shadowMatchesEntry ? configuredShadow! : entry;
    const hasLocal = ruleSetFileInfo(dir, localProvider).exists;
    const localMatchesEntry = hasLocal && (!configuredShadow || shadowMatchesEntry);
    let fetchImpl: typeof fetch | undefined;
    if (!localMatchesEntry) {
      if (route === 'node') {
        const status = await getMihomoStatus();
        if (!status.running) {
          return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
        }
        const proxy = currentProxy();
        fetchImpl = await geoFetchFor('node', {
          mixedPort: proxy.mihomo?.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT,
          secret: proxy.mihomo?.controllerSecret,
        });
      } else {
        fetchImpl = await geoFetchFor('machine', { osProxyReader });
      }
    }
    const q = typeof queryObj.q === 'string' ? queryObj.q : undefined;
    const offset = typeof queryObj.offset === 'string' && queryObj.offset.trim() ? Number(queryObj.offset) : undefined;
    const limit = typeof queryObj.limit === 'string' && queryObj.limit.trim() ? Number(queryObj.limit) : undefined;
    const ac = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableEnded) ac.abort();
    };
    reply.raw.once('close', onClose);
    try {
      const page = await previewMihomoCatalogRuleSetPage(dir, entry, {
        query: q,
        offset,
        limit,
        fetchImpl,
        signal: ac.signal,
        routeKey: route === 'node' ? 'node' : 'direct',
        configuredProviders,
      });
      return { status: 'ok', ...page };
    } catch (err) {
      if (err instanceof RuleSetContentError) {
        const status = err.code === 'ruleset-missing' ? 404 : err.code === 'ruleset-invalid-content' ? 422 : 502;
        return reply.status(status).send({ status: 'error', code: err.code, message: err.message });
      }
      const message = err instanceof Error ? err.message : 'failed to preview rule-set content';
      return reply.status(502).send({ status: 'error', code: 'ruleset-download-failed', message });
    } finally {
      reply.raw.removeListener('close', onClose);
    }
  });

  app.post('/api/admin/proxy/mihomo/rule-providers', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const proxy = currentProxy();
    const list = proxy.mihomo?.ruleProviders ?? [];
    if (list.length >= MIHOMO_RULE_PROVIDERS_MAX) {
      return reply.status(400).send({ status: 'error', message: `maximum of ${MIHOMO_RULE_PROVIDERS_MAX} rule-set providers reached` });
    }
    const parsed = parseRuleProviderDraft(body);
    if (!parsed.provider) {
      return reply.status(400).send({ status: 'error', message: parsed.error || 'invalid rule-set provider' });
    }
    if (list.some((item) => item.id.toLowerCase() === parsed.provider!.id.toLowerCase())) {
      return reply.status(409).send({ status: 'error', message: `rule-set provider "${parsed.provider.id}" already exists` });
    }
    const merged = mergeProxyConfig(proxy, { mihomo: { ruleProviders: [...list, parsed.provider] } });
    // The config boundary sanitizer decides what persists: a draft it dropped
    // must be refused, never echoed back as saved.
    const saved = merged.mihomo?.ruleProviders?.find((item) => item.id === parsed.provider!.id);
    if (!saved) {
      return reply.status(400).send({ status: 'error', message: RULE_PROVIDER_REJECTED_MESSAGE });
    }
    const result = persistProxy(merged);
    if (!result.success) return reply.status(400).send({ status: 'error', message: result.error || 'save failed' });
    return {
      status: 'ok',
      provider: saved,
      ...ruleSetReport(mihomoWorkDir(), merged.mihomo?.ruleProviders),
    };
  });

  app.get('/api/admin/proxy/mihomo/rule-providers/:id/content', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = (currentProxy().mihomo?.ruleProviders ?? []).find((item) => item.id === id);
    if (!existing) {
      return reply.status(404).send({ status: 'error', message: 'rule-set provider not found' });
    }
    const queryObj = (req.query ?? {}) as Record<string, unknown>;
    const q = typeof queryObj.q === 'string' ? queryObj.q : undefined;
    const offset = typeof queryObj.offset === 'string' && queryObj.offset.trim() ? Number(queryObj.offset) : undefined;
    const limit = typeof queryObj.limit === 'string' && queryObj.limit.trim() ? Number(queryObj.limit) : undefined;
    try {
      const page = await readMihomoRuleSetPage(mihomoWorkDir(), existing, { query: q, offset, limit });
      return { status: 'ok', ...page };
    } catch (err) {
      if (err instanceof RuleSetContentError) {
        const status = err.code === 'ruleset-missing' ? 404 : 422;
        return reply.status(status).send({ status: 'error', code: err.code, message: err.message });
      }
      const message = err instanceof Error ? err.message : 'failed to read rule-set content';
      return reply.status(500).send({ status: 'error', code: 'ruleset-invalid-content', message });
    }
  });

  app.put('/api/admin/proxy/mihomo/rule-providers/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const proxy = currentProxy();
    const list = proxy.mihomo?.ruleProviders ?? [];
    const existing = list.find((item) => item.id === id);
    if (!existing) {
      return reply.status(404).send({ status: 'error', message: 'rule-set provider not found' });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = parseRuleProviderDraft({ ...body, id: existing.id }, existing);
    if (!parsed.provider) {
      return reply.status(400).send({ status: 'error', message: parsed.error || 'invalid rule-set provider' });
    }
    const referenced = referencedRuleSetIds(proxy.mihomo?.rules).includes(existing.id);
    if (parsed.provider.enabled === false && referenced) {
      return reply.status(409).send({
        status: 'error',
        code: 'ruleset-in-use',
        message: `rule-set provider "${existing.id}" is referenced by active rules`,
      });
    }
    const nextList = list.map((item) => (item.id === id ? parsed.provider! : item));
    const merged = mergeProxyConfig(proxy, { mihomo: { ruleProviders: nextList } });
    // A draft the sanitizer dropped would silently delete the existing provider
    // (and dangle its RULE-SET references), so refuse before persisting.
    const saved = merged.mihomo?.ruleProviders?.find((item) => item.id === existing.id);
    if (!saved) {
      return reply.status(400).send({ status: 'error', message: RULE_PROVIDER_REJECTED_MESSAGE });
    }
    const result = persistProxy(merged);
    if (!result.success) return reply.status(400).send({ status: 'error', message: result.error || 'save failed' });
    // Keep the previous format's file on disk until the new contract downloads
    // cleanly (or the provider is deleted), so a network failure during sync
    // still permits instant rollback to the previous format. A behavior edit
    // changes the file contract too: the local file still encodes the previous
    // behavior, so require a sync (whose validator checks the new declaration)
    // before the core loads it. A URL edit invalidates the cached file too:
    // without a sync the core would keep loading the old source's data.
    const behaviorChanged = saved.behavior !== existing.behavior;
    const urlChanged = saved.url !== existing.url;
    if (referenced && (saved.format !== existing.format || behaviorChanged || urlChanged)) {
      const missingSets = missingRuleSets(mihomoWorkDir(), merged.mihomo?.ruleProviders, merged.mihomo?.rules);
      if (missingSets.length > 0 || behaviorChanged || urlChanged) {
        return {
          status: 'ok',
          provider: saved,
          ...ruleSetReport(mihomoWorkDir(), merged.mihomo?.ruleProviders),
          needsSync: true,
        };
      }
    }
    if (referenced) {
      const sidecar = await reconcileMihomoSidecar();
      return {
        status: 'ok',
        provider: saved,
        ...ruleSetReport(mihomoWorkDir(), merged.mihomo?.ruleProviders),
        sidecar: opBody(sidecar),
      };
    }
    return {
      status: 'ok',
      provider: saved,
      ...ruleSetReport(mihomoWorkDir(), merged.mihomo?.ruleProviders),
    };
  });

  app.delete('/api/admin/proxy/mihomo/rule-providers/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const force = (req.query as Record<string, unknown> | undefined)?.force === 'true';
    const proxy = currentProxy();
    const list = proxy.mihomo?.ruleProviders ?? [];
    const existing = list.find((item) => item.id === id);
    if (!existing) {
      return reply.status(404).send({ status: 'error', message: 'rule-set provider not found' });
    }
    const referenced = referencedRuleSetIds(proxy.mihomo?.rules).includes(existing.id);
    if (referenced && !force) {
      return reply.status(409).send({
        status: 'error',
        code: 'ruleset-in-use',
        message: `rule-set provider "${existing.id}" is referenced by active rules`,
      });
    }
    const nextProviders = list.filter((item) => item.id !== id);
    const nextRules = referenced
      ? (proxy.mihomo?.rules ?? []).filter((rule) => !(rule.type === 'RULE-SET' && rule.payload === existing.id))
      : (proxy.mihomo?.rules ?? []);
    const merged = mergeProxyConfig(proxy, {
      mihomo: {
        ruleProviders: nextProviders,
        ...(referenced ? { rules: nextRules } : {}),
      },
    });
    const result = persistProxy(merged);
    if (!result.success) return reply.status(400).send({ status: 'error', message: result.error || 'save failed' });
    removeMihomoRuleSetFile(mihomoWorkDir(), existing);
    const sidecar = referenced ? await reconcileMihomoSidecar() : undefined;
    return {
      status: 'ok',
      ...ruleSetReport(mihomoWorkDir(), merged.mihomo?.ruleProviders),
      ...(referenced ? { rules: merged.mihomo?.rules ?? [] } : {}),
      ...(sidecar ? { sidecar: opBody(sidecar) } : {}),
    };
  });

  app.post('/api/admin/proxy/mihomo/rule-providers/sync', async (req, reply) => {
    const body = (req.body ?? {}) as { id?: unknown; route?: unknown; refresh?: unknown; restart?: unknown };
    const requested = body.route;
    const route = requested === undefined ? 'machine' : requested === 'machine' || requested === 'node' ? requested : null;
    if (route === null) {
      return reply.status(400).send({ status: 'error', message: 'route must be machine or node' });
    }
    const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : null;
    const proxy = currentProxy();
    const allProviders = proxy.mihomo?.ruleProviders ?? [];
    const targets = id
      ? allProviders.filter((item) => item.id === id)
      : allProviders.filter((item) => item.enabled !== false);
    if (id && targets.length === 0) {
      return reply.status(404).send({ status: 'error', message: 'rule-set provider not found' });
    }
    const refresh = body.refresh === true;
    const restart = body.restart === true;
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const scope = id ?? 'all';
    const t = startAssetTransfer(raw, ruleSetTransferId(scope, route));
    let lastSent = 0;
    try {
      const dir = mihomoWorkDir();
      let fetchImpl: typeof fetch | undefined;
      if (route === 'node' && targets.length > 0) {
        const status = await getMihomoStatus();
        if (!status.running) {
          t.send({
            type: 'result',
            status: 'error',
            ok: false,
            code: 'not-running',
            ...ruleSetReport(dir, allProviders),
          });
          t.finish();
          return;
        }
        fetchImpl = await geoFetchFor('node', {
          mixedPort: proxy.mihomo?.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT,
          secret: proxy.mihomo?.controllerSecret,
        });
      } else if (route === 'machine') {
        fetchImpl = await geoFetchFor('machine', { osProxyReader });
      }
      const result = await downloadMihomoRuleSets(dir, targets, {
        fetchImpl,
        refresh,
        routeKey: route === 'node' ? 'node' : 'direct',
        ...(restart ? { restart: true } : {}),
        signal: t.signal,
        onProgress: (providerId, downloaded, total) => {
          const now = Date.now();
          if (now - lastSent < 100 && downloaded !== total) return;
          lastSent = now;
          t.send({ type: 'progress', file: providerId, downloaded, total });
        },
      });
      // Re-read current config after async downloads so concurrent rule or
      // provider edits are reflected in both the reload decision and report.
      const freshProxy = currentProxy();
      const freshProviders = freshProxy.mihomo?.ruleProviders ?? [];
      const referencedIds = new Set(referencedRuleSetIds(freshProxy.mihomo?.rules));
      let reloadSidecar: MihomoOpResult | undefined;
      if (result.updatedIds.some((updatedId) => referencedIds.has(updatedId))) {
        try {
          reloadSidecar = await reconcileMihomoSidecar(undefined, { forceReload: true });
          if (!reloadSidecar.ok) {
            console.warn(`[Mihomo] rule-set hot reload failed: ${reloadSidecar.error || reloadSidecar.code || 'unknown error'}`);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[Mihomo] rule-set hot reload failed: ${message}`);
        }
      }
      t.send({
        type: 'result',
        status: result.ok ? 'ok' : 'error',
        ok: result.ok,
        updatedIds: result.updatedIds,
        ...(result.failures ? { failures: result.failures } : {}),
        ...(result.code ? { code: result.code } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.failedId ? { failedId: result.failedId } : {}),
        ...(reloadSidecar ? { sidecar: opBody(reloadSidecar) } : {}),
        ...ruleSetReport(dir, freshProviders),
      });
    } catch (err) {
      const aborted = t.signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      t.send({
        type: 'result',
        status: 'error',
        ok: false,
        code: aborted ? 'download-aborted' : 'ruleset-download-failed',
        error: aborted ? 'download cancelled' : message,
        ...ruleSetReport(mihomoWorkDir(), allProviders),
      });
    }
    t.finish();
  });

  /** Node catalogue for custom-group membership: reads the core's cached
   *  provider document per subscription, so it never fetches a token-bearing
   *  URL on this read path. A subscription with no cache yet answers an empty
   *  node list instead of failing the whole catalogue. */
  app.get('/api/admin/proxy/mihomo/subscription-nodes', async () => {
    const proxy = currentProxy();
    const subscriptions = proxy.mihomo?.subscriptions ?? [];
    const workDir = mihomoWorkDir();
    const lists = await Promise.all(subscriptions.map(async (sub) => {
      const text = await readCachedProviderYaml(workDir, sub.id);
      return {
        id: sub.id,
        name: sub.name,
        enabled: sub.enabled !== false,
        nodes: text ? parseSubscriptionProxyNodes(text) : [],
      };
    }));
    return { status: 'ok', subscriptions: lists };
  });

  app.get('/api/admin/proxy/mihomo/subscriptions', async () => {
    const proxy = currentProxy();
    const subscriptions = proxy.mihomo?.subscriptions ?? [];
    let providers: Array<{ name: string; updatedAt?: string; nodeCount?: number; vehicleType?: string }> = [];
    const client = clientOrNull(proxy);
    if (client) {
      try {
        providers = await client.providers();
      } catch {
        providers = [];
      }
    }
    return { status: 'ok', subscriptions, providers };
  });

  app.post('/api/admin/proxy/mihomo/subscriptions', async (req, reply) => {
    const proxy = currentProxy();
    const id = crypto.randomBytes(6).toString('hex');
    const draft = normalizeDraft(req.body, id);
    const merged = mergeProxyConfig(proxy, {
      mihomo: { subscriptions: [...(proxy.mihomo?.subscriptions ?? []), draft] },
    });
    const saved = merged.mihomo?.subscriptions ?? [];
    if (!saved.some((item) => item.id === id)) {
      return reply.status(400).send(badSubscription('subscription needs a name and an http(s) url'));
    }
    const result = persistProxy(merged);
    if (!result.success) return reply.status(400).send({ status: 'error', message: result.error || 'save failed' });
    const sidecar = await reconcileMihomoSidecar();
    return { status: 'ok', subscription: saved.find((item) => item.id === id), sidecar: opBody(sidecar) };
  });

  app.put('/api/admin/proxy/mihomo/subscriptions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const proxy = currentProxy();
    const list = proxy.mihomo?.subscriptions ?? [];
    if (!list.some((item) => item.id === id)) {
      return reply.status(404).send({ status: 'error', message: 'subscription not found' });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const nextList = list.map((item) => item.id === id
      ? normalizeDraft({ ...item, ...body, id }, id)
      : item);
    const merged = mergeProxyConfig(proxy, { mihomo: { subscriptions: nextList } });
    const saved = merged.mihomo?.subscriptions?.find((item) => item.id === id);
    if (!saved) return reply.status(400).send(badSubscription('subscription needs a name and an http(s) url'));
    const result = persistProxy(merged);
    if (!result.success) return reply.status(400).send({ status: 'error', message: result.error || 'save failed' });
    const sidecar = await reconcileMihomoSidecar();
    return { status: 'ok', subscription: saved, sidecar: opBody(sidecar) };
  });

  app.delete('/api/admin/proxy/mihomo/subscriptions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const proxy = currentProxy();
    const list = proxy.mihomo?.subscriptions ?? [];
    if (!list.some((item) => item.id === id)) {
      return reply.status(404).send({ status: 'error', message: 'subscription not found' });
    }
    const merged = mergeProxyConfig(proxy, {
      mihomo: { subscriptions: list.filter((item) => item.id !== id) },
    });
    const result = persistProxy(merged);
    if (!result.success) return reply.status(400).send({ status: 'error', message: result.error || 'save failed' });
    const sidecar = await reconcileMihomoSidecar();
    return { status: 'ok', sidecar: opBody(sidecar) };
  });

  app.post('/api/admin/proxy/mihomo/subscriptions/:id/refresh', async (req, reply) => {
    const { id } = req.params as { id: string };
    const proxy = currentProxy();
    if (!(proxy.mihomo?.subscriptions ?? []).some((item) => item.id === id)) {
      return reply.status(404).send({ status: 'error', message: 'subscription not found' });
    }
    const client = clientOrNull(proxy);
    if (!client) return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    try {
      await client.refreshProvider(id);
      return { status: 'ok', refreshed: [id] };
    } catch (err) {
      return reply.status(502).send(controllerFailure(err));
    }
  });

  app.post('/api/admin/proxy/mihomo/subscriptions/refresh', async (_req, reply) => {
    const proxy = currentProxy();
    const ids = (proxy.mihomo?.subscriptions ?? []).filter((item) => item.enabled !== false).map((item) => item.id);
    const client = clientOrNull(proxy);
    if (!client) return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    const refreshed: string[] = [];
    const failed: string[] = [];
    for (const id of ids) {
      try {
        await client.refreshProvider(id);
        refreshed.push(id);
      } catch {
        failed.push(id);
      }
    }
    return { status: failed.length ? 'error' : 'ok', refreshed, failed };
  });
  // Probe an UNSAVED node: the core can only delay-test config members, so the
  // dialog's Test button checks what is knowable before saving — DNS + TCP
  // reachability on the node's server:port. The socket is a DIRECT connect
  // (`node:net` never consults HTTP_PROXY/HTTPS_PROXY or the gateway's forward
  // proxy), so the result describes this host → node, not our own proxy chain.
  // It never claims credentials or the tunnel work.
  app.post('/api/admin/proxy/mihomo/nodes/test', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    let server = typeof body.server === 'string' ? body.server.trim() : '';
    let port = typeof body.port === 'number' ? body.port : Number(body.port);
    if (typeof body.yaml === 'string') {
      const drafts = parseNodeYamlBatch(body.yaml);
      if (!drafts || drafts.length !== 1) {
        return reply.status(400).send({ status: 'error', message: 'invalid YAML: expected exactly one proxy mapping' });
      }
      server = typeof drafts[0].server === 'string' ? drafts[0].server.trim() : '';
      const rawPort = typeof drafts[0].port === 'string' ? Number(drafts[0].port) : drafts[0].port;
      port = typeof rawPort === 'number' ? rawPort : Number.NaN;
    }
    if (!server || server.length > 253 || /\s/.test(server) || !Number.isInteger(port) || port < 1 || port > 65535) {
      return reply.status(400).send({ status: 'error', message: 'a server and port are required' });
    }
    const started = Date.now();
    // `Promise.withResolvers` is outside the backend's TS lib target; the
    // executor form is the supported equivalent here.
    return await new Promise<Record<string, unknown>>((resolve) => {
      let settled = false;
      const socket = net.connect({ host: server, port });
      const finish = (reachable: boolean, error?: string) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve({ status: 'ok', reachable, ms: Date.now() - started, ...(error ? { error } : {}) });
      };
      socket.setTimeout(MIHOMO_NODE_PROBE_TIMEOUT_MS, () => finish(false, 'timeout'));
      socket.once('connect', () => finish(true));
      socket.once('error', (err: NodeJS.ErrnoException) => finish(false, err.code || 'error'));
    });
  });

  // Config rows + the form projection of a YAML-authored mapping. The console
  // edits nodes through the form, so it needs the modeled fields the stored
  // YAML carries; parsing happens here, next to the renderer, not in the UI.
  app.get('/api/admin/proxy/mihomo/nodes', async () => {
    const baseKeys = new Set<string>(['name', 'type', 'server', 'port', ...MANUAL_NODE_FORM_KEYS]);
    const nodes = (currentProxy().mihomo?.manualNodes ?? []).map((node) => {
      if (!node.yaml) return node;
      try {
        const mapping = parse(node.yaml);
        if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) return node;
        const record = mapping as Record<string, unknown>;
        // Keys the form cannot edit stay in YAML; name them so the console can
        // say "N more keys" instead of silently hiding them.
        const unmodeled = Object.keys(record).filter(key => !baseKeys.has(key));
        return { ...node, fields: manualNodeFields(record), unmodeled };
      } catch {
        return node;
      }
    });
    return { status: 'ok', nodes };
  });

  /** Protocols, per-protocol fields and enum whitelists — the console renders
   *  its controls from this, so it never re-declares a backend whitelist. */
  app.get('/api/admin/proxy/mihomo/nodes/catalog', async () => ({ status: 'ok', ...manualNodeCatalog() }));

  // Hand-authored nodes (ADR-0022). They need no subscription and no fetch:
  // the row is written into the generated `proxies:` block and joins the same
  // group a provider member does. Mutations save + reconcile, exactly like a
  // subscription edit — proxies live in the generated file, so a running core
  // must reload to see the change.
  app.post('/api/admin/proxy/mihomo/nodes', async (req, reply) => {
    const proxy = currentProxy();
    const list = proxy.mihomo?.manualNodes ?? [];
    const groups = mihomoGroupNames(proxy);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const additions: MihomoManualNode[] = [];
    if (typeof body.yaml === 'string' && body.yaml.trim()) {
      // A paste may carry a whole profile fragment; every row is validated and
      // the batch is all-or-nothing, so a typo in row 4 never leaves rows 1-3
      // half-saved.
      const drafts = parseNodeYamlBatch(body.yaml);
      if (!drafts || drafts.length === 0) {
        return reply.status(400).send({ status: 'error', message: 'invalid YAML: expected one or more proxy mappings' });
      }
      if (drafts.length > 50) {
        return reply.status(400).send({ status: 'error', message: 'too many nodes in one paste (max 50)' });
      }
      for (const draft of drafts) {
        const node = sanitizeNodeYamlDraft(draft, crypto.randomBytes(6).toString('hex'));
        if (!node) {
          const label = typeof draft.name === 'string' && draft.name.trim() ? ` "${draft.name.trim()}"` : '';
          return reply.status(400).send({ status: 'error', message: `invalid proxy mapping${label}: name, type, server and port are required` });
        }
        const conflict = nodeNameConflict(node.name, groups, [...list, ...additions]);
        if (conflict) return reply.status(400).send({ status: 'error', message: conflict });
        additions.push(node);
      }
    } else {
      const typed = sanitizeNodeDraft(body, crypto.randomBytes(6).toString('hex'));
      if (!typed.node) {
        return reply.status(400).send({
          status: 'error', code: 'invalid-node-field', field: typed.errorField, message: manualNodeFailure(),
        });
      }
      const node = typed.node;
      const conflict = nodeNameConflict(node.name, groups, list);
      if (conflict) return reply.status(400).send({ status: 'error', message: conflict });
      additions.push(node);
    }
    const merged = mergeProxyConfig(proxy, { mihomo: { manualNodes: [...list, ...additions] } });
    const saved = additions
      .map((node) => merged.mihomo?.manualNodes?.find((item) => item.id === node.id))
      .filter((node): node is MihomoManualNode => Boolean(node));
    if (saved.length !== additions.length) {
      return reply.status(400).send({ status: 'error', message: manualNodeFailure() });
    }
    const result = persistProxy(merged);
    if (!result.success) return reply.status(400).send({ status: 'error', message: result.error || 'save failed' });
    const sidecar = await reconcileMihomoSidecar();
    return { status: 'ok', node: saved[0], nodes: saved, sidecar: opBody(sidecar) };
  });

  app.put('/api/admin/proxy/mihomo/nodes/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const proxy = currentProxy();
    const list = proxy.mihomo?.manualNodes ?? [];
    const existing = list.find((item) => item.id === id);
    if (!existing) return reply.status(404).send({ status: 'error', message: 'node not found' });
    const body = (req.body ?? {}) as Record<string, unknown>;
    let node: MihomoManualNode | null;
    if (typeof body.yaml === 'string' && body.yaml.trim()) {
      const drafts = parseNodeYamlBatch(body.yaml as string);
      node = drafts && drafts.length === 1 ? sanitizeNodeYamlDraft(drafts[0], id) : null;
    } else if (existing.yaml) {
      // A form save on a YAML-authored row: the key list the form owns is
      // replaced (or removed, so clearing a field really clears it), every
      // other key in the operator's mapping stays untouched. Changing the
      // protocol still needs the YAML tab — the mapping shape is per-protocol.
      if (typeof body.type === 'string' && body.type !== existing.type) {
        return reply.status(400).send({ status: 'error', message: 'edit a YAML node in the YAML tab to change its protocol' });
      }
      let mapping: unknown;
      try {
        mapping = parse(existing.yaml);
      } catch {
        mapping = null;
      }
      if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
        return reply.status(400).send({ status: 'error', message: 'stored YAML mapping is invalid' });
      }
      if (!isManualNodeProtocol(existing.type)) {
        // Unsupported protocol (tuic, wireguard, …): the form only knows the
        // identity fields, so overlay those and leave the mapping's options.
        const next = { ...(mapping as Record<string, unknown>) };
        if (typeof body.name === 'string' && body.name.trim()) next.name = body.name.trim();
        if (typeof body.server === 'string' && body.server.trim()) next.server = body.server.trim();
        const rawPort = typeof body.port === 'number' ? body.port : Number(body.port);
        if (Number.isFinite(rawPort) && rawPort > 0) next.port = rawPort;
        node = sanitizeNodeYamlDraft(next, id);
      } else {
        const typed = sanitizeNodeDraft({ ...existing, ...body, yaml: undefined }, id);
        if (!typed.node) {
          return reply.status(400).send({
            status: 'error', code: 'invalid-node-field', field: typed.errorField, message: manualNodeFailure(),
          });
        }
        const formKeys = manualNodeMapping(typed.node);
        const next: Record<string, unknown> = { ...(mapping as Record<string, unknown>), ...formKeys };
        for (const key of MANUAL_NODE_FORM_KEYS) {
          if (!(key in formKeys)) delete next[key];
        }
        node = sanitizeNodeYamlDraft(next, id);
      }
    } else {
      const typed = sanitizeNodeDraft({ ...existing, ...body }, id);
      if (!typed.node) {
        return reply.status(400).send({
          status: 'error', code: 'invalid-node-field', field: typed.errorField, message: manualNodeFailure(),
        });
      }
      node = typed.node;
    }
    if (!node) {
      return reply.status(400).send({ status: 'error', message: 'invalid YAML: expected exactly one complete proxy mapping' });
    }
    const groups = mihomoGroupNames(proxy);
    const conflict = nodeNameConflict(node.name, groups, list.filter((item) => item.id !== id));
    if (conflict) return reply.status(400).send({ status: 'error', message: conflict });
    const renamed = node.name !== existing.name;
    const refs = renamed ? renameManualNodeRefs(proxy, existing.name, node.name) : null;
    const merged = mergeProxyConfig(proxy, {
      mihomo: {
        manualNodes: list.map((item) => (item.id === id ? node : item)),
        ...(refs ?? {}),
      },
    });
    const saved = merged.mihomo?.manualNodes?.find((item) => item.id === id);
    if (!saved) return reply.status(400).send({ status: 'error', message: manualNodeFailure() });
    const result = persistProxy(merged);
    if (!result.success) return reply.status(400).send({ status: 'error', message: result.error || 'save failed' });
    const sidecar = await reconcileMihomoSidecar();
    return {
      status: 'ok',
      node: saved,
      nodes: [saved],
      // The rename rewrote references the console also holds in its draft; it
      // adopts these so a later general save cannot write the old name back.
      ...(refs
        ? {
          groups: merged.mihomo?.groups ?? [],
          mainGroupGroups: merged.mihomo?.mainGroupGroups ?? [],
          selectedNodes: merged.mihomo?.selectedNodes ?? {},
          subscriptions: merged.mihomo?.subscriptions ?? [],
          rules: merged.mihomo?.rules ?? [],
          ...(merged.mihomo?.matchTarget !== undefined ? { matchTarget: merged.mihomo.matchTarget } : {}),
        }
        : {}),
      sidecar: opBody(sidecar),
    };
  });

  app.delete('/api/admin/proxy/mihomo/nodes/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const proxy = currentProxy();
    const list = proxy.mihomo?.manualNodes ?? [];
    const removed = list.find((item) => item.id === id);
    if (!removed) {
      return reply.status(404).send({ status: 'error', message: 'node not found' });
    }
    // A selection that points at the deleted row would be replayed on every
    // boot as a name the core cannot resolve; drop it in the same write.
    const removedKey = removed.name.toLowerCase();
    const selectedNodes = Object.fromEntries(
      Object.entries(proxy.mihomo?.selectedNodes ?? {}).filter(([, name]) => name.toLowerCase() !== removedKey),
    );
    // A subscription download route that named this node is the same dangling
    // reference as a remembered pick: clear `proxy` so it follows the rule set
    // instead of handing the core a name the generated config no longer has.
    let subscriptionsChanged = false;
    const nextSubscriptions = (proxy.mihomo?.subscriptions ?? []).map((sub) => {
      if (typeof sub.proxy !== 'string' || sub.proxy.toLowerCase() !== removedKey) return sub;
      subscriptionsChanged = true;
      const { proxy: _proxy, ...rest } = sub;
      return rest;
    });
    const merged = mergeProxyConfig(proxy, {
      mihomo: {
        manualNodes: list.filter((item) => item.id !== id),
        selectedNodes,
        ...(subscriptionsChanged ? { subscriptions: nextSubscriptions } : {}),
      },
    });
    // Removing the last member of a custom group causes mergeProxyConfig to
    // prune that group; also drop any dangling selections or subscription
    // download routes that still referenced the pruned group.
    const prevCustomGroupKeys = new Set((proxy.mihomo?.groups ?? []).map((group) => group.name.toLowerCase()));
    const survivingCustomGroupKeys = new Set((merged.mihomo?.groups ?? []).map((group) => group.name.toLowerCase()));
    const prunedGroupKeys = new Set([...prevCustomGroupKeys].filter((key) => !survivingCustomGroupKeys.has(key)));
    let finalMerged = merged;
    if (prunedGroupKeys.size > 0) {
      const cleanedSelectedNodes = Object.fromEntries(
        Object.entries(merged.mihomo?.selectedNodes ?? {}).filter(([groupKey, nodeName]) => (
          !prunedGroupKeys.has(groupKey.toLowerCase()) && !prunedGroupKeys.has(nodeName.toLowerCase())
        )),
      );
      let prunedSubsChanged = false;
      const cleanedSubscriptions = (merged.mihomo?.subscriptions ?? []).map((sub) => {
        if (typeof sub.proxy !== 'string' || !prunedGroupKeys.has(sub.proxy.toLowerCase())) return sub;
        prunedSubsChanged = true;
        const { proxy: _proxy, ...rest } = sub;
        return rest;
      });
      if (prunedSubsChanged) subscriptionsChanged = true;
      finalMerged = mergeProxyConfig(merged, {
        mihomo: {
          selectedNodes: cleanedSelectedNodes,
          ...(prunedSubsChanged ? { subscriptions: cleanedSubscriptions } : {}),
        },
      });
    }
    const result = persistProxy(finalMerged);
    if (!result.success) return reply.status(400).send({ status: 'error', message: result.error || 'save failed' });
    const sidecar = await reconcileMihomoSidecar();
    return {
      status: 'ok',
      groups: finalMerged.mihomo?.groups ?? [],
      mainGroupGroups: finalMerged.mihomo?.mainGroupGroups ?? [],
      selectedNodes: finalMerged.mihomo?.selectedNodes ?? {},
      rules: finalMerged.mihomo?.rules ?? [],
      ...(finalMerged.mihomo?.matchTarget !== undefined ? { matchTarget: finalMerged.mihomo.matchTarget } : {}),
      ...(subscriptionsChanged ? { subscriptions: finalMerged.mihomo?.subscriptions ?? [] } : {}),
      sidecar: opBody(sidecar),
    };
  });


  app.get('/api/admin/proxy/mihomo/dashboard', async (_req, reply) => {
    const proxy = currentProxy();
    const client = clientOrNull(proxy);
    if (!client) {
      return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    }
    try {
      const snapshot = await client.connections();
      return { status: 'ok', ...snapshot, at: Date.now() };
    } catch (err) {
      if (err instanceof MihomoControllerError && err.code === 'unreachable') {
        return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
      }
      return reply.status(502).send(controllerFailure(err));
    }
  });

  app.get('/api/admin/proxy/mihomo/proxies', async (req) => {
    const proxy = currentProxy();
    // `?group=` answers for the group the operator just picked. Without it the
    // route only ever described the configured group, and a caller that listed
    // another group's members had no type/delay for them (rendered "Unknown").
    const asked = (req.query ?? {}) as { group?: unknown };
    const group = typeof asked.group === 'string' && asked.group.trim()
      ? asked.group.trim()
      : (proxy.mihomo?.selectedGroup || DEFAULT_MIHOMO_GROUP);
    const client = clientOrNull(proxy);
    if (!client) {
      return { status: 'ok', running: false, group, groups: [], nodes: [] };
    }
    try {
      // `/proxies` omits provider-backed nodes (a group's `all` still lists
      // them), so the provider snapshot is required for their type, delay and
      // owning subscription. A controller that refuses it must not break the
      // listing: the group and built-ins still render.
      const [snap, providerIndex] = await Promise.all([
        client.proxies(),
        client.providerIndex().catch((): Record<string, { provider: string; type: string; delay: number | null }> => ({})),
      ]);
      const isGroupType = (type?: string) =>
        type === 'Selector' || type === 'URLTest' || type === 'Fallback' || type === 'LoadBalance';
      const groups = Object.values(snap.proxies)
        .filter((item) => isGroupType(item.type))
        .map((item) => ({ name: item.name, type: item.type, now: item.now ?? '', all: item.all ?? [] }));
      // mihomo's provider key is our subscription id — the operator typed a
      // NAME for it, so the console must not show the id as the filter label.
      const nameById = new Map((proxy.mihomo?.subscriptions ?? []).map((sub) => [sub.id, sub.name || sub.id]));
      // A manual node is identified by its config id, not by its display name:
      // the console uses the id to edit/delete the row without re-deriving it.
      const manualIdByName = new Map((proxy.mihomo?.manualNodes ?? []).map((node) => [node.name, node.id]));
      const active = snap.proxies[group];
      const names = active?.all ?? [];
      const nodes = names.map((name) => {
        const node = snap.proxies[name];
        const fromProvider = providerIndex[name];
        const nestedGroup = isGroupType(node?.type);
        // Attribute a node to a subscription ONLY when that provider is one we
        // declared. mihomo also exposes built-in providers (`default` holds
        // DIRECT/REJECT/PASS) whose id is not an operator-visible name — the
        // console must never print one as a filter label.
        const providerId = fromProvider && nameById.has(fromProvider.provider) ? fromProvider.provider : null;
        const manualId = manualIdByName.get(name) ?? null;
        // ONE origin per row, in both directions: a nested proxy group owns its
        // own kind; a manual node is ours even when the controller also lists
        // it in some provider snapshot; and a provider node is attributed only
        // to a declared subscription.
        const source = nestedGroup
          ? { kind: 'group' as const, id: null }
          : manualId
            ? { kind: 'manual' as const, id: manualId }
            : providerId
              ? { kind: 'subscription' as const, id: providerId }
              : { kind: 'builtin' as const, id: null };
        return {
          name,
          // Prefer the live snapshot, fall back to the provider record: a
          // provider node has no /proxies entry at all.
          type: node?.type || fromProvider?.type || 'Unknown',
          delay: node?.delay ?? fromProvider?.delay ?? null,
          selected: active?.now === name,
          manualId,
          source,
          ...(nestedGroup ? { now: node?.now ?? null } : {}),
        };
      });
      // The live group's kind decides whether the console may pick a node at
      // all: mihomo owns the choice under url-test/fallback/load-balance.
      const groupType: MihomoGroupType = active?.type === 'URLTest'
        ? 'url-test'
        : active?.type === 'Fallback'
          ? 'fallback'
          : active?.type === 'LoadBalance'
            ? 'load-balance'
            : 'select';
      return { status: 'ok', running: true, group, groupType, now: active?.now ?? null, groups, nodes };
    } catch (err) {
      if (err instanceof MihomoControllerError && err.code === 'unreachable') {
        return { status: 'ok', running: false, group, groups: [], nodes: [] };
      }
      return { running: false, group, groups: [], nodes: [], ...controllerFailure(err) };
    }
  });

  app.post('/api/admin/proxy/mihomo/proxies/select', async (req, reply) => {
    const body = (req.body ?? {}) as { group?: unknown; name?: unknown };
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return reply.status(400).send({ status: 'error', message: 'name is required' });
    const proxy = currentProxy();
    const group = typeof body.group === 'string' && body.group.trim() ? body.group.trim() : (proxy.mihomo?.selectedGroup || DEFAULT_MIHOMO_GROUP);
    const client = clientOrNull(proxy);
    if (!client) return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    try {
      await client.select(group, name);
    } catch (err) {
      return reply.status(502).send(controllerFailure(err));
    }
    const selectedNodes = { ...(proxy.mihomo?.selectedNodes ?? {}), [group]: name };
    // `selectedGroup` names the main MATCH group only. Picking a node in a
    // custom group must not silently move the catch-all route there.
    const merged = mergeProxyConfig(proxy, { mihomo: { selectedNodes } });
    const result = persistProxy(merged);
    if (!result.success) return reply.status(400).send({ status: 'error', message: result.error || 'save failed' });
    return { status: 'ok', group, name };
  });

  app.post('/api/admin/proxy/mihomo/proxies/test', async (req, reply) => {
    const body = (req.body ?? {}) as { name?: unknown; group?: unknown; timeoutMs?: unknown; url?: unknown; provider?: unknown };
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return reply.status(400).send({ status: 'error', message: 'name is required' });
    const proxy = currentProxy();
    const client = clientOrNull(proxy);
    if (!client) return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    const timeoutMs = requestedDelayTimeout(body.timeoutMs);
    // The console may send the URL currently typed in the field, so a changed
    // but unsaved test URL is exercised immediately. Invalid input is a 400 —
    // the core would otherwise fetch it and report a confusing test failure.
    const requested = parseRequestTestUrl(body.url);
    if (requested === null) return reply.status(400).send({ status: 'error', message: 'invalid test URL' });
    const testUrl = requested || proxy.mihomo?.testUrl || DEFAULT_MIHOMO_TEST_URL;
    // A row knows the subscription it came from: two subscriptions may publish
    // the same node name, and the row must probe ITS OWN provider rather than
    // an ambiguous name that the core would refuse (or measure the wrong node).
    const provider = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : undefined;
    try {
      if (body.group === true) {
        const delays = await client.groupDelay(name, timeoutMs, testUrl);
        return { status: 'ok', group: name, delays };
      }
      const delay = await client.delay(name, timeoutMs, testUrl, provider);
      return { status: 'ok', name, delay };
    } catch (err) {
      return reply.status(502).send(controllerFailure(err));
    }
  });

  // Reachability is not latency. This endpoint answers "can the configured URL
  // be fetched" over ONE of two routes, chosen by `mode` (default `tunnel`):
  //  - `tunnel` — mihomo's delay test on the group's currently selected node;
  //  - `machine` — the machine's own egress: what any other application on
  //    this box would do. Goes through the OS system proxy when one is enabled
  //    (respecting its bypass list) and connects directly otherwise. It needs
  //    no running core and never uses `proxiedFetch` (whose `proxy.enabled`
  //    policy would silently re-route the probe). The shell's HTTP_PROXY /
  //    HTTPS_PROXY are IGNORED: they describe how this gateway was launched,
  //    not what the machine is configured to use. See `probeUrlMachine` for
  //    why it cannot use an HTTP client stack at all.
  // The add-node dialog's "test connection" is the opposite by design — a
  // direct TCP probe of the node's server:port with no proxy.
  app.post('/api/admin/proxy/mihomo/test-url', async (req, reply) => {
    const proxy = currentProxy();
    const body = (req.body ?? {}) as { url?: unknown; group?: unknown; timeoutMs?: unknown; mode?: unknown };
    const mode = body.mode === undefined ? 'tunnel' : body.mode === 'tunnel' || body.mode === 'machine' ? body.mode : null;
    if (mode === null) return reply.status(400).send({ status: 'error', message: 'invalid mode' });
    const requested = parseRequestTestUrl(body.url);
    if (requested === null) return reply.status(400).send({ status: 'error', message: 'invalid test URL' });
    const url = requested || proxy.mihomo?.testUrl || DEFAULT_MIHOMO_TEST_URL;
    if (mode === 'machine') {
      const outcome = await probeUrlMachine(url, requestedDelayTimeout(body.timeoutMs), await osProxyReader());
      const route = { status: 'ok', mode, via: outcome.via, ...(outcome.proxy ? { proxy: outcome.proxy } : {}) };
      return outcome.ms !== undefined
        ? { ...route, reachable: true, url, ms: outcome.ms }
        : { ...route, reachable: false, url, error: outcome.error };
    }
    const client = clientOrNull(proxy);
    if (!client) return reply.status(409).send({ status: 'error', code: 'not-running', message: 'Proxy core is not running' });
    // The console shows the RUNNING core's group; a group edited but not yet
    // applied exists only in config, so the request may name the live one.
    const requestedGroup = typeof body.group === 'string' ? body.group.trim() : '';
    const groupName = requestedGroup || proxy.mihomo?.selectedGroup || DEFAULT_MIHOMO_GROUP;
    let snapshot;
    try {
      snapshot = await client.proxies();
    } catch (err) {
      return reply.status(502).send(controllerFailure(err));
    }
    const groupNode = snapshot.proxies[groupName];
    let node = groupNode?.now || groupNode?.all?.[0];
    if (!node) {
      return reply.status(409).send({ status: 'error', code: 'no-node', message: 'no proxy node is selected' });
    }
    // Follow nested proxy groups to report the effective leaf outbound node.
    const visited = new Set<string>([groupName]);
    while (node && !visited.has(node)) {
      visited.add(node);
      const nextNode: { now?: string; all?: string[] } | undefined = snapshot.proxies[node];
      const next: string | undefined = nextNode?.now || nextNode?.all?.[0];
      if (!next) break;
      node = next;
    }
    try {
      // A leaf that lives in a subscription is probed inside that subscription.
      // When the same name is published twice, the group's own providers decide;
      // a name this group does not own is refused rather than measured elsewhere.
      let provider: string | undefined;
      if (!snapshot.proxies[node]) {
        const owners = await client.providersOwning(node);
        const scoped = providersUsedByGroup(proxy, groupName);
        const candidates = scoped ? owners.filter((owner) => scoped.has(owner)) : owners;
        if (candidates.length !== 1) {
          return reply.status(409).send({
            status: 'error',
            code: candidates.length > 1 ? 'ambiguous-node' : 'node-not-found',
            message: candidates.length > 1
              ? 'node name belongs to more than one subscription in this group'
              : 'no proxy node is selected',
          });
        }
        provider = candidates[0];
      }
      const ms = await client.delay(node, requestedDelayTimeout(body.timeoutMs), url, provider);
      return { status: 'ok', mode, reachable: true, url, node, ms };
    } catch (err) {
      // Give the console something actionable: a timeout stays a stable code
      // (localized in the UI), everything else carries the controller's own
      // explanation instead of the opaque `controller-error`.
      const failure = err instanceof MihomoControllerError
        ? (err.code === 'delay-missing' || err.code === 'timeout' ? 'timeout' : err.message)
        : 'error';
      return { status: 'ok', mode, reachable: false, url, node, error: failure };
    }
  });
}

/**
 * The machine route's egress resolver. Defaults to the OS system-proxy reader;
 * tests redirect it because a CI box's own OS settings are not the fixture.
 */
let osProxyReader: () => Promise<OsProxyEndpoint | undefined> = readOsProxyEndpoint;
export function setUrlProbeOsProxyReaderForTests(
  reader?: () => Promise<OsProxyEndpoint | undefined>,
): void {
  osProxyReader = reader ?? readOsProxyEndpoint;
}

/** `system-proxy` means the request left through the OS proxy the machine is
 *  configured to use; `direct` means there was none (or this host bypasses it). */
type MachineVia = 'direct' | 'system-proxy';

/**
 * The `machine` route of the endpoint check: one request sent the way the
 * machine's other applications send theirs — through the OS system proxy when
 * one is enabled, straight out when none is.
 *
 * It speaks HTTP/1.1 over a raw `net`/`tls` socket rather than an HTTP client
 * because on this runtime BOTH `fetch` and `node:http`/`node:https` consult
 * `HTTP_PROXY`/`HTTPS_PROXY` from the environment (verified: a dead env proxy
 * fails them all, even `fetch(url, { proxy: '' })`), and those variables
 * describe how the gateway process was launched — not the machine. A raw
 * socket lets this route follow the OS setting and nothing else.
 *
 * Resolves on the response head (reachability, not latency grading) and never
 * throws — the route reports `{ ms }` or `{ error }`.
 */
function probeUrlMachine(
  url: string,
  timeoutMs: number,
  osProxy: OsProxyEndpoint | undefined,
): Promise<{ ms?: number; error?: string; via: MachineVia; proxy?: string }> {
  const parsed = new URL(url);
  const secure = parsed.protocol === 'https:';
  // `URL.hostname` keeps IPv6 brackets; sockets want the bare address, and an
  // address must never be sent as SNI (TLS libraries reject IP servernames).
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = Number(parsed.port) || (secure ? 443 : 80);
  const path = `${parsed.pathname || '/'}${parsed.search}`;
  const proxied = osProxy && !osProxyBypasses(host, osProxy.bypass) ? splitProxyEndpoint(osProxy.server) : undefined;
  const via: MachineVia = proxied ? 'system-proxy' : 'direct';
  return new Promise((resolve) => {
    const started = performance.now();
    let settled = false;
    let guard: ReturnType<typeof setTimeout> | undefined;
    let socket: net.Socket | undefined;
    const finish = (outcome: { ms?: number; error?: string }): void => {
      if (settled) return;
      settled = true;
      if (guard) clearTimeout(guard);
      socket?.destroy();
      resolve({ ...outcome, via, ...(proxied ? { proxy: `${proxied.host}:${proxied.port}` } : {}) });
    };
    const elapsed = (): number => Math.round(performance.now() - started);
    guard = setTimeout(() => finish({ error: 'timeout' }), timeoutMs);

    const servername = net.isIP(host) !== 0 ? undefined : host;
    const dial = proxied ?? { host, port };
    socket = net.connect({ host: dial.host, port: dial.port });
    socket.on('error', (err) => finish({ error: (err as NodeJS.ErrnoException).code || 'error' }));
    socket.on('close', () => finish({ error: 'eof' }));

    const headers =
      'User-Agent: OmniCellRouter/endpoint-probe\r\nAccept: */*\r\nConnection: close\r\n';
    const originRequest = `GET ${path} HTTP/1.1\r\nHost: ${parsed.host}\r\n${headers}\r\n`;
    // Through a proxy an http:// target uses the absolute form; https:// must
    // first open a CONNECT tunnel and then speak TLS on it.
    const proxyAuth = proxied?.auth ? `Proxy-Authorization: ${proxied.auth}\r\n` : '';
    const absoluteRequest =
      `GET ${parsed.protocol}//${parsed.host}${path} HTTP/1.1\r\nHost: ${parsed.host}\r\n${proxyAuth}${headers}\r\n`;

    /** The final hop on the wire: TLS once secure, plain otherwise. */
    const sendOverTls = (transport: net.Socket): void => {
      const tlsSocket = tls.connect({ socket: transport, servername });
      socket = tlsSocket;
      tlsSocket.on('error', (err) => finish({ error: (err as NodeJS.ErrnoException).code || 'error' }));
      tlsSocket.once('secureConnect', () => tlsSocket.write(originRequest));
      tlsSocket.once('data', () => finish({ ms: elapsed() }));
    };

    socket.once('connect', () => {
      if (!proxied) {
        if (secure) sendOverTls(socket as net.Socket);
        else {
          socket!.write(originRequest);
          socket!.once('data', () => finish({ ms: elapsed() }));
        }
        return;
      }
      if (!secure) {
        socket!.write(absoluteRequest);
        socket!.once('data', () => finish({ ms: elapsed() }));
        return;
      }
      socket!.write(
        `CONNECT ${parsed.hostname}:${port} HTTP/1.1\r\nHost: ${parsed.hostname}:${port}\r\n${proxyAuth}\r\n`,
      );
      let buffered = Buffer.alloc(0);
      const onData = (chunk: Buffer): void => {
        buffered = Buffer.concat([buffered, chunk]);
        const end = buffered.indexOf('\r\n\r\n');
        if (end < 0) return;
        socket!.off('data', onData);
        const code = Number(/^HTTP\/1\.[01] (\d{3})/.exec(buffered.subarray(0, end).toString('latin1'))?.[1] ?? 0);
        // A proxy that refuses the tunnel is the answer, not a transport error.
        if (code !== 200) {
          finish({ error: `proxy-${code || 'error'}` });
          return;
        }
        sendOverTls(socket as net.Socket);
      };
      socket!.on('data', onData);
    });
  });
}

/** `user:pass@host:port` (WinINET stores auth this way) → dial coordinates. */
function splitProxyEndpoint(server: string): { host: string; port: number; auth?: string } {
  let rest = server.trim();
  let auth: string | undefined;
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    const userinfo = rest.slice(0, at).split(':').map((part) => {
      try { return decodeURIComponent(part); } catch { return part; }
    }).join(':');
    rest = rest.slice(at + 1);
    auth = `Basic ${Buffer.from(userinfo).toString('base64')}`;
  }
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest);
  if (v6) return { host: v6[1], port: Number(v6[2]) || 80, auth };
  const colon = rest.lastIndexOf(':');
  if (colon > 0 && /^\d+$/.test(rest.slice(colon + 1))) {
    return { host: rest.slice(0, colon), port: Number(rest.slice(colon + 1)), auth };
  }
  return { host: rest, port: 80, auth };
}

/** Providers a group draws subscription nodes from. The main group uses every
 *  configured subscription; a custom group names its own. */
function providersUsedByGroup(proxy: ProxyConfig, groupName: string): Set<string> | null {
  const mihomo = proxy.mihomo;
  const main = mihomo?.selectedGroup || DEFAULT_MIHOMO_GROUP;
  if (groupName === main) {
    const ids = (mihomo?.subscriptions ?? []).map((sub) => sub.id);
    // No configured subscription list: the live core is the only source, so do
    // not pretend the group owns none of the providers it is actually using.
    return ids.length ? new Set(ids) : null;
  }
  const group = (mihomo?.groups ?? []).find((item) => item.name === groupName);
  if (!group) return null;
  const ids = new Set(group.use ?? []);
  for (const id of Object.keys(group.subscriptionNodes ?? {})) ids.add(id);
  return ids;
}

function controllerFailure(err: unknown): { status: 'error'; code: string; message: string } {
  if (err instanceof MihomoControllerError) {
    // "Unreachable" IS the down-core case once the secret exists: answer with
    // the code the console localizes (and routes to the core card), never with
    // the transport string. A failed delay test keeps its own codes.
    if (err.code === 'unreachable') {
      return { status: 'error', code: 'not-running', message: 'Proxy core is not running' };
    }
    return { status: 'error', code: err.code, message: err.message };
  }
  return { status: 'error', code: 'controller-error', message: 'Proxy core controller request failed' };
}

/** Delay-test budget from the console: absent = the shared default, and the
 *  clamp keeps one bad value from pinning a row in the table for a minute. */
function requestedDelayTimeout(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(value, 20_000)
    : MIHOMO_DELAY_TIMEOUT_MS;
}

/** Re-export so a log site that only has a URL can redact it without importing the generator. */
export { redactSubscriptionUrl };
