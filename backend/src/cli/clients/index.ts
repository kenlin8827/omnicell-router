import fs from 'node:fs';
import { ClientActionWarning, ClientAdapter, ClientActionResult, probeClientVersionState } from './base.js';
import { CORE_ADAPTERS } from './core-adapters.js';
import { retiredClientHint } from './reserved.js';
import { ClientHookStatus, ClientUpdateInfo } from '../types.js';
import { popularityRank } from '../../utils/popularity.js';
import { CLIENT_RUNTIME_ORDER, RUNTIME_METADATA, type RuntimeId } from '../../runtime/metadata.js';
import { compareVersions } from '../../utils/semver.js';
import { getClientUpdateChecker } from './update-check.js';
import { getPluginClientAdapter, listPluginClientAdapters, pluginClientRank, pluginIdForClient } from './plugin-adapters.js';
import { noteClientSetup } from './activity.js';

/** The hooks this build ships (`core-adapters.ts`) — the authoritative answer
 *  for "what is always available", even before the plugin host has run. */
const adapters: Record<string, ClientAdapter> = CORE_ADAPTERS;

/** One-click roster order — the same popularity rank the harness rail uses (ADR-0015). */
const ORDERED_ADAPTERS = Object.values(adapters).sort(
  (a, b) => popularityRank(a.name) - popularityRank(b.name)
);

/**
 * Plugin load, once per process, for the callers that can run BEFORE the boot
 * load: the standalone `ocr` CLI never boots the server, so `ocr setup
 * <plugin client>` would otherwise resolve to "unknown client". The console
 * boots plugins first and this promise is therefore already resolved there.
 *
 * Failure is swallowed on purpose: a plugin host that cannot load must not
 * take the core hooks down with it.
 */
let pluginAdaptersReady: Promise<void> | undefined;
/** The host's advisory-label reader, kept so the CLI can render
 *  package-declared labels without importing the host statically (the host
 *  imports this module to register hooks — a static import would be a cycle). */
let readWarningLabels: ((id: string) => Record<string, string | Record<string, string>> | undefined) | undefined;

export async function ensurePluginClientAdapters(): Promise<void> {
  if (!pluginAdaptersReady) {
    pluginAdaptersReady = import('../../plugins/host.js')
      .then(async (host) => {
        readWarningLabels = host.getPluginWarningLabels;
        if (!host.isPluginHostInitialized()) await host.loadInstalledPlugins();
      })
      .catch(() => undefined);
  }
  await pluginAdaptersReady;
}

/** Advisory texts (`manifest.warningLabels`) declared by the package that owns
 *  this hook; undefined for a core hook or an unloaded package. */
export async function pluginWarningLabelsFor(
  name: string
): Promise<Record<string, string | Record<string, string>> | undefined> {
  await ensurePluginClientAdapters();
  const id = pluginIdForClient(name);
  return id ? readWarningLabels?.(id) : undefined;
}

/** CLI usage hint: every target, most popular first. */
export const CLIENT_TARGETS = ORDERED_ADAPTERS.map((adapter) => adapter.name).join(' | ');

export function getClientAdapter(name: string): ClientAdapter | null {
  const normalized = String(name || '').toLowerCase().trim();
  if (!normalized) return null;
  return adapters[normalized] ?? getPluginClientAdapter(normalized) ?? null;
}

/** One message for "this id resolves to no hook". The roster is CORE + plugin
 *  rows: once packages contribute hooks, the built-in list alone would tell an
 *  operator their installed client does not exist. A retired id gets its own
 *  answer — "renamed to X" is actionable, "unknown" is not. */
function unknownClientMessage(name: string): string {
  const hint = retiredClientHint(name);
  if (hint) return hint;
  return `Unknown client '${name}'. Supported clients: ${getAllClientAdapters().map((a) => a.name).join(', ')}`;
}

