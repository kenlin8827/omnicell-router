import { globMatch } from '../utils/glob.js';
import { DEFAULT_INGRESS_PROXY_INTERCEPT } from '../config/defaults.js';
import type { ClaimEgressSource } from '../plugins/gateways.js';
import type { PluginDeclaredIngress } from '../plugins/types.js';
import type { IngressProxyRule, InterceptPosture, RuleEgress, RuleExit, RuleIngress } from '../config/types.js';

/**
 * The ingress-proxy rule table (ADR-0018).
 *
 * ONE ordered table. Each row carries TWO fields that split the outcome matrix
 * into its two axes:
 *
 *   `ingress` — `intercept` (MITM a SPECIFIC host; on the catch-all row it is
 *               the default posture for hosts nothing claims) / `passthrough`
 *               (blind tunnel) / `reject` (403 on admission);
 *   `egress`  — `direct` (straight out of the machine) / `proxy` (through the
 *               outbound proxy, `config.proxy`) / `auto` (through the outbound
 *               proxy when one is available, otherwise direct — Revision 9).
 *
 * A `reject` row never sends bytes anywhere, so its `egress` MUST be `direct`
 * (reject + any other egress is invalid; `lintRules` flags it).
 *
 * Invariants no rule can override:
 *   - loopback targets are passthrough + direct (cycle safety + local dev);
 *   - interception is DECIDED, not defaulted (Revision 4): a host is decrypted
 *     only when a SPECIFIC row says so, when a live client-gateway plugin
 *     CLAIMS it, or when the operator opts into the audit posture
 *     (`intercept: 'all'`). Everything else is a blind tunnel carrying the
 *     catch-all row's `egress` — so an EMPTY table decrypts nothing. A claim
 *     is a permission to read, not a requirement (Revision 7): the claiming
 *     package itself may answer `passthrough` for a host it claims (nothing to
 *     read under its live config), and then the host is blind-tunneled like
 *     any other unclaimed host.
 *
 * SCOPE: traffic this gateway proxies or relays for a client. The gateway's own
 * upstream calls keep their provider/model-scoped `proxy:` policy
 * (`utils/proxy.ts`), so a `reject` rule can never silence inference.
 *
 * Order is the whole semantics — no specificity ranking, no category precedence.
 * `lintRules` reports shadowed rows so the console can say so.
 *
 * ONE spelling. A row is `{ match, ingress, egress }` and nothing else; any other
 * shape is an invalid row (reported, position-preserving), never translated.
 */

export const RULE_INGRESSES: readonly RuleIngress[] = ['intercept', 'passthrough', 'reject'];

export const RULE_EGRESSES: readonly RuleEgress[] = ['direct', 'proxy', 'auto'];

/** The interception-posture vocabulary (ADR-0018 Revision 4), as RUNTIME data
 *  so the console's mirror is parity-checked instead of drifting silently. */
export const INTERCEPT_POSTURES: readonly InterceptPosture[] = ['claims', 'all'];

/**
 * Validate one row.
 *
 * A row is valid iff it carries a non-empty `match`, an `ingress` in
 * `RULE_INGRESSES` and an `egress` in `RULE_EGRESSES`, and is not the one
 * invalid combination (`reject` + any egress other than `direct`). Anything else is invalid —
 * including a row written in a spelling this vocabulary does not have: there is
 * ONE spelling, and a row that does not parse is reported (position-preserving,
 * `lintRules` `invalid-rule`) rather than quietly reinterpreted, because
 * guessing at a half-understood row is how a `reject` silently becomes a
 * `proxy`, or a pinned host silently starts being decrypted.
 */
function parseRule(entry: Partial<IngressProxyRule> & Record<string, unknown>): IngressProxyRule | undefined {
  const match = typeof entry?.match === 'string' ? entry.match.trim() : '';
  if (!match) return undefined;
  const { ingress, egress } = entry;
  if (!RULE_INGRESSES.includes(ingress as RuleIngress) || !RULE_EGRESSES.includes(egress as RuleEgress)) return undefined;
  if (ingress === 'reject' && egress !== 'direct') return undefined; // invalid slot
  return { match, ingress: ingress as RuleIngress, egress: egress as RuleEgress };
}

