/**
 * BrowserKitten (Chrome MV3 extension) client adapter.
 *
 * BrowserKitten has NO configuration file and ships no import/export or
 * externally_connectable entry: its providers live in `chrome.storage.local`
 * (LevelDB under the Chrome profile), writable only from the extension's own
 * context. What it DOES have is a plain, unpacked source folder ("Load
 * unpacked" is its only distribution channel — no build step): a normal local
 * directory the gateway can write.
 *
 * So the gateway does the writing for the operator:
 *
 *   1. `setup()` drops `src/ocr-bridge.js` + `src/ocr-bridge-config.js` into
 *      the unpacked extension folder and appends `import './ocr-bridge.js';`
 *      to `src/background.js` (original kept as `background.js.bak.ocr`).
 *   2. The operator clicks Reload on BrowserKitten at chrome://extensions
 *      (the same one-click step BrowserKitten's own upgrade docs ask for).
 *   3. On service-worker start the bridge reads its generated config, merges
 *      the `ocr-*` provider records into `chrome.storage.local` (keeping the
 *      operator's own providers, replacing only `ocr-*`), and reports the
 *      outcome back to the gateway's ack endpoint. That one-time ack is what
 *      flips `hooked` — never a guess from the unreadable LevelDB.
 *   4. `teardown()` rewrites the generated config with `action: 'remove'`;
 *      after the reload + ack the bridge is stripped again (background.js
 *      restored from the backup, bridge files deleted) so the extension
 *      folder ends up exactly as it started.
 *
 * The bridge never executes remote code: its config is plain JSON (base URL,
 * key, models, nonce) and the code is a fixed local module written here.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ClientAdapter,
  ClientActionResult,
  createBackup,
  defaultGatewayPort,
  restoreBackup,
} from './base.js';
import { ClientHookStatus } from '../types.js';
import { getOcrHomeDir } from '../paths.js';
import { renameWithRetry } from '../../utils/atomic-write.js';
import { compareVersions, parseVersion } from '../../utils/semver.js';

export type BrowserKittenInstallation = {
  browser: string;
  userDataDir: string;
  profile: string;
  extensionId: string;
  extensionPath: string;
  /** The `Local Extension Settings/<id>` LevelDB directory (chrome.storage.local). */
  storageDir: string;
  /** Manifest version read from the unpacked extension folder, falling back to
   *  Chrome's recorded manifest snapshot. Absent when neither declares one. */
  version?: string;
};

const BROWSERKITTEN_RE = /browser[\s_-]*kitten/i;
const INSTALL_CACHE_TTL_MS = 10_000;
/** Chrome manifest version: 1–4 dot-separated non-negative integers. */
const EXTENSION_VERSION_RE = /^\d+(?:\.\d+){0,3}$/;

function extensionVersion(value: unknown): string | null {
  const version = typeof value === 'string' ? value.trim() : '';
  return EXTENSION_VERSION_RE.test(version) ? version : null;
}

function readExtensionFolderVersion(extensionPath: string): string | null {
  if (!extensionPath) return null;
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(extensionRoot(extensionPath), 'manifest.json'), 'utf8')
    ) as { version?: unknown };
    return extensionVersion(manifest?.version);
  } catch {
    return null;
  }
}

function compareExtensionVersions(a: string, b: string): number {
  if (parseVersion(a) && parseVersion(b)) return compareVersions(a, b);
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

const BRIDGE_FILE = 'ocr-bridge.js';
const BRIDGE_CONFIG_FILE = 'ocr-bridge-config.js';
const BRIDGE_IMPORT_LINE = "import './ocr-bridge.js';";
/** Ack route under the generic `/api/client-bootstrap/:client/ack` namespace. */
const BROWSERKITTEN_ACK_PATH = '/api/client-bootstrap/browserkitten/ack';
/** Marker checked in background.js to decide whether the bridge is installed. */
const BRIDGE_IMPORT_MARKER = 'ocr-bridge.js';
const MAX_MODEL_LENGTH = 160;
const MAX_KEY_LENGTH = 4096;

let installCache: { at: number; dirsKey: string; value: BrowserKittenInstallation[] } | null = null;

/** Candidate `User Data` roots of Chrome-family browsers on this platform. */
export function browserKittenUserDataDirs(
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local');
    return [
      path.join(local, 'Google', 'Chrome', 'User Data'),
      path.join(local, 'Microsoft', 'Edge', 'User Data'),
      path.join(local, 'Chromium', 'User Data'),
      path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data'),
    ];
  }
  if (platform === 'darwin') {
    const app = path.join(home, 'Library', 'Application Support');
    return [
      path.join(app, 'Google', 'Chrome'),
      path.join(app, 'Microsoft Edge'),
      path.join(app, 'Chromium'),
      path.join(app, 'BraveSoftware', 'Brave-Browser'),
    ];
  }
  const cfg = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
  return [
    path.join(cfg, 'google-chrome'),
    path.join(cfg, 'microsoft-edge'),
    path.join(cfg, 'chromium'),
    path.join(cfg, 'BraveSoftware', 'Brave-Browser'),
  ];
}

