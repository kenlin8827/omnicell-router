import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ClientAdapter,
  ClientActionResult,
  createBackup,
  defaultGatewayPort,
  restoreBackup,
  safeReadJson,
  safeWriteJson,
} from './base.js';
import { composeHookModelIds } from './model-meta.js';
import { ClientHookStatus, VIRTUAL_AUTO_IDS } from '../types.js';
import { getOcrHomeDir } from '../paths.js';
import { runCommand } from '../../utils/run-command.js';
import {
  decryptSafeStorage,
  encryptSafeStorage,
  isSafeStorageAvailable,
} from './safe-storage.js';

/**
 * Hook target: the Grok Build desktop IDE (formerly Cursor). BYOK lives in
 * the Electron `state.vscdb` store, not a JSON file:
 *
 * - Base URL + enable flag: `openAIBaseUrl` / `useOpenAIKey` on the
 *   `applicationUser` JSON blob.
 * - Custom models: `aiSettings.userAddedModels` + `modelOverrideEnabled`.
 * - API key: `secret://cursorAuth/openAIKey` (Electron safeStorage) and the
 *   legacy plaintext cell `cursorAuth/openAIKey`.
 *
 * The TUI (`grok`, `~/.grok/config.toml`) is a different product surface and
 * stays on the `grok` hook. Desktop BYOK requests are issued by Grok Build's
 * own servers, so a loopback gateway URL is reachable only when that install
 * calls locally — the setup message names that constraint.
 *
 * A running IDE rewrites this store from memory on exit, so a positive
 * process detection is a consent stop (`ide_running`). The probe fails open.
 */

export const APPLICATION_USER_KEY =
  'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser';
export const AUTH_OPENAI_KEY = 'cursorAuth/openAIKey';
export const AUTH_OPENAI_KEY_SECRET = 'secret://cursorAuth/openAIKey';

const LOOPBACK_BASE_RE = /^https?:\/\/127\.0\.0\.1:\d+\/v1\/?$/;
const PRODUCT_FOLDERS = ['Grok Build', 'Cursor'] as const;
const RUNNING_NAMES_WIN = ['Grok Build.exe', 'Cursor.exe'] as const;
const COMPOSER_MODE = 'composer';

type JsonRecord = Record<string, unknown>;

interface Sidecar {
  baseUrl: string;
  addedModels: string[];
  previousOpenAIBaseUrl: string | null;
  previousUseOpenAIKey: boolean | null;
  previousComposerModel: string | null;
  previousPlaintextKey: string | null;
  previousSecretCell: string | null;
}

interface StoreSnapshot {
  blob: JsonRecord;
  exists: boolean;
  plaintextKey: string;
  secretCell: string;
}

let runningProbeForTests: (() => boolean | Promise<boolean>) | undefined;

/** Test seam: pin the running-IDE probe so the suite never depends on a live desktop app. */
export function setGrokBuildRunningProbe(probe: (() => boolean | Promise<boolean>) | undefined): void {
  runningProbeForTests = probe;
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cellText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item ?? '').trim()).filter(Boolean) : [];
}

function dedupe(ids: readonly string[]): string[] {
  return [...new Set(ids.filter(Boolean))];
}

/** User-data folder that holds `User/globalStorage/state.vscdb`. */
export function grokBuildUserDataDir(
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  folder: (typeof PRODUCT_FOLDERS)[number] = 'Cursor',
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, folder);
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', folder);
  }
  const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
  return path.join(configHome, folder);
}

export function grokBuildStateDbPath(
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidates = PRODUCT_FOLDERS.map((folder) =>
    path.join(grokBuildUserDataDir(platform, home, env, folder), 'User', 'globalStorage', 'state.vscdb'),
  );
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[candidates.length - 1];
}

/** Chromium `Local State` sits three levels above `state.vscdb`. */
export function grokBuildLocalStatePath(dbPath: string): string {
  return path.join(path.dirname(path.dirname(path.dirname(path.resolve(dbPath)))), 'Local State');
}

function sidecarPath(): string {
  return path.join(getOcrHomeDir(), 'clients', 'grok-build-byok.json');
}