/** The EXIT half of a decision — where the bytes go (`RuleDecision.action`). */
export function ruleExit(egress: RuleEgress, ingress: RuleIngress): RuleExit {
  if (ingress === 'reject') return 'reject';
  return egress;
}

/** True when the rule must NOT be intercepted (the blind-tunnel row). */
export function isPassthroughIngress(ingress: RuleIngress): boolean {
  return ingress === 'passthrough';
}

/** True for loopback / unspecified hosts — never proxied, never intercepted. */
export function isLoopbackHost(host: string): boolean {
  const h = (host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '::1' ||
    /^127\.\d+\.\d+\.\d+$/.test(h) ||
    h === '0.0.0.0'
  );
}

/**
 * A rule that can never match. Invalid entries are NORMALIZED INTO POSITION
 * (rather than filtered out) so a warning's `ruleIndex` always addresses the
 * row the operator typed, not a shifted survivor.
 */
const INVALID_RULE: IngressProxyRule = { match: '', ingress: 'intercept', egress: 'direct' };

/** The full decision for one host — the ledger note and the console preview read this. */
export interface RuleDecision {
  /** The EXIT: `direct` / `proxy` / `auto` / `reject` — where the bytes go.
   *  `auto` is the declared intent; the dial resolves it against the live
   *  outbound endpoint (`resolveDialEgressFrom`). */
  action: RuleExit;
  /** Intercept (false) or blind tunnel (true). */
  tunnel: boolean;
  /**
   * `loopback` / `rule` / `claim` / `fallback` — why the connection is
   * decrypted or tunneled the way it is.
   *
   * - `rule`     → a row decided the ingress axis (a SPECIFIC row always does;
   *                the catch-all row does when it is `reject`);
   * - `claim`    → no specific row, but a live client-gateway plugin claims the
   *                host (ADR-0018 Revision 4). Decrypted unless the claiming
   *                package itself answered `passthrough` for this host
   *                (Revision 7: `tunnel: true` + `reason: 'claim'` then means
   *                "claimed, but the plugin declared it needs no decryption" —
   *                e.g. no model mapping / its intercept switch is off);
   * - `fallback` → nothing decided the decrypt axis: the connection is tunneled
   *                unless the audit posture (`intercept: 'all'`) is on.
   */
  reason: 'loopback' | 'rule' | 'claim' | 'fallback';
  /**
   * Set ONLY when a claiming gateway decided the EXIT — the tier of the claim
   * that spoke (ADR-0018 Revision 5). It is the one fact a caller needs apart
   * from the decision, for two reasons:
   *
   * - an empty rule table means "no table opinion = the historical direct", and
   *   that escape must not swallow a declaration, because a declaration is not a
   *   table row (`isProxyRouted`);
   * - a specific row's `egress` is INERT over a host whose claim spoke — the
   *   console says so instead of letting the operator believe their row applies.
   *   That holds even when the row names the same egress: "the claim owns this
   *   exit" is the truth either way.
   */
  egressClaim?: ClaimEgressSource;
  /** Position in the table (present only for `reason: 'rule'`). */
  ruleIndex?: number;
  /** The glob that matched (present only for `reason: 'rule'`). */
  match?: string;
}

/** Inputs the resolver cannot read itself (it stays a pure function). */
export interface ResolveOptions {
  /** Hosts claimed by a live client-gateway plugin (`listGatewayHosts()`). */
  claimed?: ReadonlySet<string>;
  /** Interception posture; absent = `DEFAULT_INGRESS_PROXY_INTERCEPT`. */
  intercept?: InterceptPosture;
  /**
   * Ask the claim of a host what outbound egress it wants (`claimEgressFor()`).
   * Receives the host TRIMMED and LOWERCASED (the resolver normalizes before
   * asking), so an implementation's lookup is an exact match.
   *
   * A callback, not a snapshot map, because the answer is the plugin's CODE
   * running per request: a gateway may route the mapped models of one host one
   * way and its unmapped ones another, and a saved config must take effect
   * without rebuilding any table.
   *
   * It outranks every `egress` in the table, because the claim is the unit of
   * ownership of the egress (ADR-0018 Revision 5). It is outranked by the two things
   * that are not opinions about the egress: `reject` (permission to read a host is
   * not permission to reach it) and loopback (cycle safety).
   */
  claimEgress?: (host: string) => { action: RuleEgress; source: ClaimEgressSource } | undefined;
  /**
   * Ask the claim of a host whether it NEEDS the decrypted traffic
   * (`claimIngressFor()` — ADR-0018 Revision 7). The mirror of `claimEgress`:
   * a claim says a package MAY read the host; this says whether, under its live
   * config, it actually does.
   *
   * `'passthrough'` blind-tunnels a CLAIMED host instead of decrypting it; the
   * egress half is untouched (the claim still owns where the bytes exit).
   * Absent callback, `undefined`, `'intercept'`, or a host nobody claims keeps
   * the historical default (a claim decrypts). Consulted ONLY on the claim path
   * — a specific row still owns the ingress axis in both directions, and the
   * `intercept: 'all'` audit posture does not override an explicit
   * `'passthrough'` (an explicit statement about this host beats a blanket
   * default).
   */
  claimIngress?: (host: string) => PluginDeclaredIngress | undefined;
}

