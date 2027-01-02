import { createHash } from 'node:crypto';
import { registerConsoleRoutes, validateApiKey } from './routes/console.js';
import { isWebAuthActive, isAdminAuthEndpoint, parseSessionCookie, verifySessionToken } from './auth/web-auth.js';
import { getModelAccessPolicy, isModelAllowed, isModelAllowedInTiers, isAutoEntryUsable } from './auth/model-access.js';
import {
  registerRuntimeConfigRef,
  loadConfig,
  DEFAULT_INBOUND_GRACE_MS,
  MAX_INBOUND_GRACE_MS,
  MAX_GRACE_SLEEPERS,
} from './config/index.js';
import { getRateLimiter, apiKeySubject, parseCredentialSubject, formatLimitState } from './ratelimit/rate-limiter.js';
import { getRateLimitEventLog, recordRateLimitEvent } from './ratelimit/event-log.js';
import { getFailureEventLog } from './observability/failure-events.js';
import { registerEnvironmentRoutes } from './routes/environments.js';
import { registerHarnessRoutes } from './routes/harness.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerTranslationRoutes } from './routes/translation.js';
import { registerClientRoutes, isClientAckPath } from './routes/clients/index.js';
import { MarketplaceRescanScheduler } from './harness/common/marketplace-rescan-scheduler.js';
import { allHostProbes, probeOptionsFor } from './harness/plugin/adapters/index.js';
import { SURFACES, isInferenceRoutePath, surfaceForRequestPath } from './surfaces/table.js';

import {
  adminBodyErrorHandler,
  bodyLimitFor,
  configureBodyLimits,
  ContinueAdmissionRoute,
  normalizeNativeBody,
  settleContinuationExpectation,
  surfaceBodyAdmissionOptions,
} from './surfaces/body-admission.js';
import { createFastifyTransport } from './surfaces/transport-fastify.js';
import { applyInboundLiveness } from './utils/server-liveness.js';
import { clientFamiliesOf, type ClientFingerprint } from './utils/client-families.js';
import { dispatchSurface } from './surfaces/dispatch.js';
import { ensureResponsesStoreConfigured, flushResponsesRecoveryLog, hasOtherResponseChainOwner, hasResponseChainForAnyOwner, purgeResponseChainForSessionOwner, responseChainOwners } from './surfaces/responses.js';
import { inspectSessionArchivesDetailed, snapshotOwnerHash } from './session/archive-ownership.js';
import { MEDIA_HASH_RE } from './ir/media.js';
import fastify, { FastifyInstance, LogController } from 'fastify';
import cors from '@fastify/cors';
import { RouterConfig, ProviderConfig } from './config/types.js';
import { PipelineOrchestrator } from './pipeline/orchestrator.js';
import { ProviderRegistry } from './providers/registry.js';
import { normalizeSelectionStrategy } from './providers/selection.js';
import { FinOpsTracker } from './metrics/finops-tracker.js';
import { APP_VERSION } from './version.js';
import { TraceTracker, type ExecutionTrace } from './trace/tracker.js';
import { setGatewayMetaDeps } from './cli/clients/model-meta.js';
import { noteClientActivityFromUserAgent } from './cli/clients/activity.js';
import {
  comboEnvelope,
  findMemberCatalogRecords,
  registrationModelsDevBlock,
  tierAliasEnvelope,
  virtualModelsDevBlock,
  type VirtualEnvelope,
} from './providers/virtual-meta.js';
import { isInternalSessionId, isUtilitySessionId, type ClientConversationRef } from './session/session-manager.js';
import {
  currentModelOf,
  deriveSessionEntryMode,
  deriveSessionDecisionMode,
  projectSessionEntity,
  promptTurnsOf,
  sessionIdSourceOf,
  sessionTitleOf,
  type SessionRow,
  boundCredentialOf,
} from './session/session-row.js';
import type { TripScope } from './resilience/types.js';
import type { CaptureKeyIdentity } from './capture/recorder.js';
import { buildSessionBundle, parseSessionBundle, sessionBundleName, SessionBundleError } from './snapshot/bundle.js';
import { buildMessageTree } from './snapshot/tree.js';
import { sessionContextBreakdownOf, sessionContextCountsOf } from './snapshot/context-breakdown.js';
import { HANDOFF_MODES, HANDOFF_TARGETS, JSONL_EXPORT_TARGETS, HandoffError, exportJsonlSession, migrateSession, type HandoffMode, type HandoffTarget, type JsonlExportTarget } from './snapshot/handoff/index.js';
import { summarizeHandoff } from './snapshot/handoff/summarize.js';
import { IMPORT_BODY_LIMIT_BYTES } from './config/env-archive.js';
import { TIER_RANK } from './types/router.js';

/**
 * Live inbound grace-wait sleepers (see MAX_GRACE_SLEEPERS). Bun is
 * single-threaded and the increment/decrement happen in one synchronous
 * region around the awaited sleep — no interleaving hazard.
 */
let graceSleepers = 0;

/**
 * Rebuild a console session row from persisted traces alone (seen after a
 * gateway restart, when the live session-manager state is gone but the trace
 * store survived). Derived values are observability reconstructions — the
 * routing state itself (pin/ratchet) starts fresh by design, so the row is the
 * execution view (`currentModel`), never a fabricated pin (ADR-0002 §3).
 */
/** Merge sessionTree facts across a session's traces so a later turn that
 *  carried `parentSessionId` or `agentId` is never masked by an earlier trace
 *  that only declared `agentRole: 'subagent'`. */
function mergedSessionTree(traces: ExecutionTrace[]): ExecutionTrace['sessionTree'] | undefined {
  let merged: ExecutionTrace['sessionTree'] | undefined;
  for (const t of traces) {
    const tree = t.sessionTree;
    if (!tree) continue;
    if (!merged) {
      merged = { ...tree };
      continue;
    }
    if (!merged.parentSessionId && tree.parentSessionId) merged.parentSessionId = tree.parentSessionId;
    if (!merged.agentId && tree.agentId) merged.agentId = tree.agentId;
    if (!merged.rootSessionId && tree.rootSessionId) merged.rootSessionId = tree.rootSessionId;
    if (tree.agentRole === 'subagent') merged.agentRole = 'subagent';
  }
  return merged;
}

// Admin archives are addressed by external id. Never infer a tree edge from
// different applications or conflicting parent claims for that id.
function sessionForest(orchestrator: PipelineOrchestrator) {
  const tracker = orchestrator.getTraceTracker();
  const owners = new Map<string, string>();
  const parents = new Map<string, string>();
  const ambiguous = new Set<string>();
  const blocked = new Set<string>();
  const observe = (id: string, key = '', parent?: string) => {
    // Ownership is evidence, never a requirement: an unattributed record
    // (`''`/`undefined`) never conflicts with a named principal.
    if (key) {
      const existing = owners.get(id);
      if (existing && existing !== key) ambiguous.add(id);
      else owners.set(id, key);
    } else if (!owners.has(id)) {
      owners.set(id, '');
    }
    if (!parent || parent === id) return;
    if (parents.has(id) && parents.get(id) !== parent) {
      blocked.add(parents.get(id)!);
      ambiguous.add(id);
    }
    parents.set(id, parent);
  };
  for (const s of orchestrator.getSessionManager()?.getAllSessions() ?? []) {
    observe(s.id, s.keyId, s.parentSessionId);
  }
  for (const id of tracker.getSessionIds()) {
    for (const t of tracker.getTracesBySession(id)) observe(id, t.apiKey?.id, t.sessionTree?.parentSessionId);
  }
  const children = new Map<string, string[]>();
  for (const [id, parent] of parents) {
    const pOwner = owners.get(parent) ?? '';
    const cOwner = owners.get(id) ?? '';
    if (ambiguous.has(parent) || ambiguous.has(id) || (pOwner && cOwner && pOwner !== cOwner)) {
      if (ambiguous.has(id)) blocked.add(parent);
      parents.delete(id);
      continue;
    }
    // A placeholder parent may have no trace after restart. Preserve its
    // display name without authorizing traversal from an unowned id.
    if (!owners.has(parent)) continue;
    const list = children.get(parent) ?? [];
    list.push(id);
    children.set(parent, list);
  }
  const branch = (roots: string[]) => {
    const ids = new Set(roots);
    for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child);
    return ids;
  };
  return { branch, parents, ambiguous, blocked, owners };
}

function deletionPlan(orchestrator: PipelineOrchestrator, id: string) {
  const forest = sessionForest(orchestrator);
  const ids = [...forest.branch([id])].sort();
  const revision = createHash('sha256').update(JSON.stringify([id, ids.map(i => [i, forest.owners.get(i), forest.parents.get(i)])])).digest('hex');
  const parent = forest.parents.get(id);
  const cycle = parent !== undefined && ids.includes(parent);
  const keyId = forest.owners.get(id) ?? '';
  return { ids, revision, keyId, conflict: cycle || ids.some(i => forest.ambiguous.has(i) || forest.blocked.has(i)) };
}

/**
 * Check cold state too. A session can outlive both the live map and trace ring.
 *
 * Every cold check FAILS CLOSED: an unreadable archive, a closed database or a
 * store that throws answers "conflict", never "go ahead" — the console then
 * shows the session as not deletable instead of an admin route 500ing or, worse,
 * deleting another principal's rows.
 */
async function checkDeletion(orchestrator: PipelineOrchestrator, id: string, keys: RouterConfig['apiKeys']) {
  const plan = deletionPlan(orchestrator, id);
  if (plan.conflict) return plan;
  try {
    const snapshots = orchestrator.getSnapshotStore();
    const recorder = orchestrator.getCaptureRecorder();
    const tracker = orchestrator.getTraceTracker();
    const nativeChains = orchestrator.getNativeChainStore();
    await snapshots.flush();
    const inspections = [];
    for (const sessionId of plan.ids) {
      inspections.push(await inspectSessionArchivesDetailed(
        sessionId, plan.keyId, snapshots.transcriptFile(sessionId),
        () => recorder.archiveFilesFor(sessionId),
      ));
    }
    // When live memory had no owner (cold, evicted, or chain-only session),
    // infer whether all live/cold stores agree on at most ONE named principal.
    if (!plan.keyId) {
      const named = new Set<string>();
      const liveSessions = orchestrator.getSessionManager()?.getAllSessions() ?? [];
      for (const s of liveSessions) {
        if (s.keyId && plan.ids.includes(s.id)) named.add(s.keyId);
      }
      for (const ins of inspections) for (const owner of ins.captureOwners) named.add(owner);
      for (const sessionId of plan.ids) {
        for (const owner of tracker.distinctOwners(sessionId)) named.add(owner);
        for (const owner of responseChainOwners(sessionId)) named.add(owner);
      }
      if (named.size > 1) {
        plan.conflict = true;
        return plan;
      }
      if (named.size === 1) {
        plan.keyId = [...named][0];
      }
    }
    // Reconcile snapshot ownerHashes against the effective keyId (or ensure at
    // most one distinct non-unattributed hash when no named key exists).
    const snapshotHashes = new Set<string>();
    const expectedHash = plan.keyId ? snapshotOwnerHash(plan.keyId) : '';
    for (const ins of inspections) {
      if (!ins.valid) {
        plan.conflict = true;
        return plan;
      }
      for (const h of ins.snapshotOwnerHashes) {
        if (expectedHash && h !== expectedHash) {
          plan.conflict = true;
          return plan;
        }
        snapshotHashes.add(h);
      }
    }
    if (!expectedHash && snapshotHashes.size > 1) {
      plan.conflict = true;
      return plan;
    }
    if (!plan.keyId && snapshotHashes.size === 1) {
      plan.keyId = keys?.find(key => snapshotHashes.has(snapshotOwnerHash(key.id)))?.id ?? '';
    }
    const current = deletionPlan(orchestrator, id);
    let hasConflict: boolean;
    if (plan.keyId) {
      hasConflict = plan.ids.some(sessionId =>
        orchestrator.getSessionManager()?.hasOtherOwner(sessionId, plan.keyId) ||
        tracker.hasOtherOwner(sessionId, plan.keyId) ||
        nativeChains.hasOtherOwner(sessionId, plan.keyId) ||
        hasOtherResponseChainOwner(sessionId, plan.keyId));
    } else {
      const allNativeHashes = new Set<string>();
      for (const sessionId of plan.ids) {
        for (const h of nativeChains.distinctPrincipalHashes(sessionId)) allNativeHashes.add(h);
      }
      // The two stores use different hash namespaces. Without a matching key ID
      // a named transcript and a named native chain cannot prove common ownership.
      hasConflict = allNativeHashes.size > 1 || (snapshotHashes.size > 0 && allNativeHashes.size > 0);
    }
    plan.conflict = current.conflict || current.revision !== plan.revision ||
      inspections.some(ins => !ins.unchanged()) || hasConflict;
  } catch (err) {
    plan.conflict = true;
    console.warn(`[sessions] deletion check for ${id} could not complete — refusing: ${(err as Error).message}`);
  }
  return plan;
}

function reconstructSessionFromTraces(traceTracker: TraceTracker, id: string): SessionRow {
  const traces = traceTracker.getTracesBySession(id);
  const first = traces[0];
  const last = traces[traces.length - 1];
  const tree = mergedSessionTree(traces);

  const maxTier = traces.reduce<ExecutionTrace['routing']['targetTier']>(
    (acc, t) => ((TIER_RANK[t.routing.targetTier] ?? 0) > (TIER_RANK[acc] ?? 0) ? t.routing.targetTier : acc),
    'lite'
  );
  const keyList = distinctTraceKeys(traces);
  const uaList = distinctTraceUserAgents(traces);
  const famList = clientFamiliesOf(distinctTraceClientFingerprints(traces));
  const refList = distinctTraceClientRefs(traces);
  return {
    id,
    // The id IS the marker (see isInternalSessionId) — traces key on it, so
    // this survives restarts on the reconstruction path exactly like live.
    internal: isInternalSessionId(id),
    maxTier,
    entryMode: deriveSessionEntryMode(traces),
    decisionMode: deriveSessionDecisionMode(traces),
    // Birth trace, not the latest: later turns re-resolve the SAME id through
    // content anchors, which would mislabel a client-named id as gateway.
    idSource: sessionIdSourceOf(traces) ?? null,
    ...currentModelOf(traces),
    // Title from the birth trace: this row has no entity, so the trace is the
    // only place the opening prompt survived (ADR-0002 §3).
    firstUserMessage: sessionTitleOf(traces),
    createdAt: first?.timestamp ?? 0,
    lastActiveAt: last?.timestamp ?? 0,
    // User-prompt turns, not raw requests (traceCount below is the requests
    // number — the entity/ratchet requestCount would equal it on every row).
    turnCount: promptTurnsOf(traces),
    historyTiers: traces.map(t => t.routing.targetTier),
    // DISTINCT client API-key identities seen on this session's traces, in
    // write order (first element = display anchor). Only appears once key
    // attribution exists; a rotated-key session lists every contributor.
    apiKeys: keyList.length ? keyList : undefined,
    // DISTINCT client User-Agent strings (write order) — console display only.
    clients: uaList.length ? uaList : undefined,
    // DISTINCT client families derived from those UAs (write order) — the
    // console filter axis (display only, never identity).
    ...(famList.length ? { clientFamilies: famList } : {}),
    // DISTINCT client-minted conversation ids (write order) — the alias half
    // of the gateway-id ↔ client-id mapping (ADR-0002 §1).
    clientRefs: refList.length ? refList : undefined,
    ...traceTracker.getSessionAggregates(id),
    // Session-tree identity survives the live entity: the child trace records
    // its parent/root/agent, so a post-restart row still links the branch.
    rootSessionId: tree?.rootSessionId ?? id,
    agentRole: tree?.agentRole ?? (tree?.parentSessionId ? 'subagent' : 'main'),
    ...(tree?.parentSessionId ? { parentSessionId: tree.parentSessionId } : {}),
    ...(tree?.agentId ? { agentId: tree.agentId } : {}),
  };
}

