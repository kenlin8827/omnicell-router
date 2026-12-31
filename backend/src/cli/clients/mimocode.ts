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
import { composeHookModelIds, hookDisplayName, resolveClientModelMeta } from './model-meta.js';
import { ClientHookStatus, VIRTUAL_AUTO_IDS } from '../types.js';
import { ROUTER_PROVIDER_ID, patchJsonc, readJsonc } from '../../opencode/user-config.js';

/**
 * MiMo Code (mimocode) config hook.
 *
 * Same OpenAI-compatible provider shape as Kilo's CLI, but the documented
 * provider node adds `only_configured_models: true` and per-model entries carry
 * only `name` (no `limit`/`tool_call` fields are documented for this client).
 */

const PRODUCT = 'Mimocode';
const FALLBACK_API_KEY = '***';
const MIMO_NPM = '@ai-sdk/openai-compatible';

/** Candidate file names inside the MiMo config dir, in resolution order. */
const CONFIG_CANDIDATES = ['mimocode.jsonc', 'mimocode.json', 'config.json'] as const;

export type SetupOptions = {
  port?: number;
  models?: Record<string, string>;
  apiKey?: string;
  contextWindow?: number;
  extraModels?: string[];
  virtualModels?: string[];
};

type JsonObject = Record<string, unknown>;

/** Narrow an unvalidated value to a plain object (arrays excluded). */
const asObject = (value: unknown): JsonObject | undefined => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as JsonObject;
};

/**
 * Resolve the MiMo config file: explicit file override first, then the config
 * dir override, then `MIMOCODE_HOME/config`, then XDG `~/.config/mimocode`;
 * the first existing candidate in that dir wins, else `mimocode.jsonc`.
 */