/** Case-insensitive membership: plugin manifests are hand-written. */
function isClaimedHost(claimed: ReadonlySet<string> | undefined, host: string): boolean {
  if (!claimed || claimed.size === 0) return false;
  const lower = host.toLowerCase();
  for (const c of claimed) if (c.toLowerCase() === lower) return true;
  return false;
}

/** The complete lint vocabulary, as RUNTIME data so the console's mirror can be
 *  parity-checked (ingress-proxy-console-vocabulary-parity.test.ts) instead of
 *  drifting silently. */
export const RULE_WARNING_CODES = [
  'invalid-rule',
  'unreachable-rule',
  'no-catch-all',
  'catch-all-intercepts',
  'proxy-rule-without-proxy',
  'claim-owns-egress',
  'claim-ingress-blinded',
  'claim-proxy-without-proxy',
] as const;

export type RuleWarningCode = (typeof RULE_WARNING_CODES)[number];

export interface RuleWarning {
  code: RuleWarningCode;
  /** Index into the RAW rules array (what the operator typed). */
  ruleIndex?: number;
  /** English detail for logs only — the console renders the CODE through i18n. */
  detail?: string;
}

/**
 * Structural normalization: trims matches and drops unknown values /
 * reject-with-proxy-egress rows into position-preserving invalid slots.
 */
export function normalizeRules(raw: unknown): IngressProxyRule[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => parseRule((entry ?? {}) as never) ?? { ...INVALID_RULE });
}

/**
 * Resolve one host. Every path (CONNECT admission, the MITM inner transport, the plain
 * absolute-URI path, the tunnels, h2-forward, the client-gateway relay) and the
 * console preview call this, so they can never disagree.
 *
 * Order (ADR-0018 Revision 4, with the exit half amended by Revision 5):
 *
 *   1. loopback               → direct + tunnel (unchanged invariant)
 *   2. `reject`               → the admission gate, from ANY row that matches
 *                               first: permission to READ a host is never
 *                               permission to REACH it, so no claim un-blocks
 *   3. a SPECIFIC matching row → that row's `ingress` verbatim; the `egress` is
 *                               the claim's when a gateway spoke for this host
 *                               and the table's otherwise
 *   4. the host is CLAIMED    → decrypted (ADR-0018 Revision 4) UNLESS the
 *                               claim answers `'passthrough'` for this host
 *                               (Revision 7), in which case it is blind-tunneled
 *                               like any other host; on the claim's egress when
 *                               it made one, otherwise the catch-all's
 *   5. `intercept: 'all'`     → the catch-all's `egress`, decrypted (audit)
 *   6. otherwise              → the catch-all's `egress`, blind tunnel
 *
 * The catch-all row's `ingress` is therefore only the default posture for hosts
 * nothing declares. A row's `egress` is a statement about the hosts the TABLE
 * owns; over a claimed host the claim owns the egress (Revision 5), which is why
 * `lintRules` flags the inert half instead of letting the operator read a rule
 * that no longer routes anything.
 */