export function getAllClientAdapters(): ClientAdapter[] {
  // Plugin rows ride AFTER the built-in ones: they are additive, and the
  // console's roster order must not reshuffle when a package is installed.
  const contributed = listPluginClientAdapters().sort(
    (a, b) =>
      (pluginClientRank(a.name) ?? Number.MAX_SAFE_INTEGER) - (pluginClientRank(b.name) ?? Number.MAX_SAFE_INTEGER) ||
      a.name.localeCompare(b.name)
  );
  return [...ORDERED_ADAPTERS, ...contributed];
}

/**
 * Roster SWR cache: one snapshot of every adapter status. Fresh window answers
 * from memory (the raw reads are cheap but the assemble fans out over every
 * config file); past the window the STALE snapshot answers instantly while one
 * background rebuild refreshes — and `refresh: true` (the Clients page's
 * manual button) bypasses the cache outright, since a click that says
 * "refresh" must never show yesterday's hook state.
 */
const rosterCache: { at: number; rows: ClientHookStatus[]; rebuild?: Promise<ClientHookStatus[]> } = { at: 0, rows: [] };
const ROSTER_FRESH_MS = 15_000;

/** Why a runtime in `CLIENT_RUNTIME_ORDER` still has no hook adapter. */
const METADATA_ONLY_REASONS: Partial<Record<RuntimeId, string>> = {
  'roo-code':
    'Roo Code CLI exposes no custom OpenAI-compatible endpoint setting, so no config hook can route it through OmniCellRouter.',
  cursor: 'Cursor traffic is hooked by the cursor-gateway package — install it from Plugins to enable routing.',
};

/** A client runtime with no hook adapter: its Clients roster row is read from
 *  the global metadata table's config paths (existence only, never hooked). */
async function metadataOnlyRow(id: RuntimeId): Promise<ClientHookStatus> {
  const meta = RUNTIME_METADATA[id];
  const candidates = meta.config ?? [];
  const existing = candidates.find((p) => fs.existsSync(p));
  const configPath = existing ?? candidates[0] ?? '';
  const artifacts = candidates
    .filter((p) => p !== configPath)
    .map((p) => ({ path: p, exists: fs.existsSync(p) }));
  let version: ClientHookStatus['version'];
  if (meta.versionCmd?.length) {
    const probe = await probeClientVersionState([...meta.versionCmd]);
    // A missing command is not an install verdict for a metadata-only row: the runtime may be
    // present through a desktop/IDE form whose CLI is not on PATH. Keep the badge absent instead
    // of printing "not installed"; `ok`/`unknown` are the probes that actually ran.
    if (probe.state !== 'missing') {
      version = {
        current: probe.version ?? null,
        state: probe.state,
        meetsMin: probe.state === 'ok' && !!probe.version,
      };
    }
  }
  return {
    name: id,
    displayName: meta.label,
    metadataOnly: true,
    hookKind: 'config',
    configPath,
    exists: !!existing,
    hooked: false,
    backupExists: false,
    details: METADATA_ONLY_REASONS[id] ?? '',
    modelSlots: [],
    ...(version ? { version } : {}),
    ...(artifacts.length > 0 ? { artifacts } : {}),
  };
}

