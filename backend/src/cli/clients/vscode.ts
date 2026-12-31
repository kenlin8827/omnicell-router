import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import {
  ClientAdapter,
  ClientActionResult,
  createBackup,
  defaultGatewayPort,
  safeWriteJson,
} from './base.js';
import { ClientHookStatus, VIRTUAL_AUTO_IDS } from '../types.js';
import { composeHookModelIds, hookDisplayName, resolveClientModelMeta } from './model-meta.js';
import { compareVersions, parseVersion } from '../../utils/semver.js';

function readVscodeJsonc(filePath: string): unknown {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const errors: ParseError[] = [];
    const parsed = parseJsonc(raw, errors, { allowTrailingComma: true });
    return errors.length === 0 ? parsed : null;
  } catch {
    return null;
  }
}

const PROVIDER_NAME = 'OmniCellRouter';
const PROVIDER_VENDOR = 'customendpoint';
const ENDPOINT_PATH = '/v1/chat/completions';
const LOOPBACK_ENDPOINT_RE = /^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/;
const INPUT_SECRET_RE = /^\$\{input:[^}]+\}$/;
const VSCODE_OUTPUT_CONTEXT_SHARE = 0.1;
const VIRTUAL_MODEL_NAMES: Record<string, string> = {
  auto: 'Auto',
  lite: 'Lite',
  plus: 'Plus',
  pro: 'Pro',
  ultra: 'Ultra',
};

type ProviderRecord = Record<string, unknown>;

function isRecord(value: unknown): value is ProviderRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isOcrProvider(value: unknown): value is ProviderRecord {
  if (!isRecord(value) || value.name !== PROVIDER_NAME || value.vendor !== PROVIDER_VENDOR) return false;
  if (!Array.isArray(value.models)) return false;
  return value.models.some(
    (model) =>
      isRecord(model) &&
      typeof model.url === 'string' &&
      LOOPBACK_ENDPOINT_RE.test(model.url),
  );
}

function readJsonObject(filePath: string): ProviderRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Stable VS Code install roots per platform. The config path this adapter
 * writes (`Code/User/...`) is the stable channel's, so only stable installs
 * are read. `VSCODE_INSTALL_DIR` overrides the install root for custom
 * locations and tests.
 */
export function vscodeInstallRoots(
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const roots: string[] = [];
  const push = (root: string): void => {
    if (root && !roots.includes(root)) roots.push(root);
  };
  const override = env.VSCODE_INSTALL_DIR?.trim();
  if (override) {
    push(path.resolve(override));
    return roots;
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local');
    push(path.join(local, 'Programs', 'Microsoft VS Code'));
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)'] as const) {
      const base = env[key]?.trim();
      if (base) push(path.join(base, 'Microsoft VS Code'));
    }
  } else if (platform === 'darwin') {
    push('/Applications/Visual Studio Code.app');
    push(path.join(home, 'Applications', 'Visual Studio Code.app'));
  } else {
    push('/usr/share/code');
    push('/usr/lib/code');
    push('/usr/lib64/code');
    push('/opt/visual-studio-code');
    push('/snap/code/current/usr/share/code');
    push('/snap/code/current');
    const dataHome = env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share');
    push(path.join(dataHome, 'flatpak', 'app', 'com.visualstudio.code', 'current', 'active', 'files', 'extra', 'vscode'));
    push('/var/lib/flatpak/app/com.visualstudio.code/current/active/files/extra/vscode');
  }
  // A `code` launcher on PATH reveals the install root even when it is custom
  // (e.g. C:\Programs\Microsoft VS Code, a tarball under /opt, or a Homebrew
  // cask symlink). The launcher is only inspected as a file, never executed:
  // on Windows `code` may resolve to Code.exe, so `code --version` opens a
  // window instead of printing a version.
  const pathValue = env.PATH ?? env.Path ?? '';
  const delimiter = platform === 'win32' ? ';' : ':';
  const launcherNames = platform === 'win32' ? ['code.cmd', 'code.exe', 'code'] : ['code'];
  for (const raw of pathValue.split(delimiter)) {
    const entry = raw.trim().replace(/^"|"$/g, '');
    if (!entry) continue;
    try {
      if (!fs.statSync(entry).isDirectory()) continue;
    } catch {
      continue;
    }
    const launcher = launcherNames
      .map((name) => path.join(entry, name))
      .find((file) => fs.existsSync(file));
    if (!launcher) continue;
    if (path.basename(entry).toLowerCase() !== 'bin') push(entry);
    try {
      // A symlink (macOS / Linux /usr/local/bin/code) points into the real
      // app's bin dir; its parent is the install root or the app dir itself.
      const realDir = path.dirname(fs.realpathSync(launcher));
      if (path.basename(realDir).toLowerCase() === 'bin') push(path.dirname(realDir));
    } catch {
      /* keep the PATH entry itself as the candidate root */
    }
  }
  return roots;
}