export function resolveHost(host: string, rules?: IngressProxyRule[], options?: ResolveOptions): RuleDecision {
  // Brackets are IPv6 syntax, not part of the name: a CONNECT target arrives as
  // `[2001:db8::1]`, a plain-HTTP `Host` header may not carry them.
  const h = (host || '').trim().replace(/^\[|\]$/g, '');
  if (!h) return { action: 'direct', tunnel: false, reason: 'fallback' };
  if (isLoopbackHost(h)) return { action: 'direct', tunnel: true, reason: 'loopback' };
  // Whose opinion, if any, owns the EXIT of this host. The caller injects it
  // because it is the plugin's code answering, per request (Revision 5); a claim that
  // has nothing to say returns undefined and the table decides. The host is
  // lowercased before the lookup: a claim key is an exact host name and
  // manifests are hand-written, so one host must never get two spellings.
  const claim = options?.claimEgress?.(h.toLowerCase());
  let catchAll: { rule: IngressProxyRule; index: number } | undefined;
  for (let i = 0; i < (rules?.length ?? 0); i += 1) {
    const rule = rules![i];
    if (!rule?.match) continue; // invalid slot — never matches
    if (!globMatch(rule.match, h)) continue;
    if (rule.match !== '*') {
      const row: RuleDecision = {
        action: ruleExit(rule.egress, rule.ingress),
        tunnel: isPassthroughIngress(rule.ingress),
        reason: 'rule',
        ruleIndex: i,
        match: rule.match,
      };
      // `reject` is an admission verdict, not an egress: there is nothing to route.
      if (rule.ingress === 'reject' || !claim) return row;
      // The claim OWNS the exit over this host, so the row's `egress` is inert —
      // even when it happens to name the same egress. Crediting the row would teach
      // the operator that their row applies when removing it changes nothing.
      return { ...row, action: claim.action, egressClaim: claim.source };
    }
    // The catch-all: first match wins, so nothing after it is reachable and its
    // ingress is the DEFAULT posture, resolved below.
    catchAll = { rule, index: i };
    break;
  }
  if (catchAll && catchAll.rule.ingress === 'reject') {
    return { action: 'reject', tunnel: false, reason: 'rule', ruleIndex: catchAll.index, match: catchAll.rule.match };
  }
  // No specific row decided: the catch-all's egress still governs where the
  // bytes go (an absent catch-all means the historical `direct`).
  const egress = catchAll?.rule.egress ?? 'direct';
  if (isClaimedHost(options?.claimed, h)) {
    // Revision 7: the claim answers the INGRESS axis too. A package whose live
    // config leaves nothing to read on this host (its intercept switch off, no
    // model mapping, no monitoring target) answers `'passthrough'`, so the
    // connection is blind-tunneled instead of minting a certificate and
    // decrypting bytes nobody consumes. The EGRESS half is unaffected — the
    // claim still routes the tunnel where it declared. Any other answer
    // (absent hook, `undefined`, `'intercept'`) keeps the historical decrypt.
    const tunnel = options?.claimIngress?.(h.toLowerCase()) === 'passthrough';
    return claim
      ? { action: claim.action, tunnel, reason: 'claim', egressClaim: claim.source }
      : { action: egress, tunnel, reason: 'claim' };
  }
  if ((options?.intercept ?? DEFAULT_INGRESS_PROXY_INTERCEPT) === 'all') {
    return { action: egress, tunnel: false, reason: 'fallback' };
  }
  return { action: egress, tunnel: true, reason: 'fallback' };
}

/**
 * Lint the RAW array so `ruleIndex` addresses what the operator typed. Codes
 * only — the console owns the wording (i18n), the boot log renders `detail`.
 *
 * `proxyEnabled` is `config.proxy.enabled`: an `egress: 'proxy'` row on a
 * disabled outbound proxy is REFUSED at dial time (502, `resolveDialEgress`), so
 * the table would otherwise display a lie. An `egress: 'auto'` row never warns
 * here: no outbound proxy is a valid state for it (it dials direct).
 *
 * `intercept` is the live posture (ADR-0018 Revision 4): a catch-all
 * `ingress: intercept` only DOES something when the posture is `'all'`. Under
 * `'claims'` it decrypts nothing for the hosts nothing claims — exactly the
 * misconfiguration the operator cannot see in the row itself, hence the
 * `catch-all-intercepts` warning.
 *
 * `claimedEgress` is the snapshot of hosts whose client-gateway claim speaks
 * about the egress (Revision 5). Over such a host the row's `egress` is not consulted, so
 * a row that EXPLICITLY declared a different one gets `claim-owns-egress`: the
 * operator typed an egress that routes nothing, and the only way to see that is to
 * be told. Absent (boot, before any plugin loads) simply means no opinion is
 * knowable yet, which is why it is a parameter and not something the
 * function reads.
 *
 * `claimedHosts` is the exact claim set. On the ingress axis a SPECIFIC row
 * still owns the decision over a claim (Revision 4); when that row is
 * `passthrough` it blinds the claiming gateway, so `claim-ingress-blinded`
 * names the host(s) instead of leaving the operator to discover a red cell in
 * the claims dialog. A claim that only declares itself (no egress opinion) is
 * still in this set — the two axes are independent. Absent (boot) is silence,
 * same as `claimedEgress`.
 */
