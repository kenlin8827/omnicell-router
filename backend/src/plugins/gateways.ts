import type http from 'node:http';
import type {
  ClientGatewayPlugin,
  ClientModelOption,
  PluginDeclaredEgress,
  PluginDeclaredIngress,
} from './types.js';

/**
 * Registry of client-gateway plugins (the second plugin type, ADR-0017).
 *
 * A client gateway CLAIMS SNI hosts on the inbound ingress proxy
 * (e.g. `api2.cursor.sh`) and answers/relays the decrypted traffic of those
 * hosts itself, speaking the vendor's native wire (Connect/protobuf for
 * Cursor). Claims are host-scoped and opt-in by plugin installation — the
 * ADR-0008 inference-surface table stays CLOSED; gateway routes never become
 * rows there because they only exist behind the MITM transport, never as direct
 * `/v1` endpoints.
 *
 * TWO claim shapes (ADR-0026):
 *   - an EXACT host (`api2.cursor.sh`) — a vendor owner;
 *   - the WILDCARD `*` — a universal gateway: it answers for every host no
 *     exact claim took, and its `match()` narrows that to the paths it
 *     actually wants. The canonical OpenAI / Anthropic / Responses wires are
 *     handled this way, so the interceptor itself never takes model service
 *     over.
 *
 * Ordering is the registry's, never the plugin's: all exact claims are
 * consulted first (in registration order), then installed wildcard claims,
 * then the caller's built-in FALLBACK row. A wildcard can therefore never
 * shadow a vendor plugin by manifest order, and an installed wildcard package
 * pre-empts the built-in row with no core change (the built-in is the default
 * occupant of that slot, not a privileged one).
 *
 * The built-in row deliberately lives OUTSIDE `gateways`: it is not a package,
 * owns no config artifact and cannot be uninstalled, and several consumers
 * (`listGatewayHosts()` → CONNECT admission, h2-first relay, the console's
 * claim preview) must not see a literal `'*'` in the claimed-host set. It is
 * passed to `findGateway()` by the interceptor that serves its orchestrator —
 * not stored here — because two interceptors in one process (an embedded
 * server, a test running a stub beside a real orchestrator) each own their row
 * and must not be able to re-point the other's model traffic.
 *
 * The registry is a plain module-level map, rebuilt atomically by the plugin
 * host on every load/reload (same pattern as plugins/host.ts's registry):
 * readers (ingress-proxy TLS terminator, interceptor) never observe a
 * half-swapped set.
 */

/** The one wildcard claim spelling. */
export const WILDCARD_HOST_CLAIM = '*';

const gateways = new Map<string, ClientGatewayPlugin>();

/**
 * The outbound-egress opinions each live gateway holds for its claimed hosts,
 * keyed by plugin id. It rides the SAME staging/commit/prune cycle as
 * `gateways`, so it can never outlive a claim: an uninstalled or disabled
 * plugin stops declaring on the same swap that stops it intercepting. A
 * parallel map is deliberate — the two tiers in here are what the MANIFEST and
 * the OPERATOR said, and a gateway's own code must not be able to rewrite them.
 */
const claimEgress = new Map<string, ClaimEgressSources>();
const claimCapture = new Map<string, boolean>();

/** What the non-code tiers said about this gateway's hosts. `operator` is the
 *  value stored in `plugins/config/<id>.json`; it outranks the code. */
export interface ClaimEgressSources {
  manifest?: PluginDeclaredEgress;
  operator?: PluginDeclaredEgress;
}

/** The three tiers, RUNTIME data so the console mirror can be parity-checked
 *  instead of drifting silently (the drawer translates each one by name). */
export const CLAIM_EGRESS_SOURCES = ['operator', 'code', 'manifest'] as const;

/** Which tier of the claim answered for a host (ADR-0018 Revision 5). The console
 *  prints this, because "the plugin routes it" and "the operator told it to"
 *  are different things an operator is entitled to tell apart. */
export type ClaimEgressSource = (typeof CLAIM_EGRESS_SOURCES)[number];

/** Decrypted-request shape both proxy transports can provide (h1 native, h2 compat layer). */
export interface GatewayRequestInfo {
  method?: string;
  /** Request target (`:path` on the h2 compat layer), never lowercased. */
  url?: string;
  headers: http.IncomingHttpHeaders;
}

