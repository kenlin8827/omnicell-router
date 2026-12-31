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
import { renameWithRetry } from '../../utils/atomic-write.js';

/**
 * Charm Crush config hook.
 *
 * Crush's global config is `crushrc`, a bash-like DSL with no comment-preserving
 * structural parser. The adapter appends ONE managed block delimited by exact
 * marker lines and strips/replaces that block on every write, leaving every
 * other byte of the file untouched.
 */

const PRODUCT = 'Crush';
const ROUTER_PROVIDER_ID = 'omnicell-router';
const FALLBACK_API_KEY = '***';
const BLOCK_BEGIN = '# >>> omnicell-router >>>';
const BLOCK_END = '# <<< omnicell-router <<<';

export type SetupOptions = {
  port?: number;
  models?: Record<string, string>;
  apiKey?: string;
  contextWindow?: number;
  extraModels?: string[];
  virtualModels?: string[];
};

/** Resolve the single Crush crushrc file. */
export function resolveCrushConfigPath(): string {
  const override = process.env.CRUSH_GLOBAL_CONFIG?.trim();
  if (override) return path.join(path.resolve(override), 'crushrc');
  const base = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  return path.join(base, 'crush', 'crushrc');
}

/** Single-quote shell escape: wrap in `'` and replace `'` with `'\''`. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

interface Line {
  /** Line content without the trailing `\n` / `\r\n`. */
  text: string;
  /** Original bytes of the line, including its line ending. */
  raw: string;
}

/** Split preserving every original byte in `raw`. */
function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      const raw = text.slice(start);
      lines.push({ text: raw.endsWith('\r') ? raw.slice(0, -1) : raw, raw });
      break;
    }
    const raw = text.slice(start, nl + 1);
    const content = text.slice(start, nl);
    lines.push({ text: content.endsWith('\r') ? content.slice(0, -1) : content, raw });
    start = nl + 1;
  }
  return lines;
}

type BlockScan =
  | { status: 'none' }
  | { status: 'partial' }
  | { status: 'ok'; begin: number; end: number };

/** Locate our managed block by exact marker lines. */
function scanBlock(lines: Line[]): BlockScan {
  let begin = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].text === BLOCK_BEGIN) {
      begin = i;
      break;
    }
  }
  if (begin >= 0) {
    for (let i = begin + 1; i < lines.length; i++) {
      if (lines[i].text === BLOCK_END) return { status: 'ok', begin, end: i };
    }
    return { status: 'partial' };
  }
  // An orphan closing marker is equally a broken block.
  if (lines.some(line => line.text === BLOCK_END)) return { status: 'partial' };
  return { status: 'none' };
}

interface StripResult {
  stripped: string;
  removed: boolean;
  partial: boolean;
}

function stripBlock(text: string): StripResult {
  const lines = splitLines(text);
  const scan = scanBlock(lines);
  if (scan.status === 'partial') return { stripped: text, removed: false, partial: true };
  if (scan.status === 'none') return { stripped: text, removed: false, partial: false };
  const kept = lines.filter((_, i) => i < scan.begin || i > scan.end);
  return { stripped: kept.map(line => line.raw).join(''), removed: true, partial: false };
}