export function lintRules(
  raw: unknown,
  proxyEnabled: boolean,
  intercept: InterceptPosture = DEFAULT_INGRESS_PROXY_INTERCEPT,
  claimedEgress?: ReadonlyMap<string, RuleEgress>,
  claimedHosts?: ReadonlySet<string>,
): RuleWarning[] {
  const entries = Array.isArray(raw) ? raw : [];
  const warnings: RuleWarning[] = [];
  const seen = new Set<string>();
  const priorSpecificMatches: string[] = [];
  const matchedEarlier = (host: string): boolean => priorSpecificMatches.some((p) => globMatch(p, host));
  let catchAllAt = -1;
  let catchAllIngress: RuleIngress | undefined;
  entries.forEach((entry, ruleIndex) => {
    // A hand-edited array can hold null/undefined slots; every read below goes
    // through this normalized view so "the row the operator typed" stays the
    // only thing a warning index can address.
    const raw = (entry ?? {}) as Record<string, unknown>;
    const rule = parseRule(raw as never);
    if (!rule) {
      const e = (entry ?? {}) as Record<string, unknown>;
      if (e.ingress === 'reject' && e.egress !== 'direct') {
        warnings.push({ code: 'invalid-rule', ruleIndex, detail: `reject with egress ${String(e.egress)}` });
      } else {
        const ingressBad = e.ingress !== undefined && !RULE_INGRESSES.includes(e.ingress as RuleIngress);
        const egressBad = e.egress !== undefined && !RULE_EGRESSES.includes(e.egress as RuleEgress);
        const bad = ingressBad ? e.ingress : egressBad ? e.egress : e.match;
        warnings.push({
          code: 'invalid-rule',
          ruleIndex,
          detail: ingressBad || egressBad
            ? `invalid ${ingressBad ? 'ingress' : 'egress'} "${String(bad)}"`
            : `invalid rule "${String(bad)}"`,
        });
      }
      return;
    }
    const { match, egress } = rule;
    const key = match.toLowerCase();
    // A row after the catch-all or a duplicate of an earlier match never
    // decides anything (`resolveHost` stops at the first match), so it cannot
    // blind a claim or shadow an egress either — only `unreachable-rule` is
    // true about it. And for a reachable row, any host already matched by an
    // earlier specific rule never reaches this row (`matchedEarlier`).
    const reachable = catchAllAt < 0 && !seen.has(key);
    if (catchAllAt >= 0) {
      warnings.push({ code: 'unreachable-rule', ruleIndex, detail: 'after the catch-all rule' });
    } else if (seen.has(key)) {
      warnings.push({ code: 'unreachable-rule', ruleIndex, detail: 'duplicate match (first wins)' });
    }
    if (key === '*' && catchAllAt < 0) {
      catchAllAt = ruleIndex;
      catchAllIngress = rule.ingress;
    }
    seen.add(key);
    if (egress === 'proxy' && !proxyEnabled) {
      warnings.push({ code: 'proxy-rule-without-proxy', ruleIndex, detail: match });
    }
    // Revision 7 follow-up: a specific `passthrough` row owns the ingress over
    // a claim (Revision 4), which BLINDS the claiming gateway. The claims
    // dialog already shows the cell in alert colour; the rule table itself must
    // say so too, or a broad glob row can silently turn off an installed
    // gateway. `intercept` rows are not reported: forcing decryption over a
    // plugin's "nothing to read" answer is an explicit audit pin, not a blind.
    if (reachable && match !== '*' && rule.ingress === 'passthrough' && claimedHosts?.size) {
      const blinded = [...claimedHosts].filter((host) => host !== '*' && globMatch(match, host) && !matchedEarlier(host));
      if (blinded.length > 0) {
        warnings.push({
          code: 'claim-ingress-blinded',
          ruleIndex,
          detail: `passthrough blinds ${blinded[0]}${blinded.length > 1 ? `, +${blinded.length - 1} more` : ''}`,
        });
      }
    }
    // Revision 5 — over a host whose claim speaks about the egress, the ROW's `egress` is
    // never consulted. Only an explicitly typed one is worth reporting (an
    // inherited default claims the operator never made), and never the catch-all:
    // `*` still routes every host nothing claims, so flagging it would bury the
    // rows that are genuinely inert in `detail`. A `reject` row is exempt too:
    // there is no egress to route, so its `egress` is not being shadowed.
    if (reachable && claimedEgress?.size && match !== '*' && rule.ingress !== 'reject' && raw.egress !== undefined) {
      const shadowed = [...claimedEgress].filter(([host, action]) => action !== egress && globMatch(match, host) && !matchedEarlier(host));
      if (shadowed.length > 0) {
        const [host, action] = shadowed[0];
        warnings.push({
          code: 'claim-owns-egress',
          ruleIndex,
          detail: `egress "${egress}" unused on ${host} (its gateway routes "${action}")${
            shadowed.length > 1 ? `, +${shadowed.length - 1} more` : ''
          }`,
        });
      }
    }
    if (reachable && match !== '*') priorSpecificMatches.push(match);
  });
  if (catchAllAt < 0) warnings.push({ code: 'no-catch-all' });
  else if (catchAllIngress === 'intercept' && intercept === 'claims') {
    // The row READS as "decrypt everything" and does nothing of the sort: under
    // the claims posture only claimed hosts and specific rows decrypt.
    warnings.push({ code: 'catch-all-intercepts', ruleIndex: catchAllAt, detail: '*' });
  }
  // A CLAIM that routes through the outbound proxy while none is configured
  // used to be invisible: the row-level code above covers table rows only, and
  // a claim is not a row, so the egress silently dialed direct. The dial now
  // REFUSES (502, `resolveDialEgress`) — this finding is what tells the operator
  // before the first request does.
  if (!proxyEnabled && claimedEgress) {
    for (const [host, action] of claimedEgress) {
      if (action !== 'proxy') continue;
      warnings.push({
        code: 'claim-proxy-without-proxy',
        detail: host,
      });
      break; // one finding for the condition, not one per claimed host
    }
  }
  return warnings;
}

