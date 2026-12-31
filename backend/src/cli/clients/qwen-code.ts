import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ClientAdapter,
  ClientActionResult,
  createBackup,
  defaultGatewayPort,
  describeBackup,
  restoreBackup,
} from './base.js';
import { VIRTUAL_AUTO_IDS, type ClientHookStatus } from '../types.js';
import { composeHookModelIds, hookDisplayName, resolveClientModelMeta } from './model-meta.js';
import { patchJsonc, readJsonc } from '../../opencode/user-config.js';

type JsonRecord = Record<string, any>;
type SetupOptions = {
  port?: number;
  models?: Record<string, string>;
  apiKey?: string;
  contextWindow?: number;
  extraModels?: string[];
  virtualModels?: string[];
};

const PROVIDER_KEY = 'omnicell-router';
const MODEL_PREFIX = `${PROVIDER_KEY}/`;
const OCR_DESCRIPTION = 'OmniCellRouter';

const isPlainRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function resolveConfigDir(raw: string): string {
  let dir = raw;
  if (dir === '~') dir = os.homedir();
  else if (dir.startsWith('~/') || dir.startsWith('~\\')) dir = path.join(os.homedir(), dir.slice(2));
  return path.resolve(process.cwd(), dir);
}

/**
 * Resolve Qwen Code's settings.json from the config root Qwen itself uses:
 * `QWEN_CONFIG_DIR` (the root directory), else `QWEN_CLI_HOME/.qwen` (or
 * `QWEN_CONFIG_DIR_NAME`), else `~/.qwen/settings.json`.
 */
export function resolveQwenConfigPath(): string {
  const configDir = process.env.QWEN_CONFIG_DIR?.trim();
  if (configDir) return path.join(resolveConfigDir(configDir), 'settings.json');

  const cliHome = process.env.QWEN_CLI_HOME?.trim();
  const base = cliHome ? resolveConfigDir(cliHome) : os.homedir();
  const dirName = process.env.QWEN_CONFIG_DIR_NAME?.trim() || '.qwen';
  return path.join(base, dirName, 'settings.json');
}

function staleSuffix(url: string): string {
  const currentPort = defaultGatewayPort();
  let stale = false;
  try {
    stale = new URL(url).port !== String(currentPort);
  } catch {
    stale = true;
  }
  return stale
    ? ` — URL port is stale (gateway port is :${currentPort}); re-apply setup to refresh`
    : '';
}

function readConfigObject(configPath: string): JsonRecord | null {
  const parsed = readJsonc(configPath);
  return isPlainRecord(parsed) ? parsed : null;
}

function providerModels(entry: unknown): JsonRecord[] {
  if (!isPlainRecord(entry) || !Array.isArray(entry.models)) return [];
  return entry.models.filter((item): item is JsonRecord => isPlainRecord(item));
}

export class QwenCodeClientAdapter implements ClientAdapter {
  name = 'qwen-code' as const;
  hookKind = 'config' as const;
  displayName = 'Qwen Code';
  versionCmd = ['qwen', '--version'];

  getConfigPath(): string {
    return resolveQwenConfigPath();
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const exists = fs.existsSync(configPath);
    const backupExists = fs.existsSync(`${configPath}.bak.ocr`);

    let parsed: JsonRecord | null = null;
    let parseFailed = false;
    if (exists) {
      parsed = readConfigObject(configPath);
      parseFailed = parsed === null;
    }

    const providerEntry = isPlainRecord(parsed?.providers) && isPlainRecord(parsed.providers[PROVIDER_KEY])
      ? parsed.providers[PROVIDER_KEY]
      : undefined;
    const hooked = !parseFailed && providerEntry !== undefined;

    const models = providerModels(providerEntry);
    const ourIds = [...new Set(
      models
        .map(entry => (typeof entry.model === 'string' && entry.model ? entry.model : undefined))
        .filter((id): id is string => !!id),
    )];

    const model = isPlainRecord(parsed?.model) ? parsed.model : undefined;
    const selectedName = typeof model?.name === 'string' && model.name ? model.name : undefined;
    const main = selectedName && selectedName.startsWith(MODEL_PREFIX)
      ? selectedName.slice(MODEL_PREFIX.length)
      : undefined;
    const mainValue = main && ourIds.includes(main) ? main : undefined;
    const extraModels = ourIds.filter(id => !VIRTUAL_AUTO_IDS.has(id) && id !== mainValue);

    let details: string;
    if (parseFailed) {
      details = `Qwen Code config exists but could not be parsed as JSON — fix it manually, then re-apply (${configPath})`;
    } else if (hooked) {
      const url = typeof providerEntry.baseUrl === 'string' && providerEntry.baseUrl
        ? providerEntry.baseUrl
        : `http://127.0.0.1:${defaultGatewayPort()}/v1`;
      details = `Routed to OmniCellRouter gateway (${url}, ${ourIds.length} model(s))${staleSuffix(url)}`;
    } else if (!exists) {
      details = `No Qwen Code config file detected (${configPath})`;
    } else {
      details = 'Qwen Code settings present; not routed through OmniCellRouter';
    }

    return {
      name: this.name,
      displayName: this.displayName,
      configPath,
      exists,
      hooked,
      backupExists,
      details,
      modelSlots: [{ key: 'main', value: mainValue, default: 'auto' }],
      extraModels,
    };
  }