/** Atomic-rebuild staging map (plugins/host.ts owns the rebuild cycle). */
const nextGateways = new Map<string, ClientGatewayPlugin>();
const nextClaimEgress = new Map<string, ClaimEgressSources>();
const nextClaimCapture = new Map<string, boolean>();

/** Register one gateway under its plugin id (staging side of the swap).
 *  `egress` holds what the two NON-CODE tiers said about this gateway's hosts:
 *  the manifest's default egress and the operator's plugin-level switch. An
 *  `inherit` or absent tier stores nothing, so a host with no opinion from that
 *  tier is simply not represented rather than present with a no-op value. */
export function stageGateway(
  id: string,
  gateway: ClientGatewayPlugin,
  egress?: ClaimEgressSources,
  capture?: boolean
): void {
  nextGateways.set(id, gateway);
  const manifest = egress?.manifest && egress.manifest !== 'inherit' ? egress.manifest : undefined;
  const operator = egress?.operator && egress.operator !== 'inherit' ? egress.operator : undefined;
  if (manifest || operator) nextClaimEgress.set(id, { manifest, operator });
  else nextClaimEgress.delete(id);
  if (capture === true) nextClaimCapture.set(id, true);
  else nextClaimCapture.delete(id);
}

/** Replace only the OPERATOR tier for a live gateway (config hot-apply).
 *
 * A config save must take effect on the next request, and the full
 * stage/commit cycle is the wrong tool: it rebuilds every gateway from the
 * packages on disk, which drags in unrelated load failures and re-runs each
 * plugin's activation hooks for a value that lives in a JSON file. The instance
 * is left alone — the switch is a vote about the transport under it, not a
 * reason to hand the plugin a new one. The staging side needs no write because
 * the rebuild re-reads the stored config, which this call runs after. */
export function setGatewayOperatorEgress(id: string, egress?: PluginDeclaredEgress): void {
  const value = egress && egress !== 'inherit' ? egress : undefined;
  const manifest = claimEgress.get(id)?.manifest;
  if (!value && !manifest) claimEgress.delete(id);
  else claimEgress.set(id, { manifest, operator: value });
}

/** Replace only the operator's traffic-capture flag for a live gateway (hot-apply). */
export function setGatewayOperatorCapture(id: string, enabled: boolean): void {
  if (enabled) claimCapture.set(id, true);
  else claimCapture.delete(id);
}

/** True when core traffic capture is currently enabled for this gateway plugin id. */
export function isGatewayCaptureEnabled(id: string): boolean {
  return claimCapture.get(id) === true;
}

/** Drop staged gateways for ids that did NOT load (fail-closed at the commit
 *  point). The loader stages a gateway as part of loading a package; if the
 *  load then throws, the staging entry must not survive into the live map —
 *  a gateway that intercepts with no console row to disable is unreachable
 *  state, and the operator's only remedy would be editing files by hand. */
export function retainStagedGateways(loadedIds: ReadonlySet<string>): void {
  for (const id of [...nextGateways.keys()]) {
    if (!loadedIds.has(id)) nextGateways.delete(id);
  }
  for (const id of [...nextClaimEgress.keys()]) {
    if (!loadedIds.has(id)) nextClaimEgress.delete(id);
  }
  for (const id of [...nextClaimCapture.keys()]) {
    if (!loadedIds.has(id)) nextClaimCapture.delete(id);
  }
}

/** Swap the staged set into the live registry (end of a host rebuild). */
export function commitGateways(): void {
  gateways.clear();
  claimEgress.clear();
  claimCapture.clear();
  for (const [k, v] of nextGateways) gateways.set(k, v);
  for (const [k, v] of nextClaimEgress) claimEgress.set(k, v);
  for (const [k, v] of nextClaimCapture) claimCapture.set(k, v);
  nextGateways.clear();
  nextClaimEgress.clear();
  nextClaimCapture.clear();
}

/** Drop one gateway immediately (disable/uninstall hot-unplug half). */
export function removeGateway(id: string): void {
  gateways.delete(id);
  claimEgress.delete(id);
  claimCapture.delete(id);
  nextGateways.delete(id);
  nextClaimEgress.delete(id);
  nextClaimCapture.delete(id);
}

/** A plugin claims the wildcard — it answers where no exact claim did. */
export function claimsWildcard(gw: ClientGatewayPlugin): boolean {
  return gw.hosts.some((h) => h === WILDCARD_HOST_CLAIM);
}

