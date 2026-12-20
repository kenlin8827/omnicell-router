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
import { decryptByokSealed } from './grok-build-seal.js';

/**
 * Hook target: the Grok Build desktop app (renamed Cursor).
 *
 * Two stores actually matter for an OpenAI-compatible BYOK route:
 * - `~/.grok/build-desktop/byok.json` — the Agents Window Models page. Accepts
 *   plaintext on load and re-seals it (`{ sealed }` = OS-encrypted
 *   `molten-engine:{...}`) when the app saves, so the hook writes plaintext and
 *   reads both forms.
 * - `state.vscdb` → `applicationUser.aiSettings` — the custom model list
 *   (`userAddedModels` / `modelOverrideEnabled`) the desktop picker reads.
 *
 * The engine loads `byok.json` ONCE at startup and rewrites it from memory on
 * exit. A setup while the app is running is therefore silently discarded, so a
 * live process is a hard stop (`ide_running`) unless the operator acknowledges
 * it. The TUI is a separate product surface on the `grok` hook.
 */

export const APPLICATION_USER_KEY =
  'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser';

const LOOPBACK_BASE_RE = /^https?:\/\/127\.0\.0\.1:\d+\/v1\/?$/;
const BASE_PRODUCT_FOLDERS = ['Grok Build', 'Cursor', 'Grok', 'Molten Glass', 'cursor-agents'] as const;
const RUNNING_NAMES_WIN = ['Grok Build.exe', 'Cursor.exe'] as const;
const COMPOSER_MODE = 'composer';
const SEALED_PREFIX = 'molten-engine:';
const DESKTOP_NAME_RE = /(cursor|grok|molten)/i;

type JsonRecord = Record<string, unknown>;

interface Sidecar {
  baseUrl: string;
  addedModels: string[];
  previousComposerModel: string | null;
  byokCreated: boolean;
}

interface ByokRecord {
  openAIKey: string;
  claudeKey: string;
  googleKey: string;
  useOpenAIKey: boolean;
  useClaudeKey: boolean;
  useGoogleKey: boolean;
  openAIBaseUrl: string | null;
  useAzure: boolean;
  azureBaseUrl: string;
  azureDeployment: string;
  azureApiKey: string;
  useBedrock: boolean;
  bedrockRegion: string;
  bedrockAccessKey: string;
  bedrockSecretKey: string;
  teamBedrock: boolean;
  [key: string]: unknown;
}

export interface ByokSnapshot {
  path: string;
  exists: boolean;
  readable: boolean;
  record: ByokRecord;
}

let runningProbeForTests: (() => boolean | Promise<boolean>) | undefined;
let byokPathForTests: string | undefined;
let sidecarPathForTests: string | undefined;
let sealedOpenerForTests: ((sealed: string) => string | null) | undefined;

/** Test seam: pin the running-app probe so the suite never depends on a live desktop app. */
export function setGrokBuildRunningProbe(probe: (() => boolean | Promise<boolean>) | undefined): void {
  runningProbeForTests = probe;
}

/** Test seam: point the Agents Window BYOK file at a sandbox path. */
export function setGrokBuildByokPathForTests(filePath: string | undefined): void {
  byokPathForTests = filePath;
}

/** Test seam: keep the hook sidecar out of the real OCR home. */
export function setGrokBuildSidecarPathForTests(filePath: string | undefined): void {
  sidecarPathForTests = filePath;
}

/** Test seam: stand in for the OS secret store when reading a sealed BYOK file. */
export function setGrokBuildSealedOpenerForTests(opener: ((sealed: string) => string | null) | undefined): void {
  sealedOpenerForTests = opener;
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cellText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return '';
}

function stringItems(value: unknown): { strings: string[]; others: unknown[] } {
  const items = Array.isArray(value) ? value : [];
  return {
    strings: items.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean),
    others: items.filter((item) => typeof item !== 'string'),
  };
}

function stringList(value: unknown): string[] {
  return stringItems(value).strings;
}