function readSidecar(): Sidecar | null {
  const parsed = safeReadJson(sidecarPath());
  if (!isRecord(parsed) || typeof parsed.baseUrl !== 'string') return null;
  return {
    baseUrl: parsed.baseUrl,
    addedModels: stringList(parsed.addedModels),
    previousOpenAIBaseUrl: typeof parsed.previousOpenAIBaseUrl === 'string' ? parsed.previousOpenAIBaseUrl : null,
    previousUseOpenAIKey: typeof parsed.previousUseOpenAIKey === 'boolean' ? parsed.previousUseOpenAIKey : null,
    previousComposerModel: typeof parsed.previousComposerModel === 'string' ? parsed.previousComposerModel : null,
    previousPlaintextKey: typeof parsed.previousPlaintextKey === 'string' ? parsed.previousPlaintextKey : null,
    previousSecretCell: typeof parsed.previousSecretCell === 'string' ? parsed.previousSecretCell : null,
  };
}

function writeSidecar(sidecar: Sidecar): void {
  fs.mkdirSync(path.dirname(sidecarPath()), { recursive: true });
  safeWriteJson(sidecarPath(), sidecar);
}

function dropSidecar(): void {
  const file = sidecarPath();
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

function dropWal(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    const sibling = `${dbPath}${suffix}`;
    if (fs.existsSync(sibling)) {
      try {
        fs.unlinkSync(sibling);
      } catch {
        /* a live IDE still holds the WAL; the consent gate is the real guard */
      }
    }
  }
}

async function openDb(dbPath: string, readonly: boolean): Promise<import('bun:sqlite').Database> {
  const { Database } = await import('bun:sqlite');
  const db = new Database(dbPath, { readonly, create: false });
  db.run('PRAGMA busy_timeout = 5000');
  return db;
}