/** Split one shell-ish line into tokens, honouring single/double quotes and `'\''`. */
function tokenizeLine(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") {
        if (line.slice(i, i + 4) === "'\\''") {
          current += "'";
          i += 3;
          continue;
        }
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

interface ParsedBlock {
  status: 'none' | 'partial' | 'ok';
  hooked: boolean;
  baseUrl?: string;
  apiKey?: string;
  main?: string;
  /** Ids from `model add 'omnicell-router/<id>'` lines, in file order. */
  modelIds: string[];
}

function parseBlock(text: string): ParsedBlock {
  const lines = splitLines(text);
  const scan = scanBlock(lines);
  if (scan.status === 'none') return { status: 'none', hooked: false, modelIds: [] };
  if (scan.status === 'partial') return { status: 'partial', hooked: false, modelIds: [] };

  const info: ParsedBlock = { status: 'ok', hooked: false, modelIds: [] };
  for (let i = scan.begin + 1; i < scan.end; i++) {
    const line = lines[i].text.trim();
    if (!line || line.startsWith('#')) continue;
    const tokens = tokenizeLine(line);
    if (tokens[0] === 'provider' && tokens[1] === 'add' && tokens[2] === ROUTER_PROVIDER_ID) {
      info.hooked = true;
      for (let t = 3; t < tokens.length; t++) {
        if (tokens[t] === '--base-url' && tokens[t + 1] !== undefined) info.baseUrl = tokens[t + 1];
        if (tokens[t] === '--api-key' && tokens[t + 1] !== undefined) info.apiKey = tokens[t + 1];
      }
      continue;
    }
    if (tokens[0] === 'model' && tokens[1] === 'add' && tokens[2]) {
      const ref = tokens[2];
      if (ref.startsWith(`${ROUTER_PROVIDER_ID}/`)) {
        info.modelIds.push(ref.slice(ROUTER_PROVIDER_ID.length + 1));
      }
      continue;
    }
    if (tokens[0] === 'model' && tokens[1] === 'large' && tokens[2]) {
      const ref = tokens[2];
      if (ref.startsWith(`${ROUTER_PROVIDER_ID}/`)) {
        info.main = ref.slice(ROUTER_PROVIDER_ID.length + 1);
      }
      continue;
    }
  }
  return info;
}

function toPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

/** Atomic write: temp file + renameWithRetry, creating the directory first. */
function writeAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    renameWithRetry(tmpPath, filePath);
  } catch (e) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* best effort */
    }
    throw e;
  }
}

export class CrushClientAdapter implements ClientAdapter {
  name = 'crush' as const;
  hookKind = 'config' as const;
  displayName = PRODUCT;
  versionCmd = ['crush', '--version'];

