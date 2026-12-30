/**
 * Follow-catalog auto-resync — event-driven rewrite of model snapshots.
 *
 * Triggers (callers): API key `modelAccess` edits (`reason: 'key'`) and live
 * model-pool rebuilds (`reason: 'pool'`). enabled / expiry / delete do not fire
 * — they only affect auth. Debounced, not polled. Targets:
 *   - config hooks with clientProfileMemory.modelMode === 'follow' + hooked
 *   - gateway plugins with modelListMode === 'follow' + bound key
 *   - on a pool rebuild, every other console-hooked config client (default /
 *     custom memory) whose resolved model metadata drifted — the selected list
 *     is replayed unchanged, only the embedded per-model metadata is refreshed
 *
 * Fingerprints include resolved model metadata (not only ids), so a catalog /
 * registry metadata-only change still rewrites the config.
 *
 * Auto path never sets acknowledgeRunning — running clients land in `pending`.
 * No background retry loop: debounce coalesces bursts; open issues wait for a
 * manual POST .../retry (may acknowledgeRunning) or the next key/pool event.
 * Auto-polling ide_running would write behind the operator's back; hard fails
 * (api_key_unusable, adapter errors) do not heal by waiting.
 * Not a profile write-through (ADR-0031): N targeted setups / plugin config writes.
 */
import {
  DEFAULT_AUTO_RESYNC_FOLLOW_CATALOGS,
  FOLLOW_CATALOG_KEY_DEBOUNCE_MS,
  FOLLOW_CATALOG_POOL_DEBOUNCE_MS,
  PREVIOUS_CLIENT_CONTEXT_WINDOW_DEFAULT,
} from '../../config/defaults.js';
import { loadConfig, saveConfig } from '../../config/index.js';
import type { ClientProfileMemoryEntry } from '../../config/types.js';
import { isApiKeyUsable, listApiKeys } from '../../auth/api-keys.js';
import { allowedFollowLists, buildKeyModelsView } from '../../auth/key-models.js';
import type { ProviderRegistry } from '../../providers/registry.js';
import { AUTO_CONTEXT_WINDOW } from '../../providers/virtual-meta.js';
import { VIRTUAL_AUTO_IDS } from '../types.js';
import { parseModelMappings, stripOcrPrefix } from '../../plugins/model-mappings.js';
import { getClientAdapter, getAllClientAdapters, setupClient } from './index.js';
import { getGatewayMetaDeps, resolveClientModelMeta } from './model-meta.js';
import { projectGatewayCatalog } from '../../surfaces/gateway-catalog.js';

export type FollowCatalogSyncReason = 'key' | 'pool';

export type FollowCatalogSyncRequest = {
  reason: FollowCatalogSyncReason;
  keyId?: string;
};

export type FollowCatalogSyncError = {
  target: string;
  reason: string;
};

export type FollowCatalogSyncRun = {
  at: number;
  reason: FollowCatalogSyncReason;
  keyId?: string;
  synced: number;
  skipped: number;
  failed: number;
  errors: FollowCatalogSyncError[];
};

/** Per-target issue until a successful rewrite clears it (in-process; restart resets). */
export type FollowCatalogIssue = {
  id: string;
  kind: 'client' | 'gateway';
  /** pending = waiting (usually ide_running); failed = hard error. */
  status: 'pending' | 'failed';
  reason: string;
  apiKeyId?: string;
  at: number;
};

export type FollowCatalogSyncState = {
  enabled: boolean;
  /** Ids still waiting (subset of issues with status pending). */
  pending: string[];
  /** Ids with a hard failure (subset of issues with status failed). */
  failed: string[];
  /** Full issue list for console cards / banner. */
  issues: FollowCatalogIssue[];
  lastRun?: FollowCatalogSyncRun;
};

type TargetKind = 'client' | 'gateway';

type RetryEntry = {
  kind: TargetKind;
  id: string;
  apiKeyId: string;
};

let registryRef: ProviderRegistry | undefined;
const fingerprints = new Map<string, string>();
/** In-process until success — drives card/banner hints (cleared on restart). */
const issues = new Map<string, FollowCatalogIssue>();
let lastRun: FollowCatalogSyncRun | undefined;
let keyTimer: ReturnType<typeof setTimeout> | undefined;
let poolTimer: ReturnType<typeof setTimeout> | undefined;
/** Coalesce concurrent key edits — a single keyId would drop earlier keys. */
const pendingKeyIds = new Set<string>();
let inFlight: Promise<void> | undefined;