/**
 * Extension records live in `Secure Preferences` on modern Chrome and in
 * `Preferences` on older / Edge builds (some installs mirror a record in one
 * file only, or leave an empty `{}` stub behind in the other). Read BOTH and
 * merge per extension id, preferring fields from `Secure Preferences` — never
 * short-circuit on the first non-empty file.
 */
function readExtensionSettings(profileDir: string): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const file of ['Preferences', 'Secure Preferences']) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(profileDir, file), 'utf8')) as {
        extensions?: { settings?: Record<string, unknown> };
      };
      const settings = parsed?.extensions?.settings;
      if (!settings || typeof settings !== 'object') continue;
      for (const [extensionId, raw] of Object.entries(settings)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const prev = merged[extensionId];
        merged[extensionId] =
          prev && typeof prev === 'object' && !Array.isArray(prev)
            ? { ...(prev as Record<string, unknown>), ...(raw as Record<string, unknown>) }
            : raw;
      }
    } catch {
      /* missing/unreadable: try the next file */
    }
  }
  return merged;
}

/** Read-only discovery of BrowserKitten installations across browser profiles. */
export function findBrowserKittenInstallations(
  userDataDirs: string[] = browserKittenUserDataDirs(),
): BrowserKittenInstallation[] {
  const found: BrowserKittenInstallation[] = [];
  for (const userDataDir of userDataDirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(userDataDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const profile = entry.name;
      if (profile !== 'Default' && !/^Profile \d+$/.test(profile)) continue;
      const profileDir = path.join(userDataDir, profile);
      const settings = readExtensionSettings(profileDir);
      for (const [extensionId, raw] of Object.entries(settings)) {
        if (!raw || typeof raw !== 'object') continue;
        const rec = raw as Record<string, unknown>;
        const manifest = (rec.manifest && typeof rec.manifest === 'object' ? rec.manifest : {}) as Record<string, unknown>;
        const name = typeof manifest.name === 'string' ? manifest.name : '';
        const shortName = typeof manifest.short_name === 'string' ? manifest.short_name : '';
        const extPath = typeof rec.path === 'string' ? rec.path : '';
        if (
          !BROWSERKITTEN_RE.test(name) &&
          !BROWSERKITTEN_RE.test(shortName) &&
          !BROWSERKITTEN_RE.test(extPath)
        ) {
          continue;
        }
        const version =
          readExtensionFolderVersion(extPath) ??
          extensionVersion(manifest.version);
        found.push({
          browser: path.basename(path.dirname(userDataDir)) || 'chromium',
          userDataDir,
          profile,
          extensionId,
          extensionPath: extPath,
          storageDir: path.join(profileDir, 'Local Extension Settings', extensionId),
          ...(version ? { version } : {}),
        });
      }
    }
  }
  return found;
}

function discoverInstallations(force = false): BrowserKittenInstallation[] {
  const dirs = browserKittenUserDataDirs();
  const dirsKey = dirs.join('\0');
  if (!force && installCache && installCache.dirsKey === dirsKey && Date.now() - installCache.at < INSTALL_CACHE_TTL_MS) {
    return installCache.value;
  }
  const value = findBrowserKittenInstallations(dirs);
  installCache = { at: Date.now(), dirsKey, value };
  return value;
}

/** Test hook: drop the discovery cache (env/profile changes in tests). */
export function resetBrowserKittenInstallCache(): void {
  installCache = null;
}

