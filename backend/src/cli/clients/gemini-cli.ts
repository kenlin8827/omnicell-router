import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import {
  ClientAdapter,
  ClientActionResult,
  createBackup,
  describeBackup,
  restoreBackup,
  defaultGatewayPort,
} from './base.js';
import { VIRTUAL_AUTO_IDS, ClientHookStatus } from '../types.js';
import { composeHookModelIds, hookDisplayName, resolveClientModelMeta } from './model-meta.js';
import { readJsonc, patchJsonc } from '../../opencode/user-config.js';
import { writeFileAtomic } from '../../utils/atomic-write.js';

/**
 * Gemini CLI client adapter. Two files under the Gemini home:
 *  - `.gemini/settings.json` (JSONC) — selects the Gemini API-key auth type,
 *    the main model (default `model.name`), and the gateway model list under
 *    `modelConfigs.modelDefinitions` (Gemini CLI's native `/model` dialog
 *    registry). Each OCR-owned definition carries `OCR_DESCRIPTION` in its
 *    `dialogDescription` as the ownership marker; a self resolution
 *    (`modelIdResolutions[id] = { default: id }`) stops Gemini CLI's built-in
 *    resolutions from rewriting aliases such as `auto` / `pro` to `gemini-*`
 *    ids before the request reaches the gateway.
 *  - `.gemini/.env` — the gateway base URL and key live in a delimited
 *    managed block so unrelated env lines survive every rewrite.
 * Gemini CLI only reads `~/.gemini/.env` in trusted folders; status says so.
 */

const ENV_BLOCK_START = '# >>> omnicell-router >>>';
const ENV_BLOCK_END = '# <<< omnicell-router <<<';
const FALLBACK_API_KEY = '***';
const OCR_DESCRIPTION = 'OmniCellRouter';

type JsonRecord = Record<string, any>;

const isPlainRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** True for a `modelDefinitions` entry written by this adapter. */
function isOcrDefinition(value: unknown): boolean {
  return isPlainRecord(value) && value.dialogDescription === OCR_DESCRIPTION;
}

/** Ids this adapter currently owns in `modelConfigs.modelDefinitions`. */
function ownedModelIds(settings: unknown): string[] {
  const defs = nestedValue(settings, ['modelConfigs', 'modelDefinitions']);
  if (!isPlainRecord(defs)) return [];
  return Object.keys(defs).filter(id => isOcrDefinition(defs[id]));
}

/** A self resolution (`{ default: id }`, no contexts) written for an owned id. */
function isSelfResolution(value: unknown, id: string): boolean {
  return isPlainRecord(value) && value.default === id && value.contexts === undefined;
}

type SetupOptions = {
  port?: number;
  models?: Record<string, string>;
  apiKey?: string;
  contextWindow?: number;
  extraModels?: string[];
  virtualModels?: string[];
};

/** Resolve the Gemini CLI settings.json path from the current environment. */
export function resolveGeminiSettingsPath(): string {
  const base = process.env.GEMINI_CLI_HOME?.trim() || os.homedir();
  return path.join(base, '.gemini', 'settings.json');
}

interface EnvBlock {
  hasBlock: boolean;
  vars: Record<string, string>;
}

function parseEnvBlock(content: string): EnvBlock {
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex(l => l.trim() === ENV_BLOCK_START);
  if (start < 0) return { hasBlock: false, vars: {} };
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === ENV_BLOCK_END) {
      end = i;
      break;
    }
  }
  if (end < 0) return { hasBlock: false, vars: {} };
  const vars: Record<string, string> = {};
  for (let i = start + 1; i < end; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq > 0) vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return { hasBlock: true, vars };
}