async function buildRoster(): Promise<ClientHookStatus[]> {
  await ensurePluginClientAdapters();
  // The client product list leads the roster with metadata rows, but a registered hook
  // adapter can NEVER be dropped by that list: hooks outside `CLIENT_RUNTIME_ORDER` (kept
  // extras such as VS Code, WorkBuddy, Hermes, BrowserKitten, and package-contributed hooks)
  // ride AFTER it in their registry order.
  const productIds = new Set<string>(CLIENT_RUNTIME_ORDER);
  const entries: Array<{ id: string; adapter: ClientAdapter | null }> = [
    ...CLIENT_RUNTIME_ORDER.map((id) => ({ id: id as string, adapter: getClientAdapter(id) })),
    ...getAllClientAdapters()
      .filter((adapter) => !productIds.has(adapter.name))
      .map((adapter) => ({ id: adapter.name, adapter })),
  ];
  const rows = await Promise.all(
    entries.map(async ({ id, adapter }) => {
      if (!adapter) return { row: await metadataOnlyRow(id as RuntimeId), request: undefined };
      const meta = id in RUNTIME_METADATA ? RUNTIME_METADATA[id as RuntimeId] : undefined;
      const status = await adapter.getStatus();
      if (status.version) {
        // A hook that reported its OWN version fact KEEPS it. Packages detect
        // an install by BINARY PATH (a desktop app with no CLI on PATH), so an
        // engine probe of `versionCmd` could call an installed client "not
        // installed" — the one answer this protocol must never give. The engine
        // only fills the tri-state a package may have omitted.
        const current = status.version.current ?? null;
        const state = status.version.state ?? (current ? 'ok' : 'unknown');
        const min = adapter.minVersion ?? status.version.min;
        status.version = {
          current,
          state,
          ...(min ? { min } : {}),
          meetsMin: state === 'ok' && !!current && (!min || compareVersions(current, min) >= 0),
        };
      } else if (adapter.versionCmd) {
        // ALWAYS stamped once a hook declares a command: the tri-state `state`
        // is what lets the console say "not installed" honestly instead of
        // inferring it from an absent field (a probe that failed and a hook
        // that never declared one used to be indistinguishable).
        const probe = await probeClientVersionState(adapter.versionCmd);
        status.version = {
          current: probe.version,
          state: probe.state,
          ...(adapter.minVersion ? { min: adapter.minVersion } : {}),
          meetsMin:
            probe.state === 'ok' &&
            !!probe.version &&
            (!adapter.minVersion || compareVersions(probe.version, adapter.minVersion) >= 0),
        };
      }
      // Ownership + launch surface are the REGISTRY's facts, not the hook's:
      // which package provides the row, and which `ocr <verb>` commands it
      // publishes. Stamped here so no console table and no CLI constant has to
      // know a client id in advance.
      const pluginId = pluginIdForClient(adapter.name);
      const published = adapter.launchVerbs?.() ?? [];
      const launch = published.map((v) => v.verb);
      const launchAliases = published.flatMap((v) => v.aliases ?? []);
      return {
        status,
        row: {
          ...status,
          displayName: meta?.label ?? status.displayName,
          hookKind: adapter.hookKind,
          ...(adapter.icon ? { icon: adapter.icon } : {}),
          ...(adapter.shortName ? { shortName: adapter.shortName } : {}),
          ...(pluginId ? { pluginId } : {}),
          ...(adapter.catalogPlugin ? { catalogPlugin: adapter.catalogPlugin } : {}),
          ...(launch.length > 0 ? { launch } : {}),
          ...(launchAliases.length > 0 ? { launchAliases } : {}),
        } as ClientHookStatus,
        request: adapter.updateSource
          ? {
              client: adapter.name,
              source: adapter.updateSource,
              installed: status.version?.current ?? null,
              // A hooked client is the one whose version actually matters to
              // this install, so it is checked first.
              priority: status.hooked ? 0 : status.version?.state === 'ok' ? 1 : 2,
            }
          : undefined,
      };
    })
  );
  // Pure cache read (ADR-0047): a roster read never dials a registry — the
  // manual update-check button is the only trigger.
  const updates = getClientUpdateChecker().snapshotAll(
    rows.map((r) => r.request).filter((r): r is NonNullable<typeof r> => !!r)
  );
  for (const { row, request } of rows) {
    if (request) row.update = updates[request.client];
  }
  return rows.map((r) => r.row);
}

