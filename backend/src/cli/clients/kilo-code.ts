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

export { readJsonc };

/**
 * Kilo Code CLI config hook.
 *
 * The CLI reads a JSONC file (`kilo.jsonc`, with fallbacks the vendor's own
 * resolver accepts) and declares OpenAI-compatible providers under the
 * singular top-level `provider` node. The default model is selected through
 * the top-level `model` key using the `<provider>/<model>` reference syntax.
 */

const PRODUCT = 'Kilo Code';
const FALLBACK_API_KEY = '***';
const KILO_NPM = '@ai-sdk/openai-compatible';
const DEFAULT_OUTPUT_TOKENS = 32000;

/** Candidate file names inside the Kilo config dir, in resolution order. */
const CONFIG_CANDIDATES = [
  'kilo.jsonc',
  'kilo.json',
  'opencode.jsonc',
  'opencode.json',
  'config.json',
] as const;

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
 * Resolve the Kilo config file the way the CLI does: explicit file override
 * first, then the config dir override (or XDG `~/.config/kilo`), then the
 * first existing candidate in that dir, else `<dir>/kilo.jsonc`.
 */
export function resolveKiloConfigPath(): string {
  const explicit = process.env.KILO_CONFIG?.trim();
  if (explicit) return path.resolve(explicit);
  const dirOverride = process.env.KILO_CONFIG_DIR?.trim();
  const baseDir = dirOverride
    ? path.resolve(dirOverride)
    : path.join(process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config'), 'kilo');
  for (const name of CONFIG_CANDIDATES) {
    const candidate = path.join(baseDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(baseDir, 'kilo.jsonc');
}

/** Tolerant JSONC read: file absence and parse failure are distinct outcomes. */
function readConfig(configPath: string): { exists: boolean; data: JsonObject | null } {
  const exists = fs.existsSync(configPath);
  if (!exists) return { exists: false, data: null };
  const parsed: unknown = readJsonc(configPath);
  return { exists: true, data: asObject(parsed) ?? null };
}

function toPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

export class KiloCodeClientAdapter implements ClientAdapter {
  name = 'kilo-code' as const;
  hookKind = 'config' as const;
  displayName = PRODUCT;
  versionCmd = ['kilo', '--version'];

  getConfigPath(): string {
    return resolveKiloConfigPath();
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

    // Shared composition: main leads, the (scoped) tier block follows, extras close.
    const { main, ids } = composeHookModelIds(options?.models?.main, options);
    const meta = await resolveClientModelMeta(ids);

    const contextOverride = toPositiveInt(options?.contextWindow);
    const existingProvider = asObject(asObject(data?.provider)?.[ROUTER_PROVIDER_ID]);
    const previousOptions = asObject(existingProvider?.options);
    const previousKey = typeof previousOptions?.apiKey === 'string' && previousOptions.apiKey.trim()
      ? previousOptions.apiKey
      : undefined;
    const apiKey = options?.apiKey?.trim() || previousKey || FALLBACK_API_KEY;

    const models: Record<string, Record<string, unknown>> = {};
    for (const id of ids) {
      const m = meta[id];
      const ctx = toPositiveInt(m?.contextWindow) ?? contextOverride;
      const output = toPositiveInt(m?.maxTokens) ?? DEFAULT_OUTPUT_TOKENS;
      const entry: Record<string, unknown> = {
        name: hookDisplayName(id, m),
        tool_call: m?.toolCall ?? true,
      };
      // Kilo requires BOTH keys when `limit` is present, so it is written only
      // when a context window is actually known.
      if (ctx !== undefined) entry.limit = { context: ctx, output };
      models[id] = entry;
    }

    if (exists) createBackup(configPath);
    patchJsonc(configPath, ['provider', ROUTER_PROVIDER_ID], {
      name: 'OmniCellRouter',
      npm: KILO_NPM,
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

    // Restore-then-strip: a backup taken during a REPEAT setup can snapshot an
    // already-hooked file, so restoring alone must be followed by stripping.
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
      // Prune the provider container only when our entry was its sole member.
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
