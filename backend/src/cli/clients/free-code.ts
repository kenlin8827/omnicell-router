import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { parse, parseDocument, Document } from 'yaml';
import {
  ClientAdapter,
  ClientActionResult,
  createBackup,
  describeBackup,
  restoreBackup,
  defaultGatewayPort,
} from './base.js';
import { ClientHookStatus } from '../types.js';
import { renameWithRetry } from '../../utils/atomic-write.js';

/**
 * Free Code client adapter. Single YAML file (`~/.free-code/config.yaml`)
 * whose top-level provider/api fields point the client at the gateway.
 * Rewrites go through YAML Document so user keys and comments survive.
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

/** Resolve Free Code's config.yaml path from the current home dir. */
export function resolveFreeCodeConfigPath(): string {
  return path.join(os.homedir(), '.free-code', 'config.yaml');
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

function isDocEmpty(doc: Document): boolean {
  const js = doc.toJS();
  return js === null || js === undefined || (isRecord(js) && Object.keys(js).length === 0);
}

const OUR_API_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions\/?$/;

export class FreeCodeClientAdapter implements ClientAdapter {
  name = 'free-code' as const;
  hookKind = 'config' as const;
  displayName = 'Free Code';
  versionCmd = ['free-code', '--version'];

  getConfigPath(): string {
    return resolveFreeCodeConfigPath();
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const exists = fs.existsSync(configPath);
    const backupExists = fs.existsSync(`${configPath}.bak.ocr`);
    const data = exists ? readYamlJs(configPath) : null;
    const parseFailed = exists && data === null;
    const hooked = !!data && data.provider === OCR_PROVIDER_KEY;

    let details: string;
    let main: string | undefined;
    if (hooked && data) {
      main = typeof data.model === 'string' && data.model ? data.model : undefined;
      const rawUrl = typeof data.api_url === 'string' ? data.api_url : undefined;
      const apiUrl = rawUrl || `http://127.0.0.1:${defaultGatewayPort()}/v1/chat/completions`;
      let fresh = false;
      try {
        fresh = new URL(apiUrl).port === String(defaultGatewayPort());
      } catch {
        /* malformed URL — report as stale */
      }
      details = fresh
        ? `Routed to OmniCellRouter gateway (${apiUrl}, 1 model)`
        : `Routed via OCR gateway URL ${apiUrl} — current port is :${defaultGatewayPort()}, re-apply setup to refresh (1 model)`;
    } else if (parseFailed) {
      details = `Free Code config exists but could not be parsed as YAML — fix it manually, then re-apply (${configPath})`;
    } else if (!exists) {
      details = `No Free Code config file detected (${configPath})`;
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
      extraModels: undefined,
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
          message: `Could not parse Free Code config at ${configPath} — fix it manually or remove it, then retry.`,
        };
      }
      doc = parsed;
      createBackup(configPath);
    } else {
      doc = new Document();
    }

    const port = options?.port || defaultGatewayPort();
    const main = options?.models?.main?.trim() || 'auto';
    const apiUrl = `http://127.0.0.1:${port}/v1/chat/completions`;
    const prevProvider = doc.get('provider');
    const prevKey = prevProvider === OCR_PROVIDER_KEY ? doc.get('api_key') : undefined;
    const apiKey = options?.apiKey?.trim()
      || (typeof prevKey === 'string' && prevKey.trim() ? prevKey.trim() : undefined)
      || FALLBACK_API_KEY;

    doc.set('provider', OCR_PROVIDER_KEY);
    doc.set('api_url', apiUrl);
    doc.set('api_key', apiKey);
    doc.set('model', main);
    writeYamlDocument(configPath, doc);

    return {
      success: true,
      message: `Free Code configured to route via OCR (${apiUrl}, model: ${main}, key: ${apiKey === FALLBACK_API_KEY ? 'placeholder' : 'set'}).${describeBackup(configPath)}`,
    };
  }

  async teardown(): Promise<ClientActionResult> {
    const configPath = this.getConfigPath();
    const backupPath = `${configPath}.bak.ocr`;
    if (!fs.existsSync(configPath) && !fs.existsSync(backupPath)) {
      return { success: false, message: `Free Code configuration file not found at ${configPath}` };
    }

    const restored = restoreBackup(configPath);
    if (!fs.existsSync(configPath)) {
      return { success: true, message: `Free Code configuration restored from backup (${backupPath})` };
    }

    const doc = readYamlDocument(configPath);
    if (doc === null) {
      return { success: false, message: `Could not parse Free Code config at ${configPath}` };
    }

    const hadProvider = doc.get('provider') === OCR_PROVIDER_KEY;
    let changed = false;
    if (hadProvider) {
      doc.delete('provider');
      changed = true;
    }
    const apiUrl = doc.get('api_url');
    if (typeof apiUrl === 'string' && OUR_API_URL_RE.test(apiUrl)) {
      doc.delete('api_url');
      changed = true;
    }
    if (hadProvider) {
      if (doc.get('api_key') !== undefined) {
        doc.delete('api_key');
        changed = true;
      }
      if (doc.get('model') !== undefined) {
        doc.delete('model');
        changed = true;
      }
    }

    if (changed) {
      if (!restored && isDocEmpty(doc)) {
        fs.rmSync(configPath, { force: true });
        return {
          success: true,
          message: `Free Code decoupled from OCR: OCR keys removed and emptied config file deleted (${configPath})`,
        };
      }
      writeYamlDocument(configPath, doc);
    }

    const suffix = restored ? ` (restored from ${backupPath})` : '';
    return {
      success: true,
      message: changed
        ? `Free Code decoupled from OCR: OCR keys removed from ${configPath}${suffix}`
        : restored
          ? `Free Code configuration restored from backup (${backupPath})`
          : `No OCR hook present in ${configPath}; left untouched.`,
    };
  }
}