function dedupe(ids: readonly string[]): string[] {
  return [...new Set(ids.filter(Boolean))];
}

function mtimeOf(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return -1;
  }
}

function pickNewest(files: string[]): string | null {
  let best: string | null = null;
  let bestMtime = -1;
  for (const file of files) {
    const mtime = mtimeOf(file);
    if (mtime > bestMtime) {
      best = file;
      bestMtime = mtime;
    }
  }
  return best ?? files[0] ?? null;
}

function userDataRoot(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string {
  if (platform === 'win32') return env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support');
  return env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
}

function safeReadJsonFile(filePath: string): JsonRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** App install `resources/app` roots, scanned so a future rename keeps resolving. */
function desktopInstallRoots(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const roots: string[] = [];
  if (platform === 'win32') {
    const bases = [
      env.LOCALAPPDATA?.trim() ? path.join(env.LOCALAPPDATA, 'Programs') : '',
      env.PROGRAMFILES?.trim() ?? '',
      env['PROGRAMFILES(X86)']?.trim() ?? '',
    ].filter(Boolean);
    for (const base of bases) {
      try {
        for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
          if (entry.isDirectory() && DESKTOP_NAME_RE.test(entry.name)) {
            roots.push(path.join(base, entry.name, 'resources', 'app'));
          }
        }
      } catch {
        /* install dir not present */
      }
    }
    return roots;
  }
  if (platform === 'darwin') {
    for (const base of ['/Applications', path.join(home, 'Applications')]) {
      try {
        for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name.endsWith('.app') && DESKTOP_NAME_RE.test(entry.name)) {
            roots.push(path.join(base, entry.name, 'Contents', 'Resources', 'app'));
          }
        }
      } catch {
        /* Applications dir not readable */
      }
    }
    return roots;
  }
  for (const base of ['/usr/share', '/opt', '/usr/lib']) {
    try {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (entry.isDirectory() && DESKTOP_NAME_RE.test(entry.name)) {
          roots.push(path.join(base, entry.name, 'resources', 'app'));
        }
      }
    } catch {
      /* system dir not readable */
    }
  }
  return roots;
}

/** Product folder names declared by the installed app (renames included). */
function installedProductFolders(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const names: string[] = [];
  for (const root of desktopInstallRoots(platform, home, env)) {
    for (const file of ['product.json', 'package.json']) {
      const meta = safeReadJsonFile(path.join(root, file));
      if (!meta) continue;
      for (const key of ['nameShort', 'applicationName', 'dataFolderName', 'name']) {
        const value = meta[key];
        if (typeof value !== 'string' || !value.trim()) continue;
        const cleaned = value.trim().replace(/^\./, '');
        if (cleaned) names.push(cleaned);
      }
    }
  }
  return dedupe(names);
}

function productFolders(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string[] {
  return dedupe([...BASE_PRODUCT_FOLDERS, ...installedProductFolders(platform, home, env)]);
}

/** User-data folder that holds `User/globalStorage/state.vscdb`. */
export function grokBuildUserDataDir(
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  folder = 'Cursor',
): string {
  return path.join(userDataRoot(platform, home, env), folder);
}

export function grokBuildStateDbPath(
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.GROK_BUILD_USER_DATA_DIR?.trim();
  if (override) {
    return override.toLowerCase().endsWith('.vscdb')
      ? override
      : path.join(override, 'User', 'globalStorage', 'state.vscdb');
  }
  const root = userDataRoot(platform, home, env);
  const folders = productFolders(platform, home, env);
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && DESKTOP_NAME_RE.test(entry.name)) folders.push(entry.name);
    }
  } catch {
    /* app-data root may not exist yet */
  }
  const candidates = dedupe(folders).map((folder) =>
    path.join(root, folder, 'User', 'globalStorage', 'state.vscdb'),
  );
  return pickNewest(candidates.filter((candidate) => fs.existsSync(candidate))) ??
    path.join(grokBuildUserDataDir(platform, home, env, 'Cursor'), 'User', 'globalStorage', 'state.vscdb');
}