  getConfigPath(): string {
    return resolveCrushConfigPath();
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const exists = fs.existsSync(configPath);
    const backupExists = fs.existsSync(`${configPath}.bak.ocr`);
    let hooked = false;
    let main: string | undefined;
    let extraModels: string[] = [];
    let details: string;

    if (!exists) {
      details = `No ${PRODUCT} config file detected (${configPath})`;
    } else {
      let text: string | null = null;
      try {
        text = fs.readFileSync(configPath, 'utf8');
      } catch {
        text = null;
      }
      if (text === null) {
        details = `${PRODUCT} crushrc exists but could not be read — check its permissions, then re-apply (${configPath})`;
      } else {
        const info = parseBlock(text);
        if (info.status === 'partial') {
          details = `${PRODUCT} crushrc contains a partial omnicell-router managed block — fix it manually, then re-apply (${configPath})`;
        } else if (info.status === 'none') {
          details = `${PRODUCT} crushrc present but not hooked (no omnicell-router managed block at ${configPath})`;
        } else if (!info.hooked) {
          details = `${PRODUCT} crushrc contains an omnicell-router managed block but no provider add line — re-apply setup to refresh`;
        } else {
          hooked = true;
          main = info.main;
          extraModels = info.modelIds.filter(id => !VIRTUAL_AUTO_IDS.has(id) && id !== main);
          const url = info.baseUrl ?? '';
          const n = info.modelIds.length;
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
            ? `Routed to OmniCellRouter gateway (${url}, ${count}) via crushrc managed block`
            : `Routed to OmniCellRouter gateway (${url || 'unknown URL'}, ${count}) via crushrc managed block — stored URL port is stale (current gateway port :${defaultGatewayPort()}); re-apply setup to refresh`;
        }
      }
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
    const exists = fs.existsSync(configPath);

    let existing = '';
    let earlier: ParsedBlock = { status: 'none', hooked: false, modelIds: [] };
    if (exists) {
      try {
        existing = fs.readFileSync(configPath, 'utf8');
      } catch {
        return {
          success: false,
          message: `Could not read ${PRODUCT} config at ${configPath} — fix it manually or remove it, then retry.`,
        };
      }
      earlier = parseBlock(existing);
      if (earlier.status === 'partial') {
        return {
          success: false,
          message: `Could not parse ${PRODUCT} config at ${configPath} — fix it manually or remove it, then retry.`,
        };
      }
    }

    const port = options?.port || defaultGatewayPort();
    const targetUrl = `http://127.0.0.1:${port}/v1`;

    const { main, ids } = composeHookModelIds(options?.models?.main, options);
    const meta = await resolveClientModelMeta(ids);

    const contextOverride = toPositiveInt(options?.contextWindow);
    const previousKey = earlier.apiKey?.trim() ? earlier.apiKey : undefined;
    const apiKey = options?.apiKey?.trim() || previousKey || FALLBACK_API_KEY;

    const lines: string[] = [
      BLOCK_BEGIN,
      `provider add ${ROUTER_PROVIDER_ID} --type completions --base-url ${shellQuote(targetUrl)} --api-key ${shellQuote(apiKey)} --discover-models false`,
    ];
    for (const id of ids) {
      const m = meta[id];
      const display = hookDisplayName(id, m);
      const ctx = toPositiveInt(m?.contextWindow) ?? contextOverride;
      const output = toPositiveInt(m?.maxTokens);
      let line = `model add ${shellQuote(`${ROUTER_PROVIDER_ID}/${id}`)} --name ${shellQuote(display)}`;
      if (ctx !== undefined) line += ` --context-window ${ctx}`;
      if (output !== undefined) line += ` --default-max-tokens ${output}`;
      lines.push(line);
    }
    lines.push(`model large ${shellQuote(`${ROUTER_PROVIDER_ID}/${main}`)}`);
    lines.push(`model small ${shellQuote(`${ROUTER_PROVIDER_ID}/${main}`)}`);
    lines.push(BLOCK_END);
    const block = `${lines.join('\n')}\n`;

    const { stripped } = stripBlock(existing);
    const prefix = stripped.length === 0
      ? ''
      : stripped.endsWith('\n')
        ? stripped
        : `${stripped}\n`;
    const next = `${prefix}${block}`;

    if (exists) createBackup(configPath);
    writeAtomic(configPath, next);

    return {
      success: true,
      message: `${PRODUCT} crushrc configured with the omnicell-router managed block (${targetUrl}, main: ${ROUTER_PROVIDER_ID}/${main}, ${ids.length} model${ids.length === 1 ? '' : 's'}).${describeBackup(configPath)}`,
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

    let text: string;
    try {
      text = fs.readFileSync(configPath, 'utf8');
    } catch {
      return { success: false, message: `Could not read ${PRODUCT} config at ${configPath}` };
    }

    const { stripped, removed, partial } = stripBlock(text);
    if (partial) {
      return {
        success: false,
        message: `Could not parse ${PRODUCT} config at ${configPath} — a partial omnicell-router managed block is present; fix it manually, then retry.`,
      };
    }

    const restoredNote = restored ? ` Restored ${configPath} from backup.` : '';
    if (!removed) {
      return {
        success: true,
        message: `${PRODUCT} crushrc has no omnicell-router managed block; left untouched (${configPath}).${restoredNote}`,
      };
    }

    if (!hadBackup && stripped.trim() === '') {
      try {
        fs.unlinkSync(configPath);
      } catch {
        /* best effort */
      }
      return {
        success: true,
        message: `${PRODUCT} decoupled from OmniCellRouter: crushrc managed block removed and the empty file deleted (${configPath}).`,
      };
    }

    writeAtomic(configPath, stripped);
    return {
      success: true,
      message: `${PRODUCT} decoupled from OmniCellRouter: crushrc managed block removed (${configPath}).${restoredNote}`,
    };
  }
}