/** The SNI hosts claimed by any live gateway, wildcard included verbatim.
 *  Consumers that want concrete hosts only must filter `'*'` themselves —
 *  the set is the truthful claim vocabulary, not a resolved host list. */
export function listGatewayHosts(): Set<string> {
  const hosts = new Set<string>();
  for (const gw of gateways.values()) for (const h of gw.hosts) hosts.add(h);
  return hosts;
}

/**
 * Who decides the outbound egress of a host a client gateway claims, and in what
 * order (ADR-0018 Revision 5). Once a package claims a host, the egress under that host
 * is the package's business:
 *
 *   1. the OPERATOR's plugin-level switch (`plugins/config/<id>.json`), when it
 *      explicitly picked an egress — the operator outranks the code they installed;
 *   2. the gateway's own CODE (`egressFor`), which may answer host by host and
 *      change its mind per request;
 *   3. the MANIFEST's declared default egress.
 *
 * `undefined` means the claim has no opinion, which is the only way the rule
 * table's `egress` reaches a claimed host.
 *
 * Two refusals keep the blast radius equal to the claim:
 *  - a WILDCARD claim never votes. `'*'` is a read permission over every host
 *    the machine reaches, not a statement about any one of them;
 *  - a host two gateways answer OPPOSITELY yields no opinion, not a winner.
 *    Order between two installed packages is a load artifact, and a silent pick
 *    is how one plugin ends up routing another vendor's traffic.
 */
export function claimEgressFor(
  host: string
): { action: 'proxy' | 'direct'; source: ClaimEgressSource } | undefined {
  const h = String(host || '').toLowerCase();
  if (!h || h === WILDCARD_HOST_CLAIM) return undefined;
  const votes: Array<{ action: 'proxy' | 'direct'; source: ClaimEgressSource }> = [];
  for (const [id, gw] of gateways) {
    if (claimsWildcard(gw)) continue;
    if (!gw.hosts.some((x) => String(x).toLowerCase() === h)) continue;
    const tiered = claimEgress.get(id);
    const byOperator = tiered?.operator;
    const byCode = byOperator ? undefined : codeEgress(gw, h);
    const action = byOperator ?? byCode ?? tiered?.manifest;
    if (action !== 'proxy' && action !== 'direct') continue;
    votes.push({ action, source: byOperator ? 'operator' : byCode ? 'code' : 'manifest' });
  }
  if (votes.length === 0) return undefined;
  if (votes.some((v) => v.action !== votes[0].action)) return undefined;
  // When several gateways agree, the console says who SPOKE, and an explicit
  // operator switch outranks a package's code the same way it does within one
  // package — otherwise the row would credit a manifest default the operator
  // actually overrode.
  const byTier: ClaimEgressSource[] = ['operator', 'code', 'manifest'];
  const speaker = byTier.find((t) => votes.some((v) => v.source === t));
  return { action: votes[0].action, source: speaker! };
}

/** The gateway's own per-host answer. A throwing hook is silence, not a
 *  routing decision: a plugin bug must not strand the transport of the host it
 *  claims (same contract as `match()` declining in `accepts()`). */