const COMMIT_DIR_RE = /^[0-9a-f]{7,40}$/i;

function vscodeAppDirsInRoot(root: string): string[] {
  const dirs: string[] = [];
  const push = (dir: string): void => {
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  };
  try {
    if (!fs.statSync(root).isDirectory()) return dirs;
  } catch {
    return dirs;
  }
  // Classic layouts: .app bundle, resources/app, Linux package, Nix store.
  const bases = [
    root,
    path.join(root, 'Contents', 'Resources'),
    path.join(root, 'usr', 'share', 'code'),
    path.join(root, 'usr', 'lib', 'code'),
    path.join(root, 'share', 'vscode'),
    path.join(root, 'lib', 'vscode'),
  ];
  for (const base of bases) {
    push(base);
    push(path.join(base, 'resources', 'app'));
    push(path.join(base, 'app'));
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      entries = [];
    }
    // Newer installs nest the app under a commit-named build folder.
    for (const entry of entries) {
      if (!entry.isDirectory() || !COMMIT_DIR_RE.test(entry.name)) continue;
      push(path.join(base, entry.name, 'resources', 'app'));
    }
  }
  return dirs;
}

function readVscodeVersionFromAppDir(appDir: string): string | null {
  const product = readJsonObject(path.join(appDir, 'product.json'));
  const pkg = readJsonObject(path.join(appDir, 'package.json'));
  if (!product && !pkg) return null;
  if (product) {
    // Only stable Visual Studio Code: forks (Qoder IDE, Cursor, …) also ship a
    // `code` launcher and `resources/app`, but their config dir is not `Code`.
    const quality = typeof product.quality === 'string' ? product.quality : '';
    if (quality && quality !== 'stable') return null;
    const applicationName = typeof product.applicationName === 'string' ? product.applicationName : '';
    const nameLong = typeof product.nameLong === 'string' ? product.nameLong : '';
    if (applicationName !== 'code' && nameLong !== 'Visual Studio Code') return null;
  } else if (pkg) {
    const name = typeof pkg.name === 'string' ? pkg.name : '';
    if (!/^(code|visual studio code)$/i.test(name)) return null;
  }
  for (const source of [product, pkg]) {
    const version = typeof source?.version === 'string' ? source.version.trim() : '';
    if (version && parseVersion(version)) return version;
  }
  return null;
}

/**
 * Installed stable VS Code version read from the desktop install layout, or
 * null when no known install is present. No subprocess is spawned; absence
 * yields no version fact, never `missing` (ADR-0047).
 */
export function detectVscodeVersion(roots: string[] = vscodeInstallRoots()): string | null {
  let newest: string | null = null;
  for (const root of roots) {
    for (const appDir of vscodeAppDirsInRoot(root)) {
      const version = readVscodeVersionFromAppDir(appDir);
      if (!version) continue;
      if (!newest || compareVersions(version, newest) > 0) newest = version;
    }
  }
  return newest;
}

export function vscodeConfigPath(
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Code', 'User', 'chatLanguageModels.json');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'chatLanguageModels.json');
  }
  const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
  return path.join(configHome, 'Code', 'User', 'chatLanguageModels.json');
}

export class VSCodeClientAdapter implements ClientAdapter {
  name = 'vscode' as const;
  hookKind = 'config' as const;
  displayName = 'Visual Studio Code';

  getConfigPath(): string {
    return vscodeConfigPath();
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const exists = fs.existsSync(configPath);
    const parsed = exists ? readVscodeJsonc(configPath) : [];
    const providers = Array.isArray(parsed) ? parsed.filter(isRecord) : [];
    const provider = providers.find(isOcrProvider);
    const models = provider && Array.isArray(provider.models)
      ? provider.models.filter(isRecord)
      : [];
    const main = typeof models[0]?.id === 'string' ? models[0].id : undefined;
    const version = detectVscodeVersion();

    return {
      name: this.name,
      displayName: this.displayName,
      configPath,
      exists,
      hooked: !!provider,
      backupExists: fs.existsSync(`${configPath}.bak.ocr`),
      details: provider
        ? 'VS Code Custom Endpoint is configured for OmniCellRouter'
        : exists && !Array.isArray(parsed)
          ? 'Could not parse VS Code chatLanguageModels.json'
          : 'VS Code Custom Endpoint is not configured',
      ...(version ? { version: { current: version, state: 'ok' as const, meetsMin: true } } : {}),
      modelSlots: [{ key: 'main', value: main, default: 'auto' }],
      extraModels: models
        .slice(1)
        .map((model) => (typeof model.id === 'string' ? model.id : ''))
        .filter((id) => id && !VIRTUAL_AUTO_IDS.has(id)),
    };
  }