/** Distinct client API-key identities across a session's traces (write order). */
function distinctTraceKeys(traces: ExecutionTrace[]): CaptureKeyIdentity[] {
  const m = new Map<string, CaptureKeyIdentity>();
  for (const t of traces) {
    if (t.apiKey && !m.has(t.apiKey.id)) m.set(t.apiKey.id, t.apiKey);
  }
  return [...m.values()];
}

/**
 * Distinct client conversation refs across a session's traces (write order,
 * first element = display anchor). Keyed by kind+id: a client that rewrites
 * its own id mid-conversation lists every claim, and the gateway session id is
 * what they all resolve to.
 */
function distinctTraceClientRefs(traces: ExecutionTrace[]): ClientConversationRef[] {
  const seen = new Set<string>();
  const list: ClientConversationRef[] = [];
  for (const t of traces) {
    const ref = t.request.clientRef;
    if (!ref) continue;
    const key = `${ref.kind}\u0000${ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(ref);
  }
  return list;
}

/**
 * Distinct client User-Agent strings across a session's traces (write order,
 * first element = display anchor). Display-only client fingerprint — the UA
 * is forgeable and is deliberately NOT an identity/routing input (ADR-0002
 * §1 resolves identity zero-header, anchored on the API-key application).
 */
function distinctTraceUserAgents(traces: ExecutionTrace[]): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const t of traces) {
    const ua = t.request.clientHeaders?.userAgent;
    if (ua && !seen.has(ua)) {
      seen.add(ua);
      list.push(ua);
    }
  }
  return list;
}

/**
 * Distinct client fingerprints across a session's traces (write order, first
 * element = display anchor), pairing each request's self-declared hint
 * (`x-ocr-client`, else the vendor IDE identity header) with the UA that
 * request carried so family classification can prefer the hint PER REQUEST
 * (a browser strips a script-set UA, WorkBuddy's agent CLI strips it from its
 * model fetch, but another caller on the same session may not declare one).
 */
function distinctTraceClientFingerprints(traces: ExecutionTrace[]): ClientFingerprint[] {
  const seen = new Set<string>();
  const list: ClientFingerprint[] = [];
  for (const t of traces) {
    const hint = t.request.clientHeaders?.clientHint;
    const userAgent = t.request.clientHeaders?.userAgent;
    if (!hint && !userAgent) continue;
    const key = `${hint ?? ''}\u0000${userAgent ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ ...(hint ? { hint } : {}), ...(userAgent ? { userAgent } : {}) });
  }
  return list;
}

/**
 * Security P2-3 — drive-by CSRF verdict for state-changing /api/admin/* calls
 * while webAuth is INACTIVE (no session gate means any local web page could
 * POST/XHR at the admin surface; CORS now rejects non-loopback origins):
 *   - NO Origin/Referer (CLI, curl, local processes) -> untouched (null).
 *   - Origin hostname loopback, or equal to the request Host -> allowed.
 *   - Anything else -> blocked with a machine-readable reason.
 * Residual risk (accepted, narrow fix): a page served from another loopback
 * port can still target this gateway — the full story is the webAuth gate.
 */
// Strict loopback test for ATTACKER-CONTROLLED hostnames (Origin/Referer).
// Deliberately NOT web-auth.ts's isLoopbackHost(): that helper classifies BIND
// hosts, where its startsWith('127.') prefix is harmless; here the attacker owns
// the whole '127.0.0.1.evil.test' domain and a prefix match lets the drive-by
// through. WHATWG URL parsing (new URL, below) already canonicalizes IPv4
// shorthands — 'http://127.1' and 'http://0x7f000001' both yield hostname
// '127.0.0.1' — so any surviving multi-label hostname is a DNS name, never
// loopback. Allowed: 'localhost', the '::1' literal (brackets stripped by the
// caller), and a fully-valid dotted quad inside 127.0.0.0/8.
const LOOPBACK_V4 = /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2}$/;
function isExactLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h === '::1' || LOOPBACK_V4.test(h);
}

function crossOriginAdminVerdict(origin: string, requestHost: string | undefined): 'cross_origin_admin_request' | 'malformed_origin' | null {
  let host = '';
  try {
    host = new URL(origin).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    // Unparsable Origin on a state-changing admin call — fail loud, fail closed.
    return 'malformed_origin';
  }
  if (isExactLoopbackHost(host)) return null;
  const rawReqHost = (requestHost || '').split(',')[0].trim().toLowerCase();
  const closeBracket = rawReqHost.indexOf(']');
  const reqHost =
    rawReqHost.startsWith('[') && closeBracket > 0
      ? rawReqHost.slice(1, closeBracket)
      : rawReqHost.split(':')[0];
  if (reqHost && host === reqHost) return null;
  return 'cross_origin_admin_request';
}

/**
 * Router-canonical PATH for every gate in the preHandler below. find-my-way
 * decodeURI's the request target ONCE (path portion only — it splits on the
 * first '?'/'#', and encoded reserved sequences like %2f/%23 survive, see
 * node_modules/find-my-way/lib/url-sanitizer.js safeDecodeURI) BEFORE matching,
 * so a raw req.url prefix check is bypassable: '/%61pi/admin/…' routes to the
 * real admin handler while rawUrl.startsWith('/api/admin/') misses it. find-my-
 * way also accepts proxy-form absolute targets ('http://host/a/b') and routes
 * their post-authority path (index.js getPathFromAbsoluteUrl) — mirrored below.
 * A malformed encoding ('%ZZ') throws URIError; fastify rejects such targets
 * with 400 FST_ERR_BAD_URL before any hook runs (probe-verified), so the null
 * branch is defense-in-depth: the gate cannot PROVE the target is not
 * admin-shaped, so it returns null and callers treat null as ADMIN /
 * non-models / non-whitelisted — fail closed at every site.
 * Chosen over req.routeOptions.url: that is only meaningful for MATCHED routes
 * (four-oh-four context would leak through), and today's gates intentionally
 * cover admin-shaped paths that never route (deny-before-404, e.g. the webAuth
 * gate on /api/admin/<unknown>). Decoding with the router's exact semantics
 * keeps the string predicate provably in step with what find-my-way matched.
 */