async function checkpoint(dbPath: string): Promise<void> {
  if (!fs.existsSync(dbPath)) return;
  const db = await openDb(dbPath, false);
  try {
    db.run('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

async function readValue(dbPath: string, key: string): Promise<string> {
  const db = await openDb(dbPath, true);
  try {
    const row = db.query('SELECT value FROM ItemTable WHERE key = ?').get([key]) as { value?: unknown } | null;
    return row ? cellText(row.value) : '';
  } finally {
    db.close();
  }
}

async function writeValues(dbPath: string, entries: Array<[string, string | null]>): Promise<void> {
  const db = await openDb(dbPath, false);
  try {
    db.run('PRAGMA wal_checkpoint(TRUNCATE)');
    const upsert = db.query('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)');
    const remove = db.query('DELETE FROM ItemTable WHERE key = ?');
    const apply = db.transaction(() => {
      for (const [key, value] of entries) {
        if (value === null) remove.run([key]);
        else upsert.run([key, value]);
      }
    });
    apply();
    db.run('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

function emptyBlob(): JsonRecord {
  return { aiSettings: { userAddedModels: [], modelOverrideEnabled: [], modelConfig: {} } };
}

async function readStore(dbPath: string): Promise<StoreSnapshot> {
  const raw = await readValue(dbPath, APPLICATION_USER_KEY);
  let blob: JsonRecord = emptyBlob();
  let exists = false;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed)) {
        blob = parsed;
        exists = true;
      }
    } catch {
      blob = emptyBlob();
    }
  }
  if (!isRecord(blob.aiSettings)) blob.aiSettings = { userAddedModels: [], modelOverrideEnabled: [], modelConfig: {} };
  return {
    blob,
    exists,
    plaintextKey: await readValue(dbPath, AUTH_OPENAI_KEY),
    secretCell: await readValue(dbPath, AUTH_OPENAI_KEY_SECRET),
  };
}

function aiSettings(blob: JsonRecord): JsonRecord {
  if (!isRecord(blob.aiSettings)) blob.aiSettings = {};
  return blob.aiSettings as JsonRecord;
}

function composerModel(blob: JsonRecord): string | undefined {
  const config = aiSettings(blob).modelConfig;
  if (!isRecord(config) || !isRecord(config[COMPOSER_MODE])) return undefined;
  const name = config[COMPOSER_MODE].modelName;
  return typeof name === 'string' && name.trim() ? name.trim() : undefined;
}

function applyModels(blob: JsonRecord, ids: readonly string[], previousAdded: readonly string[], main: string): void {
  const ai = aiSettings(blob);
  const previous = new Set(previousAdded);
  const nextAdded = new Set(ids);
  const userAdded = stringList(ai.userAddedModels).filter((id) => !previous.has(id) || nextAdded.has(id));
  const enabled = stringList(ai.modelOverrideEnabled).filter((id) => !previous.has(id) || nextAdded.has(id));
  const disabled = stringList(ai.modelOverrideDisabled).filter((id) => !nextAdded.has(id));
  for (const id of ids) {
    if (!userAdded.includes(id)) userAdded.push(id);
    if (!enabled.includes(id)) enabled.push(id);
  }
  ai.userAddedModels = dedupe(userAdded);
  ai.modelOverrideEnabled = dedupe(enabled);
  ai.modelOverrideDisabled = disabled;
  const config = isRecord(ai.modelConfig) ? { ...ai.modelConfig } : {};
  const prev = isRecord(config[COMPOSER_MODE]) ? config[COMPOSER_MODE] : {};
  config[COMPOSER_MODE] = {
    ...prev,
    modelName: main,
    selectedModels: [{ modelId: main, parameters: [] }],
  };
  ai.modelConfig = config;
}

function stripModels(blob: JsonRecord, added: readonly string[], previousComposer: string | null): void {
  const owned = new Set(added);
  const ai = aiSettings(blob);
  ai.userAddedModels = stringList(ai.userAddedModels).filter((id) => !owned.has(id));
  ai.modelOverrideEnabled = stringList(ai.modelOverrideEnabled).filter((id) => !owned.has(id));
  const current = composerModel(blob);
  if (current && owned.has(current)) {
    const config = isRecord(ai.modelConfig) ? { ...ai.modelConfig } : {};
    const prev = isRecord(config[COMPOSER_MODE]) ? { ...config[COMPOSER_MODE] } : {};
    if (previousComposer) {
      prev.modelName = previousComposer;
      prev.selectedModels = [{ modelId: previousComposer, parameters: [] }];
    } else {
      delete prev.modelName;
      delete prev.selectedModels;
    }
    config[COMPOSER_MODE] = prev;
    ai.modelConfig = config;
  }
}

function hookedBaseUrl(blob: JsonRecord, sidecar: Sidecar | null): boolean {
  const base = typeof blob.openAIBaseUrl === 'string' ? blob.openAIBaseUrl.trim() : '';
  if (sidecar?.baseUrl && base === sidecar.baseUrl && blob.useOpenAIKey === true) return true;
  return blob.useOpenAIKey === true && LOOPBACK_BASE_RE.test(base);
}

async function grokBuildIsRunning(): Promise<boolean> {
  if (runningProbeForTests) return runningProbeForTests();
  try {
    if (process.platform === 'win32') {
      const { stdout } = await runCommand('tasklist', ['/FO', 'CSV', '/NH'], 4000);
      return RUNNING_NAMES_WIN.some((name) => stdout.includes(`"${name}"`));
    }
    const grok = await runCommand('pgrep', ['-x', 'Grok Build'], 4000);
    if (grok.ok && grok.stdout.trim()) return true;
    const cursor = await runCommand('pgrep', ['-x', 'Cursor'], 4000);
    return cursor.ok && !!cursor.stdout.trim();
  } catch {
    return false;
  }
}

function runningGate(action: 'setup' | 'teardown', acknowledge: boolean | undefined): ClientActionResult | null {
  if (acknowledge === true) return null;
  return {
    success: false,
    reasonCode: 'ide_running',
    params: { products: 'Grok Build', action },
    message:
      action === 'setup'
        ? 'Grok Build is running. Setup writes state.vscdb, and the IDE rewrites that store from memory when it exits. Quit Grok Build and retry, or continue with --force.'
        : 'Grok Build is running. Teardown restores state.vscdb, and the IDE rewrites that store from memory when it exits. Quit Grok Build and retry, or continue with --force.',
  };
}

function encryptKey(dbPath: string, apiKey: string): string | null {
  const opts = { appName: 'Cursor', localStatePath: grokBuildLocalStatePath(dbPath) };
  if (!isSafeStorageAvailable(opts)) return null;
  try {
    return encryptSafeStorage(apiKey, opts);
  } catch {
    return null;
  }
}

function storedKeyPresent(snapshot: StoreSnapshot, dbPath: string): boolean {
  if (snapshot.secretCell) {
    const decrypted = decryptSafeStorage(snapshot.secretCell, {
      appName: 'Cursor',
      localStatePath: grokBuildLocalStatePath(dbPath),
    });
    if (decrypted) return true;
  }
  return snapshot.plaintextKey.trim().length > 0;
}

export class GrokBuildClientAdapter implements ClientAdapter {
  name = 'grok-build' as const;
  hookKind = 'config' as const;
  displayName = 'Grok Build';
  shortName = 'Grok Build';
  icon = 'cursor';

  getConfigPath(): string {
    return grokBuildStateDbPath();
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const exists = fs.existsSync(configPath);
    const sidecar = readSidecar();
    let hooked = false;
    let details = exists
      ? 'Grok Build desktop BYOK is not configured'
      : 'Grok Build settings store not found — open the desktop app once so it creates state.vscdb';
    let main: string | undefined;
    let extras: string[] = [];

    if (exists) {
      try {
        const snapshot = await readStore(configPath);
        hooked = hookedBaseUrl(snapshot.blob, sidecar);
        const models = stringList(aiSettings(snapshot.blob).userAddedModels);
        main = composerModel(snapshot.blob) ?? models[0];
        extras = models.filter((id) => id !== main && !VIRTUAL_AUTO_IDS.has(id));
        if (hooked) {
          const base = typeof snapshot.blob.openAIBaseUrl === 'string' ? snapshot.blob.openAIBaseUrl : sidecar?.baseUrl;
          details = `Grok Build desktop BYOK routes OpenAI-compatible chat to OmniCellRouter (${base})`;
        }
      } catch {
        details = `Could not read Grok Build settings store at ${configPath}`;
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
      modelSlots: [{ key: 'main', value: main, default: 'auto' }],
      extraModels: extras,
    };
  }

  async setup(options?: {
    port?: number;
    models?: Record<string, string>;
    apiKey?: string;
    extraModels?: string[];
    virtualModels?: string[];
    acknowledgeRunning?: boolean;
  }): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    if (!fs.existsSync(configPath)) {
      return {
        success: false,
        message: `Grok Build settings store not found at ${configPath}. Open the desktop app once, then retry.`,
      };
    }
    if (await grokBuildIsRunning()) {
      const gate = runningGate('setup', options?.acknowledgeRunning);
      if (gate) return gate;
    }

    const previous = readSidecar();
    let snapshot: StoreSnapshot;
    try {
      snapshot = await readStore(configPath);
    } catch (err) {
      return {
        success: false,
        message: `Could not read Grok Build settings store at ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const incomingKey = options?.apiKey?.trim() ?? '';
    const existingKey = storedKeyPresent(snapshot, configPath);
    if (!incomingKey && !existingKey) {
      return { success: false, message: 'Grok Build BYOK setup requires a gateway API key' };
    }
    const keyToWrite = incomingKey || snapshot.plaintextKey.trim();

    const port = options?.port || defaultGatewayPort();
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const { main, ids } = composeHookModelIds(options?.models?.main, options);

    if (!previous) {
      try {
        await checkpoint(configPath);
        createBackup(configPath);
      } catch {
        /* backup is best-effort; the sidecar still records the pre-hook fields */
      }
    }

    const sidecar: Sidecar = previous ?? {
      baseUrl,
      addedModels: [],
      previousOpenAIBaseUrl: typeof snapshot.blob.openAIBaseUrl === 'string' ? snapshot.blob.openAIBaseUrl : null,
      previousUseOpenAIKey: typeof snapshot.blob.useOpenAIKey === 'boolean' ? snapshot.blob.useOpenAIKey : null,
      previousComposerModel: composerModel(snapshot.blob) ?? null,
      previousPlaintextKey: snapshot.plaintextKey || null,
      previousSecretCell: snapshot.secretCell || null,
    };
    sidecar.baseUrl = baseUrl;
    sidecar.addedModels = ids;

    const blob = snapshot.blob;
    blob.openAIBaseUrl = baseUrl;
    blob.useOpenAIKey = true;
    applyModels(blob, ids, previous?.addedModels ?? [], main);

    const encrypted = keyToWrite ? encryptKey(configPath, keyToWrite) : null;
    const writes: Array<[string, string | null]> = [[APPLICATION_USER_KEY, JSON.stringify(blob)]];
    if (keyToWrite) {
      writes.push([AUTH_OPENAI_KEY, keyToWrite]);
      if (encrypted) writes.push([AUTH_OPENAI_KEY_SECRET, encrypted]);
    }

    try {
      await writeValues(configPath, writes);
    } catch (err) {
      return {
        success: false,
        message: `Could not write Grok Build settings store at ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    writeSidecar(sidecar);

    const secretPending = !!keyToWrite && !encrypted;
    const secretNote = !keyToWrite
      ? 'Existing API key left in place'
      : encrypted
        ? 'API key stored in Grok Build secure storage'
        : 'API key written to the legacy plaintext cell; paste it again in Grok Build Settings → Models if the app does not pick it up';
    return {
      success: true,
      message:
        `Grok Build desktop BYOK now points at OmniCellRouter (${baseUrl}, ${ids.length} model${ids.length === 1 ? '' : 's'}). ${secretNote}. ` +
        'Desktop chat is issued by Grok Build servers, so that URL must be reachable from the internet. Claude and Gemini model ids stay on those providers. Restart Grok Build and pick a registered model in a new chat.',
      secretStoragePending: secretPending,
    };
  }

  async teardown(options?: { acknowledgeRunning?: boolean }): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    if (!fs.existsSync(configPath)) {
      dropSidecar();
      return { success: false, message: `Grok Build settings store not found at ${configPath}` };
    }
    if (await grokBuildIsRunning()) {
      const gate = runningGate('teardown', options?.acknowledgeRunning);
      if (gate) return gate;
    }

    const sidecar = readSidecar();
    try {
      await checkpoint(configPath);
    } catch {
      /* restore still attempts the file copy */
    }

    const restored = restoreBackup(configPath);
    if (restored) dropWal(configPath);

    if (!restored) {
      try {
        const snapshot = await readStore(configPath);
        const blob = snapshot.blob;
        if (sidecar) {
          if (sidecar.previousOpenAIBaseUrl === null) delete blob.openAIBaseUrl;
          else blob.openAIBaseUrl = sidecar.previousOpenAIBaseUrl;
          if (sidecar.previousUseOpenAIKey === null) delete blob.useOpenAIKey;
          else blob.useOpenAIKey = sidecar.previousUseOpenAIKey;
          stripModels(blob, sidecar.addedModels, sidecar.previousComposerModel);
        } else if (hookedBaseUrl(blob, null)) {
          delete blob.openAIBaseUrl;
          blob.useOpenAIKey = false;
        }
        const writes: Array<[string, string | null]> = [[APPLICATION_USER_KEY, JSON.stringify(blob)]];
        if (sidecar) {
          writes.push([AUTH_OPENAI_KEY, sidecar.previousPlaintextKey]);
          writes.push([AUTH_OPENAI_KEY_SECRET, sidecar.previousSecretCell]);
        }
        await writeValues(configPath, writes);
      } catch (err) {
        return {
          success: false,
          message: `Could not restore Grok Build settings store at ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    dropSidecar();
    return {
      success: true,
      message: restored
        ? `Grok Build desktop BYOK removed; settings store restored from backup.`
        : 'Grok Build desktop BYOK removed from the settings store.',
    };
  }
}