/** Chromium `Local State` sits three levels above `state.vscdb`. */
export function grokBuildLocalStatePath(dbPath: string): string {
  return path.join(path.dirname(path.dirname(path.dirname(path.resolve(dbPath)))), 'Local State');
}

function localStatePaths(
  dbPath = grokBuildStateDbPath(),
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const paths = [grokBuildLocalStatePath(dbPath)];
  const root = userDataRoot(platform, home, env);
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && DESKTOP_NAME_RE.test(entry.name)) {
        paths.push(path.join(root, entry.name, 'Local State'));
      }
    }
  } catch {
    /* app-data root may not exist yet */
  }
  return dedupe(paths.filter((candidate) => fs.existsSync(candidate)));
}

/** Engine `${suffix}` for host data-folder overrides (mirrors engine `$$e`). */
function hostDataFolderSuffix(raw: string | undefined): string {
  if (!raw || raw === '.cursor') return '';
  const base = raw.startsWith('.cursor-') ? raw.slice('.cursor-'.length) : raw.replace(/^\./, '');
  if (!base) return '';
  return `-${base.replace(/[^A-Za-z0-9._-]/g, '_')}`;
}

function isByokFileName(name: string): boolean {
  return /^byok(?:-[A-Za-z0-9._-]+)?\.json$/.test(name);
}

function byokFilesInDir(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isByokFileName(entry.name))
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

/**
 * Agents Window BYOK file. The engine has used several roots/names across
 * builds (`~/.grok/build-desktop`, `~/.molten-glass`, `MOLTEN_GLASS_DAEMON_DIR`,
 * and `byok-<suffix>.json` with `MOLTEN_GLASS_HOST_DATA_FOLDER_NAME`), so all
 * existing candidates are scanned and the newest file wins. With none on disk,
 * the hosted `.grok/build-desktop` spelling is the default.
 */
export function grokBuildByokPath(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  if (byokPathForTests) return byokPathForTests;
  const override = env.GROK_BUILD_BYOK_PATH?.trim();
  if (override) return override;
  const daemonDir = env.MOLTEN_GLASS_DAEMON_DIR?.trim();
  const suffix = hostDataFolderSuffix(env.MOLTEN_GLASS_HOST_DATA_FOLDER_NAME);
  const hostedDir = daemonDir ? path.join(daemonDir, 'build-desktop') : path.join(home, '.grok', 'build-desktop');
  const moltenDir = path.join(home, `.molten-glass${suffix}`);
  const dirs = dedupe([
    ...(daemonDir ? [daemonDir, hostedDir] : []),
    hostedDir,
    path.join(home, '.grok', 'build-desktop'),
    moltenDir,
    path.join(home, '.molten-glass', 'build-desktop'),
    path.join(home, '.molten-glass'),
    path.join(home, '.cursor-agents', 'build-desktop'),
    path.join(home, '.cursor-agents'),
  ]);
  try {
    for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
      if (!entry.isDirectory() || !DESKTOP_NAME_RE.test(entry.name)) continue;
      const root = path.join(home, entry.name);
      dirs.push(root, path.join(root, 'build-desktop'));
    }
  } catch {
    /* home not readable */
  }
  const existing = pickNewest(dirs.flatMap(byokFilesInDir));
  if (existing) return existing;

  let defaultDir: string;
  if (daemonDir || env.MOLTEN_GLASS_HOSTED === '1') {
    defaultDir = hostedDir;
  } else if (fs.existsSync(path.join(home, '.grok'))) {
    defaultDir = path.join(home, '.grok', 'build-desktop');
  } else if (fs.existsSync(path.join(home, '.molten-glass')) || fs.existsSync(moltenDir)) {
    defaultDir = moltenDir;
  } else if (fs.existsSync(path.join(home, '.cursor-agents'))) {
    defaultDir = path.join(home, '.cursor-agents', 'build-desktop');
  } else {
    defaultDir = hostedDir;
  }
  return path.join(defaultDir, `byok${suffix}.json`);
}

