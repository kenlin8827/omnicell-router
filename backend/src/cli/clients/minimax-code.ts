import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { parse, parseDocument, isMap, Document, YAMLMap } from 'yaml';
import {
  ClientAdapter,
  ClientActionResult,
  createBackup,
  describeBackup,
  restoreBackup,
  defaultGatewayPort,
} from './base.js';
import { ClientHookStatus, VIRTUAL_AUTO_IDS } from '../types.js';
import { composeHookModelIds, hookDisplayName, resolveClientModelMeta } from './model-meta.js';
import { renameWithRetry } from '../../utils/atomic-write.js';

/**
 * MiniMax Code (`mcode`) client adapter. One YAML file whose
 * `custom_provider['omnicell-router']` entry defines the gateway provider and
 * model catalog, plus `defaultModel` pointing at our main model. YAML
 * Document rewrites keep user comments and unknown keys intact.
 */

const OCR_PROVIDER_KEY = 'omnicell-router';
const DEFAULT_MODEL_PREFIX = `custom_provider:${OCR_PROVIDER_KEY}/`;
const FALLBACK_API_KEY = '***';

type SetupOptions = {
  port?: number;
  models?: Record<string, string>;
  apiKey?: string;
  contextWindow?: number;
  extraModels?: string[];
  virtualModels?: string[];
};

function minimaxDataDir(): string {
  const dataDir = process.env.MINIMAX_DATA_DIR?.trim();
  if (dataDir) return path.resolve(dataDir);
  const mavisDir = process.env.MAVIS_DATA_DIR?.trim();
  if (mavisDir) return path.resolve(mavisDir);
  const profile = process.env.MINIMAX_PROFILE?.trim();
  if (profile) return path.join(os.homedir(), `.minimax-${profile}`);
  return path.join(os.homedir(), '.minimax');
}

