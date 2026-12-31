import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ClientAdapter,
  ClientActionResult,
  ClientVersionProbe,
  createBackup,
  defaultGatewayPort,
  describeBackup,
  probeClientVersionState,
  restoreBackup,
} from './base.js';
import { VIRTUAL_AUTO_IDS, type ClientHookStatus } from '../types.js';
import { composeHookModelIds, hookDisplayName, resolveClientModelMeta } from './model-meta.js';
import { patchJsonc, readJsonc } from '../../opencode/user-config.js';
import { runtimeInstallState } from '../../runtime/metadata.js';

/**
 * Antigravity config-file hook (ADR-0027 / ADR-0030).
 *
 * Antigravity ships an Enterprise Gateway block in `~/.gemini/config/config.json`
 * shared by the desktop app and the `agy` CLI. Writing `gateway` points the
 * product at the OCR gateway's Gemini wire (`/v1beta/models/<id>:<verb>`) without
 * a launcher or the ingress proxy; the `models` block is REQUIRED because
 * Antigravity discovers models from the gateway's `GET /v1beta/models` only when
 * that block is absent, and OCR answers models on `/v1/models`.
 *
 * The launcher/proxy hook for the same product is the `antigravity-proxy`
 * adapter of the `antigravity-gateway` package: it is `exclusiveWith` this
 * hook, so enabling either tears the other down.
 */
type JsonRecord = Record<string, any>;
type SetupOptions = {
  port?: number;
  models?: Record<string, string>;
  apiKey?: string;
  contextWindow?: number;
  extraModels?: string[];
  virtualModels?: string[];
};

const FALLBACK_API_KEY = '***';
const WIRE_PROTOCOL = 'genai';

const isPlainRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** `~/.gemini/config/config.json` — the file Antigravity and `agy` both read. */
export function resolveAntigravityConfigPath(): string {
  return path.join(os.homedir(), '.gemini', 'config', 'config.json');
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

function positive(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/**
 * True when the gateway block is an OCR setup: enabled and pointing at a
 * loopback origin. A hand-configured remote Enterprise Gateway is left alone.
 */
function isOursGateway(gateway: unknown): gateway is JsonRecord {
  if (!isPlainRecord(gateway) || gateway.enabled !== true) return false;
  if (typeof gateway.url !== 'string') return false;
  try {
    const url = new URL(gateway.url);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

function modelEntries(list: unknown): JsonRecord[] {
  if (!isPlainRecord(list) || !Array.isArray(list.list)) return [];
  return list.list.filter((item): item is JsonRecord => isPlainRecord(item));
}

/**
 * Version fact for the Antigravity product when the CLI probe alone would
 * misname it: the product also ships as the desktop app and the IDE, so a
 * machine with either of those and no `agy` CLI is installed with an UNKNOWN
 * version, never "not installed" (ADR-0047 §1). Returns undefined otherwise so
 * the engine stamps the tri-state probe result.
 */
export function antigravityVersionFact(
  probe: ClientVersionProbe,
  installDetected: boolean,
): ClientHookStatus['version'] | undefined {
  if (probe.state !== 'missing' || !installDetected) return undefined;
  return { current: null, state: 'unknown', meetsMin: false };
}

export class AntigravityClientAdapter implements ClientAdapter {
  name = 'antigravity' as const;
  hookKind = 'config' as const;
  displayName = 'Antigravity';
  /** The hook id names the product; the logo is the product's. */
  icon = 'antigravity';
  /**
   * Shared Antigravity CLI probe. A bare `agy` resolves through the runtime
   * table's install dirs (`%LOCALAPPDATA%\agy\bin`, `~/.gemini/bin`), where the
   * auto-updater drops the binary off PATH. Deliberately NO `updateSource`:
   * Antigravity's `app-update.yml` manifest root answers 404 (ADR-0047 §3).
   */
  versionCmd = ['agy', '--version'];

  getConfigPath(): string {
    return resolveAntigravityConfigPath();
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

    const gateway = parsed?.gateway;
    const hooked = !parseFailed && isOursGateway(gateway);

    const modelsBlock = isPlainRecord(parsed?.models) ? parsed.models : undefined;
    const entries = modelEntries(modelsBlock);
    const ourIds = [...new Set(
      entries
        .map(entry => (typeof entry.modelId === 'string' && entry.modelId ? entry.modelId : undefined))
        .filter((id): id is string => !!id),
    )];
    const selectedId = typeof modelsBlock?.defaultModelId === 'string' && modelsBlock.defaultModelId
      ? modelsBlock.defaultModelId
      : undefined;
    const mainValue = selectedId && ourIds.includes(selectedId) ? selectedId : undefined;
    const extraModels = ourIds.filter(id => !VIRTUAL_AUTO_IDS.has(id) && id !== mainValue);

    let details: string;
    if (parseFailed) {
      details = `Antigravity config exists but could not be parsed as JSON — fix it manually, then re-apply (${configPath})`;
    } else if (hooked) {
      const url = typeof gateway.url === 'string' && gateway.url
        ? gateway.url
        : `http://127.0.0.1:${defaultGatewayPort()}`;
      details = `Routed to OmniCellRouter gateway (${url}, ${ourIds.length} model(s))${staleSuffix(url)}`;
    } else if (!exists) {
      details = `No Antigravity config file detected (${configPath})`;
    } else if (isPlainRecord(gateway) && gateway.enabled === true) {
      details = 'Antigravity config points at another gateway; not routed through OmniCellRouter';
    } else {
      details = 'Antigravity config present; not routed through OmniCellRouter';
    }

    const version = antigravityVersionFact(
      await probeClientVersionState(this.versionCmd),
      runtimeInstallState(this.name).detected,
    );

    return {
      name: this.name,
      displayName: this.displayName,
      configPath,
      exists,
      hooked,
      backupExists,
      details,
      ...(version ? { version } : {}),
      modelSlots: [{ key: 'main', value: mainValue, default: 'auto' }],
      extraModels,
    };
  }

  async setup(options?: SetupOptions): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    const port = options?.port || defaultGatewayPort();
    // The gateway URL is a bare origin: Antigravity appends `/v1beta/models/...`
    // (genai) or `/v1/chat/completions` (openai) itself.
    const targetUrl = `http://127.0.0.1:${port}`;
    const exists = fs.existsSync(configPath);

    let existing: JsonRecord = {};
    if (exists) {
      const parsed = readConfigObject(configPath);
      if (parsed === null) {
        return {
          success: false,
          message: `Could not parse Antigravity config at ${configPath} — fix it manually or remove it, then retry.`,
        };
      }
      existing = parsed;
      createBackup(configPath);
    }

    const previousKey = isPlainRecord(existing.gateway) && typeof existing.gateway.apiKey === 'string'
      ? existing.gateway.apiKey.trim()
      : '';
    const apiKey = options?.apiKey?.trim() || previousKey || FALLBACK_API_KEY;

    const { main, ids } = composeHookModelIds(options?.models?.main, options);
    const meta = await resolveClientModelMeta(ids);

    const list = ids.map(id => {
      const m = meta[id];
      const entry: JsonRecord = {
        modelId: id,
        displayName: hookDisplayName(id, m),
      };
      // Antigravity rejects `maxOutputTokens` without a positive `maxTokens`
      // (total context window), so the output limit is written only alongside it.
      const context = positive(m?.contextWindow);
      if (context) {
        entry.maxTokens = context;
        const output = positive(m?.maxTokens);
        if (output) entry.maxOutputTokens = output;
      }
      if (m?.reasoning) entry.supportsThinking = true;
      if (m?.imageInput === true || m?.input?.includes('image')) entry.supportsImages = true;
      return entry;
    });

    // JSONC-safe edits: the config file may carry comments that a whole-file
    // JSON.stringify would silently drop.
    patchJsonc(configPath, ['gateway'], {
      enabled: true,
      url: targetUrl,
      apiKey,
      wireProtocol: WIRE_PROTOCOL,
      customHeaders: { 'x-goog-api-key': apiKey },
    });
    patchJsonc(configPath, ['models'], {
      defaultModelId: main,
      list,
    });

    return {
      success: true,
      message: `Antigravity configured to route via OCR (${targetUrl}, ${ids.length} model(s), key: ${apiKey === FALLBACK_API_KEY ? 'placeholder' : 'set'}).${describeBackup(configPath)} Restart Antigravity to pick up the config.`,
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
      return { success: false, message: `Could not parse Antigravity config at ${configPath}` };
    }

    let changed = false;
    const patches: Array<[string[], unknown]> = [];

    if (isOursGateway(data.gateway)) {
      delete data.gateway;
      changed = true;
      patches.push([['gateway'], undefined]);
      // The models block is only stripped alongside OUR gateway block: a
      // user-maintained model list for their own gateway stays untouched.
      if (Object.hasOwn(data, 'models')) {
        delete data.models;
        patches.push([['models'], undefined]);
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
        message: `Antigravity configuration restored from backup and stripped of the OCR gateway (${configPath})`,
      };
    }
    if (restored) {
      return {
        success: true,
        message: `Antigravity configuration restored from backup (${configPath}.bak.ocr)`,
      };
    }
    if (changed) {
      return { success: true, message: `Antigravity decoupled from OCR (${configPath})` };
    }
    return { success: true, message: `No OCR gateway present in ${configPath}; left untouched.` };
  }
}