function emptyByok(): ByokRecord {
  return {
    openAIKey: '',
    claudeKey: '',
    googleKey: '',
    useOpenAIKey: false,
    useClaudeKey: false,
    useGoogleKey: false,
    openAIBaseUrl: null,
    useAzure: false,
    azureBaseUrl: '',
    azureDeployment: '',
    azureApiKey: '',
    useBedrock: false,
    bedrockRegion: '',
    bedrockAccessKey: '',
    bedrockSecretKey: '',
    teamBedrock: false,
  };
}

function parseJsonRecord(text: string): JsonRecord | null {
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stripSealedPrefix(opened: string): string {
  const text = opened.replace(/^\uFEFF/, '').trim();
  if (text.startsWith('{')) return text;
  if (text.startsWith(SEALED_PREFIX.slice(0, -1))) {
    const start = text.indexOf('{');
    if (start >= 0) return text.slice(start);
  }
  return text;
}

function parseByokText(text: string): ByokRecord | null {
  let parsed = parseJsonRecord(text);
  if (!parsed) return null;
  if (typeof parsed.sealed === 'string') {
    let opened: string | null = null;
    try {
      const open =
        sealedOpenerForTests ??
        ((sealed: string) => {
          const dbPath = grokBuildStateDbPath();
          const paths = localStatePaths(dbPath);
          return decryptByokSealed(sealed, {
            appName: 'Cursor',
            localStatePath: grokBuildLocalStatePath(dbPath),
            localStatePaths: paths,
          });
        });
      opened = open(parsed.sealed);
    } catch {
      opened = null;
    }
    if (!opened) {
      // Tolerate a future plain base64-JSON wrapper when OS decryption is unavailable.
      try {
        const decoded = Buffer.from(parsed.sealed, 'base64').toString('utf8');
        if (decoded.trim().startsWith('{')) opened = decoded;
      } catch {
        /* not a plain JSON wrapper */
      }
    }
    if (!opened) return null;
    const inner = parseJsonRecord(stripSealedPrefix(opened));
    if (!inner) return null;
    parsed = inner;
  }
  const base = emptyByok();
  const record: ByokRecord = { ...base, ...parsed };
  record.openAIKey = typeof parsed.openAIKey === 'string' ? parsed.openAIKey : '';
  record.useOpenAIKey = parsed.useOpenAIKey === true;
  record.openAIBaseUrl =
    typeof parsed.openAIBaseUrl === 'string' && parsed.openAIBaseUrl.trim() ? parsed.openAIBaseUrl.trim() : null;
  return record;
}

export function readGrokBuildByok(filePath = grokBuildByokPath()): ByokSnapshot {
  if (!fs.existsSync(filePath)) {
    return { path: filePath, exists: false, readable: true, record: emptyByok() };
  }
  try {
    const record = parseByokText(fs.readFileSync(filePath, 'utf8'));
    if (!record) return { path: filePath, exists: true, readable: false, record: emptyByok() };
    return { path: filePath, exists: true, readable: true, record };
  } catch {
    return { path: filePath, exists: true, readable: false, record: emptyByok() };
  }
}

function byokHooked(record: ByokRecord, sidecar: Sidecar | null): boolean {
  const base = record.openAIBaseUrl?.trim() ?? '';
  if (sidecar?.baseUrl && base === sidecar.baseUrl && record.useOpenAIKey) return true;
  return record.useOpenAIKey && LOOPBACK_BASE_RE.test(base);
}

function sidecarPath(): string {
  return sidecarPathForTests ?? path.join(getOcrHomeDir(), 'clients', 'grok-build-byok.json');
}

function readSidecar(): Sidecar | null {
  const parsed = safeReadJson(sidecarPath());
  if (!isRecord(parsed)) return null;
  const baseUrl =
    typeof parsed.baseUrl === 'string'
      ? parsed.baseUrl
      : typeof parsed.base_url === 'string'
        ? parsed.base_url
        : '';
  if (!baseUrl) return null;
  const added = parsed.addedModels ?? parsed.models;
  const previousComposer = parsed.previousComposerModel ?? parsed.previousComposer;
  return {
    baseUrl,
    addedModels: stringList(added),
    previousComposerModel:
      typeof previousComposer === 'string' && previousComposer.trim() ? previousComposer.trim() : null,
    byokCreated: parsed.byokCreated === true || parsed.created === true,
  };
}

function writeSidecar(sidecar: Sidecar): void {
  safeWriteJson(sidecarPath(), sidecar);
}

function dropSidecar(): void {
  const file = sidecarPath();
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

async function openDb(dbPath: string, readonly: boolean): Promise<import('bun:sqlite').Database> {
  const { Database } = await import('bun:sqlite');
  const db = new Database(dbPath, readonly ? { readonly: true, create: false } : { create: true });
  db.run('PRAGMA busy_timeout = 5000');
  return db;
}

function checkpointOn(db: import('bun:sqlite').Database): void {
  try {
    db.query('PRAGMA wal_checkpoint(TRUNCATE)').all();
  } catch {
    /* best-effort: the write/flush itself still reports lock failures */
  }
}

async function checkpoint(dbPath: string): Promise<void> {
  if (!fs.existsSync(dbPath)) return;
  const db = await openDb(dbPath, false);
  try {
    checkpointOn(db);
  } finally {
    db.close();
  }
}

function emptyBlob(): JsonRecord {
  return { aiSettings: { userAddedModels: [], modelOverrideEnabled: [], modelConfig: {} } };
}

interface BlobRow {
  key: string;
  blob: JsonRecord;
}

async function readBlobRow(dbPath: string): Promise<BlobRow | null> {
  const db = await openDb(dbPath, true);
  try {
    const exact = db.query('SELECT value FROM ItemTable WHERE key = ?').get([APPLICATION_USER_KEY]) as
      | { value?: unknown }
      | null;
    const candidates: { key: string; value?: unknown }[] = exact ? [{ key: APPLICATION_USER_KEY, ...exact }] : [];
    try {
      const rows = db.query("SELECT key, value FROM ItemTable WHERE key LIKE '%applicationUser%'").all() as {
        key?: unknown;
        value?: unknown;
      }[];
      for (const row of rows) {
        if (typeof row.key === 'string' && row.key !== APPLICATION_USER_KEY) {
          candidates.push({ key: row.key, value: row.value });
        }
      }
    } catch {
      /* legacy schema without a matching key: keep the exact lookup */
    }
    let fallback: BlobRow | null = null;
    for (const candidate of candidates) {
      const blob = parseJsonRecord(cellText(candidate.value));
      if (!blob) continue;
      const row = { key: candidate.key, blob };
      if (candidate.key === APPLICATION_USER_KEY || isRecord(blob.aiSettings)) return row;
      fallback ??= row;
    }
    return fallback;
  } finally {
    db.close();
  }
}

async function writeBlob(dbPath: string, blob: JsonRecord, key = APPLICATION_USER_KEY): Promise<void> {
  const db = await openDb(dbPath, false);
  try {
    checkpointOn(db);
    db.query('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run([key, JSON.stringify(blob)]);
    checkpointOn(db);
  } finally {
    db.close();
  }
}

function aiSettings(blob: JsonRecord): JsonRecord {
  if (!isRecord(blob.aiSettings)) blob.aiSettings = {};
  return blob.aiSettings as JsonRecord;
}

function composerModel(blob: JsonRecord): string | undefined {
  const config = aiSettings(blob).modelConfig;
  if (!isRecord(config) || !isRecord(config[COMPOSER_MODE])) return undefined;
  const composer = config[COMPOSER_MODE];
  const name = composer.modelName;
  if (typeof name === 'string' && name.trim()) return name.trim();
  const selected = composer.selectedModels;
  if (Array.isArray(selected)) {
    for (const item of selected) {
      if (isRecord(item) && typeof item.modelId === 'string' && item.modelId.trim()) return item.modelId.trim();
    }
  }
  return undefined;
}

function mergeStringList(raw: unknown, mutate: (strings: string[]) => string[]): unknown[] {
  const { strings, others } = stringItems(raw);
  return [...dedupe(mutate(strings)), ...others];
}

function applyModels(blob: JsonRecord, ids: readonly string[], previousAdded: readonly string[], main: string): void {
  const ai = aiSettings(blob);
  const previous = new Set(previousAdded);
  const nextAdded = new Set(ids);
  const keepOwned = (list: string[]) => {
    const kept = list.filter((id) => !previous.has(id) || nextAdded.has(id));
    for (const id of ids) if (!kept.includes(id)) kept.push(id);
    return kept;
  };
  ai.userAddedModels = mergeStringList(ai.userAddedModels, keepOwned);
  ai.modelOverrideEnabled = mergeStringList(ai.modelOverrideEnabled, keepOwned);
  ai.modelOverrideDisabled = mergeStringList(ai.modelOverrideDisabled, (list) =>
    list.filter((id) => !nextAdded.has(id)),
  );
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
  ai.userAddedModels = mergeStringList(ai.userAddedModels, (list) => list.filter((id) => !owned.has(id)));
  ai.modelOverrideEnabled = mergeStringList(ai.modelOverrideEnabled, (list) => list.filter((id) => !owned.has(id)));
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
  const tail =
    action === 'setup'
      ? 'The app loads its BYOK settings once at startup and rewrites them from memory when it exits, which discards a hook written while it runs. Quit Grok Build and retry.'
      : 'The app rewrites its BYOK settings from memory when it exits, which would undo the restore. Quit Grok Build and retry.';
  return {
    success: false,
    reasonCode: 'ide_running',
    params: { products: 'Grok Build', action },
    message: `Grok Build is running. ${tail}`,
  };
}

export class GrokBuildClientAdapter implements ClientAdapter {
  name = 'grok-build' as const;
  hookKind = 'config' as const;
  displayName = 'Grok Build';
  shortName = 'Grok Build';
  icon = 'cursor';

  getConfigPath(): string {
    return grokBuildByokPath();
  }

  getEditorPath(): string {
    return grokBuildStateDbPath();
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const editorPath = this.getEditorPath();
    const byok = readGrokBuildByok(configPath);
    const editorExists = fs.existsSync(editorPath);
    const exists = byok.exists || editorExists;
    const sidecar = readSidecar();
    const hooked = byok.readable && byokHooked(byok.record, sidecar);
    let details = !byok.readable
      ? `Could not read Grok Build BYOK file at ${configPath}`
      : hooked
        ? `Grok Build desktop BYOK routes OpenAI-compatible chat to OmniCellRouter (${byok.record.openAIBaseUrl ?? sidecar?.baseUrl})`
        : exists
          ? 'Grok Build desktop BYOK is not configured'
          : 'Grok Build settings not found — open the desktop app once, then retry';
    let main: string | undefined;
    let extras: string[] = [];

    if (editorExists) {
      try {
        const row = await readBlobRow(editorPath);
        const blob = row?.blob ?? emptyBlob();
        const models = stringList(aiSettings(blob).userAddedModels);
        main = composerModel(blob) ?? models[0];
        extras = models.filter((id) => id !== main && !VIRTUAL_AUTO_IDS.has(id));
      } catch {
        if (!hooked) details = `Could not read Grok Build editor store at ${editorPath}`;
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
    const byokPath = this.getConfigPath();
    const editorPath = this.getEditorPath();
    if (await grokBuildIsRunning()) {
      const gate = runningGate('setup', options?.acknowledgeRunning);
      if (gate) return gate;
    }

    const previous = readSidecar();
    const byok = readGrokBuildByok(byokPath);
    if (byok.exists && !byok.readable) {
      return {
        success: false,
        message: `Could not read Grok Build BYOK file at ${byokPath}. Quit Grok Build and retry.`,
      };
    }

    const editorExists = fs.existsSync(editorPath);
    let blob: JsonRecord | null = null;
    let blobKey = APPLICATION_USER_KEY;
    if (editorExists) {
      try {
        await checkpoint(editorPath);
        const row = await readBlobRow(editorPath);
        blob = row?.blob ?? emptyBlob();
        if (row?.key) blobKey = row.key;
      } catch (err) {
        return {
          success: false,
          message: `Could not read Grok Build settings database at ${editorPath}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    const incomingKey = options?.apiKey?.trim() ?? '';
    const existingKey = byok.record.openAIKey.trim();
    if (!incomingKey && !existingKey) {
      return { success: false, message: 'Grok Build BYOK setup requires a gateway API key' };
    }
    const keyToWrite = incomingKey || existingKey;

    const port = options?.port || defaultGatewayPort();
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const { main, ids } = composeHookModelIds(options?.models?.main, options);

    if (!previous) createBackup(byokPath);
    const sidecar: Sidecar = previous ?? {
      baseUrl,
      addedModels: [],
      previousComposerModel: (blob && composerModel(blob)) ?? null,
      byokCreated: !byok.exists,
    };
    sidecar.baseUrl = baseUrl;
    sidecar.addedModels = ids;

    try {
      safeWriteJson(byokPath, {
        ...byok.record,
        openAIKey: keyToWrite,
        useOpenAIKey: true,
        openAIBaseUrl: baseUrl,
      });
    } catch (err) {
      return {
        success: false,
        message: `Could not write Grok Build BYOK file at ${byokPath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (blob) {
      applyModels(blob, ids, previous?.addedModels ?? [], main);
      try {
        await writeBlob(editorPath, blob, blobKey);
      } catch (err) {
        return {
          success: false,
          message: `Could not write Grok Build settings database at ${editorPath}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    writeSidecar(sidecar);

    const editorNote = blob
      ? ''
      : ' Custom models were not registered because the Grok Build settings database does not exist yet — open Grok Build once, then run setup again.';
    return {
      success: true,
      message:
        `Grok Build desktop BYOK now points at OmniCellRouter (${baseUrl}, ${ids.length} model${ids.length === 1 ? '' : 's'}). ` +
        `Open Grok Build (restart it if it was running), then pick a model under Settings → Models.${editorNote}`,
    };
  }

  async teardown(options?: { acknowledgeRunning?: boolean }): Promise<ClientActionResult> {
    const byokPath = this.getConfigPath();
    const editorPath = this.getEditorPath();
    if (!fs.existsSync(byokPath) && !fs.existsSync(editorPath)) {
      dropSidecar();
      return { success: false, message: `Grok Build BYOK file not found at ${byokPath}` };
    }
    if (await grokBuildIsRunning()) {
      const gate = runningGate('teardown', options?.acknowledgeRunning);
      if (gate) return gate;
    }

    const sidecar = readSidecar();
    const byokRestored = restoreBackup(byokPath);
    if (!byokRestored && fs.existsSync(byokPath)) {
      if (sidecar?.byokCreated) {
        fs.unlinkSync(byokPath);
      } else {
        const current = readGrokBuildByok(byokPath);
        if (current.readable && byokHooked(current.record, sidecar)) {
          safeWriteJson(byokPath, { ...current.record, openAIKey: '', useOpenAIKey: false, openAIBaseUrl: null });
        }
      }
    }

    if (fs.existsSync(editorPath)) {
      try {
        await checkpoint(editorPath);
        const row = await readBlobRow(editorPath);
        const blob = row?.blob ?? emptyBlob();
        const key = row?.key ?? APPLICATION_USER_KEY;
        if (sidecar) stripModels(blob, sidecar.addedModels, sidecar.previousComposerModel);
        else stripModels(blob, [...VIRTUAL_AUTO_IDS], null);
        await writeBlob(editorPath, blob, key);
      } catch (err) {
        return {
          success: false,
          message: `Could not restore Grok Build settings database at ${editorPath}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    dropSidecar();
    return {
      success: true,
      message: byokRestored
        ? 'Grok Build desktop BYOK removed; previous settings restored.'
        : 'Grok Build desktop BYOK removed.',
    };
  }
}