export function resolveMimocodeConfigPath(): string {
  const explicit = process.env.MIMOCODE_CONFIG?.trim();
  if (explicit) return path.resolve(explicit);
  const dirOverride = process.env.MIMOCODE_CONFIG_DIR?.trim();
  const homeOverride = process.env.MIMOCODE_HOME?.trim();
  const baseDir = dirOverride
    ? path.resolve(dirOverride)
    : homeOverride
      ? path.join(path.resolve(homeOverride), 'config')
      : path.join(process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config'), 'mimocode');
  for (const name of CONFIG_CANDIDATES) {
    const candidate = path.join(baseDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(baseDir, 'mimocode.jsonc');
}

/** Tolerant JSONC read: file absence and parse failure are distinct outcomes. */
function readConfig(configPath: string): { exists: boolean; data: JsonObject | null } {
  const exists = fs.existsSync(configPath);
  if (!exists) return { exists: false, data: null };
  const parsed: unknown = readJsonc(configPath);
  return { exists: true, data: asObject(parsed) ?? null };
}

export class MimocodeClientAdapter implements ClientAdapter {
  name = 'mimocode' as const;
  hookKind = 'config' as const;
  displayName = PRODUCT;
  versionCmd = ['mimo', '--version'];

  getConfigPath(): string {
    return resolveMimocodeConfigPath();
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const { exists, data } = readConfig(configPath);
    const backupExists = fs.existsSync(`${configPath}.bak.ocr`);

    const providerMap = asObject(data?.provider);
    const ours = providerMap && Object.hasOwn(providerMap, ROUTER_PROVIDER_ID)
      ? providerMap[ROUTER_PROVIDER_ID]
      : undefined;
    const hooked = ours !== undefined;
    const ourRecord = asObject(ours);

    const modelRef = typeof data?.model === 'string' ? data.model : undefined;
    const main = modelRef && modelRef.startsWith(`${ROUTER_PROVIDER_ID}/`)
      ? modelRef.slice(ROUTER_PROVIDER_ID.length + 1)
      : undefined;

    const ourModelsMap = asObject(ourRecord?.models);
    const ourModels = ourModelsMap ? Object.keys(ourModelsMap) : [];
    const extraModels = hooked
      ? ourModels.filter(id => !VIRTUAL_AUTO_IDS.has(id) && id !== main)
      : [];

    let details: string;
    if (hooked) {
      const options = asObject(ourRecord?.options);
      const url = typeof options?.baseURL === 'string' ? options.baseURL : '';
      const n = ourModels.length;
      const count = `${n} model${n === 1 ? '' : 's'}`;
      let fresh = false;
      if (url) {
        try {
          fresh = new URL(url).port === String(defaultGatewayPort());
        } catch {
          /* malformed URL — report as stale */
        }
      }
      details = fresh
        ? `Routed to OmniCellRouter gateway (${url}, ${count})`
        : `Routed to OmniCellRouter gateway (${url || 'unknown URL'}, ${count}) — stored URL port is stale (current gateway port :${defaultGatewayPort()}); re-apply setup to refresh`;
    } else if (!exists) {
      details = `No ${PRODUCT} config file detected (${configPath})`;
    } else if (data === null) {
      details = `${PRODUCT} config exists but could not be parsed as JSON/JSONC — fix it manually, then re-apply (${configPath})`;
    } else {
      details = `${PRODUCT} config present but not routed to OmniCellRouter (${configPath})`;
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
    const { exists, data } = readConfig(configPath);
    if (exists && data === null) {
      return {
        success: false,
        message: `Could not parse ${PRODUCT} config at ${configPath} — fix it manually or remove it, then retry.`,
      };
    }

    const port = options?.port || defaultGatewayPort();
    const targetUrl = `http://127.0.0.1:${port}/v1`;

    const { main, ids } = composeHookModelIds(options?.models?.main, options);
    const meta = await resolveClientModelMeta(ids);

    const existingProvider = asObject(asObject(data?.provider)?.[ROUTER_PROVIDER_ID]);
    const previousOptions = asObject(existingProvider?.options);
    const previousKey = typeof previousOptions?.apiKey === 'string' && previousOptions.apiKey.trim()
      ? previousOptions.apiKey
      : undefined;
    const apiKey = options?.apiKey?.trim() || previousKey || FALLBACK_API_KEY;

    const models: Record<string, { name: string }> = {};
    for (const id of ids) {
      // The only documented per-model field is `name` — never write `limit`.
      models[id] = { name: hookDisplayName(id, meta[id]) };
    }

    if (exists) createBackup(configPath);
    patchJsonc(configPath, ['provider', ROUTER_PROVIDER_ID], {
      name: 'OmniCellRouter',
      npm: MIMO_NPM,
      only_configured_models: true,
      options: { baseURL: targetUrl, apiKey },
      models,
    });
    patchJsonc(configPath, ['model'], `${ROUTER_PROVIDER_ID}/${main}`);

    return {
      success: true,
      message: `${PRODUCT} routed to OmniCellRouter gateway (${targetUrl}, main: ${ROUTER_PROVIDER_ID}/${main}, ${ids.length} model${ids.length === 1 ? '' : 's'}).${describeBackup(configPath)}`,
    };
  }

  async teardown(): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    const backupPath = `${configPath}.bak.ocr`;
    if (!fs.existsSync(configPath) && !fs.existsSync(backupPath)) {
      return { success: false, message: `Configuration file not found at ${configPath}` };
    }

    const hadBackup = fs.existsSync(backupPath);
    const restored = restoreBackup(configPath);
    if (!fs.existsSync(configPath)) {
      return { success: false, message: `Configuration file not found at ${configPath}` };
    }

    const parsed: unknown = readJsonc(configPath);
    const data = asObject(parsed);
    if (!data) {
      return restored
        ? { success: true, message: `${PRODUCT} configuration restored from backup (${backupPath}).` }
        : { success: false, message: `Could not parse ${PRODUCT} config at ${configPath}` };
    }

    const actions: string[] = [];
    if (restored) actions.push(`restored ${configPath} from backup`);
    let stripped = false;

    const providerMap = asObject(data.provider);
    if (providerMap && Object.hasOwn(providerMap, ROUTER_PROVIDER_ID)) {
      patchJsonc(configPath, ['provider', ROUTER_PROVIDER_ID], undefined);
      actions.push('removed omnicell-router provider');
      stripped = true;
      if (Object.keys(providerMap).length === 1) {
        patchJsonc(configPath, ['provider'], undefined);
      }
    }
    if (typeof data.model === 'string' && data.model.startsWith(`${ROUTER_PROVIDER_ID}/`)) {
      patchJsonc(configPath, ['model'], undefined);
      actions.push('cleared default model');
      stripped = true;
    }

    if (!hadBackup && stripped) {
      const afterParsed: unknown = readJsonc(configPath);
      const after = asObject(afterParsed);
      if (after && Object.keys(after).length === 0) {
        try {
          fs.unlinkSync(configPath);
        } catch {
          /* best effort */
        }
        return {
          success: true,
          message: `${PRODUCT} decoupled from OmniCellRouter; empty config removed (${configPath}).`,
        };
      }
    }

    return {
      success: true,
      message: actions.length
        ? `${PRODUCT} decoupled from OmniCellRouter: ${actions.join('; ')}.`
        : `No OmniCellRouter hook present in ${configPath}; left untouched.`,
    };
  }
}
