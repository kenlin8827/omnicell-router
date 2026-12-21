import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ClientAdapter,
  createBackup,
  describeBackup,
  restoreBackup,
  defaultGatewayPort,
} from './base.js';
import { renameWithRetry } from '../../utils/atomic-write.js';
import { runCommand } from '../../utils/run-command.js';
import { compareVersions, parseVersion } from '../../utils/semver.js';
import { ClientHookStatus, VIRTUAL_AUTO_IDS } from '../types.js';
import { composeHookModelIds, resolveClientModelMeta, type ClientModelMeta } from './model-meta.js';

/**
 * Hook target: ZCode (Z.ai desktop / CLI coding agent). Model providers live in
 * `~/.zcode/v2/provider_config.json` (schemaVersion 1, strict JSON, hot-reloaded
 * once per second; `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` overrides the path).
 * ByOK is the vendor's custom-provider path: ONE managed provider rule
 * (`omnicell-router`) with `access.type: 'api-key'` and an
 * `openai-chat-completions` endpoint on the gateway's `/v1` root, its model
 * membership in `personalModelIds`/`modelOrder`, per-model overrides in
 * `providerModelRules`, and the default selection pinned to our main slot.
 *
 * The provider rule is additive: existing providers, model rules and order are
 * untouched apart from our own entries. ZCode rewrites a valid file into its
 * canonical form, so the previous default selection is NOT stashed in-file —
 * the first-snapshot backup (`createBackup`) carries it and teardown is
 * restore-then-strip (kimi pattern) so a repeat setup cannot leave the hook.
 */

const OCR_PROVIDER_ID = 'omnicell-router';
const OCR_PROVIDER_NAME = 'OmniCellRouter';
const API_TYPE = 'openai-chat-completions';
/** Effort rungs exposed in ZCode's selector — the gateway's own ladder tail
 *  (same set kimi publishes). `thinkingLevelMap` narrows it per model. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

type JsonRecord = Record<string, unknown>;

const asRecord = (value: unknown): JsonRecord | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : null;

/** Install roots for the ZCode desktop app. `ZCODE_INSTALL_DIR` is the
 *  escape hatch for custom locations (and the test seam; it may point at an
 *  install root, a macOS `.app`, an `app.asar`, or an `.AppImage`).
 *  Windows NSIS installs can live on any drive, so the uninstall registry is
 *  consulted separately; Linux packages install to `/opt/ZCode`; macOS ships
 *  `ZCode.app` in `/Applications` or the user's `~/Applications`. */
export function zcodeInstallRoots(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()
): string[] {
  const override = env.ZCODE_INSTALL_DIR?.trim();
  if (override) return [path.resolve(override)];
  if (platform === 'win32') {
    const p = path.win32;
    const roots: string[] = [];
    const local = env.LOCALAPPDATA?.trim() || p.join(home, 'AppData', 'Local');
    roots.push(p.join(local, 'Programs', 'ZCode'));
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432'] as const) {
      const dir = env[key]?.trim();
      if (dir) roots.push(p.join(dir, 'ZCode'));
    }
    return [...new Set(roots)];
  }
  const p = path.posix;
  if (platform === 'darwin') {
    return [p.join('/Applications', 'ZCode.app'), p.join(home, 'Applications', 'ZCode.app')];
  }
  return [
    '/opt/ZCode',
    '/opt/zcode',
    '/usr/lib/zcode',
    '/usr/share/zcode',
    p.join(home, '.local', 'opt', 'ZCode'),
  ];
}

function normalizeVersion(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const version = raw.trim().replace(/^[vV]/, '');
  return parseVersion(version) ? version : null;
}

/** Read `version` from an Electron `app.asar` archive's root `package.json`.
 *  Only the JSON header is parsed; file contents stay untouched. Returns null
 *  for a missing, foreign, or malformed archive. */
