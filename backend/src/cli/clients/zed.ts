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

const OCR_PROVIDER = 'omnicell-router';
const KEY_REQUIREMENT =
  ' Set OMNICELL_ROUTER_API_KEY (or paste the key in Zed Settings → AI → LLM Providers for OmniCellRouter) before using it.';

const isPlainRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Resolve Zed's settings.json from the platform's config root on every call. */
export function resolveZedConfigPath(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Zed', 'settings.json');
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'zed', 'settings.json');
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

function pruneEmptyObject(configPath: string, objectPath: string[], parentPath: string[]): void {
  let parent: unknown = readJsonc(configPath);
  for (const key of parentPath) {
    if (!isPlainRecord(parent)) return;
    parent = parent[key];
  }
  if (!isPlainRecord(parent)) return;
  const last = objectPath[objectPath.length - 1];
  if (last === undefined) return;
  const value = parent[last];
  if (isPlainRecord(value) && Object.keys(value).length === 0) {
    patchJsonc(configPath, objectPath, undefined);
  }
}

export class ZedClientAdapter implements ClientAdapter {
  name = 'zed' as const;
  hookKind = 'config' as const;
  displayName = 'Zed Editor';
  versionCmd = ['zed', '--version'];

  getConfigPath(): string {
    return resolveZedConfigPath();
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

    const openaiCompat = isPlainRecord(parsed?.language_models) && isPlainRecord(parsed.language_models.openai_compatible)
      ? parsed.language_models.openai_compatible
      : undefined;
    const providerEntry = openaiCompat && Object.hasOwn(openaiCompat, OCR_PROVIDER)
      ? openaiCompat[OCR_PROVIDER]
      : undefined;
    const hooked = !parseFailed && providerEntry !== undefined;

    const defaultModel = isPlainRecord(parsed?.agent) && isPlainRecord(parsed.agent.default_model)
      ? parsed.agent.default_model
      : undefined;
    const mainValue =
      defaultModel?.provider === OCR_PROVIDER && typeof defaultModel.model === 'string' && defaultModel.model
        ? defaultModel.model
        : undefined;

    const availableModels = isPlainRecord(providerEntry) && Array.isArray(providerEntry.available_models)
      ? providerEntry.available_models
      : [];
    const names = [...new Set(
      availableModels
        .map(entry => (isPlainRecord(entry) && typeof entry.name === 'string' && entry.name ? entry.name : undefined))
        .filter((name): name is string => !!name),
    )];
    const extraModels = names.filter(name => !VIRTUAL_AUTO_IDS.has(name) && name !== mainValue);

    let details: string;
    if (parseFailed) {
      details = `Zed Editor config exists but could not be parsed as JSON/JSONC — fix it manually, then re-apply (${configPath})`;
    } else if (hooked) {
      const url = isPlainRecord(providerEntry) && typeof providerEntry.api_url === 'string' && providerEntry.api_url
        ? providerEntry.api_url
        : `http://127.0.0.1:${defaultGatewayPort()}/v1`;
      details = `Routed to OmniCellRouter gateway (${url}, ${availableModels.length} model(s))${staleSuffix(url)}${KEY_REQUIREMENT}`;
    } else if (!exists) {
      details = `No Zed Editor config file detected (${configPath})`;
    } else {
      details = 'Zed Editor settings present; not routed through OmniCellRouter';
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
    let existing: JsonRecord | null = null;

    if (exists) {
      const parsed = readConfigObject(configPath);
      if (parsed === null) {
        return {
          success: false,
          message: `Could not parse Zed Editor config at ${configPath} — fix it manually or remove it, then retry.`,
        };
      }
      existing = parsed;
      createBackup(configPath);
    }

    const { main, ids } = composeHookModelIds(options?.models?.main, options);
    const meta = await resolveClientModelMeta(ids);

    const availableModels = ids.map(id => {
      const m = meta[id];
      const maxTokens = m?.contextWindow ?? options?.contextWindow ?? 128000;
      return {
        name: id,
        display_name: hookDisplayName(id, m),
        max_tokens: maxTokens,
        ...(m?.maxTokens ? { max_output_tokens: m.maxTokens } : {}),
        capabilities: { tools: m?.toolCall ?? true, chat_completions: true },
      };
    });

    patchJsonc(configPath, ['language_models', 'openai_compatible', OCR_PROVIDER], {
      api_url: targetUrl,
      available_models: availableModels,
    });
    const existingDefaultModel =
      isPlainRecord(existing?.agent) && isPlainRecord(existing.agent.default_model)
        ? existing.agent.default_model
        : {};
    patchJsonc(configPath, ['agent', 'default_model'], {
      ...existingDefaultModel,
      provider: OCR_PROVIDER,
      model: main,
    });

    return {
      success: true,
      secretStoragePending: true,
      message: `Zed configured to route via OCR (${targetUrl}, ${ids.length} model(s)). Set the OMNICELL_ROUTER_API_KEY environment variable (or paste the key in Zed Settings → AI → LLM Providers for OmniCellRouter) before using it.${describeBackup(configPath)}`,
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
      return { success: false, message: `Could not parse Zed Editor config at ${configPath}` };
    }

    let changed = false;

    const openaiCompat = isPlainRecord(data.language_models) && isPlainRecord(data.language_models.openai_compatible)
      ? data.language_models.openai_compatible
      : undefined;
    if (openaiCompat && Object.hasOwn(openaiCompat, OCR_PROVIDER)) {
      patchJsonc(configPath, ['language_models', 'openai_compatible', OCR_PROVIDER], undefined);
      changed = true;
      pruneEmptyObject(configPath, ['language_models', 'openai_compatible'], ['language_models']);
      pruneEmptyObject(configPath, ['language_models'], []);
    }

    const afterProvider = readConfigObject(configPath);
    const defaultModel = isPlainRecord(afterProvider?.agent) && isPlainRecord(afterProvider.agent.default_model)
      ? afterProvider.agent.default_model
      : undefined;
    if (defaultModel?.provider === OCR_PROVIDER) {
      patchJsonc(configPath, ['agent', 'default_model'], undefined);
      changed = true;
      pruneEmptyObject(configPath, ['agent'], []);
    }

    if (changed && !hadBackup) {
      const finalData = readConfigObject(configPath);
      if (finalData && Object.keys(finalData).length === 0) {
        try {
          fs.unlinkSync(configPath);
        } catch {
          /* best effort */
        }
      }
    }

    if (restored && changed) {
      return {
        success: true,
        message: `Zed Editor configuration restored from backup and stripped of the OCR hook (${configPath})`,
      };
    }
    if (restored) {
      return {
        success: true,
        message: `Zed Editor configuration restored from backup (${configPath}.bak.ocr)`,
      };
    }
    if (changed) {
      return { success: true, message: `Zed Editor decoupled from OCR (${configPath})` };
    }
    return { success: true, message: `No OCR hook present in ${configPath}; left untouched.` };
  }
}
