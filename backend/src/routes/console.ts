import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { getAllClientStatuses, setupClient, teardownClient, checkClientUpdatesNow } from '../cli/clients/index.js';
import { clientActivitySnapshot } from '../cli/clients/activity.js';
import { VIRTUAL_AUTO_IDS } from '../cli/types.js';
import { ProviderRegistry } from '../providers/registry.js';
import { MEMBER_TIER_ORDER } from '../providers/member-match.js';
import { deciderCandidates, resolveDecider } from '../providers/decider-candidates.js';
import {
  isAutoTier,
  materializeTiersForMutation,
  membershipModesOf,
  withResolvedMembershipMode,
} from '../providers/tier-membership-mode.js';
import { normalizeSelectionStrategy } from '../providers/selection.js';
import { refreshDirectPool } from '../providers/boot-direct.js';
import { TIER_PURPOSE, VIRTUAL_CONTEXT_WINDOWS, findMemberCatalogRecords } from '../providers/virtual-meta.js';
import { getProviderTakedownStore } from '../providers/provider-takedown.js';
import { protocolVocabulary } from '../providers/vocabulary.js';
import { normalizeProtocols, primaryProtocol } from '../providers/protocols-field.js';
import { pluginPackageZip, pluginProviderOrigins, getPluginConfig } from '../plugins/host.js';
import { operatorEgressChoice, PLUGIN_EGRESS_CONFIG_KEY } from '../plugins/manifest.js';
import { PluginAuthType, type TrafficExchange, type DissectedExchange } from '../plugins/types.js';
import { listGateways, getGatewayById, claimsWildcard } from '../plugins/gateways.js';
import { globMatchAny } from '../utils/glob.js';
import { PipelineOrchestrator } from '../pipeline/orchestrator.js';
import { getRawConfig, loadConfig, mergeProxyConfig, sanitizeProxyConfig, saveConfig, saveRawConfig, getRuntimeConfigRef, getConfigPath } from '../config/index.js';
import { migrateConfig, toRuntimeConfig } from '../config/schema.js';
import { YAML_FILE_HEADER_ZH, YAML_FIELD_COMMENTS_ZH, type CommentLang } from '../config/comments-zh.js';
import { YAML_FILE_HEADER_EN, YAML_FIELD_COMMENTS_EN } from '../config/comments-en.js';

import { getEnvPaths, resolveEnvName } from '../config/env.js';
import { applyConfig as applyDecisionCaptureConfig, archiveDataset, datasetStats } from '../capture/decision-capture.js';
import { applyRouteEntriesConfig, getRouteEntryStore, routeEntriesGate } from '../router/route-entries.js';
import { applyDirectivesConfig } from '../pipeline/directive-gate.js';
import { applyStreamingPosture } from '../pipeline/streaming-posture.js';
import { applyResponsesChainConfig, clearResponseChains, flushResponsesRecoveryLog, responsesChainStats } from '../surfaces/responses.js';
import { appendRoutingLedger } from '../router/routing-ledger.js';
import { RoutingJudge } from '../router/judge.js';
import { judgeCriteriaSnapshot } from '../router/judge-criteria.js';
import { CRITERIA_PROFILES, EFFORT_LADDER, ReasoningEffort, TierLevel, modelSupportsEfforts, type CriteriaProfile, type WorkProfile } from '../types/router.js';
import { runChatJsonDecision, runSystemoneDecision } from '../protocols/systemone/decide.js';
import { buildRegroupPrompt, parseRegroupResponse, sanitizeRegroupModels } from '../combos/regroup.js';
import { CONSOLE_DECIDER_TIMEOUT_MS, DEFAULT_REPLAY_TIMEOUT_MS, CREDENTIAL_WEIGHT_MAX, DEFAULT_INGRESS_PROXY_PORT, DEFAULT_INGRESS_PROXY_RULES, DEFAULT_INGRESS_PROXY_INTERCEPT, PLUGIN_PACKAGE_MAX_BYTES, PROVIDER_LOGO_MAX_BYTES, DEFAULT_TRAFFIC_DISSECT_WINDOW_BYTES, DEFAULT_QUOTA_CACHE_TTL_MS, DEFAULT_ROUTING_WORK_PROFILE } from '../config/defaults.js';
import { initProxyConfig, proxiedFetch } from '../utils/proxy.js';
import { registerMihomoRoutes } from './mihomo.js';
import { registerLocalModelRoutes } from './local-models.js';
import { registerIntegrationRoutes } from './integrations.js';
import { mihomoWorkDir, reconcileMihomoSidecar } from '../egress-proxy/mihomo-sidecar.js';
import { geoAssetsPresent, mihomoConfigNeedsGeo, mihomoDnsSplitValidationError } from '../egress-proxy/mihomo-geo.js';
import { MIHOMO_GROUP_NAME_RE, sanitizeGroupType, validateMihomoGroupsBeforeSave } from '../egress-proxy/mihomo-groups.js';
import { missingRuleSets } from '../egress-proxy/mihomo-rulesets.js';
import { getOcrHomeDir } from '../cli/paths.js';
import { getHeadroomSidecarStatus, startHeadroomSidecar, stopHeadroomSidecar } from '../compression/headroom-sidecar.js';
import { APP_VERSION } from '../version.js';
import { getUpdateChecker } from '../update/check.js';
import { isSyncClientId } from '../opencode/credentials/sync.js';
import { caCertPath, describeCa, ensureCa, resolveCaDir } from '../ingress-proxy/ca.js';
import { probeCaTrustedCached } from '../ingress-proxy/ca-trust.js';
import { listInstalledOcrCas } from '../ingress-proxy/ca-inventory.js';
import { getIngressProxyStatus } from '../ingress-proxy/status.js';
import { reconcileIngressProxy, restartIngressProxy } from '../ingress-proxy/lifecycle.js';
import {
  lintRules,
  normalizeRules,
  osBypassHosts,
  resolveHost,
} from '../ingress-proxy/rules.js';
import { listGatewayHosts, listClaimedEgress, claimEgressFor, claimIngressFor, WILDCARD_HOST_CLAIM } from '../plugins/gateways.js';
import { listProxyAccessEvents, readProxyAccessHistory, clearProxyAccessLog, forgetProxyAccessRingEvents, flushProxyAccessLogPersistence, proxyAccessLogSettings, proxyAccessBodyPath, proxyAccessLogPersistDir, type ProxyAccessEvent } from '../ingress-proxy/access-log.js';
import { aggregateProxyHosts, type PluginTrafficExchange, type ProxyHostKind } from '../ingress-proxy/host-stats.js';
import { startHistoryDelete, historyDeleteStatus } from '../ingress-proxy/traffic-delete.js';
import { PLUGIN_DAY_FILE_RE } from '../ingress-proxy/traffic-files.js';
import { hideLiveEvents, liveHiddenProxyIds, liveHiddenPluginKeys, type LiveHiddenKey } from '../observability/traffic-live-hidden.js';
import { getGlobalProxyStatus, enableGlobalProxy, disableGlobalProxy, cleanupMachineProxySettings, globalProxyEnableError, sanitizeOsProxyDetail, readChosenGlobalProxyMode } from '../ingress-proxy/global-proxy.js';
import { probeProxyPath } from '../ingress-proxy/path-probe.js';
import { liveIngressListenPorts } from '../ingress-proxy/ports.js';
import { disableTunCapture, enableTunCapture, TunCaptureError } from '../ingress-proxy/global-tun-controller.js';
import { isTunCaptureActive, isTunRestoreInFlight, listTunAdapters, readTunCaptureState } from '../ingress-proxy/global-tun.js';
import { TunAdapterRemovalError, parseRemovalRequest, removeDisconnectedWintunAdapters } from '../ingress-proxy/tun-adapter-removal.js';
import { pacUrlFor } from '../egress-proxy/mihomo-pac.js';
import { RouterConfig, type ComboModelRef, type CredentialLimitConfig, type ModelRegistration, type RateLimitRule } from '../config/types.js';

import type { CredentialMeta, CredentialStore, RawCred } from '../opencode/credentials/types.js';
import { isMachineLoginValue, keyHashPrefix } from '../opencode/credentials/types.js';
import { CLI_LOGIN_QUOTA_PREFIX, providerMayUseLocalLogin, providerUsesCliLogin } from '../quota/cli-login.js';
import type { CatalogModel } from '../opencode/catalog/types.js';
import { resolveComboHints } from '../opencode/catalog/combo-hints.js';
import { catalogRepository, isCustomProvider } from '../opencode/catalog/repository.js';
import type { CircuitBreakerManager } from '../resilience/index.js';
import { CLASSIFIER_TAXONOMY } from '../resilience/index.js';
import { isUsageGroupBy, USAGE_GROUP_BYS, type TraceTracker, type UsageFilters, type UsageGroupBy } from '../trace/tracker.js';
import type { OpenCodeProviderView } from '../opencode/user-config.js';
import { maskSecret, isValidProviderId, PROVIDER_ID_RULE, getProviderNodeById, getProviderModelDefs } from '../opencode/user-config.js';
import { findModelReferences } from '../opencode/model-references.js';
import { listOpenCodeAgentsLive } from '../opencode/agents.js';
import {
  listApiKeys,
  createApiKey,
  updateApiKey,
  deleteApiKey,
  validateApiKey,
  validateModelAccess,
} from '../auth/api-keys.js';
import { toCallCredential } from '../providers/boot-direct.js';
import { buildKeyModelsView } from '../auth/key-models.js';
import {
  clearClientProfileMemory,
  getFollowCatalogIssue,
  getFollowCatalogSyncState,
  isFollowCatalogPending,
  retryFollowCatalogPending,
  stampClientProfileMemory,
} from '../cli/clients/follow-catalog-sync.js';
import { validateRateLimitRules, getRateLimiter, credentialSubject } from '../ratelimit/rate-limiter.js';
import { getQuotaProber } from '../quota/prober.js';
import { getQuotaStore, providerCredentialKey } from '../quota/store.js';
import { getQuotaEventLog } from '../quota/events.js';
import type { QuotaBadgeState, QuotaProbeFailure, QuotaSource, QuotaWindow } from '../quota/types.js';
import {
  checkLoginAllowed,
  createSessionToken,
  hashPassword,
  hasWebAuthCredentials,
  hasWebAuthPassword,
  isLoopbackHost,
  isWebAuthActive,
  parseSessionCookie,
  recordLoginFailure,
  recordLoginSuccess,
  sessionClearCookie,
  sessionSetCookie,
  verifyPassword,
  verifySessionToken,
} from '../auth/web-auth.js';
/**
 * Comment language for GET /api/admin/config/comments (the console's dynamic
 * comment panel; config.yaml itself is ZERO-COMMENT on disk, ADR-0016).
 * Anything else falls back to zh-CN.
 */
const commentLangFromQuery = (q: unknown): CommentLang => (q === 'en' ? 'en' : 'zh-CN');

export { validateApiKey };

/* ------------------------------------------------------------------------ *
 * Process-log tail helpers (for GET /api/admin/logs).
 * Pino writes NDJSON with a numeric `level`; banner text is plain lines.
 * ------------------------------------------------------------------------ */
const PINO_LEVELS: Record<number, string> = {
  10: 'trace',
  20: 'debug',
  30: 'info',
  40: 'warn',
  50: 'error',
  60: 'fatal',
};
const LEVEL_NAME_TO_NUM: Record<string, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};

function parseLogLevelParam(name?: string): number {
  if (!name) return 0; // 0 = no filtering
  return LEVEL_NAME_TO_NUM[name.toLowerCase()] ?? 0;
}

export interface ParsedLogLine {
  raw: string;
  level?: string;
  levelNum?: number;
  time?: number;
  msg?: string;
}

function parseLogLine(raw: string): ParsedLogLine {
  if (!raw.startsWith('{')) return { raw };
  try {
    const j = JSON.parse(raw);
    const levelNum = typeof j.level === 'number' ? j.level : undefined;
    return {
      raw,
      level: levelNum !== undefined ? PINO_LEVELS[levelNum] : undefined,
      levelNum,
      time: typeof j.time === 'number' ? j.time : undefined,
      msg: typeof j.msg === 'string' ? j.msg : undefined,
    };
  } catch {
    return { raw };
  }
}

/**
 * Catalog-style model payload → opencode v2 model definition shape
 * (https://opencode.ai/opencode v2/docs/models/): capabilities{tools,input,output},
 * reasoning / temperature (tri-state capability flags), limit,
 * settings.reasoningEffort, reasoningOptions (via reasoningEfforts),
 * headers, body, compatibility.reasoningField, variants, modelID, disabled.
 */
function bodyToModelDef(body: any): Record<string, any> {
  if (body?.definition && typeof body.definition === 'object') return { ...body.definition };
  const def: Record<string, any> = {};
  if (body?.name) def.name = String(body.name);
  if (body?.modelID) def.modelID = String(body.modelID);
  if (body?.disabled != null) def.disabled = Boolean(body.disabled);

  // capabilities: tools + input/output modality lists (present in payload = full replace)
  const caps: Record<string, any> = {};
  if (body?.capabilities?.tools != null) caps.tools = Boolean(body.capabilities.tools);
  else if (body?.toolCall != null) caps.tools = Boolean(body.toolCall);
  if (typeof body?.capabilities?.reasoning === 'boolean') caps.reasoning = body.capabilities.reasoning;
  const structuredCap = body?.capabilities?.structuredOutput ?? body?.capabilities?.structured_output;
  if (typeof structuredCap === 'boolean') caps.structuredOutput = structuredCap;
  const inList = body?.capabilities?.input ?? body?.modalities?.input;
  if (Array.isArray(inList)) {
    const vals = inList.map((x: any) => String(x)).filter(Boolean);
    if (vals.length > 0) caps.input = vals;
  }
  const outList = body?.capabilities?.output ?? body?.modalities?.output;
  if (Array.isArray(outList)) {
    const vals = outList.map((x: any) => String(x)).filter(Boolean);
    if (vals.length > 0) caps.output = vals;
  }
  if (body?.capabilities && typeof body.capabilities === 'object') def.capabilities = caps;
  else if (Object.keys(caps).length > 0) def.capabilities = caps;

  const limit: Record<string, number> = {};
  if (body?.contextLimit) limit.context = Number(body.contextLimit);
  if (body?.outputLimit) limit.output = Number(body.outputLimit);
  if (body?.inputLimit != null) limit.input = Number(body.inputLimit);
  else if (body?.limit && typeof body.limit === 'object' && body.limit.input != null) {
    limit.input = Number(body.limit.input);
  }
  if (Object.keys(limit).length > 0) def.limit = limit;

  if (body?.cost && typeof body.cost === 'object') {
    const c: Record<string, number> = {};
    for (const k of ['input', 'output', 'cache_read', 'cache_write'] as const) {
      const v = (body.cost as any)[k];
      if (typeof v === 'number' && Number.isFinite(v)) c[k] = v;
    }
    if (Object.keys(c).length > 0) def.cost = c;
  }

  // settings.reasoningEffort (thinking level); presence in payload = full replace
  if (body?.settings && typeof body.settings === 'object') {
    const s: Record<string, any> = {};
    if (body.settings.reasoningEffort) s.reasoningEffort = String(body.settings.reasoningEffort);
    def.settings = s;
  } else if (body?.reasoningEffort) {
    def.settings = { reasoningEffort: String(body.reasoningEffort) };
  }

  // tri-state temperature capability (def top level; null = clear the key —
  // modelUpdate deletes it after the spread so the def falls back to catalog)
  if (body?.temperature === 'true' || body?.temperature === true) def.temperature = true;
  else if (body?.temperature === 'false' || body?.temperature === false) def.temperature = false;
  else if (body?.temperature === null) def.temperature = null;

  // tri-state reasoning capability (def top level; same contract as
  // `temperature` above). `reasoning` is the standard catalog flag that marks
  // a model as thinking-capable; the level control lives separately in
  // reasoningOptions (see reasoningEfforts below).
  if (body?.reasoning === 'true' || body?.reasoning === true) def.reasoning = true;
  else if (body?.reasoning === 'false' || body?.reasoning === false) def.reasoning = false;
  else if (body?.reasoning === null) def.reasoning = null;

  if (typeof body?.reasoningDisableable === 'boolean') def.reasoningDisableable = body.reasoningDisableable;
  if (typeof body?.attachment === 'boolean') def.attachment = body.attachment;
  const structured = body?.structured_output ?? body?.structuredOutput;
  if (typeof structured === 'boolean') def.structured_output = structured;
  if (body?.interleaved && typeof body.interleaved === 'object' && !Array.isArray(body.interleaved)) {
    def.interleaved = { ...body.interleaved };
  }
  if (typeof body?.defaultEffort === 'string' && body.defaultEffort) def.defaultEffort = body.defaultEffort;

  // supported thinking levels (def top level, models.dev `reasoningOptions`
  // shape): non-empty → effort list; empty list → NO explicit level control.
  // A bare `{type:'toggle'}` here would be the exact lie ADR-0035 exists to
  // stop: `effortLadderFor` resolves a level-less toggle to `[]` and every ask
  // collapses to `none`. An empty array is the honest "reasons, no caller
  // levels" declaration, so it is written verbatim.
  if (Array.isArray(body?.reasoningEfforts)) {
    const vals = body.reasoningEfforts.map((x: any) => String(x)).filter(Boolean);
    def.reasoningOptions = vals.length > 0 ? [{ type: 'effort', values: vals }] : [];
  }

  // headers: { Name: Value } map or "Name: Value" lines (presence = full replace)
  if (body?.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)) {
    const h: Record<string, string> = {};
    for (const [k, v] of Object.entries(body.headers)) {
      if (k && typeof v === 'string' && v) h[k] = v;
    }
    def.headers = h;
  } else if (typeof body?.headersText === 'string') {
    const h: Record<string, string> = {};
    for (const line of body.headersText.split('\n')) {
      const idx = line.indexOf(':');
      if (idx > 0) {
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k && v) h[k] = v;
      }
    }
    def.headers = h; // may be {} — clears old headers
  }

  // body: provider-specific request body fields (JSON object; presence = full replace)
  if (body?.body && typeof body.body === 'object' && !Array.isArray(body.body)) {
    def.body = body.body;
  } else if (typeof body?.bodyText === 'string') {
    let parsed: any = {};
    if (body.bodyText.trim()) {
      try {
        parsed = JSON.parse(body.bodyText);
      } catch {
        parsed = {}; // UI validates before submit
      }
    }
    def.body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  }

  // compatibility.reasoningField (presence = full replace)
  if (body?.compatibility && typeof body.compatibility === 'object') {
    const c: Record<string, any> = {};
    if (body.compatibility.reasoningField) c.reasoningField = String(body.compatibility.reasoningField);
    def.compatibility = c;
  }

  // variants: [{ id, settings: { reasoningEffort } }]
  if (Array.isArray(body?.variants)) {
    const variants = body.variants
      .filter((v: any) => v && typeof v === 'object' && v.id)
      .map((v: any) => {
        const entry: Record<string, any> = { id: String(v.id) };
        if (v.settings?.reasoningEffort) entry.settings = { reasoningEffort: String(v.settings.reasoningEffort) };
        return entry;
      });
    if (variants.length > 0) def.variants = variants;
  }
  return def;
}

// Live/catalog model pull moved to opencode/catalog/auto-pull.ts so the
// periodic auto-pull scheduler and the console share one implementation.

/* ------------------------------------------------------------------------ *
 * credential-route helpers (store-routed console write path).
 * ------------------------------------------------------------------------ */

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Credential SINK invariant: the bound store is the
 * ONLY sink. auth.json is never written — not by these routes, and not by an implicit
 * side-write in user-config (the file-level credential writers that used to live there
 * are deleted), so every non-inline key goes through store.connectKey.
 * Branching stays on capabilities, never on `kind`.
 */

/** Human-readable sink for the connect/setKey reply message. */
function credentialSinkLabel(store: CredentialStore): string {
  // Two bindings remain: an opencode-v2 family store, or OCR's own file. auth.json is
  // not a sink on any binding, so no branch can name it.
  return store.capabilities.envVisible ? 'the opencode v2 service' : 'the OCR credential file';
}

/**
 * Reconnect clears SUSPECT. The flag never auto-returns
 * ("cleared only by manual reconnect or Push"), and every such gesture hands
 * this credential's key material to the bound store: the write's returned
 * CredentialMeta names the Decision 5 identity (keyHashPrefix), so the clear is
 * anchored on key material, never on a churnable id or label. No prefix in the
 * result (oauth / non-routable row) = nothing to clear; the next 401 re-marks it anyway.
 */
function clearSuspectForCredential(cb: CircuitBreakerManager, providerId: string, keyHashPrefix?: string): void {
  if (!keyHashPrefix) return;
  cb.getCredentialStateStore().clear(providerId, keyHashPrefix);
}

/**
 * Hot credential-chain rebuild for ONE provider — the runtime twin of the
 * boot pool's chain. The routing chain (`registry.credentialChains`) is
 * otherwise written ONLY at process boot, so a console connect/disconnect/
 * activate or a credential sync would leave the live chain stale (new keys
 * invisible to the spread, removed keys still routable) until the next
 * restart. Reads the bound store's ordered chain (active head first) and
 * swaps it in via `registry.refreshCredentialChain`; a store read failure is
 * swallowed — the boot-baked chain keeps serving (fail-open, same doctrine as
 * every observability write). RAW KEYS stay in memory (registry-only).
 */
async function refreshProviderCredentialChain(
  registry: ProviderRegistry,
  store: CredentialStore,
  providerId: string
): Promise<void> {
  try {
    registry.refreshCredentialChain(
      providerId,
      store.resolveKeyChain(providerId).map((c) => toCallCredential(c.key, c.label, c.weight))
    );
  } catch {
    // keep the existing chain — a refresh failure must never take routing down
  }
  // Chain-only by design: the pool rebuild stays behind the mutation-route
  // wrapper (`withPoolSync`) or the config-save seams — a credential-sync
  // run over P providers must not trigger P+1 full rebuilds.
}

/**
 * Wrap an admin mutation handler with a post-run POOL RESYNC: every def /
 * credential / override write lands in the live registry the same way a boot
 * rebuild would (ADR-0010 §3 amendment) — no restart. Fail-open: a rebuild
 * error keeps the existing registry serving. Handlers that already replied
 * (error paths) skip the resync.
 */
const withPoolSync =
  (registry: ProviderRegistry, handler: (req: any, reply: any) => Promise<unknown>) =>
    async (req: any, reply: any) => {
      const result = await handler(req, reply);
      if (!reply.sent) {
        try {
          await refreshDirectPool(registry);
        } catch (err) {
          // Fail-open: the registry keeps serving, but a silent drift hides a
          // failed mutation — log it so an operator can see it landed nowhere.
          console.warn(`[console] pool resync after a def/credential mutation failed (registry may drift): ${(err as Error).message}`);
        }
      }
      return result;
    };
/**
 * Idempotent connect (identity at the write seam): handing the store a
 * key it ALREADY holds for this provider is idempotent — the existing credential is
 * reported back and NO second row is created. Without this, every repeated
 * connect grows the chain (`resolveKeyChain` → `registry.credentialChains`), and
 * `pipeline/credential-selection.ts` counts chain members, so one physical key would
 * carry the weight of two credentials in the new-session spread while the console
 * showed two indistinguishable rows.
 *
 * Compared on the sha256 PREFIX (the display-safe identity the whole console
 * surface already keys breakers/SUSPECT on); reconcile/push run the stricter
 * full-hash rule against the raw db, which is their own business.
 *
 * `listCredentials` is NOT caught: an unreadable store must fail the same
 * `store_unreadable` the write path would have raised (cp-failfast — a swallowed
 * read here would silently permit the duplicate it exists to prevent).
 *
 * A caller that supplies NO label means it, down to the stored row: opencode v2's
 * `/connect/key` invents one from the integration display name (`DeepSeek`,
 * `OpenCode Console` — verified live on 2.0.15), which is a name this product
 * never chose. After a fresh connect the created row is re-read and an
 * unrequested label is CLEARED. A failed clear is not a failed connect — the
 * credential is in the sink, so the invented name simply survives and the reply
 * reports the truth instead of the request.
 */
async function connectKeyIdempotent(
  store: CredentialStore,
  providerId: string,
  key: string,
  label: string | undefined,
  // Credential flags live in the resilience state file, reached through the manager
  // so the write seam never re-derives its own view of "is this head still good".
  cb: CircuitBreakerManager,
  registry: ProviderRegistry
): Promise<{ credential: CredentialMeta; deduped: boolean; headPreserved?: CredentialMeta; providerReEnabled?: boolean }> {
  const { keyHashPrefix } = await import('../opencode/credentials/index.js');
  const prefix = keyHashPrefix(key);
  const before = store.listCredentials(providerId);
  const existing = before.find((a) => a.keyHashPrefix === prefix);
  if (existing) return { credential: existing, deduped: true };

  // Who was serving before this gesture — decided on the PRE-write view.
  const priorHead = before.find((a) => a.active && a.routable);

  let credential = await store.connectKey(providerId, key, label);
  store.invalidate(); // the post-write view must reflect the sink, not the cache
  const created = store.listCredentials(providerId).find((a) => a.keyHashPrefix === prefix);

  if (label === undefined && created && store.capabilities.rename && created.label) {
    try {
      credential = await store.rename(created.id, '');
    } catch {
      credential = created; // honest: the sink's name is still on the row
    }
  }

  /**
   * Opencode v2 makes a connected credential the active one (verified live on
   * 2.0.15: adding a second deepseek key demoted the working row to active=0).
   * `active` is ALSO the credential opencode's own CLI uses, so "add an credential"
   * silently repointing the operator's terminal sessions is a hijack, not a
   * default. When a USEABLE head already existed, put it back: the new key joins
   * the chain as an extra credential, and promoting it stays a deliberate second
   * action (the row's own pin-as-default button). A prior head that is SUSPECT or
   * operator-disabled is NOT defended — there, the new key taking over IS the
   * rotation the operator was reaching for.
   */
  let headPreserved: CredentialMeta | undefined;
  if (
    priorHead &&
    created?.active &&
    created.id !== priorHead.id &&
    store.capabilities.activate
  ) {
    const state = cb.getCredentialStateStore();
    const defensible = !(
      (priorHead.keyHashPrefix && state.isSuspect(providerId, priorHead.keyHashPrefix)) ||
      (priorHead.keyHashPrefix && state.isDisabled(providerId, priorHead.keyHashPrefix))
    );
    if (defensible) {
      try {
        headPreserved = await store.activate(priorHead.id);
        credential = store.listCredentials(providerId).find((a) => a.keyHashPrefix === prefix) ?? credential;
      } catch {
        headPreserved = undefined; // the sink kept the new head; the reply stays truthful
      }
    }
  }

  // The chain is boot-baked otherwise — without this swap a newly connected key
  // stays invisible to the per-request spread until the next gateway restart.
  await refreshProviderCredentialChain(registry, store, providerId);

  // NEW key material on a taken-down provider is the operator asking for it to
  // serve again, so the provider-level takedown lifts here — the ONE automatic
  // path in the ledger's lifecycle (ADR-0010). An idempotent reconnect (same
  // key, `deduped`) returned above, so re-pasting the parked key never clears a
  // deliberate takedown.
  const providerReEnabled = getProviderTakedownStore().enable(providerId);

  return {
    credential,
    deduped: false,
    ...(providerReEnabled ? { providerReEnabled } : {}),
    ...(headPreserved ? { headPreserved } : {}),
  };
}

/**
 * A plugin-supplied account name is advisory input to a NEW row, not an
 * operator-set label (ADR-0006 amendment): trim it the way the rename route
 * does and enforce the same 80-character ceiling. An empty or non-string value
 * means "no name" — the row stays unnamed rather than carrying a placeholder.
 */
function webLoginCredentialLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const label = value.replace(/\s+/g, ' ').trim();
  return label ? label.slice(0, 80) : undefined;
}

/**
 * Provider defs have ONE generation and ONE slot: the v2 shape in `providers`.
 * user-config owns the detail; the routes just call it.
 */

/**
 * Map store write failures to machine-readable replies (Decision 3: writes
 * fail LOUD — an opencode v2 WriteFailedError surfaces as a 5xx and NEVER falls back
 * to OcrStore). Returns the {status, body} descriptor for the caller's
 * `return reply.status(s).send(b)` — the one send per request stays on the
 * codebase's proven async pattern. Returns null for non-store errors →
 * callers keep the legacy 400 path. Response shape stays additive:
 * {success:false, error} preserved, reasonCode added.
 */
async function mapStoreWriteFailure(err: unknown): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const m = await import('../opencode/credentials/index.js');
  if (err instanceof m.WriteFailedError) {
    return { status: 502, body: { success: false, reasonCode: 'write_failed', error: errMessage(err) } };
  }
  if (err instanceof m.IntegrationUnmatchedError) {
    return {
      status: 409,
      body: {
        success: false,
        reasonCode: 'integration_unmatched',
        error: errMessage(err),
        knownIntegrations: err.knownIntegrationIds,
      },
    };
  }
  if (err instanceof m.CapabilityUnsupportedError) {
    // Any capability gate refusal (e.g. the sync engine's transient readonly v2 store).
    return { status: 409, body: { success: false, reasonCode: 'store_readonly', error: errMessage(err) } };
  }
  if (err instanceof m.StoreUnreadableError) {
    return { status: 500, body: { success: false, reasonCode: 'store_unreadable', error: errMessage(err) } };
  }
  return null;
}

// ─── Quota tracking ─────────────────────────────────────────────────────────

/**
 * The per-credential quota view riding the CredentialHealth overlay (every
 * credential-returning response, per the per-credential overlay contract). Present
 * ONLY when the credential's provider is COVERED (built-in table / adapter /
 * config entry); uncovered credentials carry no `quota` key at all — absence
 * means "not covered", which is deliberately NOT the same signal as the
 * `unverified` badge ("covered, no data yet").
 */
export interface CredentialQuotaView {
  /** Four-state badge: probed / declared / unverified / stale. */
  badge: QuotaBadgeState;
  source?: QuotaSource;
  plan?: string;
  windows: QuotaWindow[];
  verifiedAt?: number;
  lastFailureAt?: number;
  /** WHY the last attempt produced nothing (transport reason + HTTP status +
   *  the upstream's short message). Present whenever an attempt failed —
   *  including on a credential that never succeeded, where it is the ONLY honest
   *  answer to "covered, but empty". Display-only. */
  lastFailure?: QuotaProbeFailure;
  /** Entry that produced (or would produce) this — built-in id,
   *  `adapter:<id>`, or config `override:<id>` / `<pid>#<n>`. */
  entryId?: string;
  /** Effective cache window (ms) — the UI can render freshness honestly. */
  ttlMs?: number;
}

/** Compute the overlay for one provider credential, joining the live plan (coverage/TTL)
 *  with the store (snapshot + failure verdict). Undefined = provider not covered. */
function quotaViewFor(providerId: string, keyHashPrefix?: string): CredentialQuotaView | undefined {
  if (!keyHashPrefix) return undefined;
  // Operator-disabled providers are outside quota tracking: no badge, no
  // stored snapshot surfaced, until the provider is re-enabled.
  if (getProviderTakedownStore().isDisabled(providerId)) return undefined;
  const prober = getQuotaProber();
  // ttlMs is defined exactly when the LIVE plan covers the provider.
  const ttlMs = prober?.getTtlFor(providerId);
  const store = getQuotaStore();
  const stored = store.get(providerId, keyHashPrefix);
  // Retire old Zen percentage snapshots rather than presenting them as balance.
  const retiredZenProbe = providerId === 'opencode' && stored?.source === 'probed' && stored.entryId === 'opencode';
  const snap = retiredZenProbe ? undefined : stored;
  const failure = retiredZenProbe ? undefined : store.getFailure(providerId, keyHashPrefix);
  // Uncovered rows carry no quota key at all. With the prober OFF
  // (quota.enabled:false) nothing can ever become `unverified` — the honest
  // surface is then ONLY what a previous lifetime left on disk (entryId in
  // the tooltip names its origin), never a badge promising a future probe.
  if (ttlMs === undefined && !snap) return undefined;
  const ttl = ttlMs ?? DEFAULT_QUOTA_CACHE_TTL_MS;
  if (!snap) {
    // Covered but no numbers yet: `unverified` is the provenance state; the
    // failure verdict (when present) says WHY — `unverified` alone would read
    // as "waiting for the first sync" even for a 401 or a plan-level refusal.
    return {
      badge: 'unverified',
      windows: [],
      ttlMs: ttl,
      ...(failure ? { lastFailure: failure, lastFailureAt: failure.at } : {}),
    };
  }
  const badge = store.badgeState(providerId, keyHashPrefix, ttl);
  return {
    badge,
    source: snap.source,
    plan: snap.plan,
    windows: snap.windows,
    verifiedAt: snap.verifiedAt,
    lastFailureAt: snap.lastFailureAt,
    ...(failure ? { lastFailure: failure } : {}),
    entryId: snap.entryId,
    ttlMs: ttl,
  };
}

/**
 * Attributed usage for one (provider × credential) row from the trace ring.
 */
export interface ProviderCredentialQuotaUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  unpricedRequests: number;
}

/**
 * One row of the QUOTA PAGE directory (GET /api/admin/quota.credentials): every
 * CONNECTED provider credential — the bound credential store's credentials UNION the registry
 * chains and config-baked inference keys (display-safe prefixes only) — joined
 * with its quota view and its per-credential trace usage. This is the "all connected
 * credentials, each with its quota" cross-provider surface; ProvidersPage keeps the
 * per-credential inline badge, this page owns the overview.
 *
 * The store is the PRIMARY source on purpose (ADR-0009 §1): quota activation is
 * a credential concern, model registration is a routing concern. Enumerating
 * through `registry.getAllModels()` silently hid every connected provider whose
 * model list is still empty — the store has the keys, so the row must exist.
 */
export interface ProviderCredentialQuotaRow {
  providerId: string;
  keyHashPrefix: string;
  /** Operator-set credential name. ABSENT = unnamed — the console then shows
   *  the masked key (the same string the credentials list shows). A store
   *  machine id is never a display name. */
  label?: string;
  /** `maskSecret()` output for this credential — the sanctioned display-safe
   *  identity when no label is set (never the raw key). */
  maskedKey?: string;
  /** This row IS the provider's own CLI login (`cli-login`): it has no stored row and
   *  no operator-set name, so the console renders its fixed localized name. */
  machineLogin?: boolean;
  /** Live-plan coverage (built-in table / adapter / config entry). */
  covered: boolean;
  quota?: CredentialQuotaView;
  /** OpenCode pay-as-you-go observations, not the current workspace balance. */
  openCodeBilling?: { observedCostUsd?: number; lastPaymentFailureAt?: number };
  /** Attributed usage from the trace ring (undefined = nothing attributed
   *  yet — turns recorded before the attribution field, or chain-less). */
  usage?: ProviderCredentialQuotaUsage;
}

async function buildProviderCredentialQuotaRows(
  registry: ProviderRegistry,
  traceTracker: TraceTracker
): Promise<ProviderCredentialQuotaRow[]> {
  const rows = new Map<string, ProviderCredentialQuotaRow>();
  const add = (
    providerId: string,
    keyHashPrefix: string,
    label: string | undefined,
    maskedKey: string | undefined,
    /** The row IS the provider's own CLI login (no stored row, no name of its own). */
    machineLogin = false,
  ) => {
    const id = providerCredentialKey(providerId, keyHashPrefix);
    if (rows.has(id)) return;
    rows.set(id, {
      providerId,
      keyHashPrefix,
      ...(label ? { label } : {}),
      ...(maskedKey ? { maskedKey } : {}),
      ...(machineLogin ? { machineLogin: true } : {}),
      covered: getQuotaProber()?.getPlan().byProvider.has(providerId) ?? false,
      quota: quotaViewFor(providerId, keyHashPrefix),
      ...(providerId === 'opencode' || providerId === 'opencode-go' ? { openCodeBilling: {} } : {}),
    });
  };

  // 1. The bound credential store — the primary source. Connected providers are
  //    credential-store rows, NOT model rows: a provider whose defs node has no
  //    models yet can still hold keys, and those keys still carry quota.
  try {
    const { getCredentialStore } = await import('../opencode/credentials/index.js');
    const store = await getCredentialStore();
    let overview: { providerId: string }[] = [];
    try {
      overview = store.credentialsOverview();
    } catch {
      // Unreadable store: the registry fallback below still lists what boot saw.
      overview = [];
    }
    for (const o of overview) {
      let metas: CredentialMeta[] = [];
      try {
        metas = store.listCredentials(o.providerId);
      } catch {
        continue;
      }
      // The login the plugin owns is a quota subject once the operator CLAIMED it
      // (the machine-login row the connect door writes) — whether or not this
      // provider also takes OCR keys; a plugin that ignores keys stops here.
      if (providerMayUseLocalLogin(o.providerId) && metas.some((m) => m.machineLogin)) {
        add(o.providerId, CLI_LOGIN_QUOTA_PREFIX, undefined, undefined, true);
      }
      if (providerUsesCliLogin(o.providerId)) continue;
      for (const m of metas) {
        if (!m.keyHashPrefix) continue;
        // The machine-login marker is NOT a second account: the `cli-login` row above
        // already represents it, and probing it would send a marker as a token.
        if (m.machineLogin) continue;
        add(o.providerId, m.keyHashPrefix, m.label, m.maskedKey);
      }
    }
  } catch {
    // Store bind unavailable (mock boot / early boot) — registry-only rows.
  }

  // 2. Registry view: boot-baked chains, plus the config-baked inference key
  //    when a provider registered no chain (the chain-less degeneracy). Union
  //    with (1) — `add` dedupes by provider-credential key, so a store row keeps its identity.
  for (const m of registry.getAllModels()) {
    // No machine-login row here ON PURPOSE: the machine login lives only in the
    // credential store (the connect door is its only writer), so step 1 already
    // covers every claimed login. A registry fallback would re-enable monitoring for
    // a login the operator never claimed — a loaded plugin is a capability, not a
    // credential (ADR-0009 amendment 2026-12-09).
    if (providerUsesCliLogin(m.provider)) continue;
    const chain = registry.getCredentialChain(m.provider) ?? [];
    // The machine-login marker is not a probeable credential and not a second account:
    // `cli-login` above already stands for it, and probing it would send a marker as a
    // token. Skip it here exactly as the store view above does.
    for (const c of chain) {
      if (isMachineLoginValue(c.key)) continue;
      add(m.provider, c.keyHashPrefix, c.label, maskSecret(c.key));
    }
    if (chain.length === 0) {
      const baked = registry.getProviderConfig(m.provider)?.apiKey;
      if (baked && !isMachineLoginValue(baked)) {
        add(m.provider, keyHashPrefix(baked), undefined, maskSecret(baked));
      }
    }
  }

  // Per-credential usage join (trace ring GROUP BY provider×prefix).
  const usageRows = traceTracker.getProviderCredentialUsageStats();
  for (const row of usageRows) {
    const target = rows.get(providerCredentialKey(row.provider, row.keyHashPrefix));
    if (target) {
      if (target.openCodeBilling && row.openCodeBalanceCostUsd !== undefined) {
        target.openCodeBilling.observedCostUsd = row.openCodeBalanceCostUsd;
      }
      target.usage = {
        requests: row.requests,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cachedTokens: row.cachedTokens,
        costUsd: row.costUsd,
        unpricedRequests: row.unpricedRequests,
      };
    }
  }
  for (const event of getQuotaEventLog().list()) {
    if (event.statusCode !== 402 || !event.keyHashPrefix) continue;
    const billing = rows.get(providerCredentialKey(event.providerId, event.keyHashPrefix))?.openCodeBilling;
    if (billing && (billing.lastPaymentFailureAt ?? -Infinity) < event.ts) {
      billing.lastPaymentFailureAt = event.ts;
    }
  }
  // Operator-disabled providers are outside quota tracking: their credentials
  // keep stored snapshots on disk but render no directory row while disabled.
  const takedowns = getProviderTakedownStore();
  return [...rows.values()]
    .filter((row) => !takedowns.isDisabled(row.providerId))
    .sort(
      (a, b) => a.providerId.localeCompare(b.providerId) || a.keyHashPrefix.localeCompare(b.keyHashPrefix)
    );
}

// ---------------------------------------------------------------------------
// Per-credential write surface (activate / rename / disconnect routes)
// ---------------------------------------------------------------------------

/** Masked credential meta + the store-status overlay keys (badge shape). */
type CredentialHealth = CredentialMeta & {
  suspect: boolean;
  openModelBreakers: number;
  cooldownUntilMs?: number;
  /** Operator takedown (the `disabled` section of the credential state file). */
  disabled: boolean;
  /** The operator's note attached at takedown time — display only, only when disabled. */
  disabledReason?: string;
  /** Outbound rate-limit rules active for THIS credential (config `credentials:` overlay). */
  limits?: RateLimitRule[];
  /** Quota tracking overlay — present only when the provider is
   *  covered; absence != `unverified` badge. */
  quota?: CredentialQuotaView;
};

/** 404 body shared by the guard (pre-write) and the race catch (post-delete churn). */
function credentialNotFoundBody(credentialId: string, providerId: string): Record<string, unknown> {
  return {
    status: 'error',
    success: false,
    reasonCode: 'credential_not_found',
    error: `credential '${credentialId}' is not listed under provider '${providerId}'`,
  };
}

/**
 * Apply a `pullPattern` edit from the provider create/update routes to
 * config.yaml's catalog.autoPullPatterns (the per-provider auto-pull
 * whitelist). Presence semantics: string = set (blank clears), undefined =
 * untouched. The whitelist lives in the ROUTER config, never in the defs
 * file — opencode v2 nodes must stay decoder-clean (ADR-0010). Returns the
 * saveConfig result so callers surface a failed config.yaml write (400).
 */
function applyAutoPullPatternEdit(id: string, raw: unknown): { success: boolean; error?: string } {
  if (raw === undefined) return { success: true };
  const current = loadConfig().catalog ?? {};
  const patterns = { ...(current.autoPullPatterns ?? {}) };
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value) patterns[id] = value;
  else delete patterns[id];
  return saveConfig({ catalog: { ...current, autoPullPatterns: patterns } });
}

/** Capability-gate refusal (Decision 1: branch on flags, never on `kind` — the
 *  ocr store passes with activate/rename=true; OpencodeV2Store-readonly refuses). */
function capabilityRefusalBody(capability: 'activate' | 'rename' | 'reorder' | 'weight'): Record<string, unknown> {
  return {
    status: 'error',
    success: false,
    reasonCode: 'capability_unsupported',
    error: `${capability} unsupported on the bound credential store (capabilities.${capability} is false)`,
  };
}

/**
 * Cross-check guard: credentialId MUST name an credential the bound store lists
 * under :providerId — no blind passthrough of arbitrary ids to store methods
 * (OcrStore.activate would otherwise happily touch another provider's row).
 * The pre-write meta is returned because disconnect needs the keyHashPrefix
 * BEFORE deletion (Decision 5: SUSPECT state is anchored on key material).
 */
async function guardStoreCredential(
  store: CredentialStore,
  providerId: string,
  credentialId: string
): Promise<{ ok: true; meta: CredentialMeta } | { ok: false; status: number; body: Record<string, unknown> }> {
  let metas: CredentialMeta[];
  try {
    metas = store.listCredentials(providerId);
  } catch (err) {
    const failure = await mapStoreWriteFailure(err); // StoreUnreadableError → 500 store_unreadable
    if (failure) return { ok: false, status: failure.status, body: { status: 'error', ...failure.body } };
    return { ok: false, status: 500, body: { status: 'error', success: false, error: errMessage(err) } };
  }
  const meta = metas.find((a) => a.id === credentialId);
  if (!meta) return { ok: false, status: 404, body: credentialNotFoundBody(credentialId, providerId) };
  return { ok: true, meta };
}

async function mapCredentialWriteFailure(
  err: unknown,
  providerId: string,
  credentialId: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  const m = await import('../opencode/credentials/index.js');
  if (err instanceof m.CredentialNotFoundError) {
    return { status: 404, body: credentialNotFoundBody(credentialId, providerId) };
  }
  const failure = await mapStoreWriteFailure(err);
  if (failure) return { status: failure.status, body: { status: 'error', ...failure.body } };
  return { status: 500, body: { status: 'error', success: false, error: errMessage(err) } };
}

/**
 * Does this text describe a CREDENTIAL refusal (rather than any other failure)?
 *
 * `connect-local` closes the door only on evidence of a dead login. A transport
 * fault must not be read as one: judging it "not connected" would strand an
 * operator whose lane is actually fine, and the def is already written — the
 * cheaper mistake is to let them through. Erring toward false-negative (a broken
 * lane reported as connected) is the documented preference: a working provider
 * wrongly refused has no escape hatch, a broken one can be retried or disconnected.
 */
const UNAUTH_REFUSAL_RE =
  /not logged in|log\s?in|unauthoriz|\b401\b|\b403\b|access[_\s-]?token|invalid[_\s-]?token|token[_\s-]?(?:expired|invalid|rejected)|credential/i;

/**
 * Masked provider views from the BOUND store (listProviders for every
 * non-opencode-v1-sink binding): config providers from the defs file ∪ store
 * credentials, in the existing OpenCodeProviderView shape — no new shape.
 * Raw keys never enter the view (CredentialMeta is masked by interface
 * contract; Decision 1 risk branch).
 */
async function storeProviderViews(store: CredentialStore, lang?: string): Promise<OpenCodeProviderView[]> {
  const { listConfigProviders } = await import('../opencode/user-config.js');
  const views = listConfigProviders();
  // Per-provider auto-pull whitelist rides the view (edit dialog prefills from it).
  const patterns = loadConfig().catalog?.autoPullPatterns ?? {};
  for (const v of views) v.autoPullPattern = patterns[v.id];
  // Position reference for the stable ordering applied at the end of this function.
  const configOrder = views.map((v) => v.id);
  const byId = new Map<string, OpenCodeProviderView>(views.map((v) => [v.id, v]));
  for (const overview of store.credentialsOverview()) {
    let metas: CredentialMeta[] = [];
    try {
      metas = store.listCredentials(overview.providerId);
    } catch {
      continue; // per-provider unreadable detail: the status endpoint carries it loudly
    }
    const shown =
      metas.find((a) => a.active && a.routable) ??
      metas.find((a) => a.routable) ??
      metas.find((a) => a.active) ??
      metas[0];
    const existing = byId.get(overview.providerId);
    const badge =
      shown && shown.type !== 'unknown' ? { type: shown.type as OpenCodeProviderView['auth']['type'] } : {};
    if (existing) {
      existing.auth = {
        ...existing.auth,
        connected: existing.auth.connected || metas.length > 0,
        ...badge,
        ...(shown?.maskedKey ? { keyMasked: shown.maskedKey } : {}),
        // inline stays the labeled source only while the store has no key
        inline: existing.auth.inline && !metas.some((a) => a.routable),
      };
    } else {
      byId.set(overview.providerId, {
        id: overview.providerId,
        models: [],
        auth: { connected: true, ...badge, ...(shown?.maskedKey ? { keyMasked: shown.maskedKey } : {}) },
      });
    }
  }
  // Plugin-preset overlay: the def's stored name is a single localeless string,
  // so the localized display name (+logo) comes from the owning plugin manifest.
  {
    const { pluginPresetCatalogEntries } = await import('../plugins/host.js');
    for (const preset of await pluginPresetCatalogEntries(lang)) {
      const v = byId.get(preset.id);
      if (v) {
        // localize only the name the preset itself registered — an operator
        // rename (providers.json is operator-owned, ADR-0010) stays untouched
        if (!v.name || v.name === preset.defaultName || v.name === preset.name) v.name = preset.name;
        if (preset.logo && !v.logo) v.logo = preset.logo;
        v.authTypes = preset.authTypes;
        v.keyHint = preset.keyHint;
        // Credential-less preset: the def is the connection. Drop any stored
        // key from the card summary so the console does not offer another one.
        if (Array.isArray(preset.authTypes) && preset.authTypes.includes('none') && !preset.authTypes.some((t) => t === 'key' || t === 'webLogin')) {
          v.auth = { connected: true };
        }
      }
    }
  }
  return [...byId.values()].sort((a, b) => {
    // DETERMINISTIC grid order. `store.credentialsOverview()` yields credential-table
    // order (`active DESC, time_updated DESC`), so appending store-only providers
    // in that order makes a provider JUMP to the front of the grid every time a
    // key is added to it. Config-defined providers keep their author-defined
    // defs-file sequence; store-only providers (no defs node) follow, alphabetically.
    const ra = configOrder.indexOf(a.id);
    const rb = configOrder.indexOf(b.id);
    if (ra !== rb) return (ra < 0 ? Number.MAX_SAFE_INTEGER : ra) - (rb < 0 ? Number.MAX_SAFE_INTEGER : rb);
    if (ra < 0) return a.id.localeCompare(b.id);
    return 0;
  });
}

interface PurgeSummary {
  attempted: number;
  removed: number;
  /**
   * P1-3 response contract (frontend renders these as an error toast):
   * `{credentialId, reason}` + additive machine-readable `reasonCode`
   * ('store_readonly' | 'write_failed' | 'disconnect_failed').
   */
  failed: { credentialId: string; reason: string; reasonCode: 'store_readonly' | 'write_failed' | 'disconnect_failed' }[];
}

/** Map a purge disconnect failure to its machine-readable code (P1-3). */
async function purgeFailureCode(e: unknown): Promise<PurgeSummary['failed'][number]['reasonCode']> {
  const m = await import('../opencode/credentials/index.js');
  if (e instanceof m.CapabilityUnsupportedError) return 'store_readonly';
  if (e instanceof m.WriteFailedError || e instanceof m.StoreUnreadableError) return 'write_failed';
  return 'disconnect_failed';
}

/**
 * Provider-wide credential purge via the bound store:
 * provider-wide disconnect is a UI-level LOOP over per-credential disconnects
 * (not an interface primitive) — per-credential failures are collected into the
 * response detail, never dropped.
 */
async function purgeProviderCredentials(store: CredentialStore, id: string): Promise<PurgeSummary> {
  const failed: PurgeSummary['failed'] = [];
  let removed = 0;
  if (!store.capabilities.multiCredential) {
    // single-credential store (capability branch, Decision 1): the provider id addresses the sole credential
    try {
      await store.disconnect(id);
      removed = 1;
    } catch (e) {
      failed.push({ credentialId: id, reason: errMessage(e), reasonCode: await purgeFailureCode(e) });
    }
    store.invalidate();
    return { attempted: 1, removed, failed };
  }
  const metas = store.listCredentials(id);
  for (const meta of metas) {
    try {
      await store.disconnect(meta.id);
      removed += 1;
    } catch (e) {
      // Decision 8 + P1-3: honest per-credential result, machine-readable code.
      // An opencode v2-readonly binding fails HERE for every credential — loudly, through
      // failed[] (reasonCode store_readonly), never a silent removed=0.
      failed.push({ credentialId: meta.id, reason: errMessage(e), reasonCode: await purgeFailureCode(e) });
    }
  }
  store.invalidate();
  return { attempted: metas.length, removed, failed };
}

/**
 * Provider takedown lifecycle terminus: once NOTHING remains for the id (no
 * defs node, no credential), drop the ledger row — a later connect reuses the
 * id enabled. A partial state (either side still present) keeps the takedown.
 */
function dropTakedownWhenProviderGone(providerId: string, store: CredentialStore): void {
  try {
    if (!getProviderNodeById(providerId) && store.listCredentials(providerId).length === 0) {
      getProviderTakedownStore().enable(providerId);
    }
  } catch {
    // unreadable store: keep the takedown (safer than a silent re-enable)
  }
}

/**
 * P1-3 outcome flip: whenever the purge ATTEMPTED credentials but did not
 * remove them all, the response must NOT claim success. HTTP stays 200 (the
 * flip is additive: {status:'ok', success:boolean, message, purge} — the
 * frontend renders purge.failed as an error toast). An opencode v2-readonly binding
 * lands here too: every disconnect throws CapabilityUnsupportedError ->
 * failed[] reasonCode 'store_readonly', never a silent removed=0.
 */
function purgeOutcomeMessage(purge: PurgeSummary, id: string, configNodeRemoved: boolean): { success: boolean; message: string } {
  const complete = purge.attempted === 0 || purge.removed >= purge.attempted;
  if (complete) {
    // attempted===0 is success but NOT a credential removal claim: the store
    // simply showed no credential rows for this id. Say so instead of the bare
    // "'x' removed" the full-purge case uses.
    const noun = configNodeRemoved ? `Provider '${id}' removed` : `Credential entry '${id}' removed`;
    return {
      success: true,
      message: purge.attempted === 0 ? `${noun} (0 credentials visible to clear)` : noun,
    };
  }
  const codes = purge.failed.map((f) => `${f.credentialId}: ${f.reasonCode}`).join('; ');
  const head = configNodeRemoved
    ? `Provider '${id}' config removed but the credential purge FAILED`
    : `Credential purge for '${id}' FAILED`;
  return { success: false, message: `${head} (${purge.removed}/${purge.attempted} credentials removed): ${codes}` };
}

export function registerConsoleRoutes(
  app: FastifyInstance,
  registry: ProviderRegistry,
  orchestrator: PipelineOrchestrator
): void {
  const candidateDistDirs = [
    path.resolve(process.cwd(), 'frontend/dist'),
    path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../../frontend/dist'),
  ];
  const FRONTEND_DIST = candidateDistDirs.find((p) => fs.existsSync(p)) || path.resolve(process.cwd(), 'frontend/dist');

  // 1. Static Asset Serving from frontend/dist/assets — production vite
  // builds use base '/admin/' so HTML references /admin/assets/* below.
  app.get('/admin/assets/:file', async (req: any, reply: any) => {
    const file = req.params.file;
    // Path traversal guard: the router percent-decodes :file, so "..%2f" arrives
    // as "../". Reject separators/dot-segments outright (asset names are flat
    // hashed filenames like "index-CeY-Ig7t.js").
    if (!file || file.includes('/') || file.includes('\\') || file.includes('..') || file.includes('\0')) {
      return reply.status(400).send('Bad Request');
    }
    const filePath = path.join(FRONTEND_DIST, 'assets', file);
    // Defense in depth: the resolved path must stay inside the assets dir.
    if (!path.resolve(filePath).startsWith(path.join(FRONTEND_DIST, 'assets') + path.sep)) {
      return reply.status(400).send('Bad Request');
    }
    if (fs.existsSync(filePath)) {
      // Hashed filenames → safe to cache forever; a rebuild produces new names.
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      if (file.endsWith('.js')) reply.type('application/javascript');
      else if (file.endsWith('.css')) reply.type('text/css');
      else if (file.endsWith('.svg')) reply.type('image/svg+xml');
      else if (file.endsWith('.json')) reply.type('application/json');
      else if (file.endsWith('.woff2')) reply.type('font/woff2');
      else if (file.endsWith('.woff')) reply.type('font/woff');
      else if (file.endsWith('.ttf')) reply.type('font/ttf');
      return reply.send(fs.readFileSync(filePath));
    }
    return reply.status(404).send('Not Found');
  });

  // 1b. Public assets copied verbatim from frontend/public (Vite emits them at
  // the dist root). The hashed `assets/` handler above covers bundles only —
  // without this route the SPA wildcard below answers the request with
  // index.html, so every bundled logo silently fell back to remote art (or a
  // monogram) in production/desktop builds. Names are stable (not
  // content-hashed), so the response is stored but revalidated: a strong
  // content ETag turns an unchanged glyph into a body-less 304.
  //
  // Two directories ride the same handler: provider glyphs (catalog rows) and
  // model-family glyphs (installed-models rows, see fetch-model-logos.ts).
  const PUBLIC_MIME: Record<string, string> = {
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8',
    '.webmanifest': 'application/manifest+json',
  };
  const servePublicAsset = (dirName: string) =>
    async (req: FastifyRequest<{ Params: { file: string } }>, reply: FastifyReply) => {
      const file = req.params.file;
      if (!file || file.includes('/') || file.includes('\\') || file.includes('..') || file.includes('\0')) {
        return reply.status(400).send('Bad Request');
      }
      const dir = path.join(FRONTEND_DIST, dirName);
      const filePath = path.join(dir, file);
      if (!path.resolve(filePath).startsWith(path.resolve(dir) + path.sep)) {
        return reply.status(400).send('Bad Request');
      }
      const mime = PUBLIC_MIME[path.extname(file).toLowerCase()];
      if (!mime || !fs.existsSync(filePath)) return reply.status(404).send('Not Found');
      const body = fs.readFileSync(filePath);
      const etag = `"${createHash('sha1').update(body).digest('base64url')}"`;
      reply.header('Cache-Control', 'no-cache').header('ETag', etag);
      const inm = req.headers['if-none-match'];
      if (inm) {
        const matched = (Array.isArray(inm) ? inm : [inm])
          .join(',')
          .split(',')
          .some((tag) => {
            const value = tag.trim();
            return value === '*' || (value.startsWith('W/') ? value.slice(2) : value) === etag;
          });
        if (matched) return reply.status(304).send();
      }
      return reply.type(mime).send(body);
    };
  app.get('/admin/provider-logos/:file', servePublicAsset('provider-logos'));
  app.get('/admin/model-logos/:file', servePublicAsset('model-logos'));

  // 2. React SPA HTML Handler
  const handleHtml = async (_req: any, reply: any) => {
    const indexHtmlPath = path.join(FRONTEND_DIST, 'index.html');
    if (fs.existsSync(indexHtmlPath)) {
      // no-cache: the HTML references hashed asset names — always re-fetch it so
      // a rebuilt frontend is picked up on a normal refresh (no hard-reload needed).
      return reply.type('text/html').header('Cache-Control', 'no-cache').send(fs.readFileSync(indexHtmlPath, 'utf8'));
    }
    return reply.type('text/html').send(`
      <!DOCTYPE html>
      <html>
        <head><title>OmniCellRouter Gateway Console</title></head>
        <body style="background:#09090b;color:#f4f4f5;font-family:sans-serif;padding:40px;text-align:center;">
          <h2>⚡ OmniCellRouter Gateway Console</h2>
          <p style="color:#a1a1aa;">The web console assets have not been built yet.</p>
          <p>Please run <code style="color:#06b6d4;background:rgba(255,255,255,0.1);padding:4px 8px;border-radius:4px;">npm run build:frontend</code> to build the React application.</p>
        </body>
      </html>
    `);
  };

  // Everything under /admin/ is the console. Wildcard registration (not an
  // explicit page list) makes a new React page impossible to 401/404 on
  // browser refresh — App.tsx stays the single source of truth for pages.
  // Router specificity: the parametric /admin/assets/:file handler above
  // outranks this wildcard, so hashed build assets hit the static handler.
  app.get('/admin', handleHtml);
  app.get('/admin/*', handleHtml);

  // `/` is an entry redirect, not a page: land on the console prefix.
  app.get('/', async (_req: any, reply: any) => reply.redirect('/admin/', 301));

  // 3. Status Aggregation API for Console
  const handleStatus = async () => {
    const cbManager = registry.getCircuitBreakerManager();
    // `modelCredentials` is additive: the model-only counts above
    // stay exactly as every existing consumer reads them; the guardrails view
    // renders the model-credential layer from this block.
    // `rules` is additive too (circuit-breaker rules spec): the EFFECTIVE
    // (startup-resolved) ruleset + the five-switch banner state the /guardrails
    // page renders ("automatic tripping: on / partly off / all off / shadow").
    // Saved rule edits hot-apply on every config save (handleSaveConfig →
    // manager.applyConfig swaps rule sets, never live state machines).
    const cbSummary = {
      ...cbManager.getSummary(),
      modelCredentials: cbManager.getModelCredentialSummary(),
      rules: cbManager.getRulesStatus(),
      // Static read-only reference: the classifier's fixed error-class mapping
      // (ADR-0004 §1), single-sourced from CLASSIFIER_TAXONOMY. The console's
      // breaker-rules page renders it to explain what each rule's `auto` scope
      // resolves to and why e.g. 415 never trips while 403 counts. Additive:
      // older gateways omit it and the panel stays hidden.
      classifier: CLASSIFIER_TAXONOMY,
    };
    const metrics = orchestrator.getTracker().getStats();
    const config = loadConfig();

    // Runtime credential directory (hash prefixes ONLY — the same display-safe
    // form breaker snapshots already carry): lets the guardrails view name an
    // orphan breaker's owner (e.g. the inline config-baked default credential, which
    // lives outside the store roster) instead of a bare #hash. Union of the
    // bound store (the connected roster — independent of model registration)
    // and the registry chains, so a connected-but-model-less provider is named
    // here too.
    const credentialHashes: { provider: string; keyHashPrefix: string }[] = [];
    const seenHashes = new Set<string>();
    const pushHash = (provider: string, keyHashPrefix: string) => {
      const id = `${provider}#${keyHashPrefix}`;
      if (seenHashes.has(id)) return;
      seenHashes.add(id);
      credentialHashes.push({ provider, keyHashPrefix });
    };
    try {
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const store = await getCredentialStore();
      for (const o of store.credentialsOverview()) {
        for (const meta of store.listCredentials(o.providerId)) {
          if (meta.keyHashPrefix) pushHash(o.providerId, meta.keyHashPrefix);
        }
      }
    } catch {
      // Unreadable/unbound store — registry rows below still name what boot saw.
    }
    for (const m of registry.getAllModels()) {
      for (const c of registry.getCredentialChain(m.provider) ?? []) pushHash(m.provider, c.keyHashPrefix);
    }

    return {
      status: 'ok',
      // Runtime version of THIS gateway process — the console shows it as the
      // "Gateway Console vX" tag, so a stale cached bundle can't misreport.
      version: APP_VERSION,
      timestamp: new Date().toISOString(),
      // Active environment (book-set) — name + resolved config path only;
      // console env-switching UI lands in Phase 3.
      env: {
        name: resolveEnvName(),
        configPath: getEnvPaths().configPath,
      },
      // Actual listening port (config.yaml `port` is the single source of truth)
      // so the console header shows the real gateway port instead of a literal.
      metrics,
      port: config.port,
      circuitBreakers: cbSummary,
      credentialHashes,
      registeredModelsCount: registry.getAllModels().length,
      // Inbound ingress-proxy runtime status (see ingress-proxy/status.ts) —
      // the Proxy Access page polls this to show running / failed / pending.
      ingressProxy: {
        enabled: Boolean(config.ingressProxy?.enabled),
        // ADR-0019: a disabled upstream verification is a standing risk, so the
        // console states it next to the runtime status instead of hiding it in
        // a YAML comment.
        upstreamInsecure: config.ingressProxy?.upstreamTls?.insecure === true,
        ...getIngressProxyStatus(),
      },
      // Lightweight TUN capture summary: pure in-memory / cached-file reads,
      // never spawns OS proxy probes (powershell / networksetup / gsettings).
      // Drives the console-wide TunRestartNotice strip on the existing 3s poll.
      globalProxy: {
        tun: {
          selected: readTunCaptureState() !== null || readChosenGlobalProxyMode() === 'tun',
          active: isTunCaptureActive(),
          restoring: isTunRestoreInFlight(),
        },
      },
    };
  };

  app.get('/api/admin/status', handleStatus);

  // 3'. Client roster — split from /api/admin/status so the console's 3s
  // status poll never runs the roster's subprocess version probes (kimi /
  // openclaw `--version`, worst-case 5s timeout each). Only the Clients page
  // and the Overview card fetch this, on demand.
  // `?refresh=1` bypasses the roster SWR cache — the Clients page's manual
  // "Refresh Status" button must never serve a stale snapshot.
  app.get('/api/admin/clients', async (req) => {
    const refresh = (req.query as Record<string, string | undefined>).refresh === '1';
    // The activity ledger rides along per row (lastActiveAt / lastSetupAt);
    // SORTING stays on the console — the CLI's roster table must keep the
    // registry order regardless of live traffic.
    const activity = clientActivitySnapshot();
    return {
      status: 'ok',
      clients: (await getAllClientStatuses({ refresh })).map((c) => {
        const issue =
          getFollowCatalogIssue(c.name) ||
          (c.catalogPlugin ? getFollowCatalogIssue(c.catalogPlugin) : undefined);
        return {
          ...c,
          ...(activity[c.name] ?? {}),
          ...(issue?.status === 'pending' || isFollowCatalogPending(c.name) ||
          (c.catalogPlugin && isFollowCatalogPending(c.catalogPlugin))
            ? { followCatalogPending: true }
            : {}),
          ...(issue
            ? {
                followCatalogIssue: {
                  status: issue.status,
                  reason: issue.reason,
                },
              }
            : {}),
        };
      }),
    };
  });

  // The ONLY trigger for a client update check (ADR-0047): roster reads answer
  // from cache and never dial a registry. Display-only: it never installs or
  // upgrades anything, it only asks the declared sources.
  app.post('/api/admin/clients/update-check', async () => ({
    status: 'ok',
    updates: await checkClientUpdatesNow(),
  }));

  app.get('/api/admin/clients/follow-catalog-sync', async () => ({
    status: 'ok',
    ...getFollowCatalogSyncState(),
  }));
  app.post('/api/admin/clients/follow-catalog-sync/retry', async (req) => {
    const body = (req.body || {}) as { acknowledgeRunning?: boolean };
    const run = await retryFollowCatalogPending({
      acknowledgeRunning: body.acknowledgeRunning === true,
    });
    return { status: 'ok', ...run };
  });
  // 3A1'. Release update check — display-only and cached in-process. The
  // first console read starts the GitHub call in the background and answers
  // `checking: true`; the console polls until the snapshot settles. A stale
  // entry (success or failure TTL) triggers the next background refresh here,
  // so every console load is an opportunity to learn about a new release
  // without any request ever waiting on api.github.com.
  app.get('/api/admin/update-check', async () => ({ status: 'ok', ...getUpdateChecker().status() }));

  // 3A2. Ingress-proxy access log: every NON-intercepted HTTP exchange plus
  // CONNECT tunnel decisions (ingress-proxy/access-log.ts — memory ring backed
  // by persisted daily JSONL under <ocrHome>/ingress-proxy/access-log/; binary
  // bodies land as raw files referenced by reqBodyFile/resBodyFile). Newest
  // first; the Proxy Access page renders it.
  type BodyToken = { k: 'p' | 'g'; r: string; d?: string };
  const mintBodyToken = (t: BodyToken): string => Buffer.from(JSON.stringify(t), 'utf8').toString('base64url');
  const bodyTokenOf = (ref: unknown, decoder?: string): string | undefined =>
    typeof ref === 'string' && ref !== ''
      ? mintBodyToken(decoder ? { k: 'g', r: ref, d: decoder } : { k: 'p', r: ref })
      : undefined;
  const resolveBodyPath = (token: string): string | null => {
    let t: BodyToken;
    try {
      t = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as BodyToken;
    } catch {
      return null;
    }
    if (t?.k === 'p' && typeof t.r === 'string') return proxyAccessBodyPath(t.r);
    if (t?.k === 'g' && typeof t.r === 'string' && typeof t.d === 'string' && getGatewayById(t.d)) {
      return bodyPath(t.d, t.r);
    }
    return null;
  };
  // 3A2. THE ONE traffic-timeline endpoint — the console never addresses a
  // subsystem, it declares a SCOPE and the backend federates:
  //   scope=live    → memory ring (proxy access log) + every plugin gateway's
  //                   tail feed, interleaved by timestamp, newest first.
  //   scope=history → the PERSISTED federated scan: proxy day JSONL
  //                   (`persistDays` retention) + each plugin feed's day
  //                   JSONL, merged, paged — one exact total across sources.
  // Both scopes share one row shape (a discriminated union on `source`), so
  // the console renders one table and one pager whatever the scope. Filters
  // (kind/method/status/host) bind history server-side; live filters stay in
  // the console (the ring is already fully resident there).
  /** Timestamp of a timeline row in ms — proxy rows carry epoch ms, plugin
   *  rows an ISO string; 0 when unparsable (sorts to the oldest end). */
  const tsOf = (r: TimelineRow): number =>
    'ev' in r ? (r.ev as { ts?: number }).ts ?? 0 : Date.parse((r.ex as { ts?: string }).ts ?? '') || 0;
  type TimelineRow =
    | { source: 'proxy'; ev: Record<string, unknown> }
    | { source: string; ex: Record<string, unknown> };
  app.get('/api/admin/proxy/ingress/log', async (req) => {
    const q = req.query as Record<string, string | undefined>;

    if (q.scope === 'history') {
      const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
      const pageNo = Math.max(Number(q.page) || 1, 1);
      const kindF = q.kind ?? '';
      const methodF = q.method ?? '';
      const statusF = q.status ?? '';
      const hostF = (q.host ?? '').toLowerCase();

      const rows: Array<
        | { source: 'proxy'; tsMs: number; ev: ProxyAccessEvent }
        | { source: string; tsMs: number; ex: TrafficExchange }
      > = [];
      for (const ev of await readProxyAccessHistory({
        kind: kindF || undefined,
        method: methodF || undefined,
        status: statusF || undefined,
        host: hostF || undefined,
      })) {
        rows.push({ source: 'proxy', tsMs: ev.ts, ev });
      }
      for (const { id } of trafficDecoders()) {
        const dir = path.join(trafficRoot(), id);
        let files: string[] = [];
        try {
          files = fs.readdirSync(dir).filter((f) => PLUGIN_DAY_FILE_RE.test(f)).sort().reverse();
        } catch {
          continue; // fresh plugin / unreadable feed dir — no history from it
        }
        for (const f of files) {
          let lines: string[] = [];
          try {
            lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n');
          } catch {
            continue;
          }
          for (const line of lines) {
            if (!line) continue;
            let ex: TrafficExchange;
            try {
              ex = JSON.parse(line) as TrafficExchange;
            } catch {
              continue; // torn final line (crash mid-append) skips one row
            }
            if (methodF && ex.method !== methodF) continue;
            if (hostF && (ex.authority ?? '').toLowerCase() !== hostF) continue;
            // Plugin rows are HTTP by definition (the console's `kindOf`):
            // a CONNECT/WS filter excludes them, and a status filter prunes
            // them — otherwise the federated total counts rows the delete
            // path (and the rendered table) never includes.
            if (kindF && kindF !== 'http') continue;
            if (statusF && String(ex.status ?? '') !== statusF) continue;
            rows.push({ source: id, tsMs: Date.parse(ex.ts ?? '') || 0, ex });
          }
        }
      }
      rows.sort((a, b) => b.tsMs - a.tsMs);
      const total = rows.length;
      const pages = Math.max(Math.ceil(total / limit), 1);
      const slice = rows.slice((pageNo - 1) * limit, (pageNo - 1) * limit + limit);
      // Read-time decode is PAGE-scoped: dissect + hex previews only for the
      // rows actually returned, never for the whole scan.
      return {
        status: 'ok',
        rows: slice.map((r) =>
          'ev' in r
            ? {
              source: 'proxy' as const,
              ev: { ...r.ev, reqBodyToken: bodyTokenOf(r.ev.reqBodyFile), resBodyToken: bodyTokenOf(r.ev.resBodyFile) },
            }
            : { source: r.source, ex: decoratePluginRow(r.source, r.ex) }
        ),
        total,
        page: pageNo,
        pages,
      };
    }

    // scope=live (default) — the merged tail: ring + every plugin feed tail.
    const s = proxyAccessLogSettings();
    const rows: TimelineRow[] = [];
    const hiddenProxy = liveHiddenProxyIds();
    for (const e of listProxyAccessEvents()) {
      if (hiddenProxy.has(e.id)) continue;
      rows.push({ source: 'proxy', ev: { ...e, reqBodyToken: bodyTokenOf(e.reqBodyFile), resBodyToken: bodyTokenOf(e.resBodyFile) } });
    }
    for (const { id } of trafficDecoders()) {
      const gw = getGatewayById(id);
      if (!gw || (claimsWildcard(gw) && typeof gw.dissect !== 'function')) continue;
      const dir = path.join(trafficRoot(), id);
      const events: TrafficExchange[] = [];
      try {
        if (fs.existsSync(dir)) {
          const files = fs.readdirSync(dir).filter((f) => PLUGIN_DAY_FILE_RE.test(f)).sort().reverse();
          for (const f of files) {
            if (events.length >= TRAFFIC_TAIL) break;
            const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean);
            for (let i = lines.length - 1; i >= 0 && events.length < TRAFFIC_TAIL; i--) {
              try {
                events.push(JSON.parse(lines[i]) as TrafficExchange);
              } catch {
                continue; // a torn final line (crash mid-append) skips one row
              }
            }
          }
        }
      } catch {
        // Unreadable feed dir = empty feed.
      }
      const hiddenPlugin = liveHiddenPluginKeys(id);
      for (const ex of events) {
        const key = typeof ex.id === 'string' ? ex.id : ex.ts;
        if (key && hiddenPlugin.has(key)) continue;
        rows.push({ source: id, ex: decoratePluginRow(id, ex) } as TimelineRow);
      }
    }
    rows.sort((a, b) => (tsOf(a) || 0) - (tsOf(b) || 0));
    return {
      status: 'ok',
      enabled: s.enabled,
      bodyBytes: s.bodyBytes,
      rows: rows.reverse(),
      total: rows.length,
    };
  });

  // 3A2b. Host summary — one row per destination hostname observed through
  // the ingress proxy. Sources are the same two the traffic timeline
  // federates: the proxy access log (persisted day JSONL merged with the live
  // ring, deduplicated by event id so a just-persisted row is not counted
  // twice) and the client-gateway plugin traffic feeds (intercepted model
  // exchanges). Aggregation is read-time and pure (`host-stats.ts`), scoped by
  // an optional sliding window (`since` epoch ms) and traffic kind.
  app.get('/api/admin/proxy/ingress/hosts', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const sinceRaw = Number(q.since);
    const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : undefined;
    const kind: ProxyHostKind | undefined =
      q.kind === 'http' || q.kind === 'connect' || q.kind === 'plugin' ? q.kind : undefined;

    const merged = new Map<string, ProxyAccessEvent>();
    for (const ev of await readProxyAccessHistory()) merged.set(ev.id, ev);
    for (const ev of listProxyAccessEvents()) {
      if (!merged.has(ev.id)) merged.set(ev.id, ev);
    }

    const exchanges: PluginTrafficExchange[] = [];
    for (const { id } of trafficDecoders()) {
      const dir = path.join(trafficRoot(), id);
      let files: string[] = [];
      try {
        files = fs.readdirSync(dir).filter((f) => PLUGIN_DAY_FILE_RE.test(f)).sort().reverse();
      } catch {
        continue; // fresh plugin / no feed yet
      }
      for (const f of files) {
        let lines: string[] = [];
        try {
          lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n');
        } catch {
          continue;
        }
        for (const line of lines) {
          if (!line) continue;
          try {
            exchanges.push({ source: id, ex: JSON.parse(line) as TrafficExchange });
          } catch {
            // Torn final line (crash mid-append) skips one row.
          }
        }
      }
    }

    const hosts = aggregateProxyHosts([...merged.values()], exchanges, { since, kind });
    const accessLogSettings = proxyAccessLogSettings();
    return {
      status: 'ok',
      hosts,
      totalHosts: hosts.length,
      enabled: accessLogSettings.enabled,
      persist: accessLogSettings.persist,
      retentionDays: accessLogSettings.persistDays,
    };
  });

  app.post('/api/admin/proxy/ingress/log/clear', async () => {
    // Drain first: a queued row must not resurrect a file this wipe deletes.
    await flushProxyAccessLogPersistence();
    clearProxyAccessLog();
    return { status: 'ok' };
  });

  // 3A2c. HISTORY delete by FILTER — the history-mode counterpart of the
  // clear button. History is the PERSISTED scope, so this rewrite touches the
  // day JSONL + body sidecars only and leaves the live ring alone (ADR-0017
  // §5: the same row may still be listed in the live view until it ages out).
  // The console only holds ONE page of the persisted federation at a time, so
  // "what I see" and "what I asked to delete" would diverge; the console sends
  // the SAME filter vocabulary it queries with and the backend deletes every
  // matching persisted row across ALL sources.
  //
  // The rewrite parses and rewrites every retained day file, so it runs in a
  // worker thread behind ONE single-flight task — never on the event loop, and
  // never twice: a submit while one runs is 409 busy (there is no job id; one
  // status record is the whole contract). The GET below reports progress and
  // the per-source counts the confirm toast shows.
  app.post('/api/admin/proxy/ingress/log/history/delete', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, string | undefined>;
    // Queued proxy rows must land before the worker enumerates day files, or
    // a matching row enqueued before the click would survive the rewrite.
    await flushProxyAccessLogPersistence();
    const started = startHistoryDelete({
      proxyDir: proxyAccessLogPersistDir(),
      pluginDirs: trafficDecoders().map(({ id }) => ({ id, dir: path.join(trafficRoot(), id) })),
      filters: {
        kind: b.kind || undefined,
        method: b.method || undefined,
        status: b.status || undefined,
        host: b.host ? b.host.toLowerCase() : undefined,
      },
    });
    if (!started) return reply.code(409).send({ status: 'busy', task: historyDeleteStatus() });
    return reply.code(202).send({ status: 'started', task: historyDeleteStatus() });
  });

  app.get('/api/admin/proxy/ingress/log/history/delete', async () => ({ status: 'ok', task: historyDeleteStatus() }));

  // 3A1b. Explicit FULL wipe across BOTH scopes — ring, proxy day files +
  // bodies, and every plugin feed dir. This is an admin API, not either
  // console button: live clear hides only, history delete rewrites only
  // (ADR-0017 §5). Gateway feeds are console-owned artifacts on disk, so they
  // are removed here rather than through the plugin.
  app.post('/api/admin/traffic-clear', async () => {
    await flushProxyAccessLogPersistence();
    clearProxyAccessLog();
    const cleared: string[] = [];
    for (const [id, gw] of listGateways()) {
      if (claimsWildcard(gw) && typeof gw.dissect !== 'function') continue;
      const dir = path.join(trafficRoot(), id);
      try {
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
        cleared.push(id);
      } catch {
        // A locked feed (Windows handle) must not fail the whole clear.
      }
    }
    return { status: 'ok', cleared };
  });

  /**
   * 3A1c. Hide EXACTLY the rows the LIVE view is showing — the live-scope
   * counterpart of the history delete. Live and history are scopes over the
   * same feeds, not separate stores (ADR-0017 §5), so this route never touches
   * a file: proxy rows leave the ring, and plugin rows are recorded in a
   * live-only tombstone overlay that the live read applies and history
   * ignores. The persisted day JSONL and body sidecars stay intact and remain
   * listed/deletable from History mode.
   *
   * The console sends row keys (`id`, else the legacy feed `ts`) with their
   * timestamps, never a predicate: the filter lives in one place (the page)
   * and a backend copy would drift into hiding more than the operator sees.
   */
  app.post('/api/admin/traffic-live-clear', async (req) => {
    const body = (req.body ?? {}) as { proxy?: unknown; plugins?: unknown };
    const asLiveKeys = (v: unknown): LiveHiddenKey[] => {
      if (!Array.isArray(v)) return [];
      const out: LiveHiddenKey[] = [];
      for (const x of v) {
        if (!x || typeof x !== 'object' || !('key' in x) || !('ts' in x)) continue;
        if (typeof x.key === 'string' && x.key.length > 0 && typeof x.ts === 'number' && Number.isFinite(x.ts)) {
          out.push({ key: x.key, ts: x.ts });
        }
      }
      return out;
    };
    // Only ids the ring actually holds are part of the live view right now;
    // the tombstones cover the plugin tail rows (history ignores them).
    const ringIds = new Set(listProxyAccessEvents().map((e) => e.id));
    const liveProxy = asLiveKeys(body.proxy).filter((k) => ringIds.has(k.key));
    const plugins: Record<string, LiveHiddenKey[]> = {};
    if (body.plugins && typeof body.plugins === 'object' && !Array.isArray(body.plugins)) {
      for (const [decoderId, raw] of Object.entries(body.plugins)) {
        plugins[decoderId] = asLiveKeys(raw);
      }
    }
    forgetProxyAccessRingEvents(liveProxy.map((k) => k.key));
    const hidden = hideLiveEvents(liveProxy, plugins);
    return { status: 'ok', hidden };
  });

  // 3A2b. Generic plugin-traffic feed (Wireshark dissector model, ADR-0017
  // client gateways): each gateway that declares `dissect` owns a protocol
  // decoder AND a raw day-JSONL feed under
  // <ocrHome>/plugins/traffic/<pluginId>/. The console tab lists the decoder
  // registry and reads a feed, applying the plugin's dissector at READ time.
  // The plugin stays self-contained — the route only owns the feed layout and
  // tail discipline (newest first, capped).
  // Resolved per call, never captured at registration: OCR_HOME is the
  // environment-book-set switch (ADR-0007) and may change under a live server.
  const trafficRoot = (): string => path.join(getOcrHomeDir(), 'plugins', 'traffic');
  const TRAFFIC_TAIL = 500;
  /** Per-side DISPLAY window handed to the dissector. Capture is full fidelity
   *  on disk; only this read is bounded, per row on every poll — the drawer's
   *  own render cap is DEFAULT_TRAFFIC_BODY_PREVIEW_BYTES. */
  const TRAFFIC_DISSECT_WINDOW = DEFAULT_TRAFFIC_DISSECT_WINDOW_BYTES;
  /** Inline hex preview length — first paint only. The drawer replaces it with
   *  the token-addressed body, so keeping it small keeps every poll cheap. */
  const TRAFFIC_HEX_PREVIEW = 1024;
  /** Strict sidecar ref: `<YYYYMMDD>/<id>-<side>.bin`, no traversal. */
  const TRAFFIC_BODY_REF_RE = /^\d{8}\/[A-Za-z0-9._-]+\.bin$/;
  /** Resolve a feed body ref to an absolute path inside that decoder's dir. */
  const bodyPath = (decoderId: string, ref: string): string | null => {
    if (!TRAFFIC_BODY_REF_RE.test(ref)) return null;
    const root = path.join(trafficRoot(), decoderId, 'bodies');
    const abs = path.join(root, ref);
    return abs.startsWith(root + path.sep) ? abs : null;
  };
  const trafficDecoders = (): { id: string; label: string }[] => {
    const out: { id: string; label: string }[] = [];
    for (const [id, gw] of listGateways()) {
      if (claimsWildcard(gw) && typeof gw.dissect !== 'function') continue;
      out.push({ id, label: gw.hosts.join(', ') });
    }
    return out;
  };
  /** Read-time wire decoration for ONE plugin feed row: body windows for the
   *  dissector + hex preview, dissect layers, body tokens, bodies stripped.
   *  Shared by the live tail route and the federated history scan — one
   *  decoration path, never two. */
  const decoratePluginRow = (decoderId: string, ex: TrafficExchange): Record<string, unknown> => {
    const windowOf = (ref: unknown): Buffer | undefined => {
      if (typeof ref !== 'string') return undefined;
      const abs = bodyPath(decoderId, ref);
      if (!abs) return undefined;
      try {
        const fd = fs.openSync(abs, 'r');
        try {
          // Allocate the bytes the file actually has, not the window: a
          // 500-row tail decorates ~1000 sides per poll, and a full-window
          // buffer per side is the dominant cost (window × rows), while most
          // bodies are kilobytes.
          const take = Math.min(fs.fstatSync(fd).size, TRAFFIC_DISSECT_WINDOW);
          const buf = Buffer.allocUnsafe(take);
          const read = fs.readSync(fd, buf, 0, take, 0);
          return buf.subarray(0, read);
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return undefined;
      }
    };
    const reqWin = windowOf(ex.reqBodyFile);
    const resWin = windowOf(ex.resBodyFile);
    // Legacy rows (inline base64 body) still decode: the window is the
    // inline body itself, so both feed generations share one path.
    const reqBytes = reqWin ?? (typeof ex.reqBody === 'string' ? Buffer.from(ex.reqBody, 'base64') : undefined);
    const resBytes = resWin ?? (typeof ex.resBody === 'string' ? Buffer.from(ex.resBody, 'base64') : undefined);
    let dissected: DissectedExchange | undefined;
    try {
      dissected = getGatewayById(decoderId)?.dissect?.({ ...ex, reqBody: reqBytes?.toString('base64'), resBody: resBytes?.toString('base64') });
    } catch {
      dissected = undefined; // a decoder bug degrades to the raw view only
    }
    // Strip bodies from the wire view: the console gets byte counts,
    // file refs and a small hex preview, never the payload itself.
    const { reqBody: _rq, resBody: _rs, ...meta } = ex as Record<string, unknown>;
    void _rq;
    void _rs;
    const hexPreview = (b?: Buffer): string | undefined => {
      if (!b || b.length === 0) return undefined;
      return b.subarray(0, TRAFFIC_HEX_PREVIEW).toString('hex');
    };
    return {
      ...meta,
      reqBodyToken: bodyTokenOf(ex.reqBodyFile, decoderId),
      resBodyToken: bodyTokenOf(ex.resBodyFile, decoderId),
      reqHex: hexPreview(reqBytes),
      resHex: hexPreview(resBytes),
      decoded: dissected,
    };
  };
  app.get('/api/admin/plugin-traffic', async () => {
    return { status: 'ok', decoders: trafficDecoders() };
  });
  app.get('/api/admin/plugin-traffic/:decoder', async (req, reply) => {
    const decoderId = String((req.params as Record<string, string>).decoder ?? '');
    const gw = getGatewayById(decoderId);
    if (!gw || (claimsWildcard(gw) && typeof gw.dissect !== 'function')) {
      reply.code(404);
      return { status: 'error', message: `no traffic decoder registered for '${decoderId}'` };
    }
    const dir = path.join(trafficRoot(), decoderId);
    const events: Array<Record<string, unknown>> = [];
    let days = 0;
    try {
      if (fs.existsSync(dir)) {
        const files = fs.readdirSync(dir).filter((f) => PLUGIN_DAY_FILE_RE.test(f)).sort().reverse();
        for (const f of files) {
          if (events.length >= TRAFFIC_TAIL) break;
          days++;
          const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean);
          for (let i = lines.length - 1; i >= 0 && events.length < TRAFFIC_TAIL; i--) {
            let raw: unknown;
            try {
              raw = JSON.parse(lines[i]);
            } catch {
              continue; // a torn final line (crash mid-append) skips one row
            }
            const ex = raw as TrafficExchange;
            events.push(decoratePluginRow(decoderId, ex));
          }
        }
      }
    } catch {
      // Unreadable feed dir (fresh plugin, permissions) = empty feed.
    }
    return { status: 'ok', days, truncated: events.length >= TRAFFIC_TAIL, events };
  });

  // Raw persisted binary body (ref format `<day>/pa-...-<side>.bin`, validated
  // inside readProxyAccessBodyFile — no traversal).
  // 3A2c. THE body download — one neutral endpoint for every captured body,
  // whatever stored it. The console never learns which subsystem owns the
  // bytes (or which plugin captured them): the row carries an opaque token and
  // only this route resolves it. Validation happens AFTER decoding the token,
  // so a hand-crafted token is no stronger than the refs the feeds already
  // expose (strict grammar + containment inside the resolved root).
  app.get('/api/admin/traffic-body/:token', async (req, reply) => {
    const token = String((req.params as Record<string, string>).token ?? '');
    const abs = resolveBodyPath(token);
    if (!abs || !fs.existsSync(abs)) {
      reply.code(404);
      return { status: 'error', message: 'body not found' };
    }
    reply.header('content-type', 'application/octet-stream');
    reply.header('content-disposition', `attachment; filename="${path.basename(abs)}"`);
    return reply.send(fs.createReadStream(abs));
  });

  // 3A3. Global Proxy ownership — ONE snapshot, ONE OCR target: the inbound
  // ingress proxy. The outbound core's mixed port is never an OS proxy target
  // (it is sealed with authentication). Legacy System Proxy snapshots are read
  // as migration input; one that owned the retired Clash mixed port is
  // restored by the sidecar at start-up instead of being retargeted.
  const globalProxyPayload = async (req: FastifyRequest): Promise<Record<string, unknown>> => {
    const live = getRuntimeConfigRef();
    const fp = live?.ingressProxy;
    const { port, socksPort } = liveIngressListenPorts(fp);
    const gp = await getGlobalProxyStatus(port, osBypassHosts(fp?.rules));
    const ingressStatus = getIngressProxyStatus();
    const running = ingressStatus.running;
    return {
      status: 'ok',
      ...gp,
      proxyEnabled: Boolean(fp?.enabled),
      // Raw TCP/UDP forwarding switches (ingressProxy.forward) — the console
      // renders them on this page so the operator can see what the capture
      // layer actually does with non-HTTP TCP and UDP.
      forward: {
        tcp: fp?.forward?.tcp ?? 'rules',
        udp: fp?.forward?.udp ?? 'reject',
      },
      // `running: false` while `enabled: true` is a PENDING RESTART, not a
      // missing switch — the console must say so instead of "enable it first".
      // `error` distinguishes a failed boot start from that pending state;
      // `errorCode` / `errorDetail` let the console NAME the cause (which
      // listener, which port, which holder) instead of rendering prose, and
      // `nextRetryAt` says a bind-class failure is being retried.
      ingress: {
        port,
        socksPort,
        enabled: Boolean(fp?.enabled),
        running,
        ...(ingressStatus.error ? { error: ingressStatus.error } : {}),
        ...(ingressStatus.errorCode ? { errorCode: ingressStatus.errorCode } : {}),
        ...(ingressStatus.errorDetail ? { errorDetail: ingressStatus.errorDetail } : {}),
        ...(ingressStatus.nextRetryAt !== undefined ? { nextRetryAt: ingressStatus.nextRetryAt } : {}),
      },
      // The PAC URL follows the origin THIS request reached, never the console
      // document's origin (a dev console on Vite would advertise a URL that
      // dies with its dev server). It points at the ingress proxy.
      pacUrl: pacUrlFor(req.headers.host, req.protocol, live?.port),
    };
  };

  app.get('/api/admin/proxy/global', async (req) => globalProxyPayload(req));

  app.post('/api/admin/proxy/global/enable', async (req, reply) => {
    const body = (req.body ?? {}) as { mode?: unknown };
    if (body.mode !== undefined && body.mode !== 'system-proxy' && body.mode !== 'tun') {
      reply.code(400);
      return { status: 'error', code: 'invalid-mode' };
    }
    const mode = body.mode === 'tun' ? 'tun' : 'system-proxy';
    const fp = getRuntimeConfigRef()?.ingressProxy;
    // Both modes target the ingress port: pointing the machine at a dead ingress
    // is one click away from a dead network, so it must be enabled AND listening.
    if (fp?.enabled !== true || !getIngressProxyStatus().running) {
      reply.code(409);
      return { status: 'error', code: 'ingress-not-running' };
    }
    const { port, socksPort } = liveIngressListenPorts(fp);
    if (mode === 'tun') {
      try {
        await enableTunCapture({ ingressPort: port, bypassList: osBypassHosts(fp.rules) });
      } catch (err) {
        const code = err instanceof TunCaptureError ? err.code : 'tun-start-failed';
        const preconditionFailure = code !== 'tun-start-failed' && code !== 'core-start-failed';
        reply.code(preconditionFailure ? 409 : 500);
        // A conflict names the device the operator has to turn off elsewhere.
        const detail = code === 'tun-conflict' && err instanceof TunCaptureError ? err.message : undefined;
        return { status: 'error', code, ...(detail ? { detail } : {}) };
      }
      return globalProxyPayload(req);
    }
    // The capture modes are mutually exclusive; switching back to the system
    // proxy stops TUN first so the machine is never captured twice. If capture
    // cannot be confirmed off, keep the marker and do not arm a second mode.
    try {
      await disableTunCapture();
    } catch (err) {
      const code = err instanceof TunCaptureError ? err.code : 'tun-stop-failed';
      reply.code(code === 'tun-stop-failed' ? 409 : 500);
      return { status: 'error', code };
    }
    try {
      await enableGlobalProxy(port, osBypassHosts(fp.rules), socksPort);
    } catch (err) {
      const mapped = globalProxyEnableError(err);
      // Log the error itself so pino keeps the stack; `detail` is the message.
      req.log.error({ err }, 'global proxy enable failed');
      reply.code(mapped.statusCode);
      return { status: 'error', code: mapped.code, detail: mapped.detail };
    }
    return globalProxyPayload(req);
  });

  // On-demand diagnostic, never polled (one platform command, about a second
  // on Windows): the TUN adapters on this machine and which one the OS routes
  // Internet traffic through. An adapter merely existing is no conflict — the
  // page reads that verdict off this answer.
  app.get('/api/admin/proxy/global/tun-adapters', async (req, reply) => {
    try {
      return await listTunAdapters();
    } catch (err) {
      req.log.error({ err }, 'TUN adapter listing failed');
      reply.code(500);
      return { status: 'error', code: 'probe-failed' };
    }
  });

  // Explicit request only: uninstall the Wintun adapters earlier proxy clients
  // left behind. The body names the adapters the console TICKED, by interface
  // name; inside the call that selection can only narrow a set recomputed from
  // a fresh listing (a device id is never accepted here), and removing a device
  // needs the administrator — on an unprivileged gateway this is one OS consent
  // dialog for the whole selection.
  app.post('/api/admin/proxy/global/tun-adapters/remove-leftovers', async (req, reply) => {
    const devices = parseRemovalRequest((req.body as { devices?: unknown } | undefined)?.devices);
    if (!devices) {
      reply.code(400);
      return { status: 'error', code: 'invalid-devices' };
    }
    try {
      const result = await removeDisconnectedWintunAdapters(devices);
      if (result.failed.length > 0) {
        req.log.warn({ removed: result.removed.length, failed: result.failed.length, skipped: result.skipped.length }, 'TUN adapter removal left devices behind');
      }
      return result;
    } catch (err) {
      const code = err instanceof TunAdapterRemovalError ? err.code : 'removal-failed';
      if (code === 'removal-failed') req.log.error({ err }, 'TUN adapter removal failed');
      // 400: the platform never has leftovers. 409: nothing ticked is a
      // candidate any more, or the operator's own answer to the consent.
      // 500: it ran and failed.
      reply.code(code === 'unsupported-platform' ? 400 : code === 'removal-failed' ? 500 : 409);
      return { status: 'error', code };
    }
  });

  // ONE Global Proxy teardown path. Plain exit stops TUN capture and clears
  // whatever system proxy is present, whoever set it — OCR or another
  // application. `deep: true` is the explicit operator wipe on any
  // supported platform: it also removes user/machine HTTP_PROXY-style env
  // vars and the OS-level proxy leftovers — even ones OCR never set. Each
  // platform asks for a privilege only when something actually needs it
  // (one consent for the whole set, ADR-0065 one-shot maintenance).
  app.post('/api/admin/proxy/global/exit', async (req, reply) => {
    const body = (req.body ?? {}) as { deep?: unknown };
    const deep = body.deep === true;
    if (deep && !['win32', 'darwin', 'linux'].includes(process.platform)) {
      reply.code(400);
      return { status: 'error', code: 'unsupported-platform' };
    }
    try {
      await disableTunCapture();
    } catch (err) {
      const code = err instanceof TunCaptureError ? err.code : 'tun-stop-failed';
      reply.code(code === 'tun-stop-failed' ? 409 : 500);
      return { status: 'error', code };
    }
    const fp = getRuntimeConfigRef()?.ingressProxy;
    const port = fp?.port ?? DEFAULT_INGRESS_PROXY_PORT;
    try {
      // Cleanup runs BEFORE the snapshot exit so its WinINET probe still sees
      // the proxy about to be cleared and reports it in `cleanup`.
      const cleanup = deep ? await cleanupMachineProxySettings() : undefined;
      await disableGlobalProxy(port, osBypassHosts(fp?.rules));
      return { ...(await globalProxyPayload(req)), ...(cleanup ? { cleanup } : {}) };
    } catch (err) {
      const detail = sanitizeOsProxyDetail(err);
      req.log.error({ err }, 'global proxy exit failed');
      reply.code(500);
      return { status: 'error', code: 'exit-failed', detail };
    }
  });

  // "If this URL went through OCR, which layers would handle it?" — read-only
  // explanation built from the same resolvers the transports use.
  app.post('/api/admin/proxy/path-probe', async (req, reply) => {
    const body = (req.body ?? {}) as { url?: unknown };
    const outcome = await probeProxyPath(typeof body.url === 'string' ? body.url : '');
    if (outcome.status === 'error') {
      reply.code(400);
      return { status: 'error', code: outcome.code };
    }
    return outcome.result;
  });

  // 3A4. Ingress-proxy rule table (ADR-0018): lint + dry-run resolution. The
  // console renders the warning CODES through i18n and shows which rule a probe
  // host hits, so an ordered table is never a black box. `rules` in the body =
  // the UNSAVED table being edited; omitted = the live one. `intercept` in the
  // body = the UNSAVED posture toggle (same reason); omitted = the live one.
  app.post('/api/admin/proxy/ingress/rules/resolve', async (req) => {
    const body = (req.body ?? {}) as { host?: unknown; rules?: unknown; intercept?: unknown };
    const live = getRuntimeConfigRef();
    const rawRules = Array.isArray(body.rules) ? body.rules : live?.ingressProxy?.rules;
    const proxyEnabled = live?.proxy?.enabled === true;
    const rules = normalizeRules(rawRules);
    // ADR-0018 Revision 4: the posture and the claim set are part of the answer,
    // because they decide `tunnel` for every host no specific row names. The
    // preview reads the SAME registry the proxy transports do (`listGatewayHosts()`)
    // and takes an unsaved toggle from the body, so it can never disagree with
    // the live decision.
    const intercept = body.intercept === 'all' || body.intercept === 'claims'
      ? body.intercept
      : live?.ingressProxy?.intercept ?? DEFAULT_INGRESS_PROXY_INTERCEPT;
    // A wildcard gateway claims EVERY host through `match()`, so a literal `'*'`
    // in this list would print as a host name. The set is exact claims only;
    // the wildcard's own attribution stays visible through `claimSources`.
    const claimed = [...listGatewayHosts()].filter((h) => h !== WILDCARD_HOST_CLAIM).sort();
    // Per-plugin attribution for the console's claimed-host list:
    // the SAME live registry the proxy transports read, so the two can never disagree —
    // one is the host set, the other says who claimed it and what egress that claim
    // owns (ADR-0018 Revision 5). The preview asks `claimEgressFor` — the very callback
    // the relay injects into `resolveHost` — because the tier that answers can be
    // the plugin's code, and a preview of a snapshot would be a second opinion.
    const claimOutcomes = (hosts: string[]) => hosts.map((host) => {
      const d = resolveHost(host, rules, {
        claimed: new Set(claimed), claimEgress: claimEgressFor, claimIngress: claimIngressFor, intercept,
      });
      return {
        host,
        action: d.action,
        tunnel: d.tunnel,
        reason: d.reason,
        egressClaim: d.egressClaim,
        ruleIndex: d.ruleIndex,
      };
    });
    // Client-side half of the same claim: WHICH Clients-page rows (/clients/proxy)
    // belong to a gateway package and whether each is hooked up. A loaded gateway
    // claims its hosts even when its client has not been hooked up yet, so the
    // console has to be able to say which side of the claim is missing. The roster
    // is the same SWR-cached read the Clients page renders, never rebuilt per host.
    const clientsByPlugin = new Map<string, Array<{ name: string; displayName: string; hooked: boolean }>>();
    for (const c of await getAllClientStatuses()) {
      // A plugin-provided hook is stamped with its providing package (`pluginId`);
      // a hook whose model surface is gateway-owned also names that package
      // (`catalogPlugin`). Either spelling points at the gateway package id.
      const owners = new Set([c.pluginId, c.catalogPlugin].filter((id): id is string => Boolean(id)));
      for (const owner of owners) {
        const list = clientsByPlugin.get(owner) ?? [];
        list.push({ name: c.name, displayName: c.displayName, hooked: c.hooked });
        clientsByPlugin.set(owner, list);
      }
    }
    const claimSources = [...listGateways().entries()]
      .map(([pluginId, gw]) => {
        const hosts = [...new Set(gw.hosts.filter((h) => h !== WILDCARD_HOST_CLAIM))].sort();
        // The DISTINCT egress choices this plugin's claims ask for. One package normally
        // answers once — but a per-host hook may split, and a host two gateways
        // answer oppositely drops out entirely (no winner), which the dialog has
        // to be able to show rather than invent.
        const egress = [...new Set(hosts.map((h) => claimEgressFor(h)?.action))]
          .filter((e): e is 'proxy' | 'direct' => e !== undefined)
          .sort();
        // The operator's plugin-level override (ADR-0018 Revision 8), read from
        // the same merged plugin config the drawer edits. A package whose schema
        // carries no core-injected switch gets no field, which is how the dialog
        // knows not to draw a control for it.
        const cfg = getPluginConfig(pluginId);
        const hasEgressSwitch = cfg?.schema.some((f) => f.key === PLUGIN_EGRESS_CONFIG_KEY) ?? false;
        return {
          pluginId, hosts, egress, clients: clientsByPlugin.get(pluginId) ?? [], outcomes: claimOutcomes(hosts),
          ...(hasEgressSwitch ? { operatorEgress: operatorEgressChoice(cfg!.values) ?? 'inherit' } : {}),
        };
      })
      .filter((s) => s.hosts.length > 0)
      .sort((a, b) => a.pluginId.localeCompare(b.pluginId));
    const host = typeof body.host === 'string' ? body.host.trim() : '';
    return {
      status: 'ok',
      rules,
      warnings: lintRules(rawRules, proxyEnabled, intercept, listClaimedEgress(), new Set(claimed)),
      proxyEnabled,
      intercept,
      claimed,
      claimSources,
      // The resolver is the SAME function the proxy transports call, so the preview
      // can never disagree with the live decision — which is why the claim egress choices
      // ride in here too: omitting them would make an unsaved table preview as
      // `direct` while the relay already goes `proxy`.
      decision: host
        ? resolveHost(host, rules, {
            claimed: new Set(claimed), claimEgress: claimEgressFor, claimIngress: claimIngressFor, intercept,
          })
        : null,
    };
  });

  // 3A5. One-click "tighten to allowlist" (ADR-0018 Revision 4). An install
  // that predates the claims posture still carries the old `* → intercept`
  // catch-all, which now decrypts nothing extra yet reads as "decrypt
  // everything". Tightening rewrites the catch-all to a blind tunnel (keeping
  // its egress) and pins the posture to `claims` — through the SAME save path
  // the console's Save button uses (config.yaml write + hot-apply), and ONLY
  // when the operator clicked: nothing here runs on boot.
  // 3A4. Apply the saved ingress config to the LISTENERS without a gateway
  // restart (ADR-0060 revision 2026-12-19): "Retry" after a failed start and
  // "apply now" after editing a boot-frozen field both land here. The probe
  // decides: while the new ports are not bindable the route refuses (409) and
  // the running listeners stay UP. A disable saves through /api/admin/config
  // (whose reconcile clears the failure state); this route with the switch off
  // means stop-and-stay-stopped.
  app.post('/api/admin/proxy/ingress/restart', async (_req, reply) => {
    const result = await restartIngressProxy(orchestrator);
    if (!result.ok) {
      reply.code(result.code === 'ingress-start-failed' ? 500 : 409);
      return {
        status: 'error',
        ...(result.code ? { code: result.code } : {}),
        ...(result.message ? { message: result.message } : {}),
        ...(result.detail ? { detail: result.detail } : {}),
      };
    }
    // TUN dials the bound SOCKS port. After Apply now that port may have moved,
    // so the sidecar has to re-render against the listener that just started.
    void reconcileMihomoSidecar(loadConfig().proxy).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[Mihomo] reconcile after ingress apply failed: ${message}`);
    });
    const fp = getRuntimeConfigRef()?.ingressProxy;
    return {
      status: 'ok',
      ingressProxy: {
        enabled: Boolean(fp?.enabled),
        ...getIngressProxyStatus(),
      },
    };
  });

  app.post('/api/admin/proxy/ingress/tighten', async (_req, reply) => {
    const live = getRuntimeConfigRef();
    const current = live?.ingressProxy ?? loadConfig().ingressProxy ?? {};
    const currentRules = current.rules ?? [];
    const catchAll = currentRules.find((r) => r?.match === '*');
    const egress = catchAll?.egress ?? DEFAULT_INGRESS_PROXY_RULES[0].egress;
    // Rewrite ONLY the catch-all's ingress. Specific `intercept` rows are
    // explicit operator intent (they keep decrypting under `claims`) and every
    // other row stays exactly as written — tightening must never be a way to
    // lose rules the operator typed.
    const rules = catchAll
      ? currentRules.map((r) =>
        r?.match === '*' && r.ingress === 'intercept' ? { ...r, ingress: 'passthrough' as const } : r,
      )
      : [...currentRules, { match: '*', ingress: 'passthrough' as const, egress }];
    const saved = saveConfig({ ingressProxy: { ...current, rules, intercept: DEFAULT_INGRESS_PROXY_INTERCEPT } });
    if (!saved.success) return reply.status(400).send(saved);
    // Hot-apply: saveConfig's auth-view sync replaces `live.ingressProxy` and
    // every proxy transport re-reads it per request, so no restart is involved.
    return {
      status: 'ok',
      rules,
      intercept: DEFAULT_INGRESS_PROXY_INTERCEPT,
      warnings: lintRules(
        rules,
        live?.proxy?.enabled === true,
        DEFAULT_INGRESS_PROXY_INTERCEPT,
        listClaimedEgress(),
        new Set([...listGatewayHosts()].filter((h) => h !== WILDCARD_HOST_CLAIM)),
      ),
    };
  });

  // 3B. Token usage aggregation from the trace ring / durable hourly rollup:
  // windowed totals plus a grouped breakdown. Optional `?since=<epoch-ms>`
  // (inclusive) and `?until=<epoch-ms>` (exclusive) narrow the window.
  // Optional `?bucketMs=<ms>` adds a zero-filled time-series (`buckets`,
  // oldest first), `?seriesBy=<dim>` splits each bucket by that dimension for
  // stacked bar charts, and `?tzOffsetMin=<min>` aligns day/hour buckets to
  // the browser's local calendar.
  app.get('/api/admin/usage', async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const sinceRaw = typeof query.since === 'string' && query.since ? Number(query.since) : NaN;
    const sinceTs = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : undefined;
    const untilRaw = typeof query.until === 'string' && query.until ? Number(query.until) : NaN;
    const untilTs = Number.isFinite(untilRaw) && untilRaw > 0 ? untilRaw : undefined;
    const bucketRaw = typeof query.bucketMs === 'string' && query.bucketMs ? Number(query.bucketMs) : NaN;
    const bucketMs = Number.isFinite(bucketRaw) && bucketRaw > 0 ? bucketRaw : undefined;
    const tzRaw = typeof query.tzOffsetMin === 'string' && query.tzOffsetMin !== '' ? Number(query.tzOffsetMin) : NaN;
    const tzOffsetMin = Number.isFinite(tzRaw) ? tzRaw : undefined;

    if (sinceTs !== undefined && untilTs !== undefined && untilTs <= sinceTs) {
      return reply.status(400).send({
        success: false,
        message: 'until must be greater than since',
      });
    }

    const groupRaw = typeof query.groupBy === 'string' ? query.groupBy.trim() : '';
    let groupBy: UsageGroupBy = 'key';
    if (groupRaw) {
      if (!isUsageGroupBy(groupRaw)) {
        return reply.status(400).send({
          success: false,
          message: `groupBy must be one of ${USAGE_GROUP_BYS.join('|')}`,
        });
      }
      groupBy = groupRaw;
    }

    const seriesRaw = typeof query.seriesBy === 'string' ? query.seriesBy.trim() : '';
    let seriesBy: UsageGroupBy | undefined;
    if (seriesRaw) {
      if (!isUsageGroupBy(seriesRaw)) {
        return reply.status(400).send({
          success: false,
          message: `seriesBy must be one of ${USAGE_GROUP_BYS.join('|')}`,
        });
      }
      seriesBy = seriesRaw;
    }

    const pick = (value: unknown): string | undefined => {
      if (typeof value !== 'string') return undefined;
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    };
    const filters: UsageFilters = {};
    for (const key of ['key', 'model', 'provider', 'tier', 'effort', 'wire', 'client', 'egress'] as const) {
      const value = pick(query[key]);
      if (value !== undefined) filters[key] = value;
    }
    const session = pick(query.session) ?? pick(query.sessionId);
    if (session !== undefined) filters.session = session;

    const { totals, rows, keys, buckets, series, dimensionCounts } = orchestrator.getTraceTracker().getUsageStats({
      ...(sinceTs !== undefined ? { sinceTs } : {}),
      ...(untilTs !== undefined ? { untilTs } : {}),
      ...(bucketMs !== undefined ? { bucketMs } : {}),
      groupBy,
      ...(seriesBy !== undefined ? { seriesBy } : {}),
      ...(tzOffsetMin !== undefined ? { tzOffsetMin } : {}),
      ...(Object.keys(filters).length > 0 ? { filters } : {}),
    });
    return {
      status: 'ok',
      groupBy,
      totals,
      rows,
      keys,
      dimensionCounts,
      ...(buckets ? { buckets } : {}),
      ...(seriesBy !== undefined ? { seriesBy, series: series ?? [] } : {}),
    };
  });

  // 3B-2. Calendar activity heatmap (daily totals across `days`, default 180,
  // aligned to the caller's local timezone via `tzOffsetMin`). Independent of
  // the active date-range picker so the operator can jump to any day.
  app.get('/api/admin/usage/heatmap', async (req) => {
    const query = req.query as Record<string, unknown>;
    const daysRaw = typeof query.days === 'string' && query.days ? Number(query.days) : NaN;
    const days = Number.isFinite(daysRaw) && daysRaw > 0 ? daysRaw : undefined;
    const tzRaw = typeof query.tzOffsetMin === 'string' && query.tzOffsetMin !== '' ? Number(query.tzOffsetMin) : NaN;
    const tzOffsetMin = Number.isFinite(tzRaw) ? tzRaw : undefined;

    const pick = (value: unknown): string | undefined => {
      if (typeof value !== 'string') return undefined;
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    };
    const filters: UsageFilters = {};
    for (const key of ['key', 'model', 'provider', 'tier', 'effort', 'wire', 'client', 'egress'] as const) {
      const value = pick(query[key]);
      if (value !== undefined) filters[key] = value;
    }

    const heatmap = orchestrator.getTraceTracker().getUsageHeatmap({
      ...(days !== undefined ? { days } : {}),
      ...(tzOffsetMin !== undefined ? { tzOffsetMin } : {}),
      ...(Object.keys(filters).length > 0 ? { filters } : {}),
    });
    return {
      status: 'ok',
      ...heatmap,
    };
  });

  // 3C. Quota tracking surface: the coverage plan (which providers
  //     the release/config actually probe), rejected config entries (validation
  //     failures surfaced, never silent), every stored snapshot, and the quota
  //     events ledger (inference-side ceiling burns). Display-only plane —
  //     nothing here gates routing.
  app.get('/api/admin/quota', async () => {
    const prober = getQuotaProber();
    const plan = prober?.getPlan();
    const takedowns = getProviderTakedownStore();
    const coverage = plan
      ? Array.from(plan.byProvider.entries())
        .filter(([providerId]) => !takedowns.isDisabled(providerId))
        .map(([providerId, target]) => ({
          providerId,
          kind: target.kind,
          entryId: target.kind === 'dsl' ? target.entry.id : `adapter:${target.adapter.id}`,
        }))
      : [];
    return {
      status: 'ok',
      // The live kill switch (quota.enabled) — not just boot wiring: a config
      // save can disable probing without a restart.
      enabled: prober !== undefined && (getRuntimeConfigRef() ?? loadConfig()).quota?.enabled !== false,
      coverage,
      rejected: plan?.rejected ?? [],
      credentials: await buildProviderCredentialQuotaRows(registry, orchestrator.getTraceTracker()),
      events: getQuotaEventLog().list().slice(0, 100),
    };
  });

  // Console "refresh now": invalidate (one provider credential, or the whole schedule), then
  // run ONE bounded probe cycle INSIDE the request — the page awaits this and
  // re-reads the snapshot, so fresh numbers land before it repaints. The
  // interval tick and its due-based cadence are untouched; the per-provider
  // 429 gate still wins (a gated scope refuses, a mid-cycle 429 leaves that
  // provider's remaining credentials due for the next tick).
  app.post('/api/admin/quota/refresh', async (req) => {
    const body = req.body as { providerId?: string; keyHashPrefix?: string };
    const prober = getQuotaProber();
    if (!prober) return { status: 'ok', success: false, reasonCode: 'quota_disabled', error: 'quota prober is disabled' };
    const report = await prober.refreshNow(
      body?.providerId && body.keyHashPrefix
        ? { providerId: body.providerId, keyHashPrefix: body.keyHashPrefix }
        : {}
    );
    return {
      status: 'ok',
      success: !report.disabled && !report.busy,
      ...(report.disabled ? { reasonCode: 'quota_disabled', error: 'quota prober is disabled' } : {}),
      ...(report.busy ? { reasonCode: 'busy', error: 'another probe cycle is still running' } : {}),
      ...(report.cooldown
        ? {
            reasonCode: 'cooldown',
            error: 'this scope was refreshed moments ago — showing the snapshot',
            nextAllowedAt: report.nextAllowedAt,
          }
        : {}),
      probed: report.probed,
      pending: report.pending,
      rateLimited: report.rateLimited,
    };
  });

  // Last raw HTTP exchange for one provider credential (memory-only capture — the quota
  // endpoint's own response, display-safe: url/status/body, never headers;
  // starts empty after a restart by design).
  app.get('/api/admin/quota/last-probe', async (req) => {
    const { providerId, keyHashPrefix } = req.query as { providerId?: string; keyHashPrefix?: string };
    if (!providerId || !keyHashPrefix) return { status: 'ok', http: null };
    return { status: 'ok', http: getQuotaStore().getLastHttp(providerCredentialKey(providerId, keyHashPrefix)) ?? null };
  });

  // 3D. Route-entry experience table (ADR-0011): browse, hand-edit (lands as
  // an immutable human row), delete. A learned row is identified by
  // (promptHash, criteriaProfile) — the variant it was learned under
  // (ADR-0001 §4a); a human row by the plain 16-hex prompt hash and answers
  // every variant. `?profile=` addresses one learned row; snippets (when
  // enabled) are the human-readable aid.
  /** The CONFIGURED `routing.auto.workProfile` (read-side normalized), so the
   *  two console routes that report it cannot disagree. */
  function configuredWorkProfile(): WorkProfile {
    return loadConfig().routing?.auto?.workProfile ?? DEFAULT_ROUTING_WORK_PROFILE;
  }
  /** `?profile=` on the row-addressed routes: absent → the prompt's human row
   *  (or its whole prompt-scope delete); present must be a known variant. */
  function profileQueryOf(query: unknown): CriteriaProfile | undefined | 'invalid' {
    const raw = (query as { profile?: string } | undefined)?.profile;
    if (raw === undefined || raw === '') return undefined;
    return (CRITERIA_PROFILES as readonly string[]).includes(raw) ? (raw as CriteriaProfile) : 'invalid';
  }

  app.get('/api/admin/route-entries', async (req) => {
    const query = req.query as { limit?: string; offset?: string; q?: string; sort?: string };
    const limit = query.limit !== undefined ? Math.min(parseInt(query.limit, 10) || 100, 500) : 100;
    const offset = Math.max(parseInt(query.offset ?? '0', 10) || 0, 0);
    const SORTS = ['updatedAt', 'hitCount', 'sessionCount'] as const;
    const sort = (SORTS as readonly string[]).includes(query.sort ?? '')
      ? (query.sort as (typeof SORTS)[number])
      : 'updatedAt';
    const { rows, total } = getRouteEntryStore().list({ limit, offset, q: query.q, sort });
    return {
      status: 'ok',
      rows: rows.map((e) => ({
        promptHash: e.promptHash,
        snippet: e.snippet,
        tier: e.tier,
        effort: e.effort,
        source: e.source,
        confidence: e.confidence,
        hitCount: e.hitCount,
        sessionCount: e.sessions.length,
        createdAt: e.createdAt,
        updatedAt: e.updatedAt,
        // ADR-0001 §4a: the criteria variant a LEARNED row is scoped to (its
        // identity — a hit only serves the row under that variant). Absent on
        // a human row, which answers every variant.
        criteriaProfile: e.criteriaProfile,
      })),
      total,
      offset,
      limit,
      gate: routeEntriesGate(),
      // Install context: the CONFIGURED work mode. Each request resolves its
      // variant from it (auto resolves per request); the console states that
      // next to the rows.
      workProfile: configuredWorkProfile(),
    };
  });

  app.patch('/api/admin/route-entries/:hash', async (req, reply) => {
    const { hash } = req.params as { hash: string };
    const profile = profileQueryOf(req.query);
    if (profile === 'invalid') {
      return reply.status(400).send({ success: false, message: `profile must be one of ${CRITERIA_PROFILES.join('|')}` });
    }
    const body = req.body as { tier?: string; effort?: string | null };
    const tier = body?.tier;
    if (!tier || !['lite', 'plus', 'pro', 'ultra'].includes(tier)) {
      return reply.status(400).send({ success: false, message: "tier must be one of lite|plus|pro|ultra" });
    }
    const effort =
      body?.effort === null || body?.effort === undefined || body?.effort === ''
        ? undefined
        : EFFORT_LADDER.includes(body.effort as any)
          ? (body.effort as ReasoningEffort)
          : undefined;
    if (body?.effort !== null && body?.effort !== undefined && body?.effort !== '' && !EFFORT_LADDER.includes(body.effort as any)) {
      return reply.status(400).send({ success: false, message: `effort must be one of ${EFFORT_LADDER.join('|')} (or null to clear)` });
    }
    const entry = getRouteEntryStore().humanEdit(hash, tier as TierLevel, effort, undefined, profile);
    if (!entry) return reply.status(404).send({ success: false, message: `no route entry '${hash}'` });
    appendRoutingLedger({
      kind: 'entry_write',
      detail: { source: 'human', tier: entry.tier, effort: entry.effort, promptHash: hash, ...(profile ? { promotedFromProfile: profile } : {}) },
    });
    return { status: 'ok', entry: { promptHash: entry.promptHash, tier: entry.tier, effort: entry.effort, source: entry.source, confidence: entry.confidence } };
  });

  app.delete('/api/admin/route-entries/:hash', async (req, reply) => {
    const { hash } = req.params as { hash: string };
    const profile = profileQueryOf(req.query);
    if (profile === 'invalid') {
      return reply.status(400).send({ success: false, message: `profile must be one of ${CRITERIA_PROFILES.join('|')}` });
    }
    const removed = getRouteEntryStore().remove(hash, profile);
    return { status: 'ok', removed };
  });

  // Bulk clear (console confirm dialog guards it): wipes every learned row,
  // human rows included — the table starts empty by design. One ledger line.
  app.delete('/api/admin/route-entries', async () => {
    const removed = getRouteEntryStore().clearAll();
    if (removed > 0) appendRoutingLedger({ kind: 'entry_write', detail: { source: 'human', clearAll: true, count: removed } });
    return { status: 'ok', removed };
  });

  // 3E. routing judge last wire-attempt outcome — the /auto page surfaces a
  // failure until a later attempt succeeds (cache hits never clear it).
  app.get('/api/admin/decider/outcome', async () => ({
    status: 'ok',
    outcome: RoutingJudge.getLastOutcome(),
  }));

  // 3E. The judge's criteria — the SINGLE source of the text the judge reads
  // (ADR-0001 §4a). The decision playground renders its routing presets from
  // this instead of carrying its own copy, which is how a console preset used
  // to drift from what actually routes a request. `workProfile` is the
  // CONFIGURED value, so the playground can preview the variant this install
  // would resolve to (`auto` previews the neutral `balanced` ladder).
  app.get('/api/admin/decider/criteria', async () => ({
    status: 'ok',
    criteria: judgeCriteriaSnapshot(),
    workProfile: configuredWorkProfile(),
  }));

  // 3E. Judge decision-sample sink (ADR-0001 §5): how full the dataset is and
  // whether writing has paused. The file is machine-local training material —
  // NOT an env-archive payload — so its ceiling is its own corpus bound.
  app.get('/api/admin/decider/dataset', async () => ({
    status: 'ok',
    dataset: datasetStats(),
  }));

  // Resume path: archive (rename aside), never truncate — every row carries
  // user conversation content and is the distillation corpus. The archived name
  // is outside the archive's import whitelist, so it never rides an env export.
  app.delete('/api/admin/decider/dataset', async () => ({
    status: 'ok',
    ...archiveDataset(),
  }));
  // 4. Client Interception Setup / Teardown
  const handleSetup = async (req: any, reply: any) => {
    const { client } = req.params as { client: string };
    const { models, apiKey, contextWindow, extraModels, virtualModels, agentModels, product, acknowledgeRunning, modelMode, apiKeyId } = (req.body || {}) as {
      models?: Record<string, string>;
      apiKey?: string;
      contextWindow?: number;
      extraModels?: string[];
      virtualModels?: string[];
      agentModels?: Record<string, string>;
      /** Family adapters: act on ONE product (`intellij-idea`, `goland`, …) instead of all. */
      product?: string;
      /** The operator was told the client is running and chose to proceed anyway. */
      acknowledgeRunning?: boolean;
      /** Console form mode — stamped into clientProfileMemory after success (follow auto-resync index). */
      modelMode?: 'default' | 'custom' | 'follow';
      /** Selected apiKeys[].id — stamped with modelMode; never the plaintext secret. */
      apiKeyId?: string;
    };
    const cleaned = models && typeof models === 'object'
      ? Object.fromEntries(Object.entries(models).map(([k, v]) => [k, String(v ?? 'auto').trim() || 'auto']))
      : undefined;
    const cleanedExtra = Array.isArray(extraModels)
      ? extraModels.map(s => String(s || '').trim()).filter(Boolean)
      : undefined;
    // Follow-mode virtual block: clamp to the known tier aliases in canonical
    // order — the field carries the key policy's allowed verdicts, never
    // arbitrary ids (concrete pins ride in extraModels).
    const cleanedVirtual = Array.isArray(virtualModels)
      ? [...VIRTUAL_AUTO_IDS].filter(id => virtualModels.map(s => String(s || '').trim()).includes(id))
      : undefined;
    const cw = Number(contextWindow);

    // Agent-binding payload (opencode hook): manual rows — agent name →
    // modelRef (''/'auto' dropped). A wrong write to opencode.jsonc is harder
    // to undo than a refused setup, so every ref must be routable (fail-fast).
    const allowedRefs = new Set<string>([
      // 'auto' is a legal slot ref (inherit-the-default): the adapter skips it.
      'auto', 'lite', 'plus', 'pro', 'ultra',
      ...registry.getAllModels().map(m => m.id),
      ...registry.getCombos().map(c => c.id),
      ...registry.getVariantExposures().map(v => v.id),
    ]);
    const manual: Record<string, string> = {};
    if (agentModels !== undefined) {
      if (!agentModels || typeof agentModels !== 'object' || Array.isArray(agentModels)) {
        return reply.status(400).send({ success: false, message: 'agentModels must be an object of agent name → modelRef' });
      }
      // The admin surface is still a trust boundary: shape-check before
      // iterating (Object.entries over a string would iterate per character).
      const manualEntries = Object.entries(agentModels);
      if (manualEntries.length > 100) {
        return reply.status(400).send({ success: false, message: 'agentModels exceeds 100 entries' });
      }
      for (const [agentName, raw] of manualEntries) {
        const ref = String(raw ?? '').trim();
        if (!ref || ref === 'auto') continue; // inherit the default model
        manual[agentName] = ref;
      }
    }
    // Fail-fast on any ref the gateway cannot resolve.
    const invalid = Object.entries(manual).filter(([, ref]) => !allowedRefs.has(ref)).map(([name, ref]) => `${name}→${ref}`);
    if (invalid.length > 0) {
      return reply.status(400).send({
        success: false,
        message: `Agent model refs not routable: ${invalid.join(', ')} — register the model / combo first`,
      });
    }
    const agentModelsPayload = agentModels !== undefined ? manual : undefined;

    const result = await setupClient(client, {
      ...(cleaned ? { models: cleaned } : {}),
      ...(apiKey?.trim() ? { apiKey: apiKey.trim() } : {}),
      ...(Number.isFinite(cw) && cw > 0 ? { contextWindow: Math.floor(cw) } : {}),
      ...(cleanedExtra ? { extraModels: cleanedExtra } : {}),
      ...(cleanedVirtual !== undefined ? { virtualModels: cleanedVirtual } : {}),
      ...(agentModelsPayload ? { agentModels: agentModelsPayload } : {}),
      ...(typeof product === 'string' && product.trim() ? { product: product.trim() } : {}),
      ...(acknowledgeRunning === true ? { acknowledgeRunning: true } : {}),
    });
    if (!result.success) return reply.status(400).send(result);
    // Authoritative follow-resync index: stamp after a successful setup so a
    // failed frontend rememberDraft cannot orphan a hooked follow client.
    const mode =
      modelMode === 'follow' || modelMode === 'custom' || modelMode === 'default' ? modelMode : undefined;
    const keyId = typeof apiKeyId === 'string' && apiKeyId.trim() ? apiKeyId.trim() : undefined;
    // A console setup carries the complete form mode: stamp the fields it
    // applied verbatim (including undefined for fields the form omitted), so a
    // later metadata-only resync replays the same selection — never stale
    // extra/virtual/agent values left by a previous mode. Non-console callers
    // keep the additive patch behavior.
    const consoleForm = mode !== undefined;
    if (
      consoleForm ||
      keyId ||
      cleaned ||
      agentModelsPayload ||
      cleanedExtra !== undefined ||
      cleanedVirtual !== undefined ||
      (Number.isFinite(cw) && cw > 0)
    ) {
      stampClientProfileMemory(client, {
        ...(mode ? { modelMode: mode } : {}),
        ...(keyId ? { apiKeyId: keyId } : {}),
        ...(consoleForm
          ? {
              models: cleaned,
              agentModels: agentModelsPayload,
              extraModels: cleanedExtra,
              virtualModels: cleanedVirtual,
            }
          : {
              ...(cleaned ? { models: cleaned } : {}),
              ...(agentModelsPayload ? { agentModels: agentModelsPayload } : {}),
              ...(cleanedExtra !== undefined ? { extraModels: cleanedExtra } : {}),
              ...(cleanedVirtual !== undefined ? { virtualModels: cleanedVirtual } : {}),
            }),
        ...(Number.isFinite(cw) && cw > 0 ? { contextWindow: Math.floor(cw) } : {}),
      });
    }
    return result;
  };

  const handleTeardown = async (req: any, reply: any) => {
    const { client } = req.params as { client: string };
    const { product, acknowledgeRunning } = (req.body || {}) as { product?: string; acknowledgeRunning?: boolean };
    const result = await teardownClient(client, {
      ...(typeof product === 'string' && product.trim() ? { product: product.trim() } : {}),
      ...(acknowledgeRunning === true ? { acknowledgeRunning: true } : {}),
    });
    if (!result.success) return reply.status(400).send(result);
    clearClientProfileMemory(client);
    return result;
  };

  app.post('/api/admin/client/:client/setup', handleSetup);
  app.post('/api/admin/client/:client/teardown', handleTeardown);

  // Console decider picks resolve through the ONE decision-plane cascade
  // (`providers/decider-candidates.ts`, shared with the routing judge): a
  // registered id as-is, a combo's first member, a bare tier alias's healthy
  // decision-surface pool head, `auto` → `systemone.defaultModel`. Undefined =
  // nothing routable behind the name; callers refuse, never silently fall back.
  // The combo head comes from config order rather than `pickComboLeader`, so
  // resolving a decider never consumes a chat rotation slot.

  /** Compact context window: 200000 → '200k', 1_048_576 → '1M'. */
  const fmtContext = (n: number): string =>
    n >= 1_000_000 ? `${+((n / 1_000_000).toFixed(1))}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);

  /**
   * Catalog enrichment tokens — decision-relevant facts the registry
   * registration does not carry, appended to a registered model's (or
   * variant's) description. Conditional by design: majority-true facts
   * (tool_call=yes, no image support on a text-only fleet) stay SILENT so the
   * per-question criteria repetition does not bloat the prompt — a token
   * appears only when it distinguishes the candidate or warns about it.
   */
  const catalogTokens = (cat: CatalogModel | undefined): string[] => {
    if (!cat) return [];
    const tokens: string[] = [];
    const ctx = cat.limit?.context;
    if (typeof ctx === 'number' && Number.isFinite(ctx) && ctx > 0) tokens.push(`context=${fmtContext(ctx)}`);
    const inMods = cat.modalities?.input;
    if (Array.isArray(inMods) && inMods.includes('image')) tokens.push('vision=yes (accepts image input)');
    if (cat.tool_call === false) tokens.push('tools=NO — cannot call tools, unsuitable for agent roles');
    if (cat.status === 'deprecated') tokens.push('status=deprecated — avoid unless no alternative');
    return tokens;
  };

  /**
   * One-line, model-readable description of a candidate — `criteria` values are
   * the ONLY per-option context the decision prompt carries (the whole
   * questions document is serialized verbatim by convert.ts
   * buildDecisionChatRequest). Registry data is the objective half (tier
   * membership, price, reasoning support, wire); catalog enrichment adds the
   * capability/context/lifecycle facts the registration does not carry
   * (context window, vision, tool calling, deprecated status) — see
   * catalogTokens. The frontend-supplied note carries what neither source can
   * know (caller context). Virtual ids resolve to no entity and are described
   * by what they MEAN, since "assign `lite`" is a legitimate pick. Deliberately
   * NO tier ladder here: writing "ultra = broadest" made every role land on
   * `ultra`.
   */
  /**
   * Price sentence for the decision prompt. An UNPRICED model must not render
   * as `$0/$0`: the LLM reads these lines when choosing a candidate, so a
   * fabricated zero is an active instruction to prefer it as "free".
   */
  const priceLine = (p: ModelRegistration['pricing']): string =>
    p
      ? `price $${p.input}/$${p.output} per 1M tokens in/out`
      : 'price unknown (no published dollar price — do NOT read this as free)';
  const describeCandidate = (rawId: string, note?: string, cat?: CatalogModel): string => {
    const m = registry.getModel(rawId);
    let body: string;
    if (m) {
      const tiers = registry.tiersOf(m);
      const parts = [
        `registered model; tiers=${tiers.length > 0 ? tiers.join('|') : 'none'}`,
        priceLine(m.pricing),
        ...catalogTokens(cat),
      ];
      if (m.wire === 'systemone') {
        parts.push('wire=systemone — decision protocol ONLY, cannot serve chat, never assign it to a chat role');
      } else if (m.wire) {
        parts.push(`wire=${m.wire}`);
      }
      const efforts = m.supportedReasoningEfforts;
      if (efforts && efforts.length > 0) parts.push(`reasoning=${efforts.join('|')}`);
      else if (m.supportsReasoningEffort) parts.push('reasoning=yes');
      body = parts.join('; ');
    } else if (registry.resolveVariantRef(rawId)) {
      // Variant sibling id (`<baseId>-<variantId>`): not a registry entry of its
      // own — the base model plus a pinned reasoning level (orchestrator
      // resolves it the same way). Calling it unregistered would steer the
      // decider away from a perfectly legal pick. The caller looks the catalog
      // record up by the BASE id and passes it in.
      const { base, variant } = registry.resolveVariantRef(rawId)!;
      const tiers = registry.tiersOf(base);
      const catTokens = catalogTokens(cat);
      body =
        `variant of ${base.id} (pins reasoning_effort '${variant.reasoningEffort}'); ` +
        `tiers=${tiers.length > 0 ? tiers.join('|') : 'none'}; ` +
        priceLine(base.pricing) +
        (catTokens.length > 0 ? `; ${catTokens.join('; ')}` : '') +
        `; wire=${base.wire ?? 'unknown'}`;
    } else if (registry.isCombo(rawId)) {
      body = `combo; members=${registry.resolveCombo(rawId).length} (the router picks a healthy member per request)`;
    } else if (rawId === 'auto') {
      body = 'virtual alias auto; cross-tier auto-routing — the router picks per tier policy, not a fixed model';
    } else if ((MEMBER_TIER_ORDER as readonly string[]).includes(rawId)) {
      body = `virtual alias '${rawId}'; ${TIER_PURPOSE[rawId as TierLevel]}; the router picks a healthy member of that tier pool`;
    } else {
      body = 'NOT registered and not routable — do not pick';
    }
    return note ? `${body} · ${note}` : body;
  };

  /**
   * Smart slot assignment (console "smart assign" button): ONE System One
   * decision call against a caller-chosen decider model — per-target 'choice'
   * questions over the candidate set, so every wire works: systemone-wire
   * deciders go through the native vendor passthrough, chat-wire ones through
   * the protocol conversion (JSON mode + repair), combos resolve to their
   * leader member first. Everything that defines the problem — the slot/role
   * list and the candidate set — is supplied by the frontend (the console
   * drafts ARE the truth, including unsaved edits); the backend only runs the
   * decision and never persists anything. The caller applies the returned
   * assignments to its own draft state.
   */
  app.post('/api/admin/client/:client/smart-assign', async (req, reply) => {
    const body = (req.body || {}) as {
      deciderModel?: string;
      targets?: { key: string; label?: string; role?: string; current?: string }[];
      candidates?: (string | { id: string; note?: string })[];
    };
    const decider = (body.deciderModel || '').trim();
    const targets = Array.isArray(body.targets) ? body.targets.filter((t) => t && t.key) : [];
    // Candidates are plain ids or { id, note } — the note (caller-supplied
    // context) contextualizes the choice but only `id` is a
    // legal assignment value.
    const rawCandidates = Array.isArray(body.candidates) ? body.candidates : [];
    const candidates = rawCandidates
      .map((c: any) => (typeof c === 'string' ? { id: c } : { id: String(c?.id || ''), note: typeof c?.note === 'string' ? c.note : undefined }))
      .filter((c: { id: string }) => c.id);
    if (!decider) return reply.status(400).send({ success: false, message: 'deciderModel is required' });
    if (targets.length === 0) return reply.status(400).send({ success: false, message: 'targets must not be empty' });
    if (candidates.length === 0) return reply.status(400).send({ success: false, message: 'candidates must not be empty' });

    // Resolve the pick to a PHYSICAL model through the SAME cascade the routing
    // judge walks (providers/decider-candidates.ts): physical id / combo head /
    // tier-alias pool head / `auto` → systemone.defaultModel.
    const model = resolveDecider(registry, decider);
    if (!model) {
      return reply.status(400).send({
        success: false,
        message: `Decider '${decider}' does not resolve to a routable model (unknown id, empty tier pool, or unset systemone.defaultModel)`,
      });
    }

    const state: Record<string, unknown> = {
      // Tier PURPOSE (what each rung is for), never a ranking: a ladder reads
      // as "ultra is the most/broadest" and then every role lands on it.
      tierPurpose: TIER_PURPOSE,
      task: 'Assign each role/slot the MOST suitable candidate id. Every candidate is described with its objective profile (tier membership, price per 1M tokens, context window, capability flags such as vision and tool calling where they distinguish the candidate, reasoning support, wire, lifecycle warnings); use that — never guess from the model name alone.',
      roles: targets.map((t) => ({
        key: t.key,
        name: t.label || t.key,
        // `purpose` = the client's OWN role description when it declares one
        // (opencode agent frontmatter / pi agent file / live service roster).
        // Absent means unknown — never synthesized server-side: role sets are
        // discovered per client and change with the installed package.
        ...(t.role ? { purpose: t.role } : {}),
        ...(t.current ? { current: t.current } : {}),
      })),
    };
    // Catalog enrichment, loaded ONCE per request: capability/context/lifecycle
    // facts the registry registration does not carry (see catalogTokens).
    // Lookup key is the provider-qualified registration id (`<provider>/<model>`
    // — exactly how boot-direct names registrations), so a plain Map.get per
    // candidate; variants resolve through their BASE id. Failure degrades
    // gracefully: candidates fall back to the registry-only description.
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    const catalogModels = new Map<string, CatalogModel>();
    try {
      for (const rec of await catalogRepository.list()) {
        for (const cm of rec.models) catalogModels.set(`${rec.id}/${cm.id}`, cm);
      }
    } catch {
      // catalog unavailable — describeCandidate simply receives undefined
    }
    const catalogOf = (rawId: string): CatalogModel | undefined => {
      const m = registry.getModel(rawId);
      if (m) return catalogModels.get(m.id);
      const v = registry.resolveVariantRef(rawId);
      return v ? catalogModels.get(v.base.id) : undefined;
    };

    const rubric = 'Pick exactly one candidate id per question. Match the role\'s WORK to the tier whose PURPOSE describes it (see tierPurpose), then weigh that candidate\'s described profile (capability needs, cost, latency). Do not default every role to one "best" model — the four tiers exist to separate that work. A candidate marked unable to serve chat is never a valid answer.';
    const questions: Record<string, { type: 'choice'; instructions: string; criteria: Record<string, string> }> = {};
    for (const t of targets) {
      questions[t.key] = {
        type: 'choice',
        instructions: rubric,
        criteria: Object.fromEntries(candidates.map((c) => [c.id, describeCandidate(c.id, c.note, catalogOf(c.id))])),
      };
    }

    const params = req.params as { client: string };
    let response;
    let upstreamKind: string = 'unknown';
    // Hard deadline: a dead/slow upstream must not hang the console request
    // forever (the native path has no built-in timeout; the converted path
    // honors the signal for its repair retry).
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), CONSOLE_DECIDER_TIMEOUT_MS);
    const startedAt = Date.now();
    try {
      const decision = await runSystemoneDecision(registry, { model: model.id, state, questions }, model, { signal: abort.signal });
      response = decision.response;
      upstreamKind = decision.upstreamKind;
    } catch (err: any) {
      const msg = abort.signal.aborted
        ? `Decider call timed out after ${CONSOLE_DECIDER_TIMEOUT_MS / 1000}s`
        : `Decider call failed: ${err?.message || err}`;
      req.log.warn({ client: params.client, decider, ms: Date.now() - startedAt, targets: targets.length, candidates: candidates.length, err: err?.message || String(err), aborted: abort.signal.aborted }, 'smart-assign: decider call failed');
      return reply.status(502).send({ success: false, message: msg });
    } finally {
      clearTimeout(deadline);
    }
    // Diagnosability: "the decider picked badly" is unactionable without the
    // INPUT it saw and the CHOICES it made. `state` is small (roles + task);
    // `criteriaSample` shows one rendered candidate description verbatim and
    // `criteriaChars` the total prompt weight; `answers` collapses each answer
    // to its chosen id, so a diff against expectations is one line per role.
    // The full questions document stays out of the log.
    req.log.info({
      client: params.client,
      decider,
      resolved: model.id,
      resolvedWire: model.wire,
      upstreamKind,
      ms: Date.now() - startedAt,
      targets: targets.length,
      candidates: candidates.length,
      criteriaChars: JSON.stringify(questions).length,
      criteriaSample: candidates[0] ? describeCandidate(candidates[0].id, candidates[0].note, catalogOf(candidates[0].id)) : '',
      state,
      answers: Object.fromEntries(
        Object.entries((response?.answers || {}) as Record<string, { choice?: unknown }>).map(([k, v]) => [k, v?.choice])
      ),
      usage: response?.usage,
    }, 'smart-assign: decider answered');

    const allowed = new Set(candidates.map((c) => c.id));
    const assignments: Record<string, string> = {};
    const invalid: string[] = [];
    for (const t of targets) {
      const v = (response?.answers?.[t.key] as { choice?: unknown } | undefined)?.choice;
      if (typeof v === 'string' && allowed.has(v.trim())) assignments[t.key] = v.trim();
      else invalid.push(t.key);
    }
    if (invalid.length > 0) {
      return reply.status(502).send({
        success: false,
        message: `Decider returned invalid/missing assignments for: ${invalid.join(', ')}`,
      });
    }
    return { status: 'ok', resolved: model.id, assignments };
  });

  /**
   * Resolve a decider name WITHOUT spending anything: the console shows
   * "→ <physical model>" next to the pick, so `lite` (a pool projection) and
   * `auto` (the System One default) are never blind choices about who answers.
   * Same resolver as the smart-assign call itself — one implementation.
   */
  app.get('/api/admin/decider/resolve', async (req, reply) => {
    const raw = String((req.query as { model?: string })?.model || '').trim();
    if (!raw) return reply.status(400).send({ success: false, message: 'model is required' });
    const candidates = deciderCandidates(registry, raw);
    if (candidates.length === 0) {
      return reply
        .status(404)
        .send({ success: false, message: `Decider '${raw}' does not resolve to a routable model` });
    }
    // `resolved` stays the head the console already renders; `candidates` is the
    // full ordered chain a decision call would walk, so a combo or a tier alias
    // never reads as a single blind choice.
    return {
      success: true,
      model: raw,
      resolved: candidates[0].model.id,
      candidates: candidates.map(c => ({ id: c.model.id, available: c.available })),
    };
  });

  // 4a. OpenCode agent inventory (agent model-binding UI): live v2 service
  //     roster (`GET /api/agent`, plugins included) with the file scan
  //     (built-ins + agent(s)/*.md + config nodes) as offline fallback.
  app.get('/api/admin/client/opencode/agents', async () => ({ status: 'ok', agents: await listOpenCodeAgentsLive() }));

  // 4b. Console webAuth — login/logout/session probes + credential management.
  // login/logout/session stay reachable pre-login (server.ts gate whitelist);
  // the two config endpoints ride the normal console gate (session cookie).
  app.get('/api/admin/auth/session', async (req) => {
    const disk = getRuntimeConfigRef() || loadConfig(); // runtime snapshot (see gate comment)
    const active = isWebAuthActive(disk);
    const cookieToken = parseSessionCookie(req.headers.cookie);
    return {
      status: 'ok',
      webAuth: {
        active,
        forced: !isLoopbackHost(disk.host),
        enabled: disk.webAuth?.enabled === true,
        hasPassword: hasWebAuthPassword(disk.webAuth),
      },
      authenticated: !active || verifySessionToken(cookieToken),
    };
  });

  app.post('/api/admin/auth/login', async (req, reply) => {
    const disk = getRuntimeConfigRef() || loadConfig(); // runtime snapshot (see gate comment)
    if (!isWebAuthActive(disk)) {
      return reply.status(400).send({ success: false, message: 'webAuth is not active on this gateway' });
    }
    const ip = req.ip || 'unknown';
    const allow = checkLoginAllowed(ip);
    if (!allow.allowed) {
      reply.header('retry-after', String(allow.retryAfterSec ?? 60));
      return reply.status(429).send({
        success: false,
        message: `Too many failed login attempts. Retry in ${allow.retryAfterSec}s.`,
      });
    }
    const body = req.body as { username?: string; password?: string };
    const ok =
      hasWebAuthCredentials(disk.webAuth) &&
      (body?.username?.trim() || '') === (disk.webAuth!.username || '').trim() &&
      (await verifyPassword(body?.password || '', disk.webAuth!.passwordHash));
    if (!ok) {
      recordLoginFailure(ip);
      return reply.status(401).send({ success: false, message: 'Invalid username or password' });
    }
    recordLoginSuccess(ip);
    reply.header('set-cookie', sessionSetCookie(createSessionToken()));
    return { status: 'ok' };
  });

  app.post('/api/admin/auth/logout', async (_req, reply) => {
    reply.header('set-cookie', sessionClearCookie());
    return { status: 'ok' };
  });

  app.get('/api/admin/auth/config', async () => {
    const disk = getRuntimeConfigRef() || loadConfig(); // runtime snapshot (see gate comment)
    return {
      status: 'ok',
      webAuth: {
        active: isWebAuthActive(disk),
        forced: !isLoopbackHost(disk.host),
        enabled: disk.webAuth?.enabled === true,
        username: disk.webAuth?.username || '',
        hasPassword: Boolean(disk.webAuth?.passwordHash),
        host: disk.host,
      },
    };
  });

  app.post('/api/admin/auth/config', async (req, reply) => {
    const body = req.body as { enabled?: boolean; username?: string; password?: string };
    const disk = getRuntimeConfigRef() || loadConfig(); // runtime snapshot (see gate comment)
    const wa = disk.webAuth || {};
    const nextEnabled = body?.enabled ?? wa.enabled === true;
    const username = body?.username !== undefined ? body.username.trim() : wa.username || '';
    if (body?.password !== undefined && body.password !== '' && body.password.length < 6) {
      return reply.status(400).send({ success: false, message: 'Password must be at least 6 characters' });
    }
    const passwordHash =
      body?.password !== undefined && body.password !== '' ? hashPassword(body.password) : wa.passwordHash;

    if (nextEnabled && (!username || !passwordHash)) {
      return reply.status(400).send({
        success: false,
        message: 'Enabling webAuth requires a username and a password (submit both, or keep the existing password).',
      });
    }
    if (!nextEnabled && !isLoopbackHost(disk.host)) {
      return reply.status(409).send({
        success: false,
        message: `webAuth cannot be disabled while the gateway binds non-loopback host '${disk.host}' — console login is mandatory.`,
      });
    }
    const result = saveConfig({
      webAuth: {
        enabled: nextEnabled || undefined,
        username: username || undefined,
        passwordHash: passwordHash || undefined,
      },
    });
    if (!result.success) return reply.status(400).send(result);
    return {
      status: 'ok',
      webAuth: { active: nextEnabled || !isLoopbackHost(disk.host), forced: !isLoopbackHost(disk.host), enabled: nextEnabled },
    };
  });

  // 5. Configuration Read & Write API
  // webAuth passwordHash is stripped from the payload — the UI never needs
  // it, and round-tripping it through the visual editor would invite erasure.
  app.get('/api/admin/config', async () => {
    const cfg = loadConfig();
    if (cfg.webAuth) {
      const { passwordHash: _ph, ...webAuthSafe } = cfg.webAuth;
      cfg.webAuth = webAuthSafe;
    }
    return { status: 'ok', config: cfg };
  });

  const validateMihomoProxyBeforeSave = (proxy: RouterConfig['proxy'] | undefined) => {
    const dnsError = mihomoDnsSplitValidationError(proxy?.mihomo?.dns);
    if (dnsError) {
      return {
        status: 400 as const,
        payload: {
          success: false,
          status: 'error',
          code: 'dns-country-required',
          message: dnsError,
        },
      };
    }
    const dir = mihomoWorkDir();
    if (mihomoConfigNeedsGeo(proxy?.mihomo) && !geoAssetsPresent(dir)) {
      return {
        status: 400 as const,
        payload: {
          success: false,
          status: 'error',
          code: 'geo-missing',
          message: 'GEOIP/GEOSITE rules or geo-based DNS split need the geo databases — download them in the proxy core panel first',
        },
      };
    }
    const missingSets = missingRuleSets(dir, proxy?.mihomo?.ruleProviders, proxy?.mihomo?.rules);
    if (missingSets.length > 0) {
      return {
        status: 400 as const,
        payload: {
          success: false,
          status: 'error',
          code: 'ruleset-missing',
          missing: missingSets,
          message: `RULE-SET rules need local rule-set files (${missingSets.join(', ')}) — download them in the proxy core panel first`,
        },
      };
    }
    return null;
  };

  // Route targets share the same name rule across URL and mihomo modes.
  // Previously saved names stay readable even when they cannot name a group.
  const endpointNameValidationError = (
    currentEndpoints: Array<{ name: string }> | undefined,
    mergedEndpoints: Array<{ name: string }> | undefined,
  ) => {
    if (!mergedEndpoints?.length) return null;
    const legacy = new Set((currentEndpoints ?? []).map((e) => e.name.toLowerCase()));
    const bad = mergedEndpoints.find(
      (e) => !MIHOMO_GROUP_NAME_RE.test(e.name) && !legacy.has(e.name.toLowerCase()),
    );
    if (!bad) return null;
    return {
      status: 400 as const,
      payload: {
        success: false,
        status: 'error',
        code: 'endpoint-name-invalid',
        message: `Endpoint name "${bad.name}" must be 1-64 characters without commas or control characters, like mihomo group names`,
      },
    };
  };

  const handleSaveConfig = async (req: any, reply: any) => {
    const body = req.body as Partial<RouterConfig>;
    if (!body || typeof body !== 'object') {
      return reply.status(400).send({ success: false, message: 'Invalid config payload' });
    }
    if (body.proxy && typeof body.proxy === 'object') {
      const currentProxy = loadConfig().proxy;
      const incomingMihomo = body.proxy.mihomo;
      const mergedProxy = mergeProxyConfig(currentProxy, body.proxy);
      if (incomingMihomo && typeof incomingMihomo === 'object') {
        const groupFieldTouched = (
          Object.prototype.hasOwnProperty.call(incomingMihomo, 'groups')
          || Object.prototype.hasOwnProperty.call(incomingMihomo, 'mainGroupGroups')
          || Object.prototype.hasOwnProperty.call(incomingMihomo, 'groupType')
          || Object.prototype.hasOwnProperty.call(incomingMihomo, 'selectedGroup')
        );
        if (groupFieldTouched) {
          const rawGroups = Object.prototype.hasOwnProperty.call(incomingMihomo, 'groups')
            ? incomingMihomo.groups
            : (currentProxy?.mihomo?.groups ?? []);
          const rawMainGroupGroups = Object.prototype.hasOwnProperty.call(incomingMihomo, 'mainGroupGroups')
            ? incomingMihomo.mainGroupGroups
            : (currentProxy?.mihomo?.mainGroupGroups ?? []);
          const groupError = validateMihomoGroupsBeforeSave({
            mainGroup: mergedProxy.mihomo?.selectedGroup ?? 'PROXY',
            mainGroupType: sanitizeGroupType(incomingMihomo.groupType ?? mergedProxy.mihomo?.groupType),
            rawMainGroupGroups,
            rawGroups,
            subscriptions: mergedProxy.mihomo?.subscriptions ?? [],
            manualNodes: mergedProxy.mihomo?.manualNodes ?? [],
          });
          if (groupError) {
            return reply.status(400).send({
              success: false,
              status: 'error',
              code: groupError.code,
              message: groupError.message,
              ...(groupError.detail ? { detail: groupError.detail } : {}),
            });
          }
        }
      }
      const validationError = mergedProxy.mode === 'mihomo'
        ? validateMihomoProxyBeforeSave(mergedProxy)
        : (incomingMihomo && Object.prototype.hasOwnProperty.call(incomingMihomo, 'dns')
            ? (() => {
                const dnsError = mihomoDnsSplitValidationError(mergedProxy.mihomo?.dns);
                return dnsError
                  ? {
                      status: 400 as const,
                      payload: {
                        success: false,
                        status: 'error',
                        code: 'dns-country-required',
                        message: dnsError,
                      },
                    }
                  : null;
              })()
            : null);
      if (validationError) {
        return reply.status(validationError.status).send(validationError.payload);
      }
      const nameError = endpointNameValidationError(currentProxy?.endpoints, mergedProxy.endpoints);
      if (nameError) {
        return reply.status(nameError.status).send(nameError.payload);
      }
    }
    const result = saveConfig(body);
    if (!result.success) return reply.status(400).send(result);
    // Profile-memory-only writes are the console's post-setup form snapshot,
    // not a model/routing change: rebuilding the pool would schedule the
    // metadata resync immediately after every manual setup.
    const profileMemoryOnly =
      Object.keys(body).length > 0 && Object.keys(body).every((key) => key === 'clientProfileMemory');
    // Hot-applied config sections: proxy policy (module singleton per call),
    // the capture recorder (enabled/toggles take effect immediately, no
    // gateway restart needed), custom model combos (registry re-reads the
    // combo map per request), tier member lists, and the breaker rules
    // (manager applyConfig: ruleset swap + invariant-2 reconciliation, spec
    // invariant 6). Within circuitBreaker only persistence.debounceMs still
    // needs a restart — the state store binds its debounce at boot.
    initProxyConfig(loadConfig().proxy);
    void reconcileMihomoSidecar(loadConfig().proxy).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[Mihomo] reconcile after config save failed: ${message}`);
    });
    // Ingress listeners follow the saved config (ADR-0060 revision
    // 2026-12-19): enabled + not running starts NOW (a save after a port-in-use
    // failure must not wait out the retry ladder); disabled cancels a queued
    // retry. A running listener is never stopped here — disable stays a
    // pending stop, so live client tunnels are not cut by a save.
    void reconcileIngressProxy(orchestrator).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[IngressProxy] reconcile after config save failed: ${message}`);
    });
    orchestrator.getCaptureRecorder().applyConfig(loadConfig().requestCapture);
    orchestrator.getSnapshotStore().applyConfig(loadConfig().sessionSnapshots);
    orchestrator.getSessionManager().applyConfig(loadConfig().session);
    applyResponsesChainConfig(loadConfig().responsesChain);
    orchestrator.getNativeChainStore().applyConfig(loadConfig().nativeChain);
    applyDecisionCaptureConfig(loadConfig().judge); // judge dataset sampling: single-key gate judge.collectEnabled, hot too
    applyRouteEntriesConfig(loadConfig().routeEntries); // experience-table gate: hot-applies lookup/writes
    applyDirectivesConfig(loadConfig().directives); // directive gate: hot-applies the reserved namespace + kill switch
    applyStreamingPosture(loadConfig().streaming); // streaming posture: both axes are read per request, so a save lands immediately
    orchestrator.getRegistry().applyCombos(loadConfig().combos);
    orchestrator.getRegistry().applyTierConfigNow(); // tier member lists commit immediately (no restart)
    if (!profileMemoryOnly) {
      try {
        await refreshDirectPool(orchestrator.getRegistry()); // provider-def sync: models/wires/chains match the defs file (no restart)
      } catch (err) {
        // Fail-open, but never silent: the registry keeps serving and may drift.
        console.warn(`[console] pool resync after config save failed (registry may drift): ${(err as Error).message}`);
      }
    }
    warnOnEmptyTierPools(); // no residual tier → an empty pool is now possible
    orchestrator
      .getRegistry()
      .getCircuitBreakerManager()
      .applyConfig(loadConfig().circuitBreaker, loadConfig().retry); // breaker rules hot-apply (next-decision-point semantics)
    return body.proxy ? { ...result, proxy: loadConfig().proxy } : result;
  };
  app.post('/api/admin/config', handleSaveConfig);

  // 6. Raw YAML Configuration
  app.get('/api/admin/config/raw', async () => ({ status: 'ok', yaml: getRawConfig(), path: getConfigPath() }));

  const handleSaveRawYaml = async (req: any, reply: any) => {
    const body = req.body as { yaml?: string };
    if (!body?.yaml || typeof body.yaml !== 'string') {
      return reply.status(400).send({ success: false, message: 'YAML content is required' });
    }
    let parsed: unknown;
    try {
      parsed = parseYaml(body.yaml);
    } catch {
      // Let saveRawConfig surface the YAML parse error in its standard format.
      parsed = undefined;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const { disk, tooNew } = migrateConfig(parsed);
      if (!tooNew) {
        const runtime = toRuntimeConfig(disk) as Partial<RouterConfig>;
        const rawMihomo = runtime.proxy?.mihomo;
        const sanitizedProxy = sanitizeProxyConfig(runtime.proxy);
        if (rawMihomo && typeof rawMihomo === 'object' && (
          Object.prototype.hasOwnProperty.call(rawMihomo, 'groups')
          || Object.prototype.hasOwnProperty.call(rawMihomo, 'mainGroupGroups')
          || Object.prototype.hasOwnProperty.call(rawMihomo, 'groupType')
          || Object.prototype.hasOwnProperty.call(rawMihomo, 'selectedGroup')
        )) {
          const groupError = validateMihomoGroupsBeforeSave({
            mainGroup: sanitizedProxy.mihomo?.selectedGroup ?? 'PROXY',
            mainGroupType: sanitizeGroupType(rawMihomo.groupType ?? sanitizedProxy.mihomo?.groupType),
            rawMainGroupGroups: rawMihomo.mainGroupGroups ?? [],
            rawGroups: rawMihomo.groups ?? [],
            subscriptions: sanitizedProxy.mihomo?.subscriptions ?? [],
            manualNodes: sanitizedProxy.mihomo?.manualNodes ?? [],
          });
          if (groupError) {
            return reply.status(400).send({
              success: false,
              status: 'error',
              code: groupError.code,
              message: groupError.message,
              ...(groupError.detail ? { detail: groupError.detail } : {}),
            });
          }
        }
        // Same contract as the JSON save: a written DNS block is validated in
        // every mode, so an invalid split cannot hide until the mode switches.
        const dnsError = mihomoDnsSplitValidationError(sanitizedProxy.mihomo?.dns);
        if (dnsError) {
          return reply.status(400).send({
            success: false,
            status: 'error',
            code: 'dns-country-required',
            message: dnsError,
          });
        }
        if (sanitizedProxy.mode === 'mihomo') {
          const validationError = validateMihomoProxyBeforeSave(sanitizedProxy);
          if (validationError) {
            return reply.status(validationError.status).send(validationError.payload);
          }
        }
        const nameError = endpointNameValidationError(loadConfig().proxy?.endpoints, sanitizedProxy.endpoints);
        if (nameError) {
          return reply.status(nameError.status).send(nameError.payload);
        }
      }
    }
    const result = saveRawConfig(body.yaml);
    if (!result.success) return reply.status(400).send(result);
    initProxyConfig(loadConfig().proxy); // hot-apply proxy policy (see handleSaveConfig)
    void reconcileMihomoSidecar(loadConfig().proxy).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[Mihomo] reconcile after config save failed: ${message}`);
    });
    void reconcileIngressProxy(orchestrator).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[IngressProxy] reconcile after config save failed: ${message}`);
    });
    orchestrator.getCaptureRecorder().applyConfig(loadConfig().requestCapture); // hot-apply capture too
    orchestrator.getSnapshotStore().applyConfig(loadConfig().sessionSnapshots); // hot-apply the handoff store too
    orchestrator.getSessionManager().applyConfig(loadConfig().session); // hot-apply session TTL/strategy/cap too
    applyResponsesChainConfig(loadConfig().responsesChain); // hot-apply Responses chain budgets too
    orchestrator.getNativeChainStore().applyConfig(loadConfig().nativeChain); // hot-apply native-chain budgets too
    applyDecisionCaptureConfig(loadConfig().judge); // hot-apply the judge dataset-sampling gate too (judge.collectEnabled)
    applyRouteEntriesConfig(loadConfig().routeEntries); // hot-apply the experience-table gate too
    applyDirectivesConfig(loadConfig().directives); // hot-apply the directive namespace too
    applyStreamingPosture(loadConfig().streaming); // hot-apply the streaming posture too (two axes, per-request reads)
    orchestrator.getRegistry().applyCombos(loadConfig().combos); // hot-apply combos too
    orchestrator.getRegistry().applyTierConfigNow(); // hot-commit tier member lists too
    warnOnEmptyTierPools(); // no residual tier → an empty pool is now possible
    orchestrator
      .getRegistry()
      .getCircuitBreakerManager()
      .applyConfig(loadConfig().circuitBreaker, loadConfig().retry); // hot-apply breaker rules too (see handleSaveConfig)
    try {
      await refreshDirectPool(orchestrator.getRegistry()); // provider-def sync on the raw path too (no restart)
    } catch (err) {
      // Fail-open, but never silent: the registry keeps serving and may drift.
      console.warn(`[console] pool resync after config save failed (registry may drift): ${(err as Error).message}`);
    }
    return result;
  };
  app.post('/api/admin/config/raw', handleSaveRawYaml);

  // 6b. Dynamic comment panel data — config.yaml is ZERO-COMMENT on disk
  // (ADR-0016); the Config File page renders per-field comments from these
  // dictionaries in the operator's language. Runtime-path keyed; the panel
  // walks the flat runtime shape the same way loadConfig expands it.
  app.get('/api/admin/config/comments', async (req) => {
    const query = req.query as Record<string, unknown>;
    const lang = commentLangFromQuery(query.lang);
    const zh = lang === 'zh-CN';
    return {
      status: 'ok',
      lang,
      header: zh ? YAML_FILE_HEADER_ZH : YAML_FILE_HEADER_EN,
      fields: zh ? YAML_FIELD_COMMENTS_ZH : YAML_FIELD_COMMENTS_EN,
    };
  });

  // 6a. Ingress-proxy MITM CA export — clients using the inbound forward
  // proxy must trust this CA. Generated on first request when absent (the
  // same idempotent ensureCa the proxy itself uses).
  const handleIngressProxyCa = async (_req: any, reply: any) => {
    const cfg = loadConfig();
    const caDir = resolveCaDir(cfg.ingressProxy?.caDir);
    try {
      const ca = ensureCa(caDir);
      reply.header('content-type', 'application/x-pem-file');
      reply.header('content-disposition', 'attachment; filename="ocr-proxy-ca.pem"');
      return reply.send(ca.caCertPem);
    } catch (err: any) {
      return reply.status(500).send({ status: 'error', message: err?.message || 'Failed to load CA' });
    }
  };
  app.get('/api/admin/proxy/ingress/ca', handleIngressProxyCa);

  // 6a-bis. CA identity for the console card: absolute path, SHA-256
  // fingerprint and validity. Never key material — clients use it to check
  // that the root they installed is the root this proxy signs with.
  app.get('/api/admin/proxy/ingress/ca/meta', async (_req, reply) => {
    const cfg = loadConfig();
    try {
      return { status: 'ok', ...describeCa(cfg.ingressProxy?.caDir) };
    } catch (err: any) {
      return reply.status(500).send({ status: 'error', message: err?.message || 'Failed to load CA' });
    }
  });
  // 6a-ter. Trust state for the console card: does the platform store that
  // clients verify against hold THIS CA? Tri-state on purpose — `unknown` means
  // the probe could not run, never "not trusted". Cached 60s (the probe spawns
  // platform tools); `force=1` bypasses the TTL for an operator re-check after
  // an install.
  app.get('/api/admin/proxy/ingress/ca/trust', async (req) => {
    const cfg = loadConfig();
    const caPath = caCertPath(cfg.ingressProxy?.caDir);
    const force = String((req.query as Record<string, unknown> | undefined)?.force ?? '') === '1';
    // Fail SOFT: the console renders a tri-state chip, so a probe that cannot
    // run is `unknown`, never a 500 that makes the chip silently disappear.
    // `checkedAt` stays absent while no probe ran (no PEM to identify).
    if (!fs.existsSync(caPath)) return { status: 'ok', trusted: 'unknown' as const, caPath };
    try {
      return { status: 'ok', ...(await probeCaTrustedCached(caPath, { force })), caPath };
    } catch {
      return { status: 'ok', trusted: 'unknown' as const, caPath };
    }
  });

  // 6a-quater. Installed-root DETECTION (on demand, read-only): which OCR roots
  // do this machine's trust stores actually hold? The trust route above answers
  // "is OUR CA trusted" and cannot see leftovers — a rotated root stays trusted
  // by every verifier while the chip shows green. Detection, not monitoring: no
  // cache, no timer, no persisted state (trust is machine state, ADR-0008).
  // `state: 'unknown'` means no store could be read — the console must render
  // that as "could not check", never as "nothing installed".
  app.get('/api/admin/proxy/ingress/ca/installed', async (_req, reply) => {
    const cfg = loadConfig();
    try {
      return { status: 'ok', ...(await listInstalledOcrCas({ caDir: cfg.ingressProxy?.caDir })) };
    } catch (err: any) {
      return reply.status(500).send({ status: 'error', message: err?.message || 'Failed to enumerate installed CAs' });
    }
  });

  // 6b. Tier member lists — candidate pool snapshots (console preview).
  // Manual membership is a PURE projection of (model id × tiers.members);
  // auto membership is a PURE projection of the declared auto policy.
  // PREVIEW never mutates live pools — real membership is committed ONLY by
  // the save events below (applyTierConfigNow), so editing takes effect
  // without a restart.
  const autoReasonById = (policies: any) => {
    const decision = registry.previewAutoDecision(policies);
    const map = new Map<string, { admitted: boolean; excludeReason?: string; priceLabel: string; notes: string[]; tiers: string[] }>();
    if (!decision) return map;
    for (const row of decision.verdicts) {
      map.set(row.id, { admitted: row.admitted, excludeReason: row.excludeReason, priceLabel: row.priceLabel, notes: row.notes, tiers: row.tiers });
    }
    return map;
  };

  const projectTierPools = async (policies: any) => {
    const pools: Record<string, unknown> = {};
    const reasons = autoReasonById(policies);
    const shape = (tier: (typeof MEMBER_TIER_ORDER)[number], pool: { model: any; weight: number }[]) =>
      pool.map(({ model, weight }) => ({
        id: model.id,
        provider: model.provider,
        upstreamModel: model.upstreamModel,
        priority: model.priority,
        isDefaultInTier: Boolean(model.isDefaultInTier),
        inputPrice: model.pricing?.input,
        outputPrice: model.pricing?.output,
        // Decision 6 aggregate: healthy iff at least one credential tuple serves —
        // a model whose every credential is cooling shows down here exactly as it
        // does to the pool builders.
        healthy: registry.modelAvailable(model).available,
        weight,
        reason: isAutoTier(policies, tier) ? reasons.get(model.id) : undefined,
      }));
    for (const tier of MEMBER_TIER_ORDER) {
      const { pool, excluded } = registry.resolveTierPool(tier, policies);
      pools[tier] = { pool: shape(tier, pool), excluded };
    }
    return pools;
  };

  // membership is explicit — an empty pool means the member list is
  // empty or matches no registered model. Degradation is allowed but never
  // silent — warn on every commit.
  const warnOnEmptyTierPools = () => {
    const tiers = loadConfig().tiers;
    const resolved = registry.expandedMemberRules(tiers);
    for (const tier of MEMBER_TIER_ORDER) {
      const { pool } = registry.resolveTierPool(tier, tiers);
      if (pool.length === 0) {
        const deadRef = resolved.dead.some((d) => d.tier === tier);
        const auto = isAutoTier(tiers, tier);
        const cause = auto
          ? 'the auto policy admitted no model for this rung'
          : deadRef
          ? 'its combo reference(s) contribute no members'
          : resolved.tiers[tier].length === 0
            ? 'the member list is empty'
            : 'no rule matches a registered model';
        console.warn(
          `[Console] Tier '${tier}' has an EMPTY candidate pool (${cause}) — its requests will degrade to another tier. ` +
          (auto
            ? 'Connect a qualifying cloud chat model, or switch this rung to manual membership on the /tiers page.'
            : `Add models to tiers.${tier}.members on the /tiers page.`),
        );
      }
    }
  };

  const handleTierPools = async () => {
    // Snapshot of the SAVED file state (what a restart would load anyway, and
    // what the save-commit has already applied).
    const freshTiers = loadConfig().tiers;
    return {
      status: 'ok',
      membershipModes: membershipModesOf(freshTiers),
      pools: await projectTierPools(freshTiers),
      members: registry.expandedMemberRules(freshTiers).tiers,
      autoVerdicts: registry.previewAutoDecision(freshTiers)?.verdicts ?? [],
    };
  };
  app.get('/api/admin/tier-pools', handleTierPools);

  // 6b'. Live (committed) tier pool snapshot — reflects the registry's
  // current m.tier (the last applyTierConfigNow result) plus the global
  // tiers.exclude filter. No preview; what the runtime would actually use.
  //
  // Read-only on purpose: the previous version called applyTierConfigNow()
  // here as a "force-commit view" trick, but that mutated m.tier on every
  // Live tab open — a stealth commit with no save event behind it.
  // The console must NEVER write routing state from a GET. Out-of-band file
  // edits get picked up on the next save commit (the console already triggers
  // applyTierConfigNow in handleSaveConfig / handleSaveRawYaml).
  const handleTierPoolsLive = async () => {
    const policies = registry.getTierPolicies();
    const pools: Record<string, unknown> = {};
    for (const tier of MEMBER_TIER_ORDER) {
      const { pool, excluded } = registry.resolveTierPool(tier, policies);
      const reasons = autoReasonById(policies);
      pools[tier] = {
        pool: pool.map(({ model, weight }) => ({
          id: model.id,
          provider: model.provider,
          upstreamModel: model.upstreamModel,
          priority: model.priority,
          isDefaultInTier: Boolean(model.isDefaultInTier),
          inputPrice: model.pricing?.input,
          outputPrice: model.pricing?.output,
          // Decision 6 aggregate: healthy iff at least one credential tuple serves —
          // a model whose every credential is cooling shows down here exactly as it
          // does to the pool builders.
          healthy: registry.modelAvailable(model).available,
          weight,
          reason: isAutoTier(policies, tier) ? reasons.get(model.id) : undefined,
        })),
        excluded,
      };
    }
    return {
      status: 'ok',
      live: true,
      membershipModes: membershipModesOf(policies),
      pools,
      autoVerdicts: registry.previewAutoDecision(policies)?.verdicts ?? [],
    };
  };
  app.get('/api/admin/tier-pools/live', handleTierPoolsLive);

  // 6b'. Ephemeral preview from UNSAVED form state — { tiers } in the body;
  // the console shows what the pools WOULD be, without touching routing.
  const handleTierPoolsPreview = async (req: any) => {
    const body = req.body as { tiers?: unknown };
    const tiers = withResolvedMembershipMode((body?.tiers ?? loadConfig().tiers ?? {}) as any);
    return {
      status: 'ok',
      preview: true,
      membershipModes: membershipModesOf(tiers),
      pools: await projectTierPools(tiers),
      members: registry.expandedMemberRules(tiers as any).tiers,
      autoVerdicts: registry.previewAutoDecision(tiers)?.verdicts ?? [],
    };
  };
  app.post('/api/admin/tier-pools/preview', handleTierPoolsPreview);

  // Check: dry-run validation of a DRAFT tiers config — non-blocking warnings:
  //   orphan         — a rule matching no registered model (rename / typo / removed)
  //   deadCombo      — a combo:<id> ref contributing nothing (unknown / disabled /
  //                    shadowed / zero registered members)
  //   windowBelowRung — a member whose real prompt window is smaller than its
  //                    tier's DECLARED virtual window (ADR-0041). Membership is
  //                    rule-driven, so a small model can join a wide rung at any
  //                    save; the gateway publishes the declared window and never
  //                    truncates, so the mismatch would surface as an upstream
  //                    overflow. Advisory only — the operator decides.
  // Cross-tier overlap is NOT warned: membership is a per-tier projection, a
  // model (or combo ref) joining several tiers is legal by contract.
  const handleTiersCheck = async (req: any) => {
    const body = req.body as { tiers?: unknown };
    const tiers = withResolvedMembershipMode((body?.tiers ?? loadConfig().tiers ?? {}) as any);
    const expanded = registry.expandedMemberRules(tiers);
    const members = expanded.tiers;
    const modelIds = registry
      .getAllModels()
      .filter((m) => m.autoTier)
      .map((m) => m.id);
    const orphans: { tier: string; pattern: string }[] = [];
    for (const tier of MEMBER_TIER_ORDER) {
      for (const rule of members[tier]) {
        // exact rules = combo-expanded ids: registered by construction, and a
        // hand-configured member (no autoTier stamp) is not in modelIds — flagging
        // them here would be a false positive; ref liveness is deadCombo's job
        if (rule.exact) continue;
        if (!modelIds.some((id) => globMatchAny([rule.pattern], id))) orphans.push({ tier, pattern: rule.pattern });
      }
    }
    // Rule 2 of ADR-0041: compare each member's REAL catalog window against the
    // rung's declared window. Best effort — an unreadable catalog or an id
    // without a record is "not stated", never a warning.
    const belowRung: { tier: string; model: string; window: number; rung: number }[] = [];
    try {
      const listCatalog = async () => (await import('../opencode/catalog/repository.js')).catalogRepository.list();
      const allIds = registry.getAllModels().map((m) => m.id);
      const { lookup } = await findMemberCatalogRecords(allIds, listCatalog);
      const seen = new Set<string>();
      for (const tier of MEMBER_TIER_ORDER) {
        const rung = VIRTUAL_CONTEXT_WINDOWS[tier];
        for (const rule of members[tier]) {
          const matched = rule.exact ? [rule.pattern] : allIds.filter((id) => globMatchAny([rule.pattern], id));
          for (const id of matched) {
            const window = lookup(id)?.limit?.context;
            if (typeof window !== 'number' || window <= 0 || window >= rung) continue;
            const key = `${tier}:${id}`;
            if (seen.has(key)) continue;
            seen.add(key);
            belowRung.push({ tier, model: id, window, rung });
          }
        }
      }
    } catch {
      /* catalog unavailable — the advisory is best-effort */
    }
    return {
      status: 'ok',
      warnings: [
        ...orphans.map((o) => ({ kind: 'orphan' as const, tier: o.tier, pattern: o.pattern })),
        ...expanded.dead.map((d) => ({ kind: 'deadCombo' as const, tier: d.tier, pattern: d.ref })),
        ...belowRung.map((b) => ({ kind: 'windowBelowRung' as const, ...b })),
      ],
    };
  };
  app.post('/api/admin/tiers/check', handleTiersCheck);

  // Switch ONE rung's membership mode. The switch NEVER writes members: a
  // dormant list on disk becomes that rung's manual list verbatim, a rung
  // without one is empty until the membership table ticks models into it;
  // manual → auto leaves disk members dormant. Other rungs keep their own mode.
  app.post('/api/admin/tiers/membership-mode', async (req: any, reply: any) => {
    const body = req.body as { tier?: unknown; mode?: unknown };
    const tier = body?.tier;
    const mode = body?.mode;
    if (tier !== 'lite' && tier !== 'plus' && tier !== 'pro' && tier !== 'ultra') {
      return reply.status(400).send({ success: false, message: 'tier must be lite, plus, pro, or ultra' });
    }
    if (mode !== 'auto' && mode !== 'manual') {
      return reply.status(400).send({ success: false, message: 'mode must be auto or manual' });
    }
    const current = materializeTiersForMutation(loadConfig().tiers);
    const next = { ...current, [tier]: { ...(current[tier] ?? {}), membershipMode: mode } };
    const result = saveConfig({ tiers: next });
    if (!result.success) return reply.status(400).send(result);
    registry.applyCombos(loadConfig().combos);
    registry.applyTierConfigNow();
    try {
      await refreshDirectPool(registry);
    } catch (err) {
      // Fail-open, but never silent: the registry keeps serving and may drift.
      console.warn(`[console] pool resync after tier membership-mode change failed (registry may drift): ${(err as Error).message}`);
    }
    warnOnEmptyTierPools();
    return {
      status: 'ok',
      tier,
      membershipMode: mode,
      membershipModes: membershipModesOf(loadConfig().tiers),
      tiers: loadConfig().tiers,
    };
  });

  // Recompute auto pools by rebuilding the direct pool: catalog facts AND
  // registration pricing both come from that rebuild. Never writes members.
  app.post('/api/admin/tiers/recompute', async (_req: any, reply: any) => {
    try {
      await refreshDirectPool(registry);
      return {
        status: 'ok',
        membershipModes: membershipModesOf(registry.getTierPolicies()),
        autoVerdicts: registry.getAutoDecision()?.verdicts ?? [],
      };
    } catch (err: any) {
      return reply.status(500).send({ success: false, message: err?.message || 'recompute failed' });
    }
  });

  // End-to-end tier test — one REAL minimal completion pinned to the tier via
  // the bare tier alias: the same force_tier path a client's
  // `model: "pro"` request takes (tier aliases are reserved gateway ids,
  // never pool-routed). One run only
  // exercises the SELECTED member (the default credential, or the round-robin
  // pick), never the whole pool — deep per-model checks stay on the providers
  // page. An EMPTY tier degrades inside getModelForTier (the session-pin birth
  // representative falls down the escalate→plus→lite chain, server-warned with
  // reason=empty-pool) — modelUsed then names the NON-tier landing model, the
  // same drift a real client request experiences. ok:false is a real test
  // outcome (chain exhausted / every member rejected); an unknown tier name is
  // a precondition (400) that never spends an upstream call.
  app.post('/api/admin/tiers/:tier/test', async (req: any, reply: any) => {
    const { tier } = req.params as { tier: string };
    if (!(MEMBER_TIER_ORDER as readonly string[]).includes(tier)) {
      return reply.status(400).send({ success: false, reasonCode: 'unknown_tier', tier });
    }
    try {
      const result = await orchestrator.process(
        {
          model: tier,
          stream: false,
          input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'ping' }] }],
          generation: { maxOutputTokens: 1 },
        },
        { wire: 'openai-chat', clientIp: req.ip, headers: req.headers, fastifyRequest: req }
      );
      return {
        status: 'ok',
        ok: true,
        tier,
        modelUsed: result.modelUsed,
        latencyMs: result.latencyMs,
        failoverOccurred: result.failoverOccurred === true,
        ...(result.failoverPath?.length ? { failoverPath: result.failoverPath } : {}),
        ...(result.servedCredentialPrefix ? { servedCredentialPrefix: result.servedCredentialPrefix } : {}),
      };
    } catch (err: unknown) {
      // Same status mapping as the combo test route (identical execution-error
      // policy): explicit 4xx/5xx pass through, anything else collapses to 500.
      const e = err as { statusCode?: unknown; message?: string } | null | undefined;
      const statusCode = e?.statusCode;
      const status =
        typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600
          ? statusCode
          : 500;
      return reply.status(200).send({
        status: 'ok',
        ok: false,
        tier,
        httpStatus: status,
        error: e?.message || 'Tier test failed',
      });
    }
  });

  // 6b-2. Catalog source management — view/add/remove/toggle/refresh the remote
  // catalog sources (config.catalog.sources). Mutations apply to the live
  // CatalogRepository immediately (no gateway restart) and are persisted to
  // config.yaml so they survive restarts. The 'models-dev' baseline source is
  // mandatory: the repository rejects its removal/disabling with 403, and a row
  // reproducing a RETIRED baseline shape is refused too (sources/registry.ts
  // drops that alias, so accepting it would persist a source that vanishes).
  const persistCatalogSources = async () => {
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    const current = loadConfig().catalog ?? {};
    saveConfig({
      catalog: {
        ...current,
        sources: catalogRepository.configuredSources().map((d) => ({
          id: d.id,
          type: d.type,
          url: d.url,
          enabled: d.enabled,
          priority: d.priority,
          // 'custom' sources are invalid without their field mapping — persist
          // it too, otherwise the first save silently wipes it from config.yaml
          ...(d.map ? { map: d.map } : {}),
        })),
      },
    });
  };

  const listCatalogSources = async () => {
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    return {
      status: 'ok',
      syncIntervalMs: catalogRepository.syncInterval,
      // The ladder is per-pass (a degraded run comes back in the retry window), so the
      // console cannot derive this from the period — the repository reports it.
      nextSyncAt: catalogRepository.nextSyncAt,
      sources: catalogRepository.sourceStates(),
    };
  };

  // Hot-apply the auto-sync period (no restart) and persist to config.yaml.
  const handleSetCatalogSyncInterval = async (req: any, reply: any) => {
    const body = req.body ?? {};
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    try {
      catalogRepository.setSyncInterval(Number(body.intervalMs));
      const current = loadConfig().catalog ?? {};
      const result = saveConfig({ catalog: { ...current, syncIntervalMs: catalogRepository.syncInterval } });
      if (!result.success) return reply.status(400).send(result);
      return { status: 'ok', syncIntervalMs: catalogRepository.syncInterval };
    } catch (err: any) {
      return reply.status(err?.statusCode ?? 400).send({ success: false, error: err?.message });
    }
  };

  const handleAddCatalogSource = async (req: any, reply: any) => {
    const body = req.body ?? {};
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    try {
      const source = await catalogRepository.addSource({
        id: String(body.id ?? ''),
        type: String(body.type ?? ''),
        url: String(body.url ?? ''),
        priority: typeof body.priority === 'number' ? body.priority : undefined,
        enabled: body.enabled,
        map: body.map && typeof body.map === 'object' ? body.map : undefined,
      });
      await persistCatalogSources();
      await catalogRepository.ensureOcrStore();
      return { status: 'ok', source };
    } catch (err: any) {
      return reply.status(err?.statusCode ?? 400).send({ success: false, error: err?.message ?? 'failed to add source' });
    }
  };

  const handleToggleCatalogSource = async (req: any, reply: any) => {
    const body = req.body ?? {};
    if (typeof body.enabled !== 'boolean') {
      return reply.status(400).send({ success: false, error: 'body.enabled (boolean) is required' });
    }
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    try {
      const source = await catalogRepository.setSourceEnabled(req.params.id, body.enabled);
      await persistCatalogSources();
      await catalogRepository.ensureOcrStore();
      return { status: 'ok', source };
    } catch (err: any) {
      return reply.status(err?.statusCode ?? 400).send({ success: false, error: err?.message });
    }
  };

  const handleRemoveCatalogSource = async (req: any, reply: any) => {
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    try {
      catalogRepository.removeSource(req.params.id);
      await persistCatalogSources();
      await catalogRepository.ensureOcrStore();
      return { status: 'ok' };
    } catch (err: any) {
      return reply.status(err?.statusCode ?? 400).send({ success: false, error: err?.message });
    }
  };

  const handleRefreshCatalogSource = async (req: any, reply: any) => {
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    try {
      const source = await catalogRepository.refreshSource(req.params.id);
      // Rebuild + persist the OCR store immediately so catalog/ocr.json reflects
      // the refresh the moment this call returns.
      await catalogRepository.ensureOcrStore();
      return { status: 'ok', source };
    } catch (err: any) {
      return reply.status(err?.statusCode ?? 400).send({ success: false, error: err?.message });
    }
  };

  const handleRefreshCatalogSources = async () => {
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    await catalogRepository.refreshAll();
    await catalogRepository.ensureOcrStore();
    return { status: 'ok', sources: catalogRepository.sourceStates() };
  };

  const getCatalogSourceData = async (req: any, reply: any) => {
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    try {
      const data = catalogRepository.sourceData(req.params.id);
      return { status: 'ok', ...data };
    } catch (err: any) {
      return reply.status(err?.statusCode ?? 400).send({ success: false, error: err?.message });
    }
  };

  // Toggle one model id in catalog.lockedModels (locally anchored: remote sources
  // never overwrite its maintained values, explicit zeros included). Hot-effective:
  // the repository reads config.yaml live on every aggregation.
  const handleLockCatalogModel = async (req: any, reply: any) => {
    const body = req.body as { id?: string; locked?: boolean };
    if (!body?.id || typeof body.locked !== 'boolean') {
      return reply.status(400).send({ success: false, error: 'body.id (string) and body.locked (boolean) are required' });
    }
    const current = loadConfig().catalog ?? {};
    const set = new Set(current.lockedModels ?? []);
    if (body.locked) set.add(String(body.id));
    else set.delete(String(body.id));
    const lockedModels = [...set].sort();
    const result = saveConfig({ catalog: { ...current, lockedModels } });
    if (!result.success) return reply.status(400).send(result);
    return { status: 'ok', lockedModels };
  };

  const listLockedCatalogModels = async () => ({
    status: 'ok',
    lockedModels: loadConfig().catalog?.lockedModels ?? [],
  });

  // The FULL OCR catalog view (catalogRepository.list()): defs-file
  // definitions + credentials first, then provider-catalog sources (builtin
  // baseline) and model-list enrichments, service baseURL hints — the exact
  // aggregation the /providers and /models pages are built on.
  const getCatalogOcr = async () => {
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    const providers = await catalogRepository.list();
    return { status: 'ok', providers };
  };

  // Aggregate-level model overrides (OCR Catalog viewer edits) — a separate
  // editing plane from defs-file definitions. Applied LAST on the
  // aggregation so edited values always win over sourced values.
  const handleGetCatalogOverride = async (req: any) => {
    const { getOverride } = await import('../opencode/catalog/overrides-store.js');
    const q = req.query as { providerId?: string; modelId?: string };
    if (!q.providerId || !q.modelId) return { status: 'ok', entry: null };
    return { status: 'ok', entry: getOverride(q.providerId, q.modelId) ?? null };
  };

  const handlePutCatalogOverride = async (req: any, reply: any) => {
    const body = req.body as { providerId?: string; modelId?: string; entry?: any };
    if (!body?.providerId || !body?.modelId || typeof body.entry !== 'object') {
      return reply.status(400).send({ success: false, error: 'providerId, modelId and entry are required' });
    }
    const { upsertOverride } = await import('../opencode/catalog/overrides-store.js');
    const result = upsertOverride(String(body.providerId), String(body.modelId), body.entry);
    if (!result.success) return reply.status(400).send(result);
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    await catalogRepository.ensureOcrStore();
    return { status: 'ok' };
  };

  const handleDeleteCatalogOverride = async (req: any, reply: any) => {
    const q = req.query as { providerId?: string; modelId?: string };
    if (!q.providerId || !q.modelId) {
      return reply.status(400).send({ success: false, error: 'providerId and modelId are required' });
    }
    const { removeOverride } = await import('../opencode/catalog/overrides-store.js');
    const result = removeOverride(q.providerId, q.modelId);
    if (!result.success) return reply.status(400).send(result);
    const { catalogRepository } = await import('../opencode/catalog/repository.js');
    await catalogRepository.ensureOcrStore();
    return { status: 'ok' };
  };

  for (const prefix of ['/api/admin']) {
    app.get(`${prefix}/catalog/sources`, listCatalogSources);
    // Source mutations change the catalog universe the pool builder consumes —
    // resync the pool so pricing/modality/tier inputs cannot drift.
    app.post(`${prefix}/catalog/sources`, withPoolSync(registry, handleAddCatalogSource));
    app.post(`${prefix}/catalog/sources/refresh`, withPoolSync(registry, handleRefreshCatalogSources));
    app.post(`${prefix}/catalog/sources/:id/refresh`, withPoolSync(registry, handleRefreshCatalogSource));
    app.put(`${prefix}/catalog/sources/:id`, withPoolSync(registry, handleToggleCatalogSource));
    app.delete(`${prefix}/catalog/sources/:id`, withPoolSync(registry, handleRemoveCatalogSource));
    app.get(`${prefix}/catalog/sources/:id/data`, getCatalogSourceData);
    app.get(`${prefix}/catalog/locked-models`, listLockedCatalogModels);
    app.post(`${prefix}/catalog/locked-models`, withPoolSync(registry, handleLockCatalogModel));
    app.get(`${prefix}/catalog/ocr`, getCatalogOcr);
    app.get(`${prefix}/catalog/override`, handleGetCatalogOverride);
    app.put(`${prefix}/catalog/override`, withPoolSync(registry, handlePutCatalogOverride));
    app.delete(`${prefix}/catalog/override`, withPoolSync(registry, handleDeleteCatalogOverride));
    app.post(`${prefix}/catalog/sync-interval`, handleSetCatalogSyncInterval);
  }

  // 6c. Custom model combos — resolved member view for the /combos console
  // page. Reads the FRESH config (loadConfig) so a just-saved combo shows up
  // without a restart; member health/breaker state comes from the live
  // registry, and unregistered member ids are flagged via registered:false.
  const handleCombos = async () => {
    const cb = registry.getCircuitBreakerManager();
    const combos = (loadConfig().combos || []).map(c => ({
      id: c.id,
      note: c.note,
      // active=false ⇒ the gateway ignored this combo (reserved/colliding id
      // or model-shadowed) — the UI badges it instead of diverging silently.
      // A model registered AFTER the combo shadows the id but keeps isCombo
      // true — cross-check the model map (same rule as getCombos exposure).
      active: registry.isCombo(c.id) && !registry.getModel(c.id),
      // Operator takedown flag (hidden from catalogs, calls rejected).
      disabled: c.disabled === true,
      selection: normalizeSelectionStrategy(c.selection),
      // Per-member thinking-level tables (ADR-0003) live on each member ref;
      // the console edits them per model, never a block-wide table.
      members: (c.models || []).map((entry: string | ComboModelRef) => {
        const ref =
          typeof entry === 'string'
            ? { id: entry, weight: 1, effortMap: undefined }
            : { id: entry.id, weight: entry.weight ?? 1, effortMap: entry.effortMap };
        const model = registry.getModel(ref.id);
        return {
          id: ref.id,
          weight: ref.weight,
          effortMap: ref.effortMap,
          registered: Boolean(model),
          provider: model?.provider,
          tier: model?.tier,
          inputPrice: model?.pricing?.input,
          outputPrice: model?.pricing?.output,
          breakerState: model ? cb.getSnapshot(model.id)?.state ?? 'CLOSED' : undefined,
        };
      }),
    }));
    return { status: 'ok', combos };
  };
  app.get('/api/admin/combos', handleCombos);

  // 6d. Combo end-to-end test — ONE real completion through the production
  // pipeline: the orchestrator's combo branch owns leader picking (breaker-
  // aware selection strategy), config-order failover and the chain-length
  // attempt cap, so this exercises exactly what inference traffic hits.
  // It is a REAL upstream call: it burns quota and lands in logs/capture.
  // Admin dispatch carries no per-key modelAccess policy — a policy-blocked
  // member still tests green here (known limit, never silent: per-key access
  // is exercised by real client traffic only).
  app.post('/api/admin/combos/:id/test', async (req: any, reply: any) => {
    const { id } = req.params as { id: string };
    // Inactive combo (reserved/colliding id, model-shadowed, or an id a
    // physical model claimed after registration — the catalog filter hides
    // it) never enters the pipeline as a combo — the full-id lookup would
    // silently serve the physical model instead. Refuse BEFORE spending an
    // upstream call. isCombo alone stays true under late shadowing, so
    // cross-check the model map exactly like getCombos exposure does.
    if (!registry.isCombo(id) || registry.getModel(id)) {
      return reply.status(400).send({ success: false, reasonCode: 'combo_inactive', combo: id });
    }
    try {
      const result = await orchestrator.process(
        {
          model: id,
          stream: false,
          input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'ping' }] }],
          generation: { maxOutputTokens: 1 },
        },
        { wire: 'openai-chat', clientIp: req.ip, headers: req.headers, fastifyRequest: req }
      );
      return {
        status: 'ok',
        ok: true,
        combo: id,
        modelUsed: result.modelUsed,
        latencyMs: result.latencyMs,
        failoverOccurred: result.failoverOccurred === true,
        ...(result.failoverPath?.length ? { failoverPath: result.failoverPath } : {}),
        ...(result.servedCredentialPrefix ? { servedCredentialPrefix: result.servedCredentialPrefix } : {}),
      };
    } catch (err: unknown) {
      // Same status mapping as the chat surface's execution-error policy:
      // explicit 4xx/5xx pass through, anything else collapses to 500. The
      // chain-exhausted / zero-registered-member fast-fails arrive here as
      // orchestrator throws — machine fields + the gateway's own message.
      const e = err as { statusCode?: unknown; message?: string } | null | undefined;
      const statusCode = e?.statusCode;
      const status =
        typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600
          ? statusCode
          : 500;
      return reply.status(200).send({
        status: 'ok',
        ok: false,
        combo: id,
        httpStatus: status,
        error: e?.message || 'Combo test failed',
      });
    }
  });

  // 6e. Combo auto-create — full AI regrouping. ONE decider call proposes a
  // complete partition of the catalog, not pairwise merges; the console
  // validates the returned ids against its own preview and nothing is
  // persisted. The decider must speak a chat wire: the native System One
  // contract can only answer criteria/choices, not a free-form groups document.
  app.post('/api/admin/combos/suggest-groups', async (req, reply) => {
    const body = (req.body || {}) as { deciderModel?: unknown; models?: unknown };
    const decider = typeof body.deciderModel === 'string' ? body.deciderModel.trim() : '';
    if (!decider) return reply.status(400).send({ success: false, message: 'deciderModel is required' });
    const parsed = sanitizeRegroupModels(body.models);
    if (!parsed.ok) return reply.status(400).send({ success: false, message: parsed.error });
    const models = parsed.models;

    const model = resolveDecider(registry, decider);
    if (!model) {
      return reply.status(400).send({
        success: false,
        message: `Decider '${decider}' does not resolve to a routable model (unknown id, empty tier pool, or unset systemone.defaultModel)`,
      });
    }
    if (model.wire === 'systemone') {
      return reply.status(400).send({
        success: false,
        message: `Decider '${decider}' speaks the System One wire; choose a chat-wire model for regrouping.`,
      });
    }

    const { system, user } = buildRegroupPrompt(models);
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), CONSOLE_DECIDER_TIMEOUT_MS);
    const startedAt = Date.now();
    try {
      const result = await runChatJsonDecision(
        registry,
        model,
        system,
        user,
        (text) => {
          const parsedAnswer = parseRegroupResponse(text, models);
          return parsedAnswer.ok
            ? { ok: true as const, value: { groups: parsedAnswer.groups } }
            : parsedAnswer;
        },
        { signal: abort.signal },
      );
      req.log.info(
        {
          decider,
          resolved: model.id,
          resolvedWire: model.wire,
          upstreamKind: result.upstreamKind,
          ms: Date.now() - startedAt,
          models: models.length,
          groups: result.value.groups.length,
          promptChars: system.length + user.length,
          usage: result.usage,
        },
        'combo-regroup: decider answered',
      );
      return { status: 'ok', resolved: model.id, groups: result.value.groups };
    } catch (err: any) {
      const msg = abort.signal.aborted
        ? `Decider call timed out after ${CONSOLE_DECIDER_TIMEOUT_MS / 1000}s`
        : err?.message || String(err);
      req.log.warn(
        {
          decider,
          resolved: model.id,
          ms: Date.now() - startedAt,
          models: models.length,
          err: err?.message || String(err),
          aborted: abort.signal.aborted,
        },
        'combo-regroup: decider call failed',
      );
      return reply.status(502).send({ success: false, message: msg });
    } finally {
      clearTimeout(deadline);
    }
  });

  // 7. Provider Management (defs file `providers` map + bound credential store)
  //     - Definitions live in <ocrHome>/providers.json (provider-defs.ts)
  //     - Credentials live in the boot-bound CredentialStore (auth.json is never written)
  //     - Connectable catalog comes from models.dev (same source as `opencode auth login`)

  /**
   * THE credential-list shape the
   * console renders (GET credential-store + the per-credential write routes),
   * so the frontend never relearns a second variant:
   *   suspect           administrative flag (reconnect or Push lifts it)
   *   openModelBreakers this credential's model-credential breakers currently OPEN (any model)
   *   cooldownUntilMs   latest OPEN breaker's cooldown end (epoch ms, only when openModelBreakers>0)
   *   disabled          operator takedown — outranks every runtime signal, lifted
   *                     ONLY by the matching enable route (never by cooldown,
   *                     reconnect, Push or a breaker reset)
   * Masked CredentialMeta fields ride through untouched (additive keys only).
   */
  const withCredentialHealth = (providerId: string, metas: CredentialMeta[]): CredentialHealth[] => {
    const cb = registry.getCircuitBreakerManager();
    const credentialState = cb.getCredentialStateStore();
    const breakerSnaps = cb.snapshotsWithModelCredentials().filter((s) => s.keyHashPrefix !== undefined);
    // Rate-limit overlay (config `credentials:`): the active rules per prefix, so
    // every credential row carries its caps beside breaker state — ProvidersPage
    // stays the single credential panel, no second surface learns this join.
    const limitOverlay = (getRuntimeConfigRef() || loadConfig()).credentials?.[providerId] ?? [];
    // Active-first display order, matching the chain order that actually routes
    // (resolveKeyChain: active head, then newest). opencode v2's SQL already
    // yields `ORDER BY active DESC`, but OcrStore returns FILE order — without
    // this the same list top-anchors on v2 and buries the active row on ocr,
    // which the capped drill-down view would then hide. Sort is stable, so the
    // store's own order survives inside each group. Disabled rows sink LAST
    // regardless of the store's active flag — an operator takedown must never
    // read as "the credential in service", and it sorts below every live one.
    const isOff = (meta: CredentialMeta): number =>
      meta.keyHashPrefix && credentialState.isDisabled(providerId, meta.keyHashPrefix) ? 1 : 0;
    const ordered = [...metas].sort((a, b) => isOff(a) - isOff(b) || Number(b.active) - Number(a.active));
    return ordered.map((meta) => {
      const suspect = meta.keyHashPrefix ? credentialState.isSuspect(providerId, meta.keyHashPrefix) : false;
      const disabled = meta.keyHashPrefix ? credentialState.isDisabled(providerId, meta.keyHashPrefix) : false;
      const disabledReason = disabled && meta.keyHashPrefix ? credentialState.getDisabled(providerId, meta.keyHashPrefix)?.reason : undefined;
      const modelBreakers = meta.keyHashPrefix
        ? breakerSnaps.filter((s) => s.keyHashPrefix === meta.keyHashPrefix && s.provider === providerId)
        : [];
      const open = modelBreakers.filter((s) => s.state === 'OPEN');
      const limitEntry = meta.keyHashPrefix
        ? limitOverlay.find(
          (e) => (e.keyHashPrefix ?? '').toLowerCase() === meta.keyHashPrefix!.toLowerCase()
        )
        : undefined;
      const quota = quotaViewFor(providerId, meta.keyHashPrefix);
      return {
        ...meta,
        suspect,
        disabled,
        ...(disabledReason ? { disabledReason } : {}),
        ...(limitEntry?.limits?.length ? { limits: limitEntry.limits } : {}),
        ...(quota ? { quota } : {}),
        openModelBreakers: open.length,
        ...(open.length > 0
          ? {
            cooldownUntilMs: Math.max(
              ...open.map((s) => s.cooldownUntil ?? Date.now() + s.remainingCooldownMs)
            ),
          }
          : {}),
      };
    });
  };

  const ocHandlers = {
    /** The OCR protocol vocabulary — ONE backend-owned table (providers/vocabulary.ts)
     * served to every UI surface that renders protocol choices or display names. */
    protocolVocabulary: async () => {
      // Plugin-owned protocols are listed only while a loaded plugin claims the
      // wire — the table derives that half from the plugin registry, so this
      // handler never filters by vendor name (providers/vocabulary.ts).
      return { status: 'ok', entries: protocolVocabulary() };
    },

    list: async (req: FastifyRequest) => {
      const { getProviderNodeById } = await import('../opencode/user-config.js');
      const { getProviderDefsPath } = await import('../opencode/provider-defs.js');
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const { catalogRepository } = await import('../opencode/catalog/repository.js');
      const takedowns = getProviderTakedownStore();
      const store = await getCredentialStore();
      // B4: credentials come from the BOUND store on every binding — the masked store
      // credentials merge into the config views, so a stale auth.json entry can never
      // masquerade as a connected provider.
      const lang = typeof (req.query as any)?.lang === 'string' ? (req.query as any).lang : undefined;
      const views = await storeProviderViews(store, lang);
      const unified = await catalogRepository.list();
      const byId = new Map(unified.map((p) => [p.id, p]));
      // Plugin-origin provenance for the Connected-tab origin filter — same
      // ledger join as the catalog endpoint (ADR-0010: never written to providers.json).
      const origins = pluginProviderOrigins();
      return {
        status: 'ok',
        configPath: getProviderDefsPath(),
        catalogSync: catalogRepository.lastSyncOrigin,
        providers: views.map((v) => {
          const u = byId.get(v.id);
          const defNode = getProviderNodeById(v.id);
          const hasDefNode = defNode !== undefined;
          const takedown = takedowns.get(v.id);
          return {
            ...v,
            // Precise delete-branch signal: an explicit defs-file node is the
            // ONLY case where DELETE removes a definition — a row with no node
            // (never connected, or a retired-shape node the normalized view drops)
            // purges credentials alone. The `custom` flag is broader (catalog
            // coverage counts) and must not drive the delete confirm wording.
            defNode: hasDefNode,
            // NO `modelsManageable` flag: with ONE landing spot (the provider's own
            // node), editability IS presence — a row that exists owns a node, so the
            // constant-true capability field was removed from the wire.
            // DYNAMIC custom tag — the aggregated record already derives it from
            // builtin-catalog coverage; an aggregated-unknown id (no catalog row
            // at all) is by definition custom.
            custom: u ? u.custom : true,
            logo: u?.logo ?? v.logo,
            // The dial set: the def view's own protocols win, the catalog row
            // only fills a def that declared nothing (ADR-0033 precedence).
            protocols: v.protocols?.length ? v.protocols : u?.protocols,
            // Operator takedown: routing state, never a defs-file field (ADR-0010).
            // The card stays listed so the operator can restore it with one click.
            disabled: takedown !== undefined,
            ...(takedown?.reason ? { disabledReason: takedown.reason } : {}),
            // Def-level custom headers (non-secret metadata — the edit dialog
            // prefills from this; secrets live in the bound store, never here).
            headers: defNode?.headers ?? defNode?.options?.headers,
            // auth-only providers have no config baseURL — fall back to the
            // catalog's effective base. Precedence mirrors boot-direct's
            // wire-base chain (def baseURL > models.dev `api` > live service
            // hint) so the card shows the SAME endpoint inference routes to.
            baseURL: v.baseURL || u?.baseURL || u?.api,
            // Owning plugin id when the def was registered by a plugin preset —
            // the Connected tab mirrors the catalog's origin filter on it.
            pluginOrigin: origins[v.id],
            priceFrom: u ? catalogRepository.minInputPrice(u) : undefined,
            modelsCount: u?.models.length ?? v.models.length,
          };
        }),
      };
    },

    catalog: async (req: FastifyRequest) => {
      const lang = typeof (req.query as { lang?: unknown })?.lang === 'string' ? (req.query as { lang: string }).lang : undefined;
      const { catalogRepository } = await import('../opencode/catalog/repository.js');
      // Plugin-origin provenance for the console tag/filter — ledger join only,
      // never a field written into providers.json (ADR-0010).
      const origins = pluginProviderOrigins();
      const unified = await catalogRepository.list();
      // Trim model arrays from the list payload (detail endpoint can serve them later)
      const providers = unified.map((p) => ({
        id: p.id,
        name: p.name,
        logo: p.logo,
        protocols: p.protocols,
        api: p.api,
        baseURL: p.baseURL,
        doc: p.doc,
        env: p.env,
        custom: p.custom,
        connected: p.connected,
        // Plugin merges below may forward a preset's web-authorization
        // capability onto this row.
        webLogin: undefined as boolean | undefined,
        webLoginSubmit: undefined as boolean | undefined,
        authTypes: undefined as PluginAuthType[] | undefined,
        keyHint: undefined as string | undefined,
        // Owning plugin id when the def was registered by a plugin preset.
        pluginOrigin: origins[p.id],
        sources: p.sources,
        modelCount: p.models.length,
        priceFrom: catalogRepository.minInputPrice(p),
      }));
      // Plugin presets join the connect catalog (logo + one-click credential),
      // deduped against repository entries that already carry the same id.
      // Pure config-source rows are dropped: a defs-file node is already fully
      // presented on the Connected tab — the connect catalog is a DISCOVERY
      // surface (remote catalog sources + plugin presets), not a mirror of the
      // operator's own declared relays.
      try {
        const { pluginPresetCatalogEntries } = await import('../plugins/host.js');
        for (const preset of await pluginPresetCatalogEntries(lang)) {
          const idx = providers.findIndex((p) => p.id === preset.id);
          if (idx >= 0) {
            const existing = providers[idx];
            if (preset.connected || existing.sources.some((s) => s !== 'config')) {
              // Connected preset: the config entry IS the live row (its models
              // ride along) — keep it, just attach the plugin logo if missing.
              // Catalog-covered preset: the catalog entry is the richer record.
              if (!existing.logo && preset.logo) existing.logo = preset.logo;
              existing.name = preset.name; // the stored def name is localeless — show the manifest's localized one
              // Forward the web-authorization capability, or the connect card
              // never offers the plugin's device-login button.
              existing.webLogin = preset.webLogin;
              existing.pluginOrigin = existing.pluginOrigin ?? origins[preset.id];
              existing.webLoginSubmit = preset.webLoginSubmit;
              existing.authTypes = preset.authTypes;
              existing.keyHint = preset.keyHint;
              // Tag the plugin origin, or the trailing pure-config-source drop
              // below removes the row we just decided to keep.
              if (!existing.sources.includes('service')) existing.sources = [...existing.sources, 'service'];
              continue;
            }
            // Unconnected preset materialized only as a pure config-source row
            // (syncPluginPresets upserts the def at install): swap in the
            // preset row — plugin logo, displayName, connectable via the
            // preset's own baseURL/npm.
            providers.splice(idx, 1);
          }
          providers.push({ id: preset.id, name: preset.name, logo: preset.logo, protocols: preset.protocols, api: undefined, baseURL: preset.baseURL, doc: undefined, env: undefined, custom: preset.custom, connected: preset.connected, webLogin: preset.webLogin, webLoginSubmit: preset.webLoginSubmit, authTypes: preset.authTypes, keyHint: preset.keyHint, pluginOrigin: origins[preset.id], sources: preset.sources, modelCount: 0, priceFrom: undefined });
        }
      } catch {
        // catalog must survive a broken plugin host
      }
      // Pure config-source rows are dropped: a self-declared defs node is
      // already fully presented on the Connected tab — the connect catalog is
      // a DISCOVERY surface (remote catalog sources + plugin presets), not a
      // mirror of the operator's own declared relays.
      const connectable = providers.filter((p) => !(p.sources.length === 1 && p.sources[0] === 'config'));
      return { status: 'ok', source: catalogRepository.lastSyncOrigin, providers: connectable };
    },

    /** Flat model view across providers. `?maintained=1` narrows it to the
     *  physical models a defs node actually maintains (the /models page
     *  universe — no virtual aliases/combos/variants by construction), and
     *  tags every row with `maintained` so the console never has to infer it
     *  from the source tag. Supports ?provider= & ?connected=1. */
    models: async (req: any) => {
      const { catalogRepository } = await import('../opencode/catalog/repository.js');
      const { readProviderDefsFile } = await import('../opencode/provider-defs.js');
      const query = req.query as { provider?: string; connected?: string; maintained?: string; type?: string };
      const providerFilter = query.provider?.trim().toLowerCase();
      const connectedOnly = query.connected === '1' || query.connected === 'true';
      const maintainedOnly = query.maintained === '1' || query.maintained === 'true';
      const typeFilter = query.type?.trim();
      // Raw file read once — the aggregate is already built from the normalized
      // view, so a retired-shape node here contributes no rows anyway.
      const rawNodes = readProviderDefsFile()?.providers ?? {};
      const takedowns = getProviderTakedownStore();
      const nodeModels = (pid: string): Record<string, unknown> => {
        const node = rawNodes[pid];
        const models = node && typeof node === 'object' ? (node as any).models : undefined;
        return models && typeof models === 'object' ? models : {};
      };
      const unified = await catalogRepository.list();
      // Price labels come from the saved tiers config so the /models page shows
      // the same dynamic classification the auto tier policy uses.
      const { priceLabelOf, resolvePriceLabels } = await import('../providers/price-labels.js');
      const priceLabels = resolvePriceLabels(loadConfig().tiers);
      // The AGGREGATE is the base: it is the only source that carries the whole
      // fact set per model (`type`, `modalities`, cost, overrides), and it is
      // keyed by the BARE def id. Registrations cannot be the base — their id is
      // `provider/upstreamModel`, which differs from the def id whenever a def
      // renames its upstream (`modelID`), so a registration-first list silently
      // dropped those rows.
      const models = unified
        .filter(
          (p) =>
            (!providerFilter || p.id.toLowerCase() === providerFilter) &&
            (!connectedOnly || p.connected)
        )
        .flatMap((p) => {
          const defs = nodeModels(p.id);
          return p.models
            .map((m) => ({
              ...m,
              providerId: p.id,
              providerName: p.name,
              logo: p.logo,
              custom: p.custom,
              connected: p.connected,
              // Provider-level takedown: the row stays on the maintenance page
              // (aggregate truth), but the badge says it cannot route.
              providerDisabled: takedowns.isDisabled(p.id),
              maintained: Object.prototype.hasOwnProperty.call(defs, m.id),
              priceLabel: priceLabelOf({ pricing: m.cost }, priceLabels),
            }))
            .filter((m) => !maintainedOnly || m.maintained)
            .filter((m) => !typeFilter || (m.type ?? 'chat') === typeFilter);
        });
      return { status: 'ok', source: catalogRepository.lastSyncOrigin, total: models.length, models, priceLabels };
    },

    create: async (req: any, reply: any) => {
      const body = req.body as any;
      if (!body?.id) {
        return reply.status(400).send({ success: false, error: 'Provider id is required' });
      }
      const id = String(body.id);
      // Provider ids are lowercase slugs: they key the defs file, credential
      // store, quota (provider x keyHashPrefix) rows, breaker state and
      // modelRef strings verbatim, and every built-in/catalog vocabulary id is
      // lowercase. Refuse anything else so a mixed-case id can never fork the
      // namespace (the form normalizes input live; direct API callers get the
      // rule stated back). Also keeps the catalog-shadow guard below exact:
      // 'OpenAI' can no longer bypass a covered 'openai' id.
      const { isValidProviderId, PROVIDER_ID_RULE, upsertProviderDef, getProviderNodeById, expandEnvTemplate, isEnvVarKeyRef } = await import('../opencode/user-config.js');
      if (!isValidProviderId(id)) {
        return reply.status(400).send({
          success: false,
          error: `Invalid provider id '${id}' - ${PROVIDER_ID_RULE}`,
        });
      }
      // Upstream URL admission (self-loop / metadata / insecure public http).
      if (body.baseURL) {
        try {
          const { assertAllowedUpstream } = await import('../utils/upstream-url-guard.js');
          const expandedBaseURL = expandEnvTemplate(String(body.baseURL)) || String(body.baseURL);
          assertAllowedUpstream(expandedBaseURL, loadConfig().port);
        } catch (err: any) {
          return reply.status(409).send({
            success: false,
            reasonCode: err?.reasonCode || 'invalid_upstream_url',
            error: err?.message || String(err),
          });
        }
      }
      // ADR-0006: credentials live in the bound store, never inline in defs.
      // The inline mode is FULLY abolished: the request's apiKey value
      // decides its home — a literal goes to the store, a full {env:VAR}
      // value becomes the def's env reference. No request field opts a
      // literal into the file anymore (a stale client sending the old
      // apiKeyInline flag gets the same store routing; the flag is gone).
      const rawKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
      const envRefKey = isEnvVarKeyRef(rawKey) ? rawKey : undefined;
      const keyToStore = rawKey !== '' && envRefKey === undefined;
      // An id covered by a provider catalog may NOT be redefined as a custom
      // provider — it would shadow the catalog entry. Connect it with credentials
      // through the bound store instead, no definition needed. The rule is the ONE
      // predicate the custom badge uses (repository.ts), so a row can never be
      // badged non-custom here and refused there.
      const covered = await catalogRepository.getProvider(id);
      if (covered && !isCustomProvider(covered)) {
        return reply.status(409).send({
          success: false,
          error: `'${id}' is covered by the built-in catalog — connect it with credentials instead of redefining it`,
        });
      }
      // A defs node needs the two facts that make it ROUTABLE and VISIBLE. Without
      // a baseURL the boot pool excludes it ('baseURL undetermined'); without key
      // material it is excluded as `no_credential` (providers/boot-direct.ts) AND
      // invisible: the Connected tab lists providers with a credential, and the
      // connect catalog drops pure defs-file rows — so the operator got a success
      // reply for a record that routes nothing and has no row to fix or delete.
      // Refuse up front instead. The ONE exception is a wire whose model-service
      // plugin declares a login-less method (`none` in its authTypes): there the
      // def IS the connection, exactly as boot treats it.
      if (!String(body.baseURL ?? '').trim()) {
        return reply.status(400).send({ success: false, error: 'baseURL is required' });
      }
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const store = await getCredentialStore();
      // Captured BEFORE the def write — decides whether a failed key push may roll
      // the node back (only a node this request created), and whether a node already
      // carries key material the request body does not repeat.
      const existingNode = getProviderNodeById(id);
      const existedBefore = existingNode !== undefined;
      if (rawKey === '') {
        // The question is the PRIMARY wire's (boot-direct resolves exactly that
        // one), and the vocabulary table is the single owner of the answer —
        // the same rows the console dropdown renders.
        const primary = primaryProtocol(normalizeProtocols(body.protocols));
        const loginless = protocolVocabulary().some((e) => e.alias === primary && e.credentialless);
        // Boot consults more than this request: the bound store and any literal the
        // existing node carries are key material too (`providers/boot-direct.ts`
        // `inlineKey || storeCreds[0]?.key || resolved?.key`), and a credential SURVIVES
        // a def delete without `purgeAuth` — the bind sweep re-creates that node, so
        // credential truth outranks the def here as well. Refusing a record the pool
        // would route makes this guard stricter than the exclusion it documents.
        // `options.apiKey` is the axis boot reads (`boot-direct.ts` expands
        // `def?.options?.apiKey`) and the one `normalizeProviderDef` owns: it copies a
        // `settings.apiKey` across AND synthesizes `{env:VAR}` from the def's `env` list,
        // so reading `settings` here would miss an env-referenced provider that routes
        // fine and refuse its key-less upsert. An UNSET variable expands to `''`, which
        // keeps the refusal exactly aligned with boot's `no_credential` exclusion.
        const carried = typeof existingNode?.options?.apiKey === 'string'
          ? expandEnvTemplate(existingNode.options.apiKey)
          : '';
        if (!loginless && !carried && !store.resolveKey(id)?.key) {
          return reply.status(400).send({
            success: false,
            error:
              'apiKey is required — a provider with no credential cannot route (it is excluded as no_credential) and never appears in the console. Provide a key, or a full {env:VAR} reference.',
          });
        }
      }
      // A key-less edit must not ERASE key material the node already carries:
      // `upsertProviderDef` replaces the whole node, so an env-referenced provider saved
      // from the console without retyping anything would come back unroutable (`no_credential`)
      // — a silent break of a working provider, which the guard above exists to prevent.
      // The carry is scoped to a body that says NOTHING about keys: `env: []` or a new
      // `apiKey` is an explicit statement and clears the axis, exactly as
      // `protocols: []` clears the protocol axis. A request's `options.apiKey` is NEVER
      // a credential channel (it could smuggle a new inline literal past the
      // abolition); only the literal already resident on the existing node is re-injected
      // below via `options.apiKey`, never via `def.apiKey`, which means NEW key material
      // and is refused as an inline write.
      const bodyOptions = body.options && typeof body.options === 'object' && !Array.isArray(body.options)
        ? { ...(body.options as Record<string, unknown>) }
        : undefined;
      if (bodyOptions) delete bodyOptions.apiKey;
      const keyUnstated = rawKey === '' && body.env === undefined;
      const carriedKey = keyUnstated && typeof existingNode?.options?.apiKey === 'string'
        ? existingNode.options.apiKey
        : undefined;
      // A literal key is NEVER written into a file by
      // the def helper — it goes to the bound store, and upsertProviderDef is fed no
      // apiKey at all (an env reference value is the one exception: it
      // becomes env:["VAR"], never material). auth.json is not a sink on
      // any binding.
      //
      // DEF FIRST, then the key. opencode v2 addresses a credential write by a
      // REGISTERED integration id, and a config-declared provider registers from
      // its def node only when the service LOADS config — at boot, or via the
      // reload the store itself issues on an unmatched write (see
      // OpencodeV2Store.resolveIntegrationId). Pushing the key before the def
      // exists asks upstream for an id it can NEVER resolve for a brand-new custom
      // id. A failed key push rolls back the node this request created, EXCEPT the
      // unmatched refusal (see the catch below) — that keeps the def for the retry.
      const result = upsertProviderDef({
        id,
        name: body.name,
        protocols: body.protocols,
        baseURL: body.baseURL,
        apiKey: envRefKey,
        headers: body.headers,
        models: body.models,
        options: carriedKey
          ? { ...(bodyOptions ?? {}), apiKey: carriedKey }
          : bodyOptions,
        // opencode-v2-only passthrough slots (ignored on a legacy-resident node).
        env: body.env ?? (carriedKey ? existingNode?.env : undefined),
        canonical: body.canonical,
        body: body.body,
      });
      if (!result.success) return reply.status(400).send(result);
      // Auto-pull whitelist edit rides the same request — config.yaml, not the defs file.
      const patternEdit = applyAutoPullPatternEdit(id, body.pullPattern);
      if (!patternEdit.success) return reply.status(400).send(patternEdit);
      // The def can register an integration upstream — never answer from the stale
      // registry snapshot (a false refusal would grey the button for up to the TTL).
      store.invalidate();

      let keyMeta: CredentialMeta | undefined;
      let providerReEnabled = false;
      if (keyToStore) {
        try {
          const connected = await connectKeyIdempotent(store, id, String(body.apiKey), undefined, registry.getCircuitBreakerManager(), registry);
          keyMeta = connected.credential;
          providerReEnabled = connected.providerReEnabled === true;
        } catch (err) {
          // Roll back only a node THIS request created — with ONE exception: the
          // unmatched refusal now fires only AFTER the store's reload attempt, so
          // it means upstream cannot host this id at all (e.g. a service build
          // without POST /api/location/reload). The def is the prerequisite for
          // the retry after a restart; deleting it would make the operator
          // re-type the whole definition. Existing defs are never touched.
          const m = await import('../opencode/credentials/index.js');
          if (!existedBefore && !(err instanceof m.IntegrationUnmatchedError)) {
            const { deleteProviderDef } = await import('../opencode/user-config.js');
            deleteProviderDef(id);
          }
          store.invalidate();
          const failure = await mapStoreWriteFailure(err);
          if (failure) return reply.status(failure.status).send(failure.body);
          return reply.status(400).send({ success: false, error: errMessage(err) });
        }
      }
      // Decision 6: fresh key material = reconnect — the credential's SUSPECT flag lifts.
      if (keyToStore) clearSuspectForCredential(registry.getCircuitBreakerManager(), id, keyMeta?.keyHashPrefix);
      // Opportunistic model pull — FIRE AND FORGET: a slow or unreachable
      // /v1/models must NOT hold the creation response (awaiting it made create
      // block up to its 15s timeout). Best-effort by design: refusals/errors are
      // logged and swallowed, the periodic auto-pull is the backstop, and the
      // console shows models on the next refresh. OPT-IN: only providers that
      // declared a catalog.autoPullPatterns entry are pulled (the pattern bounds
      // the pull) — an undeclared provider gets no automatic materialization of
      // its full upstream list. Skipped when the caller brought explicit models
      // (their list wins).
      if (!body.models) {
        const autoPattern = loadConfig().catalog?.autoPullPatterns?.[id]?.trim();
        if (autoPattern) {
          import('../opencode/catalog/auto-pull.js')
            .then(({ autoPullProvider }) => autoPullProvider(id, { pattern: autoPattern }))
            .then((pull) => {
              if (pull.httpStatus !== 200) app.log.warn({ providerId: id, pull }, 'post-create model pull refused (swallowed by design)');
            })
            .catch((err) => app.log.warn({ err, providerId: id }, 'post-create model pull errored (swallowed by design)'));
        }
      }
      return { status: 'ok', ...result, ...(providerReEnabled ? { providerReEnabled } : {}) };
    },

    update: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const body = req.body as any;
      const { upsertProviderDef, getProviderNodeById, expandEnvTemplate, isEnvVarKeyRef } = await import('../opencode/user-config.js');
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const existing = getProviderNodeById(id);
      if (!existing) {
        return reply.status(404).send({ success: false, error: `Provider '${id}' not found in the provider defs file` });
      }
      const effectiveBaseURL = body.baseURL ?? existing.options?.baseURL ?? '';
      if (effectiveBaseURL) {
        try {
          const { assertAllowedUpstream } = await import('../utils/upstream-url-guard.js');
          const expandedBaseURL = expandEnvTemplate(String(effectiveBaseURL)) || String(effectiveBaseURL);
          assertAllowedUpstream(expandedBaseURL, loadConfig().port);
        } catch (err: any) {
          return reply.status(409).send({
            success: false,
            reasonCode: err?.reasonCode || 'invalid_upstream_url',
            error: err?.message || String(err),
          });
        }
      }
      // B4: same implicit store routing as create — the inline mode is
      // FULLY abolished (ADR-0006): a newly provided key ALWAYS lands in
      // the bound store (no request field can point it at the file), a
      // full {env:VAR} value updates the def's env reference. A literal
      // already resident in the file keeps riding the options
      // passthrough below — never lost, never newly written — UNLESS this
      // request supplied a key, which invalidates the resident literal.
      const store = await getCredentialStore();
      const { sanitizeExtraHeaders } = await import('../utils/http-headers.js');
      const rawKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
      const envRefKey = isEnvVarKeyRef(rawKey) ? rawKey : undefined;
      const keyToStore = rawKey !== '' && envRefKey === undefined;
      const optionsForUpdate = existing.options ? { ...existing.options } : undefined;
      if (rawKey !== '' && optionsForUpdate) delete optionsForUpdate.apiKey;
      let keyMeta: CredentialMeta | undefined;
      let providerReEnabled = false;
      if (keyToStore) {
        try {
          const connected = await connectKeyIdempotent(store, id, String(body.apiKey), undefined, registry.getCircuitBreakerManager(), registry);
          keyMeta = connected.credential;
          providerReEnabled = connected.providerReEnabled === true;
        } catch (err) {
          const failure = await mapStoreWriteFailure(err);
          if (failure) return reply.status(failure.status).send(failure.body);
          return reply.status(400).send({ success: false, error: errMessage(err) });
        }
      }
      const result = upsertProviderDef({
        id,
        name: body.name ?? existing.name,
        // An explicit [] (the editor cleared every chip) IS a real edit: it must not
        // fall back to `existing.protocols`, or the clear would be silently ignored.
        // The writer turns an empty set into the default wire, which is what an
        // undeclared provider resolves to anyway; only an ABSENT body key keeps the
        // stored declaration.
        protocols: body.protocols ?? existing.protocols,
        baseURL: body.baseURL ?? existing.options?.baseURL,
        apiKey: envRefKey,
        // Explicit `headers` (even {}) fully replaces; absent falls back to the
        // existing def — an emptied editor clears every custom header.
        headers: body.headers === undefined ? existing.options?.headers : sanitizeExtraHeaders(body.headers),
        models: body.models ?? existing.models,
        options: optionsForUpdate,
        // Single def generation (v2 shape). The v2-only slots ride the NORMALIZED
        // def so an update on an existing node preserves canonical/body/env instead
        // of silently dropping them.
        env: body.env ?? existing.env,
        canonical: body.canonical ?? existing.canonical,
        body: body.body ?? existing.body,
      });
      if (!result.success) return reply.status(400).send(result);
      // Auto-pull whitelist edit rides the same request — config.yaml, not the defs file.
      const patternEdit = applyAutoPullPatternEdit(id, body.pullPattern);
      if (!patternEdit.success) return reply.status(400).send(patternEdit);
      // A def edit can change what upstream registers — never answer from the stale
      // integration snapshot.
      store.invalidate();
      if (keyToStore) clearSuspectForCredential(registry.getCircuitBreakerManager(), id, keyMeta?.keyHashPrefix);
      return { status: 'ok', ...result, ...(providerReEnabled ? { providerReEnabled } : {}) };
    },

    connect: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const body = req.body as { apiKey?: string; baseURL?: string };
      const { upsertProviderDef, getProviderNodeById } = await import('../opencode/user-config.js');
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      try {
        if (!body?.apiKey) {
          return reply.status(400).send({
            success: false,
            oauthHint: true,
            error: `API key required. For OAuth-based providers run: opencode auth login ${id}`,
          });
        }
        // The BOUND store owns the credential
        // sink — opencode v2 → opencode HTTP connect/key, ocr → <ocrHome>/credentials.json.
        // A WriteFailedError maps to 5xx and NEVER falls back to OcrStore
        // (Decision 3: read degrades with a badge, write refuses).
        const store = await getCredentialStore();
        const { credential: keyMeta, deduped, headPreserved, providerReEnabled } = await connectKeyIdempotent(
          store, id, body.apiKey, undefined, registry.getCircuitBreakerManager(), registry
        );
        // Optional baseURL override — merge with the existing definition so we
        // never wipe name/npm/models of a config-defined custom provider.
        // No apiKey field → no implicit credential write on any binding.
        if (body.baseURL) {
          const existing = getProviderNodeById(id);
          upsertProviderDef({
            id,
            baseURL: body.baseURL,
            name: existing?.name,
            // A baseURL connect must not reset the dial set — upsert falls back
            // to the default protocol only when NOTHING was carried over.
            protocols: existing?.protocols,
            headers: existing?.options?.headers,
            models: existing?.models,
            options: existing?.options,
            // keep the existing node's shape + opencode-v2-only slots
            // (a baseURL connect on a opencode-v2 shaped node must not demote it to opencode v1).
            env: existing?.env,
            canonical: existing?.canonical,
            body: existing?.body,
          });
        }
        store.invalidate(); // Decision 3: console action invalidates the store view
        // Decision 6: reconnecting lifts a SUSPECT mark on this credential.
        clearSuspectForCredential(registry.getCircuitBreakerManager(), id, keyMeta?.keyHashPrefix);
        // Connect-time doctrine: the provider now owns a defs node whose models
        // are its universe. Best-effort (live /v1/models first, static catalog
        // fallback) — a slow/unreachable upstream never fails the connect.
        const { ensureConnectedProviderBook } = await import('../opencode/catalog/auto-pull.js');
        const fill = await ensureConnectedProviderBook(id, { baseURL: body.baseURL }).catch((e: any) => ({
          nodeCreated: false,
          pulled: 0,
          fillError: String(e?.message ?? e),
        }));
        if (fill.fillError) {
          app.log.warn({ providerId: id, fillError: fill.fillError }, 'connect-time model auto-fill failed (swallowed by design)');
        }
        return {
          status: 'ok',
          success: true,
          // ADDITIVE (idempotent connect): `deduped` is a SUCCESS outcome, not a
          // refusal — the key IS in the store, which is what the caller asked
          // for — so it rides its own flag and never a failure `reasonCode`.
          // `credential` names the row (existing or new) so the UI can say which.
          deduped,
          credential: keyMeta,
          // Non-null when the sink auto-activated the new key and this surface put
          // the previous head back: the row the operator must be told is still head.
          headPreserved,
          // Additive: a NEW credential lifted this provider's takedown (a deduped
          // reconnect never does) — the console says the models are back in routing.
          ...(providerReEnabled ? { providerReEnabled } : {}),
          // ADDITIVE: model auto-fill outcome (defs node created / models written).
          nodeCreated: fill.nodeCreated,
          modelsFilled: fill.pulled,
          // The reason when the fill could not run (an unauthenticated lane, an
          // unreachable upstream). Without it the console could only say "0 models"
          // and the operator had no next step.
          ...(fill.fillError ? { fillError: fill.fillError } : {}),
          message: `Provider '${id}' connected via ${credentialSinkLabel(store)}`,
        };
      } catch (err: any) {
        const failure = await mapStoreWriteFailure(err);
        if (failure) return reply.status(failure.status).send(failure.body);
        return reply.status(400).send({ success: false, error: err.message });
      }
    },

    /** Connect a preset whose plugin owns login. Materializes the def and
     *  lifts a deletion tombstone. Refuses a provider that cannot run without a key.
     *
     *  Unlike the key and browser doors, this one has no fallback: the ONLY
     *  credential is the login this machine's CLI already holds, so a failed model
     *  read here means the door itself is shut. Reporting `connected: true` beside
     *  that error told the operator a provider was serving when every request
     *  would answer 401 — the card has to say NOT connected, with the reason. */
    connectLocal: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const { providerRunsCredentialless: runsLocal, ensurePresetProvider } = await import('../plugins/host.js');
      if (!runsLocal(id)) {
        return reply.status(400).send({ success: false, error: `Provider '${id}' takes a credential` });
      }
      // Did the node exist BEFORE this call? Asked before `ensurePresetProvider`
      // writes it, because afterwards the answer is always yes and the rollback
      // below could not tell its own write from operator state.
      //
      // Read the RAW providers map, not `getProviderNodeById`: that view DROPS a
      // node in the retired shape (Decision 9), so a legacy node would report
      // "absent" and the refusal would delete a file entry this call never
      // created. What matters here is whether the id is present at all.
      const { getProviderModelDefs } = await import('../opencode/user-config.js');
      const { readProviderDefsFile } = await import('../opencode/provider-defs.js');
      const nodeExisted = Object.hasOwn(readProviderDefsFile()?.providers ?? {}, id);
      if (!(await ensurePresetProvider(id))) {
        return reply.status(404).send({ success: false, error: `Provider '${id}' is not a plugin preset` });
      }
      const { ensureConnectedProviderBook } = await import('../opencode/catalog/auto-pull.js');
      const fill = await ensureConnectedProviderBook(id).catch((e: any) => ({
        nodeCreated: false,
        pulled: 0,
        fillError: String(e?.message ?? e),
      }));
      // A book that already holds models is a usable lane even when this run pulled
      // nothing new: `pulled === 0` is only fatal when the book is EMPTY.
      const hasModels = Object.keys(getProviderModelDefs(id) ?? {}).length > 0;
      // Only a CREDENTIAL verdict closes this door. A transport fault (a proxy that
      // is down, a DNS hiccup) says nothing about the login, and judging it "not
      // connected" would strand an operator whose lane is actually fine — the def is
      // written either way, so the wrong answer here costs them a working provider.
      // Lean toward letting them through: this check must never manufacture a
      // refusal it cannot prove.
      const looksUnauthenticated = fill.fillError !== undefined && UNAUTH_REFUSAL_RE.test(fill.fillError);
      if (looksUnauthenticated && !hasModels) {
        // Undo the node THIS call created. The preset card counts a
        // credentialless plugin as connected when its def exists, so a refused
        // connect that left the node behind would paint a card saying
        // "connected" beside a dialog saying "login missing". A node that was
        // already there is left alone — the refusal did not create it.
        let rolledBack = false;
        if (!nodeExisted) {
          try {
            const { deleteProviderDef } = await import('../opencode/user-config.js');
            rolledBack = deleteProviderDef(id).success;
          } catch {
            // Best effort: a leftover node is a cosmetic mismatch, not a reason
            // to answer the connect differently.
          }
        }
        app.log.warn({ providerId: id, fillError: fill.fillError }, 'connect-local refused: the machine login is not usable');
        return reply.status(409).send({
          status: 'error',
          success: false,
          connected: false,
          reasonCode: 'local_login_unavailable',
          // The plugin's own advice names a shell command; the console speaks about
          // the dialog the operator is looking at, and offers the doors they can
          // actually click instead.
          error: fill.fillError,
          nodeCreated: !nodeExisted && !rolledBack,
          modelsFilled: fill.pulled,
        });
      }
      // Success: record this machine's login as an ordinary credential ROW. That is
      // what makes the door visible and closable — the operator disables or deletes it
      // through the same routes as any key. Best-effort: a sink that refuses the row
      // (opencode v2) changes nothing about the connect that already succeeded.
      try {
        const { MACHINE_LOGIN_VALUE } = await import('../opencode/credentials/types.js');
        const { getCredentialStore } = await import('../opencode/credentials/index.js');
        const store = await getCredentialStore();
        if (!store.listCredentials(id).some((c) => c.machineLogin === true)) {
          await store.connectKey(id, MACHINE_LOGIN_VALUE);
          store.invalidate();
        }
      } catch (err) {
        app.log.warn({ providerId: id, err: String(err) }, 'connect-local: could not record the machine-login row (the provider still works)');
      }
      return {
        status: 'ok',
        success: true,
        connected: true,
        nodeCreated: fill.nodeCreated,
        modelsFilled: fill.pulled,
        // A fill that failed for a NON-credential reason (transport, 5xx, timeout)
        // still connects: the def is written and the models can be pulled later. The
        // reason rides along so the console can say why the book is empty without
        // claiming the provider is unusable.
        ...(fill.fillError ? { fillWarning: fill.fillError } : {}),
      };
    },

    /**
     * Is the plugin's OWN login usable here? Asked BEFORE offering its `none` door,
     * so an unusable login is stated instead of discovered by a failed connect.
     * Cheap by contract (a stat, never a probe): the answer rides on
     * `ModelServicePlugin.localLogin`, and a plugin without it answers "unknown".
     */
    localLoginStatus: async (req: any) => {
      const { id } = req.params as { id: string };
      const { getModelServicePlugin, presetServicePlugin } = await import('../plugins/host.js');
      const { getProviderNodeById } = await import('../opencode/user-config.js');
      const def = getProviderNodeById(id);
      // Resolve through the def's WIRE when a node exists (a custom def can name
      // a plugin wire without being a preset), then through the plugin PRESETS:
      // the console asks this BEFORE the connect writes the node, so a
      // first-time connect has no def at all and the preset map is the answer.
      let plugin: ReturnType<typeof getModelServicePlugin>;
      if (def) {
        const { primaryProtocol, normalizeProtocols } = await import('../providers/protocols-field.js');
        const { wireFor } = await import('../providers/wire.js');
        const protocols = normalizeProtocols((def as { protocols?: string[] }).protocols);
        plugin = getModelServicePlugin(wireFor(primaryProtocol(protocols)));
      }
      plugin ??= presetServicePlugin(id);
      if (!plugin?.localLogin) {
        // No declared self-login: this provider takes a credential, so the door the
        // caller is about to offer is not this one.
        return { status: 'ok', supported: false };
      }
      try {
        const state = plugin.localLogin(id);
        return { status: 'ok', supported: true, available: state.available, ...(state.command ? { command: state.command } : {}) };
      } catch (err) {
        // A check that cannot answer must not block the door.
        return { status: 'ok', supported: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    /** Resolve the model-service plugin serving a provider def's wire
     *  (plugin wires only — the vendor protocol stays in the plugin). */
    webLoginPluginFor: async (id: string) => {
      const { getProviderNodeById } = await import('../opencode/user-config.js');
      const { wireFor } = await import('../providers/wire.js');
      let def = getProviderNodeById(id);
      if (!def) {
        // The catalog row comes from the manifest, so the login button stays
        // offered even for a provider the operator deleted. A click IS connect
        // intent: materialize the preset (and lift its deletion tombstone).
        const { ensurePresetProvider } = await import('../plugins/host.js');
        if (await ensurePresetProvider(id)) def = getProviderNodeById(id);
      }
      if (!def) return { error: `provider '${id}' not found` };
      const { primaryProtocol } = await import('../providers/protocols-field.js');
      const node = def as { baseURL?: string; options?: { baseURL?: string }; protocols?: string[] };
      const baseURL = (node.options?.baseURL ?? node.baseURL ?? '').replace(/\/+$/, '');
      // Boot doctrine: the protocol vocabulary decides first; a bare-URL def
      // without any declared protocol still fingerprints its wire from baseURL.
      const wire = node.protocols?.length ? wireFor(primaryProtocol(node.protocols))
        : baseURL ? wireFor(undefined, baseURL) : 'unroutable';
      const plugin = (await import('../plugins/host.js')).getModelServicePlugin(wire);
      if (!plugin?.webLogin) {
        return { error: `provider '${id}' is not on a plugin wire with a web-login capability` };
      }
      return { plugin, baseURL };
    },
    webLoginStart: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const r = await ocHandlers.webLoginPluginFor(id);
      if ('error' in r) return reply.code(404).send({ success: false, error: r.error });
      try {
        // `provider: id` lets the plugin hand this call to `host.fetch` and have
        // the operator's proxy split govern sign-in too (ADR-0022).
        const { authUrl } = await r.plugin.webLogin!.start({ baseURL: r.baseURL, provider: id });
        return { status: 'ok', authUrl };
      } catch (err) {
        return reply.code(502).send({ success: false, error: err instanceof Error ? err.message : String(err) });
      }
    },
    webLoginPoll: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const r = await ocHandlers.webLoginPluginFor(id);
      if ('error' in r) return reply.code(404).send({ success: false, error: r.error });
      try {
        const result = await r.plugin.webLogin!.poll({ baseURL: r.baseURL, provider: id });
        if (!result.done) {
          return { status: 'ok', done: false, error: result.error };
        }
        // Login finished — wire the fresh token into the credential store
        // (same write path as a manual connect), then connect-time model
        // auto-fill so the card shows as connected with models.
        if (!result.token) {
          return { status: 'ok', done: true, connected: false, error: 'login finished without a token' };
        }
        const credentialStore = await (await import('../opencode/credentials/index.js')).getCredentialStore();
        const { credential: keyMeta, providerReEnabled } = await connectKeyIdempotent(
          credentialStore,
          id,
          result.token,
          webLoginCredentialLabel(result.label),
          registry.getCircuitBreakerManager(),
          registry
        );
        const { ensureConnectedProviderBook } = await import('../opencode/catalog/auto-pull.js');
        const fill = await ensureConnectedProviderBook(id, { baseURL: r.baseURL }).catch((e: any) => ({
          nodeCreated: false,
          pulled: 0,
          fillError: String(e?.message ?? e),
        }));
        if (fill.fillError) {
          app.log.warn({ providerId: id, fillError: fill.fillError }, 'web-login connect-time model auto-fill failed (swallowed by design)');
        }
        return {
          status: 'ok', done: true, connected: true, credential: keyMeta,
          ...(providerReEnabled ? { providerReEnabled } : {}),
          nodeCreated: fill.nodeCreated, modelsFilled: fill.pulled,
          ...(fill.fillError ? { fillError: fill.fillError } : {}),
        };
      } catch (err) {
        return reply.code(502).send({ success: false, error: err instanceof Error ? err.message : String(err) });
      }
    },
    webLoginSubmit: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const code = String((req.body || {}).code ?? '').trim();
      if (!code) return reply.code(400).send({ success: false, error: 'missing code' });
      const r = await ocHandlers.webLoginPluginFor(id);
      if ('error' in r) return reply.code(404).send({ success: false, error: r.error });
      if (!r.plugin.webLogin!.submit) {
        return reply.code(404).send({ success: false, error: `provider '${id}' web-login has no manual token submission` });
      }
      try {
        const result = await r.plugin.webLogin!.submit({ baseURL: r.baseURL, code, provider: id });
        if (!result.ok) return { status: 'ok', connected: false, error: result.error };
        // Same wiring as a finished poll: credential-store write + connect-time
        // model auto-fill so the card flips to connected. A submit that
        // consumed the code without returning a token is a plugin bug — refuse
        // to persist the (likely expired) raw code as the credential, exactly
        // like the poll path's 'login finished without a token' guard.
        if (!result.token) {
          return { status: 'ok', connected: false, error: 'submit finished without a token' };
        }
        const credentialStore = await (await import('../opencode/credentials/index.js')).getCredentialStore();
        const { credential: keyMeta, providerReEnabled } = await connectKeyIdempotent(
          credentialStore,
          id,
          result.token,
          webLoginCredentialLabel(result.label),
          registry.getCircuitBreakerManager(),
          registry
        );
        const { ensureConnectedProviderBook } = await import('../opencode/catalog/auto-pull.js');
        const fill = await ensureConnectedProviderBook(id, { baseURL: r.baseURL }).catch((e: any) => ({
          nodeCreated: false,
          pulled: 0,
          fillError: String(e?.message ?? e),
        }));
        if (fill.fillError) {
          app.log.warn({ providerId: id, fillError: fill.fillError }, 'web-login submit connect-time model auto-fill failed (swallowed by design)');
        }
        return {
          status: 'ok', connected: true, credential: keyMeta,
          ...(providerReEnabled ? { providerReEnabled } : {}),
          nodeCreated: fill.nodeCreated, modelsFilled: fill.pulled,
          ...(fill.fillError ? { fillError: fill.fillError } : {}),
        };
      } catch (err) {
        return reply.code(502).send({ success: false, error: err instanceof Error ? err.message : String(err) });
      }
    },
    /**
     * Async protocol detection for the custom-provider form: ask each core wire's DIAL
     * endpoint at an UNSAVED baseURL which protocols the host actually serves. Advisory
     * by design — it writes nothing and never consults the credential store, so the
     * S-03 refusal that `test` must apply (a stored key × a body URL) has no such
     * binding to guard here: the only secret that can leave is the inline key the operator
     * typed, going to the URL they typed. `assertAllowedUpstream` still gates the
     * destination (metadata, link-local, self-loop, cleartext to a public host).
     */
    detectProtocols: async (req: FastifyRequest, reply: FastifyReply) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const readString = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
      const baseURL = readString(body.baseURL);
      if (!baseURL) {
        return reply.status(400).send({ success: false, reasonCode: 'no_base_url', error: 'baseURL is required' });
      }
      // Lazy like every handler in this object: the console route table is built at
      // boot, and the pull/egress graph reaches config → quota → ingress-proxy, which
      // a static import would drag into it (see the surface-registry cycle note).
      let upstreamUrl: URL;
      try {
        const { assertAllowedUpstream } = await import('../utils/upstream-url-guard.js');
        upstreamUrl = assertAllowedUpstream(baseURL, loadConfig().port);
      } catch (err) {
        const e = err as { reasonCode?: string; message?: string };
        return reply.status(400).send({
          success: false,
          reasonCode: e.reasonCode || 'invalid_upstream_url',
          error: e.message || 'baseURL is not an allowed upstream',
        });
      }
      // Operator-declared headers ride the probe too (a relay's own key header is
      // often the only thing that makes its list route answer). Bounded, string-only.
      const headers: Record<string, string> = {};
      const rawHeaders = body.headers;
      if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
        let taken = 0;
        for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
          if (taken >= 32) break;
          if (k.trim() && typeof v === 'string') {
            headers[k] = v;
            taken += 1;
          }
        }
      }
      const { probeProtocolPresence, protocolPresenceMap } = await import('../opencode/probe.js');
      const started = Date.now();
      const protocols = protocolPresenceMap(
        await probeProtocolPresence({
          baseURL,
          apiKey: readString(body.apiKey),
          headers,
          provider: readString(body.providerId) || undefined,
        }),
      );
      // The guard above PARSED this URL (and answered 400 when it could not), so the
      // origin is already in hand — a second `new URL` with a catch for an error that
      // cannot occur here would only hide that fact.
      const origin = upstreamUrl.origin;
      // One line per probe, verdicts only: no key, no path (a base URL can carry a
      // token in its path), so the log stays safe to ship.
      app.log.info(
        {
          origin,
          protocols,
          ms: Date.now() - started,
        },
        'protocol-detect',
      );
      return { status: 'ok', success: true, protocols };
    },
    /**
     * Protocol detection for a SAVED provider — the def edit dialog's manual trigger.
     *
     * The create-form route above takes both facts from the request body, because
     * neither exists yet. Here they do exist, and neither is accepted from the caller:
     * the URL is the def's own saved baseURL and the key comes from the bound
     * credential store. That binding IS the security property — Security S-03 (the rule
     * `test` applies) refuses a body baseURL so a caller cannot aim a STORED key at a
     * destination of their choosing, and a probe that let the body name the URL would
     * be the same exfiltration with five endpoints instead of one. No other body field
     * is read either: a key in the body would be ignored, because the verdicts must
     * describe the credential the provider actually routes with.
     *
     * Advisory and read-only: no def is written, no token is spent (every ask is
     * unexecutable) and a parked credential is never used — a disabled key would report
     * a host as reachable while inference refuses it.
     */
    detectProtocolsFor: async (req: FastifyRequest, reply: FastifyReply) => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body.baseURL === 'string' && body.baseURL.trim()) {
        return reply.status(400).send({
          success: false,
          reasonCode: 'base_url_override_forbidden',
          provider: id,
          error: 'body.baseURL is not accepted here; detection dials the provider def\'s saved baseURL.',
        });
      }
      const { getProviderNodeById, expandEnvTemplate } = await import('../opencode/user-config.js');
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const { sanitizeExtraHeaders } = await import('../utils/http-headers.js');
      const def = getProviderNodeById(id);
      // Same resolution `test` uses — the def node first, a catalog row only for a
      // provider that carries no baseURL of its own. The lookup is skipped for the
      // common case so a detection never waits on the catalog store.
      let rawBaseURL = def?.options?.baseURL;
      if (!rawBaseURL) {
        const { catalogRepository } = await import('../opencode/catalog/repository.js');
        const cat = (await catalogRepository.list()).find((p) => p.id === id);
        rawBaseURL = cat?.api || cat?.baseURL;
      }
      const baseURL = rawBaseURL ? expandEnvTemplate(String(rawBaseURL)) || String(rawBaseURL) : '';
      if (!baseURL) {
        return reply.status(400).send({ success: false, reasonCode: 'no_base_url', provider: id });
      }
      let upstreamUrl: URL;
      try {
        const { assertAllowedUpstream } = await import('../utils/upstream-url-guard.js');
        upstreamUrl = assertAllowedUpstream(baseURL, loadConfig().port);
      } catch (err) {
        const e = err as { reasonCode?: string; message?: string };
        return reply.status(400).send({
          success: false,
          reasonCode: e.reasonCode || 'invalid_upstream_url',
          provider: id,
          error: e.message || 'baseURL is not an allowed upstream',
        });
      }
      // ONE key, and it is the one routing would pick: the def's inline
      // {env:VAR}/options.apiKey first, then the head of the ENABLED store chain. A
      // machine-login marker carries no secret to send and a parked credential is out
      // of service, so neither stands in for a key — the dialog must be able to say
      // "no credential" instead of rendering a family-level guess as a verdict.
      const store = await getCredentialStore();
      const credentialState = registry.getCircuitBreakerManager().getCredentialStateStore();
      const storeChain = store.resolveKeyChain(id);
      const enabledChain = storeChain.filter(
        (c) => c.key && !credentialState.isDisabled(id, keyHashPrefix(c.key))
      );
      const rawInline = expandEnvTemplate(def?.options?.apiKey).trim();
      const inlineKey = rawInline && !isMachineLoginValue(rawInline) ? rawInline : '';
      const apiKey =
        inlineKey
        || enabledChain.find((c) => !isMachineLoginValue(c.key))?.key
        || '';
      if (!apiKey) {
        const hasStaticKeyInStore = storeChain.some((c) => c.key && !isMachineLoginValue(c.key));
        return reply.status(400).send({
          success: false,
          reasonCode: hasStaticKeyInStore ? 'no_enabled_credential' : 'no_key',
          provider: id,
        });
      }
      const { probeProtocolPresence, protocolPresenceMap } = await import('../opencode/probe.js');
      const started = Date.now();
      const protocols = protocolPresenceMap(
        await probeProtocolPresence({
          baseURL,
          apiKey,
          headers: sanitizeExtraHeaders(
            def?.options?.headers
              ? Object.fromEntries(
                Object.entries(def.options.headers).map(([k, v]) => [k, expandEnvTemplate(String(v))]),
              )
              : undefined,
          ),
          provider: id,
        }),
      );
      // Verdicts only: no key, no path (a base URL can carry a token in its path), so
      // the log stays safe to ship.
      app.log.info(
        { provider: id, origin: upstreamUrl.origin, protocols, ms: Date.now() - started },
        'protocol-detect',
      );
      return { status: 'ok', success: true, provider: id, protocols };
    },
    /**
     * One-shot upstream connectivity probe behind the console "Test" buttons.
     * Resolves baseURL/key/model from body overrides (test-before-save) or
     * the bound credential store. Config problems (no key/baseURL/model) are 4xx; probe
     * outcomes (auth failure, network error, upstream error) come back as data
     * on HTTP 200 with ok:false.
     */
    test: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const body = (req.body || {}) as {
        modelId?: string;
        apiKey?: string;
        baseURL?: string;
        credentialId?: string;
        /** Pin the probe wire to ONE declared protocols[] entry (ADR-0033). */
        protocol?: string;
      };
      const { getProviderNodeById, getProviderModelDefs, expandEnvTemplate } = await import(
        '../opencode/user-config.js'
      );
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const def = getProviderNodeById(id);
      // B4: the probe key comes from the BOUND store — auth.json is a stale
      // snapshot on opencode v2 machines and no longer the standalone sink. resolveKey
      // is the sanctioned raw read for this route: the key leaves only as the
      // upstream probe header (its whole purpose), never in the response.
      // Inline {env:VAR}/options.apiKey keep priority ABOVE the store (Decision 1).
      const store = await getCredentialStore();
      // Provider-level probes honor the operator takedown overlay: a disabled
      // credential is parked from routing, so probing with it would report a
      // provider as healthy while inference refuses that key. The store does
      // not carry the flag (it lives in the breaker state store's overlay), so
      // the chain is filtered with the same keyHashPrefix identity routing
      // uses — and probed IN ORDER below (first key that answers wins). An
      // addressed credentialId below deliberately bypasses this.
      const credentialState = registry.getCircuitBreakerManager().getCredentialStateStore();
      const storeChain = store.resolveKeyChain(id);
      const enabledChain = storeChain.filter(
        (c) => c.key && !credentialState.isDisabled(id, keyHashPrefix(c.key))
      );
      // Per-credential probe: the operator pinned ONE credential row (ProvidersPage
      // credential list). resolveKeyChain is a sanctioned raw read on this route
      // — same contract as resolveKey above: the key leaves only as the
      // upstream probe header, the response carries masked metadata only.
      // An addressed read deliberately BYPASSES the inline-key precedence:
      // "test this credential" is not "what routing would pick" — the routing
      // head may be a different row, and that is exactly what is being tested.
      let addressed: RawCred | undefined;
      if (body.credentialId) {
        addressed = store.resolveKeyChain(id).find((c) => c.credentialId === body.credentialId);
        if (!addressed) {
          return reply.status(400).send({
            success: false,
            reasonCode: 'credential_not_testable',
            provider: id,
            credentialId: body.credentialId,
          });
        }
      }
      const { catalogRepository } = await import('../opencode/catalog/repository.js');
      const cat = (await catalogRepository.list()).find((p) => p.id === id);
      // model: explicit override (config key or upstream id) → ALL enabled
      // config defs → ALL catalog text models. Provider-level tests get a
      // CANDIDATE LIST because catalog order is upstream-given and the head
      // model may simply be one the credential has not opened (Ark answers that
      // as a model-scoped 404); the probe loop below rotates on model-scoped
      // failures only and stops at the first green, so an arbitrary head cap
      // would report a working provider as broken whenever its first N models
      // are closed. An explicit modelId is NEVER substituted — "test this model"
      // reports exactly that model.
      const defs = getProviderModelDefs(id);
      const upstreamId = (mid: string): string => {
        const d = defs?.[mid];
        return d && typeof d === 'object' && d.modelID ? String(d.modelID) : mid;
      };
      const defIds = Object.keys(defs || {}).filter((k) => (defs as any)[k]?.disabled !== true);
      // The probe always sends a TEXT chat request on a text wire, so default
      // model selection prefers a model whose catalog modalities accept text in
      // AND out. A video/image-output or audio-only-input model (token-plan's
      // catalog head happyhorse-1.1-r2v) answers 400 "url error, please check
      // url" on the chat URL even when key+baseURL are perfect. Models without
      // modality data pass (no evidence against, parity with boot-direct's
      // routing-pool predicate); the unfiltered head/first def stays the last
      // resort so all-non-text providers remain probeable and behavior for
      // modality-less providers is identical to before.
      const isTextModality = (mods?: { input?: string[]; output?: string[] }): boolean => {
        const ok = (a?: string[]) => !Array.isArray(a) || a.length === 0 || a.includes('text');
        return ok(mods?.input) && ok(mods?.output);
      };
      const modelCandidates: string[] = body.modelId
        ? [upstreamId(body.modelId)]
        : defIds.length > 0
          ? (() => {
            const textDefs = defIds.filter((k) => {
              const cm = cat?.models.find((mm) => mm.id === upstreamId(k));
              return !cm || isTextModality(cm.modalities);
            });
            const list = textDefs.length > 0 ? textDefs : [defIds[0]];
            return list.map(upstreamId);
          })()
          : (() => {
            const text = (cat?.models ?? [])
              .filter((mm) => mm.disabled !== true && isTextModality(mm.modalities))
              .map((mm) => mm.id);
            return text.length > 0 ? text : (cat?.models ?? []).slice(0, 1).map((mm) => mm.id);
          })();
      if (modelCandidates.length === 0) {
        return reply.status(400).send({ success: false, reasonCode: 'no_testable_model', provider: id });
      }

      // probes run DIRECT against the provider on the same wire the
      // executor resolved for this model (shared wireFor()). The opencode
      // daemon is not in any request path — no test-vs-inference divergence.
      // OAuth access-token probing retires with the store flip: no
      // CredentialStore exports raw oauth tokens (masked list-and-badge only) —
      // an oauth-only provider lands on the 400 hint.
      //
      // KEY ORDER = what a provider-level probe tries, first to last:
      // an addressed row (one row only — "test this credential" is not "what
      // routing would pick"), an explicit `body.apiKey`, the def's inline key,
      // then the enabled store chain. The chain ROTATES: the whole point of
      // storing several keys is that any of them may serve inference, so "the
      // provider works" is proven by the first key that answers — reporting
      // the head's 401 while key #2 is fine would send the operator hunting a
      // problem that does not exist. Everything parked means nothing can be
      // probed at all (a disabled key is out of service).
      type ProbeAttempt = { key: string; credentialId?: string };
      const inlineKey = expandEnvTemplate(def?.options?.apiKey);
      const probeAttempts: ProbeAttempt[] = [];
      if (addressed) {
        // A pinned machine-login row has no secret to test: the probe that makes sense
        // for it is the plugin's own login, i.e. the empty key.
        probeAttempts.push(
          isMachineLoginValue(addressed.key)
            ? { key: '', credentialId: addressed.credentialId }
            : { key: addressed.key, credentialId: addressed.credentialId },
        );
      } else if (body.apiKey) {
        probeAttempts.push({ key: body.apiKey });
      } else if (inlineKey) {
        probeAttempts.push({ key: inlineKey });
      } else {
        // Skip the marker: handing it to a transport would send `ocr:machine` as a
        // token and guarantee a 401 before the real keys are tried.
        for (const c of enabledChain) {
          if (isMachineLoginValue(c.key)) continue;
          probeAttempts.push({ key: c.key, credentialId: c.credentialId });
        }
      }
      if (probeAttempts.length === 0) {
        // A plugin that can run on its own login probes it outside the credential
        // store. One empty attempt lets that probe run; a missing key is not a failure.
        if (providerMayUseLocalLogin(id)) probeAttempts.push({ key: '' });
      }
      if (probeAttempts.length === 0) {
        // Every stored key parked: say THAT, not the misleading no-key/OAuth
        // hint (the operator must know a takedown is the cause). Reaching this
        // point already proves there is no addressed row, no request-body key,
        // no inline key and no enabled store row — the disabled chain is the
        // only thing left to explain.
        if (storeChain.some((c) => c.key)) {
          return reply.status(400).send({
            success: false,
            reasonCode: 'no_enabled_credential',
            provider: id,
            error: `Every credential stored for '${id}' is disabled — enable one before testing.`,
          });
        }
        return reply.status(400).send({
          success: false,
          oauthHint: true,
          error: `No API key for '${id}' (credential store or inline). For OAuth-based providers run: opencode auth login ${id}`,
        });
      }
      // Security S-03: refuse request-body baseURL overrides — a caller with
      // only a credentialId could otherwise exfiltrate the stored key to an
      // attacker URL. Test hits the same URL inference uses.
      if (body.baseURL) {
        return reply.status(400).send({
          success: false,
          reasonCode: 'base_url_override_forbidden',
          provider: id,
          error: 'body.baseURL is not accepted on test; configure the provider def (or catalog) baseURL instead.',
        });
      }
      const rawBaseURL = def?.options?.baseURL || cat?.api || cat?.baseURL;
      const baseURL = rawBaseURL ? expandEnvTemplate(String(rawBaseURL)) || String(rawBaseURL) : '';
      if (!baseURL) {
        return reply.status(400).send({ success: false, reasonCode: 'no_base_url', provider: id });
      }
      try {
        const { assertAllowedUpstream } = await import('../utils/upstream-url-guard.js');
        assertAllowedUpstream(String(baseURL), loadConfig().port);
      } catch (err: any) {
        return reply.status(400).send({
          success: false,
          reasonCode: err?.reasonCode || 'invalid_upstream_url',
          provider: id,
          error: err?.message || String(err),
        });
      }
      const { probeProvider, probeKindFor } = await import('../opencode/probe.js');
      const { wireFor } = await import('../providers/wire.js');
      const { normalizeProtocols, primaryProtocol } = await import('../providers/protocols-field.js');
      // A protocol pin is a PRECONDITION, not a dial hint: refuse before any
      // upstream byte leaves. One attempt speaks exactly one wire, so the pin
      // replaces the whole dial ladder rather than sitting on top of it.
      let pinnedWire: ReturnType<typeof probeKindFor> | undefined;
      if (body.protocol !== undefined && body.protocol !== null && String(body.protocol).trim()) {
        const pin = normalizeProtocols(String(body.protocol))[0];
        const offered = new Set(protocolVocabulary().map((e) => e.alias));
        const wire = pin ? wireFor(pin) : 'unroutable';
        if (!pin || !offered.has(pin) || wire === 'unroutable') {
          return reply.status(400).send({
            success: false,
            reasonCode: 'protocol_invalid',
            provider: id,
            protocol: String(body.protocol),
            error: `'${body.protocol}' is not an offered OCR protocol id.`,
          });
        }
        // ONE level fully wins (never patched across levels) — the same
        // precedence boot-direct uses, so a pin cannot pass a check the dial
        // itself would resolve differently (no test-vs-inference divergence).
        const defLevel = normalizeProtocols(def?.protocols);
        const declared = defLevel.length > 0 ? defLevel : normalizeProtocols(cat?.protocols);
        if (!declared.includes(pin)) {
          return reply.status(400).send({
            success: false,
            reasonCode: 'protocol_not_declared',
            provider: id,
            protocol: pin,
            declared,
            error: `'${pin}' is not declared by '${id}' (${declared.join(', ') || 'no protocols'}).`,
          });
        }
        pinnedWire = wire;
      }
      // The verdict's egress (ADR-0018 / ADR-0022 vocabulary) is taken from the
      // attempt that produced it and rides on the reply, so "Test" answers "did
      // my model-scoped split apply" — the include/exclude page can only state
      // intent, never what this provider actually dialed.
      let egress: 'direct' | 'proxy' | undefined;
      let egressProxy: string | undefined;
      const { baseForWire } = await import('../providers/wire.js');
      const { sanitizeExtraHeaders } = await import('../utils/http-headers.js');
      // Two nested rotation loops, both stopping on one green:
      //   · models — a MODEL-SCOPED failure (upstream ANSWERED and rejected
      //     only that model) advances to the next candidate model;
      //   · credentials — the rotation the operator asked for: a key that is
      //     revoked (401/403) or out of quota (429) says nothing about its
      //     siblings, so the next credential takes over and the model list
      //     restarts from the top for it.
      // Only a MOUNT failure ends the probe early: transport errors, unroutable
      // packages, 5xx and HTML gateways are properties of the baseURL, which
      // every credential of the provider shares — rotating would just repeat
      // the same error with a different key attached.
      let result: Awaited<ReturnType<typeof probeProvider>> | undefined;
      const tried: string[] = [];
      const triedCredentialIds: string[] = [];
      let answered: ProbeAttempt | undefined;
      probes: for (const attempt of probeAttempts) {
        if (attempt.credentialId) triedCredentialIds.push(attempt.credentialId);
        // Tracks the row the FINAL verdict belongs to: reassigned per attempt,
        // so a green probe is credited to the key that answered while an
        // all-red one is credited to the key tried last.
        answered = attempt;
        for (const modelId of modelCandidates) {
          if (!tried.includes(modelId)) tried.push(modelId);
          // Wire shape for this attempt: the console pin wins outright;
          // otherwise the model's own declared protocols beat the provider
          // list (prefer-native dial, ADR-0033).
          const modelProtocols = normalizeProtocols(
            cat?.models.find((mm) => mm.id === modelId)?.protocols,
          );
          const dialProtocols =
            modelProtocols.length > 0
              ? modelProtocols
              : normalizeProtocols(def?.protocols ?? cat?.protocols);
          const kind = pinnedWire ?? probeKindFor(cat?.api, primaryProtocol(dialProtocols));
          // The model's own capability flags, read from the def the console
          // holds — a plugin probe builds a REAL request, so guessing
          // "not a reasoning model" makes it send thinking-off to a model that
          // always thinks and report 400 for a model inference serves fine.
          const modelDef = (defs as Record<string, any> | undefined)?.[modelId];
          const catModel = cat?.models.find((mm) => mm.id === modelId);
          result = await probeProvider({
            baseURL: baseForWire(kind, baseURL),
            apiKey: attempt.key,
            model: modelId,
            provider: id,
            kind,
            capabilities: {
              reasoning: modelDef?.reasoning === true || Array.isArray(modelDef?.reasoningOptions) && modelDef.reasoningOptions.length > 0 || catModel?.reasoning === true,
              vision: modelDef?.attachment === true || catModel?.modalities?.input?.includes('image') === true,
            },
            headers: sanitizeExtraHeaders(
              def?.options?.headers
                ? Object.fromEntries(
                    Object.entries(def.options.headers).map(([k, v]) => [k, expandEnvTemplate(String(v))]),
                  )
                : undefined,
            ),
          });
          // Stamp the egress the MOMENT the probe answers, before any break:
          // `break probes` (a green verdict, or a mount failure) skips the rest
          // of the loop body, and the operator's question — did MY split apply
          // to this call — must be answered on success too, not only when the
          // rotation happens to fall through. Assign UNCONDITIONALLY: the
          // verdict belongs to the attempt that produced it, so its egress is
          // the answer even when that attempt reports UNKNOWN (a pre-dial
          // failure) — keeping a prior attempt's stamp would describe a dial
          // the verdict never made (model rotation can switch the wire/baseURL).
          egress = result.egress;
          egressProxy = result.egressProxy;
          if (result.ok) break probes;
          // Key-scoped refusal → this key is done, hand over to the next one.
          if (result.hintCode === 'authFailed' || result.hintCode === 'rateLimited') break;
          // Reached the upstream and got refused for THIS model → another key
          // may have it open; anything else (transport, 5xx) is the mount's
          // problem, and a mount is shared by every key of the provider.
          if (!result.modelScoped) break probes;
        }
      }
      // Masked echo of the row that produced the verdict (never raw material):
      // the row that ANSWERED on success, the row tried last on failure — the UI
      // can confirm WHICH credential the verdict belongs to, not just the
      // provider.
      const credentialMetas = store.listCredentials(id);
      const credentialMeta = answered?.credentialId
        ? credentialMetas.find((a) => a.id === answered!.credentialId)
        : undefined;
      const triedCredentials = triedCredentialIds
        .map((cid) => credentialMetas.find((a) => a.id === cid))
        .filter((a): a is (typeof credentialMetas)[number] => !!a);
      return {
        status: 'ok',
        provider: id,
        model: result?.model,
        // Rotation evidence (machine data, localized by the console): which
        // candidates were tried, in order. Only meaningful when > 1.
        ...(tried.length > 1 ? { triedModels: tried } : {}),
        ...(triedCredentials.length > 1 ? { triedCredentials } : {}),
        ...(credentialMeta ? { credential: credentialMeta } : {}),
        ...(egress ? { egress } : {}),
        ...(egressProxy ? { egressProxy } : {}),
        ...result,
      };
    },

    setKey: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const body = req.body as { apiKey?: string };
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      if (!body?.apiKey) {
        return reply.status(400).send({ success: false, error: 'apiKey is required' });
      }
      try {
        // Route through the bound store — opencode v2
        // hits the HTTP sink (a NEW key ADDS an credential — multi-credential reality; the
        // same key is deduped, never doubled) and ocr writes the local file. No
        // auth.json write exists on any binding.
        const store = await getCredentialStore();
        const { credential: keyMeta, deduped, headPreserved, providerReEnabled } = await connectKeyIdempotent(
          store, id, body.apiKey, undefined, registry.getCircuitBreakerManager(), registry
        );
        store.invalidate();
        // Decision 6: a key rotation handed to the store is a reconnect — clear SUSPECT.
        clearSuspectForCredential(registry.getCircuitBreakerManager(), id, keyMeta?.keyHashPrefix);
        return {
          status: 'ok',
          success: true,
          deduped,
          credential: keyMeta,
          headPreserved,
          ...(providerReEnabled ? { providerReEnabled } : {}),
          message: `Credential updated for '${id}'`,
        };
      } catch (err: any) {
        const failure = await mapStoreWriteFailure(err);
        if (failure) return reply.status(failure.status).send(failure.body);
        return reply.status(400).send({ success: false, error: err.message });
      }
    },

    remove: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const query = req.query as { purgeAuth?: string };
      const { deleteProviderDef, getProviderNodeById } = await import('../opencode/user-config.js');
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const purgeAuth = query.purgeAuth === '1' || query.purgeAuth === 'true';
      try {
        const store = await getCredentialStore();
        if (getProviderNodeById(id)) {
          // The credential side is handled through the bound store below —
          // deleteProviderDef is def-only, so it can neither dead-write auth.json
          // nor miss the standalone store's credentials.json (the B3 regression).
          const result = deleteProviderDef(id);
          if (!result.success) return reply.status(400).send(result);
          // The def is gone — its uploaded logo is console state with
          // no owner left. Same intent, swept in the same request.
          (await import('../opencode/provider-logos.js')).deleteProviderLogo(id);
          // Delete is intent: without this, the next plugin reload/install sees
          // the preset's def missing and re-creates it (the row reappears on the
          // Connected surface). A surviving credential still re-creates a node
          // through the boot bind sweep — credential truth outranks the def.
          const { forgetProviderRegistration } = await import('../plugins/host.js');
          forgetProviderRegistration(id);
          // Decision 8 double confirmation is enforced by the console UI
          // (purgeAuth opt-in) — server-side the loop reports honestly.
          const purge = purgeAuth ? await purgeProviderCredentials(store, id) : null;
          dropTakedownWhenProviderGone(id, store);
          const outcome = purge ? purgeOutcomeMessage(purge, id, true) : null;
          // Clean purge (or no purge requested): legacy response bytes kept.
          // defRemoved is the runtime truth — the console success toast follows
          // it, never the (possibly stale) pre-dialog snapshot.
          if (!outcome || outcome.success) return { status: 'ok', ...result, defRemoved: true, ...(purge ? { purge } : {}) };
          // P1-3 flip: config node is gone but credentials REMAIN — the
          // response must say so (success:false + honest message + failed[]).
          return { status: 'ok', ...result, ...outcome, defRemoved: true, purge };
        }
        // Credential-only entry: provider-wide disconnect = the UI-level
        // credential loop (Decision 1), never a direct upstream-file edit.
        const purge = await purgeProviderCredentials(store, id);
        dropTakedownWhenProviderGone(id, store);
        return { status: 'ok', defRemoved: false, ...purgeOutcomeMessage(purge, id, false), purge };
      } catch (err: any) {
        const failure = await mapStoreWriteFailure(err);
        if (failure) return reply.status(failure.status).send(failure.body);
        return reply.status(400).send({ success: false, error: err.message });
      }
    },

    // -- Per-provider model maintenance (every connected provider owns a node) ----

    /** Full model definitions of a provider (management view). Each row carries
     *  the EFFECTIVE `disabled` (override plane wins over a def-level flag) so
     *  the dialog's eye icon reflects exactly what boot-direct will do. */
    modelsGet: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const { getProviderModelDefs } = await import('../opencode/user-config.js');
      const { readOverridesStore } = await import('../opencode/catalog/overrides-store.js');
      const defs = getProviderModelDefs(id);
      if (defs === undefined) {
        // no defs node — every CONNECTED provider owns one (connect-time
        // doctrine, ensureConnectedProviderBook); this row was never connected
        return reply.status(404).send({ success: false, error: `Provider '${id}' is not defined in the provider defs file` });
      }
      // node present but no models yet → an EMPTY manageable universe (pull or
      // add models to make them routable — the catalog is a source, not a pool)
      const overrides = readOverridesStore()?.models ?? {};
      const models: Record<string, any> = {};
      for (const [mid, raw] of Object.entries(defs)) {
        const def = raw && typeof raw === 'object' ? { ...(raw as Record<string, any>) } : {};
        const o = overrides[`${id}||${mid}`];
        if (o?.disabled !== undefined) def.disabled = o.disabled;
        models[mid] = def;
      }
      return { status: 'ok', id, models };
    },

    /** Add one model. Body: catalog-style fields or a raw `definition` object. */
    modelAdd: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const body = req.body as any;
      const { getProviderModelDefs, upsertProviderModel } = await import('../opencode/user-config.js');
      if (!body?.id) {
        return reply.status(400).send({ success: false, error: 'Model id is required' });
      }
      const defs = getProviderModelDefs(id);
      if (defs === undefined) {
        // no defs node — the provider was never connected (connect-time doctrine)
        return reply.status(404).send({ success: false, error: `Provider '${id}' is not defined in the provider defs file` });
      }
      if (body.id in defs) {
        return reply.status(409).send({ success: false, error: `Model '${body.id}' already exists — use PATCH to modify it` });
      }
      const result = upsertProviderModel(id, String(body.id), bodyToModelDef(body));
      if (!result.success) return reply.status(400).send(result);
      const { catalogRepository } = await import('../opencode/catalog/repository.js');
      await catalogRepository.ensureOcrStore();
      return { status: 'ok', success: true, model: body.id };
    },

    /** Modify one model (partial merge over the existing definition). */
    modelUpdate: async (req: any, reply: any) => {
      const { id, modelId } = req.params as { id: string; modelId: string };
      const body = req.body as any;
      const { getProviderModelDefs, upsertProviderModel, removeProviderModel } = await import('../opencode/user-config.js');
      const defs = getProviderModelDefs(id);
      if (defs === undefined) {
        return reply.status(404).send({ success: false, error: `Provider '${id}' is not defined in the provider defs file` });
      }
      if (!(modelId in defs)) {
        return reply.status(404).send({ success: false, error: `Model '${modelId}' is not defined for provider '${id}'` });
      }
      // rename support: newId moves the definition to a new key (write new → remove old)
      const targetId = body?.newId ? String(body.newId) : modelId;
      const existing = defs[modelId] && typeof defs[modelId] === 'object' ? defs[modelId] : {};
      const patch = bodyToModelDef(body);
      const next: Record<string, any> = { ...existing, ...patch };
      // limit/cost: partial merge (the form sends them only when edited)
      if (patch.limit || existing.limit) next.limit = { ...(existing.limit || {}), ...(patch.limit || {}) };
      // cost: a payload carrying a `cost` key replaces it wholesale (the editor
      // form always sends the full object, so blank fields clear stored prices);
      // a payload without `cost` keeps the old values. Empty `{}` clears.
      if (body?.cost && typeof body.cost === 'object') {
        const c: Record<string, number> = {};
        for (const k of ['input', 'output', 'cache_read', 'cache_write'] as const) {
          const v = (body.cost as any)[k];
          if (typeof v === 'number' && Number.isFinite(v)) c[k] = v;
        }
        if (Object.keys(c).length > 0) next.cost = c;
        else delete next.cost; // blank form → drop the key instead of writing `cost: {}`
      }
      // opencode v2 composite fields (capabilities/settings/headers/body/compatibility/
      // variants): the form is a full-definition editor — values present in the
      // payload (even {}) replace wholesale; absent keys keep their old values.
      // Exception: `compatibility.suppressReasoningEffort` is not editable in
      // the form, so a "full replace" of the block must carry it over — else
      // any console save erases a wire quirk only the defs file can declare.
      if (patch.compatibility) {
        next.compatibility = {
          ...(existing.compatibility?.suppressReasoningEffort === true
            ? { suppressReasoningEffort: true }
            : {}),
          ...patch.compatibility,
        };
      }
      const result = upsertProviderModel(id, targetId, next);
      if (!result.success) return reply.status(400).send(result);
      if (targetId !== modelId) {
        const rm = removeProviderModel(id, modelId);
        if (!rm.success) {
          return reply.status(400).send({
            success: false,
            error: `Renamed to '${targetId}' but failed to remove the old entry '${modelId}': ${rm.error}`,
          });
        }
      }
      const { catalogRepository } = await import('../opencode/catalog/repository.js');
      await catalogRepository.ensureOcrStore();
      return { status: 'ok', success: true, model: targetId, renamed: targetId !== modelId };
    },

    modelRemove: async (req: any, reply: any) => {
      const { id, modelId } = req.params as { id: string; modelId: string };
      const { removeProviderModel } = await import('../opencode/user-config.js');
      const result = removeProviderModel(id, modelId);
      if (!result.success) return reply.status(404).send(result);
      const { catalogRepository } = await import('../opencode/catalog/repository.js');
      await catalogRepository.ensureOcrStore();
      return { status: 'ok', success: true, model: modelId };
    },

    /** Config references to one maintained model — the delete confirmation's
     *  warning list. Advisory: the delete route never blocks on it. */
    modelReferences: async (req: any, reply: any) => {
      const { id, modelId } = req.params as { id: string; modelId: string };
      const defs = getProviderModelDefs(id);
      if (defs === undefined || !(modelId in defs)) {
        return reply.status(404).send({
          success: false,
          error:
            defs === undefined
              ? `Provider '${id}' is not defined in the provider defs file`
              : `Model '${modelId}' is not defined for provider '${id}'`,
        });
      }
      const model = `${id}/${modelId}`;
      return { status: 'ok', model, references: findModelReferences(loadConfig(), model) };
    },

    /**
     * Reorder one provider's model map. Body: `{ ids: string[] }` — the target
     * order of the models this provider owns (unknown ids ignored, omitted ids
     * keep their relative order at the tail, see reorderProviderModels).
     */
    modelReorder: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const body = req.body as { ids?: unknown } | undefined;
      const ids = Array.isArray(body?.ids) ? body!.ids.filter((x): x is string => typeof x === 'string') : [];
      if (ids.length === 0) {
        return reply.status(400).send({ success: false, error: 'ids[] is required' });
      }
      const { getProviderNodeById, reorderProviderModels } = await import('../opencode/user-config.js');
      if (!getProviderNodeById(id)) {
        return reply.status(404).send({ success: false, error: `Provider '${id}' is not defined in the provider defs file` });
      }
      const result = reorderProviderModels(id, ids);
      if (!result.success) return reply.status(400).send(result);
      const { catalogRepository } = await import('../opencode/catalog/repository.js');
      await catalogRepository.ensureOcrStore();
      return { status: 'ok', ...result };
    },

    /**
     * Pull models into the provider's config definition. Data source is chosen
     * automatically: providers with baseURL + credential are pulled LIVE from
     * their own /v1/models (failures surface real errors); providers without a
     * usable baseURL/key fall back to the static merged catalog. Builtin
     * (first-party catalog) providers take the MERGED path — catalog sets the
     * metadata-authoritative base, a live /v1/models pass only tops up ids the
     * catalog lacks. The same engine powers the periodic auto-pull
     * (catalog.autoPullModels).
     */
    modelsPull: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const body = req.body as { pattern?: string; ids?: string[]; dryRun?: boolean } | undefined;
      const { autoPullProvider } = await import('../opencode/catalog/auto-pull.js');
      const result = await autoPullProvider(id, body ?? {});
      // withPoolSync keys on reply.sent. A dry run is a read-only preview and
      // must not rebuild the live registry; a real pull returns the body so
      // the wrapper can apply the new defs without a restart.
      if (body?.dryRun) return reply.status(result.httpStatus).send(result.body);
      reply.status(result.httpStatus);
      return result.body;
    },

    /** Clear models — whole node without a pattern, matching ids only with one. */
    modelsClear: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const body = req.body as { pattern?: string } | undefined;
      const { clearProviderModels } = await import('../opencode/user-config.js');
      const result = clearProviderModels(id, body?.pattern);
      if (!result.success) return reply.status(404).send(result);
      const { catalogRepository } = await import('../opencode/catalog/repository.js');
      await catalogRepository.ensureOcrStore();
      return { status: 'ok', ...result };
    },

    /**
     * Bound credential-store status — the console badge data
     * source, and what closes touchpoint gap #1 (boot excluded[] used to be
     * log-only). Returns the StoreStatus verbatim plus per-provider masked
     * CredentialMeta detail and the Decision 4 reconcile summary. Masked-only:
     * the payload can never carry a raw key (listCredentials/CredentialOverview
     * expose maskSecret output + keyHash prefixes only).
     */
    credentialStore: async () => {
      const { getCredentialStore, getCredentialStoreStatus, readCredentialStoreState, getBoundCredentialPaths } =
        await import('../opencode/credentials/index.js');
      const status = await getCredentialStoreStatus();
      const store = await getCredentialStore();
      // ADDITIVE keys only — old consumers ignore them:
      // per-credential health via the shared overlay (one shape everywhere).
      // The provider SET comes from a LIVE `credentialsOverview()`, not from
      // `status.credentials` (a bind-time snapshot): a provider connected after
      // boot would otherwise never list its credentials at all, which is exactly
      // the "added a key, nothing shows up" hole the snapshot left open. The
      // snapshot is kept as the fallback so an unreadable store still reports the
      // bind-time view plus its loud degraded badge.
      let overview: typeof status.credentials;
      try {
        overview = store.credentialsOverview();
      } catch {
        // Unreadable store: fall back to the bind-time snapshot rather than
        // emptying the list — `probeResult` / `excluded[]` carry the loud state.
        overview = status.credentials;
      }
      const credentials = overview.map((a) => {
        try {
          return { ...a, credentials: withCredentialHealth(a.providerId, store.listCredentials(a.providerId)) };
        } catch {
          return { ...a, credentials: [] }; // unreadable store: probeResult/excluded stay loud
        }
      });
      const state = readCredentialStoreState(getBoundCredentialPaths() ?? undefined);
      // ADDITIVE: an integration-scoped sink (opencode v2) also reports WHICH
      // provider ids it will accept writes for. Stale credential rows keep routing
      // while being un-writable (their integration was retired upstream), so without
      // this the console can only discover the refusal after the operator types a
      // key. Empty/absent = not integration-scoped, or the registry was unreadable
      // (never gate the UI on an unknown).
      let integrations: string[] | undefined;
      if (store.capabilities.integrationScoped && store.listIntegrationIds) {
        const ids = await store.listIntegrationIds();
        integrations = ids.length > 0 ? ids : undefined;
      }
      return {
        status: 'ok',
        store: { ...status, credentials, ...(integrations ? { integrations } : {}) },
        reconcile: state?.reconcile ?? null,
      };
    },

    /**
     * Credential-sync table data — per-client auto toggles, availability and
     * the last read/write outcomes (credential-sync.json). Masked metadata
     * only; never key material.
     */
    credentialSyncStatus: async () => {
      const { getBoundCredentialPaths, getBindTestOverrides, credentialSyncStatusView } = await import(
        '../opencode/credentials/index.js'
      );
      const overrides = getBindTestOverrides();
      const view = credentialSyncStatusView({ paths: getBoundCredentialPaths() ?? undefined, env: overrides.env });
      return { status: 'ok', clients: view.clients };
    },

    /** Flip one auto-sync direction of one client; persists to credential-sync.json. */
    credentialSyncToggle: async (req: any, reply: any) => {
      const body = (req.body || {}) as { clientId?: string; direction?: string; enabled?: boolean };
      if (!isSyncClientId(body.clientId)) {
        return reply.status(404).send({ status: 'error', success: false, error: `unknown sync client '${body.clientId}'` });
      }
      if (body.direction !== 'read' && body.direction !== 'write') {
        return reply.status(400).send({ status: 'error', success: false, error: "direction must be 'read' or 'write'" });
      }
      if (typeof body.enabled !== 'boolean') {
        return reply.status(400).send({ status: 'error', success: false, error: 'enabled must be a boolean' });
      }
      const { getBoundCredentialPaths, getBindTestOverrides, setSyncAutoToggle, credentialSyncStatusView } = await import(
        '../opencode/credentials/index.js'
      );
      const overrides = getBindTestOverrides();
      setSyncAutoToggle(body.clientId, body.direction, body.enabled, {
        paths: getBoundCredentialPaths() ?? undefined,
        now: overrides.now,
      });
      // Echo the FULL row (label/present/writeReady + sync state): the console
      // patches its table row with this object verbatim, so a state-only echo
      // would wipe the client's name and availability flags.
      const client = credentialSyncStatusView({
        paths: getBoundCredentialPaths() ?? undefined,
        env: overrides.env,
      }).clients.find((c) => c.id === body.clientId);
      return { status: 'ok', client };
    },

    /**
     * Manual sync: run one direction or both for one client and record the
     * outcomes. Write-converged credentials lift their SUSPECT flag.
     */
    credentialSyncRun: async (req: any, reply: any) => {
      const body = (req.body || {}) as { clientId?: string; direction?: string; provider?: string };
      if (!isSyncClientId(body.clientId)) {
        return reply.status(404).send({ status: 'error', success: false, error: `unknown sync client '${body.clientId}'` });
      }
      if (body.provider !== undefined && (typeof body.provider !== 'string' || !body.provider.trim() || body.provider.length > 200)) {
        return reply.status(400).send({ status: 'error', success: false, error: 'provider must be a non-empty id (max 200 chars)' });
      }
      const direction =
        body.direction === 'read' || body.direction === 'write' || body.direction === 'both' ? body.direction : 'both';
      const {
        getCredentialStore,
        getBoundCredentialPaths,
        getBindTestOverrides,
        runCredentialSync,
      } = await import('../opencode/credentials/index.js');
      try {
        const store = await getCredentialStore();
        const overrides = getBindTestOverrides();
        const result = await runCredentialSync(body.clientId, direction, store, {
          paths: getBoundCredentialPaths() ?? undefined,
          env: overrides.env,
          fetchImpl: overrides.fetchImpl,
          now: overrides.now,
          openDatabase: overrides.openDatabase,
          ...(body.provider !== undefined ? { provider: body.provider.trim() } : {}),
        });
        const cb = registry.getCircuitBreakerManager();
        for (const k of result.write?.pushedKeys ?? []) clearSuspectForCredential(cb, k.provider, k.keyHashPrefix);
        // A sync pull/import can land keys on MANY providers — refresh every
        // connected provider's runtime chain (cheap: one store read per provider).
        for (const o of store.credentialsOverview()) {
          await refreshProviderCredentialChain(registry, store, o.providerId);
        }
        return { status: 'ok', direction, ...result };
      } catch (err: any) {
        return reply.status(500).send({
          status: 'error',
          success: false,
          error: errMessage(err),
        });
      }
    },

    /**
     * REORDER a provider's credential chain (the Keys page's drag/ordering
     * action; replaces the retired operator activate route — `store.activate`
     * stays the internal head primitive for sync/connect headPreserved).
     * Body: { ids: string[] } — a permutation of the provider's credential
     * ids; the default credential becomes ids[0]. Gated on capabilities.reorder
     * (Decision 1). Response mirrors the old activate reply: the head
     * credential plus the refreshed masked credential list so the UI
     * repaints without a second fetch.
     */
    credentialReorder: async (req: any, reply: any) => {
      const { id } = req.params as { id: string };
      const body = req.body as { ids?: unknown } | undefined;
      const ids = body?.ids;
      if (!Array.isArray(ids) || ids.length === 0 || ids.some((x) => typeof x !== 'string')) {
        return reply.status(400).send({
          status: 'error',
          success: false,
          reasonCode: 'invalid_ids',
          error: 'ids must be a non-empty array of credential id strings',
        });
      }
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const store = await getCredentialStore();
      if (!store.capabilities.reorder) return reply.status(400).send(capabilityRefusalBody('reorder'));
      // Guard-light: verify the provider has rows before the store call (the
      // store's own reorder validates the id permutation and 404s unknown ids).
      try {
        if (store.listCredentials(id).length === 0) {
          return reply.status(404).send(credentialNotFoundBody(ids[0] as string, id));
        }
      } catch (err) {
        const failure = await mapStoreWriteFailure(err);
        if (failure) return reply.status(failure.status).send({ status: 'error', ...failure.body });
        return reply.status(500).send({ status: 'error', success: false, error: errMessage(err) });
      }
      try {
        const reordered = await store.reorder(id, ids as string[]);
        store.invalidate(); // Decision 3: console action invalidates the store view
        // Reorder IS the chain order — swap the runtime chain so the new head
        // serves without a restart.
        await refreshProviderCredentialChain(registry, store, id);
        const credential = reordered[0];
        return { status: 'ok', success: true, credential, credentials: withCredentialHealth(id, store.listCredentials(id)) };
      } catch (err) {
        const failure = await mapCredentialWriteFailure(err, id, String((ids as string[])[0]));
        return reply.status(failure.status).send(failure.body);
      }
    },

    /**
     * SET the spread weight of ONE credential (operator lever for unequal
     * quotas: a credential weighing w occupies w slots of the deterministic
     * new-session spread). Body: { weight: number } — an INTEGER in
     * [1, CREDENTIAL_WEIGHT_MAX]; anything else is a 400 invalid_weight.
     * Gated on capabilities.weight (opencode v2 rows have no weight field and
     * refuse, exactly like reorder). The chain is hot-refreshed so the new
     * weight shapes the very next placement — no restart.
     */
    credentialSetWeight: async (req: any, reply: any) => {
      const { id, credentialId } = req.params as { id: string; credentialId: string };
      const body = req.body as { weight?: unknown } | undefined;
      const raw = body?.weight;
      const weight = typeof raw === 'number' && Number.isInteger(raw) ? raw : NaN;
      if (!Number.isFinite(weight) || weight < 1 || weight > CREDENTIAL_WEIGHT_MAX) {
        return reply.status(400).send({
          status: 'error',
          success: false,
          reasonCode: 'invalid_weight',
          error: `weight must be an integer between 1 and ${CREDENTIAL_WEIGHT_MAX}`,
        });
      }
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const store = await getCredentialStore();
      if (!store.capabilities.weight) return reply.status(400).send(capabilityRefusalBody('weight'));
      const guard = await guardStoreCredential(store, id, credentialId);
      if (!guard.ok) return reply.status(guard.status).send(guard.body);
      try {
        const credential = await store.setWeight(credentialId, weight);
        store.invalidate(); // Decision 3: console action invalidates the store view
        // The weight rides the runtime chain — swap it in so the next
        // new-session placement sees the new proportions immediately.
        await refreshProviderCredentialChain(registry, store, id);
        return { status: 'ok', success: true, credential, credentials: withCredentialHealth(id, store.listCredentials(id)) };
      } catch (err) {
        const failure = await mapCredentialWriteFailure(err, id, credentialId);
        return reply.status(failure.status).send(failure.body);
      }
    },

    /**
     * Rename one credential (user-editable label; opencode v2 rows carry
     * one; a store without labels refuses via capabilities.rename=false). Label contract:
     * trimmed, ≤80 chars, and EMPTY IS VALID — it CLEARS the label. An empty value
     * used to be a 400, which made opencode's own auto-name (e.g. the default
     * `API key`) impossible to remove: OCR never generates a name, so refusing the
     * blank only locked the operator into a label this product did not choose.
     * The display falls back to the row's fingerprint handle when unlabeled.
     */
    credentialRename: async (req: any, reply: any) => {
      const { id, credentialId } = req.params as { id: string; credentialId: string };
      const body = req.body as { label?: unknown } | undefined;
      if (body?.label !== undefined && typeof body.label !== 'string') {
        return reply.status(400).send({
          status: 'error',
          success: false,
          reasonCode: 'invalid_label',
          error: 'label must be a string (empty string clears it)',
        });
      }
      const label = (typeof body?.label === 'string' ? body.label : '').trim();
      if (label.length > 80) {
        return reply
          .status(400)
          .send({ status: 'error', success: false, reasonCode: 'invalid_label', error: 'label too long (max 80 characters)' });
      }
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const store = await getCredentialStore();
      if (!store.capabilities.rename) return reply.status(400).send(capabilityRefusalBody('rename'));
      const guard = await guardStoreCredential(store, id, credentialId);
      if (!guard.ok) return reply.status(guard.status).send(guard.body);
      // The machine-login row's name is FIXED — it comes from the console's own
      // vocabulary, not from a label, so there is nothing for a rename to change.
      // Accepting one would create a second authority for what the row is called.
      if (guard.meta.machineLogin) {
        return reply.status(409).send({
          status: 'error',
          success: false,
          reasonCode: 'fixed_credential_name',
          error: `credential '${credentialId}' is this machine's login — its name is fixed and cannot be renamed`,
        });
      }
      try {
        const credential = await store.rename(credentialId, label);
        store.invalidate();
        return { status: 'ok', success: true, credential, credentials: withCredentialHealth(id, store.listCredentials(id)) };
      } catch (err) {
        const failure = await mapCredentialWriteFailure(err, id, credentialId);
        return reply.status(failure.status).send(failure.body);
      }
    },

    /**
     * Disconnect ONE credential: deletes the store's
     * copy of the credential. The double confirmation is FRONTEND-side; the
     * backend honors an explicit DELETE. Since Decision 10 the operator CAN
     * export the key first (the row's password-gated reveal) — the confirmation
     * copy says so, so the irreversible gesture stays honest.
     * No capability pre-gate exists (StoreCapabilities has no disconnect
     * flag): a OpencodeV2Store-readonly refusal surfaces from the store itself →
     * 409 store_readonly through the shared failure mapper, never an
     * OcrStore fallback. The keyHashPrefix captured by the guard BEFORE
     * deletion anchors the Decision 6 SUSPECT clear on key material — the
     * explicit clears (reconnect / Push / takedown release) are the shipped
     * anti-zombie mechanism; snapshot-wide keyHash GC is deferred follow-up.
     */
    credentialDisconnect: async (req: any, reply: any) => {
      const { id, credentialId } = req.params as { id: string; credentialId: string };
      // Client-side delete is ON by default (a delete here is a revocation, not a
      // local cleanup): `?clientRevoke=0` keeps the client copy when the operator
      // explicitly wants to retire only the OCR row.
      const clientRevoke = !['0', 'false'].includes(
        String((req.query as { clientRevoke?: string })?.clientRevoke ?? '').toLowerCase()
      );
      const { getCredentialStore, getBoundCredentialPaths, getBindTestOverrides } = await import(
        '../opencode/credentials/index.js'
      );
      const store = await getCredentialStore();
      const guard = await guardStoreCredential(store, id, credentialId);
      if (!guard.ok) return reply.status(guard.status).send(guard.body);
      const prefix = guard.meta.keyHashPrefix;
      try {
        await store.disconnect(credentialId);
        store.invalidate();
        await refreshProviderCredentialChain(registry, store, id); // removed key must leave the live chain
        clearSuspectForCredential(registry.getCircuitBreakerManager(), id, prefix);
        // The last credential of a def-less provider removes the row entirely;
        // a takedown must not outlive the thing it targeted.
        dropTakedownWhenProviderGone(id, store);
        // DELETE is a REVOCATION, so it must be as durable as a takedown: anchor
        // the key MATERIAL as disabled. Otherwise the read sync would re-import
        // the key from the client as a clean, routable credential — the delete
        // would silently undo itself. The flag is keyHash-anchored (same ledger
        // as disable), so a re-import lands parked with its badge and one-click
        // restore; SUSPECT keeps its opposite lifecycle (reconnect clears it).
        let takedownAnchored = false;
        // A real key is anchored: the read sync would re-import it from the client as
        // clean, undoing the delete. The machine-login marker has no client copy and is
        // re-created only by `connect-local`, so anchoring it would make a later
        // connect silently land DISABLED — the operator would "delete then reconnect"
        // and get a parked row. Delete it plainly: the row is the whole record.
        if (prefix && !guard.meta.machineLogin) {
          const state = registry.getCircuitBreakerManager().getCredentialStateStore();
          // An ALREADY-parked key material keeps its own note: `disable()` rewrites
          // `reason` when it differs, and a delete must not launder the operator's
          // audit text into 'deleted' (the flag's other half, `disabledAt`, is
          // preserved by design). Parked is anchored either way.
          takedownAnchored = state.isDisabled(id, prefix) || state.disable(id, prefix, 'deleted');
        }
        // The client copy outlives an OCR-only delete — opencode routes from its
        // own db, so a revoked key must leave the client too. Targeted (this one
        // key material), never a book-wide diff; a failure is reported, not hidden.
        let clientRevokeResult: { clientId: string; result: string; detail?: string } | null = null;
        if (clientRevoke && prefix) {
          const { revokeOnClient } = await import('../opencode/credentials/sync.js');
          const overrides = getBindTestOverrides();
          clientRevokeResult = await revokeOnClient(id, prefix, {
            paths: getBoundCredentialPaths() ?? undefined,
            env: overrides.env,
            fetchImpl: overrides.fetchImpl,
            now: overrides.now,
            openDatabase: overrides.openDatabase,
          });
        }
        return {
          status: 'ok',
          success: true,
          disconnected: credentialId,
          takedownAnchored,
          clientRevoke: clientRevokeResult,
          credentials: withCredentialHealth(id, store.listCredentials(id)),
        };
      } catch (err) {
        const failure = await mapCredentialWriteFailure(err, id, credentialId);
        return reply.status(failure.status).send(failure.body);
      }
    },

    /**
     * Controlled credential reveal: the ONLY management
     * route that ever carries a raw key out. Gated by four hard conditions:
     *  1. a console password is SET (webAuth.passwordHash) — the gate is a
     *     re-entry of the console password (a secret the browser never holds),
     *     independent of the login switch (webAuth.enabled); where no password
     *     exists there is nothing to confirm (409);
     *  2. the login brute-force bucket is shared — a wrong reveal password counts
     *     as a login failure, so this route is never an offline-guessing machine
     *     (a correct one clears the bucket exactly like a successful login);
     *  3. password verified BEFORE any store read — no pre-auth credential
     *     enumeration; POST-only + no-store — the key never enters URLs, GET
     *     surfaces, caches, or logs;
     *  4. only rows carrying raw api-key material reveal — oauth/wellknown/empty
     *     refuse via CapabilityUnsupportedError (the OAuth boundary).
     */
    credentialReveal: async (req: any, reply: any) => {
      const { id, credentialId } = req.params as { id: string; credentialId: string };
      const disk = getRuntimeConfigRef() || loadConfig(); // same snapshot the login route reads
      if (!hasWebAuthPassword(disk.webAuth)) {
        return reply.status(409).send({
          status: 'error',
          success: false,
          reasonCode: 'webauth_required',
          error: 'reveal requires a console password to be set (Settings → Console Access)',
        });
      }
      const ip = req.ip || 'unknown';
      const allow = checkLoginAllowed(ip);
      if (!allow.allowed) {
        reply.header('retry-after', String(allow.retryAfterSec ?? 60));
        return reply.status(429).send({
          status: 'error',
          success: false,
          reasonCode: 'too_many_attempts',
          error: `Too many failed attempts. Retry in ${allow.retryAfterSec}s.`,
        });
      }
      const body = (req.body || {}) as { password?: unknown };
      const password = typeof body.password === 'string' ? body.password : '';
      if (!(await verifyPassword(password, disk.webAuth!.passwordHash))) {
        recordLoginFailure(ip);
        return reply.status(401).send({
          status: 'error',
          success: false,
          reasonCode: 'invalid_password',
          error: 'Invalid password',
        });
      }
      recordLoginSuccess(ip);
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const store = await getCredentialStore();
      const guard = await guardStoreCredential(store, id, credentialId);
      if (!guard.ok) return reply.status(guard.status).send(guard.body);
      try {
        const key = store.revealKey(credentialId);
        reply.header('Cache-Control', 'no-store');
        return { status: 'ok', key };
      } catch (err) {
        // Row-level capability refusal (oauth/wellknown carries no raw api key)
        // must NOT borrow the write mapper's 'store_readonly' reading — the
        // store is perfectly writable here, the ROW is not revealable.
        const m = await import('../opencode/credentials/index.js');
        if (err instanceof m.CapabilityUnsupportedError) {
          return reply.status(409).send({
            status: 'error',
            success: false,
            reasonCode: 'capability_unsupported',
            error: errMessage(err),
          });
        }
        const failure = await mapCredentialWriteFailure(err, id, credentialId);
        return reply.status(failure.status).send(failure.body);
      }
    },

    /**
     * Operator DISABLE / ENABLE one WHOLE provider — the coarse counterpart of
     * the credential takedown below. The provider keeps its defs node, models,
     * credentials and console card; only the routing pool drops it
     * (`buildDirectPool` → `operator_disabled`), so `/v1/models` omits it and
     * direct ids 404. State lives in the GLOBAL takedown ledger, never in
     * providers.json (that file is connection truth + the sync materializer's
     * source, ADR-0010). Operator lifecycle: `/enable` lifts it, and so does
     * connecting NEW key material (`connectKeyIdempotent`); an idempotent
     * reconnect, cooldown, breaker reset or Push never does.
     */
    providerSetDisabled: async (
      req: FastifyRequest<{ Params: { id: string }; Body: { reason?: unknown } }>,
      reply: FastifyReply,
      disabled: boolean
    ) => {
      const { id } = req.params;
      const body = req.body ?? {};
      if (!isValidProviderId(id)) {
        return reply.status(400).send({
          status: 'error',
          success: false,
          reasonCode: 'invalid_provider_id',
          error: `Invalid provider id '${id}' - ${PROVIDER_ID_RULE}`,
        });
      }
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const store = await getCredentialStore();
      let hasCredential = false;
      try {
        hasCredential = store.listCredentials(id).length > 0;
      } catch {
        // unreadable per-provider detail: a defs node still proves the provider exists
      }
      if (!getProviderNodeById(id) && !hasCredential) {
        return reply.status(404).send({
          status: 'error',
          success: false,
          reasonCode: 'provider_not_found',
          error: `Provider '${id}' is neither defined in providers.json nor connected with a credential`,
        });
      }
      const takedowns = getProviderTakedownStore();
      if (disabled) {
        const raw = typeof body.reason === 'string' ? body.reason.trim() : '';
        if (raw.length > 200) {
          return reply
            .status(400)
            .send({ status: 'error', success: false, reasonCode: 'invalid_reason', error: 'reason too long (max 200 characters)' });
        }
        takedowns.disable(id, raw);
        return {
          status: 'ok',
          success: true,
          disabled: true,
          provider: id,
          message: `Provider '${id}' taken down (no model routes through it)`,
        };
      }
      takedowns.enable(id);
      return {
        status: 'ok',
        success: true,
        disabled: false,
        provider: id,
        message: `Provider '${id}' restored to routing`,
      };
    },

    providerDisable: (req: FastifyRequest<{ Params: { id: string }; Body: { reason?: unknown } }>, reply: FastifyReply) =>
      ocHandlers.providerSetDisabled(req, reply, true),
    providerEnable: (req: FastifyRequest<{ Params: { id: string }; Body: { reason?: unknown } }>, reply: FastifyReply) =>
      ocHandlers.providerSetDisabled(req, reply, false),

    /**
     * Operator DISABLE / ENABLE one credential — a durable takedown that never
     * auto-returns (cooldown expiry, reconnect, Push and breaker resets all leave
     * it alone), and the only lever between "temporarily tripped" and "deleted".
     * The flag lives in OCR's own credential-state file, NOT the credential store,
     * so it is deliberately NOT gated on `writesBlocked` or on any store
     * capability — the same reasoning as the admin suspect-clear door
     * (Decision 6). Enforcement happens at the single shared out-of-service
     * predicate (`isModelCredentialOut`), which selection, the prober plan and model
     * availability all read — one guard, every caller.
     */
    credentialSetDisabled: async (req: any, reply: any, disabled: boolean) => {
      const { id, credentialId } = req.params as { id: string; credentialId: string };
      const body = (req.body || {}) as { reason?: unknown };
      const { getCredentialStore } = await import('../opencode/credentials/index.js');
      const store = await getCredentialStore();
      const guard = await guardStoreCredential(store, id, credentialId);
      if (!guard.ok) return reply.status(guard.status).send(guard.body);
      // Decision 5: every credential flag is anchored on the key hash, never on the
      // churnable id. A row without a hash (no key material) has no identity to
      // flag — refuse loudly instead of keying a flag on something that drifts.
      const keyHashPrefix = guard.meta.keyHashPrefix;
      if (!keyHashPrefix) {
        return reply.status(409).send({
          status: 'error',
          success: false,
          reasonCode: 'no_key_identity',
          error: `credential '${credentialId}' carries no key hash (type '${guard.meta.type}') — it cannot be taken down`,
        });
      }
      const credentialState = registry.getCircuitBreakerManager().getCredentialStateStore();
      const name = guard.meta.label?.trim() || credentialId;
      if (disabled) {
        const raw = typeof body.reason === 'string' ? body.reason.trim() : '';
        if (raw.length > 200) {
          return reply
            .status(400)
            .send({ status: 'error', success: false, reasonCode: 'invalid_reason', error: 'reason too long (max 200 characters)' });
        }
        credentialState.disable(id, keyHashPrefix, raw);
        const credentials = withCredentialHealth(id, store.listCredentials(id));
        return {
          status: 'ok',
          success: true,
          disabled: true,
          credential: credentials.find((a) => a.id === credentialId),
          credentials,
          message: `Credential '${name}' taken down (no traffic will route through it)`,
        };
      }
      credentialState.enable(id, keyHashPrefix);
      const credentials = withCredentialHealth(id, store.listCredentials(id));
      return {
        status: 'ok',
        success: true,
        disabled: false,
        credentials,
        message: `Credential '${name}' restored to routing`,
      };
    },

    credentialDisable: (req: any, reply: any) => ocHandlers.credentialSetDisabled(req, reply, true),
    credentialEnable: (req: any, reply: any) => ocHandlers.credentialSetDisabled(req, reply, false),
  };

  for (const prefix of ['/api/admin']) {
    app.get(`${prefix}/credential-store`, ocHandlers.credentialStore);
    app.get(`${prefix}/credential-sync`, ocHandlers.credentialSyncStatus);
    app.post(`${prefix}/credential-sync/toggle`, ocHandlers.credentialSyncToggle);
    app.post(`${prefix}/credential-sync/run`, withPoolSync(registry, ocHandlers.credentialSyncRun));
    app.get(`${prefix}/protocol-vocabulary`, ocHandlers.protocolVocabulary);
    app.get(`${prefix}/providers`, ocHandlers.list);
    app.get(`${prefix}/catalog/providers`, ocHandlers.catalog);
    app.get(`${prefix}/models`, ocHandlers.models);
    app.post(`${prefix}/providers`, withPoolSync(registry, ocHandlers.create));
    app.patch(`${prefix}/providers/:id`, withPoolSync(registry, ocHandlers.update));
    app.post(`${prefix}/providers/:id/connect`, withPoolSync(registry, ocHandlers.connect));
    app.post(`${prefix}/providers/:id/connect-local`, withPoolSync(registry, ocHandlers.connectLocal));
    // Cheap "is the plugin's own login usable?" check — asked BEFORE the `none`
    // door is offered, so an unusable login is stated, not discovered by failure.
    app.get(`${prefix}/providers/:id/local-login`, ocHandlers.localLoginStatus);
    // Generic plugin web-authorization seam (device flow): start opens the
    // vendor login page; poll returns done+token and wires the fresh token
    // into the credential store. The plugin owns the whole protocol.
    app.post(`${prefix}/providers/:id/web-login/start`, ocHandlers.webLoginStart);
    // Both terminal paths write the fresh credential into the store, so both
    // must trigger a credential re-sync (same contract as the key route).
    app.get(`${prefix}/providers/:id/web-login/poll`, withPoolSync(registry, ocHandlers.webLoginPoll));
    app.post(`${prefix}/providers/:id/web-login/submit`, withPoolSync(registry, ocHandlers.webLoginSubmit));
    app.post(`${prefix}/providers/:id/key`, withPoolSync(registry, ocHandlers.setKey));
    app.post(`${prefix}/protocol-detect`, ocHandlers.detectProtocols);
    // Read-only like the create-form probe above, so no pool resync: the saved def is
    // dialed, never rewritten.
    app.post(`${prefix}/providers/:id/protocol-detect`, ocHandlers.detectProtocolsFor);
    app.post(`${prefix}/providers/:id/test`, ocHandlers.test);
    app.delete(`${prefix}/providers/:id`, withPoolSync(registry, ocHandlers.remove));
    // Provider-level operator takedown: routing state, not a defs write — the
    // pool resync drops (or restores) every model of the provider (ADR-0010).
    app.post(`${prefix}/providers/:id/disable`, withPoolSync(registry, ocHandlers.providerDisable));
    app.post(`${prefix}/providers/:id/enable`, withPoolSync(registry, ocHandlers.providerEnable));

    // Per-provider model maintenance (config-defined providers only)
    app.get(`${prefix}/providers/:id/models`, ocHandlers.modelsGet);
    app.get(`${prefix}/providers/:id/models/:modelId/references`, ocHandlers.modelReferences);
    app.post(`${prefix}/providers/:id/models`, withPoolSync(registry, ocHandlers.modelAdd));
    app.patch(`${prefix}/providers/:id/models/:modelId`, withPoolSync(registry, ocHandlers.modelUpdate));
    app.delete(`${prefix}/providers/:id/models/:modelId`, withPoolSync(registry, ocHandlers.modelRemove));
    app.post(`${prefix}/providers/:id/models/pull`, withPoolSync(registry, ocHandlers.modelsPull));
    app.post(`${prefix}/providers/:id/models/reorder`, withPoolSync(registry, ocHandlers.modelReorder));
    app.post(`${prefix}/providers/:id/models/clear`, withPoolSync(registry, ocHandlers.modelsClear));

    /**
     * Operator-uploaded provider logo (provider-logos.ts).
     *
     * Three verbs on one asset, keyed by the def id. The upload takes
     * RAW image bytes (application/octet-stream — the instance parser is
     * registered by the environments routes) and SNIFFS the format, so
     * the browser's guessed Content-Type never decides what is stored.
     * Serving locks the response down exactly like the plugin logo
     * route (SVG can carry scripts on direct navigation), plus an ETag:
     * a logo is stable for weeks and re-fetching it on every roster
     * render is waste.
     */
    app.get(`${prefix}/providers/:id/logo`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const { providerLogoFile, logoMimeForFile } = await import('../opencode/provider-logos.js');
      const file = providerLogoFile(id);
      if (!file) return reply.code(404).send({ success: false, error: 'no logo' });
      const mime = logoMimeForFile(file);
      if (!mime) return reply.code(415).send({ success: false, error: 'unsupported logo format' });
      let body: Buffer;
      try {
        body = await fs.promises.readFile(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return reply.code(404).send({ success: false, error: 'no logo' });
        }
        throw err;
      }
      const etag = `"${createHash('sha1').update(body).digest('base64url')}"`;
      const inm = req.headers['if-none-match'];
      if (inm && (Array.isArray(inm) ? inm : [inm]).join(',').split(',').some((tag) => {
        const value = tag.trim();
        return value === '*' || (value.startsWith('W/') ? value.slice(2) : value) === etag;
      })) {
        return reply.code(304).header('ETag', etag).send();
      }
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Security-Policy', "default-src 'none'");
      reply.header('Cache-Control', 'no-cache').header('ETag', etag);
      return reply.type(mime).send(body);
    });

    app.post(`${prefix}/providers/:id/logo`, { bodyLimit: PROVIDER_LOGO_MAX_BYTES }, async (req, reply) => {
      const { id } = req.params as { id: string };
      // console routes import their collaborators at call time (the
      // module-graph discipline of this file) — same pattern as every
      // handler above.
      const { isValidProviderId, PROVIDER_ID_RULE, getProviderNodeById } = await import('../opencode/user-config.js');
      const { saveProviderLogo, providerLogoApiPath, SUPPORTED_LOGO_MIMES } = await import('../opencode/provider-logos.js');
      if (!isValidProviderId(id)) {
        return reply.status(400).send({ success: false, error: `Invalid provider id '${id}' - ${PROVIDER_ID_RULE}` });
      }
      // A logo decorates a provider the console RENDERS: a def node
      // OR a catalog-covered id (the connect catalog lists those, and
      // the aggregate applies the upload over the sourced mark). A
      // typo'd id is covered by neither — no junk file.
      if (!getProviderNodeById(id)) {
        const { catalogRepository } = await import('../opencode/catalog/repository.js');
        const covered = await catalogRepository.getProvider(id);
        if (!covered) {
          return reply.status(404).send({ success: false, error: `Provider '${id}' is neither defined in the provider defs file nor covered by the catalog` });
        }
      }
      const bytes = req.body as unknown;
      // The JSON parser yields an object/array for `application/json`; only a
      // raw body (Buffer) or a text content type is an upload. Fastify's text
      // parser decodes UTF-8 into a JS string, so re-encode as UTF-8 (a
      // 'latin1' conversion would corrupt every non-ASCII byte of an SVG).
      const payload = Buffer.isBuffer(bytes)
        ? bytes
        : typeof bytes === 'string'
          ? Buffer.from(bytes, 'utf8')
          : undefined;
      if (!payload) {
        reply.header('Accept', SUPPORTED_LOGO_MIMES.join(', '));
        return reply.status(415).send({ success: false, error: 'logo upload must be an image body (PNG, JPEG, WebP, ICO or SVG)' });
      }
      const result = saveProviderLogo(id, payload);
      if (!result.ok) {
        // Media-type refusal names what to send instead (§15.5.16: the
        // cause owns the Accept field); a size refusal carries no
        // negotiation field.
        if (result.statusCode === 415) {
          reply.header('Accept', SUPPORTED_LOGO_MIMES.join(', '));
        }
        return reply.status(result.statusCode).send({ success: false, error: result.error });
      }
      return { status: 'ok', success: true, logo: providerLogoApiPath(id) };
    });

    app.delete(`${prefix}/providers/:id/logo`, async (req) => {
      const { id } = req.params as { id: string };
      const { deleteProviderLogo } = await import('../opencode/provider-logos.js');
      deleteProviderLogo(id);
      return { status: 'ok', success: true };
    });

    // Plugin host: read-only views + hot reload of the plugin dir.
    app.get(`${prefix}/plugins`, async (req) => {
      // views only — a read route must not clear+rebuild the live registry
      // (in-flight dispatch/probe would see an empty plugin set mid-rebuild)
      const { listInstalledPluginsWithEnvironment } = await import('../plugins/host.js');
      const { PLUGIN_AXIS_API } = await import('../plugins/manifest.js');
      const plugins = listInstalledPluginsWithEnvironment();
      // `?type=` narrows to the packages occupying that extension AXIS
      // (ADR-0028): membership in `types`, never equality with the primary
      // `type`, so a multi-part package answers every axis it declares. An
      // empty/blank value is no filter, not "match nothing".
      const query = req.query as Record<string, string | undefined>;
      const type = typeof query.type === 'string' ? query.type.trim() : '';
      return {
        status: 'ok',
        plugins: type ? plugins.filter((plugin) => plugin.types.includes(type)) : plugins,
        supportedApi: PLUGIN_AXIS_API,
      };
    });
    /**
     * Environment preflight for the loaded packages (ADR-0042).
     *
     * ONE route, and NOT folded into `GET /plugins`: that listing is polled from
     * the page, so folding a subprocess-spawning probe into it would run every
     * package's check on every poll. `fresh` is the console's explicit re-check
     * button; without it a report inside the TTL is served from cache (stale-
     * while-revalidate), which is what makes "I just installed the CLI" fixable
     * with one click instead of a restart.
     *
     * The engine decides nothing here. Each answer is the package's own verdict
     * in its own vocabulary, resolved by the console through that package's
     * `warningLabels`; core holds no vendor knowledge and no minimum versions.
     */
    app.get(`${prefix}/plugins/environment`, async (req) => {
      const query = req.query as Record<string, string | undefined>;
      const ids = typeof query.id === 'string' && query.id.trim() !== '' ? [query.id.trim()] : undefined;
      const { refreshPluginEnvironment } = await import('../plugins/host.js');
      const environment = await refreshPluginEnvironment({
        ...(ids ? { ids } : {}),
        fresh: query.fresh === '1' || query.fresh === 'true',
      });
      return { status: 'ok', environment };
    });
    /**
     * Dismiss (or re-trigger) one package's environment advisories (ADR-0042).
     *
     * The escape hatch a SOFT warning requires: the verdict comes from the
     * package's own probe, and a package can be wrong. Acknowledging changes NO
     * lifecycle state — the package stays loaded, enabled and routable; it only
     * stops the dismissed codes from counting toward the badge. Records are
     * scoped to the installed VERSION, so a new build re-triggers them.
     *
     * `codes` omitted/empty clears the package's record (the console's "show
     * these again"); a non-empty list adds to it.
     */
    app.post(`${prefix}/plugins/environment/ack`, async (req, reply) => {
      const body = req.body as { id?: unknown; codes?: unknown } | undefined;
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      if (!id) return reply.code(400).send({ status: 'error', error: 'id is required' });
      const codes = Array.isArray(body?.codes)
        ? body.codes.filter((c): c is string => typeof c === 'string' && c !== '')
        : [];
      const { acknowledgePluginEnvironment, clearPluginEnvironmentAcks, listPluginEnvironmentAcks } = await import(
        '../plugins/host.js'
      );
      try {
        if (codes.length === 0) {
          clearPluginEnvironmentAcks(id);
          return { status: 'ok', acknowledged: [], acks: listPluginEnvironmentAcks() };
        }
        const result = acknowledgePluginEnvironment(id, codes);
        return { status: 'ok', ...result, acks: listPluginEnvironmentAcks() };
      } catch (err) {
        return reply.code(404).send({ status: 'error', error: err instanceof Error ? err.message : String(err) });
      }
    });
    app.post(`${prefix}/plugins/reload`, async () => {
      const { loadInstalledPlugins, syncPluginPresets, listInstalledPlugins } = await import('../plugins/host.js');
      await loadInstalledPlugins();
      const { rescanInstalledModels } = await import('../local/model-store.js');
      rescanInstalledModels();
      const plugins = listInstalledPlugins();
      const registered = await syncPluginPresets();
      await refreshDirectPool(registry);
      return { status: 'ok', plugins, registered };
    });
    // Upload-install: raw zip bytes (application/octet-stream), id in the query.
    app.get(`${prefix}/plugins/:id/logo`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const { pluginLogoFile } = await import('../plugins/host.js');
      const file = pluginLogoFile(id);
      if (!file) return reply.code(404).send({ status: 'error', error: 'no logo' });
      const ext = file.split('.').pop()?.toLowerCase();
      const mime =
        ext === 'png' ? 'image/png'
          : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
            : ext === 'webp' ? 'image/webp'
              : ext === 'svg' ? 'image/svg+xml'
                : undefined;
      if (!mime) return reply.code(415).send({ status: 'error', error: 'unsupported logo format' });
      // Logos ship inside operator-installed packages: treat them as untrusted
      // content. SVG can carry scripts on direct navigation — lock it down;
      // buffered send also avoids the uninstall race between check and stream.
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Security-Policy', "default-src 'none'");
      return reply.type(mime).send(await fs.promises.readFile(file));
    });

    // Package export: a packaged plugin returns its installed zip verbatim; a
    // dev-tree plugin is bundled and zipped on the fly with the same
    // deterministic packer `plugins:build` uses, so a download round-trips
    // through Install. A bundle failure is the operator's signal that the
    // plugin cannot be packaged self-contained — surface the reason.
    app.get(`${prefix}/plugins/:id/package`, async (req, reply) => {
      const { id } = req.params as { id: string };
      let zip: Uint8Array | undefined;
      try {
        zip = await pluginPackageZip(id);
      } catch (err) {
        return reply.code(500).send({ status: 'error', error: err instanceof Error ? err.message : String(err) });
      }
      if (!zip) return reply.code(404).send({ status: 'error', error: 'unknown plugin or package not found' });
      if (zip.length > PLUGIN_PACKAGE_MAX_BYTES) {
        return reply.code(413).send({ status: 'error', error: 'package exceeds 64 MiB' });
      }
      // Operator-installed bytes: lock the response down (same rule as logo).
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Disposition', `attachment; filename="${id}.zip"`);
      return reply.type('application/zip').send(Buffer.from(zip));
    });

    /**
     * Re-materialize every client model surface a gateway plugin owns.
     *
     * A gateway's catalog config (list mode, followed key ids) is persisted in
     * its own artifact, but the clients it feeds MATERIALIZE that list into
     * their own files — those must be rewritten on save, or the picker keeps
     * whatever it held at hook time. A failed refresh never fails the save (the
     * config is already persisted); it is reported next to the values instead.
     */
    const refreshOwnedModelSurfaces = async (
      pluginId: string,
    ): Promise<Array<{ client: string; ok: boolean; message: string }>> => {
      const { getAllClientAdapters } = await import('../cli/clients/index.js');
      const adapters = getAllClientAdapters().filter(
        (adapter) => adapter.catalogPlugin === pluginId && !!adapter.refreshModelSurface,
      );
      const rows: Array<{ client: string; ok: boolean; message: string }> = [];
      let catalogFailure: string | undefined;
      try {
        const { getGatewayChatServices } = await import('../surfaces/gateway-chat.js');
        const services = getGatewayChatServices();
        if (services?.refreshCatalog) {
          try {
            await services.refreshCatalog();
          } catch (err) {
            catalogFailure = err instanceof Error ? err.message : String(err);
          }
        }
      } catch {
        // No live gateway chat seam: adapter refresh remains usable.
      }
      if (catalogFailure) {
        return adapters.map((adapter) => ({
          client: adapter.name,
          ok: false,
          message: `catalog projection unavailable: ${catalogFailure}`,
        }));
      }
      for (const adapter of adapters) {
        try {
          const result = await adapter.refreshModelSurface!();
          rows.push({ client: adapter.name, ok: result.success, message: result.message });
        } catch (err) {
          rows.push({ client: adapter.name, ok: false, message: err instanceof Error ? err.message : String(err) });
        }
      }
      return rows;
    };

    // Plugin-level configuration (ADR-0017): schema declared in plugin.json,
    // values stored as a plugin artifact — never in config.yaml.
    app.get(`${prefix}/plugins/:id/config`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const { getPluginConfig } = await import('../plugins/host.js');
      const { getGatewayClientModels } = await import('../plugins/gateways.js');
      const cfg = getPluginConfig(id);
      if (!cfg) return reply.code(404).send({ status: 'error', error: 'unknown or unloaded plugin' });
      const clientModels = await getGatewayClientModels(id);
      return { status: 'ok', schema: cfg.schema, sections: cfg.sections, values: cfg.values, clientModels };
    });

    // Job-level activity (check-in etc.) — day JSONL under plugins/activity/<id>/,
    // not request capture. Newest first; retention is enforced on write.
    // `limit`/`offset` page the ledger; `hasMore` is a limit+1 peek, so the
    // console loads older pages by offset without a full scan. The bare route
    // is EVERY plugin's ledger merged (rows tagged `pluginId`) — the console's
    // default view; the `:id` route focuses one.
    app.get(`${prefix}/plugins/activity`, async (req) => {
      const { limit, offset, from, to } = req.query as { limit?: string; offset?: string; from?: string; to?: string };
      const { readAllPluginActivity } = await import('../plugins/activity-log.js');
      const { DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS } = await import('../config/defaults.js');
      const n = Number(limit);
      const off = Number(offset);
      const lim = Number.isFinite(n) ? Math.min(Math.max(n, 1), 500) : 100;
      const page = readAllPluginActivity({ limit: lim + 1, offset: Number.isFinite(off) ? off : 0, from, to });
      return {
        status: 'ok',
        retentionDays: DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS,
        hasMore: page.length > lim,
        events: page.slice(0, lim),
      };
    });
    app.get(`${prefix}/plugins/:id/activity`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const { limit, offset, from, to } = req.query as { limit?: string; offset?: string; from?: string; to?: string };
      const { isValidPluginId } = await import('../plugins/manifest.js');
      if (!isValidPluginId(id)) return reply.code(400).send({ status: 'error', error: 'invalid plugin id' });
      const { readPluginActivity } = await import('../plugins/activity-log.js');
      const { DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS } = await import('../config/defaults.js');
      const n = Number(limit);
      const off = Number(offset);
      const lim = Number.isFinite(n) ? Math.min(Math.max(n, 1), 500) : 100;
      const page = readPluginActivity(id, { limit: lim + 1, offset: Number.isFinite(off) ? off : 0, from, to });
      return {
        status: 'ok',
        retentionDays: DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS,
        hasMore: page.length > lim,
        events: page.slice(0, lim),
      };
    });
    // Operator-initiated clear (console confirm dialog guards it, same gesture
    // as the traffic-log clears): the core-owned sweep uninstall performs.
    // Scope: the bare route = every ledger, the :id route = one; `from`/`to`
    // (YYYY-MM-DD, body) narrow the sweep to a day range, absent = everything.
    app.post(`${prefix}/plugins/activity/clear`, async (req) => {
      const body = (req.body ?? {}) as { from?: string; to?: string };
      const { clearAllPluginActivity } = await import('../plugins/activity-log.js');
      return { status: 'ok', cleared: clearAllPluginActivity({ from: body.from, to: body.to }) };
    });
    app.post(`${prefix}/plugins/:id/activity/clear`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as { from?: string; to?: string };
      const { isValidPluginId } = await import('../plugins/manifest.js');
      if (!isValidPluginId(id)) return reply.code(400).send({ status: 'error', error: 'invalid plugin id' });
      const { clearPluginActivity } = await import('../plugins/activity-log.js');
      return { status: 'ok', cleared: clearPluginActivity(id, { from: body.from, to: body.to }) ? [id] : [] };
    });
    app.put(`${prefix}/plugins/:id/config`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as { values?: unknown };
      if (!body.values || typeof body.values !== 'object' || Array.isArray(body.values)) {
        return reply.code(400).send({ status: 'error', error: 'body.values must be an object' });
      }
      try {
        const { applyPluginConfig } = await import('../plugins/host.js');
        const { getGatewayClientModels } = await import('../plugins/gateways.js');
        const result = await applyPluginConfig(id, body.values as Record<string, unknown>);
        const surfaces = await refreshOwnedModelSurfaces(id);
        const warnings = [...result.warnings];
        if (
          surfaces.some((row) => !row.ok && row.message.startsWith('catalog projection unavailable:')) &&
          !warnings.some((w) => w.includes('catalog projection'))
        ) {
          warnings.push('catalog projection unavailable; client model surfaces were not rewritten');
        }
        const clientModels = await getGatewayClientModels(id);
        return { status: 'ok', values: result.values, warnings, surfaces, clientModels };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Unknown/unloaded plugin = 404 (same as GET); schema/value problems = 400.
        if (message === 'unknown or unloaded plugin') return reply.code(404).send({ status: 'error', error: message });
        return reply.code(400).send({ status: 'error', error: message });
      }
    });

    app.delete(`${prefix}/plugins/:id/uninstall`, async (req, reply) => {
      const { id } = req.params as { id: string };
      // The operator's second choice in the same confirmation dialog: whether the
      // plugin's SETTINGS go too. Absent = keep them (a reinstall resumes the
      // operator's values); `?purgeConfig=1` = the clean slate.
      const query = req.query as { purgeConfig?: string };
      const purgeConfig = query.purgeConfig === '1' || query.purgeConfig === 'true';
      try {
        const { uninstallPlugin, loadInstalledPlugins, listInstalledPlugins } = await import('../plugins/host.js');
        const result = await uninstallPlugin(id, { purgeConfig });
        await loadInstalledPlugins();
        (await import('../local/model-store.js')).rescanInstalledModels();
        const plugins = listInstalledPlugins();
        await refreshDirectPool(registry);
        return {
          status: 'ok',
          removed: result.removed,
          providersRemoved: result.providersRemoved,
          // What uninstall deliberately did NOT delete, so the console can say
          // it instead of the operator discovering a kept artifact later.
          kept: result.kept,
          plugins,
        };
      } catch (err) {
        return reply.code(400).send({ status: 'error', error: err instanceof Error ? err.message : String(err) });
      }
    });

    // Toggle a plugin without deleting anything (works for dev-tree plugins
    // too): disabled.json skips it at discovery; enable + reload restores it.
    app.post(`${prefix}/plugins/:id/disable`, async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const { setPluginDisabled, loadInstalledPlugins, listInstalledPlugins } = await import('../plugins/host.js');
        const result = await setPluginDisabled(id, true);
        await loadInstalledPlugins();
        (await import('../local/model-store.js')).rescanInstalledModels();
        const plugins = listInstalledPlugins();
        await refreshDirectPool(registry);
        return { status: 'ok', providersRemoved: result.providersRemoved, plugins };
      } catch (err) {
        return reply.code(400).send({ status: 'error', error: err instanceof Error ? err.message : String(err) });
      }
    });

    app.post(`${prefix}/plugins/:id/enable`, async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const { setPluginDisabled, loadInstalledPlugins, listInstalledPlugins, syncPluginPresets } = await import('../plugins/host.js');
        await setPluginDisabled(id, false);
        await loadInstalledPlugins();
        (await import('../local/model-store.js')).rescanInstalledModels();
        const plugins = listInstalledPlugins();
        const registered = await syncPluginPresets();
        await refreshDirectPool(registry);
        return { status: 'ok', registered, plugins };
      } catch (err) {
        return reply.code(400).send({ status: 'error', error: err instanceof Error ? err.message : String(err) });
      }
    });

    app.post(
      `${prefix}/plugins/install`,
      { bodyLimit: PLUGIN_PACKAGE_MAX_BYTES },
      async (req, reply) => {
        const body = req.body as Buffer | string | undefined;
        const bytes = typeof body === 'string' ? Buffer.from(body, 'binary') : body;
        if (!bytes || bytes.length === 0) {
          return reply.code(400).send({ status: 'error', error: 'empty body — send the plugin zip as application/octet-stream' });
        }
        if (bytes.length > PLUGIN_PACKAGE_MAX_BYTES) {
          return reply.code(413).send({ status: 'error', error: 'package exceeds 64 MiB' });
        }
        try {
          // ONE pipeline for every package an operator installs, whether it
          // arrived as an upload or from the market (ADR-0037): the version
          // gate, engine parking, discard-and-roll-back, preset registration and
          // pool refresh live in `installPluginBytes`.
          const { installPluginBytes } = await import('../plugins/install-run.js');
          const outcome = await installPluginBytes(new Uint8Array(bytes), registry);
          return reply.code(outcome.statusCode).send(outcome.body);
        } catch (err) {
          return reply.code(400).send({ status: 'error', error: err instanceof Error ? err.message : String(err) });
        }
      },
    );

    /* ---------------------------------------------------------------------
     * Plugin MARKETPLACE (ADR-0037).
     *
     * `plugins/registry.json` names GitHub repositories; the market reads each
     * one's `plugin.json` and logo once, caches them under the plugins root,
     * and offers an install that downloads the package the repository publishes
     * and hands it to the SAME pipeline the upload verb uses. Nothing here
     * changes routing state — installing is the only write, and it writes
     * through `installPluginBytes`.
     * ------------------------------------------------------------------- */
    app.get(`${prefix}/plugins/market`, async (req) => {
      const { refresh } = req.query as { refresh?: string };
      const { loadMarket } = await import('../plugins/market.js');
      const snapshot = await loadMarket({ refresh: refresh === '1' || refresh === 'true' });
      return { status: 'ok', ...snapshot };
    });

    // VERSION MONITORING (ADR-0037 §7): every installed plugin that a registry
    // entry describes, compared against the repository's current manifest.
    // Same read path as the market (one cache, one registry), projected onto
    // "what did I install, and has its repository moved?".
    app.get(`${prefix}/plugins/updates`, async (req) => {
      const { refresh } = req.query as { refresh?: string };
      const { checkPluginUpdates } = await import('../plugins/market-updates.js');
      const snapshot = await checkPluginUpdates({ refresh: refresh === '1' || refresh === 'true' });
      return { status: 'ok', ...snapshot };
    });

    // The SOURCES the private scan unions (ADR-0037 §10). A source is a scope
    // first (`owner`, `owner/repo`, `owner/pattern*`) and a credential second —
    // the token is a FIELD, optional, and empty means "public repositories only".
    // Every answer goes through `describeMarketSources`: the VALUE never leaves
    // the backend, and the STORED shape that carries it never sits in a response
    // body just because it happened to be in the object being returned.
    app.get(`${prefix}/plugins/market/sources`, async () => {
      const { readMarketSettings, describeMarketSources } = await import('../plugins/market.js');
      const { sources } = readMarketSettings();
      return { status: 'ok', sources: describeMarketSources(sources) };
    });

    app.post(`${prefix}/plugins/market/sources`, async (req, reply) => {
      const body = (req.body ?? {}) as { target?: unknown; token?: unknown; label?: unknown };
      if (typeof body.target !== 'string' || !body.target.trim()) {
        return reply
          .code(400)
          .send({ status: 'error', error: 'body.target is required (owner, owner/repo or owner/pattern*)' });
      }
      // The label is REQUIRED (ADR-0037 §9): it names the source on every card
      // the scan produces, and it is what a later rename matches on. A missing
      // or blank one is a 400 here, not a row the console has to guess at.
      if (typeof body.label !== 'string' || !body.label.trim()) {
        return reply.code(400).send({ status: 'error', error: 'body.label is required — give this source a name' });
      }
      const { addMarketSource, describeMarketSources } = await import('../plugins/market.js');
      try {
        const settings = addMarketSource({
          target: body.target,
          label: body.label,
          ...(typeof body.token === 'string' && body.token.trim() ? { token: body.token } : {}),
        });
        return { status: 'ok', sources: describeMarketSources(settings.sources) };
      } catch (err) {
        return reply.code(400).send({ status: 'error', error: err instanceof Error ? err.message : String(err) });
      }
    });

    // EDIT one row in place, its SCOPE included. `target` identifies the row and
    // `nextTarget` (optional) is the scope it should carry afterwards — a rename
    // is one field away from the row instead of a delete + add that would lose
    // `addedAt` and a token the console can no longer read.
    //
    // `label` is REQUIRED (ADR-0037 §9): absent or blank is a 400, because it
    // is the name every card of this source prints. `token` takes `undefined` =
    // keep, `null` or `''` = clear, a string = replace. The console never
    // received the token, so "blank" can only mean "keep" — an edit that
    // silently dropped a credential because the form could not show it would
    // break a private source on an unrelated label change.
    app.patch(`${prefix}/plugins/market/sources`, async (req, reply) => {
      const body = (req.body ?? {}) as { target?: unknown; nextTarget?: unknown; label?: unknown; token?: unknown };
      if (typeof body.target !== 'string' || !body.target.trim()) {
        return reply.code(400).send({ status: 'error', error: 'body.target is required' });
      }
      if (typeof body.label !== 'string' || !body.label.trim()) {
        return reply.code(400).send({ status: 'error', error: 'body.label is required — give this source a name' });
      }
      for (const field of ['token', 'nextTarget'] as const) {
        const value = body[field];
        if (value !== undefined && value !== null && typeof value !== 'string') {
          return reply.code(400).send({ status: 'error', error: `body.${field} must be a string or null` });
        }
      }
      const { normalizeSourceTarget, readMarketSettings, updateMarketSource, describeMarketSources } = await import(
        '../plugins/market.js'
      );
      const oldTarget = body.target.trim();
      const before = readMarketSettings().sources.find((row) => row.target.toLowerCase() === oldTarget.toLowerCase());
      // The scope this row will carry afterwards, so the rename can be seen
      // without diffing two arrays by heuristic.
      const intended =
        body.nextTarget === undefined ? before?.target : (normalizeSourceTarget(body.nextTarget) ?? undefined);
      const renamed = Boolean(before && intended && intended.toLowerCase() !== before.target.toLowerCase());
      try {
        const settings = updateMarketSource({
          target: body.target,
          label: body.label,
          ...(typeof body.nextTarget === 'string' ? { nextTarget: body.nextTarget } : {}),
          ...(body.token !== undefined ? { token: body.token as string | null } : {}),
        });
        const { forgetSourceOutcome, relabelSourceEntries } = await import('../plugins/source-index.js');
        // The stored verdict described the OLD credential or scope: drop it, or
        // the row would claim a credential/scope that is gone works. A
        // LABEL-only edit changes neither, so its verdict is still the truth
        // about the fields the scan actually ran with and must survive.
        const credentialsChanged = body.token !== undefined;
        if (renamed || credentialsChanged) forgetSourceOutcome(body.target);
        // A row's DISPLAY NAME is what the console prints on each of its cards
        // (`via`), so any change to it — the label ALONE or a scope rename — must
        // travel to the index. Rewriting only on a rename left a label-only edit
        // showing the old name for the whole row cache TTL. Skipped when the OLD
        // name was ambiguous: with two rows sharing it the index cannot say which
        // one claimed an entry, and the next Sync re-derives `via` anyway.
        if (before && intended) {
          const beforeName = before.label ?? before.target;
          const afterRow = settings.sources.find((row) => row.target === intended);
          const afterName = afterRow ? (afterRow.label ?? afterRow.target) : undefined;
          const shared = settings.sources.some(
            (row) => row.target !== intended && (row.label ?? row.target) === beforeName
          );
          if (afterName && afterName !== beforeName && !shared) relabelSourceEntries(beforeName, afterName);
        }
        return { status: 'ok', sources: describeMarketSources(settings.sources) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(message.includes('is not a configured source') ? 404 : 400).send({ status: 'error', error: message });
      }
    });

    app.delete(`${prefix}/plugins/market/sources`, async (req, reply) => {
      const target = (req.query as { target?: string }).target ?? '';
      if (!target.trim()) return reply.code(400).send({ status: 'error', error: 'query.target is required' });
      const { removeMarketSource, describeMarketSources, pruneSourceIndexForRemovedSource } = await import(
        '../plugins/market.js'
      );
      const settings = removeMarketSource(target);
      // A removed row has no verdict to keep — and a later re-add must not
      // inherit the deleted credential's answer.
      const { forgetSourceOutcome } = await import('../plugins/source-index.js');
      forgetSourceOutcome(target);
      // And no card should outlive it either: an entry only this row's scope
      // could reach is backed by nothing once the row is gone. Remaining
      // sources keep their own cards.
      pruneSourceIndexForRemovedSource(settings.sources);
      return { status: 'ok', egress: settings.egress, sources: describeMarketSources(settings.sources) };
    });

    // The SOURCE half of the market (ADR-0037 §9): the index a scan produced.
    // It is a SECOND registry the market merges with the committed one, never a
    // replacement — the committed rows are official, these are "found by source".
    app.get(`${prefix}/plugins/market/source-index`, async () => {
      const { sourceIndexState, readSourceIndex } = await import('../plugins/source-index.js');
      const state = sourceIndexState();
      // The rows the index contributes, so the console can show what was found
      // without a second round trip through the whole market.
      const index = readSourceIndex();
      return {
        status: 'ok',
        ...state,
        entries: (index?.entries ?? []).filter((entry) => entry.ok),
      };
    });

    // Build (or REBUILD) the index from the configured SOURCES. One listing plus
    // one manifest read per candidate — expensive by construction, so this is an
    // explicit operator verb and never runs on a page load.
    app.post(`${prefix}/plugins/market/source-index/refresh`, async (_req: unknown, reply: any) => {
      const { discoverFromSources } = await import('../plugins/market.js');
      const result = await discoverFromSources();
      // A refused run carries its per-source outcomes too: "no source could be
      // read" is one sentence, but WHICH row is broken and why is the only thing
      // the operator can act on.
      if (result.error) {
        return reply
          .code(422)
          .send({ status: 'error', error: result.error, sources: result.perSource ?? [] });
      }
      const { sourceIndexState } = await import('../plugins/source-index.js');
      return { status: 'ok', ...sourceIndexState(), entries: (result.index?.entries ?? []).filter((entry) => entry.ok) };
    });

    // The market's own setting (`<ocrHome>/plugins/market.json`, ADR-0037): the
    // egress a market read and install take. Deliberately NOT `config.yaml` — the
    // config schema is versioned and frozen (ADR-0016) and this is one enum
    // owned entirely by the market, so a schema migration would be pure cost.
    //
    // `sources` answers MASKED (ADR-0037 §8): the stored shape carries the token
    // value, and a setting-read is not a reason for a secret to reach the console.
    app.get(`${prefix}/plugins/market/settings`, async () => {
      const {
        readMarketSettings,
        marketSettingsPath,
        describeMarketSources,
        registrySyncState,
        registryFilePath,
        OFFICIAL_REGISTRY_URL,
      } = await import('../plugins/market.js');
      const settings = readMarketSettings();
      return {
        status: 'ok',
        egress: settings.egress,
        sources: describeMarketSources(settings.sources),
        // The URL is a CONSTANT, not a setting: the console shows it so the
        // operator can see what is being fetched, and never accepts a value.
        officialRegistryUrl: OFFICIAL_REGISTRY_URL,
        registrySyncEnabled: settings.registrySync,
        registryFile: registryFilePath(),
        registrySync: registrySyncState(),
        path: marketSettingsPath(),
      };
    });

    app.put(`${prefix}/plugins/market/settings`, async (req, reply) => {
      const body = (req.body ?? {}) as {
        egress?: unknown;
        discoveryOrgs?: unknown;
        sources?: unknown;
        registrySync?: unknown;
      };
      if (body.egress !== undefined && body.egress !== 'direct' && body.egress !== 'proxy') {
        return reply.code(400).send({ status: 'error', error: "body.egress must be 'direct' or 'proxy'" });
      }
      if (body.discoveryOrgs !== undefined && !Array.isArray(body.discoveryOrgs)) {
        return reply.code(400).send({ status: 'error', error: 'body.discoveryOrgs must be an array of org names' });
      }
      // A switch. A non-boolean is REFUSED rather than coerced: silently reading
      // `"false"` as truthy would leave the pull on when the operator turned it
      // off, which is the one direction that costs them privacy instead of bytes.
      if (body.registrySync !== undefined && typeof body.registrySync !== 'boolean') {
        return reply.code(400).send({ status: 'error', error: 'body.registrySync must be a boolean' });
      }
      // `sources` is READ here and written through `/market/sources` — add,
      // PATCH and DELETE. Accepting a whole list on this route would make a
      // malformed row vanish silently (`normalizeSourceRow` drops what it cannot
      // read), which is the opposite of the org check right below.
      if (body.sources !== undefined) {
        return reply
          .code(400)
          .send({ status: 'error', error: 'body.sources is not writable here — use POST/PATCH/DELETE /plugins/market/sources' });
      }
      const {
        writeMarketSettings,
        marketSettingsPath,
        normalizeOrgName,
        describeMarketSources,
        syncRemoteRegistry,
        startRegistrySyncScheduler,
        registrySyncState,
        registryFilePath,
        OFFICIAL_REGISTRY_URL,
      } = await import('../plugins/market.js');
      // Refuse an unusable org HERE rather than silently dropping it: the org
      // name is joined into an API URL, and a typo that vanished would make the
      // scan quietly cover something else than the operator asked for.
      if (Array.isArray(body.discoveryOrgs)) {
        const bad = body.discoveryOrgs.filter((org) => normalizeOrgName(org) === undefined);
        if (bad.length > 0) {
          return reply.code(400).send({ status: 'error', error: `not a GitHub org name: ${bad.join(', ')}` });
        }
      }
      const saved = writeMarketSettings(body);
      // Enable/disable the background pull to match what was just stored. Turning it
      // ON pulls once immediately — the operator asked for the list, so they
      // should see it without waiting for the next tick or reopening the page.
      startRegistrySyncScheduler().reconcile();
      if (saved.registrySync) await syncRemoteRegistry({ force: true });
      // Same mask rule as the GET: a setting write answers what is stored, and
      // what is stored carries the token value.
      return {
        status: 'ok',
        egress: saved.egress,
        sources: describeMarketSources(saved.sources),
        officialRegistryUrl: OFFICIAL_REGISTRY_URL,
        registrySyncEnabled: saved.registrySync,
        registryFile: registryFilePath(),
        registrySync: registrySyncState(),
        path: marketSettingsPath(),
      };
    });

    // Card logos: cached bytes from the market's own disk cache. Same lockdown
    // as the installed-plugin logo route — an operator-installed package's asset
    // is untrusted content, and so is a repository's.
    app.get(`${prefix}/plugins/market/logo`, async (req, reply) => {
      const key = (req.query as { key?: string }).key;
      if (!key) return reply.code(400).send({ status: 'error', error: 'key is required' });
      const { cachedLogoForKey } = await import('../plugins/market.js');
      const logo = cachedLogoForKey(key);
      if (!logo) return reply.code(404).send({ status: 'error', error: 'no cached logo' });
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Security-Policy', "default-src 'none'");
      reply.header('Cache-Control', 'public, max-age=86400');
      return reply.type(logo.mime).send(logo.bytes);
    });

    // Install from the market. Body: `{ repo }` — the repository the card names.
    // The download is the backend's (the gateway may hold the egress proxy and
    // the token), and the bytes land only after the zip's manifest id is
    // verified against the row that was shown, so a swapped asset cannot become
    // a different install.
    app.post(`${prefix}/plugins/market/install`, async (req, reply) => {
      const body = (req.body ?? {}) as { repo?: unknown; ref?: unknown };
      const repo = typeof body.repo === 'string' ? body.repo : '';
      if (!repo) return reply.code(400).send({ status: 'error', error: 'body.repo is required (owner/repo)' });
      const ref = typeof body.ref === 'string' && body.ref.trim() ? body.ref.trim() : undefined;
      const { installFromMarket } = await import('../plugins/market-install.js');
      const outcome = await installFromMarket(repo, ref ? { ref } : {}, registry);
      return reply.code(outcome.statusCode).send(outcome.body);
    });

    // ONE plugin's upgrade: resolve the row that describes it (provenance first,
    // then manifest id), and install that row through the same market path.
    // `?ref=` pins a `code` rebuild to a tag, which also makes a DOWNGRADE an
    // explicit, operator-stated choice.
    app.post(`${prefix}/plugins/:id/upgrade`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const { ref } = req.query as { ref?: string };
      const { installFromMarket } = await import('../plugins/market-install.js');
      const { loadMarket, readPluginSources } = await import('../plugins/market.js');
      const { rowForInstalled } = await import('../plugins/market-updates.js');
      const { listInstalledPlugins } = await import('../plugins/host.js');
      const view = listInstalledPlugins().find((plugin) => plugin.id === id);
      if (!view) return reply.code(404).send({ status: 'error', error: `plugin '${id}' is not installed` });
      // The ledger is the only evidence of WHERE an install came from, so it
      // wins — and it needs no market read. A package installed by HAND (an
      // uploaded zip carries no provenance) falls back to the manifest id, the
      // same two-fact identity the updates monitor uses; without the fallback
      // the page offers an upgrade this verb could never run.
      const sources = readPluginSources();
      let repo: string | undefined = sources[id]?.repo;
      if (!repo) {
        const { rows } = await loadMarket();
        repo = rowForInstalled(view, rows, sources)?.repo;
      }
      if (!repo) {
        return reply
          .code(422)
          .send({ status: 'error', error: `plugin '${id}' matches no repository in the market — nothing to upgrade from` });
      }
      // A pinned rebuild of the SAME or an OLDER version is a deliberate choice;
      // an unpinned upgrade moves to the repository's tip (the version gate
      // stays on, so it can only move forward).
      const outcome = await installFromMarket(
        repo,
        ref ? { ref, allowDowngrade: true } : { upgrade: true },
        registry
      );
      return reply.code(outcome.statusCode).send(outcome.body);
    });

    // Upgrade EVERY plugin whose registry row is newer. Sequential on purpose:
    // one reload/pool refresh per package, so a failure in the middle leaves
    // exactly the packages before it upgraded and names the one that failed.
    app.post(`${prefix}/plugins/upgrades/run`, async () => {
      const { checkPluginUpdates } = await import('../plugins/market-updates.js');
      const { installFromMarket } = await import('../plugins/market-install.js');
      const { listInstalledPlugins } = await import('../plugins/host.js');
      const before = await checkPluginUpdates({ refresh: true });
      const results: Array<{ id: string; ok: boolean; from: string; to: string; error?: string }> = [];
      for (const update of before.updates) {
        // `upgrade: true` for an unpinned run: a `code` entry moves to the
        // repository's tip rather than rebuilding the pin the card describes.
        const outcome = await installFromMarket(
          update.repo,
          update.ref ? { ref: update.ref } : { upgrade: true },
          registry
        );
        const body = outcome.body as { id?: string; version?: string; error?: string };
        results.push({
          id: update.id,
          ok: outcome.statusCode === 200,
          from: update.installedVersion,
          to: body.version ?? update.availableVersion,
          ...(outcome.statusCode === 200 ? {} : { error: body.error ?? `HTTP ${outcome.statusCode}` }),
        });
      }
      return { status: 'ok', results, plugins: listInstalledPlugins() };
    });
    // Per-credential credential writes (reorder / rename / disconnect).
    // Decision 8 double-confirm lives in the console UI; these honor the call.
    app.post(`${prefix}/providers/:id/credentials/reorder`, withPoolSync(registry, ocHandlers.credentialReorder));
    app.post(`${prefix}/providers/:id/credentials/:credentialId/weight`, withPoolSync(registry, ocHandlers.credentialSetWeight));
    // Operator takedown (OCR credential state, NOT the credential store — survives
    // cooldown/reconnect/Push and is lifted only here).
    app.post(`${prefix}/providers/:id/credentials/:credentialId/disable`, withPoolSync(registry, ocHandlers.credentialDisable));
    app.post(`${prefix}/providers/:id/credentials/:credentialId/enable`, withPoolSync(registry, ocHandlers.credentialEnable));
    app.patch(`${prefix}/providers/:id/credentials/:credentialId`, withPoolSync(registry, ocHandlers.credentialRename));
    app.delete(`${prefix}/providers/:id/credentials/:credentialId`, withPoolSync(registry, ocHandlers.credentialDisconnect));
    // password-gated raw-key export (controlled exception).
    app.post(`${prefix}/providers/:id/credentials/:credentialId/reveal`, ocHandlers.credentialReveal);
  }

  // 8b. Catalog logo proxy — remote provider logos served from the local disk
  //     cache (backend/src/opencode/catalog/logos.ts) so page loads don't break
  //     icons when models.dev / openrouter.ai are unreachable.
  const handleCatalogLogo = async (req: any, reply: any) => {
    const { getLogoCached } = await import('../opencode/catalog/logos.js');
    const url = (req.query as { url?: string }).url;
    const logo = await getLogoCached(url);
    if (!logo) return reply.status(404).send();
    return reply.header('Cache-Control', 'public, max-age=604800').type(logo.contentType).send(logo.body);
  };
  app.get('/api/admin/catalog/logo', handleCatalogLogo);

  // 9. Client API Keys Management (for external client access)
  // List is always masked — plaintext leaves only via the reveal endpoint
  // (Playground / copy flows). Defense in depth on top of the CORS tighten.
  const handleListApiKeys = async () => {
    return { status: 'ok', keys: listApiKeys(true) };
  };
  app.get('/api/admin/api-keys', handleListApiKeys);

  const handleRevealApiKey = async (req: any, reply: any) => {
    const { id } = req.params as { id: string };
    const key = listApiKeys(false).find((k) => k.id === id);
    if (!key) return reply.status(404).send({ success: false, error: `API key '${id}' not found` });
    reply.header('Cache-Control', 'no-store');
    return { status: 'ok', id: key.id, key: key.key };
  };
  app.post('/api/admin/api-keys/:id/reveal', handleRevealApiKey);

  const handleCreateApiKey = async (req: any, reply: any) => {
    const body = req.body as { name: string; key?: string; expiresAt?: string; description?: string; modelAccess?: unknown; limits?: unknown };
    if (!body?.name) {
      return reply.status(400).send({ success: false, message: 'API Key name is required' });
    }
    const access = validateModelAccess(body.modelAccess);
    if (access.error) {
      return reply.status(400).send({ success: false, error: access.error });
    }
    const limits = validateRateLimitRules(body.limits);
    if (limits.error) {
      return reply.status(400).send({ success: false, error: limits.error });
    }
    const result = createApiKey({ ...body, modelAccess: access.value, limits: limits.value });
    if (!result.success) return reply.status(400).send(result);
    return result;
  };
  app.post('/api/admin/api-keys', handleCreateApiKey);

  const handleUpdateApiKey = async (req: any, reply: any) => {
    const { id } = req.params as { id: string };
    const body = req.body as { name?: string; enabled?: boolean; expiresAt?: string; description?: string; modelAccess?: unknown; limits?: unknown };
    const access = validateModelAccess(body?.modelAccess);
    if (access.error) {
      return reply.status(400).send({ success: false, error: access.error });
    }
    const limits = validateRateLimitRules(body?.limits);
    if (limits.error) {
      return reply.status(400).send({ success: false, error: limits.error });
    }
    const result = updateApiKey(id, {
      ...body,
      modelAccess: body?.modelAccess === null ? null : access.value,
      limits: body?.limits === null ? null : limits.value,
    });
    if (!result.success) return reply.status(400).send(result);
    return result;
  };
  app.put('/api/admin/api-keys/:id', handleUpdateApiKey);

  const handleDeleteApiKey = async (req: any, reply: any) => {
    const { id } = req.params as { id: string };
    const result = deleteApiKey(id);
    if (!result.success) return reply.status(400).send(result);
    return result;
  };
  app.delete('/api/admin/api-keys/:id', handleDeleteApiKey);

  // 9a. Credential rate-limit overlay (config `credentials:` section) — CONFIG-side
  // governance: the credential itself lives in the CredentialStore and is not
  // touched here, so NO store capability gates this write. The body mirrors
  // the raw-YAML shape one entry at a time; validateRateLimitRules is the
  // shared grammar, so a console-saved rule and a hand-edited rule compile
  // identically. saveConfig hot-reloads the limiter (config/index.ts sync).
  const CREDENTIAL_PREFIX_PATTERN = /^[0-9a-f]{4,64}$/i;
  const handleSetCredentialLimits = async (req: any, reply: any) => {
    const body = req.body as { provider?: unknown; keyHashPrefix?: unknown; limits?: unknown };
    const provider = typeof body?.provider === 'string' ? body.provider.trim() : '';
    const prefix = typeof body?.keyHashPrefix === 'string' ? body.keyHashPrefix.trim().toLowerCase() : '';
    if (!provider) {
      return reply.status(400).send({ success: false, error: 'provider is required' });
    }
    if (!CREDENTIAL_PREFIX_PATTERN.test(prefix)) {
      return reply.status(400).send({ success: false, error: 'keyHashPrefix must be a 4-64 char hex string' });
    }
    if (body?.limits === undefined) {
      return reply.status(400).send({ success: false, error: 'limits is required (array of rules, or null to clear)' });
    }
    if (body?.limits !== null && !Array.isArray(body.limits)) {
      return reply.status(400).send({ success: false, error: 'limits must be an array (or null to clear)' });
    }
    const checked = validateRateLimitRules(body?.limits);
    if (checked.error) {
      return reply.status(400).send({ success: false, error: checked.error });
    }
    // Disk is the freshest truth for the overlay — reading it here keeps the
    // read-modify-write immune to any same-tick writer (the runtime ref is now
    // also synced by syncRuntimeAuthView, but the file is the authoritative
    // merge base either way).
    const cfg = loadConfig();
    const credentials: Record<string, CredentialLimitConfig[]> = structuredClone(cfg.credentials ?? {});
    const list = credentials[provider] ?? [];
    const idx = list.findIndex((e) => (e.keyHashPrefix ?? '').toLowerCase() === prefix);
    const rules = checked.value ?? [];
    if (rules.length === 0) {
      if (idx >= 0) list.splice(idx, 1);
    } else if (idx >= 0) {
      list[idx] = { keyHashPrefix: prefix, limits: rules };
    } else {
      list.push({ keyHashPrefix: prefix, limits: rules });
    }
    if (list.length > 0) credentials[provider] = list;
    else delete credentials[provider];
    const result = saveConfig({ credentials: Object.keys(credentials).length > 0 ? credentials : undefined });
    if (!result.success) {
      return reply.status(400).send({ success: false, error: result.error || 'Failed to persist credential limits' });
    }
    // Live windows for the addressed subject. Constraints whose
    // (windowMs,countable) survived the reload keep their accumulated sums;
    // newly active or reshaped constraints start empty — the response reflects
    // exactly what the reloaded engine enforces.
    const subject = credentialSubject(provider, prefix);
    const windows = getRateLimiter()
      .snapshot()
      .filter((w) => w.subject === subject || w.subject.startsWith(`${subject}#`));
    return { status: 'ok', success: true, limits: rules.length > 0 ? rules : undefined, windows };
  };
  app.put('/api/admin/credentials/limits', handleSetCredentialLimits);

  // 9b. Effective model view for ONE key — what this key can actually see &
  //     use right now (mirrors the /v1/models policy filter + the execution
  //     pool gate). Read-only: no key material in the response. Each row is
  //     tagged with `kind` (same vocabulary as /api/admin/gateway-models:
  //     auto/tier/combo/model/variant) so the console can badge the
  //     addressable-id namespace a row belongs to.
  const handleGetKeyModels = async (req: any, reply: any) => {
    const { id } = req.params as { id: string };
    const view = buildKeyModelsView(id, registry);
    if (view.status === 'error') {
      return reply.status(404).send(view);
    }
    return view;
  };
  app.get('/api/admin/api-keys/:id/models', handleGetKeyModels);

  // 9c. Full gateway catalog for CONSOLE-internal consumers (model pickers).
  //     /v1/models now requires a key like every other surface; the trusted
  //     console UI reads the unfiltered catalog here instead.
  const handleGatewayModels = async () => {
    // `kind` tags the addressable-id namespace (virtual auto* / combo /
    // registered model / variant) so console pickers can badge each row —
    // owned_by alone cannot distinguish them (auto* and combos share
    // 'omnicell-router'; variants share their base model's provider).
    // `tiers` is the model's FULL membership set (pools are a per-tier
    // projection — a model may belong to several tiers, or none): no single
    // fixed tier is reported for any row.
    //
    // `name` is the def's human label (ADR-0010: `<ocrHome>/providers.json` is
    // the single def truth), reported VERBATIM — including the id-derived
    // fallback `catalogModelToDef` writes for a bare /v1/models row. Deciding
    // whether a name says anything the id does not belongs to the ONE display
    // rule in the console (`lib/model-options.ts` `modelOption`), not to every
    // read path. It is display metadata only: never addressable, never matched
    // by the request `model` field.
    const { readProviderDefsFile } = await import('../opencode/provider-defs.js');
    const defNodes = readProviderDefsFile()?.providers ?? {};
    const defName = (id: string, provider: string): string | undefined => {
      const models = (defNodes as Record<string, any>)[provider]?.models;
      if (!models || typeof models !== 'object') return undefined;
      // Registered ids are `${provider}/${mid}` and `mid` is the defs key
      // (model ids may themselves contain '/', so strip the provider prefix
      // rather than taking the last segment).
      const mid = id.startsWith(`${provider}/`) ? id.slice(provider.length + 1) : id;
      const raw = models[mid]?.name;
      return typeof raw === 'string' ? raw : undefined;
    };
    const registeredModels = registry.getAllModels();
    let comboHints: ReturnType<typeof resolveComboHints> = new Map();
    try {
      comboHints = resolveComboHints(
        registeredModels.map((m) => ({ id: m.id, provider: m.provider, name: defName(m.id, m.provider) })),
        await catalogRepository.list(),
      );
    } catch {
      // Catalog coverage is optional display metadata. A missing/broken source
      // must never take the model pickers down; grouping falls back to name/id.
    }
    const withName = <T extends { id: string; owned_by: string }>(row: T): T & { name?: string } => {
      const name = defName(row.id, row.owned_by);
      return name !== undefined ? { ...row, name } : row;
    };
    const models = [
      ...['auto', 'lite', 'plus', 'pro', 'ultra'].map((id) => ({
        id,
        // `auto` keeps its own kind (true auto-routing, cross-tier ratchet);
        // the four bare tier aliases are pinned-tier entries, tagged 'tier'.
        kind: (id === 'auto' ? 'auto' : 'tier') as 'auto' | 'tier',
        owned_by: 'omnicell-router',
        tiers: [] as string[],
      })),
      // Order mirrors /v1/models: auto* → combos → registered → variants, so
      // console pickers surface the short virtual ids before the long physical
      // list.
      ...registry.getCombos().map((c) => ({
        id: c.id,
        kind: 'combo' as const,
        owned_by: 'omnicell-router',
        tiers: [] as string[],
        // Resolved member count (disabled/unregistered members dropped) —
        // console pickers show it as the combo row's meta.
        members: registry.resolveCombo(c.id).length,
      })),
      ...registeredModels.map((m) => {
        const hint = comboHints.get(m.id);
        return withName({
          id: m.id,
          kind: 'model' as const,
          owned_by: m.provider,
          tiers: registry.tiersOf(m) as string[],
          // Declared thinking levels (ADR-0003 vocabulary). Console pickers that
          // write a level into a config field (tier effort maps, variant pins)
          // offer ONLY these — anything else would be clamped right back by
          // matchEffortToSupport. `[]` is a REAL answer ("no explicit level
          // control", e.g. a toggle-only model), never "unknown".
          efforts: modelSupportsEfforts(m.supportedReasoningEfforts, m.supportsReasoningEffort, m.reasoningDisableable) ?? [],
          // Resolved upstream wire (model-level npm beats provider npm, see
          // providers/wire.ts). Console pickers MUST read it from here instead of
          // re-deriving it from the provider's npm string — `systemone` marks a
          // decision-wire model, which no chat surface can address (ADR-0008 §7).
          ...(m.wire ? { wire: m.wire } : {}),
          // Combo auto-create naming/alias hint from the OCR catalog's
          // opencode-go record. Display metadata only; never addressable.
          ...(hint ? { comboHint: hint } : {}),
        });
      }),
      ...registry.getVariantExposures().map(({ id, base }) => {
        // A variant IS its base model with a pinned effort, so it carries the
        // base def's label; the id on the picker's second line names the pin.
        const name = defName(base.id, base.provider);
        return {
          id,
          kind: 'variant' as const,
          owned_by: base.provider,
          tiers: registry.tiersOf(base) as string[],
          ...(name !== undefined ? { name } : {}),
          // A variant is served by its base model's upstream → same wire.
          ...(base.wire ? { wire: base.wire } : {}),
        };
      }),
    ];
    return { status: 'ok', models };
  };
  app.get('/api/admin/gateway-models', handleGatewayModels);

  // 10. Remote restart trigger from UI — spawn a detached restart SUPERVISOR
  //     first, then exit. The supervisor waits for this process to die (and
  //     force-kills it if stuck), spawns the replacement gateway, verifies
  //     `/health` (retrying a crashed child), and records the verdict in
  //     ocr.restart.json. Without the spawn we would just stop and nothing
  //     would bring the gateway back (there is no resident supervisor).
  // One handover at a time: this process exits shortly after acknowledging
  // (500 ms, then at most a 2 s recovery-log flush), so a second POST inside
  // that window would spawn a SECOND supervisor and two replacements would
  // race for the listen port. Idempotent answer instead.
  let restartInFlight = false;
  const handleRestart = async () => {
    if (restartInFlight) {
      return { status: 'restarting', message: 'Gateway restart is already in progress' };
    }
    restartInFlight = true;
    try {
      const { spawnDetachedRestartChild } = await import('../cli/daemon.js');
      const cfg = loadConfig();
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : cfg.port;
      const spawned = spawnDetachedRestartChild({ port, host: cfg.host });
      if (!spawned) {
        restartInFlight = false;
        // Fault-tolerance: NEVER stop the gateway without a replacement — keep
        // serving and surface the failure to the UI instead of exiting.
        return {
          status: 'failed',
          message: 'Could not spawn a replacement process — gateway keeps running. Restart it manually when convenient.',
        };
      }
      setTimeout(() => {
        let guard: ReturnType<typeof setTimeout> | undefined;
        void Promise.race([
          Promise.allSettled([
            flushResponsesRecoveryLog(),
            orchestrator.getNativeChainStore().close(),
            orchestrator.getSnapshotStore().flush(),
          ]),
          new Promise<void>((resolve) => { guard = setTimeout(resolve, 2_000); }),
        ]).finally(() => {
          if (guard) clearTimeout(guard);
          process.exit(0);
        });
      }, 500);
      return { status: 'restarting', message: 'Gateway restart signal acknowledged — the detached supervisor is booting the replacement' };
    } catch (err) {
      // Un-stick the guard: a thrown spawn/config error must not make every
      // later restart answer "already in progress" forever.
      restartInFlight = false;
      return { status: 'failed', message: `Restart failed: ${(err as Error).message}` };
    }
  };
  app.post('/api/admin/restart', handleRestart);

  // 11. Process-log tail viewer — reads ~/.omnicell-router/ocr.log (only
  //     written when the gateway runs under `ocr start`; a manual `bun
  //     backend/src/index.ts` writes to its own console instead).
  //     Reads at most 1 MiB from the tail so huge files never blow up memory.
  const handleGetLogs = async (req: any) => {
    const { getLogFilePath } = await import('../cli/paths.js');
    const query = req.query as { tail?: string; level?: string; q?: string };
    const tail = Math.min(Math.max(parseInt(query.tail || '500', 10) || 500, 1), 5000);
    const minLevel = parseLogLevelParam(query.level);
    const needle = (query.q || '').toLowerCase();

    const file = getLogFilePath();
    if (!fs.existsSync(file)) {
      return { status: 'ok', file, exists: false, size: 0, mtimeMs: 0, lines: [] };
    }

    const stat = fs.statSync(file);
    const readSize = Math.min(stat.size, 1024 * 1024);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      const text = buf.toString('utf8');
      const allLines = text.split(/\r?\n/);
      // Drop the first (likely partial) line when we sliced mid-line.
      if (readSize < stat.size && allLines.length > 0) allLines.shift();

      const parsed: ParsedLogLine[] = [];
      for (const rawLine of allLines) {
        // Strip NUL: after logs/clear, a Windows stale-offset writer leaves a
        // sparse zero region between file start and its next write position.
        const raw = rawLine.replace(/\0/g, '');
        if (!raw.trim()) continue;
        const entry = parseLogLine(raw);
        // Level filter only applies to parsed pino lines; banner text is
        // always kept so startup output never silently disappears.
        if (minLevel > 0 && entry.levelNum !== undefined && entry.levelNum < minLevel) continue;
        if (needle && !raw.toLowerCase().includes(needle)) continue;
        parsed.push(entry);
      }
      const lines = parsed.slice(-tail);
      return { status: 'ok', file, exists: true, size: stat.size, mtimeMs: stat.mtimeMs, lines };
    } finally {
      fs.closeSync(fd);
    }
  };
  app.get('/api/admin/logs', handleGetLogs);

  // Clear the process log: back up the current file, then truncate it in
  // place. Truncate (not delete/rename) is deliberate — on POSIX the daemon's
  // O_APPEND fd keeps writing to the same inode, and on Windows the sparse
  // NUL hole left behind the stale writer offset is filtered by the viewer.
  const handleClearLogs = async () => {
    const { getLogFilePath } = await import('../cli/paths.js');
    const file = getLogFilePath();
    if (!fs.existsSync(file)) {
      return { status: 'ok', cleared: false, exists: false, size: 0, backup: null };
    }
    const sizeBefore = fs.statSync(file).size;
    let backup: string | null = null;
    let warning: string | undefined;
    try {
      // Timestamped sibling copy (local time, lexicographic = chronological),
      // mirroring the `ocr.log.1..N` archive convention used at daemon start.
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
      fs.copyFileSync(file, `${file}.clear-${stamp}.bak`);
      // Keep at most 3 clear-backups; prune the oldest by name order.
      const dir = path.dirname(file);
      const base = path.basename(file);
      const clears = fs
        .readdirSync(dir)
        .filter((n) => n.startsWith(`${base}.clear-`) && n.endsWith('.bak'))
        .sort();
      for (const stale of clears.slice(0, Math.max(0, clears.length - 3))) {
        try {
          fs.unlinkSync(path.join(dir, stale));
        } catch {
          // best-effort prune
        }
      }
      backup = clears.length ? path.join(dir, clears[clears.length - 1]) : null;
    } catch (err: any) {
      // A sharing violation (live Windows writer) or permission error must not
      // block the clear itself — the user asked for a clean log, not a backup.
      warning = `backup failed (${err?.code || err?.message || 'unknown'}); log truncated without backup`;
    }
    fs.truncateSync(file, 0);
    return { status: 'ok', cleared: true, exists: true, size: 0, sizeBefore, backup, warning };
  };
  app.post('/api/admin/logs/clear', handleClearLogs);

  /* ---------------------------------------------------------------------- *
   * 12. Headroom sidecar lifecycle (probe → adopt, else detached-spawn).
   * The gateway only ever kills a sidecar pid it recorded itself
   * (<home>/headroom.pid); a manually started instance is adopted for
   * compression but refused on stop with an honest message. Endpoints sit
   * under /api/admin/* (auth preHandler surface) like every admin route.
   * ---------------------------------------------------------------------- */
  const headroomSidecarCfg = () => (getRuntimeConfigRef() || loadConfig()).compression?.headroom;

  app.get('/api/admin/headroom/sidecar', async () => {
    return getHeadroomSidecarStatus({ url: headroomSidecarCfg()?.url });
  });

  app.post('/api/admin/headroom/sidecar/start', async () => {
    const hr = headroomSidecarCfg();
    if (!hr?.enabled) {
      return { status: 'error', ok: false, reused: false, pid: null, version: null, code: 'disabled', error: 'compression.headroom.enabled is false — enable headroom compression first' };
    }
    const r = await startHeadroomSidecar({ url: hr.url });
    return { status: r.ok ? 'ok' : 'error', ...r };
  });

  app.post('/api/admin/headroom/sidecar/stop', async () => {
    const r = await stopHeadroomSidecar({ url: headroomSidecarCfg()?.url });
    return { status: r.ok ? 'ok' : 'error', ...r };
  });

  registerMihomoRoutes(app);

  // Local inference engines: catalog, dependency probe,
  // streaming install, uninstall. Under /api/admin/* → covered by webAuth.
  registerLocalModelRoutes(app);

  // Neutral integration credentials (GitHub token) — a cross-subsystem API
  // secret owned by an integration module, NOT by local-model settings.
  registerIntegrationRoutes(app);

  /* ---------------------------------------------------------------------- *
   * 12b. Request-capture archive browser (CaptureRecorder; opt-in audit log)
   * Bodies may contain sensitive data — these endpoints sit under /api/admin/*
   * which the auth preHandler whitelists, exactly like /api/admin/logs.
   * ---------------------------------------------------------------------- */
  const captureRecorder = orchestrator.getCaptureRecorder();
  const CAPTURE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  const handleCaptureStatus = async () => captureRecorder.getStatus();
  app.get('/api/admin/capture/status', handleCaptureStatus);

  const handleCaptureDates = async () => ({ status: 'ok', dates: captureRecorder.listDates() });
  app.get('/api/admin/capture/dates', handleCaptureDates);

  // Locate a session's archive(s) across all dates by raw session id.
  // Query param (not path segment) — client-supplied ids may contain "/", '"'
  // or even be whole JSON blobs; encodeURIComponent round-trips them safely.
  app.get('/api/admin/capture/find-session', async (req: any, reply: any) => {
    const id = String((req.query as any)?.id || '').trim();
    if (!id) {
      return reply.status(400).send({ status: 'error', message: 'query param "id" (session id) is required' });
    }
    return { status: 'ok', matches: captureRecorder.findBySession(id) };
  });

  app.get('/api/admin/capture/:date/sessions', async (req: any, reply: any) => {
    const { date } = req.params as { date: string };
    if (!CAPTURE_DATE_RE.test(date)) {
      return reply.status(400).send({ status: 'error', message: 'date must be YYYY-MM-DD' });
    }
    // Optional per-application retrieval: `?apiKey=<id or name>` keeps only
    // sessions whose events carry that client API-key identity (exact id
    // match, case-insensitive substring on name — see listSessions).
    // Duplicated params (?apiKey=a&apiKey=b) parse to an array — take the
    // first value rather than silently dropping the filter.
    const rawApiKey = (req.query as any)?.apiKey;
    const apiKey = typeof rawApiKey === 'string'
      ? rawApiKey
      : Array.isArray(rawApiKey) && typeof rawApiKey[0] === 'string'
        ? rawApiKey[0]
        : '';
    // listSessionsWithSpans adds `spanDates` (newest-first, >1 only) — the
    // console's cross-midnight continuation badge data.
    return { status: 'ok', date, sessions: captureRecorder.listSessionsWithSpans(date, apiKey.trim() || undefined) };
  });

  app.get('/api/admin/capture/:date/:file', async (req: any, reply: any) => {
    const { date, file } = req.params as { date: string; file: string };
    if (!CAPTURE_DATE_RE.test(date)) {
      return reply.status(400).send({ status: 'error', message: 'date must be YYYY-MM-DD' });
    }
    // Raw export: verbatim JSONL download, no record parsing/cap.
    // `exclude` (comma-separated, whitelisted body fields) strips those fields
    // per turn — metadata (ts/status/model/routing/usage) always survives.
    if ((req.query as any)?.format === 'raw') {
      // The set of body fields the export endpoint accepts for strip. Wider
      // than the legacy turn schema (upstreamResponse / inboundHttp / etc.)
      // — covers everything the new HTTP exchange event stream writes too.
      const RAW_EXCLUDE_FIELDS = new Set([
        'request',
        'upstreamRequest',
        'upstreamResponse',
        'upstreamHttp',
        'inboundHttp',
        'outboundHttp',
        'response',
        'upstreamError',
      ]);
      const exclude = String((req.query as any)?.exclude || '')
        .split(',')
        .map(f => f.trim())
        .filter(f => RAW_EXCLUDE_FIELDS.has(f));
      const content = captureRecorder.readRawArchive(date, file, exclude.length ? exclude : undefined);
      if (content === null) {
        return reply.status(404).send({ status: 'error', message: 'Capture archive not found' });
      }
      reply.header('Content-Type', 'application/x-ndjson; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="capture-${date}-${file}"`);
      return reply.send(content);
    }
    const limit = Math.min(Math.max(parseInt((req.query as any)?.limit || '200', 10) || 200, 1), 2000);
    const result = captureRecorder.readRecords(date, file, limit);
    if (result.totalLines === 0 && !captureRecorder.listSessions(date).some(s => s.file === file)) {
      return reply.status(404).send({ status: 'error', message: 'Capture archive not found' });
    }
    return { status: 'ok', date, file, ...result };
  });

  /**
   * Read the HTTP exchange events written by the capture pipeline and
   * project them into REQUESTS. Every event carries its `requestId`,
   * `exchangeId` and write-time turn identity; the recorder groups all
   * exchanges of one request into `requests[].exchanges[]`.
   */
  app.get('/api/admin/capture/:date/:file/events', async (req: any, reply: any) => {
    const { date, file } = req.params as { date: string; file: string };
    if (!CAPTURE_DATE_RE.test(date)) {
      return reply.status(400).send({ status: 'error', message: 'date must be YYYY-MM-DD' });
    }
    // `limit` is REQUESTS per page (every exchange of a request always
    // travels with it), so the pager counts the same unit as the header.
    // 50 requests is the console default.
    const limit = Math.min(Math.max(parseInt((req.query as any)?.limit || '50', 10) || 50, 1), 500);
    // Metadata-first console reads: bodies=none strips the wire bodies (KB
    // payload, instant paint); full bodies come back per request via
    // /request or a bodies=full re-read. bodies=chat keeps prompt-start
    // request bodies + response bodies only — the replay's bounded footprint.
    const bodiesParam = (req.query as any)?.bodies;
    const bodies = bodiesParam === 'none' ? 'none' : bodiesParam === 'chat' ? 'chat' : 'full';
    // stitched=1: merge the session's fragments from every date dir (a
    // conversation that crossed midnight — or whose session id churned) into
    // one chronological timeline. Response carries the per-fragment breakdown.
    const stitched = (req.query as any)?.stitched === '1';
    // page=1 is the NEWEST window page; older pages count up from there.
    // Pages are REQUEST pages (a page never splits a request's events),
    // bounded by the read window — older history is export-only.
    const page = Math.min(Math.max(parseInt((req.query as any)?.page || '1', 10) || 1, 1), 100000);
    const result = stitched
      ? await captureRecorder.readEventsStitched(date, file, limit, bodies, page)
      : await captureRecorder.readEvents(date, file, limit, bodies, page);
    if (result.totalLines === 0 && !captureRecorder.listSessions(date).some(s => s.file === file)) {
      return reply.status(404).send({ status: 'error', message: 'Capture archive not found' });
    }
    return { status: 'ok', date, file, ...result };
  });

  /**
   * EXACT whole-archive summary: the request count and the WRITE-TIME TURN
   * INDEX (one entry per `turnIndex`, with its request range) for the turn
   * selector. The events window only knows the tail; this metadata scan is
   * streamed and never parses request bodies.
   * Display-only: pagination still follows a bounded read window.
   */
  app.get('/api/admin/capture/:date/:file/summary', async (req: any) => {
    const { date, file } = req.params as { date: string; file: string };
    const stitched = (req.query as any)?.stitched === '1';
    const summary = stitched
      ? await captureRecorder.captureSummaryStitched(date, file)
      : await captureRecorder.captureSummary(date, file);
    return { status: 'ok', date, file, ...summary };
  });

  /**
   * Full wire bodies for ONE REQUEST (keyed by its `requestId`; an event id
   * is accepted too for deep links). The metadata-first events read strips
   * bodies; the drawer fetches them here when a request is opened. Bounded
   * by the same read window as /events — a request archived beyond the
   * window answers 404.
   */
  app.get('/api/admin/capture/:date/:file/request', async (req: any, reply: any) => {
    const { date, file } = req.params as { date: string; file: string };
    if (!CAPTURE_DATE_RE.test(date)) {
      return reply.status(400).send({ status: 'error', message: 'date must be YYYY-MM-DD' });
    }
    const id = (req.query as any)?.id;
    if (typeof id !== 'string' || !id || id.length > 128) {
      return reply.status(400).send({ status: 'error', message: 'id query param required' });
    }
    // stitched=1: also search the session's other date-dir fragments — a
    // cross-midnight request's bodies live in the shard its events landed in.
    const stitched = (req.query as any)?.stitched === '1';
    const result = stitched
      ? await captureRecorder.readRequestStitched(date, file, id)
      : await captureRecorder.readRequest(date, file, id);
    if (!result) {
      return reply.status(404).send({ status: 'error', message: 'Request not found in read window' });
    }
    return { status: 'ok', date, file, ...result };
  });

  /**
   * Serve one offloaded media file (base64 payload scrubbed out of a request
   * body at capture time). Content-addressed: the URL is just the sha256
   * prefix + date dir, so responses are immutable and cacheable. Strict
   * regexes on both params keep the read inside <rootDir>/<date>/media/.
   * Auth-exempt like the rest of /api/admin/capture (see section header).
   */
  app.get('/api/admin/capture/:date/media/:hash', async (req: any, reply: any) => {
    const { date, hash } = req.params as { date: string; hash: string };
    if (!CAPTURE_DATE_RE.test(date)) {
      return reply.status(400).send({ status: 'error', message: 'date must be YYYY-MM-DD' });
    }
    if (!/^[0-9a-f]{16,64}$/.test(hash)) {
      return reply.status(400).send({ status: 'error', message: 'hash must be 16-64 lowercase hex chars' });
    }
    const media = captureRecorder.getMediaFile(date, hash);
    if (!media) {
      return reply.status(404).send({ status: 'error', message: 'Capture media file not found' });
    }
    reply.header('Content-Type', media.contentType);
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    return reply.send(media.data);
  });

  app.delete('/api/admin/capture/:date/:file', async (req: any, reply: any) => {
    const { date, file } = req.params as { date: string; file: string };
    if (!CAPTURE_DATE_RE.test(date)) {
      return reply.status(400).send({ status: 'error', message: 'date must be YYYY-MM-DD' });
    }
    const deleted = captureRecorder.deleteSession(date, file);
    if (!deleted) {
      return reply.status(404).send({ status: 'error', message: `Capture session ${file} not found in ${date}` });
    }
    return { status: 'ok', message: `Capture session ${date}/${file} deleted` };
  });

  app.delete('/api/admin/capture/:date', async (req: any, reply: any) => {
    const { date } = req.params as { date: string };
    if (!CAPTURE_DATE_RE.test(date)) {
      return reply.status(400).send({ status: 'error', message: 'date must be YYYY-MM-DD' });
    }
    const deleted = captureRecorder.deleteDate(date);
    if (!deleted) {
      return reply.status(404).send({ status: 'error', message: `No capture archive for ${date}` });
    }
    return { status: 'ok', message: `Capture archive ${date} deleted` };
  });

  /* ---------------------------------------------------------------------- *
   * One-shot upstream-request replay (capture drawer debug button).
   * Re-sends a captured upstream request verbatim — NO pipeline, NO session
   * machinery, NO capture recording: the fetch here is a bare console-side
   * HTTP call, invisible to the observation ledgers. Debugging aid only.
   * ---------------------------------------------------------------------- */
  app.post('/api/admin/capture/replay', async (req: any, reply: any) => {
    const { url, method, headers, body, provider, model } = (req.body || {}) as {
      url?: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      provider?: string;
      model?: string;
    };
    if (!url || !/^https?:\/\//i.test(url)) {
      return reply.status(400).send({ status: 'error', message: 'an absolute http(s) "url" is required' });
    }
    if (!method || !/^[A-Z]+$/.test(method)) {
      return reply.status(400).send({ status: 'error', message: '"method" must be an upper-case HTTP verb' });
    }
    if (body !== undefined && typeof body !== 'string') {
      return reply.status(400).send({ status: 'error', message: '"body" must be a UTF-8 string (hex/binary bodies are not replayable)' });
    }
    // Hop-by-hop / recomputed-by-fetch headers: replaying them verbatim
    // corrupts the request (stale length, wrong authority).
    const SKIP_HEADERS: Record<string, true> = {
      host: true,
      'content-length': true,
      connection: true,
      'transfer-encoding': true,
    };
    const outHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers || {})) {
      if (!SKIP_HEADERS[name.toLowerCase()] && typeof value === 'string') outHeaders[name] = value;
    }
    // Stream the result as NDJSON so the console can render the body
    // incrementally (SSE replays become live): one JSON event per line —
    // status (status line + headers), chunk (body piece), end (terminal cap
    // flag), error (transport failure). The call is console-side only —
    // nothing is recorded anywhere.
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    const send = (evt: Record<string, unknown>) => raw.write(`${JSON.stringify(evt)}\n`);
    try {
      // Honor the outbound proxy policy for fidelity with the original call;
      // provider/model are the policy's glob keys (absent → direct).
      const res = await proxiedFetch(
        url,
        {
          method,
          headers: outHeaders,
          body: body || undefined,
          signal: AbortSignal.timeout(DEFAULT_REPLAY_TIMEOUT_MS),
        },
        { provider, model }
      );
      const resHeaders: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        resHeaders[key] = value;
      });
      send({ type: 'status', statusLine: `HTTP/1.1 ${res.status} ${res.statusText}`.trimEnd(), headers: resHeaders });
      // Cap the streamed echo — the replay result is console UI text, not an
      // archive record; huge streams surface their head then get cancelled.
      const REPLAY_BODY_CAP = 512 * 1024;
      const reader = res.body?.getReader();
      let total = 0;
      let truncated = false;
      if (reader) {
        const dec = new TextDecoder();
        for (; ;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total >= REPLAY_BODY_CAP) {
            truncated = true;
            send({ type: 'chunk', text: dec.decode(value.subarray(0, value.byteLength - (total - REPLAY_BODY_CAP))) });
            break;
          }
          send({ type: 'chunk', text: dec.decode(value, { stream: true }) });
        }
        await reader.cancel().catch(() => undefined);
      }
      send({ type: 'end', truncated });
      raw.end();
    } catch (err: any) {
      // Hijacked reply: transport errors must flow through the stream too.
      const cause = err?.cause?.code || err?.code;
      raw.write(`${JSON.stringify({ type: 'error', message: cause ? `${err.message} (${cause})` : String(err?.message || err) })}\n`);
      raw.end();
    }
  });

  /* ---------------------------------------------------------------------- *
   * Session observation maintenance (console /sessions page cleanup).
   * Console pages cannot present API keys, so destructive session ops live
   * under /api/admin — same trust surface as the capture archive deletes
    * above. (DELETE /api/admin/sessions/:id is registered in server.ts together
    * with the rest of the sessions* surface.)
   * ---------------------------------------------------------------------- */

  // Chain-state view: the two stores that carry conversation continuity
  // (Responses `previous_response_id` tree, native-chain snapshots) with their
  // budgets and eviction counters, so a broken chain has a visible cause.
  app.get('/api/admin/chain-state', async () => ({
    status: 'ok',
    responsesChain: responsesChainStats() ?? null,
    nativeChain: orchestrator.getNativeChainStore().stats(),
  }));

  // Clear ALL sessions: live routing state (pin / ratchet) plus every trace
  // in memory and the durable store.
  app.post('/api/admin/sessions/clear', async () => {
    const sessionMgr = orchestrator.getSessionManager();
    const sessionsCleared = sessionMgr?.getAllSessions().length ?? 0;
    sessionMgr?.clear();
    clearResponseChains();
    orchestrator.getNativeChainStore().clear();
    const { traces } = orchestrator.getTraceTracker().clearAll();
    return {
      status: 'ok',
      sessionsCleared,
      tracesCleared: traces,
      message: `Cleared ${sessionsCleared} session(s) and ${traces} trace(s)`,
    };
  });

}