// ---------------------------------------------------------------------------
// Bridge files written into the unpacked extension folder
// ---------------------------------------------------------------------------

function extensionRoot(extensionPath: string): string {
  return path.resolve(extensionPath);
}
function backgroundPath(root: string): string {
  return path.join(root, 'src', 'background.js');
}
function bridgePath(root: string): string {
  return path.join(root, 'src', BRIDGE_FILE);
}
function bridgeConfigPath(root: string): string {
  return path.join(root, 'src', BRIDGE_CONFIG_FILE);
}

/** A directory usable as an unpacked BrowserKitten root (manifest + background). */
export function isBrowserKittenExtensionRoot(root: string): boolean {
  try {
    return fs.existsSync(path.join(root, 'manifest.json')) && fs.existsSync(backgroundPath(root));
  } catch {
    return false;
  }
}

function writeTextAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    renameWithRetry(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* best effort */
    }
    throw err;
  }
}

export type BrowserKittenBridgeConfig = {
  nonce: string;
  action: 'apply' | 'remove';
  ackUrl: string;
  baseURL?: string;
  apiKey?: string;
  chatModel?: string;
  execModel?: string;
};

/** Generated config module the bridge imports (plain values, rewritten per command). */
export function browserKittenBridgeConfigSource(config: BrowserKittenBridgeConfig): string {
  return (
    '// Generated by OmniCellRouter — rewritten on every setup/teardown. Do not edit.\n' +
    `export const OCR_BRIDGE_CONFIG = ${JSON.stringify(config, null, 2)};\n`
  );
}

/**
 * The fixed bridge module placed in `src/ocr-bridge.js`. Runs at service-worker
 * start inside the extension's own context: applies the configured patch once
 * per nonce (applied nonce remembered in storage so wake-ups stay idempotent)
 * and reports the outcome to the gateway ack endpoint (acked nonce remembered
 * so a failed report is retried on the next wake).
 */
