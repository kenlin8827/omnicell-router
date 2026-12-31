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
  safeReadJson,
  safeWriteJson,
  defaultGatewayPort,
} from './base.js';
import { ClientHookStatus, VIRTUAL_AUTO_IDS } from '../types.js';
import { composeHookModelIds, resolveClientModelMeta } from './model-meta.js';
import { renameWithRetry } from '../../utils/atomic-write.js';

/**
 * Goose client adapter. Two files:
 *  - `config.yaml` — marks our custom provider active and selects the main
 *    model. Unknown keys and comments survive via YAML Document rewrites.
 *  - `custom_providers/omnicell-router.json` — the OpenAI-compatible custom
 *    provider definition carrying the model list and bearer key.
 */

const OCR_PROVIDER_KEY = 'omnicell-router';
const FALLBACK_API_KEY = '***';

type SetupOptions = {
  port?: number;
  models?: Record<string, string>;
  apiKey?: string;
  contextWindow?: number;
  extraModels?: string[];
  virtualModels?: string[];
};

/** Resolve Goose's config directory from the current environment. */
function gooseConfigDir(): string {
  const root = process.env.GOOSE_PATH_ROOT?.trim();
  if (root) return path.join(path.resolve(root), 'config');
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Block', 'goose', 'config');
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  return path.join(xdg, 'goose');
}