/** Insert or replace the managed block, preserving every other line. */
function upsertEnvBlock(content: string, blockLines: string[]): string {
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex(l => l.trim() === ENV_BLOCK_START);
  let end = -1;
  if (start >= 0) {
    for (let i = start + 1; i < lines.length; i++) {
      if (lines[i].trim() === ENV_BLOCK_END) {
        end = i;
        break;
      }
    }
  }
  let out: string[];
  if (start >= 0 && end >= 0) {
    out = [...lines.slice(0, start), ...blockLines, ...lines.slice(end + 1)];
  } else {
    const trimmed = content.replace(/(\r?\n)+$/, '');
    const existing = trimmed ? trimmed.split(/\r?\n/) : [];
    out = [...existing];
    if (out.length > 0) out.push('');
    out.push(...blockLines);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n') + '\n';
}

/** Remove the managed block; reports whether one was found. */
function removeEnvBlock(content: string): { content: string; removed: boolean } {
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex(l => l.trim() === ENV_BLOCK_START);
  if (start < 0) return { content, removed: false };
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === ENV_BLOCK_END) {
      end = i;
      break;
    }
  }
  if (end < 0) return { content, removed: false };
  const out = [...lines.slice(0, start), ...lines.slice(end + 1)];
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return { content: out.length ? out.join('\n') + '\n' : '', removed: true };
}

/** True when an object holds no meaningful keys (only empty containers / null). */
function isEmptyData(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.values(v as Record<string, unknown>).every(isEmptyData);
  return false;
}

function isPortFresh(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).port === String(defaultGatewayPort());
  } catch {
    return false;
  }
}