  async setup(options?: SetupOptions): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    const port = options?.port || defaultGatewayPort();
    const targetUrl = `http://127.0.0.1:${port}/v1`;
    const exists = fs.existsSync(configPath);

    let existing: JsonRecord = {};
    if (exists) {
      const parsed = readConfigObject(configPath);
      if (parsed === null) {
        return {
          success: false,
          message: `Could not parse Qwen Code config at ${configPath} — fix it manually or remove it, then retry.`,
        };
      }
      existing = parsed;
      createBackup(configPath);
    }

    const providers: JsonRecord = isPlainRecord(existing.providers) ? { ...existing.providers } : {};
    const existingProvider = providers[PROVIDER_KEY];
    const previousKey = isPlainRecord(existingProvider) && typeof existingProvider.apiKey === 'string'
      ? existingProvider.apiKey.trim()
      : '';
    const apiKey = options?.apiKey?.trim() || previousKey || '***';

    const { main, ids } = composeHookModelIds(options?.models?.main, options);
    const meta = await resolveClientModelMeta(ids);

    const models = ids.map(id => {
      const m = meta[id];
      const entry: JsonRecord = {
        model: id,
        displayName: hookDisplayName(id, m),
      };
      if (m?.contextWindow) entry.contextWindow = m.contextWindow;
      if (m?.maxTokens) entry.maxOutputTokens = m.maxTokens;
      const capabilities: JsonRecord = {};
      if (m?.toolCall !== undefined) capabilities.tools = m.toolCall;
      if (m?.imageInput !== undefined) capabilities.vision = m.imageInput;
      else if (m?.input?.includes('image')) capabilities.vision = true;
      if (Object.keys(capabilities).length > 0) entry.capabilities = capabilities;
      return entry;
    });

    // JSONC-safe edits: the settings file may carry comments that a whole-file
    // JSON.stringify would silently drop.
    patchJsonc(configPath, ['providers', PROVIDER_KEY], {
      type: 'openai-compatible',
      protocol: 'openai',
      baseUrl: targetUrl,
      apiKey,
      displayName: OCR_DESCRIPTION,
      model: main,
      models,
    });
    patchJsonc(configPath, ['security', 'auth', 'selectedType'], 'openai');
    patchJsonc(configPath, ['model', 'name'], `${MODEL_PREFIX}${main}`);

    return {
      success: true,
      message: `Qwen Code configured to route via OCR (${targetUrl}, ${ids.length} model(s)).${describeBackup(configPath)}`,
    };
  }

  async teardown(): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    if (!fs.existsSync(configPath)) {
      return { success: false, message: `Configuration file not found at ${configPath}` };
    }

    const hadBackup = fs.existsSync(`${configPath}.bak.ocr`);
    const restored = restoreBackup(configPath);
    const data = readConfigObject(configPath);
    if (data === null) {
      return { success: false, message: `Could not parse Qwen Code config at ${configPath}` };
    }

    let changed = false;
    let strippedProvider = false;
    const patches: Array<[string[], unknown]> = [];

    if (isPlainRecord(data.providers) && Object.hasOwn(data.providers, PROVIDER_KEY)) {
      delete data.providers[PROVIDER_KEY];
      changed = true;
      strippedProvider = true;
      patches.push([['providers', PROVIDER_KEY], undefined]);
      if (Object.keys(data.providers).length === 0) {
        delete data.providers;
        patches.push([['providers'], undefined]);
      }
    }

    if (strippedProvider) {
      if (
        isPlainRecord(data.model) &&
        typeof data.model.name === 'string' &&
        data.model.name.startsWith(MODEL_PREFIX)
      ) {
        delete data.model.name;
        patches.push([['model', 'name'], undefined]);
        if (Object.keys(data.model).length === 0) {
          delete data.model;
          patches.push([['model'], undefined]);
        }
      }

      const remainingProviders = isPlainRecord(data.providers) ? Object.keys(data.providers).length : 0;
      if (
        remainingProviders === 0 &&
        isPlainRecord(data.security) &&
        isPlainRecord(data.security.auth) &&
        data.security.auth.selectedType === 'openai'
      ) {
        delete data.security.auth.selectedType;
        patches.push([['security', 'auth', 'selectedType'], undefined]);
        if (Object.keys(data.security.auth).length === 0) {
          delete data.security.auth;
          patches.push([['security', 'auth'], undefined]);
        }
        if (Object.keys(data.security).length === 0) {
          delete data.security;
          patches.push([['security'], undefined]);
        }
      }
    }

    if (changed) {
      if (!hadBackup && Object.keys(data).length === 0) {
        try {
          fs.unlinkSync(configPath);
        } catch {
          /* best effort */
        }
      } else {
        // JSONC-safe edits: keep the operator's comments and formatting intact.
        for (const [jsonPath, value] of patches) patchJsonc(configPath, jsonPath, value);
      }
    }

    if (restored && changed) {
      return {
        success: true,
        message: `Qwen Code configuration restored from backup and stripped of the OCR hook (${configPath})`,
      };
    }
    if (restored) {
      return {
        success: true,
        message: `Qwen Code configuration restored from backup (${configPath}.bak.ocr)`,
      };
    }
    if (changed) {
      return { success: true, message: `Qwen Code decoupled from OCR (${configPath})` };
    }
    return { success: true, message: `No OCR hook present in ${configPath}; left untouched.` };
  }
}
