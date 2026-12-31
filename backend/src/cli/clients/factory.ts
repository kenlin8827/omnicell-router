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

const OWNED_ID_PREFIX = 'custom:omnicell-router-';
const PROVIDER = 'generic-chat-completion-api';

const isPlainRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isOwnedEntry = (entry: unknown): entry is JsonRecord =>
  isPlainRecord(entry) && typeof entry.id === 'string' && entry.id.startsWith(OWNED_ID_PREFIX);

/** Factory AI Droid's user-level settings.json. */
export function resolveFactoryConfigPath(): string {
  return path.join(os.homedir(), '.factory', 'settings.json');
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

export class FactoryClientAdapter implements ClientAdapter {
  name = 'factory' as const;
  hookKind = 'config' as const;
  displayName = 'Factory AI Droid';
  versionCmd = ['droid', '--version'];

  getConfigPath(): string {
    return resolveFactoryConfigPath();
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

    const customModels = Array.isArray(parsed?.customModels) ? parsed.customModels : [];
    const owned = customModels.filter(isOwnedEntry);
    const hooked = !parseFailed && owned.length > 0;

    const selectedId = typeof parsed?.model === 'string' ? parsed.model : undefined;
    const selected = selectedId ? owned.find(entry => entry.id === selectedId) : undefined;
    const main = selected && typeof selected.model === 'string' && selected.model ? selected.model : undefined;

    const ownedModels = [...new Set(
      owned
        .map(entry => (typeof entry.model === 'string' && entry.model ? entry.model : undefined))
        .filter((id): id is string => !!id),
    )];
    const extraModels = ownedModels.filter(id => !VIRTUAL_AUTO_IDS.has(id) && id !== main);

    let details: string;
    if (parseFailed) {
      details = `Factory AI Droid config exists but could not be parsed as JSON — fix it manually, then re-apply (${configPath})`;
    } else if (hooked) {
      const urlSource = selected ?? owned[0];
      const url = typeof urlSource?.baseUrl === 'string' && urlSource.baseUrl
        ? urlSource.baseUrl
        : `http://127.0.0.1:${defaultGatewayPort()}/v1`;
      details = `Routed to OmniCellRouter gateway (${url}, ${owned.length} model(s))${staleSuffix(url)}`;
    } else if (!exists) {
      details = `No Factory AI Droid config file detected (${configPath})`;
    } else {
      details = 'Factory AI Droid settings present; not routed through OmniCellRouter';
    }

    return {
      name: this.name,
      displayName: this.displayName,
      configPath,
      exists,
      hooked,
      backupExists,
      details,
      modelSlots: [{ key: 'main', value: main, default: 'auto' }],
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
          message: `Could not parse Factory AI Droid config at ${configPath} — fix it manually or remove it, then retry.`,
        };
      }
      existing = parsed;
      createBackup(configPath);
    }

    const existingCustom = Array.isArray(existing.customModels) ? existing.customModels : [];
    const previousKey = existingCustom
      .filter(isOwnedEntry)
      .map(entry => (typeof entry.apiKey === 'string' ? entry.apiKey.trim() : ''))
      .find(key => !!key);
    const apiKey = options?.apiKey?.trim() || previousKey || '***';

    const { ids } = composeHookModelIds(options?.models?.main, options);
    const meta = await resolveClientModelMeta(ids);

    const ocrEntries = ids.map((id, index) => {
      const m = meta[id];
      const contextWindow = m?.contextWindow ?? options?.contextWindow;
      return {
        id: `${OWNED_ID_PREFIX}${index}`,
        model: id,
        displayName: hookDisplayName(id, m),
        baseUrl: targetUrl,
        apiKey,
        provider: PROVIDER,
        ...(typeof contextWindow === 'number' && contextWindow > 0 ? { maxContextLimit: contextWindow } : {}),
        ...(m?.maxTokens ? { maxOutputTokens: m.maxTokens } : {}),
      };
    });

    const keptCustom = existingCustom.filter(entry => !isOwnedEntry(entry));
    // JSONC-safe edits: the settings file may carry comments that a whole-file
    // JSON.stringify would silently drop.
    patchJsonc(configPath, ['customModels'], [...keptCustom, ...ocrEntries]);
    patchJsonc(configPath, ['model'], `${OWNED_ID_PREFIX}0`);

    return {
      success: true,
      message: `Factory AI Droid configured to route via OCR (${targetUrl}, ${ids.length} model(s), key: ${apiKey === '***' ? 'placeholder' : 'set'}).${describeBackup(configPath)}`,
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
      return { success: false, message: `Could not parse Factory AI Droid config at ${configPath}` };
    }

    let changed = false;
    const patches: Array<[string[], unknown]> = [];

    if (Array.isArray(data.customModels)) {
      const kept = data.customModels.filter(entry => !isOwnedEntry(entry));
      if (kept.length !== data.customModels.length) {
        changed = true;
        patches.push([['customModels'], kept.length === 0 ? undefined : kept]);
        if (kept.length === 0) delete data.customModels;
        else data.customModels = kept;
      }
    }

    if (typeof data.model === 'string' && data.model.startsWith(OWNED_ID_PREFIX)) {
      delete data.model;
      changed = true;
      patches.push([['model'], undefined]);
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
        message: `Factory AI Droid configuration restored from backup and stripped of the OCR hook (${configPath})`,
      };
    }
    if (restored) {
      return {
        success: true,
        message: `Factory AI Droid configuration restored from backup (${configPath}.bak.ocr)`,
      };
    }
    if (changed) {
      return { success: true, message: `Factory AI Droid decoupled from OCR (${configPath})` };
    }
    return { success: true, message: `No OCR hook present in ${configPath}; left untouched.` };
  }
}