function nestedValue(root: unknown, keys: string[]): unknown {
  let cur: unknown = root;
  for (const key of keys) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** Delete a container key once our patches left it empty (no `{}` residue). */
function pruneEmptyContainer(configPath: string, keys: string[]): void {
  const current = nestedValue(readJsonc(configPath), keys);
  if (isPlainRecord(current) && Object.keys(current).length === 0) {
    patchJsonc(configPath, keys, undefined);
  }
}

export class GeminiCliClientAdapter implements ClientAdapter {
  name = 'gemini-cli' as const;
  hookKind = 'config' as const;
  displayName = 'Gemini CLI';
  versionCmd = ['gemini', '--version'];

  getConfigPath(): string {
    return resolveGeminiSettingsPath();
  }

  /** `.env` sits beside settings.json. */
  private getEnvPath(): string {
    return path.join(path.dirname(this.getConfigPath()), '.env');
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const envPath = this.getEnvPath();
    const exists = fs.existsSync(configPath);
    const envExists = fs.existsSync(envPath);
    const backupExists = fs.existsSync(`${configPath}.bak.ocr`);

    const settings = exists ? readJsonc(configPath) : undefined;
    const settingsParsed = exists ? settings !== undefined && settings !== null && typeof settings === 'object' && !Array.isArray(settings) : false;
    const settingsParseFailed = exists && !settingsParsed;

    let envBlock: EnvBlock = { hasBlock: false, vars: {} };
    if (envExists) {
      try {
        envBlock = parseEnvBlock(fs.readFileSync(envPath, 'utf8'));
      } catch {
        /* unreadable env — treat as no block */
      }
    }

    const hooked = !settingsParseFailed && envBlock.hasBlock;
    let details: string;
    let main: string | undefined;
    let ourIds: string[] = [];

    if (hooked) {
      const baseUrl = envBlock.vars.GOOGLE_GEMINI_BASE_URL || `http://127.0.0.1:${defaultGatewayPort()}`;
      const trustedNote = 'Gemini CLI reads ~/.gemini/.env only in trusted folders';
      if (settingsParsed) {
        ourIds = ownedModelIds(settings);
        const name = nestedValue(settings, ['model', 'name']);
        if (typeof name === 'string' && name) main = name;
      }
      // Older setups wrote no model list; they still carry the one main model.
      const modelCount = ourIds.length || 1;
      details = isPortFresh(baseUrl)
        ? `Routed to OmniCellRouter gateway (${baseUrl}, ${modelCount} model(s)); ${trustedNote}`
        : `Routed via OCR gateway URL ${baseUrl} — current port is :${defaultGatewayPort()}, re-apply setup to refresh; ${trustedNote}`;
    } else if (settingsParseFailed) {
      details = `Gemini CLI config exists but could not be parsed as JSON — fix it manually, then re-apply (${configPath})`;
    } else if (!exists && !envExists) {
      details = `No Gemini CLI config file detected (${configPath})`;
    } else if (!exists) {
      details = `No Gemini CLI config file detected (${configPath})`;
    } else {
      details = 'Direct Gemini API connection (not routed through OmniCellRouter)';
    }

    // A legacy hook (no model list yet) still reports its main slot; once the
    // list exists the main value must be one of the owned ids.
    const mainValue = hooked && main && (ourIds.length === 0 || ourIds.includes(main)) ? main : undefined;
    const extraModels = hooked
      ? ourIds.filter(id => !VIRTUAL_AUTO_IDS.has(id) && id !== mainValue)
      : undefined;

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
      artifacts: [{ path: envPath, exists: envExists }],
    };
  }

  async setup(options?: SetupOptions): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    const envPath = this.getEnvPath();

    let existing: JsonRecord = {};
    if (fs.existsSync(configPath)) {
      const parsed = readJsonc(configPath);
      if (!isPlainRecord(parsed)) {
        return {
          success: false,
          message: `Could not parse Gemini CLI config at ${configPath} — fix it manually or remove it, then retry.`,
        };
      }
      existing = parsed;
      createBackup(configPath);
    }

    const envExists = fs.existsSync(envPath);
    let envContent = '';
    if (envExists) {
      try {
        envContent = fs.readFileSync(envPath, 'utf8');
      } catch {
        envContent = '';
      }
      createBackup(envPath);
    }

    const port = options?.port || defaultGatewayPort();
    const { main, ids } = composeHookModelIds(options?.models?.main, options);
    const meta = await resolveClientModelMeta(ids);
    const prevBlock = parseEnvBlock(envContent);
    const previousKey = prevBlock.hasBlock ? prevBlock.vars.GEMINI_API_KEY : undefined;
    const apiKey = options?.apiKey?.trim() || (previousKey && previousKey.trim()) || FALLBACK_API_KEY;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Merge the OCR model list into Gemini CLI's native definition registry:
    // user-owned definitions survive, stale OCR-owned ones are dropped.
    const existingConfigs = isPlainRecord(existing.modelConfigs) ? existing.modelConfigs : {};
    const existingDefs = isPlainRecord(existingConfigs.modelDefinitions) ? existingConfigs.modelDefinitions : {};
    const previousOwned = new Set(Object.keys(existingDefs).filter(id => isOcrDefinition(existingDefs[id])));
    const definitions: JsonRecord = {};
    for (const [id, def] of Object.entries(existingDefs)) {
      if (isOcrDefinition(def)) continue;
      definitions[id] = def;
    }
    for (const id of ids) {
      const m = meta[id];
      definitions[id] = {
        displayName: hookDisplayName(id, m),
        // `custom` keeps the entry in the manual `/model` list; the `auto`
        // tier would pull in Gemini CLI's own auto-router description.
        tier: 'custom',
        family: 'custom',
        isPreview: false,
        isVisible: true,
        dialogDescription: OCR_DESCRIPTION,
      };
    }
    const existingRes = isPlainRecord(existingConfigs.modelIdResolutions) ? existingConfigs.modelIdResolutions : {};
    const resolutions: JsonRecord = {};
    for (const [id, res] of Object.entries(existingRes)) {
      if (previousOwned.has(id) && isSelfResolution(res, id)) continue;
      resolutions[id] = res;
    }
    for (const id of ids) resolutions[id] = { default: id };

    patchJsonc(configPath, ['security', 'auth', 'selectedType'], 'gemini-api-key');
    patchJsonc(configPath, ['model', 'name'], main);
    patchJsonc(configPath, ['modelConfigs', 'modelDefinitions'], definitions);
    patchJsonc(configPath, ['modelConfigs', 'modelIdResolutions'], resolutions);

    const blockLines = [
      ENV_BLOCK_START,
      `GEMINI_API_KEY=${apiKey}`,
      `GOOGLE_GEMINI_BASE_URL=${baseUrl}`,
      'GEMINI_API_KEY_AUTH_MECHANISM=bearer',
      ENV_BLOCK_END,
    ];
    writeFileAtomic(envPath, upsertEnvBlock(envContent, blockLines));

    return {
      success: true,
      message: `Gemini CLI configured to route via OCR (${baseUrl}, ${ids.length} model(s), key: ${apiKey === FALLBACK_API_KEY ? 'placeholder' : 'set'}).${describeBackup(configPath)}${describeBackup(envPath)} Gemini CLI reads ~/.gemini/.env only in trusted folders.`,
    };
  }

  async teardown(): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    const envPath = this.getEnvPath();
    const settingsPresent = fs.existsSync(configPath);
    const envPresent = fs.existsSync(envPath);
    const settingsBackup = `${configPath}.bak.ocr`;
    const envBackup = `${envPath}.bak.ocr`;

    if (!settingsPresent && !envPresent && !fs.existsSync(settingsBackup) && !fs.existsSync(envBackup)) {
      return { success: false, message: `Gemini CLI configuration file not found at ${configPath}` };
    }

    const settingsRestored = restoreBackup(configPath);
    const envRestored = restoreBackup(envPath);

    let envChanged = false;
    if (fs.existsSync(envPath)) {
      try {
        const content = fs.readFileSync(envPath, 'utf8');
        const stripped = removeEnvBlock(content);
        if (stripped.removed) {
          envChanged = true;
          if (stripped.content.trim() === '' && !envRestored) {
            fs.rmSync(envPath, { force: true });
          } else {
            writeFileAtomic(envPath, stripped.content);
          }
        }
      } catch {
        /* unreadable env — leave it */
      }
    }

    let settingsNote = '';
    if (fs.existsSync(configPath)) {
      const data = readJsonc(configPath);
      if (data === undefined) {
        return { success: false, message: `Could not parse Gemini CLI config at ${configPath}` };
      }
      const selectedType = nestedValue(data, ['security', 'auth', 'selectedType']);
      const ours = selectedType === 'gemini-api-key';
      if (ours) {
        if (selectedType === 'gemini-api-key') {
          patchJsonc(configPath, ['security', 'auth', 'selectedType'], undefined);
        }
        if (nestedValue(data, ['model', 'name']) !== undefined) {
          patchJsonc(configPath, ['model', 'name'], undefined);
        }

        // Strip only OCR-owned model list entries: user-defined models and
        // user resolutions stay, stale OCR self-resolutions go with them.
        const ocrIds = ownedModelIds(data);
        const defs = nestedValue(data, ['modelConfigs', 'modelDefinitions']);
        let strippedList = false;
        if (ocrIds.length > 0 && isPlainRecord(defs)) {
          const remaining: JsonRecord = {};
          for (const [id, def] of Object.entries(defs)) {
            if (!isOcrDefinition(def)) remaining[id] = def;
          }
          patchJsonc(
            configPath,
            ['modelConfigs', 'modelDefinitions'],
            Object.keys(remaining).length ? remaining : undefined,
          );
          strippedList = true;
        }
        const resMap = nestedValue(data, ['modelConfigs', 'modelIdResolutions']);
        if (isPlainRecord(resMap)) {
          const remaining: JsonRecord = {};
          let strippedRes = false;
          for (const [id, res] of Object.entries(resMap)) {
            if (ocrIds.includes(id) && isSelfResolution(res, id)) {
              strippedRes = true;
              continue;
            }
            remaining[id] = res;
          }
          if (strippedRes) {
            patchJsonc(
              configPath,
              ['modelConfigs', 'modelIdResolutions'],
              Object.keys(remaining).length ? remaining : undefined,
            );
            strippedList = true;
          }
        }
        // Drop containers our edits emptied so no `{}` residue stays behind.
        pruneEmptyContainer(configPath, ['security', 'auth']);
        pruneEmptyContainer(configPath, ['security']);
        pruneEmptyContainer(configPath, ['model']);
        pruneEmptyContainer(configPath, ['modelConfigs', 'modelDefinitions']);
        pruneEmptyContainer(configPath, ['modelConfigs', 'modelIdResolutions']);
        pruneEmptyContainer(configPath, ['modelConfigs']);

        settingsNote = `; removed OCR settings keys (security.auth.selectedType, model.name${strippedList ? ', model list' : ''})`;
        const after = readJsonc(configPath);
        if (!settingsRestored && isEmptyData(after)) {
          fs.rmSync(configPath, { force: true });
          settingsNote += '; emptied config file removed';
        }
      }
    }

    const restoredNote = settingsRestored || envRestored ? ' (restored from backup)' : '';
    if (!settingsRestored && !envRestored && !envChanged && !settingsNote) {
      return { success: true, message: `No OCR hook present in ${configPath}; left untouched.` };
    }
    return {
      success: true,
      message: `Gemini CLI decoupled from OCR${restoredNote}${envChanged ? '; managed .env block removed' : ''}${settingsNote}`,
    };
  }
}