export function readAsarPackageVersion(asarPath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(asarPath, 'r');
    const fileSize = fs.fstatSync(fd).size;
    const head = Buffer.alloc(16);
    if (fs.readSync(fd, head, 0, 16, 0) < 16) return null;
    const headerSize = head.readUInt32LE(4);
    const jsonLen = head.readUInt32LE(12);
    if (headerSize < 8 || jsonLen <= 0 || jsonLen > 8 * 1024 * 1024 || 16 + jsonLen > fileSize) return null;
    const headerBuf = Buffer.alloc(jsonLen);
    if (fs.readSync(fd, headerBuf, 0, jsonLen, 16) < jsonLen) return null;
    const header = JSON.parse(headerBuf.toString('utf8')) as {
      files?: Record<string, { size?: unknown; offset?: unknown }>;
    };
    const entry = header.files?.['package.json'];
    const size = typeof entry?.size === 'number' ? entry.size : NaN;
    const relOffset = Number(entry?.offset);
    const offset = 8 + headerSize + relOffset;
    if (!Number.isFinite(offset) || !Number.isFinite(size) || size <= 0 || size > 1024 * 1024) return null;
    if (offset < 0 || offset + size > fileSize) return null;
    const manifestBuf = Buffer.alloc(size);
    if (fs.readSync(fd, manifestBuf, 0, size, offset) < size) return null;
    const manifest = JSON.parse(manifestBuf.toString('utf8')) as { version?: unknown };
    return normalizeVersion(manifest.version);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

function readPackageJsonVersion(pkgPath: string): string | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return normalizeVersion(manifest.version);
  } catch {
    return null;
  }
}

/** Fallback for macOS bundles whose asar is missing: read the app version
 *  from the XML Info.plist (all Electron builds emit one). */
function readPlistVersion(plistPath: string): string | null {
  try {
    const content = fs.readFileSync(plistPath, 'utf8');
    for (const key of ['CFBundleShortVersionString', 'CFBundleVersion']) {
      const match = new RegExp(`<key>\\s*${key}\\s*</key>\\s*<string>\\s*([^<]+?)\\s*</string>`).exec(content);
      const version = normalizeVersion(match?.[1]);
      if (version) return version;
    }
  } catch {
    /* unreadable or foreign plist */
  }
  return null;
}

/** Version carried by ZCode's AppImage artifact names
 *  (`ZCode-4.2.1-linux-x64.AppImage`). Renamed AppImages simply report null. */
export function parseAppImageFilenameVersion(filePath: string): string | null {
  const base = path.posix.basename(filePath.replace(/\\/g, '/'));
  if (!/\.appimage$/i.test(base) || !/^zcode/i.test(base)) return null;
  const match = /(\d+\.\d+\.\d+)/.exec(base);
  return match ? normalizeVersion(match[1]) : null;
}

function readDesktopEntryAppImage(desktopPath: string): string | null {
  try {
    const content = fs.readFileSync(desktopPath, 'utf8');
    const line = content.split(/\r?\n/).find(l => /^\s*Exec\s*=/.test(l));
    if (!line) return null;
    const raw = line.replace(/^\s*Exec\s*=\s*/, '');
    const tokens: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;
    let escaped = false;
    for (const ch of raw) {
      if (escaped) {
        const escapable = ch === '"' || ch === '\\' || ch === '$' || ch === '`' || (quote === null && /\s/.test(ch));
        current += escapable ? ch : `\\${ch}`;
        escaped = false;
        continue;
      }
      if (ch === '\\' && quote !== "'") {
        escaped = true;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        else current += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (current) {
          tokens.push(current);
          current = '';
        }
        continue;
      }
      current += ch;
    }
    if (current) tokens.push(current);
    let index = 0;
    if (tokens[index] === 'env') {
      index += 1;
      while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1;
    }
    const program = tokens[index];
    if (!program || !/\.appimage$/i.test(program)) return null;
    if (!/^zcode/i.test(path.basename(program.replace(/\\/g, '/')))) return null;
    return path.isAbsolute(program) ? program : null;
  } catch {
    return null;
  }
}

/** Find AppImages the way Linux desktops launch them: ambient `APPIMAGE` env,
 *  common user install dirs, or `.desktop` integration entries. */