const BROWSERKITTEN_BRIDGE_SOURCE = String.raw`// OmniCellRouter bridge for BrowserKitten (generated — do not edit).
// Applies the command in ./ocr-bridge-config.js once per nonce and acks it.
import { OCR_BRIDGE_CONFIG as cfg } from './ocr-bridge-config.js';

const APPLIED_KEY = 'ocr_bridge_applied_nonce';
const ACKED_KEY = 'ocr_bridge_acked_nonce';
const OCR_PREFIX = 'ocr-';
const CHAT_ID = 'ocr-inference';
const JEV_ID = 'ocr-system1';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

let inflight = null;

async function runBridge() {
  if (!isRecord(cfg) || typeof cfg.nonce !== 'string' || !cfg.nonce) return;
  if (cfg.action !== 'apply' && cfg.action !== 'remove') return;
  const state = await chrome.storage.local.get([
    'browserbot_providers',
    'browserbot_active_provider_id',
    'browserbot_active_jev_provider_id',
    APPLIED_KEY,
    ACKED_KEY,
  ]);
  if (state[APPLIED_KEY] !== cfg.nonce) {
    const rawProviders = Array.isArray(state.browserbot_providers) ? state.browserbot_providers : [];
    const kept = rawProviders.filter(
      (provider) => !(isRecord(provider) && typeof provider.id === 'string' && provider.id.indexOf(OCR_PREFIX) === 0)
    );
    let patch;
    if (cfg.action === 'remove') {
      const chatCandidates = kept.filter(
        (provider) => isRecord(provider) && (provider.purpose === undefined || provider.purpose === null || provider.purpose === 'chat')
      );
      const jevCandidates = kept.filter((provider) => isRecord(provider) && provider.purpose === 'jev');
      const pick = (current, list) => {
        if (typeof current === 'string' && current && list.some((provider) => provider.id === current)) return current;
        const first = list[0] && list[0].id;
        return typeof first === 'string' && first ? first : null;
      };
      const nextChatId = pick(state.browserbot_active_provider_id, chatCandidates);
      const nextJevId = pick(state.browserbot_active_jev_provider_id, jevCandidates);
      const activeChat = chatCandidates.filter((provider) => provider.id === nextChatId)[0] || null;
      patch = {
        browserbot_providers: kept,
        browserbot_active_provider_id: nextChatId,
        browserbot_active_jev_provider_id: nextJevId,
        browserbot_api_base:
          activeChat && typeof activeChat.baseURL === 'string' ? activeChat.baseURL.replace(/\/+$/, '') : '',
        browserbot_api_key: activeChat && typeof activeChat.apiKey === 'string' ? activeChat.apiKey : '',
        selected_model: activeChat && typeof activeChat.model === 'string' ? activeChat.model : '',
      };
    } else {
      const now = Date.now();
      const chatModel = typeof cfg.chatModel === 'string' && cfg.chatModel.trim() ? cfg.chatModel.trim() : 'auto';
      const execModel = typeof cfg.execModel === 'string' && cfg.execModel.trim() ? cfg.execModel.trim() : 'auto';
      patch = {
        browserbot_providers: kept.concat([
          {
            id: CHAT_ID,
            name: 'OmniCellRouter',
            baseURL: cfg.baseURL,
            apiKey: cfg.apiKey,
            model: chatModel,
            protocol: 'openai-compatible',
            purpose: 'chat',
            createdAt: now,
          },
          {
            id: JEV_ID,
            name: 'OmniCellRouter System1',
            baseURL: cfg.baseURL,
            apiKey: cfg.apiKey,
            model: execModel,
            purpose: 'jev',
            createdAt: now,
          },
        ]),
        browserbot_active_provider_id: CHAT_ID,
        browserbot_active_jev_provider_id: JEV_ID,
        browserbot_api_base: cfg.baseURL,
        browserbot_api_key: cfg.apiKey,
        selected_model: chatModel,
      };
    }
    await chrome.storage.local.set(patch);
    await chrome.storage.local.set({ [APPLIED_KEY]: cfg.nonce });
  }
  if (state[ACKED_KEY] !== cfg.nonce && typeof cfg.ackUrl === 'string' && cfg.ackUrl) {
    try {
      const res = await fetch(cfg.ackUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          nonce: cfg.nonce,
          action: cfg.action,
          extensionId: chrome.runtime && chrome.runtime.id ? chrome.runtime.id : null,
        }),
      });
      if (res && res.ok) await chrome.storage.local.set({ [ACKED_KEY]: cfg.nonce });
    } catch (err) {
      console.warn('[OmniCellRouter] bridge ack failed', err);
    }
  }
}

function ensureBridge() {
  if (!inflight) {
    inflight = runBridge().catch((err) => {
      console.warn('[OmniCellRouter] bridge failed', err);
    });
  }
  return inflight;
}

ensureBridge();
try {
  chrome.runtime.onStartup.addListener(() => {
    ensureBridge();
  });
  chrome.runtime.onInstalled.addListener(() => {
    ensureBridge();
  });
} catch (err) {
  /* listeners unavailable outside the extension runtime */
}
`;

export function browserKittenBridgeSource(): string {
  return BROWSERKITTEN_BRIDGE_SOURCE;
}

/** Whether the bridge is fully present and wired into background.js. */
export function isBrowserKittenBridgeInstalled(root: string): boolean {
  try {
    const resolved = extensionRoot(root);
    const bg = backgroundPath(resolved);
    if (!fs.existsSync(bg) || !fs.existsSync(bridgePath(resolved)) || !fs.existsSync(bridgeConfigPath(resolved))) {
      return false;
    }
    return fs.readFileSync(bg, 'utf8').includes(BRIDGE_IMPORT_MARKER);
  } catch {
    return false;
  }
}

/**
 * Write (or rewrite) the bridge files into an unpacked extension root. Order
 * matters: config first, bridge module second, background.js patch LAST — a
 * crash halfway leaves inert files rather than a broken import.
 */
