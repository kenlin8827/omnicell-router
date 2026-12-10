import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ClientAdapter,
  createBackup,
  describeBackup,
  restoreBackup,
  defaultGatewayPort,
  safeReadJson,
  probeClientVersionState,
  type ClientVersionProbe,
} from './base.js';
import { renameWithRetry } from '../../utils/atomic-write.js';
import { ClientArtifact, ClientHookStatus, VIRTUAL_AUTO_IDS } from '../types.js';
import { compareVersions, parseVersion } from '../../utils/semver.js';
import { probePathDirs, runCommand } from '../../utils/run-command.js';
import { composeHookModelIds, resolveClientModelMeta } from './model-meta.js';
/**
 * Hook target: Cline (VS Code extension 4.x / CLI 3.x, `cline/cline`). Since
 * the file-backed store migration, VSCode, CLI and JetBrains share ONE storage
 * layer under `~/.cline/data/` (vendor `.clinerules/storage.md`, measured
 * 2026-12) — the per-IDE `globalStorage/saoudrizwan.claude-dev` blobs are only
 * the legacy lane the migration copies FROM, so hooking `~/.cline` covers every
 * host. Two files, both strict machine-written JSON (never JSONC):
 *
 * - `settings/providers.json` — `StoredProviderSettings`: `{ version, modes,
 *   providers: { <id>: { settings, updatedAt, tokenSource } } }` plus the
 *   `lastUsedProvider` pin that selects the active entry. We register our OWN
 *   provider under the custom id `omnicell-router` (baseUrl + apiKey + model,
 *   protocol openai-chat): the vendor's `registerProviderSettingsProvider`
 *   only materializes a DISTINCT provider card for non-built-in ids, and the
 *   user's own `openai-compatible` entry stays untouched.
 * - `settings/models.json` — `StoredModelsFile` (`version: 1`, per-provider
 *   model records plus the `provider` card block the settings UI renders):
 *   entries register into the picker, and an entry's `id` field overrides its
 *   JSON key as the model id sent upstream. We key ours `omnicell-router-<id>`
 *   so ownership is detectable for teardown without a sidecar.
 *
 * Both vendor files treat an unreadable file as an empty registry on READS but
 * warn that a writer persisting that emptiness destroys user data — this
 * adapter refuses to write instead. Teardown is restore-then-strip (kimi
 * pattern): a repeat-setup backup snapshots the already-hooked file, so
 * restore alone would leave the hook in place.
 */

/**
 * The CUSTOM provider id this hook registers. Deliberately NOT a built-in
 * id: the vendor's `registerProviderSettingsProvider` returns early for
 * built-in ids, so only a custom id materializes a DISTINCT provider card
 * in the settings UI (source "file", named by the models.json `provider`
 * block). Hooking the built-in `openai-compatible` silently edits its
 * settings instead — that was the first generation and is detected and
 * cleaned below.
 */
const OCR_PROVIDER_ID = 'omnicell-router';
/** First-generation hook target: the BUILT-IN `openai-compatible` entry. */
const LEGACY_PROVIDER_ID = 'openai-compatible';
/** Loopback base URL, any port: our hook, whatever port the gateway actually
 * listens on (the config default can drift from what setup wrote). */
const LOOPBACK_BASE_URL_RE = /^https?:\/\/127\.0\.0\.1/;
/** The legacy hook's identifying pair: the vendor's own openai-compatible
 * entry never sits on loopback, and `protocol` was a key only our old writer
 * emitted for it. Both together = safe to strip; one alone = leave alone. */
const isLegacyHook = (settings: Record<string, unknown> | undefined): boolean =>
  typeof settings?.baseUrl === 'string' &&
  LOOPBACK_BASE_URL_RE.test(settings.baseUrl) &&
  typeof settings.protocol === 'string';

const MODEL_KEY_PREFIX = 'omnicell-router-';

/**
 * Extension folder prefix the VS Code-family hosts install Cline under:
 * `saoudrizwan.claude-dev-<version>` (tails may add a platform segment,
 * e.g. `-win32-x64`).
 */
const EXTENSION_PREFIX = 'saoudrizwan.claude-dev-';
/**
 * Compatibility floor: deliberately NONE. Cline ships TWO version lines that
 * both honor the `~/.cline/data` contract — the VS Code extension (4.x) and
 * the desktop app / CLI (3.x, self-reported by `cline-cli.exe --version`;
 * the EXE/registry ProductVersion tokens 0.0.51 / 1.4.2 are installer noise).
 * One floor cannot compare across lines, so no version gate is declared.
 */
