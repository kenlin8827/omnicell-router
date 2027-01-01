import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import {
  ClientAdapter,
  createBackup,
  describeBackup,
  restoreBackup,
  safeReadJson,
  safeWriteJson,
  defaultGatewayPort,
  OCR_WATERMARK,
} from './base.js';
import { resolveClientModelMeta } from './model-meta.js';
import { ClientHookStatus } from '../types.js';
import { AUTO_CONTEXT_WINDOW } from '../../providers/virtual-meta.js';

const CLAUDE_SLOT_ENV: Record<string, { model: string; name?: string; label: string }> = {
  main: { model: 'ANTHROPIC_MODEL', label: 'main' },
  opus: { model: 'ANTHROPIC_DEFAULT_OPUS_MODEL', name: 'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME', label: 'Opus' },
  sonnet: { model: 'ANTHROPIC_DEFAULT_SONNET_MODEL', name: 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME', label: 'Sonnet' },
  haiku: { model: 'ANTHROPIC_DEFAULT_HAIKU_MODEL', name: 'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME', label: 'Haiku' },
  fable: { model: 'ANTHROPIC_DEFAULT_FABLE_MODEL', name: 'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME', label: 'Fable' },
};

export class ClaudeClientAdapter implements ClientAdapter {
  name = 'claude' as const;
  hookKind = 'config' as const;
  displayName = 'Claude Code';
  /** `claude --version` prints `2.1.325 (Claude Code)` — the banner's first
   *  version token is the CLI's own. */
  versionCmd = ['claude', '--version'];
  /** Claude Code's published releases; the native installer and the npm
   *  package ship the same version numbers. */
  updateSource = { kind: 'npm', package: '@anthropic-ai/claude-code' } as const;

  /** Slot env values a setup leaves untouched but the derived window still reads. */
  async modelMetadataIds(): Promise<string[]> {
    const data = safeReadJson(this.getConfigPath());
    const env = data && typeof data === 'object' && data.env && typeof data.env === 'object'
      ? data.env as Record<string, unknown>
      : undefined;
    if (!env) return [];
    return Object.values(CLAUDE_SLOT_ENV)
      .map(({ model }) => env[model])
      .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
      .map((value) => value.trim());
  }

  getConfigPath(): string {
    const home = os.homedir();
    const candidateSettings = path.join(home, '.claude', 'settings.json');
    const candidateClaudeJson = path.join(home, '.claude.json');

    if (fs.existsSync(candidateSettings)) return candidateSettings;
    if (fs.existsSync(candidateClaudeJson)) return candidateClaudeJson;
    return candidateClaudeJson;
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const exists = fs.existsSync(configPath);
    const backupExists = fs.existsSync(`${configPath}.bak.ocr`);
    let hooked = false;
    let details = 'Official Anthropic direct connection';
    const data = exists ? safeReadJson(configPath) : null;

    if (data) {
      const gwPort = defaultGatewayPort();
      if (
        data[OCR_WATERMARK] ||
        data.env?.ANTHROPIC_BASE_URL?.includes(`127.0.0.1:${gwPort}`) ||
        data.anthropicBaseUrl?.includes(`127.0.0.1:${gwPort}`) ||
        data.baseUrl?.includes(`127.0.0.1:${gwPort}`)
      ) {
        hooked = true;
        details = `Routed to OmniCellRouter gateway (:${gwPort})`;
      }
    } else {
      details = 'No Claude configuration file detected';
    }

    const envVal = (key: string): string | undefined =>
      hooked && data?.env?.[key] ? String(data.env[key]) : undefined;

    return {
      name: this.name,
      displayName: this.displayName,
      configPath,
      exists,
      hooked,
      backupExists,
      details,
      modelSlots: [
        { key: 'main', value: envVal('ANTHROPIC_MODEL'), default: 'plus', description: 'Claude Code startup default — the model every conversation opens with' },
        { key: 'haiku', value: envVal('ANTHROPIC_DEFAULT_HAIKU_MODEL'), default: 'lite', description: 'Haiku role — fast, cheap background work (titles, summaries, lookups)' },
        { key: 'sonnet', value: envVal('ANTHROPIC_DEFAULT_SONNET_MODEL'), default: 'plus', description: 'Sonnet role — the balanced everyday workhorse' },
        { key: 'opus', value: envVal('ANTHROPIC_DEFAULT_OPUS_MODEL'), default: 'pro', description: 'Opus role — the deep-reasoning tier for hard tasks' },
        { key: 'fable', value: envVal('ANTHROPIC_DEFAULT_FABLE_MODEL'), default: 'ultra', description: 'Fable role — the flagship tier for the most demanding work' },
      ],
    };
  }

  async setup(options?: { port?: number; models?: Record<string, string>; apiKey?: string; contextWindow?: number }): Promise<{ success: boolean; message: string }> {
    const configPath = this.getConfigPath();
    const port = options?.port || defaultGatewayPort();
    const targetUrl = `http://127.0.0.1:${port}`;

    let data = safeReadJson(configPath) || {};

    if (fs.existsSync(configPath)) {
      createBackup(configPath);
    }

    if (!data.env || typeof data.env !== 'object') {
      data.env = {};
    }

    // Save previous url if any
    if (data.env.ANTHROPIC_BASE_URL && !data._ocr_previous_base_url) {
      data._ocr_previous_base_url = data.env.ANTHROPIC_BASE_URL;
    }

    // Auth: write a gateway-issued API key, otherwise the client keeps its
    // previous direct-provider token (e.g. Kimi/Anthropic) and gets 401 from
    // the gateway preHandler. Previous value is remembered for teardown restore.
    const apiKey = options?.apiKey?.trim();
    if (apiKey) {
      if (data.env.ANTHROPIC_AUTH_TOKEN && !data._ocr_previous_auth_token) {
        data._ocr_previous_auth_token = data.env.ANTHROPIC_AUTH_TOKEN;
      }
      data.env.ANTHROPIC_AUTH_TOKEN = apiKey;
    }

    data.env.ANTHROPIC_BASE_URL = targetUrl;
    data.anthropicBaseUrl = targetUrl;

    // Model slots — Claude Code's real role mapping mechanism:
    // main → ANTHROPIC_MODEL (startup default); opus/sonnet/haiku/fable →
    // ANTHROPIC_DEFAULT_<ROLE>_MODEL (what /model switching sends).
    // The companion *_NAME vars keep the /model menu showing the stock role
    // label ("Opus") instead of the raw pinned model id.
    // Concrete id → pin via env. 'auto' on main is written verbatim: clearing
    // ANTHROPIC_MODEL hands the startup model to Claude Code's own default
    // (the Opus alias), not to the gateway's auto router. On role slots 'auto'
    // still clears (unsets the role override).
    // Slots absent from the record are left untouched (plain `ocr setup` passes none).
    const pinned: string[] = [];
    let hasAutoSlot = false;
    const slotEnv = CLAUDE_SLOT_ENV;
    for (const [slot, { model, name, label }] of Object.entries(slotEnv)) {
      const v = options?.models?.[slot]?.trim();
      if (v === undefined) continue;
      if (v === 'auto') hasAutoSlot = true;
      if (v && (v !== 'auto' || slot === 'main')) {
        data.env[model] = v;
        if (name) data.env[name] = label;
        pinned.push(`${slot}=${v}`);
      } else {
        hasAutoSlot = true;
        if (data.env[model]) delete data.env[model];
        if (name && data.env[name]) delete data.env[name];
      }
    }

    data[OCR_WATERMARK] = true;

    // Context window hint: the hooked client can't know the real context of
    // dynamically routed models (it would assume Anthropic's native 200K).
    // The explicit dial wins, capped by auto's declared window when an auto
    // slot is configured: a larger dial would tell Claude it can send more
    // than auto guarantees (including a legacy stored 256K default). Without
    // one, derive the fleet compromise from the declared/catalog windows: the
    // SMALLEST window across active slots — an explicit `auto` slot
    // contributes its declared 200K (ADR-0041), so a mix of auto and a 1M pin
    // compacts at 200K, never at the 1M figure.
    const requestedContextWindow = options?.contextWindow;
    const contextWindow = requestedContextWindow && requestedContextWindow > 0
      ? hasAutoSlot
        ? Math.min(Math.floor(requestedContextWindow), AUTO_CONTEXT_WINDOW)
        : Math.floor(requestedContextWindow)
      : undefined;
    if (contextWindow) {
      const cw = String(contextWindow);
      data.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = cw;
      data.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = cw;
    } else {
      const activeIds = [...new Set([
        ...Object.values(slotEnv)
          .map(({ model }) => data.env[model])
          .filter((v): v is string => typeof v === 'string' && v !== ''),
        ...(hasAutoSlot ? ['auto'] : []),
      ])];
      const windows = activeIds.length
        ? Object.values(await resolveClientModelMeta(activeIds))
            .map(m => m.contextWindow)
            .filter((w): w is number => typeof w === 'number' && w > 0)
        : [];
      if (windows.length) {
        const cw = String(Math.min(...windows));
        data.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = cw;
        data.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = cw;
      }
    }

    safeWriteJson(configPath, data);

    // Report which figure the compaction hint carries: the explicit dial, the
    // catalog-derived minimum, or none (nothing pinned / nothing resolved).
    const ctxNote = contextWindow && contextWindow > 0
      ? `, ctx=${contextWindow}`
      : data.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS
        ? `, ctx=${data.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS} (from catalog)`
        : '';
    return {
      success: true,
      message: `Claude configured to route via OCR (${targetUrl}${apiKey ? ', auth token updated' : ''}${ctxNote}${pinned.length ? `, ${pinned.join(', ')}` : ', slots untouched'}).${describeBackup(configPath)}`,
    };
  }

  async teardown(): Promise<{ success: boolean; message: string }> {
    const configPath = this.getConfigPath();

    if (!fs.existsSync(configPath)) {
      return { success: false, message: `Configuration file not found at ${configPath}` };
    }

    if (restoreBackup(configPath)) {
      return {
        success: true,
        message: `Claude configuration restored from backup (${configPath}.bak.ocr)`,
      };
    }

    const data = safeReadJson(configPath);
    if (!data) {
      return { success: false, message: `Could not parse Claude config at ${configPath}` };
    }

    if (data._ocr_previous_base_url) {
      if (data.env) data.env.ANTHROPIC_BASE_URL = data._ocr_previous_base_url;
      data.anthropicBaseUrl = data._ocr_previous_base_url;
      delete data._ocr_previous_base_url;
    } else {
      if (data.env?.ANTHROPIC_BASE_URL) delete data.env.ANTHROPIC_BASE_URL;
      if (data.anthropicBaseUrl) delete data.anthropicBaseUrl;
    }

    if (data._ocr_previous_auth_token) {
      if (data.env) data.env.ANTHROPIC_AUTH_TOKEN = data._ocr_previous_auth_token;
      delete data._ocr_previous_auth_token;
    }

    if (data[OCR_WATERMARK]) {
      delete data[OCR_WATERMARK];
    }
    // Surgical path (backup missing): clear the slot envs we may have written.
    // The primary teardown path is backup restore above, which brings back the
    // user's original file verbatim (including their own model envs).
    for (const envKey of [
      'ANTHROPIC_MODEL',
      'ANTHROPIC_SMALL_FAST_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
      'ANTHROPIC_DEFAULT_FABLE_MODEL',
      'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
      'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
      'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
    ]) {
      if (data.env?.[envKey]) delete data.env[envKey];
    }

    safeWriteJson(configPath, data);

    return {
      success: true,
      message: 'Claude configuration decoupled from OCR. Direct Anthropic routing restored.',
    };
  }
}