function codeEgress(gw: ClientGatewayPlugin, host: string): PluginDeclaredEgress | undefined {
  if (!gw.egressFor) return undefined;
  try {
    const v = gw.egressFor({ host });
    return v === 'proxy' || v === 'direct' ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The ingress answer of a claimed host (ADR-0018 Revision 7), the mirror of
 * {@link claimEgressFor} on the decrypt axis: a claim says a package MAY read
 * a host; this says whether it actually NEEDS to.
 *
 *   1. a WILDCARD claim never ORIGINATES a decision (`'*'` is a read
 *      permission over every host, not a promise about any one of them), and
 *      neither does a wildcard host name — a host claimed only by `'*'` keeps
 *      the caller's table / posture. But once a host IS exactly claimed, a
 *      wildcard package is a fellow reader of every host and counts: an exact
 *      claimant's `passthrough` must not blind it. It is asked per host like
 *      any other claimant; only its explicit per-host `passthrough` clears it,
 *      while a missing hook / `intercept` / throw is silence (= needs bytes);
 *   2. ONLY unanimous explicit `'passthrough'` from every exact claimant and
 *      any wildcard gateway tunnels the host. A claimant that answers
 *      `'intercept'`, returns `undefined` or has no `ingressFor` hook at all
 *      keeps it decrypted — silence is the claim's historical default (decrypt),
 *      never a blind tunnel, and one package needing the bytes must not be
 *      blinded by another package's switch;
 *   3. `undefined` means nobody claims the host (or only a wildcard does), so
 *      the caller's table / posture decides as before.
 *
 * Per request, because the answer is the plugin's CODE reading its live
 * config: flipping the plugin's own intercept switch must take effect on the
 * next connection without rebuilding any table.
 */
export function claimIngressFor(host: string): PluginDeclaredIngress | undefined {
  const h = String(host || '').toLowerCase();
  if (!h || h === WILDCARD_HOST_CLAIM) return undefined;
  const exact: Array<{ id: string; gw: ClientGatewayPlugin }> = [];
  const wildcards: Array<{ id: string; gw: ClientGatewayPlugin }> = [];
  for (const [id, gw] of gateways.entries()) {
    if (claimsWildcard(gw)) wildcards.push({ id, gw });
    else if (gw.hosts.some((x) => String(x).toLowerCase() === h)) exact.push({ id, gw });
  }
  // A wildcard claim never originates a decision: with no exact claimant the
  // caller's table / posture decides, exactly as on the egress axis.
  if (exact.length === 0) return undefined;
  // The host IS claimed. Core capture on any matching claimant (or any wildcard
  // fellow reader) requires decryption even when the plugin's own business
  // hook answered `passthrough`.
  for (const { id, gw } of [...exact, ...wildcards]) {
    if (claimCapture.get(id) === true) return 'intercept';
    if (codeIngress(gw, h) !== 'passthrough') return 'intercept';
  }
  return 'passthrough';
}

/** The gateway's own per-host ingress answer. A throwing hook or an unknown
 *  value is silence (no opinion = the claim's default, decrypt) — a plugin bug
 *  must not strand or blindly tunnel the transport of the host it claims
 *  (same contract as `match()` declining and `codeEgress`). */
function codeIngress(gw: ClientGatewayPlugin, host: string): PluginDeclaredIngress | undefined {
  if (!gw.ingressFor) return undefined;
  try {
    const v = gw.ingressFor({ host });
    return v === 'intercept' || v === 'passthrough' ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every concretely claimed host whose claim currently speaks about the egress.
 * A snapshot, so the table LINT can ask "is this row's `egress` reachable?"
 * without treating plugin code as a lint input; routing itself asks
 * `claimEgressFor()` per request.
 */
export function listClaimedEgress(): Map<string, 'proxy' | 'direct'> {
  const out = new Map<string, 'proxy' | 'direct'>();
  for (const gw of gateways.values()) {
    if (claimsWildcard(gw)) continue;
    for (const host of gw.hosts) {
      const h = String(host).toLowerCase();
      if (h === WILDCARD_HOST_CLAIM || out.has(h)) continue;
      const claim = claimEgressFor(h);
      if (claim) out.set(h, claim.action);
    }
  }
  return out;
}

/** Live gateway instance by plugin id (config-change hot-apply hook). */
export function getGatewayById(id: string): ClientGatewayPlugin | undefined {
  return gateways.get(id);
}

/** All live gateways (id → instance) — read-only snapshot. The generic
 *  protocol-traffic console route enumerates dissectors from here. */
export function listGateways(): Map<string, ClientGatewayPlugin> {
  return new Map(gateways);
}

/** Ask one gateway whether it takes THIS request. The accept hook is
 *  `match()` — a throwing one is a decline, never a broken proxy transport. */
function accepts(gw: ClientGatewayPlugin, info: GatewayRequestInfo): boolean {
  try {
    return gw.match(info);
  } catch {
    return false;
  }
}

/**
 * First gateway that takes this request: exact host claims win, wildcard
 * claims answer last, and the caller's FALLBACK row (the built-in universal
 * gateway) is consulted after every installed one. The HOST SCOPE is enforced
 * here (never trusted to the plugin): `:authority` on the h2 compat layer,
 * `host` on h1, port stripped, case-insensitive.
 *
 * `fallback` is a PARAMETER, not module state, because more than one
 * interceptor can exist in a process (an embedded server, a test that runs a
 * stub and a real orchestrator side by side): each interceptor owns the
 * built-in row bound to ITS orchestrator, and one factory call must never
 * re-point another's model traffic. Callers that do not serve model traffic
 * (the upgrade relay) pass nothing.
 *
 * `match()` is the per-request ACCEPT step, which is what lets a wildcard
 * gateway exist at all: `hosts: ['*']` says "I am willing to answer for any
 * host", `match()` says "…and here is the traffic I actually recognize"
 * (canonical path, method). Traffic a wildcard declines falls through to the
 * next gateway and, ultimately, to the transparent forward — a wildcard is a
 * claim of willingness, never a capture of everything. The fallback row is
 * consulted LAST: an operator who installs a wildcard package means to replace
 * it.
 */
/**
 * First gateway (plus its plugin id when registered) that takes this request:
 * exact host claims win, wildcard claims answer last, and `fallback` (the
 * built-in universal gateway) is consulted after every installed one.
 */
export function findGatewayMatch(
  info: GatewayRequestInfo,
  fallback?: ClientGatewayPlugin
): { id?: string; gateway: ClientGatewayPlugin } | undefined {
  const raw = String(info.headers[':authority'] || info.headers.host || '');
  const host = raw.split(':')[0].toLowerCase();

  if (host) {
    for (const [id, gw] of gateways.entries()) {
      if (claimsWildcard(gw)) continue;
      if (!gw.hosts.some((h) => h.toLowerCase() === host)) continue;
      if (accepts(gw, info)) return { id, gateway: gw };
    }
  }
  for (const [id, gw] of gateways.entries()) {
    if (!claimsWildcard(gw)) continue;
    if (accepts(gw, info)) return { id, gateway: gw };
  }
  if (fallback && accepts(fallback, info)) return { gateway: fallback };
  return undefined;
}

export function findGateway(
  info: GatewayRequestInfo,
  fallback?: ClientGatewayPlugin
): ClientGatewayPlugin | undefined {
  return findGatewayMatch(info, fallback)?.gateway;
}

/** Look up one live gateway by plugin id. */
export function getGateway(id: string): ClientGatewayPlugin | undefined {
  return gateways.get(id);
}

/**
 * Query a live gateway's locally known client models for mapping/picker UIs.
 * Normalizes strings and `{ id, label, preset? }` objects and deduplicates by
 * `id`: the first entry wins (a missing `label` is filled from a later
 * duplicate of the same kind), while an observed twin replaces a preset one in
 * full — the client's own entry outranks a shipped row whichever order they
 * arrive in. Returns `[]` when the plugin is absent, omits `clientModels()`, or
 * throws.
 */
export async function getGatewayClientModels(id: string): Promise<ClientModelOption[]> {
  const gw = gateways.get(id);
  if (!gw?.clientModels) return [];
  let raw: unknown;
  try {
    raw = await gw.clientModels();
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, ClientModelOption>();
  for (const item of raw) {
    let modelId = '';
    let label: string | undefined;
    let target: string | undefined;
    let preset = false;
    if (typeof item === 'string') {
      modelId = item.trim();
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const record = item as { id?: unknown; label?: unknown; preset?: unknown; target?: unknown };
      if (typeof record.id === 'string') modelId = record.id.trim();
      if (typeof record.label === 'string') {
        const trimmed = record.label.trim();
        if (trimmed && trimmed !== modelId) label = trimmed;
      }
      if (typeof record.target === 'string') {
        const trimmed = record.target.trim();
        if (trimmed) target = trimmed;
      }
      preset = record.preset === true;
    }
    if (!modelId) continue;
    const entry: ClientModelOption = { id: modelId };
    if (label) entry.label = label;
    if (preset) entry.preset = true;
    if (target && preset) entry.target = target;
    const existing = byId.get(modelId);
    if (!existing || (existing.preset && !preset)) {
      // First entry wins per id — except that what the client reported outranks
      // what the plugin shipped, in FULL, whichever order they arrive in: an
      // observed twin replaces the preset one (the client's own label).
      byId.set(modelId, entry);
    } else if (!existing.label && label && !preset) {
      // Fill a missing label from a duplicate of the SAME kind only: a shipped
      // row must not name an entry the client reported without one.
      existing.label = label;
    } else if (!existing.target && target && preset) {
      // Same-kind preset duplicates may fill a missing target; observed twins
      // never gain a shipped suggestion.
      existing.target = target;
    }
  }
  return [...byId.values()];
}