export function discoverLinuxAppImages(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string[] {
  const roots: string[] = [];
  const ambient = env.APPIMAGE?.trim();
  if (ambient) roots.push(ambient);
  for (const dir of [path.join(home, 'Applications'), path.join(home, 'AppImages'), path.join(home, '.local', 'bin')]) {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if ((entry.isFile() || entry.isSymbolicLink()) && /^zcode.*\.appimage$/i.test(entry.name)) {
          roots.push(path.join(dir, entry.name));
        }
      }
    } catch {
      /* missing directory */
    }
  }
  const dataHome = env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share');
  for (const desktopDir of [path.join(dataHome, 'applications'), '/usr/share/applications']) {
    try {
      for (const entry of fs.readdirSync(desktopDir, { withFileTypes: true })) {
        if (!entry.isFile() || !/\.desktop$/i.test(entry.name) || !/zcode/i.test(entry.name)) continue;
        const target = readDesktopEntryAppImage(path.join(desktopDir, entry.name));
        if (target) roots.push(target);
      }
    } catch {
      /* missing directory */
    }
  }
  return [...new Set(roots)];
}

function versionFromInstallRoot(root: string): string | null {
  try {
    if (fs.statSync(root).isFile()) {
      return /\.asar$/i.test(root) ? readAsarPackageVersion(root) : parseAppImageFilenameVersion(root);
    }
  } catch {
    return null;
  }
  for (const rel of [
    ['resources', 'app.asar'],
    ['Contents', 'Resources', 'app.asar'],
    ['app.asar'],
  ]) {
    const version = readAsarPackageVersion(path.join(root, ...rel));
    if (version) return version;
  }
  for (const rel of [
    ['resources', 'app', 'package.json'],
    ['Contents', 'Resources', 'app', 'package.json'],
    ['app', 'package.json'],
  ]) {
    const version = readPackageJsonVersion(path.join(root, ...rel));
    if (version) return version;
  }
  for (const rel of [['Contents', 'Info.plist'], ['Info.plist']]) {
    const version = readPlistVersion(path.join(root, ...rel));
    if (version) return version;
  }
  return null;
}

/** Newest desktop build found under explicit install roots. */
export function detectZCodeVersionInRoots(roots: string[]): string | null {
  let newest: string | null = null;
  for (const root of roots) {
    const version = versionFromInstallRoot(root);
    if (version && (!newest || compareVersions(version, newest) > 0)) newest = version;
  }
  return newest;
}

/** Parse ZCode's Windows uninstall entry from `reg query /s` output. */
export function parseZCodeRegistryEntry(stdout: string): { version: string | null; installRoot: string | null } | null {
  for (const block of stdout.split(/\r?\n\s*\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const value = (name: string): string | null => {
      const line = lines.find(l => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+`).test(l));
      if (!line) return null;
      const raw = line.replace(new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+`, ''), '').trim();
      return raw || null;
    };
    const displayName = value('DisplayName');
    if (!displayName || !/^ZCode(?:\b|\s)/i.test(displayName)) continue;
    const rawVersion = value('DisplayVersion');
    const version =
      normalizeVersion(rawVersion) ??
      normalizeVersion(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(displayName)?.[1]);
    return {
      version,
      installRoot: value('InstallLocation'),
    };
  }
  return null;
}

let registryVersionCache: { at: number; version: string | null } | null = null;
const REGISTRY_VERSION_TTL_MS = 5 * 60 * 1000;