export function installBrowserKittenBridge(root: string, config: BrowserKittenBridgeConfig): void {
  const resolved = extensionRoot(root);
  const bg = backgroundPath(resolved);
  if (!fs.existsSync(bg)) {
    throw new Error(`BrowserKitten background.js not found under ${resolved}`);
  }
  writeTextAtomic(bridgeConfigPath(resolved), browserKittenBridgeConfigSource(config));
  writeTextAtomic(bridgePath(resolved), BROWSERKITTEN_BRIDGE_SOURCE);
  const current = fs.readFileSync(bg, 'utf8');
  if (!current.includes(BRIDGE_IMPORT_MARKER)) {
    // A pristine background.js means any existing backup was taken from an
    // OLDER extension version (an unpacked update replaced background.js but
    // left the `.bak.ocr`). Keeping it would make a later teardown restore
    // that old source over the current one — refresh the snapshot instead.
    const staleBackup = `${bg}.bak.ocr`;
    if (fs.existsSync(staleBackup)) {
      try {
        fs.unlinkSync(staleBackup);
      } catch {
        /* best effort: createBackup below will not overwrite an existing copy */
      }
    }
    createBackup(bg);
    writeTextAtomic(bg, current.replace(/\s*$/, '\n') + `${BRIDGE_IMPORT_LINE}\n`);
  }
}

/**
 * Restore background.js (backup first, then bridge + generated config removed)
 * — the extension folder returns to its pre-hookup contents.
 */
export function uninstallBrowserKittenBridge(root: string): void {
  const resolved = extensionRoot(root);
  const bg = backgroundPath(resolved);
  const backup = `${bg}.bak.ocr`;
  try {
    const current = fs.existsSync(bg) ? fs.readFileSync(bg, 'utf8') : '';
    if (current.includes(BRIDGE_IMPORT_MARKER)) {
      if (!restoreBackup(bg)) {
        // No usable backup (removed by hand): strip only our import line.
        const next = current
          .split('\n')
          .filter((line) => line.trim() !== BRIDGE_IMPORT_LINE)
          .join('\n');
        writeTextAtomic(bg, next);
      }
    } else if (fs.existsSync(backup)) {
      // background.js is NOT ours (replaced by an extension update): restoring
      // the leftover snapshot would downgrade it — drop the stale backup.
      fs.unlinkSync(backup);
    }
  } finally {
    for (const file of [bridgePath(resolved), bridgeConfigPath(resolved)]) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* already gone */
      }
    }
  }
}

/** Unique, actually usable unpacked extension roots discovered on this machine. */
export function resolveBrowserKittenRoots(
  installations: BrowserKittenInstallation[] = discoverInstallations()
): string[] {
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const installation of installations) {
    if (!installation.extensionPath) continue;
    const root = extensionRoot(installation.extensionPath);
    if (seen.has(root)) continue;
    if (!isBrowserKittenExtensionRoot(root)) continue;
    seen.add(root);
    roots.push(root);
  }
  return roots;
}

/**
 * Installed BrowserKitten version: the highest manifest version across the
 * detected unpacked extension folders, falling back to the manifest snapshot
 * Chrome recorded for the extension. Null when no version can be read — the
 * row carries NO version fact rather than "not installed" (ADR-0047).
 */
export function detectBrowserKittenVersion(
  roots: string[],
  installations: BrowserKittenInstallation[] = []
): string | null {
  const candidates: string[] = [];
  for (const root of roots) {
    const version = readExtensionFolderVersion(root);
    if (version) candidates.push(version);
  }
  if (candidates.length === 0) {
    for (const installation of installations) {
      if (installation.version) candidates.push(installation.version);
    }
  }
  let newest: string | null = null;
  for (const version of candidates) {
    if (!newest || compareExtensionVersions(version, newest) > 0) newest = version;
  }
  return newest;
}

// ---------------------------------------------------------------------------
// Persistent state (`<ocrHome>/browserkitten-state.json`)
// ---------------------------------------------------------------------------

export type BrowserKittenPending = {
  nonce: string;
  action: 'apply' | 'remove';
  baseURL: string;
};
export type BrowserKittenState = {
  hooked: boolean;
  /** Gateway base URL the last applied patch pointed at (…/v1). */
  baseURL: string;
  /** Last written command the bridge has not acknowledged yet (awaiting a reload). */
  pending?: BrowserKittenPending;
  /** Extension roots the pending/installed bridge files live in. */
  roots?: string[];
  /** Model ids last provisioned (echoed back into the console's slot pickers). */
  models?: { main?: string; decision?: string };
  extensionId?: string;
  updatedAt: number;
};

export function browserKittenStatePath(): string {
  return path.join(getOcrHomeDir(), 'browserkitten-state.json');
}