/** Resolve Goose's config.yaml path from the current environment. */
export function resolveGooseConfigPath(): string {
  return path.join(gooseConfigDir(), 'config.yaml');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Parse a YAML file into a Document; null when unreadable, invalid, or not a mapping root. Never throws. */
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

export class GooseClientAdapter implements ClientAdapter {
  name = 'goose' as const;
  hookKind = 'config' as const;
  displayName = 'Goose';
  versionCmd = ['goose', '--version'];

  getConfigPath(): string {
    return resolveGooseConfigPath();
  }

  /** Custom provider JSON derived from the config dir, so test overrides isolate it too. */
  private getProviderPath(): string {
    return path.join(path.dirname(this.getConfigPath()), 'custom_providers', `${OCR_PROVIDER_KEY}.json`);
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const providerPath = this.getProviderPath();
    const exists = fs.existsSync(configPath);
    const providerExists = fs.existsSync(providerPath);
    const backupExists = fs.existsSync(`${configPath}.bak.ocr`);

    const configData = exists ? readYamlJs(configPath) : null;
    const parseFailed = exists && configData === null;
    const providerData = providerExists ? safeReadJson(providerPath) : null;
    const provider = isRecord(providerData) ? providerData : null;

    const providers = configData && isRecord(configData.providers) ? configData.providers : undefined;
    const rawEntry = providers ? providers[OCR_PROVIDER_KEY] : undefined;
    const entry = isRecord(rawEntry) ? rawEntry : undefined;

    const rawModels = provider && Array.isArray(provider.models) ? provider.models : [];
    const modelNames = rawModels
      .map(m => (isRecord(m) && typeof m.name === 'string' ? m.name : typeof m === 'string' ? m : ''))
      .filter((name): name is string => !!name);

    let hooked = false;
    let main: string | undefined;
    let extraModels: string[] = [];
    let details: string;

    if (parseFailed) {
      details = `Goose config exists but could not be parsed as YAML — fix it manually, then re-apply (${configPath})`;
    } else if (entry || providerExists) {
      hooked = true;
      const entryModel = entry && typeof entry.model === 'string' && entry.model ? entry.model : undefined;
      main = entryModel ?? modelNames[0];
      extraModels = modelNames.filter(id => id !== main && !VIRTUAL_AUTO_IDS.has(id));
      const rawUrl = provider && typeof provider.base_url === 'string' ? provider.base_url : undefined;
      const baseUrl = rawUrl || `http://127.0.0.1:${defaultGatewayPort()}/v1/chat/completions`;
      const count = modelNames.length || (entry ? 1 : 0);
      const label = `${count} model${count === 1 ? '' : 's'}`;
      details = isPortFresh(baseUrl)
        ? `Routed to OmniCellRouter gateway (${baseUrl}, ${label})`
        : `Routed via OCR gateway URL ${baseUrl} — current port is :${defaultGatewayPort()}, re-apply setup to refresh (${label})`;
    } else if (!exists && !providerExists) {
      details = `No Goose config file detected (${configPath})`;
    } else {
      details = 'Direct provider connection (not routed through OmniCellRouter)';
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
      artifacts: [{ path: providerPath, exists: providerExists }],
    };
  }

  async setup(options?: SetupOptions): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    const providerPath = this.getProviderPath();

    let doc: Document;
    if (fs.existsSync(configPath)) {
      const parsed = readYamlDocument(configPath);
      if (parsed === null) {
        return {
          success: false,
          message: `Could not parse Goose config at ${configPath} — fix it manually or remove it, then retry.`,
        };
      }
      doc = parsed;
      createBackup(configPath);
    } else {
      doc = new Document();
    }

    const providerExists = fs.existsSync(providerPath);
    let previousKey: string | undefined;
    if (providerExists) {
      const previous = safeReadJson(providerPath);
      const headers = isRecord(previous) && isRecord(previous.headers) ? previous.headers : undefined;
      const auth = headers && typeof headers.Authorization === 'string'
        ? headers.Authorization
        : headers && typeof headers.authorization === 'string'
          ? headers.authorization
          : undefined;
      const match = auth?.match(/^Bearer\s+(.+)$/i);
      if (match && match[1].trim()) previousKey = match[1].trim();
      createBackup(providerPath);
    }

    const port = options?.port || defaultGatewayPort();
    const { main, ids } = composeHookModelIds(options?.models?.main, options);
    const meta = await resolveClientModelMeta(ids);
    const contextWindow = options?.contextWindow && options.contextWindow > 0
      ? Math.floor(options.contextWindow)
      : undefined;
    const apiKey = options?.apiKey?.trim() || previousKey || FALLBACK_API_KEY;
    const baseUrl = `http://127.0.0.1:${port}/v1/chat/completions`;

    const providers = ensureTopMap(doc, 'providers');
    providers.set(OCR_PROVIDER_KEY, {
      enabled: true,
      model: main,
      configured: true,
    });
    doc.set('active_provider', OCR_PROVIDER_KEY);
    writeYamlDocument(configPath, doc);

    const models = ids.map(id => {
      const ctx = meta[id]?.contextWindow ?? contextWindow;
      return {
        name: id,
        ...(ctx && ctx > 0 ? { context_limit: ctx } : {}),
      };
    });
    const providerJson = {
      name: OCR_PROVIDER_KEY,
      engine: 'openai',
      display_name: 'OmniCellRouter',
      description: 'OmniCellRouter local gateway',
      base_url: baseUrl,
      models,
      headers: { Authorization: `Bearer ${apiKey}` },
      supports_streaming: true,
      requires_auth: false,
    };
    safeWriteJson(providerPath, providerJson);

    return {
      success: true,
      message: `Goose configured to route via OCR (${baseUrl}, ${ids.length} model${ids.length === 1 ? '' : 's'}, model: ${main}, key: ${apiKey === FALLBACK_API_KEY ? 'placeholder' : 'set'}).${describeBackup(configPath)}${describeBackup(providerPath)}`,
    };
  }

  async teardown(): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    const providerPath = this.getProviderPath();
    const configExists = fs.existsSync(configPath);
    const providerExists = fs.existsSync(providerPath);
    const configBackup = `${configPath}.bak.ocr`;
    const hadConfigBackup = fs.existsSync(configBackup);
    const providerBackup = `${providerPath}.bak.ocr`;

    if (!configExists && !providerExists && !hadConfigBackup && !fs.existsSync(providerBackup)) {
      return { success: false, message: `Goose configuration file not found at ${configPath}` };
    }

    const restored = restoreBackup(configPath);
    let configChanged = false;
    let configNote = '';

    if (fs.existsSync(configPath)) {
      const doc = readYamlDocument(configPath);
      if (doc === null) {
        // Leave the provider file and its snapshot alone: a failed read must
        // never destroy an operator's own provider definition.
        return { success: false, message: `Could not parse Goose config at ${configPath}` };
      }
      const providers = doc.get('providers');
      if (isMap(providers)) {
        if (providers.get(OCR_PROVIDER_KEY) !== undefined) {
          providers.delete(OCR_PROVIDER_KEY);
          configChanged = true;
        }
        if (providers.items.length === 0) doc.delete('providers');
      }
      if (doc.get('active_provider') === OCR_PROVIDER_KEY) {
        doc.delete('active_provider');
        configChanged = true;
      }
      if (configChanged) {
        if (!restored && isDocEmpty(doc)) {
          fs.rmSync(configPath, { force: true });
          configNote = `; emptied config removed (${configPath})`;
        } else {
          writeYamlDocument(configPath, doc);
          configNote = `; provider '${OCR_PROVIDER_KEY}' removed from ${configPath}`;
        }
      }
    }

    // A pre-existing provider file has its own snapshot: restore it instead of
    // deleting the operator's definition (the OCR-created file has no backup).
    // A backup that exists but cannot be copied back is NOT a missing backup:
    // both files are left in place so the operator's definition survives.
    const providerBackupExisted = fs.existsSync(providerBackup);
    const hadProvider = fs.existsSync(providerPath) || providerBackupExisted;
    const providerRestored = restoreBackup(providerPath);
    const providerRestoreFailed = !providerRestored && providerBackupExisted;
    if (!providerRestored && !providerBackupExisted) {
      fs.rmSync(providerPath, { force: true });
    }

    const parts: string[] = [];
    if (restored) parts.push(`Goose configuration restored from backup (${configPath}.bak.ocr)`);
    if (configNote) parts.push(configNote.replace(/^; /, ''));
    if (providerRestored) parts.push(`custom provider file restored from backup (${providerPath}.bak.ocr)`);
    else if (providerRestoreFailed) {
      parts.push(`custom provider file restore failed — both ${providerPath} and ${providerBackup} were left in place`);
    } else if (hadProvider) parts.push('custom provider file removed');
    if (parts.length === 0) {
      return { success: true, message: `No OCR hook present in ${configPath}; left untouched.` };
    }
    return { success: true, message: `Goose decoupled from OCR: ${parts.join('; ')}` };
  }
}