export function setFollowCatalogSyncRegistry(registry: ProviderRegistry | undefined): void {
  registryRef = registry;
}

/** Resolve the kill switch: explicit false disables; absent → default ON. */
export function isFollowCatalogAutoResyncEnabled(): boolean {
  const v = loadConfig().autoResyncFollowCatalogs;
  if (v === false) return false;
  if (v === true) return true;
  return DEFAULT_AUTO_RESYNC_FOLLOW_CATALOGS;
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

async function configFingerprint(input: {
  selectionIds: string[];
  extraIds?: string[];
  extraModels: string[];
  virtualModels?: string[];
  models?: Record<string, string>;
  agentModels?: Record<string, string>;
  contextWindow?: number;
  /** False for an adapter whose bridge carries no catalog metadata. */
  includeMetadata?: boolean;
}): Promise<string> {
  // Hook model lists materialize an implicit `auto` when no main slot was
  // recorded; it must be fingerprinted even if the recorded list is empty.
  const implicitMain = !((input.models?.main ?? '').trim()) ? 'auto' : undefined;
  const ids = [
    ...new Set(
      [
        ...input.selectionIds,
        ...(input.extraIds ?? []),
        ...Object.values(input.models ?? {}),
        ...Object.values(input.agentModels ?? {}),
        ...(implicitMain ? [implicitMain] : []),
      ]
        .map((id) => (id || '').trim())
        .filter(Boolean)
    ),
  ].sort();
  const includeMetadata = input.includeMetadata !== false;
  const meta = includeMetadata ? await resolveClientModelMeta(ids, { strictCatalog: true }) : {};
  return canonicalJson({
    ids,
    extraModels: input.extraModels,
    virtualModels: input.virtualModels ?? null,
    models: input.models
      ? Object.entries(input.models).sort(([a], [b]) => a.localeCompare(b))
      : null,
    agentModels: input.agentModels
      ? Object.entries(input.agentModels).sort(([a], [b]) => a.localeCompare(b))
      : null,
    contextWindow: input.contextWindow ?? null,
    metadata: includeMetadata ? ids.map((id) => [id, meta[id] ?? null]) : null,
  });
}

function normalizedModelId(raw: unknown): string {
  return typeof raw === 'string' ? stripOcrPrefix(raw.trim()) : '';
}

/** Model ids a gateway's materialized surface can expose in the current mode. */
function gatewaySurfaceModelIds(values: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const add = (raw: unknown): void => {
    if (typeof raw === 'string') {
      for (const line of raw.split(/\r?\n/)) {
        const id = normalizedModelId(line);
        if (id) ids.push(id);
      }
    } else if (Array.isArray(raw)) {
      for (const item of raw) add(item);
    }
  };
  const mode = values.modelListMode;
  // Default mode renders the tier block; custom lists are explicit.
  if (mode !== 'custom' && mode !== 'follow') ids.push(...VIRTUAL_AUTO_IDS);
  add(values.models);
  add(values.advertisedModels);
  add(values.model);
  return [...new Set(ids)];
}

async function gatewayCapabilityFingerprint(
  ids: string[]
): Promise<{
  capabilities: Array<[string, unknown]>;
  labels: Array<[string, unknown]>;
  variants: Array<[string, unknown]>;
} | undefined> {
  const deps = getGatewayMetaDeps();
  if (!deps) return undefined;
  const projected = await projectGatewayCatalog(deps.registry, deps.catalogList, new Set(ids));
  if (projected.catalogFetchFailed) {
    throw new Error('gateway catalog projection: catalog source unavailable');
  }
  const labels = new Map(projected.catalog.models.map((m) => [m.id, m.label ?? null]));
  const variantFacts = new Map(
    deps.registry
      .getVariantExposures()
      .filter((v) => ids.includes(v.id))
      .map((v) => [v.id, { base: v.base?.id ?? null, effort: v.variant?.reasoningEffort ?? null }])
  );
  return {
    capabilities: ids.map((id) => [id, projected.catalog.capabilities?.[id] ?? null]),
    labels: ids.map((id) => [id, labels.get(id) ?? null]),
    variants: ids.map((id) => [id, variantFacts.get(id) ?? null]),
  };
}

async function gatewayModelsFingerprint(models: string[], extraIds: string[] = []): Promise<string> {
  const surface = models.map(normalizedModelId).filter(Boolean);
  const extra = [...new Set(extraIds.map(normalizedModelId).filter(Boolean))].sort();
  const ids = [...new Set([...surface, ...extra])].sort();
  const meta = await resolveClientModelMeta(ids);
  const capabilityFacts = await gatewayCapabilityFingerprint(ids);
  return canonicalJson({
    models: surface,
    extraIds: extra,
    metadata: ids.map((id) => [id, meta[id] ?? null]),
    ...(capabilityFacts
      ? {
          gatewayCapabilities: capabilityFacts.capabilities,
          gatewayLabels: capabilityFacts.labels,
          gatewayVariants: capabilityFacts.variants,
        }
      : {}),
  });
}

function gatewayBoundKeyId(cfg: {
  schema: ReadonlyArray<{ control?: string; key: string }>;
  values: Record<string, unknown>;
}): string | undefined {
  const field = cfg.schema.find((f) => f.control === 'apiKey')?.key;
  const value = field ? cfg.values[field] : undefined;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

async function refreshGatewayModelSurfaces(pluginId: string): Promise<string[]> {
  const failures: string[] = [];
  // The plugin reads `host.catalog()` synchronously; wait for the projection
  // to pick up the metadata change before asking it to write entries. A live
  // projection rejecting (catalog source unavailable / stale) MUST fail the
  // refresh instead of letting adapters materialize a stale snapshot. Absence
  // of a live gateway seam (isolated tests) keeps the old adapter-only path.
  let refreshCatalog: (() => Promise<void>) | undefined;
  try {
    const { getGatewayChatServices } = await import('../../surfaces/gateway-chat.js');
    refreshCatalog = getGatewayChatServices()?.refreshCatalog;
  } catch {
    refreshCatalog = undefined;
  }
  if (refreshCatalog) {
    try {
      await refreshCatalog();
    } catch (err) {
      const message = `catalog projection refresh failed: ${err instanceof Error ? err.message : String(err)}`;
      console.warn(`[follow-catalog] ${pluginId}:`, message);
      return [message];
    }
  }
  for (const adapter of getAllClientAdapters()) {
    if (adapter.catalogPlugin !== pluginId || !adapter.refreshModelSurface) continue;
    try {
      const result = await adapter.refreshModelSurface();
      if (!result.success) failures.push(result.message || `${adapter.name}: refresh_failed`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[follow-catalog] refreshModelSurface ${adapter.name}:`, message);
      failures.push(message);
    }
  }
  return failures;
}

function issueKey(kind: TargetKind, id: string): string {
  return `${kind}:${id}`;
}

function noteIssue(
  kind: TargetKind,
  id: string,
  status: 'pending' | 'failed',
  reason: string,
  apiKeyId?: string,
): void {
  issues.set(issueKey(kind, id), {
    id,
    kind,
    status,
    reason,
    ...(apiKeyId ? { apiKeyId } : {}),
    at: Date.now(),
  });
}

function clearIssue(kind: TargetKind, id: string): void {
  issues.delete(issueKey(kind, id));
}

export function getFollowCatalogSyncState(): FollowCatalogSyncState {
  const all = [...issues.values()];
  return {
    enabled: isFollowCatalogAutoResyncEnabled(),
    pending: all.filter((i) => i.status === 'pending').map((i) => i.id),
    failed: all.filter((i) => i.status === 'failed').map((i) => i.id),
    issues: all,
    ...(lastRun ? { lastRun } : {}),
  };
}

export function isFollowCatalogPending(clientOrPluginId: string): boolean {
  const c = issues.get(issueKey('client', clientOrPluginId));
  const g = issues.get(issueKey('gateway', clientOrPluginId));
  return c?.status === 'pending' || g?.status === 'pending';
}

/** Issue for a client name or its catalogPlugin id (card hint). */
export function getFollowCatalogIssue(
  clientOrPluginId: string,
): FollowCatalogIssue | undefined {
  return (
    issues.get(issueKey('client', clientOrPluginId)) ||
    issues.get(issueKey('gateway', clientOrPluginId))
  );
}

/**
 * Schedule a sync pass. Key edits coalesce into a Set (multi-key → one pool
 * pass so no earlier keyId is dropped); pool rebuilds share one 2s timer.
 */
export function requestFollowCatalogSync(req: FollowCatalogSyncRequest): void {
  if (!isFollowCatalogAutoResyncEnabled()) return;
  if (req.reason === 'key') {
    if (req.keyId) pendingKeyIds.add(req.keyId);
    if (keyTimer) clearTimeout(keyTimer);
    keyTimer = setTimeout(() => {
      keyTimer = undefined;
      const ids = [...pendingKeyIds];
      pendingKeyIds.clear();
      if (ids.length === 0) {
        void runFollowCatalogSync({ reason: 'pool' });
      } else if (ids.length === 1) {
        void runFollowCatalogSync({ reason: 'key', keyId: ids[0] });
      } else {
        // Several keys changed inside the debounce window — one pool pass
        // covers every follow target instead of dropping all but the last id.
        void runFollowCatalogSync({ reason: 'pool' });
      }
    }, FOLLOW_CATALOG_KEY_DEBOUNCE_MS);
    return;
  }
  if (poolTimer) clearTimeout(poolTimer);
  poolTimer = setTimeout(() => {
    poolTimer = undefined;
    void runFollowCatalogSync({ reason: 'pool' });
  }, FOLLOW_CATALOG_POOL_DEBOUNCE_MS);
}

/** Retry every open issue (pending + failed). May pass acknowledgeRunning. */
export async function retryFollowCatalogPending(opts?: {
  acknowledgeRunning?: boolean;
}): Promise<FollowCatalogSyncRun> {
  const snapshot: RetryEntry[] = [...issues.values()]
    .filter((i) => !!i.apiKeyId)
    .map((i) => ({ kind: i.kind, id: i.id, apiKeyId: i.apiKeyId! }));
  // Nothing open: an empty retry must NOT fall through to a full pool pass —
  // that would re-setup every follow client and fabricate pending issues for
  // running apps the operator never asked to touch. Answer an empty run.
  if (issues.size === 0) {
    return {
      at: Date.now(),
      reason: 'pool',
      synced: 0,
      skipped: 0,
      failed: 0,
      errors: [],
    };
  }
  // Issues without apiKeyId (rare) still need a rematch from memory/plugin —
  // fall through to a full pool pass when the snapshot is empty but issues remain.
  if (snapshot.length === 0) {
    return runFollowCatalogSync({
      reason: 'pool',
      acknowledgeRunning: opts?.acknowledgeRunning === true,
    });
  }
  return runFollowCatalogSync({
    reason: 'pool',
    onlyPending: snapshot,
    acknowledgeRunning: opts?.acknowledgeRunning === true,
  });
}

type RunOpts = FollowCatalogSyncRequest & {
  onlyPending?: RetryEntry[];
  acknowledgeRunning?: boolean;
};

async function runFollowCatalogSync(opts: RunOpts): Promise<FollowCatalogSyncRun> {
  // Serialize runs so a key edit mid-pool-pass does not interleave writes.
  const wait = inFlight ?? Promise.resolve();
  let resolve!: () => void;
  inFlight = new Promise<void>((r) => {
    resolve = r;
  });
  await wait;
  try {
    return await runFollowCatalogSyncInner(opts);
  } finally {
    resolve();
  }
}

async function runFollowCatalogSyncInner(opts: RunOpts): Promise<FollowCatalogSyncRun> {
  const run: FollowCatalogSyncRun = {
    at: Date.now(),
    reason: opts.reason,
    ...(opts.keyId ? { keyId: opts.keyId } : {}),
    synced: 0,
    skipped: 0,
    failed: 0,
    errors: [],
  };
  if (!isFollowCatalogAutoResyncEnabled() && !opts.onlyPending) {
    lastRun = run;
    return run;
  }
  const registry = registryRef;
  if (!registry) {
    run.failed += 1;
    run.errors.push({ target: '*', reason: 'registry_unavailable' });
    lastRun = run;
    return run;
  }

  if (opts.onlyPending && opts.onlyPending.length > 0) {
    for (const entry of opts.onlyPending) {
      if (entry.kind === 'client') {
        await syncConfigClient(entry.id, entry.apiKeyId, registry, run, opts.acknowledgeRunning === true);
      } else {
        const host = await import('../../plugins/host.js');
        const cfg = host.getPluginConfig(entry.id);
        if (cfg?.values.modelListMode === 'follow') {
          await syncGatewayPlugin(entry.id, entry.apiKeyId, registry, run);
        } else {
          await syncGatewaySurfaceMetadata(entry.id, entry.apiKeyId, run);
        }
      }
    }
    lastRun = run;
    return run;
  }

  const mem = loadConfig().clientProfileMemory || {};
  for (const [name, entry] of Object.entries(mem)) {
    if (!entry?.apiKeyId) continue;
    // Key edits only touch follow lists; pool rebuilds also are the event
    // that can carry model-metadata drift for default/custom snapshots.
    if (entry.modelMode !== 'follow' && opts.reason !== 'pool') continue;
    if (opts.reason === 'key' && opts.keyId && entry.apiKeyId !== opts.keyId) continue;
    await syncConfigClient(name, entry.apiKeyId, registry, run, false);
  }

  await syncAllGateways(opts, registry, run);

  lastRun = run;
  return run;
}

async function syncConfigClient(
  name: string,
  apiKeyId: string,
  registry: ProviderRegistry,
  run: FollowCatalogSyncRun,
  acknowledgeRunning: boolean,
): Promise<void> {
  // Checked here, not only in the caller's loop: a manual retry arrives from the
  // issue map, which a leave-follow edit that bypassed the stamp never visited.
  const memEntry = (loadConfig().clientProfileMemory || {})[name];
  if (!memEntry) {
    clearIssue('client', name);
    fingerprints.delete(issueKey('client', name));
    run.skipped += 1;
    return;
  }
  const followMode = memEntry.modelMode === 'follow';
  const adapter = getClientAdapter(name);
  if (!adapter) {
    run.skipped += 1;
    return;
  }
  if (!followMode) {
    if (adapter.hookKind !== 'config' || adapter.catalogPlugin || adapter.modelMetadataSync === false) {
      clearIssue('client', name);
      run.skipped += 1;
      return;
    }
    // Legacy memory without a mode, or a custom list whose applied selection
    // was never recorded, cannot be replayed without wiping the operator's
    // model list — leave it to a manual re-hook.
    if (
      memEntry.modelMode === undefined ||
      (memEntry.modelMode === 'custom' &&
        !Array.isArray(memEntry.extraModels) &&
        !Array.isArray(memEntry.virtualModels))
    ) {
      clearIssue('client', name);
      run.skipped += 1;
      return;
    }
  }
  let status;
  try {
    status = await adapter.getStatus();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    run.failed += 1;
    run.errors.push({ target: name, reason });
    noteIssue('client', name, 'failed', reason, apiKeyId);
    return;
  }
  if (!status.hooked) {
    clearIssue('client', name);
    run.skipped += 1;
    return;
  }

  const keys = listApiKeys(false);
  const key = keys.find((k) => k.id === apiKeyId);
  if (followMode && (!key || !isApiKeyUsable(key))) {
    run.failed += 1;
    run.errors.push({ target: name, reason: 'api_key_unusable' });
    noteIssue('client', name, 'failed', 'api_key_unusable', apiKeyId);
    return;
  }
  if (!followMode && !key) {
    clearIssue('client', name);
    fingerprints.delete(issueKey('client', name));
    run.skipped += 1;
    return;
  }

  let extraModels: string[];
  let virtualModels: string[] | undefined;
  let selectionIds: string[];
  if (followMode) {
    const view = buildKeyModelsView(apiKeyId, registry);
    if (view.status === 'error') {
      run.failed += 1;
      run.errors.push({ target: name, reason: view.message });
      noteIssue('client', name, 'failed', view.message, apiKeyId);
      return;
    }
    const lists = allowedFollowLists(view);
    extraModels = lists.extraModels;
    virtualModels = lists.virtualModels;
    selectionIds = lists.allAllowedIds;
  } else if (memEntry.modelMode === 'custom') {
    extraModels = Array.isArray(memEntry.extraModels) ? memEntry.extraModels : [];
    virtualModels = Array.isArray(memEntry.virtualModels) ? memEntry.virtualModels : undefined;
    selectionIds = [
      ...extraModels,
      ...(virtualModels ?? [...VIRTUAL_AUTO_IDS]),
      ...Object.values(memEntry.models ?? {}),
      ...Object.values(memEntry.agentModels ?? {}),
    ];
  } else {
    extraModels = [];
    virtualModels = undefined;
    selectionIds = [
      ...[...VIRTUAL_AUTO_IDS],
      ...Object.values(memEntry.models ?? {}),
      ...Object.values(memEntry.agentModels ?? {}),
    ];
  }
  // Adapters may materialize metadata for ids outside the recorded selection
  // (Codex appends routable stock rows; Claude derives its window from every
  // live slot env). Fingerprint those too, or their drift stays invisible.
  const extraIds: string[] = [];
  for (const slot of status.modelSlots ?? []) {
    const value = (slot.value || '').trim();
    if (value) extraIds.push(value);
  }
  if (adapter.modelMetadataIds) {
    try {
      extraIds.push(...(await adapter.modelMetadataIds()));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      run.failed += 1;
      run.errors.push({ target: name, reason });
      noteIssue('client', name, 'failed', reason, apiKeyId);
      return;
    }
  }
  const rawContext =
    typeof memEntry.contextWindow === 'number' && memEntry.contextWindow > 0
      ? memEntry.contextWindow
      : undefined;
  const contextWindow = rawContext === PREVIOUS_CLIENT_CONTEXT_WINDOW_DEFAULT
    ? AUTO_CONTEXT_WINDOW
    : rawContext;
  let fp: string;
  try {
    fp = await configFingerprint({
      selectionIds,
      extraIds,
      extraModels,
      virtualModels,
      models: memEntry.models,
      agentModels: memEntry.agentModels,
      contextWindow,
      includeMetadata: adapter.modelMetadataSync !== false,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    run.failed += 1;
    run.errors.push({ target: name, reason });
    noteIssue('client', name, 'failed', reason, apiKeyId);
    return;
  }
  if (fingerprints.get(issueKey('client', name)) === fp) {
    clearIssue('client', name);
    run.skipped += 1;
    return;
  }
  // Cold process: rewrite once to catch drift that landed while the gateway
  // was down. The metadata is part of the fingerprint, so a catalog/registry
  // metadata-only change triggers the same rewrite even when ids are unchanged.

  let result: Awaited<ReturnType<typeof setupClient>>;
  try {
    result = await setupClient(name, {
      apiKey: key!.key,
      extraModels,
      ...(virtualModels !== undefined ? { virtualModels } : {}),
      ...(memEntry.models ? { models: memEntry.models } : {}),
      ...(memEntry.agentModels ? { agentModels: memEntry.agentModels } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(acknowledgeRunning ? { acknowledgeRunning: true } : {}),
    }, { autoResync: true });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    run.failed += 1;
    run.errors.push({ target: name, reason });
    noteIssue('client', name, 'failed', reason, apiKeyId);
    return;
  }

  if (!result.success) {
    if (result.reasonCode === 'ide_running') {
      noteIssue('client', name, 'pending', 'ide_running', apiKeyId);
      run.skipped += 1;
      run.errors.push({ target: name, reason: 'ide_running' });
      return;
    }
    const reason = result.reasonCode || result.message;
    run.failed += 1;
    run.errors.push({ target: name, reason });
    noteIssue('client', name, 'failed', reason, apiKeyId);
    return;
  }

  fingerprints.set(issueKey('client', name), fp);
  clearIssue('client', name);
  run.synced += 1;
}

async function syncAllGateways(
  opts: RunOpts,
  registry: ProviderRegistry,
  run: FollowCatalogSyncRun,
): Promise<void> {
  const host = await import('../../plugins/host.js');
  const installed = host.listInstalledPlugins();
  const installedById = new Map(installed.map((v) => [v.id, v]));
  for (const view of installed) {
    if (view.disabled) continue;
    const cfg = host.getPluginConfig(view.id);
    if (!cfg) continue;
    const mode = cfg.values.modelListMode;
    if (mode !== 'follow') {
      if (opts.reason === 'pool') {
        await syncGatewaySurfaceMetadata(view.id, gatewayBoundKeyId(cfg), run);
      }
      continue;
    }
    const keyField = cfg.schema.find((f) => f.control === 'apiKey')?.key;
    if (!keyField) continue;
    const bound = cfg.values[keyField];
    if (typeof bound !== 'string' || !bound.trim()) continue;
    if (opts.reason === 'key' && opts.keyId && bound !== opts.keyId) continue;
    await syncGatewayPlugin(view.id, bound, registry, run);
  }
  // Leave-follow / uninstall / disable: drop stale card issues. Do NOT use the
  // key-scoped visit set — a key-only pass legitimately skips other gateways.
  for (const issue of [...issues.values()]) {
    if (issue.kind !== 'gateway') continue;
    const row = installedById.get(issue.id);
    const cfg = host.getPluginConfig(issue.id);
    const stillFollow =
      !!row && !row.disabled && !!cfg && cfg.values.modelListMode === 'follow';
    const stillSurface =
      !!row && !row.disabled && !!cfg &&
      getAllClientAdapters().some((a) => a.catalogPlugin === issue.id && a.refreshModelSurface);
    if (!stillFollow && !stillSurface) {
      clearIssue('gateway', issue.id);
      fingerprints.delete(issueKey('gateway', issue.id));
    }
  }
}

async function syncGatewaySurfaceMetadata(
  pluginId: string,
  apiKeyId: string | undefined,
  run: FollowCatalogSyncRun,
): Promise<void> {
  const host = await import('../../plugins/host.js');
  const cfg = host.getPluginConfig(pluginId);
  if (!cfg || cfg.values.modelListMode === 'follow') {
    run.skipped += 1;
    return;
  }
  const linkedAdapters = getAllClientAdapters().filter(
    (a) => a.catalogPlugin === pluginId && a.refreshModelSurface,
  );
  if (linkedAdapters.length === 0) return;
  let anyHooked = false;
  let statusErr: string | undefined;
  for (const adapter of linkedAdapters) {
    try {
      if ((await adapter.getStatus()).hooked) {
        anyHooked = true;
        break;
      }
    } catch (err) {
      statusErr ??= err instanceof Error ? err.message : String(err);
    }
  }
  const boundKey = apiKeyId ?? gatewayBoundKeyId(cfg);
  if (!anyHooked) {
    if (statusErr !== undefined) {
      run.failed += 1;
      run.errors.push({ target: pluginId, reason: statusErr });
      noteIssue('gateway', pluginId, 'failed', statusErr, boundKey);
      return;
    }
    clearIssue('gateway', pluginId);
    fingerprints.delete(issueKey('gateway', pluginId));
    run.skipped += 1;
    return;
  }
  const mappingTargets = parseModelMappings(cfg.values.modelMappings).map((m) => m.target);
  const extraIds: string[] = [];
  for (const adapter of linkedAdapters) {
    if (!adapter.modelMetadataIds) continue;
    try {
      extraIds.push(...(await adapter.modelMetadataIds()));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      run.failed += 1;
      run.errors.push({ target: pluginId, reason });
      noteIssue('gateway', pluginId, 'failed', reason, boundKey);
      return;
    }
  }
  let fp: string;
  try {
    fp = await gatewayModelsFingerprint(gatewaySurfaceModelIds(cfg.values), [
      ...mappingTargets,
      ...extraIds,
    ]);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    run.failed += 1;
    run.errors.push({ target: pluginId, reason });
    noteIssue('gateway', pluginId, 'failed', reason, boundKey);
    return;
  }
  if (fingerprints.get(issueKey('gateway', pluginId)) === fp) {
    clearIssue('gateway', pluginId);
    run.skipped += 1;
    return;
  }
  try {
    const failures = await refreshGatewayModelSurfaces(pluginId);
    if (failures.length > 0) throw new Error(failures.join('; '));
    fingerprints.set(issueKey('gateway', pluginId), fp);
    clearIssue('gateway', pluginId);
    run.synced += 1;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    run.failed += 1;
    run.errors.push({ target: pluginId, reason });
    noteIssue('gateway', pluginId, 'failed', reason, boundKey);
  }
}

async function syncGatewayPlugin(
  pluginId: string,
  apiKeyId: string,
  registry: ProviderRegistry,
  run: FollowCatalogSyncRun,
): Promise<void> {
  const host = await import('../../plugins/host.js');
  const cfg = host.getPluginConfig(pluginId);
  if (!cfg) {
    run.skipped += 1;
    return;
  }
  if (cfg.values.modelListMode !== 'follow') {
    clearIssue('gateway', pluginId);
    run.skipped += 1;
    return;
  }
  const linkedAdapters = getAllClientAdapters().filter((a) => a.catalogPlugin === pluginId);
  if (linkedAdapters.length > 0) {
    let anyHooked = false;
    let statusErr: string | undefined;
    for (const adapter of linkedAdapters) {
      try {
        if ((await adapter.getStatus()).hooked) {
          anyHooked = true;
          break;
        }
      } catch (err) {
        statusErr ??= err instanceof Error ? err.message : String(err);
      }
    }
    if (!anyHooked) {
      if (statusErr !== undefined) {
        run.failed += 1;
        run.errors.push({ target: pluginId, reason: statusErr });
        noteIssue('gateway', pluginId, 'failed', statusErr, apiKeyId);
        return;
      }
      clearIssue('gateway', pluginId);
      run.skipped += 1;
      return;
    }
  }
  const keys = listApiKeys(false);
  const key = keys.find((k) => k.id === apiKeyId);
  if (!key || !isApiKeyUsable(key)) {
    run.failed += 1;
    run.errors.push({ target: pluginId, reason: 'api_key_unusable' });
    noteIssue('gateway', pluginId, 'failed', 'api_key_unusable', apiKeyId);
    return;
  }
  const view = buildKeyModelsView(apiKeyId, registry);
  if (view.status === 'error') {
    run.failed += 1;
    run.errors.push({ target: pluginId, reason: view.message });
    noteIssue('gateway', pluginId, 'failed', view.message, apiKeyId);
    return;
  }
  const models = view.models.filter((m) => m.allowed).map((m) => m.id);
  const mappingTargets = parseModelMappings(cfg.values.modelMappings).map((m) => m.target);
  const extraIds: string[] = [];
  for (const adapter of linkedAdapters) {
    if (!adapter.modelMetadataIds) continue;
    try {
      extraIds.push(...(await adapter.modelMetadataIds()));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      run.failed += 1;
      run.errors.push({ target: pluginId, reason });
      noteIssue('gateway', pluginId, 'failed', reason, apiKeyId);
      return;
    }
  }
  let fp: string;
  try {
    fp = await gatewayModelsFingerprint(models, [...mappingTargets, ...extraIds]);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    run.failed += 1;
    run.errors.push({ target: pluginId, reason });
    noteIssue('gateway', pluginId, 'failed', reason, apiKeyId);
    return;
  }
  if (fingerprints.get(issueKey('gateway', pluginId)) === fp) {
    clearIssue('gateway', pluginId);
    run.skipped += 1;
    return;
  }
  // Cold process always rewrites once: the plugin config stores ids only, so a
  // metadata-only drift cannot be inferred from the file; refreshing the owned
  // model surface on the first pass catches it. Subsequent passes compare the
  // metadata-inclusive fingerprint.
  try {
    const applied = await host.applyPluginConfig(pluginId, { ...cfg.values, models });
    if (Array.isArray(applied?.warnings) && applied.warnings.length > 0) {
      throw new Error(applied.warnings.join('; '));
    }
    const failures = await refreshGatewayModelSurfaces(pluginId);
    if (failures.length > 0) throw new Error(failures.join('; '));
    fingerprints.set(issueKey('gateway', pluginId), fp);
    clearIssue('gateway', pluginId);
    run.synced += 1;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    run.failed += 1;
    run.errors.push({ target: pluginId, reason });
    noteIssue('gateway', pluginId, 'failed', reason, apiKeyId);
  }
}

/** Persist modelMode / apiKeyId after a successful console setup (authoritative index). */
export function stampClientProfileMemory(
  clientName: string,
  patch: Partial<ClientProfileMemoryEntry>,
): void {
  const cfg = loadConfig();
  const mem = { ...(cfg.clientProfileMemory || {}) };
  const prev = mem[clientName] || {};
  // A console setup stamps undefined for omitted fields (e.g. virtualModels
  // back to adapter default); strip those keys so the merged entry clears
  // them instead of carrying a stale previous-mode selection across.
  mem[clientName] = Object.fromEntries(
    Object.entries({ ...prev, ...patch }).filter(([, value]) => value !== undefined)
  );
  saveConfig({ clientProfileMemory: mem });
  // Leave-follow: drop card issue + fingerprint so a prior pending/fail does not linger.
  if (patch.modelMode !== undefined && patch.modelMode !== 'follow') {
    clearIssue('client', clientName);
    fingerprints.delete(issueKey('client', clientName));
  } else if (patch.modelMode === 'follow') {
    // Fresh follow setup succeeded — clear any stale auto-sync residue.
    clearIssue('client', clientName);
  }
}

/** Drop follow index on teardown so unloaded clients are not auto-synced. */
export function clearClientProfileMemory(clientName: string): void {
  const cfg = loadConfig();
  const mem = { ...(cfg.clientProfileMemory || {}) };
  if (!(clientName in mem)) return;
  delete mem[clientName];
  saveConfig({ clientProfileMemory: mem });
  clearIssue('client', clientName);
  fingerprints.delete(issueKey('client', clientName));
}

/** Test helpers — reset in-process state between cases. */
export function _resetFollowCatalogSyncForTests(): void {
  if (keyTimer) clearTimeout(keyTimer);
  if (poolTimer) clearTimeout(poolTimer);
  keyTimer = undefined;
  poolTimer = undefined;
  pendingKeyIds.clear();
  fingerprints.clear();
  issues.clear();
  lastRun = undefined;
  inFlight = undefined;
}