export function readBrowserKittenState(): BrowserKittenState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(browserKittenStatePath(), 'utf8')) as Record<string, unknown>;
    if (typeof parsed?.hooked !== 'boolean' || typeof parsed?.baseURL !== 'string') return null;
    const state: BrowserKittenState = {
      hooked: parsed.hooked,
      baseURL: parsed.baseURL,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    };
    const pending = parsed.pending;
    if (pending && typeof pending === 'object') {
      const p = pending as Record<string, unknown>;
      if (
        typeof p.nonce === 'string' &&
        (p.action === 'apply' || p.action === 'remove') &&
        typeof p.baseURL === 'string'
      ) {
        state.pending = { nonce: p.nonce, action: p.action, baseURL: p.baseURL };
      }
    }
    if (Array.isArray(parsed.roots)) {
      const roots = parsed.roots.filter((r): r is string => typeof r === 'string' && r.length > 0);
      if (roots.length > 0) state.roots = roots;
    }
    if (typeof parsed.extensionId === 'string' && parsed.extensionId) state.extensionId = parsed.extensionId;
    const models = parsed.models;
    if (models && typeof models === 'object') {
      const m = models as Record<string, unknown>;
      const normalized: { main?: string; decision?: string } = {};
      if (typeof m.main === 'string' && m.main) normalized.main = m.main;
      if (typeof m.decision === 'string' && m.decision) normalized.decision = m.decision;
      if (normalized.main || normalized.decision) state.models = normalized;
    }
    return state;
  } catch {
    return null;
  }
}

export function writeBrowserKittenState(state: BrowserKittenState): void {
  const target = browserKittenStatePath();
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  writeTextAtomic(target, JSON.stringify(state, null, 2) + '\n');
}

function normalizeModel(raw: unknown, fallback = 'auto'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().slice(0, MAX_MODEL_LENGTH);
  return trimmed || fallback;
}

export class BrowserKittenClientAdapter implements ClientAdapter {
  name = 'browserkitten' as const;
  displayName = 'BrowserKitten';
  hookKind = 'config' as const;
  /** Bridge files carry models + key only — no catalog metadata to refresh. */
  modelMetadataSync = false as const;
  icon = 'browserkitten';

  getConfigPath(): string {
    return discoverInstallations()[0]?.storageDir ?? '';
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const installations = discoverInstallations();
    const roots = resolveBrowserKittenRoots(installations);
    const primary = installations[0];
    const state = readBrowserKittenState();
    const bridgeInstalled = roots.some((root) => isBrowserKittenBridgeInstalled(root));
    const version = roots.length > 0 ? detectBrowserKittenVersion(roots, installations) : null;
    // One-time ack, not a live probe: whatever the last reloaded bridge
    // reported stays authoritative — but only while the bridge files are
    // still in the extension folder (a BrowserKitten update replaces them).
    const hooked = !!state?.hooked && bridgeInstalled;

    let details: string;
    if (roots.length === 0) {
      details = 'BrowserKitten extension not detected in any Chrome / Edge profile';
    } else if (state?.pending) {
      details =
        state.pending.action === 'apply'
          ? 'BrowserKitten files written; reload the extension at chrome://extensions to finish hookup'
          : 'BrowserKitten removal written; reload the extension at chrome://extensions to disconnect';
    } else if (hooked) {
      details = `BrowserKitten is configured for OmniCellRouter (${state?.baseURL})`;
    } else if (state && !state.hooked) {
      details = 'BrowserKitten was disconnected from OmniCellRouter; click setup to hook it again';
    } else {
      details = 'BrowserKitten detected; click setup to write the bridge into its unpacked folder';
    }

    return {
      name: this.name,
      displayName: this.displayName,
      configPath: primary?.storageDir ?? '',
      exists: roots.length > 0,
      hooked,
      backupExists: roots.some((root) => fs.existsSync(`${backgroundPath(root)}.bak.ocr`)),
      ...(primary?.extensionId ? { extensionId: primary.extensionId } : {}),
      details,
      ...(version
        ? { version: { current: version, state: 'ok' as const, meetsMin: true } }
        : {}),
      modelSlots: [
        { key: 'main', value: state?.models?.main, default: 'auto' },
        { key: 'decision', value: state?.models?.decision, default: 'auto' },
      ],
      extraModels: [],
    };
  }