// Exported for tests (server-admin-csrf.test.ts): this mirrors find-my-way's
// pre-route URL handling, and its edge cases (proxy-form targets, bad URIs)
// deserve direct pinning, not only via HTTP injection.
export function canonicalPath(rawUrl: string): string | null {
  let bare = rawUrl.split('#')[0].split('?')[0];
  if (!bare.startsWith('/')) {
    const absolute = /^https?:\/\/[^/?#]+(\/.*)?$/i.exec(bare);
    if (!absolute) return null; // proxy-form junk, '*', unparseable → fail closed
    bare = absolute[1] ?? '/'; // authority-only target routes as '/'
  }
  try {
    return decodeURI(bare);
  } catch {
    return null;
  }
}

export function createServer(
  config: RouterConfig,
  mockMode = false,
  customRegistry?: ProviderRegistry,
  customOrchestrator?: PipelineOrchestrator,
  /** Extra provider configs for the bootstrapped registry (test seam only —
   *  production chat providers enter via `registerProvider` post-boot). */
  providerConfigs: ProviderConfig[] = []
): {
  app: FastifyInstance;
  orchestrator: PipelineOrchestrator;
  registry: ProviderRegistry;
  tracker: FinOpsTracker;
} {
  // Install the operator-tunable admission caps (`client.bodyLimits`) BEFORE
  // Fastify reads any `bodyLimit` — a route's cap is captured at registration
  // time, which is exactly why the knob is restart-only (ADR-0007). With no
  // configured value this returns the shipped constants unchanged.
  configureBodyLimits(config.bodyLimits);

  // disableRequestLogging: Fastify's built-in per-request lifecycle logs
  // ("incoming request" / "request completed" at info) are pure noise here —
  // every UI poll of /health + /api/* produced a pair, drowning ocr.log.
  // Request/response observability lives in /v1/traces + capture instead.
  // The hook below keeps 5xx visibility: disabling request logging also
  // suppresses Fastify's own 'request errored' / defaultErrorLog output.
  // NB: passed via the logController option — the top-level
  // disableRequestLogging flag is deprecated (FSTDEP023, removed in fastify@6).
  const app = fastify({
    logger: {
      level: process.env.LOG_LEVEL || 'info',
    },
    logController: new LogController({ disableRequestLogging: true }),
    // Instance-wide body cap = the ADMIN tier. Fastify's own default is 1 MiB,
    // which every console/API route inherited: a multi-MB `config.yaml` save
    // failed as `413 "Payload Too Large"` in a shape the UI cannot render.
    // Inference routes override this per route with the gateway tier cap, and
    // the two upload routes declare their own bigger caps.
    bodyLimit: bodyLimitFor('admin'),
  });
  // Inbound liveness, spelled from ONE source (utils/server-liveness + the
  // SERVER_* constants): relying on runtime defaults is the same class of bug as
  // the original 413 — Node sets 300s/60s/5s, Bun sets nothing, so which clients
  // got served depended on which runtime started the process. Applied to the
  // instance rather than passed as options because these keys are ambiguous across
  // Fastify's http2 overloads and switch its inferred server type.
  applyInboundLiveness(app.server);
  // Admin-plane admission errors (413 oversized / 400 malformed body / 415
  // undecodable) must answer `{ success: false, message }` — the shape the
  // console already reads. Everything else is re-thrown to Fastify's default
  // handler, so this never becomes a second error serializer.
  app.setErrorHandler(adminBodyErrorHandler);
  // `Expect: 100-continue` guard (RFC 9110 10.1.1): a client that declared a body
  // over the cap of the route that would serve it is refused from the HEADERS
  // alone, so it never pays for an upload we will throw away. Registering the
  // listener switches off Node's automatic continue, so every continuation flows
  // through `settleContinuationExpectation`, which always settles the request —
  // either 413 or `100 Continue`.
  //
  // The cap comes from the route's OWN registration (recorded by `onRoute` below),
  // never from a constant guessed here: the two upload routes accept more than the
  // admin default, and refusing one of them early would reject a body the route
  // would have taken. An unknown path or a route with no explicit cap gets no
  // early answer — that costs one wasted upload, the other direction costs data.
  const explicitRouteCaps = new Map<string, number>();
  app.addHook('onRoute', (routeOptions) => {
    if (typeof routeOptions.bodyLimit === 'number') {
      explicitRouteCaps.set(routeOptions.url, routeOptions.bodyLimit);
    }
  });
  app.server.on('checkContinue', (req, res) => {
    const answered = settleContinuationExpectation(req, res, (url): ContinueAdmissionRoute | undefined => {
      const path = url.split('?')[0];
      const surface = surfaceForRequestPath(path);
      const capBytes = explicitRouteCaps.get(path)
        ?? (surface ? explicitRouteCaps.get(surface.routePath) : undefined);
      if (capBytes === undefined) return undefined;
      return {
        capBytes,
        errorBody: surface
          ? (err) => surface.errorBody(err.statusCode, err.message, err.code)
          : (err) => ({ success: false, message: err.message }),
        log: app.log,
      };
    });
    if (answered) return;
    // Installing the listener above suppressed the server's own delivery: verified
    // on Bun 1.3.14 and Node 24, a `checkContinue` listener that only writes the
    // continue leaves the request UNDISPATCHED (the client hangs until timeout).
    // So the continue is written by the guard and the exchange is handed to the
    // router here -- the same re-emit Node's own documentation prescribes.
    app.server.emit('request', req, res);
  });
  app.addHook('onError', async (req, _reply, err) => {
    req.log.error(err, 'request errored');
  });

  const registry = customRegistry || new ProviderRegistry(config, mockMode, providerConfigs);
  // Client-hook metadata seam: adapters that write rich model records (pi's
  // models.json) resolve per-model truth (effort support, pricing, limits)
  // from the live registry + catalog. Re-injected per createServer — last
  // boot wins; the standalone CLI never injects and falls back to bare entries.
  setGatewayMetaDeps(() => ({
    registry,
    catalogList: async () => (await import('./opencode/catalog/repository.js')).catalogRepository.list(),
  }));
  // Key writes (UI / API) sync this snapshot so the auth preHandler — which
  // prefers config.apiKeys over a disk re-read — sees edits immediately.
  registerRuntimeConfigRef(config);
  const tracker = customOrchestrator?.getTracker() || new FinOpsTracker();
  const orchestrator =
    customOrchestrator || new PipelineOrchestrator(config, registry, tracker);

  // CORS: reflect ONLY loopback Origins (Vite/dev console + same-machine
  // tools). Same-origin SPA traffic needs no ACAO. Foreign Origins (evil.com
  // drive-by against a loopback admin with webAuth off) must NOT receive
  // Access-Control-Allow-Origin — that was the S-01 credential-exfil path.
  // Requests with no Origin (curl/CLI) stay reachable.
  app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);
      try {
        const host = new URL(origin).hostname.replace(/^\[|\]$/g, '').toLowerCase();
        if (isExactLoopbackHost(host)) return cb(null, true);
      } catch {
        /* malformed Origin → refuse reflection */
      }
      return cb(null, false);
    },
    credentials: true,
  });

  // Client-exchange capture lives in the two transport adapters: the Fastify
  // transport stashes + finalizes inside sendJson/beginSse/endSse and owns
  // the close→499 abort listener per request; the node-http (MITM) transport
  // finalizes synchronously after its terminal send. The pre-refactor
  // server-level capture hooks are gone — finalization follows the
  // terminal-send discipline, not a global lifecycle event. (Caveat kept
  // from back then: if capture is toggled off mid-flight, the REQUEST event
  // may be on disk while the RESPONSE event never is — the request event is
  // the source of truth; the response event is best-effort.)

  // Register console dashboard and management routes
  registerConsoleRoutes(app, registry, orchestrator);

  // All protocol endpoints — chat, anthropic, responses, gemini, systemone —
  // register through the SURFACES table loop below; there is no per-wire route
  // code left in this file.

  // Environment administration (book-sets): list/create/rename/trash/switch/
  // reset/export/import. Under /api/admin/* → covered by the webAuth gate.
  registerEnvironmentRoutes(app);

  // Generic client bootstrap ack: written by client-side bridges the adapters
  // drop into a client's own runtime (e.g. BrowserKitten's unpacked extension
  // folder). Dispatch is by `:client` to the client's registered ack handler —
  // no per-client route lives here. Under /api/client-bootstrap/* (whitelisted
  // from the inference API-key gate — each adapter's nonce is its credential).
  registerClientRoutes(app);

  // Authentication hook: validates the adminKey (master) or client API keys
  const resolveActiveAuthConfig = () => {
    const diskConfig = loadConfig();
    const activeKeys =
      config.apiKeys !== undefined && config.apiKeys.length > 0
        ? config.apiKeys
        : diskConfig.apiKeys || config.apiKeys || [];
    const adminKey = config.adminKey !== undefined ? config.adminKey : diskConfig.adminKey;
    // Inbound grace budget, same boot-snapshot-first doctrine as the keys:
    // loadConfig has already resolved + clamped). Re-defensive-clamped here so
    // hand-built configs (tests) cannot smuggle junk into the sleep math.
    const grace = config.rateLimit?.inboundGraceMs ?? diskConfig.rateLimit?.inboundGraceMs;
    const inboundGraceMs =
      typeof grace === 'number' && Number.isFinite(grace)
        ? Math.min(Math.max(0, Math.floor(grace)), MAX_INBOUND_GRACE_MS)
        : DEFAULT_INBOUND_GRACE_MS;
    return { activeKeys, adminKey, inboundGraceMs };
  };

  /** /v1/models + /v1/models/:model + /v1/catalog.json — the anonymous-tolerant
   *  models surfaces (optional auth: a VALID key narrows the listing, an
   *  absent/invalid one keeps the legacy behavior of its route). */
  const isModelsSurface = (path: string | null): boolean =>
    path !== null &&
    (path === '/v1/models' || path.startsWith('/v1/models/') || path === '/v1/catalog.json');

  // Load the rate-limit rule table from the same auth view the preHandler
  // uses (boot snapshot with the disk fallback resolveActiveAuthConfig does).
  // Thereafter every config save re-syncs it in-place (config/index.ts
  // saveConfig / saveRawConfig — the single choke points for all writers).
  {
    const bootAuth = resolveActiveAuthConfig();
    getRateLimiter().reload({ ...config, apiKeys: bootAuth.activeKeys });
  }

  app.addHook('preHandler', async (req, reply) => {
    const { activeKeys, adminKey, inboundGraceMs } = resolveActiveAuthConfig();
    // Canonical router view of req.url (see canonicalPath): EVERY gate below
    // tests this, never the raw string — '%61pi'-style encodings and proxy-
    // form targets route normally but hide from raw prefix checks.
    const path = canonicalPath(req.url);
    // null (URIError / unparseable target) fails closed AS admin: it can never
    // reach a handler either way (find-my-way 404s it), so admin-shaped
    // treatment is the strictest choice at every gate below.
    const isAdminSurface = path === null || path.startsWith('/api/admin/');

    // Security P2-3 / S-04: webAuth-inactive admin writes.
    //   · With Origin/Referer → same-host or loopback only (drive-by CSRF).
    //   · Without Origin (curl/CLI) → loopback peer OR adminKey Bearer.
    //     A remote no-Origin write previously passed with zero auth.
    // When webAuth is ACTIVE the session gate below already refuses
    // cookie-less cross-origin writes (401) — nothing to add there.
    if (req.method !== 'GET' && isAdminSurface && !(path !== null && isAdminAuthEndpoint(path)) && !isWebAuthActive(config)) {
      const originHeader = (req.headers.origin as string | undefined) || (req.headers.referer as string | undefined);
      if (originHeader) {
        const verdict = crossOriginAdminVerdict(originHeader, req.headers.host);
        if (verdict) {
          // Deterministic abort via hijack (same precedent as the webAuth
          // gate below): a plain reply.send() finalizes a tick later and the
          // route lifecycle races it under inject ("Reply was already sent").
          reply.hijack();
          reply.raw.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
          reply.raw.end(
            JSON.stringify({
              error: 'cross_origin_admin_request',
              reasonCode: verdict,
              message: `State-changing /api/admin/* requests must carry no Origin, a loopback Origin, or an Origin matching this host (got '${originHeader}').`,
            })
          );
          return;
        }
      }
      // Enforce non-loopback peer auth unconditionally (do not skip when a
      // spoofable Origin header is present).
      const authHeader = req.headers.authorization;
      const xApiKeyHeader = req.headers['x-api-key'] as string | undefined;
      const bearer = (authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : '') || xApiKeyHeader?.trim() || '';
      const peer = String(req.ip || '').replace(/^::ffff:/i, '').toLowerCase();
      const loopbackPeer = peer === '::1' || isExactLoopbackHost(peer);
      if (!loopbackPeer && !(adminKey && bearer && bearer === adminKey)) {
        reply.hijack();
        reply.raw.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
        reply.raw.end(JSON.stringify({
          error: {
            message: 'State-changing /api/admin/* from a non-loopback peer requires the adminKey when console login is off.',
            type: 'authentication_error',
            code: 'console_auth_required',
          },
        }));
        return;
      }
    }

    // Console webAuth gate — independent of the inference-surface API-key
    // auth below. When active, /api/admin/* (except the auth endpoints
    // themselves) requires a login session cookie OR the adminKey (client.adminKey
    // on disk) as Bearer/x-api-key (programmatic access). The SPA HTML + hashed
    // assets under /admin* stay open — the login view lives client-side.
    if (isAdminSurface && !(path !== null && isAdminAuthEndpoint(path)) && isWebAuthActive(config)) {
      const cookieToken = parseSessionCookie(req.headers.cookie);
      let consoleAuthed = verifySessionToken(cookieToken);
      if (!consoleAuthed) {
        const authHeader = req.headers.authorization;
        const xApiKeyHeader = req.headers['x-api-key'] as string | undefined;
        const bearer = (authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : '') || xApiKeyHeader?.trim() || '';
        consoleAuthed = Boolean(adminKey && bearer && bearer === adminKey);
      }
      if (!consoleAuthed) {
        // Deterministic abort: reply.hijack() flips `reply.sent` synchronously
        // (fastify v5's getter = hijacked || raw.writableEnded; a plain
        // reply.send() finalizes a tick later, so the lifecycle races into
        // the route handler — "Reply was already sent" + double response).
        // We then own the response via reply.raw; shape matches the API
        // error envelope used across the gateway.
        reply.hijack();
        reply.raw.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
        reply.raw.end(JSON.stringify({
          error: {
            message: 'Console authentication required. Log in at /admin/ or present the adminKey (client.adminKey).',
            type: 'authentication_error',
            code: 'console_auth_required',
          },
        }));
        return;
      }
    }

    const isAuthEnabled = Boolean(adminKey || (activeKeys && activeKeys.length > 0));
    if (!isAuthEnabled) return;

    const activeConfig: RouterConfig = {
      ...config,
      adminKey,
      apiKeys: activeKeys,
    };

    // Whitelist routes: health probe, console entry redirect, and the whole
    // /admin* management surface — pages + hashed assets + backing API all
    // live under it (wildcard-served pages in console.ts; observability
    // endpoints were moved out of /v1 into /api/admin so the client protocol
    // namespace stays pure and needs no per-endpoint auth special cases).
    // `/` only 301-redirects to /admin/.
    // Inference endpoints (/v1/chat/completions, /v1/messages) stay
    // auth-protected: /v1 is the client protocol surface.
    if (
      path !== null && (
        path === '/' ||
        path === '/admin' ||
        path === '/health' ||
        // Proxy auto-config (ADR-0022): browsers and OS network preferences
        // fetch it without credentials and it carries no secrets.
        path === '/proxy.pac' ||
        // Generic client bootstrap ack: called from the client's own runtime
        // (e.g. `chrome-extension://` Origin, not loopback — outside
        // /api/admin/*). Its credential is the adapter's per-command nonce,
        // never an inference API key.
        isClientAckPath(path) ||
        path.startsWith('/admin/') ||
        path.startsWith('/api/admin/')
      )
      // NOTE: /v1/models is NOT whitelisted — the preHandler enforces its
      // three-tier auth itself (anonymous → full listing, invalid key → 401,
      // valid key → policy-filtered view) and the handlers read the policy
      // off req.authInfo.
    ) {
      return;
    }

    // Extract token from Authorization header or x-api-key header
    const authHeader = req.headers.authorization;
    const xApiKeyHeader = req.headers['x-api-key'] as string | undefined;
    const token = (authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : '') || xApiKeyHeader?.trim() || '';

    if (!token) {
      // Models surface: anonymous catalog browsing stays open from ANY source
      // (low-sensitivity metadata; the money is behind the inference gateways,
      // which still require a key). A PRESENTED key must still be valid.
      if (isModelsSurface(path)) return;
      return reply.status(401).send({
        error: {
          message: 'Missing API Key. Please provide Authorization: Bearer <key> or x-api-key header.',
          type: 'invalid_request_error',
          code: 'missing_api_key',
        },
      });
    }

    const validation = validateApiKey(token, activeConfig);

    if (!validation.valid) {
      // A PRESENTED key must be valid even on the models surface — a wrong
      // key must never silently widen what the caller sees.
      return reply.status(401).send({
        error: {
          message: validation.error || 'Invalid or disabled API Key',
          type: 'invalid_request_error',
          code: 'invalid_api_key',
        },
      });
    }

    // Attach client identity onto request for tracing and logging
    (req as any).authInfo = validation;

    // Display-only client-activity stamp for the Clients page's dynamic sort:
    // fingerprint the User-Agent on the four inference wires only (model /
    // admin browsing is not "using a client"). Forgeable by design of HTTP —
    // never routing state, a spoofed UA costs at most a wrong card position.
    if (path !== null && isInferenceRoutePath(path)) {
      noteClientActivityFromUserAgent(req.headers['user-agent']);
    }

    // ── Inbound sliding-window enforcement (apiKeys[].limits) ───────────────
    // The client key's window caps are a CONTRACT with the caller, enforced at
    // the gate: an over-limit request never enters the pipeline and never
    // consumes a request slot (a counted denial would let a retry storm push
    // its own lockout past the window). Only the four inference wires are
    // metered — /v1/models browsing and the admin plane answer freely. A
    // keyless caller (no apiKeys match) has no keyConfig → no subject → never metered.
    // A denial is answered 429 + `Retry-After` (requests/tokens/cost budget
    // alike — a cost window re-opens by time too, and 402 tells client SDKs
    // "don't retry", which is the wrong contract for a sliding budget), with
    // ONE exception, the bounded grace wait (rateLimit.inboundGraceMs): when
    // the denial's retryAfterMs fits the grace budget the gate sleeps it out
    // and re-checks the window exactly ONCE, absorbing sub-second bursts
    // (mirror of the outbound in-place retry for short upstream caps —
    // RATE_LIMIT_BURST in the orchestrator). Invariants: admission count per
    // window is UNCHANGED (the wait only defers the request; the slot it
    // consumes is one that just expired); never a loop (a still-full window
    // after the re-check fast-fails like any denial, so a retry storm cannot
    // park sockets); the window still answers with fresh numbers (a slept
    // request may have lost the freed slot to a peer — Retry-After comes from
    // the POST-GRACE verdict, never the pre-sleep one); and an aborted client
    // is never re-checked (it would burn the freed slot for a dead request).
    if (validation.keyConfig && path !== null && isInferenceRoutePath(path)) {
      const subject = apiKeySubject(validation.keyConfig.id);
      const rl = getRateLimiter();
      // Admission-time prompt estimate for the token pre-reservation: the
      // request body is parsed by the time the preHandler runs, so a rough
      // chars/4 read bounds what the turn CAN consume before the upstream
      // publishes real usage. A large request can no longer blow through a
      // token cap on account of usage it has not produced YET. No body / no
      // token constraints → estimate 0 → the reservation degenerates away.
      let tokenEstimate = 0;
      try {
        const body = (req as unknown as { body?: unknown }).body;
        if (body !== undefined && body !== null && !(body instanceof Buffer)) {
          tokenEstimate = Math.ceil(JSON.stringify(body).length / 4);
        }
      } catch {
        tokenEstimate = 0; // estimation must never gate a request by itself failing
      }
      let verdict = tokenEstimate > 0 ? rl.tryDispatchWithEstimate(subject, tokenEstimate) : rl.tryDispatch(subject);
      // Admitted (first pass or grace re-check): reconcile the token
      // pre-reservation exactly once per request, when the response stream
      // settles. By then the orchestrator's success terminal has recorded
      // ACTUAL usage — order-independent (release subtracts the estimate,
      // recordUsage adds the real tokens, the window nets to actual either
      // way). A failed/aborted turn releases its estimate with nothing
      // added: no usage was produced. Registration is keyed on the FINAL
      // verdict AFTER the grace block below (not the first pass): the grace
      // path is denied first-pass with no reservation placed, then re-reserves
      // on re-check — releasing the first-pass state there would leak the
      // recheck reservation, which does NOT age out (it is not an event; only
      // release() lowers it). One registration total, at the single point
      // below after the grace block resolves the final verdict.
      if (!verdict.allowed) {
        let sleptMs = 0;
        // Client-liveness for the grace wait. NEVER `req.raw.destroyed`: in
        // Bun an IncomingMessage auto-destroys shortly after the body reaches
        // EOF, so a perfectly LIVE request reads as destroyed once the grace
        // sleep crosses a macrotask — the woken gate hijacked the reply and
        // hung the live client (inject tests can't see it: mock req.raw never
        // destroys; the abort test can't see it: a gone client is also
        // "destroyed"). `aborted`/`socket.destroyed` are not dependable
        // cross-runtime either. The RESPONSE stream is the honest signal: it
        // only closes before `writableEnded` when the connection truly died.
        let clientGone = false;
        reply.raw.once('close', () => {
          if (!reply.raw.writableEnded) clientGone = true;
        });
        if (
          inboundGraceMs > 0 &&
          verdict.retryAfterMs <= inboundGraceMs &&
          !clientGone &&
          graceSleepers < MAX_GRACE_SLEEPERS
        ) {
          // setTimeout can fire a hair BEFORE the log entry expires
          // (msUntilBelow prunes at ts <= now-windowMs), so the re-check needs
          // slack — without it a correctly-timed grace sleep can still wake
          // into a still-full window. The jitter also de-synchronizes sleepers
          // racing one freed slot, but correctness only needs the floor.
          sleptMs = verdict.retryAfterMs + 5 + Math.floor(Math.random() * 25);
          graceSleepers++;
          try {
            await new Promise((resolve) => setTimeout(resolve, sleptMs));
          } finally {
            graceSleepers--;
          }
          if (!clientGone) {
            // Re-check WITH the estimate: the re-admission must re-reserve the
            // token pre-occupancy the first (denied) pass never placed.
            const recheck =
              tokenEstimate > 0 ? rl.tryDispatchWithEstimate(subject, tokenEstimate) : rl.tryDispatch(subject);
            if (recheck.allowed) {
              req.log.info(
                `[ratelimit] key '${validation.keyConfig!.name}' grace-admitted after ${sleptMs}ms wait (${verdict.rule}, ${formatLimitState(verdict)})`
              );
              recordRateLimitEvent({
                direction: 'inbound',
                kind: 'grace-admitted',
                subject,
                rule: verdict.rule,
                limitedBy: verdict.limitedBy,
                limit: verdict.limit,
                used: verdict.used,
                retryAfterMs: 0, // waited out — the window reopened within grace
                apiKeyName: validation.keyConfig.name,
                note: `grace wait ${sleptMs}ms`,
                noteCode: 'grace-wait',
                noteParams: { ms: sleptMs },
              });
            }
            verdict = recheck;
          }
        }
        if (!verdict.allowed) {
          if (sleptMs > 0 && clientGone) {
            // Client walked away during the grace wait: the verdict stands as
            // a denial (the request must NOT fall through to the handler),
            // but there is no socket to deliver it to — hijack without
            // writing beats writing into a dead stream.
            reply.hijack();
            return reply;
          }
          // Retry-After from THIS verdict — post-grace when a sleep happened
          // (the slot may have gone to a peer), first-pass otherwise.
          const retryAfterSec = Math.max(1, Math.ceil(verdict.retryAfterMs / 1000));
          recordRateLimitEvent({
            direction: 'inbound',
            kind: 'denied',
            subject,
            rule: verdict.rule,
            limitedBy: verdict.limitedBy,
            limit: verdict.limit,
            used: verdict.used,
            retryAfterMs: verdict.retryAfterMs,
            apiKeyName: validation.keyConfig.name,
            note: sleptMs > 0 ? `grace wait ${sleptMs}ms exhausted` : undefined,
            noteCode: sleptMs > 0 ? 'grace-exhausted' : undefined,
            noteParams: sleptMs > 0 ? { ms: sleptMs } : undefined,
          });
          req.log.info(
            `[ratelimit] key '${validation.keyConfig!.name}' denied by ${verdict.rule} (${formatLimitState(verdict)}) — retry after ${retryAfterSec}s${sleptMs > 0 ? ` (grace wait ${sleptMs}ms exhausted)` : ''}`
          );
          if (sleptMs > 0) {
            // Deterministic abort — a plain reply.send() finalizes a tick later
            // and the route lifecycle races it after an awaited hook ("Reply was
            // already sent" + ERR_HTTP_HEADERS_SENT from the handler). Same
            // precedent as the cross-origin/webAuth gates above; the fast-fail
            // (no-await) path below keeps the hook-returns-reply form it always
            // used successfully.
            reply.hijack();
            reply.raw.writeHead(429, {
              'content-type': 'application/json; charset=utf-8',
              'retry-after': String(retryAfterSec),
              // IETF draft-ietf-httpapi-ratelimit-headers: machine-readable cap
              // state so well-behaved clients back off BEFORE the next 429.
              'ratelimit-limit': String(verdict.limit),
              'ratelimit-remaining': '0',
              'ratelimit-reset': String(retryAfterSec),
            });
            reply.raw.end(
              JSON.stringify({
                error: {
                  message: `Rate limit exceeded (${verdict.rule}); retry after ${retryAfterSec}s`,
                  type: 'rate_limit_error',
                  code: 'rate_limit_exceeded',
                  param: verdict.limitedBy,
                },
              })
            );
            return;
          }
          reply.header('Retry-After', String(retryAfterSec));
          reply.header('RateLimit-Limit', String(verdict.limit));
          reply.header('RateLimit-Remaining', '0');
          reply.header('RateLimit-Reset', String(retryAfterSec));
          return reply.status(429).send({
            error: {
              message: `Rate limit exceeded (${verdict.rule}); retry after ${retryAfterSec}s`,
              type: 'rate_limit_error',
              code: 'rate_limit_exceeded',
              param: verdict.limitedBy,
            },
          });
        }
      }
      // Single release-registration point, keyed on the FINAL verdict (either
      // the first pass or a grace re-check). A live reservation exists here iff
      // the request was admitted WITH an estimate; a denied request placed no
      // reservation (or released none) and must not register.
      if (verdict.allowed && tokenEstimate > 0) {
        const estimate = tokenEstimate;
        reply.raw.once('close', () => rl.releaseEstimate(subject, estimate));
      }
    }
  });

  // 1. Health check (Enriched with Circuit Breaker status)
  app.get('/health', async () => {
    const cbSummary = registry.getCircuitBreakerManager().getSummary();
    // Degraded reads the CAPABILITY fold (ADR-0004 §4), not the worst-state
    // fold: one cooling credential of a five-key chain must not mark the
    // whole gateway degraded while every model still serves.
    const anyOut = registry.getAllModels().some((m) => registry.modelHealthView(m) === 'unavailable');
    const isDegraded = anyOut;
    return {
      status: isDegraded ? (cbSummary.healthy === 0 ? 'outage' : 'degraded') : 'ok',
      version: APP_VERSION,
      timestamp: new Date().toISOString(),
      modelsRegistered: registry.getAllModels().length,
      circuitBreakers: {
        total: cbSummary.total,
        healthy: cbSummary.healthy,
        tripped: cbSummary.tripped,
        halfOpen: cbSummary.halfOpen,
      },
    };
  });

  // 1B. Circuit Breakers Inspection Endpoint
  app.get('/api/admin/health/circuit-breakers', async () => {
    const cbManager = registry.getCircuitBreakerManager();
    return {
      ...cbManager.getSummary(),
      modelCredentials: cbManager.getModelCredentialSummary(),
      rules: cbManager.getRulesStatus(),
    };
  });

  // Display identity for a rate-limit subject: outbound credential subjects
  // (`credential:<provider>:<prefix>` / `…#<modelId>`) join the provider's LIVE
  // credential chain at read time — the same `boundCredentialOf` join failure
  // events use — so a rename shows on the next read without rewriting history.
  // Inbound `apikey:<id>` subjects fill `apiKeyName` from the active auth keys
  // (an event's recorded client name wins when present).
  type CredentialDisplayProjection = {
    credentialLabel?: string;
    credentialMaskedKey?: string;
    credentialMachineLogin?: boolean;
    apiKeyName?: string;
  };
  const withCredentialDisplay = <T extends { subject: string; apiKeyName?: string }>(
    row: T
  ): T & CredentialDisplayProjection => {
    const parsed = parseCredentialSubject(row.subject);
    if (parsed) {
      const cred = boundCredentialOf(registry.getCredentialChain(parsed.provider), parsed.keyHashPrefix);
      return {
        ...row,
        ...(cred.label ? { credentialLabel: cred.label } : {}),
        ...(cred.maskedKey ? { credentialMaskedKey: cred.maskedKey } : {}),
        ...(cred.machineLogin ? { credentialMachineLogin: true } : {}),
      };
    }
    if (row.subject.startsWith('apikey:')) {
      const id = row.subject.slice('apikey:'.length);
      const name = row.apiKeyName || resolveActiveAuthConfig().activeKeys.find((k) => k.id === id)?.name;
      if (name) return { ...row, apiKeyName: name };
    }
    return row as T & CredentialDisplayProjection;
  };

  // 1B'. Rate-Limiter Snapshot — every active window with its live sum, so an
  // operator can verify a cap is active (and see headroom) without reading
  // code. Subjects carry only key ids / sha256 prefixes (display-safe
  // identities), never key material; outbound credential rows carry the live
  // label/masked-key projection for the console.
  app.get('/api/admin/ratelimit', async () => {
    return { status: 'ok', windows: getRateLimiter().snapshot().map(withCredentialDisplay) };
  });

  // 1B''. Rate-Limiter Event Log — every triggered cap from both directions
  // (inbound deny/grace, outbound skip/force/shape), newest first, coalesced
  // repeats, bounded ring. Same display-safe identities as the snapshot; the
  // ledger survives restarts via its SQLite mirror (rateLimit.persist), like
  // the window checkpoints.
  app.get('/api/admin/ratelimit/events', async () => {
    return { status: 'ok', events: getRateLimitEventLog().list().map(withCredentialDisplay) };
  });

  // 1B'''. Wipe the event ledger — ring AND its durable mirror (history
  // cleanup only: windows, active rules and breaker state are untouched).
  // Same contract as POST /api/admin/logs/clear.
  app.post('/api/admin/ratelimit/events/clear', async () => {
    getRateLimitEventLog().clear();
    return { status: 'ok', cleared: true };
  });

  // 1B⁗'. Reset the live window(s) of ONE subject — administrative escape
  // hatch: clears the sliding-window history so a stuck budget reopens
  // immediately. Scoped per subject (optionally one rule label "1m/requests")
  // BY DESIGN — no global wipe, since a one-button "reset everything" would
  // void inbound key budgets. Active rules are untouched; the next checkpoint
  // GCs the cleared rows from the durable store.
  app.post('/api/admin/ratelimit/windows/reset', async (req, reply) => {
    const body = (req.body || {}) as { subject?: string; rule?: string };
    const query = req.query as { subject?: string; rule?: string };
    const subject = (body.subject || query.subject || '').trim();
    const rule = (body.rule || query.rule || '').trim() || undefined;
    if (!subject) {
      return reply.status(400).send({
        status: 'error',
        message: "subject is required (e.g. 'apikey:<id>' or 'credential:<provider>:<prefix>')",
      });
    }
    const reset = getRateLimiter().resetWindows(subject, rule);
    if (reset === 0) {
      return reply
        .status(404)
        .send({ status: 'error', message: `no tracked window for subject '${subject}'${rule ? ` rule '${rule}'` : ''}` });
    }
    req.log.info({ subject, rule, reset }, 'rate-limit windows reset by admin');
    return { status: 'ok', subject, ...(rule ? { rule } : {}), reset };
  });

  // 1B⁗. Failure-event ledger — every failed upstream MODEL CALL (serving
  // pool attempts + routing judge wire calls), newest first, coalesced repeats,
  // bounded ring + traces.db mirror (survives restarts). Optional equality
  // filters narrow server-side; display-only plane, never gates routing.
  app.get('/api/admin/failure-events', async (req) => {
    const query = req.query as {
      model?: string;
      provider?: string;
      keyHashPrefix?: string;
      errorClass?: string;
      role?: string;
      limit?: string;
    };
    const limit = query.limit !== undefined ? Math.min(Math.max(parseInt(query.limit, 10) || 200, 0), 500) : 200;
    const events = getFailureEventLog().list({
      model: query.model || undefined,
      provider: query.provider || undefined,
      keyHashPrefix: query.keyHashPrefix || undefined,
      errorClass: query.errorClass || undefined,
      role: query.role || undefined,
      limit,
    }).map((e) => {
      // Display identity joins the same way session rows do: ledger rows persist
      // only the display-safe `keyHashPrefix` (ADR-0006), while the operator's
      // label and the machine-login marker come from the provider's LIVE chain
      // at read time — a rename shows immediately without rewriting history.
      // A prefix no longer in that chain keeps no label (the console falls back
      // to `#prefix`).
      const cred = boundCredentialOf(registry.getCredentialChain(e.provider), e.keyHashPrefix);
      return {
        ...e,
        ...(cred.label ? { credentialLabel: cred.label } : {}),
        ...(cred.maskedKey ? { credentialMaskedKey: cred.maskedKey } : {}),
        ...(cred.machineLogin ? { credentialMachineLogin: true } : {}),
      };
    });
    return { status: 'ok', events };
  });

  // Wipe the failure ledger — ring AND its durable mirror (history cleanup
  // only; breaker state, rules and windows untouched). Same contract as
  // POST /api/admin/ratelimit/events/clear.
  app.post('/api/admin/failure-events/clear', async () => {
    getFailureEventLog().clear();
    return { status: 'ok', cleared: true };
  });

  // Delete ONE failure event by id — ring row + durable mirror row go
  // together (a coalesced ×N observation is one row and dies whole). Same
  // response contract as DELETE /api/admin/route-entries/:hash.
  app.delete('/api/admin/failure-events/:id', async (req) => {
    const { id } = req.params as { id: string };
    const removed = getFailureEventLog().remove(id);
    return { status: 'ok', removed };
  });

  // Harness domain (ADR-0015) — source registry, host catalog, inventory, market browse/detail,
  // and install + remove writers.
  registerHarnessRoutes(app);
  registerTranslationRoutes(app);
  registerProjectRoutes(app);

  // Read-only input aliases for historical breaker trip-scope tokens.
  const normalizeTripScopeInput = (raw: string | undefined): string | undefined =>
    raw === 'pair' ? 'model_credential' : raw === 'credential' ? 'provider_credential' : raw;

  // 1C. Reset Tripped Circuit Breakers (Admin recovery after quota top-up)
  // optional `scope` (default 'model'):
  //   model               -> every tuple breaker of the model (modelId); no model = reset everything
  //   provider_credential -> every tuple breaker of one provider credential (keyHash prefix)
  //   model_credential    -> one (model, credential) tuple breaker
  //   provider            -> every tuple breaker of every model of the provider
  // Historical read-only aliases: 'pair' -> 'model_credential', 'credential' -> 'provider_credential'.
  // Resetting a credential never lifts its SUSPECT flag — that is administrative
  // state and needs 1E (or a console reconnect / Push).
  app.post('/api/admin/health/circuit-breakers/reset', async (req, reply) => {
    const query = req.query as { model?: string; credential?: string; provider?: string; scope?: string };
    const body = (req.body || {}) as { model?: string; credential?: string; provider?: string; scope?: string };
    const targetModel = query?.model || body?.model;
    const credential = query?.credential || body?.credential;
    const provider = query?.provider || body?.provider;
    // No model AND no credential = BULK reset (every tuple breaker);
    // with no target there is no scope to validate — everything resets.
    const scopeRaw: string | undefined =
      body?.scope || query?.scope || (targetModel || credential || provider ? 'model' : undefined);
    const scopeNorm = normalizeTripScopeInput(scopeRaw);
    const cbManager = registry.getCircuitBreakerManager();

    if (
      scopeNorm !== undefined &&
      scopeNorm !== 'model' &&
      scopeNorm !== 'provider_credential' &&
      scopeNorm !== 'model_credential' &&
      scopeNorm !== 'provider'
    ) {
      return reply.status(400).send({
        status: 'error',
        message: `Unknown scope '${scopeRaw}' (expected 'model', 'model_credential', 'provider_credential' or 'provider')`,
      });
    }
    if (scopeNorm === 'provider_credential' && !credential) {
      return reply.status(400).send({
        status: 'error',
        message: `scope 'provider_credential' requires a credential (keyHash prefix)`,
      });
    }
    if (scopeNorm === 'model_credential' && (!targetModel || !credential)) {
      return reply.status(400).send({
        status: 'error',
        message: "scope 'model_credential' requires a model and a credential",
      });
    }
    if (scopeNorm === 'provider' && !provider) {
      return reply.status(400).send({ status: 'error', message: "scope 'provider' requires a provider id" });
    }

    // No scope (no target) = bulk reset of every tuple breaker.
    if (scopeNorm === undefined) {
      const result = cbManager.reset();
      return { status: 'ok', scope: 'all' as const, ...result };
    }

    const scope = scopeNorm as TripScope;
    const result = cbManager.resetByScope(scope, {
      modelId: targetModel,
      keyHashPrefix: credential,
      providerId: provider ?? (targetModel ? registry.getModel(targetModel)?.provider : undefined),
    });
    if (result.resetCount === 0) {
      return reply.status(404).send({
        status: 'error',
        scope,
        model: targetModel,
        credential,
        provider,
        ...result,
      });
    }
    return { status: 'ok', scope, model: targetModel, credential, provider, ...result };
  });

  // 1D. Manually trip a circuit breaker (admin takes a model, one credential,
  // one (model, credential) tuple, or a whole provider out of rotation from the
  // console). Body {model, reason?, cooldownMs?} defaults to scope 'model'.
  app.post('/api/admin/health/circuit-breakers/trip', async (req, reply) => {
    const query = req.query as { model?: string; credential?: string; provider?: string; scope?: string };
    const body = (req.body || {}) as {
      model?: string;
      reason?: string;
      cooldownMs?: number;
      scope?: string;
      credential?: string;
      provider?: string;
    };
    const targetModel = query?.model || body?.model;
    const credential = query?.credential || body?.credential;
    const provider = query?.provider || body?.provider;
    const scopeRaw = body?.scope || query?.scope || 'model';
    const scopeNorm = normalizeTripScopeInput(scopeRaw) ?? scopeRaw;
    const cbManager = registry.getCircuitBreakerManager();

    if (
      scopeNorm !== 'model' &&
      scopeNorm !== 'provider_credential' &&
      scopeNorm !== 'model_credential' &&
      scopeNorm !== 'provider'
    ) {
      return reply.status(400).send({
        status: 'error',
        message: `Unknown scope '${scopeRaw}' (expected 'model', 'model_credential', 'provider_credential' or 'provider')`,
      });
    }
    if (scopeNorm === 'model' && !targetModel) {
      return reply.status(400).send({ status: 'error', message: 'Model id is required (?model= or body.model)' });
    }
    if ((scopeNorm === 'provider_credential' || scopeNorm === 'model_credential') && !credential) {
      return reply.status(400).send({
        status: 'error',
        message: `scope '${scopeNorm}' requires a credential (keyHash prefix)`,
      });
    }
    if (scopeNorm === 'model_credential' && !targetModel) {
      return reply.status(400).send({ status: 'error', message: "scope 'model_credential' requires a model" });
    }
    if (scopeNorm === 'provider' && !provider) {
      return reply.status(400).send({ status: 'error', message: "scope 'provider' requires a provider id" });
    }

    const scope = scopeNorm as TripScope;
    const providerId = provider ?? (targetModel ? registry.getModel(targetModel)?.provider : undefined);
    // Validate existence before the manager creates any tuple: a manual trip
    // on an unknown model/provider must not create a ghost breaker tuple.
    if ((scope === 'model' || scope === 'model_credential') &&
        (!targetModel || registry.getModel(targetModel) === undefined)) {
      return reply.status(400).send({
        status: 'error',
        scope,
        model: targetModel,
        credential,
        provider,
        affected: 0,
        message: `Model '${targetModel ?? ''}' not found.`,
      });
    }
    const providerKnown = (id: string | undefined): boolean =>
      id !== undefined && (
        registry.getAllModels().some((m) => m.provider === id) ||
        registry.getCredentialChain(id) !== undefined ||
        registry.getProviderConfig(id) !== undefined
      );
    if ((scope === 'provider' || scope === 'provider_credential') &&
        provider !== undefined && !providerKnown(provider)) {
      return reply.status(400).send({
        status: 'error',
        scope,
        model: targetModel,
        credential,
        provider,
        affected: 0,
        message: `Provider '${provider}' not found.`,
      });
    }
    // A manual trip is a temporary takedown with a cooldown; it NEVER marks
    // SUSPECT (that is the administrative state an auth failure earns).
    const result = cbManager.tripByScope(
      scope,
      {
        modelId: targetModel,
        keyHashPrefix: credential,
        providerId,
        // Model/provider-scope takedowns span the FULL credential chain —
        // without it a healthy chained model with no prior failures would trip
        // only the sentinel tuple and keep serving on every chain credential.
        // Chains are provider-level, so one lookup covers every model.
        chainPrefixes:
          (scope === 'model' || scope === 'provider') && providerId
            ? registry.getCredentialChain(providerId)?.map((c) => c.keyHashPrefix)
            : undefined,
      },
      { reason: body.reason, cooldownMs: typeof body.cooldownMs === 'number' ? body.cooldownMs : undefined }
    );
    if (result.affected === 0) {
      return reply
        .status(400)
        .send({ status: 'error', scope, model: targetModel, credential, provider, affected: result.affected, message: result.message });
    }
    return { status: 'ok', scope, model: targetModel, credential, provider, ...result };
  });

  // 1E. Clear an credential's SUSPECT flag. The flag is set
  // by a confirmed-bad credential and never decays on its own; the console's
  // reconnect/Push paths clear it implicitly, this is the explicit admin door.
  app.post('/api/admin/health/suspect-credentials/clear', async (req, reply) => {
    const query = req.query as { provider?: string; credential?: string };
    const body = (req.body || {}) as { provider?: string; credential?: string };
    const providerId = body.provider || query.provider;
    const credential = body.credential || query.credential;
    if (!providerId || !credential) {
      return reply
        .status(400)
        .send({ status: 'error', message: 'Both provider and credential (keyHash prefix) are required' });
    }
    const cleared = registry.getCircuitBreakerManager().getCredentialStateStore().clear(providerId, credential);
    return { status: 'ok', provider: providerId, credential, cleared };
  });

  // 2. Model catalog — TWO shapes over the SAME filtered data:
  //
  // GET /v1/models — OpenAI-compatible models.list ({object:'list',
  // data:[{id, object, created, owned_by, metadata}]}): the surface generic
  // OpenAI SDKs and chat clients hard-code. Row ids are the gateway-visible
  // modelRef vocabulary (registered id / variant sibling id / auto* alias /
  // combo id); the full models.dev capability block (plus the namespaced
  // `ocr` routing plugins) rides under each row's `metadata`.
  //
  // GET /v1/catalog.json — models.dev-shaped provider map (aligned with
  // https://models.dev/api.json): body keyed by provider id, each
  // provider carrying `models` as a model-id keyed map of capability blocks
  // (snake_case: reasoning/tool_call/modalities/limit/cost/reasoning_options).
  // Consumers that want provider-grouped capability data (opencode-style
  // clients) read this instead. OCR routing plugins (kind/tier/selection/
  // members/parent/variant) live under each model's `ocr` key:
  //  - concrete models: registration facts overlaid on the catalog fallback
  //    (limits, modalities/attachment, tool/structured/temperature, reasoning
  //    ladder, pricing) through the shared registration block;
  //  - virtual refs (auto*/combos): the member envelope — tier aliases and
  //    `auto` publish their DECLARED rung window (ADR-0041), combos the safe-min
  //    limits; union media/tool/structured-output flags, conservative
  //    temperature, leader cost/name, full effort ladder (the gateway clamps
  //    per request and reports truth via X-OCR-Thinking-*).
  app.get('/v1/models', async (req) => {
    const policy = getModelAccessPolicy((req as any).authInfo?.keyConfig);
    const providers = await catalogProviders(policy);
    const data = Object.entries(providers).flatMap(([pid, p]) =>
      Object.entries(p.models as Record<string, any>).map(([mid, block]) => {
        const ocr = block.ocr as any;
        // Addressable id: virtual aliases/combos are the map key; concrete
        // models use the registered id (`ocr.model`); variants reconstruct
        // the registered sibling id (`parent` + `-variant`).
        const id = ocr?.kind === 'auto' || ocr?.kind === 'tier' || ocr?.kind === 'combo'
          ? mid
          : ocr?.parent && ocr?.variant
            ? `${ocr.parent}-${ocr.variant.id}`
            : (ocr?.model ?? mid);
        return {
          id,
          object: 'model',
          created: 1700000000,
          owned_by: pid,
          metadata: block,
        };
      })
    );
    return { object: 'list', data };
  });

  app.get('/v1/catalog.json', async (req) =>
    catalogProviders(getModelAccessPolicy((req as any).authInfo?.keyConfig))
  );

  const catalogProviders = async (policy: ReturnType<typeof getModelAccessPolicy>) => {
    const listCatalog = async () => (await import('./opencode/catalog/repository.js')).catalogRepository.list();
    // One snapshot per request: each list() call rereads config.yaml from disk,
    // so the anonymous /v1/models + /v1/catalog.json surfaces must not call it
    // per-consumer. The snapshot also keeps every consumer within a request on
    // the same catalog generation.
    const catalogOnce = await listCatalog();
    const listCatalogOnce = async () => catalogOnce;

    // ── Virtual provider ('omnicell-router'): auto*/combos/variants ──
    const virtualModel = async (envPromise: Promise<VirtualEnvelope>, ocr: Record<string, unknown>) => {
      const env = await envPromise;
      return {
        ...(env.memberCount > 0 ? { memberCount: env.memberCount } : {}),
        ...virtualModelsDevBlock(env),
        ocr: { ...ocr, ...(env.memberCount > 0 ? { memberCount: env.memberCount } : {}) },
      };
    };
    const [autoM, liteM, plusM, proM, ultraM] = await Promise.all(
      ['auto', 'lite', 'plus', 'pro', 'ultra'].map((alias) =>
        virtualModel(tierAliasEnvelope(registry, listCatalogOnce, alias, policy), {
          kind: alias === 'auto' ? 'auto' : 'tier',
          ...(alias !== 'auto' ? { tier: alias } : {}),
        })
      )
    );
    const virtualModels: Record<string, unknown> = {
      auto: { id: 'auto', description: 'Intelligent multi-tier cascading auto-router (Recommended Default)', ...autoM },
      lite: { id: 'lite', description: 'Force Lite & low-cost layer (~$0.2/M)', ...liteM },
      plus: { id: 'plus', description: 'Force Plus workhorse layer (~$3-$15/M)', ...plusM },
      pro: { id: 'pro', description: 'Force Pro thinking-effort specialist tier (~$3-$8/M)', ...proM },
      ultra: { id: 'ultra', description: 'Force Ultra frontier-tier layer (~$60+/M)', ...ultraM },
    };
    for (const c of registry.getCombos()) {
      // A combo whose members resolve to nothing is NOT advertised: the
      // routing path fail-fasts it loudly (orchestrator), so listing it here
      // would hand clients an id they can pick but never route — the exact
      // drift the fail-fast exists to prevent. Disabled combos are hidden by
      // the same symmetry. A later provider-def sync re-registers members and
      // the id reappears (refreshDirectPool reconciles without a restart).
      if (registry.resolveCombo(c.id).length === 0) continue;
      virtualModels[c.id] = {
        id: c.id,
        description: `Custom model combo (${c.models.length} members, ${normalizeSelectionStrategy(c.selection)} selection)`,
        ...(await virtualModel(comboEnvelope(registry, listCatalogOnce, c, policy), {
          kind: 'combo',
          selection: normalizeSelectionStrategy(c.selection),
          members: c.models.map((raw) => (typeof raw === 'string' ? raw : raw?.id)).filter(Boolean),
        })),
      };
    }

    // Provider map insertion order is the display order (JSON object keys are
    // ordered): the VIRTUAL provider first — its models are auto alias →
    // tier aliases (ladder order) → combos — then concrete providers in
    // registry order, variants appended after their provider's base models.
    const providers: Record<string, any> = {
      'omnicell-router': {
        id: 'omnicell-router',
        name: 'OmniCellRouter',
        models: virtualModels,
      },
    };

    // ── Concrete providers: catalog passthrough, registry fallback ──
    const allModels = registry.getAllModels();
    // Keyed by the LOOKUP id (the registered `${provider}/${upstream}` form),
    // never by the record's own `id`: a prefixed provider's catalog record keeps
    // the bare upstream key, so `[c.id, c]` missed EVERY prefixed provider and
    // silently dropped its attachment/modalities/limit/tool_call from the
    // public capability surface (only the registry fallback block survived).
    const catById = (await findMemberCatalogRecords(allModels.map((m) => m.id), listCatalogOnce)).byId;
    const CATALOG_PROVIDER_NAME = new Map(catalogOnce.map((p) => [p.id, p.name]));
    const ensureProvider = (id: string) =>
      (providers[id] ??= { id, ...(CATALOG_PROVIDER_NAME.get(id) ? { name: CATALOG_PROVIDER_NAME.get(id) } : {}), models: {} });
    for (const m of allModels) {
      const provider = ensureProvider(m.provider);
      const cat = catById.get(m.id);
      // A federated upstream whose provider id collides with the virtual
      // provider namespace (a `omnicell-router` def pointing at ANOTHER
      // instance) can register upstreamModel === 'auto'/'lite'/... — writing
      // that key would clobber the virtual alias block and erase the gateway's
      // own cascade entry. The two are different models: key the concrete row
      // by its globally-unique registered id instead, which is also its
      // addressable id (ocr.model), so both entries coexist.
      const key = provider.models[m.upstreamModel] === undefined ? m.upstreamModel : m.id;
      provider.models[key] = {
        id: key,
        // Registration facts are live truth; the catalog row is the fallback.
        // The SAME projection feeds concrete and variant rows (no second
        // capability matrix drifting from `/v1/models`' siblings).
        ...registrationModelsDevBlock(m, cat),
        ocr: { tier: m.tier, model: m.id },
      };
    }

    // Variant siblings live under their base model's provider as separate
    // model entries (`<upstream>-<variant>` keys): the variant id pins the
    // effort, so the block declares reasoning:false with the single pinned tier.
    for (const { base, variant } of registry.getVariantExposures()) {
      const upstreamBase = base.id.includes('/') ? base.id.split('/').slice(1).join('/') : base.id;
      const provider = ensureProvider(base.provider);
      const cat = catById.get(base.id);
      // Same anti-clobber rule as the concrete loop: if the natural
      // `<upstream>-<variant>` key is taken (virtual alias / sibling model),
      // fall back to the globally-unique registered sibling id.
      const vKey =
        provider.models[`${upstreamBase}-${variant.id}`] === undefined
          ? `${upstreamBase}-${variant.id}`
          : `${base.id}-${variant.id}`;
      provider.models[vKey] = {
        id: vKey,
        ...registrationModelsDevBlock(base, cat),
        reasoning: false,
        reasoning_options: [{ type: 'effort', values: [variant.reasoningEffort] }],
        ocr: {
          tier: base.tier,
          kind: 'variant',
          parent: base.id,
          variant: { id: variant.id, reasoningEffort: variant.reasoningEffort },
        },
      };
    }

    if (policy) {
      // Same verdicts as before, applied per model entry; providers whose
      // entire model map filters out are dropped (a provider key with an
      // empty models map would be a dead catalog entry).
      const allowedModel = (m: any): boolean => {
        const tiers = registry.tiersOf(m);
        return tiers.length > 0
          ? isModelAllowedInTiers(m.id, policy, tiers)
          : isModelAllowed(m.id, policy, m.tier);
      };
      const tierAllowed = (t: string) =>
        allModels.some((m) => {
          const tiers = registry.tiersOf(m);
          return (tiers.length > 0 ? tiers.includes(t as any) : m.tier === t) && allowedModel(m);
        });
      const verdict = (id: string, ocr: any): boolean => {
        if (ocr?.parent) {
          const parentModel = registry.getModel(ocr.parent);
          return parentModel ? allowedModel(parentModel) : isModelAllowed(ocr.parent, policy, ocr?.tier);
        }
        if (ocr?.kind === 'combo') {
          return registry.resolveCombo(id).every((mem: any) => allowedModel(mem));
        }
        if (ocr?.kind === 'auto' || ocr?.kind === 'tier') {
          // Virtual auto* entries honor runtime viability: bare `auto` needs an
          // allowed model in ANY tier, tier aliases in their tier — in BOTH modes.
          return isAutoEntryUsable(id, policy, tierAllowed);
        }
        // Concrete entry — the model key is the upstream name; the policy
        // vocabulary is the full registered id (ocr.model).
        const concreteId = ocr?.model ?? id;
        const concreteModel = registry.getModel(concreteId);
        return concreteModel ? allowedModel(concreteModel) : isModelAllowed(concreteId, policy, ocr?.tier);
      };
      for (const pid of Object.keys(providers)) {
        const models = providers[pid].models as Record<string, any>;
        for (const mid of Object.keys(models)) {
          if (!verdict(mid, models[mid].ocr)) delete models[mid];
        }
        if (Object.keys(models).length === 0) delete providers[pid];
      }
    }

    return providers;
  };

  // 2B. Single model lookup (OpenAI standard)
  //
  // TWO routes, one handler: the gateway-visible id vocabulary contains a `/`
  // (`${provider}/${upstream}` — e.g. `qoder-cn/dmodel`), which find-my-way's
  // `:model` param does NOT capture (it stops at the segment boundary), so a
  // concrete model validated by the id its own listing handed out used to fall
  // through to the router's bare 404 — not even this handler's error shape. The
  // wildcard covers those; a single-segment id still takes the cheaper param
  // route.
  const singleModel = async (req: any, reply: any) => {
    const model = String((req.params as any)['*'] ?? (req.params as any).model ?? '').replace(/^\/+/, '');
    const policy = getModelAccessPolicy((req as any).authInfo?.keyConfig);
    const all = registry.getAllModels();
    const specific = all.find(m => m.id === model);
    // Variant sibling / `#variant` ids resolve to their base model — the same
    // resolution the request path applies, so a client validating a variant
    // id it got from the list (or typed) keeps working.
    const variantRef = specific ? null : registry.resolveVariantRef(model);
    const isVirtual = ['auto', 'lite', 'plus', 'pro', 'ultra'].includes(model);
    const comboConfig = registry.isCombo(model) && !registry.isComboDisabled(model)
      ? registry.getCombos().find((c) => c.id === model)
      : undefined;
    // A combo whose members resolve to nothing is not routable — never invent a
    // `200` for an id `/v1/models` deliberately omits.
    const liveCombo = !!comboConfig && registry.resolveCombo(model).length > 0;
    const found = specific || variantRef || isVirtual || liveCombo;

    if (!found) {
      return reply.status(404).send({
        error: { message: `Model '${model}' not found`, type: 'invalid_request_error' },
      });
    }

    // Restricted key: hide denied models behind the same 404 — existence is
    // not leaked to keys the model is not visible to. Variant ids inherit
    // their base model's verdict; combos pass only when EVERY member does;
    // virtual auto* ids honor the same runtime viability as the listing.
    if (policy) {
      const allowedModel = (m: any): boolean => {
        const tiers = registry.tiersOf(m);
        return tiers.length > 0
          ? isModelAllowedInTiers(m.id, policy, tiers)
          : isModelAllowed(m.id, policy, m.tier);
      };
      const tierAllowed = (t: string) =>
        all.some((m) => {
          const tiers = registry.tiersOf(m);
          return (tiers.length > 0 ? tiers.includes(t as any) : m.tier === t) && allowedModel(m);
        });
      const allowed = liveCombo
        ? registry.resolveCombo(model).every((mem) => allowedModel(mem))
        : variantRef
          ? allowedModel(variantRef.base)
          : isVirtual
            ? isAutoEntryUsable(model, policy, tierAllowed)
            : specific
              ? allowedModel(specific)
              : isModelAllowed(model, policy);
      if (!allowed) {
        return reply.status(404).send({
          error: { message: `Model '${model}' not found`, type: 'invalid_request_error' },
        });
      }
    }

    // The single-model answer carries the same capability block the list
    // exposes (concrete / variant / virtual alias / combo). One catalog
    // snapshot per request keeps every shape on the same generation.
    const { catalogRepository } = await import('./opencode/catalog/repository.js');
    const catalogOnce = await catalogRepository.list();
    const listCatalogOnce = async () => catalogOnce;
    let metadata: Record<string, unknown>;
    if (variantRef) {
      const { byId } = await findMemberCatalogRecords([variantRef.base.id], listCatalogOnce);
      metadata = {
        ...registrationModelsDevBlock(variantRef.base, byId.get(variantRef.base.id)),
        reasoning: false,
        reasoning_options: [{ type: 'effort', values: [variantRef.variant.reasoningEffort] }],
        parent: variantRef.base.id,
        variant: { id: variantRef.variant.id, reasoningEffort: variantRef.variant.reasoningEffort },
      };
    } else if (specific) {
      const { byId } = await findMemberCatalogRecords([specific.id], listCatalogOnce);
      metadata = { ...registrationModelsDevBlock(specific, byId.get(specific.id)) };
    } else if (isVirtual) {
      const env = await tierAliasEnvelope(registry, listCatalogOnce, model, policy);
      metadata = {
        ...(env.memberCount > 0 ? { memberCount: env.memberCount } : {}),
        ...virtualModelsDevBlock(env),
      };
    } else {
      const env = await comboEnvelope(registry, listCatalogOnce, comboConfig!, policy);
      metadata = {
        ...(env.memberCount > 0 ? { memberCount: env.memberCount } : {}),
        ...virtualModelsDevBlock(env),
      };
    }

    return {
      id: model,
      object: 'model',
      created: 1700000000,
      owned_by: specific ? specific.provider : variantRef ? variantRef.base.provider : 'omnicell-router',
      metadata,
    };
  };
  app.get('/v1/models/:model', singleModel);
  app.get('/v1/models/*', singleModel);

  // 3. FinOps Economics & Analytics Dashboard
  app.get('/api/admin/metrics', async () => {
    return orchestrator.getTracker().getStats();
  });

  // Reset metrics
  app.post('/api/admin/metrics/reset', async () => {
    orchestrator.getTracker().reset();
    return { status: 'ok', message: 'Metrics reset successfully' };
  });

  // 3C. Active Conversation Sessions Inspection (optional limit/offset pagination)
  app.get('/api/admin/sessions', async (req) => {
    const query = req.query as {
      limit?: string;
      offset?: string;
      q?: string;
      apiKey?: string;
      client?: string;
      tier?: string;
      hideInternal?: string;
      hideOneShot?: string;
      hideSubagents?: string;
      hasChildren?: string;
      activeAfter?: string;
      /** Summary mode: return a lightweight projection of EVERY filtered session
       *  (no pagination) for the console chronology rail. The rail needs the full
       *  filtered set to compute a session's page index, so this branch skips the
       *  limit/offset slice and emits only the fields the rail renders. */
      summary?: string;
    };
    const limit = query.limit !== undefined ? parseInt(query.limit, 10) : undefined;
    const offset = query.offset ? parseInt(query.offset, 10) : 0;
    // Duplicate params (?q=a&?q=b / ?apiKey=a&apiKey=b) parse to an ARRAY
    // (Fastify 5 behavior, verified) — take the first string instead of
    // crashing on .trim(); mirrors the capture sessions route guard.
    const firstStr = (v: unknown): string =>
      typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : '';
    const q = firstStr(query.q).trim().toLowerCase();
    // Per-application selector (same semantics as the capture sessions route):
    // exact client API-key id OR case-insensitive name substring.
    const ak = firstStr(query.apiKey).trim();
    // Client-family selector: membership in the session's distinct family set
    // (machine ids from utils/client-families.ts). The UA that produced the
    // family is forgeable and display-only, so filtering happens on the derived
    // family, never on a raw UA string.
    const client = firstStr(query.client).trim().toLowerCase();
    // Tier selector: exact `maxTier` (lite|plus|pro|ultra) — the session's
    // ratchet ceiling, identical on live and reconstructed rows.
    const tier = firstStr(query.tier).trim().toLowerCase();
    // Internal (gateway-loopback) rows: hidden unless the caller asks for
    // them. Filtered BEFORE pagination so `total` stays truthful.
    const hideInternal = firstStr(query.hideInternal) !== '0';
    // Single-exchange rows: hidden only when asked. These are genuine
    // one-shot conversations (a CLI exchanging exactly one turn); helper calls
    // (title / step summary / classification) never reach this path because
    // utility admission is stateless and mints no session. Subagent branches
    // are exempt — hiding a one-turn child would tear the parent's tree.
    // Off by default here so the API keeps reporting every session it has;
    // the console sends `hideOneShot=1` (its own default). Filtered BEFORE
    // pagination so `total` stays truthful.
    const hideOneShot = firstStr(query.hideOneShot) === '1';
    // Root-only view: drop subagent branches, not their parent. Useful when
    // the operator is scanning conversations rather than one agent run.
    const hideSubagents = firstStr(query.hideSubagents) === '1';
    // Subagent-tree view: keep sessions that own at least one subagent branch
    // together with their whole descendant branch, so a qualifying parent and
    // every cascaded child stay visible as an intact tree (same cascade
    // contract as search and delete). Ownership is computed over the whole
    // session set before any other filter so the answer to "does this session
    // have children?" never depends on which sibling rows happen to survive
    // the current view.
    const hasChildren = firstStr(query.hasChildren) === '1';
    // Recency window (console date chips): an epoch-ms cutoff so only sessions
    // active at or after it are listed. Filtered BEFORE pagination so `total`
    // stays truthful; absent/invalid values mean "every session".
    const activeAfterMs = Number.parseInt(firstStr(query.activeAfter), 10);
    const activeAfter = Number.isFinite(activeAfterMs) ? activeAfterMs : 0;
    // Summary mode (chronology rail): projected fields only, no slice. See above.
    const summary = firstStr(query.summary) === '1';

    const traceTracker = orchestrator.getTraceTracker();
    // Live sessions (entity + traces) and sessions that exist only in the
    // persisted trace store (e.g. after a gateway restart) are reconstructed
    // so console history survives. Live wins on id collision. Both paths
    // project into the same SessionRow contract (session-row.ts), so a row
    // never carries the live routing state (pin/ratchet).
    const registry = orchestrator.getRegistry();
    const live = (orchestrator.getSessionManager()?.getAllSessions() || []).map((s): SessionRow => {
      const sessTraces = traceTracker.getTracesBySession(s.id);
      const keyList = distinctTraceKeys(sessTraces);
      const uaList = distinctTraceUserAgents(sessTraces);
      const famList = clientFamiliesOf(distinctTraceClientFingerprints(sessTraces));
      const refList = distinctTraceClientRefs(sessTraces);
      const projected = projectSessionEntity(s);
      // Merge persisted trace sessionTree facts onto live rows too: after a
      // restart, if a resumed child turn attaches without re-sending parent
      // hints, its newly minted live entity must not erase the parent link or
      // subagent role recorded on earlier traces.
      const traceTree = mergedSessionTree(sessTraces);
      const treeBackfill = traceTree
        ? {
            ...(projected.parentSessionId ? {} : traceTree.parentSessionId ? { parentSessionId: traceTree.parentSessionId } : {}),
            ...(projected.agentId ? {} : traceTree.agentId ? { agentId: traceTree.agentId } : {}),
            ...(projected.agentRole === 'subagent'
              ? {}
              : traceTree.agentRole === 'subagent' || traceTree.parentSessionId
                ? { agentRole: 'subagent' as const }
                : {}),
            ...(projected.rootSessionId === s.id && traceTree.rootSessionId && traceTree.rootSessionId !== s.id
              ? { rootSessionId: traceTree.rootSessionId }
              : {}),
          }
        : undefined;
      // A placeholder entity can be minted when a subagent links to a parent
      // whose own turns bypassed applyRatchet (explicit model selection). Keep
      // the parent's trace-observed tier/history instead of overwriting them
      // with the placeholder's empty `lite` shell.
      const placeholderBackfill = s.placeholder && sessTraces.length > 0
        ? {
            maxTier: sessTraces.reduce<ExecutionTrace['routing']['targetTier']>(
              (acc, t) => ((TIER_RANK[t.routing.targetTier] ?? 0) > (TIER_RANK[acc] ?? 0) ? t.routing.targetTier : acc),
              'lite',
            ),
            historyTiers: sessTraces.map(t => t.routing.targetTier),
            createdAt: sessTraces[0]?.timestamp ?? projected.createdAt,
            lastActiveAt: sessTraces[sessTraces.length - 1]?.timestamp ?? projected.lastActiveAt,
          }
        : undefined;
      const row: SessionRow = {
        // Whitelisted entity projection (session-row.ts): the entity's
        // pinnedModel/pinnedProvider are routing-internal (ADR-0002) and are
        // deliberately NOT surfaced, so live and trace-reconstructed rows
        // report the same execution view instead of an anchor.
        ...projected,
        ...(treeBackfill ?? {}),
        ...(placeholderBackfill ?? {}),
        // Title: the birth-time entity value wins; a live entity created
        // before the field existed falls back to the same trace derivation the
        // reconstructed rows use, so the two shapes cannot disagree.
        firstUserMessage: s.firstUserMessage ?? sessionTitleOf(sessTraces),
        ...currentModelOf(sessTraces),
        // Same trace-derived turns number as reconstructed rows — the entity
        // requestCount counts every request and would equal traceCount.
        turnCount: promptTurnsOf(sessTraces),
        // derived, never stored, so live and trace-reconstructed rows agree.
        internal: isInternalSessionId(s.id),
        // Application attribution from the session's traces — distinct key set
        // in write order (first element = display anchor).
        apiKeys: keyList.length ? keyList : undefined,
        // Client User-Agents (write order) — console display only (forgeable).
        clients: uaList.length ? uaList : undefined,
        // Client families derived from those UAs (write order) — console
        // filter axis; same derivation as reconstructed rows.
        ...(famList.length ? { clientFamilies: famList } : {}),
        // Client-minted conversation ids (write order) — the alias half of the
        // gateway-id ↔ client-id mapping, derived from traces exactly like the
        // reconstructed rows so both shapes show the same pair.
        clientRefs: refList.length ? refList : undefined,
        // Entry mode is trace-derived for live rows too: the session entity
        // itself does not record how the client addressed its turns.
        entryMode: deriveSessionEntryMode(sessTraces),
        decisionMode: deriveSessionDecisionMode(sessTraces),
        // The entity's birth lookup type is the exact answer (the trace ring can
        // evict the birth trace); the earliest surviving trace is the fallback,
        // so a live row and its post-restart reconstruction still agree.
        idSource: sessionIdSourceOf(sessTraces, s.origin?.lookupType) ?? null,
        ...traceTracker.getSessionAggregates(s.id),
      };
      const bound = boundCredentialOf(
        registry.getCredentialChain(row.currentProvider ?? ''),
        row.boundKeyHashPrefix
      );
      return {
        ...row,
        ...(bound.label ? { boundCredentialLabel: bound.label } : {}),
        ...(bound.maskedKey ? { boundCredentialMaskedKey: bound.maskedKey } : {}),
        ...(bound.machineLogin ? { boundCredentialMachineLogin: true } : {}),
      };
    });
    const liveIds = new Set(live.map(s => s.id));
    const reconstructed = traceTracker
      .getSessionIds()
      .filter(id => !liveIds.has(id) && !isUtilitySessionId(id))
      .map(id => reconstructSessionFromTraces(traceTracker, id));
    // Traces and archives share one admin row per external id.
    const allRows = [...new Map([...live, ...reconstructed].map(row => [row.id, row])).values()];
    // Selector options describe all observed clients, independently of paging
    // and the currently selected filters.
    const clientFamilies = [...new Map(allRows.flatMap(s =>
      (s.clientFamilies ?? []).map(({ id, label }) => [id, { id, label }] as const)
    )).values()];
    const forest = sessionForest(orchestrator);
    for (const row of allRows) {
      if (row.parentSessionId && !forest.parents.has(row.id)) delete row.parentSessionId;
      if (row.rootSessionId && row.rootSessionId !== row.id) {
        const visited = new Set<string>();
        let current = row.id;
        while (forest.parents.has(current) && !visited.has(current)) {
          visited.add(current);
          current = forest.parents.get(current)!;
        }
        row.rootSessionId = current;
      }
    }
    const parentIds = new Set<string>();
    for (const s of allRows) if (s.parentSessionId) parentIds.add(s.parentSessionId);
    // `hasChildren=1` selects whole subagent trees: every owner plus all of
    // its descendants (recursively), never the owner rows alone. A bare leaf
    // branch or a session without children is excluded.
    const branchIds = hasChildren ? forest.branch([...parentIds]) : null;
    // Most recently active first — stable ordering for pagination. Every
    // selector below is applied BEFORE pagination so `total` stays truthful.
    // `apiKey` (ak) selects by membership in the session's distinct key set;
    // `client` selects by membership in its distinct client-family set;
    // `tier` selects the exact maxTier value.
    const eligible = allRows.filter(s => {
      if (hideInternal && (s as { internal?: boolean }).internal) return false;
      // `traceCount` is the row's own request count (session aggregates for
      // live rows, recorded traces for reconstructed ones) — never the
      // entity's `requestCount`, which the whitelist projection drops.
      const isSubagent = s.agentRole === 'subagent' || Boolean(s.parentSessionId);
      // Never hide a 1-request parent that already spawned subagents (e.g. a
      // main turn waiting on parallel Task subagents): hiding it orphans its
      // children in the forest view.
      if (hideOneShot && s.traceCount <= 1 && !isSubagent && !parentIds.has(s.id)) return false;
      if (hideSubagents && isSubagent) return false;
      if (branchIds && !branchIds.has(s.id)) return false;
      // Inverted guard: a row that ever lacks `lastActiveAt` stays visible
      // (undefined >= N is false) rather than being silently filtered out.
      if (activeAfter && !(s.lastActiveAt >= activeAfter)) return false;
      const keys = s.apiKeys ?? [];
      if (ak && !keys.some(k => k.id === ak || k.name.toLowerCase().includes(ak.toLowerCase()))) return false;
      // Client-family membership. An empty selector means "every client".
      if (client && !(s.clientFamilies ?? []).some(f => f.id.toLowerCase() === client)) return false;
      if (tier && String(s.maxTier ?? '').toLowerCase() !== tier) return false;
      return true;
    });
    // `q` filters (case-insensitive substring) across session id, current model
    // AND its provider (both are rendered in that column), first user message,
    // every app name, every client FAMILY (id and label — never the raw UA,
    // which is forgeable), every client-minted conversation id (the alias
    // half of the ADR-0002 §1 pair) and the session's tree facts
    // (`parentSessionId`, `rootSessionId`, `agentId`).
    let filtered: SessionRow[];
    if (!q) {
      filtered = eligible;
    } else {
      const matchesQuery = (s: SessionRow): boolean => {
        const keys = s.apiKeys ?? [];
        return (
          s.id.toLowerCase().includes(q) ||
          String(s.currentModel || '')
            .toLowerCase()
            .includes(q) ||
          String(s.currentProvider || '')
            .toLowerCase()
            .includes(q) ||
          String(s.firstUserMessage || '')
            .toLowerCase()
            .includes(q) ||
          keys.some(k => k.name.toLowerCase().includes(q)) ||
          (s.clientFamilies ?? []).some(
            f => f.id.toLowerCase().includes(q) || f.label.toLowerCase().includes(q)
          ) ||
          (s.clientRefs ?? []).some(r => r.id.toLowerCase().includes(q) || r.kind.toLowerCase().includes(q)) ||
          String(s.parentSessionId || '').toLowerCase().includes(q) ||
          String(s.rootSessionId || '').toLowerCase().includes(q) ||
          String(s.agentId || '').toLowerCase().includes(q)
        );
      };
      const matched = eligible.filter(matchesQuery);
      // Cascade: a hit carries its whole subagent branch, so searching a
      // parent id displays its descendants (recursively, same contract as the
      // delete cascade) instead of leaving them off the result set. Walk the
      // full row set for the links but include only rows that pass the active
      // filters — an explicit hideSubagents/activeAfter still wins.
      const included = forest.branch(matched.map(s => s.id));
      filtered = eligible.filter(s => included.has(s.id));
    }
    const all = filtered.sort((a, b) => b.lastActiveAt - a.lastActiveAt);

    // Summary mode: the chronology rail needs the WHOLE filtered set (sorted the
    // same way as the paged rows) to compute a session's page index, but only a
    // few display fields per row. Skipping the slice and projecting keeps the
    // payload small without duplicating the filter pipeline. `total` matches the
    // paged route's total because it is the same `all` array.
    if (summary) {
      const summaries = all.map(s => ({
        id: s.id,
        createdAt: s.createdAt,
        lastActiveAt: s.lastActiveAt,
        maxTier: s.maxTier,
        internal: (s as { internal?: boolean }).internal ?? false,
        agentRole: s.agentRole ?? null,
        parentSessionId: s.parentSessionId ?? null,
        firstUserMessage: s.firstUserMessage ?? null,
        clientFamilies: (s.clientFamilies ?? []).map(({ id, label }) => ({ id, label })),
      }));
      return { object: 'list', total: all.length, summaries };
    }

    const data = limit === undefined ? all.slice(offset) : all.slice(offset, offset + limit);

    return {
      object: 'list',
      total: all.length,
      clientFamilies,
      ...(limit !== undefined ? { limit } : {}),
      offset,
      data,
    };
  });

  // 3D. Single Session Details Query
  app.get('/api/admin/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const traceTracker = orchestrator.getTraceTracker();
    const session = orchestrator.getSessionManager()?.adminSession(id);
    if (!session) {
      // A session that exists only in the persisted trace history (after a
      // restart, or one whose live entity was never minted): the list route
      // reconstructs it (ADR-0002 §3), so the detail route answers with the
      // same reconstructed row instead of a 404 for a listed session.
      const traces = traceTracker.getTracesBySession(id);
      if (traces.length === 0) {
        return reply.status(404).send({
          error: {
            message: `Session '${id}' not found`,
            type: 'invalid_request_error',
          },
        });
      }
      const row = reconstructSessionFromTraces(traceTracker, id);
      const bound = boundCredentialOf(
        orchestrator.getRegistry().getCredentialChain(row.currentProvider ?? ''),
        row.boundKeyHashPrefix
      );
      return {
        object: 'session',
        ...row,
        ...(bound.label ? { boundCredentialLabel: bound.label } : {}),
        ...(bound.maskedKey ? { boundCredentialMaskedKey: bound.maskedKey } : {}),
        ...(bound.machineLogin ? { boundCredentialMachineLogin: true } : {}),
        traceCount: traces.length,
        recentTraces: traces.slice(-5),
      };
    }

    const traces = traceTracker.getTracesBySession(id);
    const execution = currentModelOf(traces);
    // Same display identity join as the list rows: match the bound prefix
    // against the serving provider's live chain.
    const bound = boundCredentialOf(
      orchestrator.getRegistry().getCredentialChain(execution.currentProvider ?? ''),
      session.boundKeyHashPrefix
    );
    return {
      object: 'session',
      // Same two projections as the list rows (ADR-0002 §3): the routing pin
      // and the client IP stay inside the gateway, and `currentModel` reuses the
      // list's execution-view derivation so the endpoints cannot disagree.
      ...projectSessionEntity(session),
      // Same turns number as the list rows: the entity requestCount counts EVERY
      // request — displayed next to traceCount the two would always be equal.
      turnCount: promptTurnsOf(traces),
      // Same title derivation as the list rows (entity first, birth trace as
      // the fallback) so list and detail cannot disagree.
      firstUserMessage: session.firstUserMessage ?? sessionTitleOf(traces),
      ...execution,
      ...(bound.label ? { boundCredentialLabel: bound.label } : {}),
      ...(bound.maskedKey ? { boundCredentialMaskedKey: bound.maskedKey } : {}),
      ...(bound.machineLogin ? { boundCredentialMachineLogin: true } : {}),
      traceCount: traces.length,
      recentTraces: traces.slice(-5),
    };
  });

  app.get('/api/admin/sessions/:id/deletion-plan', async req => {
    const { ids, revision, conflict } = await checkDeletion(orchestrator, (req.params as { id: string }).id, resolveActiveAuthConfig().activeKeys);
    return { ids, revision, conflict };
  });

  // 3E. Delete / Reset Single Session
  app.delete('/api/admin/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const sessionMgr = orchestrator.getSessionManager();
    const tracker = orchestrator.getTraceTracker();
    // Cascade the whole subagent branch: a child session is a branch of its
    // parent conversation (ADR-0002), not an independent one. Leaving children
    // behind turns each into an orphan root row in the console forest.
    const plan = await checkDeletion(orchestrator, id, resolveActiveAuthConfig().activeKeys);
    const descendants = plan.ids.filter(child => child !== id);
    const revision = req.headers['x-ocr-deletion-revision'];
    if (plan.conflict || ((descendants.length || revision !== undefined) && revision !== plan.revision)) {
      return reply.code(409).send({ status: 'error', message: 'Ambiguous session or changed branch. Review the deletion plan.' });
    }

    const deleteOneSession = (sessionId: string) => {
      const sessionExisted = sessionMgr?.deleteSession(sessionId) ?? false;
      // The session may exist only as reconstructed trace history (e.g. after a
      // gateway restart) — deleting its traces is still a successful delete.
      const hadTraces = tracker.getSessionIds().includes(sessionId);
      tracker.deleteBySession(sessionId);

      // Cascade: drop this session's Responses chain nodes. Without it the
      // delete is undone by the client's next `previous_response_id` turn — the
      // surviving parent rebuilds the input AND rebinds this sessionId, so the
      // row comes straight back — and the purged conversation text would sit in
      // `responses-chain.jsonl` after the capture archives above were removed.
      // A chain-only session (no entity, no traces) still counts as found.
      // Fails soft: a broken store must not turn a successful delete into a 500.
      let chainNodesDeleted = 0;
      try {
        chainNodesDeleted = purgeResponseChainForSessionOwner(sessionId, plan.keyId);
      } catch (err) {
        req.log.warn(err, 'responses chain cascade delete errored');
      }

      let capturesDeleted = 0;
      let snapshotDeleted = false;
      let nativeChainDeleted = false;

      // Cascade: remove this session's request-capture archives (disk JSONL,
      // possibly spread over several date dirs) so a deleted session leaves no
      // orphan files until the retention sweep. Fails soft — a locked or
      // vanished archive must not turn a successful delete into a 500; warn
      // and let the daily sweep backstop the leftover. No enablement gate:
      // findBySession is a name-only readdir scan that fails open ([] when
      // capture is disabled and the archive dir is absent), and archives left
      // from a since-disabled capture are exactly the orphans this cascade
      // must remove.
      try {
        const recorder = orchestrator.getCaptureRecorder();
        for (const match of recorder.findBySession(sessionId)) {
          if (recorder.deleteSession(match.date, match.file)) {
            capturesDeleted++;
          } else {
            req.log.warn(
              { sessionId, date: match.date, file: match.file },
              'capture archive not deleted (locked or vanished) — left to retention sweep'
            );
          }
        }
      } catch (err) {
        req.log.warn(err, 'capture cascade delete errored — left to retention sweep');
      }

      // Cascade: drop this session's snapshot transcript (ADR-0038). The store
      // keys by session id, so one file covers the whole conversation; its
      // content-addressed media is SHARED by digest across sessions, so it is
      // left to the retention sweep rather than deleted here (another live
      // session may reference the same payload). Fails soft — a locked file must
      // not turn a successful delete into a 500.
      try {
        const snapStore = orchestrator.getSnapshotStore();
        const hadSnap = snapStore.hasTranscript(sessionId);
        const deleted = snapStore.deleteSession(sessionId);
        snapshotDeleted = hadSnap && deleted;
      } catch (err) {
        req.log.warn(err, 'snapshot cascade delete errored — left to retention sweep');
      }

      // Cascade: drop this session's native-chain snapshots for every principal.
      try {
        nativeChainDeleted = orchestrator.getNativeChainStore().deleteSession(sessionId);
      } catch (err) {
        req.log.warn(err, 'native-chain cascade delete errored — left to retention sweep');
      }

      const found = sessionExisted || hadTraces || chainNodesDeleted > 0 ||
        capturesDeleted > 0 || snapshotDeleted || nativeChainDeleted;
      return { found, chainNodesDeleted, capturesDeleted, snapshotDeleted };
    };

    const root = deleteOneSession(id);
    if (!root.found && descendants.length === 0) {
      return reply.status(404).send({
        error: {
          message: `Session '${id}' not found`,
          type: 'invalid_request_error',
        },
      });
    }
    let capturesDeleted = root.capturesDeleted;
    let chainNodesDeleted = root.chainNodesDeleted;
    let snapshotDeleted = root.snapshotDeleted;
    for (const childId of descendants) {
      const child = deleteOneSession(childId);
      capturesDeleted += child.capturesDeleted;
      chainNodesDeleted += child.chainNodesDeleted;
      snapshotDeleted = snapshotDeleted || child.snapshotDeleted;
    }

    return {
      status: 'ok',
      message: `Session '${id}' and its traces have been successfully cleared`,
      capturesDeleted,
      chainNodesDeleted,
      snapshotDeleted,
      cascadedSessions: descendants.length,
    };
  });

  // 3F. Query Trajectory / Traces by Session ID
  app.get('/api/admin/sessions/:id/traces', async (req) => {
    const { id } = req.params as { id: string };
    const session = orchestrator.getSessionManager()?.adminSession(id);
    const traces = orchestrator.getTraceTracker().getTracesBySession(id);

    // Return empty list or session trajectory
    return {
      object: 'list',
      sessionId: id,
      // A reconstructed session (persisted traces, no live entity) exists on
      // every console read — the list and detail routes serve it too.
      sessionExists: Boolean(session) || traces.length > 0,
      total: traces.length,
      data: traces,
    };
  });

  // 3F-bis. Session snapshot handoff (ADR-0038): read the semantic transcript,
  // build a transport-neutral resume payload, or download a portable bundle.
  // The transcript only exists when `sessionSnapshots.enabled` is on; every
  // route fails soft to a plain "not found" when the plane never recorded it.
  app.get('/api/admin/sessions/:id/snapshot', async (req, reply) => {
    const { id } = req.params as { id: string };
    const snap = orchestrator.getSnapshotStore().read(id);
    if (!snap) {
      return reply.status(404).send({
        error: { message: `No snapshot transcript for session '${id}'`, type: 'invalid_request_error' },
      });
    }
    return { object: 'session_snapshot', ...snap };
  });

  /**
   * Context breakdown of one stored snapshot request (ADR-0038): section
   * sizes estimated from the pre-compression request plus the
   * provider-reported prompt tokens and the served model's context window.
   * Defaults to the session's latest stored request; `requestId` picks one.
   */
  app.get('/api/admin/sessions/:id/context', async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = req.query as { requestId?: string | string[] };
    const requestId = typeof query.requestId === 'string'
      ? query.requestId
      : Array.isArray(query.requestId) && typeof query.requestId[0] === 'string'
        ? query.requestId[0]
        : undefined;
    const snap = orchestrator.getSnapshotStore().read(id);
    if (!snap || snap.turns.length === 0) {
      return reply.status(404).send({
        error: { message: `No snapshot transcript for session '${id}'`, type: 'invalid_request_error' },
      });
    }
    const turn = requestId ? snap.turns.find((t) => t.requestId === requestId) : snap.turns[snap.turns.length - 1];
    if (!turn) {
      return reply.status(404).send({
        error: { message: `No snapshot request '${requestId}' in session '${id}'`, type: 'invalid_request_error' },
      });
    }
    const trace = orchestrator.getTraceTracker().getTrace(turn.requestId);
    const model = trace?.execution.modelUsed ?? turn.servedModel;
    const counts = sessionContextCountsOf(orchestrator.getTraceTracker().getTracesBySession(id));
    return {
      object: 'session_context',
      sessionId: id,
      ...sessionContextBreakdownOf({
        requestId: turn.requestId,
        turnIndex: turn.turnIndex,
        timestamp: turn.ts,
        model,
        request: turn.request,
        usedTokens: trace?.finops.inputTokens ?? turn.response.usage?.inputTokens ?? null,
        windowTokens: orchestrator.getRegistry().getModel(model)?.contextWindow ?? null,
        compressed: Boolean(trace?.request.compression),
        compactionCount: counts.compactionCount,
        gatewayCompression: counts.gatewayCompression,
      }),
    };
  });

  app.get('/api/admin/sessions/:id/resume', async (req, reply) => {
    const { id } = req.params as { id: string };
    const resume = orchestrator.getSnapshotStore().resumeView(id);
    if (!resume) {
      // Either no transcript, or one that halted mid-session — both mean "you
      // cannot faithfully continue this conversation from here".
      const snap = orchestrator.getSnapshotStore().read(id);
      return reply.status(409).send({
        error: {
          message: snap?.incomplete
            ? `Session '${id}' is incomplete (${snap.incomplete.reason}) — resuming would drop history`
            : `No complete snapshot transcript for session '${id}'`,
          type: 'invalid_request_error',
        },
      });
    }
    return { object: 'session_resume', ...resume };
  });

  /**
   * Message TREE of a stored session (ADR-0038 §8 / ADR-0039). The console's
   * message-level list/tree view reads this: `nodes` is the deduped message map,
   * `commits` the per-request chain, `branched` flags a non-linear conversation.
   * The tree is DERIVED from the stored prefixes (the wire names no parent), so
   * this is the one place that derivation runs.
   */
  app.get('/api/admin/sessions/:id/snapshot/tree', async (req, reply) => {
    const { id } = req.params as { id: string };
    const snap = orchestrator.getSnapshotStore().read(id);
    if (!snap) {
      return reply.status(404).send({
        error: { message: `No snapshot transcript for session '${id}'`, type: 'invalid_request_error' },
      });
    }
    const tree = buildMessageTree(id, snap.turns);
    return {
      object: 'session_message_tree',
      sessionId: id,
      incomplete: snap.incomplete ?? null,
      branched: tree.branched,
      roots: tree.roots,
      commits: tree.commits,
      nodes: tree.nodes,
      media: tree.media,
    };
  });

  /**
   * Migration preview (ADR-0039): what a handoff to `target` would produce —
   * message counts, the title, the resolved paths — WITHOUT writing anything.
   * The operator confirms against this before the real migration runs, because
   * a wrong working directory files the session under the wrong project.
   */
  app.get('/api/admin/sessions/:id/handoff/preview', async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = req.query as { target?: string; workingDir?: string };
    const target = (query.target ?? 'pi') as HandoffTarget;
    if (!HANDOFF_TARGETS.includes(target)) {
      return reply.status(400).send({ error: { message: `Unknown handoff target '${String(target)}'`, type: 'invalid_request_error' } });
    }
    const snap = orchestrator.getSnapshotStore().read(id);
    if (!snap) {
      return reply.status(404).send({ error: { message: `No snapshot transcript for session '${id}'`, type: 'invalid_request_error' } });
    }
    // Default the suggested directory to the gateway's own cwd so the field is
    // never empty; the operator can (and usually should) change it.
    const workingDir = typeof query.workingDir === 'string' && query.workingDir.trim() ? query.workingDir.trim() : process.cwd();
    const tree = buildMessageTree(id, snap.turns);
    const preview = { target, workingDir, incomplete: snap.incomplete ?? null, messages: tree.commits.reduce((n, c) => n + c.outputNodes.length, 0), branches: tree.commits.filter((c, i) => i > 0 && !c.extendsPrevious && !c.reverted).length };
    return { object: 'session_handoff_preview', sessionId: id, ...preview };
  });

  /**
   * JSONL export (ADR-0039): the SAME session file a file-backend migration
   * (pi/omp/claude/codex/gemini-cli/qwen-code) would write, returned as a download instead of filed
   * under the client's home. The working directory only rides in the session
   * header's `cwd` (the file lands wherever the operator saves it), so it
   * defaults to the gateway's own cwd. opencode has no JSONL session format —
   * its export is the migration's `session import` path.
   */
  app.get('/api/admin/sessions/:id/handoff/export', async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = req.query as { target?: string; workingDir?: string; mode?: string; model?: string };
    const target = query.target ?? 'pi';
    if (!JSONL_EXPORT_TARGETS.includes(target as JsonlExportTarget)) {
      return reply.status(400).send({
        error: { message: `JSONL export targets are ${JSONL_EXPORT_TARGETS.join(', ')} — '${target}' has no JSONL session format`, type: 'invalid_request_error' },
      });
    }
    const mode = (query.mode ?? 'fork') as HandoffMode;
    if (!HANDOFF_MODES.includes(mode)) {
      return reply.status(400).send({ error: { message: `mode must be one of ${HANDOFF_MODES.join(', ')}`, type: 'invalid_request_error' } });
    }
    try {
      const out = await exportJsonlSession(orchestrator.getSnapshotStore(), {
        sessionId: id,
        target: target as JsonlExportTarget,
        mode,
        model: typeof query.model === 'string' ? query.model : undefined,
        summarize: summarizeHandoff,
        ...(typeof query.workingDir === 'string' && query.workingDir.trim() ? { workingDir: query.workingDir.trim() } : {}),
      });
      return reply
        .header('Content-Disposition', `attachment; filename="${out.fileName}"`)
        .type('application/x-ndjson')
        .send(out.body);
    } catch (err) {
      const code = err instanceof HandoffError ? err.code : 500;
      return reply.status(code).send({ error: { message: (err as Error).message, type: 'invalid_request_error' } });
    }
  });

  /**
   * Migrate a session into another client as a NEW session (ADR-0039).
   * pi/omp/claude/codex/gemini-cli/qwen-code get a session JSONL file under each client's own
   * layout; opencode goes through its own `session import`. Never mutates the
   * gateway's state, and a failure leaves nothing half-written.
   */
  app.post('/api/admin/sessions/:id/handoff', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { target?: string; workingDir?: string; agentDir?: string; mode?: string; model?: string };
    const target = (body.target ?? '') as HandoffTarget;
    if (!HANDOFF_TARGETS.includes(target)) {
      return reply.status(400).send({
        error: { message: `target must be one of ${HANDOFF_TARGETS.join(', ')}`, type: 'invalid_request_error' },
      });
    }
    const mode = (body.mode ?? 'fork') as HandoffMode;
    if (!HANDOFF_MODES.includes(mode)) {
      return reply.status(400).send({ error: { message: `mode must be one of ${HANDOFF_MODES.join(', ')}`, type: 'invalid_request_error' } });
    }
    try {
      const result = await migrateSession(orchestrator.getSnapshotStore(), {
        sessionId: id,
        target,
        mode,
        model: typeof body.model === 'string' ? body.model : undefined,
        summarize: summarizeHandoff,
        workingDir: String(body.workingDir ?? ''),
        ...(body.agentDir ? { agentDir: body.agentDir } : {}),
      });
      return { status: 'ok', ...result };
    } catch (err) {
      const code = err instanceof HandoffError ? err.code : 500;
      return reply.status(code).send({ error: { message: (err as Error).message, type: 'invalid_request_error' } });
    }
  });

  app.get('/api/admin/sessions/:id/snapshot/export', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const bytes = buildSessionBundle(orchestrator.getSnapshotStore(), id);
      const filename = sessionBundleName(id);
      return reply
        .header('Content-Disposition', `attachment; filename="${filename}"`)
        .type('application/zip')
        .send(Buffer.from(bytes));
    } catch (err) {
      const code = err instanceof SessionBundleError ? err.code : 500;
      return reply.status(code).send({
        error: { message: (err as Error).message, type: 'invalid_request_error' },
      });
    }
  });

  // Media referenced by a snapshot transcript, served for the replay view and
  // for a consumer that fetched a resume payload but not the whole bundle.
  app.get('/api/admin/sessions/:id/snapshot/media/:hash', async (req, reply) => {
    const { id, hash } = req.params as { id: string; hash: string };
    if (!MEDIA_HASH_RE.test(hash)) {
      return reply.status(404).send({ error: { message: 'media not found', type: 'invalid_request_error' } });
    }
    const store = orchestrator.getSnapshotStore();
    // A media digest (full 64 hex or 16–63 hex prefix) must uniquely resolve
    // within THIS session's transcript keys — never fall through to the shared
    // media dir where a short prefix could match another session's payload.
    const matches = [...store.mediaKeysOf(id)].filter(key => {
      const dot = key.lastIndexOf('.');
      if (dot <= 0) return false;
      const stem = key.slice(0, dot);
      return stem === hash || (stem.length === 64 && stem.startsWith(hash));
    });
    if (matches.length !== 1) {
      return reply.status(404).send({ error: { message: 'media not found', type: 'invalid_request_error' } });
    }
    const matchedKey = matches[0];
    const data = store.readMediaByKey(matchedKey);
    const meta = store.mediaMetaByKey(matchedKey);
    if (!data || !meta) return reply.status(404).send({ error: { message: 'media not found', type: 'invalid_request_error' } });
    return reply.type(meta.contentType).send(data);
  });

  // 3F-ter. Import a portable session bundle (ADR-0038). The body is the raw
  // zip (Content-Type untrusted, same posture as the env-archive import). The
  // whole bundle is verified before anything is written — a tampered or
  // truncated archive is refused whole, never half-imported. `?sessionId=`
  // re-homes the conversation onto a caller-chosen id (deduping into an
  // existing one would silently append to another conversation, so a collision
  // is a 409, never an overwrite).
  app.post<{ Querystring: { sessionId?: string } }>(
    '/api/admin/sessions/import',
    { bodyLimit: IMPORT_BODY_LIMIT_BYTES },
    async (req, reply) => {
      const body = req.body as unknown;
      if (!Buffer.isBuffer(body)) {
        return reply.status(400).send({
          error: { message: 'Import body must be a session bundle zip (.ocr_session.zip)', type: 'invalid_request_error' },
        });
      }
      let parsed: ReturnType<typeof parseSessionBundle>;
      try {
        parsed = parseSessionBundle(new Uint8Array(body));
      } catch (err) {
        const code = err instanceof SessionBundleError ? err.code : 400;
        return reply.status(code).send({ error: { message: (err as Error).message, type: 'invalid_request_error' } });
      }
      const store = orchestrator.getSnapshotStore();
      const targetId = (req.query.sessionId ?? '').trim() || parsed.manifest.sessionId;
      if (!targetId || targetId.length > 200) {
        return reply.status(400).send({ error: { message: 'Invalid target session id', type: 'invalid_request_error' } });
      }
      await store.flush();
      const existsInColdStores =
        store.hasTranscript(targetId) ||
        Boolean(orchestrator.getSessionManager()?.getAllSessions().some(s => s.id === targetId)) ||
        orchestrator.getTraceTracker().hasSession(targetId) ||
        orchestrator.getCaptureRecorder().findBySession(targetId).length > 0 ||
        orchestrator.getNativeChainStore().hasSession(targetId) ||
        hasResponseChainForAnyOwner(targetId);
      if (existsInColdStores) {
        return reply.status(409).send({
          error: {
            message: `Session '${targetId}' already exists — refusing to merge a bundle into a live conversation`,
            type: 'invalid_request_error',
          },
        });
      }
      try {
        const result = store.importBundle(parsed.turns, parsed.media, targetId);
        return { status: 'ok', sessionId: targetId, ...result };
      } catch (err) {
        return reply.status(500).send({
          error: { message: `Import failed: ${(err as Error).message}`, type: 'invalid_request_error' },
        });
      }
    }
  );

  // 3G. Global Request Trajectory Queries (with optional session_id / model
  // filter, time-window & pagination). `model` is an exact match on the
  // resolved physical model id recorded in each trace.
  app.get('/api/admin/traces', async (req) => {
    const query = req.query as { session_id?: string; model?: string; limit?: string; offset?: string; since?: string; until?: string };
    const limit = query.limit ? parseInt(query.limit, 10) : 50;
    const offset = query.offset ? parseInt(query.offset, 10) : 0;
    const modelId = query.model && query.model.trim() ? query.model.trim() : undefined;
    // The half-open window matches the usage summary for the same period.
    const sinceRaw = query.since ? Number(query.since) : NaN;
    const sinceTs = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : undefined;
    const untilRaw = query.until ? Number(query.until) : NaN;
    const untilTs = Number.isFinite(untilRaw) && untilRaw > 0 ? untilRaw : undefined;

    const result = orchestrator.getTraceTracker().getRecentTraces({
      sessionId: query.session_id,
      modelId,
      limit,
      offset,
      sinceTs,
      untilTs,
    });

    return {
      object: 'list',
      total: result.total,
      limit,
      offset,
      ...(modelId !== undefined ? { model: modelId } : {}),
      ...(sinceTs !== undefined ? { since: sinceTs } : {}),
      ...(untilTs !== undefined ? { until: untilTs } : {}),
      data: result.data,
    };
  });

  // 3H. Query Single Execution Trace by requestId (the gateway-owned key).
  // A caller correlation value is NOT accepted here: it may cover several
  // requests (ADR-0021), so resolving it would be a guess.
  app.get('/api/admin/traces/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const trace = orchestrator.getTraceTracker().getTrace(id);
    if (!trace) {
      return reply.status(404).send({
        error: {
          message: `Trace '${id}' not found`,
          type: 'invalid_request_error',
        },
      });
    }
    return {
      object: 'trace',
      ...trace,
    };
  });

  // 4. Table-registered protocol surfaces (backend/src/surfaces/). ALL FIVE
  //    wires — chat / anthropic / responses / gemini / systemone — live in
  //    SURFACES: this loop registers the Fastify transport and the MITM
  //    interceptor detects + dispatches through the same table. Capture
  //    finalization is owned by the two transport adapters under the
  //    terminal-send discipline (the former server-level capture hooks are
  //    deleted). `return reply` mirrors the old handler's terminal pattern —
  //    the Fastify transport has already sent via reply / reply.raw.
  //
  //    bodyLimit is NOT decoration: Fastify's instance default is 1 MiB, so an
  //    unset value makes the native transport answer 413 "Payload Too Large" on any
  //    ordinary agent context (Claude Code / opencode routinely post several
  //    MB) while the MITM transport of the SAME request admits 32 MB. One constant,
  //    both transports — see config/defaults.ts and surfaces/body-admission.ts.
  //
  //    surfaceBodyAdmissionOptions carries the whole admission policy for this
  //    transport: Content-Encoding decode (gzip/deflate/br, 415 for anything else),
  //    the cap on the DECOMPRESSED body, and rejection answers shaped with the
  //    surface's own error envelope (ADR-0008: 400/413 precede process, so no
  //    transport and no capture event exists to shape them later). Left to
  //    Fastify's default it answers {statusCode, code, error, message}, which
  //    client SDKs surface as an opaque `413 "Payload Too Large"` naming neither
  //    the cap nor the gateway as its author. Non-admission errors are re-thrown
  //    to the parent handler per fastify/docs/Reference/Errors.md.
  for (const surface of SURFACES) {
    app.post(
      surface.routePath,
      surfaceBodyAdmissionOptions(surface),
      async (req, reply) => {
        const t = createFastifyTransport(req, reply, orchestrator);
        // `normalizeNativeBody` closes the parser-shape gap: a tolerated but
        // non-json declaration (text/plain) hands Fastify's parser a raw STRING,
        // which would otherwise reach the pipeline and fail as a misleading
        // "messages array is required" 400 for a perfectly valid body. A wrong
        // shape throws BodyAdmissionError, which the route handler above answers
        // in the surface envelope.
        await dispatchSurface(t, surface, orchestrator, normalizeNativeBody(req.body));
        return reply;
      }
    );
  }

  // Opt-in marketplace rescan loop (ADR-0015 §D9): ONE process timer, unref'd so it never holds
  // the process open; a tick probes only entries whose `rescan.enabled` is due. The hooks are the
  // same per-form readers the dialog's manual rescan uses — the loop owns no format itself.
  // mockMode is the test seam: it never reaches the network, so it never runs this loop.
  if (!mockMode) {
    app.addHook('onReady', async () => ensureResponsesStoreConfigured());
    app.addHook('onClose', flushResponsesRecoveryLog);
    const rescanScheduler = new MarketplaceRescanScheduler(60_000, fetch, (entry) => ({
      ...probeOptionsFor(entry.harness ?? null),
      hosts: allHostProbes(),
    }));
    rescanScheduler.start();
    app.addHook('onClose', async () => {
      rescanScheduler.stop();
    });
  }

  return { app, orchestrator, registry, tracker };
}