export function getAllClientStatuses(options?: { refresh?: boolean }): Promise<ClientHookStatus[]> {
  const publish = (build: Promise<ClientHookStatus[]>): Promise<ClientHookStatus[]> => {
    rosterCache.rebuild = build.then((rows) => {
      rosterCache.rows = rows;
      rosterCache.at = Date.now();
      rosterCache.rebuild = undefined;
      return rows;
    });
    return rosterCache.rebuild;
  };
  const hasSnapshot = rosterCache.at > 0;
  // Forced refresh and a cold cache both build inline; everything else
  // answers the snapshot immediately.
  if (options?.refresh || !hasSnapshot) return publish(buildRoster());
  if (Date.now() - rosterCache.at >= ROSTER_FRESH_MS && !rosterCache.rebuild) {
    // Background refresh: a failed rebuild never surfaces — the stale
    // snapshot stands until the next window.
    publish(buildRoster()).catch(() => {});
  }
  return Promise.resolve(rosterCache.rows);
}

/**
 * Drop the roster snapshot so the next read rebuilds it. The update checker
 * fills its OWN cache, but the stamped rows only change when the roster is
 * rebuilt — a manual check must not leave the console showing the old chips.
 */
export function invalidateRosterCache(): void {
  rosterCache.at = 0;
}

/**
 * Force a fresh "is there a newer version" check for every hook that declares
 * a source, and wait for the answers — the console's manual button. Hooked
 * clients still go first; nothing here installs or upgrades anything.
 */
export async function checkClientUpdatesNow(): Promise<Record<string, ClientUpdateInfo>> {
  await ensurePluginClientAdapters();
  // The installed version is what turns "newest published" into "you are
  // behind", so a cold cache is built first rather than answered with nulls.
  if (rosterCache.at === 0) await getAllClientStatuses();
  const rows = rosterCache.rows;
  const requests = getAllClientAdapters()
    .filter((adapter) => adapter.updateSource)
    .map((adapter) => {
      const row = rows.find((r) => r.name === adapter.name);
      return {
        client: adapter.name,
        source: adapter.updateSource!,
        installed: row?.version?.current ?? null,
        priority: row?.hooked ? 0 : 1,
      };
    });
  const out = await getClientUpdateChecker().checkNow(requests);
  invalidateRosterCache();
  return out;
}

/**
 * Every passthrough launch verb any hook (core or package) publishes, in
 * roster order. The CLI resolves `ocr <verb>` from here instead of importing a
 * client module, so a packaged adapter's verbs work exactly like a built-in
 * one's and the help text is generated from the same list.
 */
type LaunchVerbRow = {
  client: string;
  verb: string;
  /** Retired spellings — resolved explicitly, never dispatched (see `ClientLaunchVerb.aliases`). */
  aliases?: string[];
  script: string;
  detached: boolean;
  summary?: string;
  missingHint?: string;
};

export function listLaunchVerbs(): LaunchVerbRow[] {
  const verbs: LaunchVerbRow[] = [];
  for (const adapter of getAllClientAdapters()) {
    for (const v of adapter.launchVerbs?.() ?? []) {
      const { aliases, ...row } = v;
      verbs.push({ client: adapter.name, ...row, ...(aliases && aliases.length > 0 ? { aliases } : {}) });
    }
  }
  return verbs;
}

/** One launch verb by name, or undefined when nobody publishes it. A retired
 *  alias names nobody here: it resolves only through `currentLaunchVerb`. */
export function findLaunchVerb(verb: string) {
  const key = String(verb ?? '').trim();
  return listLaunchVerbs().find((v) => v.verb === key);
}

/** The CURRENT spelling of a launch verb, whether `verb` is that spelling or a
 *  retired alias (`agy` → `antigravity-cli`), or undefined when nobody
 *  publishes either. Calls that must refuse a retired spelling use this. */
export function currentLaunchVerb(verb: string): string | undefined {
  const key = String(verb ?? '').trim().toLowerCase();
  if (!key) return undefined;
  for (const v of listLaunchVerbs()) {
    if (v.verb === key) return key;
    if ((v.aliases ?? []).includes(key)) return v.verb;
  }
  return undefined;
}