  async setup(options?: {
    port?: number;
    models?: Record<string, string>;
    apiKey?: string;
    extraModels?: string[];
    virtualModels?: string[];
  }): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    const exists = fs.existsSync(configPath);
    const parsed = exists ? readVscodeJsonc(configPath) : [];
    if (exists && (!Array.isArray(parsed) || parsed.some((entry) => !isRecord(entry)))) {
      return {
        success: false,
        message: `Could not parse VS Code chatLanguageModels.json at ${configPath}; refusing to overwrite`,
      };
    }
    const providers: ProviderRecord[] = exists ? (parsed as ProviderRecord[]) : [];
    const collides = providers.some(
      (provider) => provider.name === PROVIDER_NAME && !isOcrProvider(provider),
    );
    if (collides) {
      return {
        success: false,
        message: `A different model provider already uses the name '${PROVIDER_NAME}' in ${configPath}`,
      };
    }

    const existingOcr = providers.find(isOcrProvider);
    const existingSecretRef =
      existingOcr && typeof existingOcr.apiKey === 'string' && INPUT_SECRET_RE.test(existingOcr.apiKey.trim())
        ? existingOcr.apiKey.trim()
        : undefined;
    const apiKey = existingSecretRef || options?.apiKey?.trim();
    if (!apiKey) {
      return { success: false, message: 'VS Code Custom Endpoint setup requires a gateway API key' };
    }

    const port = options?.port || defaultGatewayPort();
    const endpoint = `http://127.0.0.1:${port}${ENDPOINT_PATH}`;
    const { ids } = composeHookModelIds(options?.models?.main, options);
    const metadata = await resolveClientModelMeta(ids);
    const modelEntries = ids.map((id) => {
      const meta = metadata[id];
      // VS Code subtracts maxOutputTokens from contextWindow before fitting the prompt and tools.
      const maxOutputTokens = meta?.maxTokens
        ? Math.min(
            meta.maxTokens,
            meta.contextWindow
              ? Math.floor(meta.contextWindow * VSCODE_OUTPUT_CONTEXT_SHARE)
              : meta.maxTokens,
          )
        : undefined;
      return {
        id,
        name: VIRTUAL_MODEL_NAMES[id] ?? hookDisplayName(id, meta),
        url: endpoint,
        ...(meta?.toolCall !== undefined ? { toolCalling: meta.toolCall } : {}),
        ...(meta?.contextWindow ? { contextWindow: meta.contextWindow } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        ...(meta?.input?.includes('image') ? { vision: true } : {}),
      };
    });
    const provider: ProviderRecord = {
      name: PROVIDER_NAME,
      vendor: PROVIDER_VENDOR,
      apiKey,
      apiType: 'chat-completions',
      models: modelEntries,
    };

    if (!exists) safeWriteJson(configPath, []);
    createBackup(configPath);
    safeWriteJson(configPath, [...providers.filter((entry) => !isOcrProvider(entry)), provider]);

    return {
      success: true,
      message: `VS Code configured to route through OmniCellRouter (${endpoint}, ${ids.length} models)`,
      secretStoragePending: !existingSecretRef,
    };
  }

  async teardown(): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    if (!fs.existsSync(configPath)) {
      return { success: false, message: `VS Code chatLanguageModels.json not found at ${configPath}` };
    }
    const parsed = readVscodeJsonc(configPath);
    if (!Array.isArray(parsed) || parsed.some((entry) => !isRecord(entry))) {
      return {
        success: false,
        message: `Could not parse VS Code chatLanguageModels.json at ${configPath}; refusing to overwrite`,
      };
    }
    const providers: ProviderRecord[] = parsed;
    if (!providers.some(isOcrProvider)) {
      return { success: false, message: 'OmniCellRouter Custom Endpoint is not configured in VS Code' };
    }

    safeWriteJson(configPath, providers.filter((entry) => !isOcrProvider(entry)));
    const backupPath = `${configPath}.bak.ocr`;
    if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
    return { success: true, message: 'OmniCellRouter Custom Endpoint removed from VS Code' };
  }
}