/**
 * Well-known desktop-app CLI locations per platform (vendor build script:
 * the Tauri externalBin is named `cline-cli`): the Windows NSIS install
 * (`%LOCALAPPDATA%\Cline`, verified 2026-12) and the macOS bundle the
 * Homebrew cask `cline-app` installs. Linux has no desktop app — the empty
 * list is the honest answer there, the npm CLI is reached via PATH.
 */
export function clineDesktopCliCandidates(
  platform: NodeJS.Platform,
  home: string,
  localAppData?: string
): string[] {
  if (platform === 'win32') {
    return [
      path.join(localAppData?.trim() || path.join(home, 'AppData', 'Local'), 'Cline', 'cline-cli.exe'),
    ];
  }
  if (platform === 'darwin') {
    return ['/Applications/Cline.app/Contents/MacOS/cline-cli'];
  }
  return [];
}
/**
 * Highest Cline version installed across the VS Code-family extension roots,
 * or null. The folder's `package.json` carries the authoritative version; the
 * folder tail is the fallback for a manifest we cannot read.
 */
export function detectClineExtensionVersion(roots: string[]): string | null {
  let newest: string | null = null;
  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(EXTENSION_PREFIX)) continue;
      const manifest = safeReadJson(path.join(root, entry.name, 'package.json'));
      const tail = entry.name.slice(EXTENSION_PREFIX.length);
      const version =
        typeof manifest?.version === 'string' && parseVersion(manifest.version)
          ? manifest.version
          : tail;
      if (!parseVersion(version)) continue;
      if (!newest || compareVersions(version, newest) > 0) newest = version;
    }
  }
  return newest;
}

interface StoredProviderSettingsEntry {
  settings: Record<string, unknown>;
  updatedAt?: string;
  tokenSource?: string;
}

interface StoredProviderSettings {
  version?: number;
  lastUsedProvider?: string;
  modes?: Record<string, unknown>;
  providers: Record<string, StoredProviderSettingsEntry>;
}

interface StoredModelsFile {
  version?: number;
  providers: Record<
    string,
    {
      /** The card the vendor's settings UI renders; kept in step with providers.json. */
      provider?: { name?: string; baseUrl?: string; defaultModelId?: string; protocol?: string };
      models?: Record<string, Record<string, unknown>>;
    }
  >;
}

export class ClineClientAdapter implements ClientAdapter {
  name = 'cline' as const;
  hookKind = 'config' as const;
  displayName = 'Cline';
  // Deliberately NO `minVersion` / `updateSource`: the two product lines (see
  // the floor comment above) share one hook and cannot share one floor or one
  // release channel — the desktop app updates itself, and a github chip built
  // for the extension's 4.x line would read as a false upgrade prompt on a
  // 3.x desktop install. Silence beats a guessed channel (ADR-0047).

  /** VS Code-family extension roots Cline installs into. VSCodium and
   *  Antigravity (vendor's Open VSX targets) sit beside the others; a missing
   *  root just reads as empty. */
  extensionRoots(): string[] {
    const home = os.homedir();
    return ['.vscode', '.vscode-insiders', '.vscode-oss', '.cursor', '.windsurf', '.vscodium', '.antigravity']
      .map(dir => path.join(home, dir, 'extensions'));
  }

  /**
   * The desktop app / CLI probe: the vendor's own `--version` banner, through
   * the shared tri-state probe (10-min cache). PATH first — that covers the
   * `npm i -g cline` install, the ONLY CLI path on Linux (there is no Linux
   * desktop app) — then the two desktop layouts (vendor build script: the
   * externalBin is named `cline-cli`): the Windows install we verified and
   * the macOS bundle the Homebrew cask installs. null = no desktop CLI on
   * this machine — the row carries NO version fact, never a "not installed"
   * verdict (the hook's store may still be live under a host this probe
   * does not know).
   */
  async desktopCliProbe(): Promise<ClientVersionProbe | null> {
    const probe = await probeClientVersionState(['cline', '--version']);
    if (probe.state !== 'missing') return probe;
    for (const exe of clineDesktopCliCandidates(process.platform, os.homedir(), process.env.LOCALAPPDATA)) {
      if (!fs.existsSync(exe)) continue;
      const local = await probeClientVersionState([exe, '--version']);
      if (local.state !== 'missing') return local;
    }
    return null;
  }