async function detectWindowsRegistryVersion(): Promise<string | null> {
  if (registryVersionCache && Date.now() - registryVersionCache.at < REGISTRY_VERSION_TTL_MS) {
    return registryVersionCache.version;
  }
  let version: string | null = null;
  const hives = [
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  for (const key of hives) {
    const res = await runCommand('reg', ['query', key, '/s', '/f', 'ZCode', '/d'], 3000);
    if (!res.ok) continue;
    const entry = parseZCodeRegistryEntry(res.stdout);
    if (!entry) continue;
    if (entry.installRoot) {
      const fromAsar = versionFromInstallRoot(entry.installRoot);
      if (fromAsar) {
        version = fromAsar;
        break;
      }
    }
    if (entry.version) {
      version = entry.version;
      break;
    }
  }
  registryVersionCache = { at: Date.now(), version };
  return version;
}

/** Installed ZCode desktop version, or null when no known layout/entry exists
 *  (the row then carries NO version fact, never a "not installed" verdict). */
export async function detectZCodeVersion(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()
): Promise<string | null> {
  const override = env.ZCODE_INSTALL_DIR?.trim();
  if (override) return detectZCodeVersionInRoots([path.resolve(override)]);
  const fromRoots = detectZCodeVersionInRoots(zcodeInstallRoots(env, platform, home));
  if (fromRoots) return fromRoots;
  if (platform === 'linux') {
    const fromAppImages = detectZCodeVersionInRoots(discoverLinuxAppImages(env, home));
    if (fromAppImages) return fromAppImages;
  }
  if (platform === 'win32') return detectWindowsRegistryVersion();
  return null;
}

/** Known containers whose shape must be sane before we write — persisting an
 *  empty registry over a file we cannot understand would destroy user data. */
function invalidRoot(value: unknown): string | null {
  const root = asRecord(value);
  if (!root) return 'root must be a JSON object';
  const config = root.config;
  if (config !== undefined && config !== null && !asRecord(config)) return 'config must be an object';
  const cfg = asRecord(config);
  if (!cfg) return null;
  const pcr = cfg.providerConfigRules;
  if (pcr !== undefined && pcr !== null) {
    const rec = asRecord(pcr);
    if (!rec) return 'config.providerConfigRules must be an object';
    if (rec.providerRules !== undefined && rec.providerRules !== null && !Array.isArray(rec.providerRules)) {
      return 'config.providerConfigRules.providerRules must be an array';
    }
  }
  const mcr = cfg.modelConfigRules;
  if (mcr !== undefined && mcr !== null) {
    const rec = asRecord(mcr);
    if (!rec) return 'config.modelConfigRules must be an object';
    for (const key of ['providerModelRules', 'manualProviderModelRules']) {
      if (rec[key] !== undefined && rec[key] !== null && !Array.isArray(rec[key])) {
        return `config.modelConfigRules.${key} must be an array`;
      }
    }
  }
  if (cfg.providerOrder !== undefined && cfg.providerOrder !== null && !Array.isArray(cfg.providerOrder)) {
    return 'config.providerOrder must be an array';
  }
  if (cfg.defaultModelSelection !== undefined && cfg.defaultModelSelection !== null && !asRecord(cfg.defaultModelSelection)) {
    return 'config.defaultModelSelection must be an object';
  }
  return null;
}

export class ZCodeClientAdapter implements ClientAdapter {
  name = 'zcode' as const;
  hookKind = 'config' as const;
  displayName = 'ZCode';

  getConfigPath(): string {
    const override = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim();
    if (override) return override;
    return path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json');
  }

  private readJson(filePath: string): JsonRecord | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return asRecord(parsed);
    } catch {
      return null;
    }
  }

  private writeJson(filePath: string, data: JsonRecord): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.ocr`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    renameWithRetry(tmp, filePath);
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const exists = fs.existsSync(configPath);
    let hooked = false;
    let details = 'No ZCode provider config detected';
    let mainValue: string | undefined;
    let extras: string[] | undefined;

    if (exists) {
      const data = this.readJson(configPath);
      if (data) {
        const config = asRecord(data.config);
        const pcr = asRecord(config?.providerConfigRules);
        const rules = Array.isArray(pcr?.providerRules) ? pcr!.providerRules : [];
        const rule = rules.map(asRecord).find(r => r?.providerId === OCR_PROVIDER_ID);
        const ruleConfig = asRecord(rule?.config);
        const api = asRecord(ruleConfig?.api);
        const baseUrl = typeof api?.baseUrl === 'string' ? api.baseUrl : undefined;
        const gwPort = defaultGatewayPort();
        if (baseUrl && baseUrl.includes(`127.0.0.1:${gwPort}`)) {
          hooked = true;
          details = `Routed to OmniCellRouter gateway (${baseUrl}, chat_completions)`;
          const selection = asRecord(config?.defaultModelSelection);
          const selectionModel =
            selection?.providerId === OCR_PROVIDER_ID && typeof selection.modelId === 'string'
              ? selection.modelId
              : undefined;
          const ordered = Array.isArray(ruleConfig?.modelOrder)
            ? (ruleConfig!.modelOrder as unknown[]).filter((v): v is string => typeof v === 'string')
            : Array.isArray(ruleConfig?.personalModelIds)
              ? (ruleConfig!.personalModelIds as unknown[]).filter((v): v is string => typeof v === 'string')
              : [];
          mainValue = selectionModel ?? ordered[0];
          const owned = ordered.length > 0 ? ordered : mainValue ? [mainValue] : [];
          extras = owned.filter(id => id !== mainValue && !VIRTUAL_AUTO_IDS.has(id));
        } else {
          details = 'Direct provider configuration';
        }
      } else {
        details = 'Config exists but could not be parsed as JSON — fix it manually, then re-apply';
      }
    }

    const installed = await detectZCodeVersion();
    return {
      name: this.name,
      displayName: this.displayName,
      configPath,
      exists,
      hooked,
      backupExists: fs.existsSync(`${configPath}.bak.ocr`),
      details,
      ...(installed
        ? { version: { current: installed, state: 'ok' as const, meetsMin: true } }
        : {}),
      modelSlots: [{ key: 'main', value: mainValue, default: 'auto' }],
      extraModels: extras,
    };
  }

  private reasoningSpec(meta: ClientModelMeta | undefined): { values: string[]; map: string } {
    const efforts =
      meta && !meta.reasoning
        ? []
        : EFFORTS.filter(lvl => !meta?.thinkingLevelMap || meta.thinkingLevelMap[lvl] != null);
    return efforts.length > 0
      ? { values: [...efforts], map: '{"reasoning_effort": reasoningLevel}' }
      : { values: ['disabled'], map: '{}' };
  }

  private modelRule(modelId: string, meta: ClientModelMeta | undefined, contextOverride?: number): JsonRecord {
    const properties: JsonRecord = {};
    const ctx = meta?.contextWindow ?? contextOverride;
    if (ctx && ctx > 0) properties.contextWindow = Math.floor(ctx);
    if (meta?.input?.includes('image')) properties.inputFormat = { supportsImage: true };
    if (typeof meta?.toolCall === 'boolean') properties.supportsToolCall = meta.toolCall;

    const optionSpecs: JsonRecord = {};
    if (meta?.maxTokens && meta.maxTokens > 0) {
      optionSpecs.maxOutputTokens = {
        max: Math.floor(meta.maxTokens),
        map: '{"max_tokens": maxOutputTokens}',
      };
    }
    optionSpecs.reasoningLevel = this.reasoningSpec(meta);

    const config: JsonRecord = { enabled: true };
    if (Object.keys(properties).length > 0) config.properties = properties;
    config.optionSpecs = optionSpecs;
    return { providerId: OCR_PROVIDER_ID, modelId, config };
  }

  async setup(options?: {
    port?: number;
    models?: Record<string, string>;
    apiKey?: string;
    contextWindow?: number;
    extraModels?: string[];
    virtualModels?: string[];
  }): Promise<{ success: boolean; message: string }> {
    const configPath = this.getConfigPath();
    const port = options?.port || defaultGatewayPort();
    const targetUrl = `http://127.0.0.1:${port}/v1`;
    const apiKey = options?.apiKey?.trim();
    if (!apiKey) {
      return { success: false, message: 'ZCode takeover requires a gateway API key (the provider rule carries it)' };
    }

    let root: JsonRecord = { schemaVersion: 1, config: {} };
    if (fs.existsSync(configPath)) {
      const parsed = this.readJson(configPath);
      if (parsed === null) {
        return { success: false, message: `Could not parse JSON at ${configPath}; refusing to overwrite` };
      }
      const invalid = invalidRoot(parsed);
      if (invalid) {
        return { success: false, message: `Unexpected ZCode provider config at ${configPath} (${invalid}); refusing to overwrite` };
      }
      root = parsed;
      createBackup(configPath);
    }

    const config = asRecord(root.config) ?? {};
    root.schemaVersion = 1;
    root.config = config;

    const pcr = asRecord(config.providerConfigRules) ?? {};
    config.providerConfigRules = pcr;
    const modelConfig = asRecord(config.modelConfigRules) ?? {};
    config.modelConfigRules = modelConfig;

    const { main, virtuals, extras, ids } = composeHookModelIds(options?.models?.main, options);
    const contextOverride =
      options?.contextWindow && options.contextWindow > 0 ? Math.floor(options.contextWindow) : undefined;
    const meta = await resolveClientModelMeta(ids);

    const existingRules = Array.isArray(pcr.providerRules) ? pcr.providerRules : [];
    pcr.providerRules = [
      {
        providerId: OCR_PROVIDER_ID,
        providerName: OCR_PROVIDER_NAME,
        enabled: true,
        config: {
          group: 'standard-personal',
          access: { type: 'api-key', apiKey },
          api: { type: API_TYPE, baseUrl: targetUrl },
          personalModelIds: [...ids],
          modelOrder: [...ids],
          visibility: 'visible',
        },
      },
      ...existingRules.filter(rule => asRecord(rule)?.providerId !== OCR_PROVIDER_ID),
    ];

    const existingOrder = Array.isArray(config.providerOrder) ? config.providerOrder : [];
    config.providerOrder = [
      OCR_PROVIDER_ID,
      ...existingOrder.filter(id => id !== OCR_PROVIDER_ID),
    ];

    for (const key of ['providerModelRules', 'manualProviderModelRules']) {
      const arr = Array.isArray(modelConfig[key]) ? (modelConfig[key] as unknown[]) : [];
      modelConfig[key] = arr.filter(rule => asRecord(rule)?.providerId !== OCR_PROVIDER_ID);
    }
    const modelRules = modelConfig.providerModelRules as unknown[];
    for (const id of ids) modelRules.push(this.modelRule(id, meta[id], contextOverride));

    // ZCode rejects a selection that omits options.reasoningLevel whenever the
    // model exposes reasoning levels. Use the last supported level, matching
    // ZCode's own registry fallback.
    const mainLevels = this.reasoningSpec(meta[main]).values;
    config.defaultModelSelection = {
      providerId: OCR_PROVIDER_ID,
      modelId: main,
      options: { reasoningLevel: mainLevels[mainLevels.length - 1] },
    };

    this.writeJson(configPath, root);

    const backupNote = describeBackup(configPath);
    return {
      success: true,
      message: `ZCode configured to route via OCR (provider '${OCR_PROVIDER_ID}', ${targetUrl}, ${ids.length} model entr${ids.length === 1 ? 'y' : 'ies'}, default: ${OCR_PROVIDER_ID}/${main}).${backupNote}`,
    };
  }

  async teardown(): Promise<{ success: boolean; message: string }> {
    const configPath = this.getConfigPath();
    if (!fs.existsSync(configPath)) {
      return { success: false, message: `Configuration file not found at ${configPath}` };
    }

    const restored = restoreBackup(configPath);
    const root = this.readJson(configPath);
    if (root === null) {
      return { success: false, message: `Could not parse ZCode provider config at ${configPath}` };
    }

    // Restore-then-strip: a repeat-setup backup may snapshot the already-hooked
    // file, so restore alone can leave the hook in place.
    const stripped = this.strip(root);
    if (stripped) this.writeJson(configPath, root);

    return {
      success: true,
      message: restored
        ? `ZCode configuration restored from backup (${configPath}.bak.ocr)`
        : 'ZCode configuration decoupled from OCR. Reverted to standard configuration.',
    };
  }

  /** Remove every OCR-owned entry from a parsed config; true when anything changed. */
  private strip(root: JsonRecord): boolean {
    const config = asRecord(root.config);
    if (!config) return false;
    let changed = false;

    const pcr = asRecord(config.providerConfigRules);
    if (pcr && Array.isArray(pcr.providerRules)) {
      const next = pcr.providerRules.filter(rule => asRecord(rule)?.providerId !== OCR_PROVIDER_ID);
      if (next.length !== pcr.providerRules.length) {
        pcr.providerRules = next;
        changed = true;
      }
    }

    const mcr = asRecord(config.modelConfigRules);
    if (mcr) {
      for (const key of ['providerModelRules', 'manualProviderModelRules']) {
        const arr = mcr[key];
        if (!Array.isArray(arr)) continue;
        const next = arr.filter(rule => asRecord(rule)?.providerId !== OCR_PROVIDER_ID);
        if (next.length !== arr.length) {
          mcr[key] = next;
          changed = true;
        }
      }
    }

    if (Array.isArray(config.providerOrder)) {
      const next = config.providerOrder.filter(id => id !== OCR_PROVIDER_ID);
      if (next.length !== config.providerOrder.length) {
        if (next.length > 0) config.providerOrder = next;
        else delete config.providerOrder;
        changed = true;
      }
    }

    const selection = asRecord(config.defaultModelSelection);
    if (selection?.providerId === OCR_PROVIDER_ID) {
      delete config.defaultModelSelection;
      changed = true;
    }

    return changed;
  }
}
