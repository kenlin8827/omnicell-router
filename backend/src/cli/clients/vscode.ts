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
import { composeHookModelIds, resolveClientModelMeta } from './model-meta.js';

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
        name: VIRTUAL_MODEL_NAMES[id] ?? meta?.name ?? id,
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