export async function setupClient(
  name: string,
  options?: Parameters<ClientAdapter['setup']>[0],
  meta?: { autoResync?: boolean },
): Promise<ClientActionResult> {
  // Plugin-contributed hooks (e.g. the packaged OpenCode proxy mode) are only
  // resolvable once the plugin host has run in this process.
  await ensurePluginClientAdapters();
  const adapter = getClientAdapter(name);
  if (!adapter) {
    return {
      success: false,
      message: unknownClientMessage(name),
    };
  }
  // Hook exclusivity is package-declared (`ClientAdapter.exclusiveWith`, one
  // side naming the other is enough): enabling this hook replaces every
  // installed, actually-hooked sibling — the ones this hook names, and any
  // installed hook that names this one — so `hooked` status never shows both
  // at once. The sibling teardown runs AFTER this hook's own setup succeeds,
  // so a refused setup leaves the previous mode intact; when the sibling
  // teardown fails, the new hook is rolled back (unless it was already hooked
  // before the call) and the failure is returned. A successful replacement
  // reports `exclusive_teardown` so the operator knows a mode was switched.
  const siblingIds = new Set<string>(adapter.exclusiveWith ?? []);
  for (const other of getAllClientAdapters()) {
    if (other !== adapter && (other.exclusiveWith ?? []).includes(adapter.name)) siblingIds.add(other.name);
  }
  const hookedSiblings: ClientAdapter[] = [];
  for (const sibling of siblingIds) {
    const siblingAdapter = getClientAdapter(sibling);
    if (!siblingAdapter || siblingAdapter === adapter) continue;
    if ((await siblingAdapter.getStatus()).hooked) hookedSiblings.push(siblingAdapter);
  }
  let wasHooked = false;
  if (hookedSiblings.length > 0) wasHooked = (await adapter.getStatus()).hooked;
  const result = await adapter.setup(options);
  if (!result.success) return result;
  // A hook flip invalidates the roster snapshot: the next read rebuilds.
  rosterCache.at = 0;
  const replaced: ClientAdapter[] = [];
  for (const sibling of hookedSiblings) {
    const r = await teardownClient(sibling.name).catch((err: unknown) => ({
      success: false,
      message: err instanceof Error ? err.message : String(err),
    }));
    if (!r.success) {
      rosterCache.at = 0;
      let rollbackNote = '';
      if (!wasHooked) {
        const back = await adapter.teardown().catch((err: unknown) => ({
          success: false,
          message: err instanceof Error ? err.message : String(err),
        }));
        if (!back.success) rollbackNote = ` (rollback of ${adapter.name} also failed: ${back.message})`;
      }
      const kept = wasHooked ? 'both hooks remain enabled' : `${adapter.name} was rolled back`;
      const removedNote = replaced.length > 0
        ? `; already removed: ${replaced.map((s) => s.displayName).join(', ')}`
        : '';
      return {
        success: false,
        message: `Cannot switch to ${adapter.displayName}: removing the previous ${sibling.displayName} hook failed (${r.message}); ${kept}${removedNote}${rollbackNote}`,
      };
    }
    replaced.push(sibling);
  }
  // The success moment is also the client's hook-up timestamp — the activity
  // ledger's fallback sort key, so a freshly hooked client floats up before
  // it has sent any traffic. Stamped only after the switch completed: a
  // failed teardown that rolled the new hook back is not a setup.
  // Background metadata resyncs must not make every hooked client look
  // freshly set up (lastSetupAt drives roster ordering).
  if (!meta?.autoResync) noteClientSetup(name);
  if (replaced.length === 0) return result;
  const warnings: ClientActionWarning[] = [
    ...(result.warnings ?? []),
    ...replaced.map((s) => ({ code: 'exclusive_teardown' as const, params: { client: s.displayName } })),
  ];
  return { ...result, warnings };
}
export async function teardownClient(
  name: string,
  options?: Parameters<ClientAdapter['teardown']>[0]
): Promise<ClientActionResult> {
  await ensurePluginClientAdapters();
  const adapter = getClientAdapter(name);
  if (!adapter) {
    return {
      success: false,
      message: unknownClientMessage(name),
    };
  }
  const result = await adapter.teardown(options);
  if (result.success) rosterCache.at = 0;
  return result;
}