/** Resolve MiniMax Code's config.yaml path from the current environment. */
export function resolveMinimaxConfigPath(): string {
  return path.join(minimaxDataDir(), 'config.yaml');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Parse a YAML file into a Document; null when unreadable, invalid, or not a mapping root. */
function readYamlDocument(p: string): Document | null {
  if (!fs.existsSync(p)) return null;
  try {
    const doc = parseDocument(fs.readFileSync(p, 'utf8'));
    if (doc.errors.length > 0) return null;
    const root = doc.toJS();
    if (root === null || root === undefined) return doc;
    if (typeof root !== 'object' || Array.isArray(root)) return null;
    return doc;
  } catch {
    return null;
  }
}

/** Atomic YAML write (same tmp+rename contract as safeWriteJson). */
function writeYamlDocument(p: string, doc: Document): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmpPath = `${p}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, String(doc), 'utf8');
  try {
    renameWithRetry(tmpPath, p);
  } catch (e) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw e;
  }
}

/** Plain-JS view of a YAML file for status reads. Null when invalid. */
function readYamlJs(p: string): Record<string, unknown> | null {
  if (!fs.existsSync(p)) return null;
  try {
    const data = parse(fs.readFileSync(p, 'utf8'));
    if (data === null || data === undefined) return {};
    return isRecord(data) ? data : null;
  } catch {
    return null;
  }
}

function ensureTopMap(doc: Document, key: string): YAMLMap {
  const existing = doc.get(key);
  if (isMap(existing)) return existing;
  const node = doc.createNode({}) as YAMLMap;
  doc.set(key, node);
  return node;
}

function isDocEmpty(doc: Document): boolean {
  const js = doc.toJS();
  return js === null || js === undefined || (isRecord(js) && Object.keys(js).length === 0);
}

function isPortFresh(url: string): boolean {
  try {
    return new URL(url).port === String(defaultGatewayPort());
  } catch {
    return false;
  }
}

export class MinimaxCodeClientAdapter implements ClientAdapter {
  name = 'minimax-code' as const;
  hookKind = 'config' as const;
  displayName = 'MiniMax Code';
  versionCmd = ['mcode', '--version'];

  getConfigPath(): string {
    return resolveMinimaxConfigPath();
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const exists = fs.existsSync(configPath);
    const backupExists = fs.existsSync(`${configPath}.bak.ocr`);
    const data = exists ? readYamlJs(configPath) : null;
    const parseFailed = exists && data === null;

    const customProviders = data && isRecord(data.custom_provider) ? data.custom_provider : undefined;
    const rawEntry = customProviders ? customProviders[OCR_PROVIDER_KEY] : undefined;
    const entry = isRecord(rawEntry) ? rawEntry : undefined;
    const hooked = !!entry;

    let main: string | undefined;
    let extraModels: string[] = [];
    let details: string;

    if (hooked && entry) {
      const rawDefault = data?.defaultModel;
      if (typeof rawDefault === 'string' && rawDefault.startsWith(DEFAULT_MODEL_PREFIX)) {
        const stripped = rawDefault.slice(DEFAULT_MODEL_PREFIX.length);
        if (stripped) main = stripped;
      }
      const models = isRecord(entry.models) ? entry.models : {};
      const modelIds = Object.keys(models);
      extraModels = modelIds.filter(id => id !== main && !VIRTUAL_AUTO_IDS.has(id));
      const options = isRecord(entry.options) ? entry.options : undefined;
      const rawUrl = options && typeof options.baseURL === 'string' ? options.baseURL : undefined;
      const baseUrl = rawUrl || `http://127.0.0.1:${defaultGatewayPort()}/v1`;
      const count = modelIds.length || 1;
      const label = `${count} model${count === 1 ? '' : 's'}`;
      details = isPortFresh(baseUrl)
        ? `Routed to OmniCellRouter gateway (${baseUrl}, ${label})`
        : `Routed via OCR gateway URL ${baseUrl} — current port is :${defaultGatewayPort()}, re-apply setup to refresh (${label})`;
    } else if (parseFailed) {
      details = `MiniMax Code config exists but could not be parsed as YAML — fix it manually, then re-apply (${configPath})`;
    } else if (!exists) {
      details = `No MiniMax Code config file detected (${configPath})`;
    } else {
      details = 'Direct MiniMax connection (not routed through OmniCellRouter)';
    }

    return {
      name: this.name,
      displayName: this.displayName,
      configPath,
      exists,
      hooked,
      backupExists,
      details,
      modelSlots: [{ key: 'main', value: hooked ? main : undefined, default: 'auto' }],
      extraModels,
    };
  }

  async setup(options?: SetupOptions): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    let doc: Document;
    if (fs.existsSync(configPath)) {
      const parsed = readYamlDocument(configPath);
      if (parsed === null) {
        return {
          success: false,
          message: `Could not parse MiniMax Code config at ${configPath} — fix it manually or remove it, then retry.`,
        };
      }
      doc = parsed;
      createBackup(configPath);
    } else {
      doc = new Document();
    }

    const port = options?.port || defaultGatewayPort();
    const { main, ids } = composeHookModelIds(options?.models?.main, options);
    const meta = await resolveClientModelMeta(ids);
    const contextWindow = options?.contextWindow && options.contextWindow > 0
      ? Math.floor(options.contextWindow)
      : undefined;

    let previousKey: string | undefined;
    const existingProviders = doc.get('custom_provider');
    if (isMap(existingProviders)) {
      const existingEntry = existingProviders.get(OCR_PROVIDER_KEY);
      if (isMap(existingEntry)) {
        const existingOptions = existingEntry.get('options');
        if (isMap(existingOptions)) {
          const key = existingOptions.get('apiKey');
          if (typeof key === 'string' && key.trim()) previousKey = key.trim();
        }
      }
    }
    const apiKey = options?.apiKey?.trim() || previousKey || FALLBACK_API_KEY;
    const targetUrl = `http://127.0.0.1:${port}/v1`;

    const models: Record<string, unknown> = {};
    for (const id of ids) {
      const m = meta[id];
      const ctx = (m?.contextWindow && m.contextWindow > 0 ? m.contextWindow : undefined) ?? contextWindow;
      const image = Array.isArray(m?.input) && m.input.includes('image');
      const modelEntry: Record<string, unknown> = {
        name: hookDisplayName(id, m),
        enabled: true,
      };
      if (ctx && ctx > 0) {
        modelEntry.limit = { context: ctx, output: m?.maxTokens ?? 4096 };
      }
      modelEntry.modalities = {
        input: ['text', ...(image ? ['image'] : [])],
        output: ['text'],
      };
      models[id] = modelEntry;
    }

    const customProviders = ensureTopMap(doc, 'custom_provider');
    customProviders.set(OCR_PROVIDER_KEY, {
      name: 'OmniCellRouter',
      kind: 'custom',
      enabled: true,
      api: 'openai-completions',
      options: { baseURL: targetUrl, apiKey },
      models,
    });
    doc.set('defaultModel', `${DEFAULT_MODEL_PREFIX}${main}`);
    writeYamlDocument(configPath, doc);

    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(configPath, 0o600);
      } catch {
        // best effort
      }
    }

    return {
      success: true,
      message: `MiniMax Code configured to route via OCR (${targetUrl}, ${ids.length} model${ids.length === 1 ? '' : 's'}, model: ${main}, key: ${apiKey === FALLBACK_API_KEY ? 'placeholder' : 'set'}).${describeBackup(configPath)}`,
    };
  }

  async teardown(): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    const backupPath = `${configPath}.bak.ocr`;
    if (!fs.existsSync(configPath) && !fs.existsSync(backupPath)) {
      return { success: false, message: `MiniMax Code configuration file not found at ${configPath}` };
    }

    const restored = restoreBackup(configPath);
    if (!fs.existsSync(configPath)) {
      return { success: true, message: `MiniMax Code configuration restored from backup (${backupPath})` };
    }

    const doc = readYamlDocument(configPath);
    if (doc === null) {
      return { success: false, message: `Could not parse MiniMax Code config at ${configPath}` };
    }

    let changed = false;
    const customProviders = doc.get('custom_provider');
    if (isMap(customProviders)) {
      if (customProviders.get(OCR_PROVIDER_KEY) !== undefined) {
        customProviders.delete(OCR_PROVIDER_KEY);
        changed = true;
      }
      if (customProviders.items.length === 0) doc.delete('custom_provider');
    }
    const defaultModel = doc.get('defaultModel');
    if (typeof defaultModel === 'string' && defaultModel.startsWith(DEFAULT_MODEL_PREFIX)) {
      doc.delete('defaultModel');
      changed = true;
    }

    if (changed) {
      if (!restored && isDocEmpty(doc)) {
        fs.rmSync(configPath, { force: true });
        return {
          success: true,
          message: `MiniMax Code decoupled from OCR: provider removed and emptied config file deleted (${configPath})`,
        };
      }
      writeYamlDocument(configPath, doc);
    }

    const suffix = restored ? ` (restored from ${backupPath})` : '';
    return {
      success: true,
      message: changed
        ? `MiniMax Code decoupled from OCR: provider '${OCR_PROVIDER_KEY}' removed from ${configPath}${suffix}`
        : restored
          ? `MiniMax Code configuration restored from backup (${backupPath})`
          : `No OCR hook present in ${configPath}; left untouched.`,
    };
  }
}