export function hasCatchAllRule(rules?: { match: string }[]): boolean {
  return (rules || []).some((r) => r?.match === '*');
}

/**
 * The table for an ingress-proxy config: an explicit `rules` key wins (an EMPTY
 * array is authoritative — it is not "absent"); a section without `rules`
 * (a fresh install before the section is written) has an empty table.
 */
export function normalizeRuleTable(raw: unknown): IngressProxyRule[] {
  const fp = (raw ?? {}) as Record<string, any>;
  return Array.isArray(fp.rules) ? normalizeRules(fp.rules) : [];
}

/**
 * The host list handed to the OPERATING SYSTEM proxy settings (`global-proxy.ts`).
 *
 * Only LITERAL direct-egress INTERCEPT rows belong there: the OS bypass list
 * means "do not send this host to the proxy at all", which is exactly an
 * `egress: 'direct'` decision. `proxy` rows must reach the proxy; `auto` rows
 * must reach the ingress so it can resolve against the live endpoint; `reject`
 * rows must reach it too — that is where they are refused — so a rejected host
 * in the bypass list would silently un-block itself. A glob cannot be expressed
 * in either platform's bypass syntax.
 */
export function osBypassHosts(rules?: IngressProxyRule[]): string[] {
  const out: string[] = [];
  for (const rule of rules || []) {
    if (!rule?.match || rule.egress !== 'direct' || rule.ingress === 'reject') continue;
    if (/[*?]/.test(rule.match)) continue; // not expressible as an OS bypass entry
    if (!out.includes(rule.match)) out.push(rule.match);
  }
  return out;
}