  async setup(options?: {
    port?: number;
    models?: Record<string, string>;
    apiKey?: string;
  }): Promise<ClientActionResult> {
    const apiKey = typeof options?.apiKey === 'string' ? options.apiKey.trim() : '';
    if (!apiKey) {
      return { success: false, message: 'BrowserKitten setup requires a gateway API key.' };
    }
    if (apiKey.length > MAX_KEY_LENGTH) {
      return { success: false, message: 'BrowserKitten setup API key is too long.' };
    }
    // Fresh scan: the operator may have just loaded the extension in
    // chrome://extensions, so never answer setup from a cached empty result.
    const roots = resolveBrowserKittenRoots(discoverInstallations(true));
    if (roots.length === 0) {
      return {
        success: false,
        reasonCode: 'browserkitten_not_installed',
        message:
          'BrowserKitten extension was not found in any Chrome / Edge profile. Install it via "Load unpacked" at chrome://extensions first.',
      };
    }
    const port = options?.port || defaultGatewayPort();
    const baseURL = `http://127.0.0.1:${port}/v1`;
    const ackUrl = `http://127.0.0.1:${port}${BROWSERKITTEN_ACK_PATH}`;
    const chatModel = normalizeModel(options?.models?.main);
    const execModel = normalizeModel(options?.models?.decision);
    const nonce = crypto.randomBytes(12).toString('hex');
    const previous = readBrowserKittenState();

    try {
      for (const root of roots) {
        installBrowserKittenBridge(root, {
          nonce,
          action: 'apply',
          ackUrl,
          baseURL,
          apiKey,
          chatModel,
          execModel,
        });
      }
    } catch (err) {
      return {
        success: false,
        reasonCode: 'browserkitten_write_failed',
        params: { detail: err instanceof Error ? err.message : String(err) },
        message: `Could not write the BrowserKitten bridge into its extension folder: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    writeBrowserKittenState({
      hooked: !!previous?.hooked,
      baseURL: previous?.hooked ? previous.baseURL : '',
      pending: { nonce, action: 'apply', baseURL },
      roots,
      models: { main: chatModel, decision: execModel },
      ...(previous?.extensionId ? { extensionId: previous.extensionId } : {}),
      updatedAt: Date.now(),
    });

    return {
      success: true,
      message: `BrowserKitten bridge written (${roots.length} extension folder${roots.length === 1 ? '' : 's'}); reload BrowserKitten at chrome://extensions to apply (${baseURL}).`,
    };
  }

  async teardown(): Promise<ClientActionResult> {
    const state = readBrowserKittenState();
    const installations = discoverInstallations();
    const discovered = resolveBrowserKittenRoots(installations);
    const roots = Array.from(
      new Set([...(state?.roots ?? []), ...discovered].map((root) => extensionRoot(root)))
    ).filter((root) => isBrowserKittenBridgeInstalled(root));

    if (roots.length === 0) {
      if (state && (state.hooked || state.pending)) {
        writeBrowserKittenState({ hooked: false, baseURL: '', updatedAt: Date.now() });
        return { success: true, message: 'BrowserKitten hookup state cleared.' };
      }
      return {
        success: false,
        message: 'BrowserKitten bridge is not installed; nothing to restore.',
      };
    }

    const port = defaultGatewayPort();
    const ackUrl = `http://127.0.0.1:${port}${BROWSERKITTEN_ACK_PATH}`;
    const nonce = crypto.randomBytes(12).toString('hex');
    try {
      for (const root of roots) {
        installBrowserKittenBridge(root, { nonce, action: 'remove', ackUrl });
      }
    } catch (err) {
      return {
        success: false,
        reasonCode: 'browserkitten_write_failed',
        params: { detail: err instanceof Error ? err.message : String(err) },
        message: `Could not write the BrowserKitten removal command: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    writeBrowserKittenState({
      hooked: !!state?.hooked,
      baseURL: state?.baseURL ?? '',
      pending: { nonce, action: 'remove', baseURL: '' },
      roots,
      ...(state?.models ? { models: state.models } : {}),
      ...(state?.extensionId ? { extensionId: state.extensionId } : {}),
      updatedAt: Date.now(),
    });

    return {
      success: true,
      message: 'BrowserKitten removal written; reload BrowserKitten at chrome://extensions to disconnect.',
    };
  }
}