  /**
   * The vendor's Hub daemon loads models.json at most once per process
   * (`ensureCustomProvidersLoadedSync`), and its settings reads feed an
   * in-memory provider registry — a takeover written under a RUNNING Hub
   * stays invisible to the UI until the daemon restarts. Bounce it through
   * the vendor's own commands when one is running. Best-effort: any failure
   * is non-fatal (the next app start picks the files up anyway).
   */
  async refreshClineHub(): Promise<void> {
    const exe =
      clineDesktopCliCandidates(process.platform, os.homedir(), process.env.LOCALAPPDATA).find(p =>
        fs.existsSync(p)
      ) ?? 'cline';
    const opts = { pathDirs: probePathDirs() };
    const status = await runCommand(exe, ['hub', 'status'], 5000, opts);
    if (!status.ok || !/"running"\s*:\s*true/.test(status.stdout)) return;
    await runCommand(exe, ['hub', 'stop'], 5000, opts);
    await runCommand(exe, ['hub', 'ensure'], 10000, opts);
  }


  getConfigPath(): string {
    return path.join(os.homedir(), '.cline', 'data', 'settings', 'providers.json');
  }

  /** Companion model registry the vendor's own settings UI writes user rows into. */
  private modelsPath(): string {
    return path.join(path.dirname(this.getConfigPath()), 'models.json');
  }

  private readJson<T extends object>(filePath: string): T | null {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
    } catch {
      return null;
    }
  }

  private writeJson(filePath: string, data: object): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.ocr`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    renameWithRetry(tmp, filePath);
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const exists = fs.existsSync(configPath);
    let hooked = false;
    let details = 'No Cline provider settings detected';
    let mainValue: string | undefined;
    let extras: string[] | undefined;

    if (exists) {
      const data = this.readJson<StoredProviderSettings>(configPath);
      if (data) {
        const entry = data.providers?.[OCR_PROVIDER_ID];
        const baseUrl = entry?.settings?.baseUrl;
        if (typeof baseUrl === 'string' && LOOPBACK_BASE_URL_RE.test(baseUrl)) {
          hooked = true;
          details = `Routed to OmniCellRouter gateway (${baseUrl}, openai-chat)`;
          const model = entry?.settings?.model;
          mainValue = typeof model === 'string' && model ? model : undefined;
          extras = this.managedExtras();
        } else if (isLegacyHook(data.providers?.[LEGACY_PROVIDER_ID]?.settings)) {
          // First generation: the built-in openai-compatible entry was edited
          // in place. Still routing — report it, setup migrates it.
          hooked = true;
          details = 'Routed to OmniCellRouter gateway (legacy openai-compatible hook — re-apply to upgrade)';
          const model = data.providers?.[LEGACY_PROVIDER_ID]?.settings?.model;
          mainValue = typeof model === 'string' && model ? model : undefined;
          extras = this.managedExtras();
        } else {
          details = 'Direct provider configuration';
        }
      } else {
        details = 'Config exists but could not be parsed as JSON — fix it manually, then re-apply';
      }
    }

    const artifacts: ClientArtifact[] = [
      { path: this.modelsPath(), exists: fs.existsSync(this.modelsPath()) },
    ];

    // Adapter-owned version fact (workbuddy pattern), two product lines:
    // the extension reads from the install layout; absent that, the desktop
    // app / CLI self-reports through `--version` (tri-state — an installed
    // CLI that fails to answer stays `unknown`, never "not installed").
    // Neither found → NO version fact; the shared store may still be live
    // under a host this probe does not know.
    const installed = detectClineExtensionVersion(this.extensionRoots());
    let version: ClientHookStatus['version'];
    if (installed) {
      version = { current: installed, state: 'ok', meetsMin: true };
    } else {
      const cli = await this.desktopCliProbe();
      if (cli) {
        version = {
          current: cli.version ?? null,
          state: cli.state,
          meetsMin: cli.state === 'ok' && !!cli.version,
        };
      }
    }

    return {
      name: this.name,
      displayName: this.displayName,
      configPath,
      exists,
      hooked,
      backupExists: fs.existsSync(`${configPath}.bak.ocr`),
      details,
      ...(version ? { version } : {}),
      modelSlots: [{ key: 'main', value: mainValue, default: 'auto' }],
      extraModels: extras,
      artifacts,
    };
  }


  /** Model-entry keys this adapter owns, mapped to the ids they carry. */
  private managedEntries(models: Record<string, Record<string, unknown>> | undefined): Map<string, string> {
    const owned = new Map<string, string>();
    for (const [key, entry] of Object.entries(models || {})) {
      if (!key.startsWith(MODEL_KEY_PREFIX)) continue;
      owned.set(key, typeof entry?.id === 'string' && entry.id ? entry.id : key.slice(MODEL_KEY_PREFIX.length));
    }
    return owned;
  }

  private managedExtras(): string[] | undefined {
    const registry = this.readJson<StoredModelsFile>(this.modelsPath());
    if (!registry) return undefined;
    // Current generation under our own id; a legacy hook kept its rows under
    // the built-in id until setup migrates them.
    const owned = this.managedEntries(
      registry.providers?.[OCR_PROVIDER_ID]?.models ??
        registry.providers?.[LEGACY_PROVIDER_ID]?.models
    );
    const mainId = owned.get(`${MODEL_KEY_PREFIX}main`);
    const ids = [...owned.values()].filter(id => !VIRTUAL_AUTO_IDS.has(id) && id !== mainId);
    return ids.length > 0 ? ids : undefined;
  }

  async setup(options?: {
    port?: number;
    models?: Record<string, string>;
    apiKey?: string;
    contextWindow?: number;
    extraModels?: string[];
    /** Follow mode: the virtual tier subset the selected key's policy admits. */
    virtualModels?: string[];
  }): Promise<{ success: boolean; message: string }> {
    const configPath = this.getConfigPath();
    const port = options?.port || defaultGatewayPort();
    const targetUrl = `http://127.0.0.1:${port}/v1`;
    const apiKey = options?.apiKey?.trim();
    if (!apiKey) {
      return { success: false, message: 'Cline takeover requires a gateway API key (the provider entry carries it)' };
    }

    // The vendor treats an unreadable store as empty on reads; a writer
    // persisting that emptiness destroys the user's providers — refuse instead.
    let data: StoredProviderSettings;
    if (fs.existsSync(configPath)) {
      const parsed = this.readJson<StoredProviderSettings>(configPath);
      if (parsed === null || !parsed.providers || typeof parsed.providers !== 'object') {
        return { success: false, message: `Could not parse JSON at ${configPath}; refusing to overwrite` };
      }
      data = parsed;
      createBackup(configPath);
    } else {
      data = { version: 1, modes: {}, providers: {} };
    }
    // The companion registry gets the same discipline: a first-snapshot
    // backup (teardown restores the user's original bytes verbatim) and a
    // refusal to persist the empty registry over a file we cannot parse.
    const modelsPath = this.modelsPath();
    const existingModels = fs.existsSync(modelsPath)
      ? this.readJson<StoredModelsFile>(modelsPath)
      : null;
    if (fs.existsSync(modelsPath) && existingModels === null) {
      return { success: false, message: `Could not parse JSON at ${modelsPath}; refusing to overwrite` };
    }
    const modelsFile = existingModels ?? { version: 1, providers: {} };
    if (fs.existsSync(modelsPath)) {
      createBackup(modelsPath);
    }

    // Shared composition: main leads, the (scoped) tier block follows, extras
    // close the list — tier chips migrate out of the block, never lost. The
    // models.json registry is what the picker reads, so the tier aliases stay
    // switchable in-client.
    const { main, virtuals, extras } = composeHookModelIds(options?.models?.main, options);

    const meta = await resolveClientModelMeta([...new Set([main, ...virtuals, ...extras])]);
    const modelEntry = (modelId: string): Record<string, unknown> => {
      const m = meta[modelId];
      const entry: Record<string, unknown> = {
        id: modelId,
        ...(m?.name ? { name: m.name } : {}),
        ...(m?.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(m?.maxTokens ? { maxTokens: m.maxTokens } : {}),
        // Cline's runtime reads a PARTIAL overlay fail-open: an absent flag
        // lands as "reasoning capable". Only an explicit false denies it, so
        // non-reasoning models must say so; reasoning models stay silent.
        ...(m && !m.reasoning ? { supportsReasoning: false } : {}),
        ...(m?.input?.includes('image') ? { supportsVision: true } : {}),
      };
      return entry;
    };

    // First-generation migration: our old hook edited the BUILT-IN
    // `openai-compatible` entry in place (loopback baseUrl + `protocol`).
    // That never renders a provider card and it holds the user's own id
    // hostage — delete the legacy entry and its model rows; the entry is
    // wholly ours by the identifying pair, the user's data was never in it.
    const legacySettings = data.providers[LEGACY_PROVIDER_ID]?.settings as Record<string, unknown> | undefined;
    let migrated = false;
    if (isLegacyHook(legacySettings)) {
      // The first-snapshot backup holds the user's ORIGINAL openai-compatible
      // entry (the hook hijacked it in place). Restore it when the backup's
      // copy is not itself a hook (a later backup could be); else drop ours.
      const backupPath = `${configPath}.bak.ocr`;
      const backup = fs.existsSync(backupPath)
        ? this.readJson<StoredProviderSettings>(backupPath)
        : null;

      const original = backup?.providers?.[LEGACY_PROVIDER_ID];
      const originalEntry =
        original && !isLegacyHook(original.settings as Record<string, unknown> | undefined)
          ? original
          : undefined;
      if (originalEntry) {
        data.providers[LEGACY_PROVIDER_ID] = originalEntry;
      } else {
        delete data.providers[LEGACY_PROVIDER_ID];
      }
      if (data.lastUsedProvider === LEGACY_PROVIDER_ID) delete data.lastUsedProvider;
      migrated = true;
    }
    const modelsBackupPath = `${modelsPath}.bak.ocr`;
    const modelsBackup = fs.existsSync(modelsBackupPath)
      ? this.readJson<StoredModelsFile>(modelsBackupPath)
      : null;
    const legacyModelsEntry = modelsBackup?.providers?.[LEGACY_PROVIDER_ID];
    if (
      migrated &&
      legacyModelsEntry &&
      !(typeof legacyModelsEntry.provider?.baseUrl === 'string' && LOOPBACK_BASE_URL_RE.test(legacyModelsEntry.provider.baseUrl))
    ) {
      // Restore the user's original model rows / card block for the built-in
      // id the same way (their alicode row must survive the migration).
      modelsFile.providers[LEGACY_PROVIDER_ID] = legacyModelsEntry;
    }


    // Models registry: strip our rows (current id + legacy residue), then
    // write main + virtuals + extras under OUR id.
    for (const id of [OCR_PROVIDER_ID, LEGACY_PROVIDER_ID]) {
      const slotModels = modelsFile.providers[id]?.models;
      if (!slotModels) continue;
      for (const key of this.managedEntries(slotModels).keys()) delete slotModels[key];
      if (Object.keys(slotModels).length === 0) delete modelsFile.providers[id].models;
      // A legacy provider card pointing at loopback is our write too.
      const block = modelsFile.providers[id]?.provider;
      if (id === LEGACY_PROVIDER_ID && typeof block?.baseUrl === 'string' && LOOPBACK_BASE_URL_RE.test(block.baseUrl)) {
        delete modelsFile.providers[id].provider;
      }
      if (modelsFile.providers[id] && Object.keys(modelsFile.providers[id]).length === 0) {
        delete modelsFile.providers[id];
      }
    }
    const models: Record<string, Record<string, unknown>> = {};
    models[`${MODEL_KEY_PREFIX}main`] = modelEntry(main);
    for (const id of virtuals) models[`${MODEL_KEY_PREFIX}${id}`] = modelEntry(id);
    for (const id of extras) models[`${MODEL_KEY_PREFIX}${id}`] = modelEntry(id);
    // The `provider` card block is what the settings UI renders for our row
    // (name / baseUrl / defaultModelId); complete metadata is also what makes
    // the vendor register the provider itself, not just its models.
    modelsFile.providers[OCR_PROVIDER_ID] = {
      ...modelsFile.providers[OCR_PROVIDER_ID],
      provider: {
        name: 'OmniCellRouter',
        baseUrl: targetUrl,
        defaultModelId: main,
        protocol: 'openai-chat',
      },
      models,
    };
    this.writeJson(this.modelsPath(), modelsFile);

    // Provider settings: register our entry and pin it active.
    data.providers[OCR_PROVIDER_ID] = {
      settings: {
        provider: OCR_PROVIDER_ID,
        baseUrl: targetUrl,
        apiKey,
        model: main,
        protocol: 'openai-chat',
      },
      updatedAt: new Date().toISOString(),
      tokenSource: 'manual',
    };
    data.lastUsedProvider = OCR_PROVIDER_ID;
    this.writeJson(configPath, data);
    // Make the takeover visible immediately: a running Hub holds its
    // models.json registration in memory until it restarts.
    await this.refreshClineHub();

    const backupNote = describeBackup(configPath);
    return {
      success: true,
      message: `Cline configured to route via OCR (provider '${OCR_PROVIDER_ID}'${migrated ? ', legacy openai-compatible hook removed' : ''}, ${targetUrl}, ${1 + virtuals.length + extras.length} model entr${virtuals.length + extras.length === 0 ? 'y' : 'ies'}, default: ${main}).${backupNote}`,
    };
  }

  async teardown(): Promise<{ success: boolean; message: string }> {
    const configPath = this.getConfigPath();
    if (!fs.existsSync(configPath)) {
      return { success: false, message: `Configuration file not found at ${configPath}` };
    }

    const restored = restoreBackup(configPath);
    const restoredModels = restoreBackup(this.modelsPath());
    const data = this.readJson<StoredProviderSettings>(configPath);
    if (data === null || !data.providers || typeof data.providers !== 'object') {
      return { success: false, message: `Could not parse Cline provider settings at ${configPath}` };
    }

    // Restore-then-strip (kimi pattern): a repeat-setup backup snapshots the
    // already-hooked file, so restore alone would leave the hook in place.
    // Without a backup our entries are ours end to end and simply deleted —
    // ours under the custom id, plus first-generation residue on the built-in
    // id (identified by the loopback+protocol pair; never the user's own data).
    const ours = data.providers[OCR_PROVIDER_ID];
    let removedEntry = false;
    if (typeof ours?.settings?.baseUrl === 'string' && LOOPBACK_BASE_URL_RE.test(ours.settings.baseUrl)) {
      delete data.providers[OCR_PROVIDER_ID];
      removedEntry = true;
    }
    if (isLegacyHook(data.providers[LEGACY_PROVIDER_ID]?.settings as Record<string, unknown> | undefined)) {
      delete data.providers[LEGACY_PROVIDER_ID];
      removedEntry = true;
    }
    if (removedEntry && data.lastUsedProvider === OCR_PROVIDER_ID) {
      delete data.lastUsedProvider;
    }
    // Only write when something was actually stripped: with a backup the
    // restore already put the user's original bytes back, and rewriting the
    // parsed tree would reformat them.
    if (removedEntry) {
      this.writeJson(configPath, data);
    }

    let removedModels = false;
    for (const id of [OCR_PROVIDER_ID, LEGACY_PROVIDER_ID]) {
      const modelsFile = this.readModelsFile();
      const entry = modelsFile.providers[id];
      if (!entry) continue;
      const owned = this.managedEntries(entry.models);
      // The whole custom-id entry is ours; on the legacy id only prefix-owned
      // rows go, and a loopback card block is our write too.
      if (id === OCR_PROVIDER_ID) {
        delete modelsFile.providers[id];
        removedModels = true;
        this.writeJson(this.modelsPath(), modelsFile);
        continue;
      }
      const block = entry.provider;
      const legacyCard = typeof block?.baseUrl === 'string' && LOOPBACK_BASE_URL_RE.test(block.baseUrl);
      if (owned.size === 0 && !legacyCard) continue;
      for (const key of owned.keys()) delete entry.models?.[key];
      if (legacyCard) delete entry.provider;
      if (Object.keys(entry).length === 0) delete modelsFile.providers[id];
      this.writeJson(this.modelsPath(), modelsFile);
      removedModels = true;
    }
    // Same visibility rule as setup: a running Hub holds the (now removed)
    // registration until it restarts.
    await this.refreshClineHub();

    return {
      success: true,
      message: restored || restoredModels || removedModels
        ? `Cline configuration restored from backup (${configPath}.bak.ocr)`
        : 'Cline configuration decoupled from OCR. Reverted to standard configuration.',
    };
  }

  /** Tolerant registry read: absent or unparsable answers the vendor's own
   *  "empty registry" for reads — but setup refuses a PARSE FAIL on the main
   *  providers.json above, and teardown only strips prefix-owned keys, so no
   *  write path ever persists that emptiness over user data. */
  private readModelsFile(): StoredModelsFile {
    const parsed = this.readJson<StoredModelsFile>(this.modelsPath());
    if (parsed && parsed.providers && typeof parsed.providers === 'object') {
      return { version: parsed.version ?? 1, providers: parsed.providers };
    }
    return { version: 1, providers: {} };
  }
}
