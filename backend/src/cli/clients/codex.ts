import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import TOML from '@iarna/toml';
import {
  ClientAdapter,
  createBackup,
  describeBackup,
  restoreBackup,
  defaultGatewayPort,
} from './base.js';
import {
  composeHookModelIds,
  hasGatewayModelRegistry,
  resolveClientModelMeta,
  routableModelIds,
  type ClientModelMeta,
} from './model-meta.js';
import { renameWithRetry } from '../../utils/atomic-write.js';
import { ClientHookStatus, VIRTUAL_AUTO_IDS } from '../types.js';

/** One Codex-native catalog row (stock OpenAI entry or synthetic OCR id). */
export type CodexStockModel = Record<string, unknown> & { slug: string };

/**
 * What a stock-catalog load produced. `error` names WHY the list is empty, so
 * setup can tell "the loader could not run" from "nothing was routable" — an
 * empty list alone cannot say which.
 */
export interface CodexStockCatalogFailure {
  models: CodexStockModel[];
  error: string;
}

/**
 * Injectable stock-catalog loader — CI must not require a live `codex` binary.
 * A plain array is accepted (a fixture has nothing to report); the default
 * loader returns a failure object when it cannot answer.
 */
export type CodexStockCatalogLoader = () =>
  | CodexStockModel[]
  | CodexStockCatalogFailure
  | Promise<CodexStockModel[] | CodexStockCatalogFailure>;

const STOCK_TIMEOUT_MS = 15_000;
const STOCK_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Run `codex debug models` and collect its stdout. ASYNC on purpose: the hook
 * runs inside the gateway's own process (a console route), so a synchronous
 * child would stall every in-flight proxied request and stream for up to the
 * timeout.
 *
 * argv MUST stay literal: with `shell: true` Node does not quote arguments, so
 * a dynamic value here would be a command-injection vector.
 */
function runCodexDebugModels(codexHome: string): Promise<{ status: number | null; stdout: string; error?: string }> {
  return new Promise((resolve) => {
    const child = spawn('codex', ['debug', 'models'], {
      env: { ...process.env, CODEX_HOME: codexHome },
      windowsHide: true,
      // Windows npm/postinstall shims are .cmd files a bare spawn cannot see.
      ...(process.platform === 'win32' ? { shell: true } : {}),
    });
    let stdout = '';
    let settled = false;
    const finish = (result: { status: number | null; stdout: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const killTree = () => {
      if (process.platform === 'win32' && child.pid) {
        try {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.on('error', () => {
            try { child.kill(); } catch { /* ignore */ }
          });
          return;
        } catch {
          // fall through to direct kill
        }
      }
      try { child.kill(); } catch { /* ignore */ }
    };
    const timer = setTimeout(() => {
      child.stdout?.destroy();
      killTree();
      finish({ status: null, stdout, error: `codex debug models timed out after ${STOCK_TIMEOUT_MS} ms` });
    }, STOCK_TIMEOUT_MS);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (settled) return;
      stdout += chunk;
      if (stdout.length > STOCK_MAX_BYTES) {
        child.stdout?.destroy();
        killTree();
        finish({ status: null, stdout, error: `codex debug models wrote more than ${STOCK_MAX_BYTES} bytes` });
      }
    });
    child.stderr?.resume(); // drained so the child never blocks on a full pipe
    child.on('error', (err) => finish({ status: null, stdout, error: err.message }));
    child.on('close', (code) => finish({ status: code, stdout }));
  });
}

/**
 * Default loader: `codex debug models` in a throwaway CODEX_HOME with only
 * the built-in openai provider. The operator's hooked ~/.codex/config.toml
 * would otherwise answer with the OCR picker catalog instead of the vendor's
 * models. A failure is REPORTED (never swallowed) and yields an empty list, so
 * setup still writes the OCR block (stock is best-effort).
 */
export async function loadCodexStockCatalog(): Promise<CodexStockModel[] | CodexStockCatalogFailure> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-codex-stock-'));
  try {
    fs.writeFileSync(path.join(tmp, 'config.toml'), 'model_provider = "openai"\n');
    const res = await runCodexDebugModels(tmp);
    if (res.error) return { models: [], error: res.error };
    if (res.status !== 0) return { models: [], error: `codex debug models exited with code ${res.status}` };
    // A warning line may precede the JSON document on stdout — check line
    // starts only (capped) instead of slicing at every `{` inside the JSON.
    let attempts = 0;
    const maxAttempts = 64;
    let pos = 0;
    while (pos < res.stdout.length && attempts < maxAttempts) {
      let lineEnd = res.stdout.indexOf('\n', pos);
      if (lineEnd === -1) lineEnd = res.stdout.length;
      const lineStart = pos;
      pos = lineEnd + 1;
      const firstChar = res.stdout.slice(lineStart, lineEnd).trimStart()[0];
      if (firstChar !== '{') continue;
      attempts++;
      try {
        const parsed = JSON.parse(res.stdout.slice(lineStart)) as { models?: CodexStockModel[] };
        if (Array.isArray(parsed.models)) {
          return parsed.models.filter((m) => m && typeof m.slug === 'string' && m.slug);
        }
        return { models: [], error: 'codex debug models printed no models array' };
      } catch {
        // not the document start — keep looking
      }
    }
    return { models: [], error: 'codex debug models printed no JSON document' };
  } catch (err) {
    return { models: [], error: (err as Error).message };
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * Hook target: OpenAI Codex CLI and ChatGPT Desktop — both read
 * `~/.codex/config.toml`. One write shape for both, matching the app's own
 * "gateway or custom provider" BYOK entry:
 *
 * - `model_provider = "omnicell-router"`
 * - `[model_providers.omnicell-router]` with `base_url` at the gateway,
 *   `wire_api = "responses"`, and the gateway key as `experimental_bearer_token`
 * - `model_catalog_json` = one picker catalog: the selected OCR ids first,
 *   then official rows the gateway can route (Codex's picker has one provider
 *   and one catalog, so coexistence goes through the gateway)
 * - `model` = the selected main picker id, so the hooked provider starts on
 *   a row the picker catalog carries (an unrelated slug left there fails with
 *   `modelNotFound`)
 * - `model_reasoning_effort` is NEVER written: the operator's effort stays
 *   untouched
 * - `auth.json` is never touched: the ChatGPT login survives the hook
 *
 * Older hooks rewrote the built-in openai provider (`openai_base_url`) and
 * clobbered `auth.json` (deleting ChatGPT `tokens`). Setup/teardown migrate
 * those back: the previous openai base URL is restored and the
 * `auth.json.bak.ocr` snapshot (when present) is put back in place.
 * TOML has no comment-preserving rewrite; the pre-write backup is the safety net.
 */
export class CodexClientAdapter implements ClientAdapter {
  name = 'codex' as const;
  hookKind = 'config' as const;
  /** One hook covers Codex CLI and ChatGPT Desktop (shared ~/.codex). */
  displayName = 'Codex / ChatGPT';
  shortName = 'Codex / ChatGPT';
  /** `codex --version` prints `codex-cli 0.166.0` on stdout (its arg0
   *  cleanup warning goes to stderr, so the banner's first token is the CLI's). */
  versionCmd = ['codex', '--version'];
  /** The Codex CLI's published releases. */
  updateSource = { kind: 'npm', package: '@openai/codex' } as const;

  /** Override in tests to supply a fixture stock catalog. */
  stockCatalogLoader: CodexStockCatalogLoader = loadCodexStockCatalog;

  private static readonly PROVIDER_ID = 'omnicell-router';
  private static readonly PROVIDER_NAME = 'OmniCellRouter';
  private static readonly PROFILE_PREFIX = 'ocr-';
  private static readonly CATALOG_FILE = 'omnicell-router-models.json';
  /** Previous Desktop-only catalog name — cleared on setup/teardown. */
  private static readonly LEGACY_DESKTOP_CATALOG = 'chatgpt-ocr-models.json';
  private static readonly CATALOG_INSTRUCTIONS =
    'You are a coding agent running in the Codex CLI, a terminal-based coding assistant. You help the user with software engineering tasks.';

  getConfigPath(): string {
    return path.join(os.homedir(), '.codex', 'config.toml');
  }

  /** Routable stock slugs `writeCatalog` appends beyond the selected OCR ids. */
  async modelMetadataIds(): Promise<string[]> {
    if (!hasGatewayModelRegistry()) return [];
    try {
      const loaded = await this.stockCatalogLoader();
      const stock = Array.isArray(loaded) ? loaded : loaded.models;
      const slugs = new Set<string>();
      for (const row of stock) {
        const slug = typeof row?.slug === 'string' ? row.slug.trim() : '';
        if (!slug || slugs.has(slug)) continue;
        if (row.visibility != null && row.visibility !== 'list') continue;
        slugs.add(slug);
      }
      return [...routableModelIds([...slugs])];
    } catch {
      return [];
    }
  }

  private authPath(): string {
    return path.join(path.dirname(this.getConfigPath()), 'auth.json');
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const configDir = path.dirname(configPath);
    const exists = fs.existsSync(configPath);
    const backupExists = fs.existsSync(`${configPath}.bak.ocr`);
    let hooked = false;
    let details = 'Direct OpenAI / ChatGPT connection';
    let mainValue: string | undefined;
    let extras: string[] | undefined;

    if (exists) {
      const data = this.readToml(configPath);
      if (data) {
        const gwPort = defaultGatewayPort();
        const hook = this.detectHook(data, configDir, gwPort);
        if (hook) {
          hooked = true;
          details = hook === 'provider'
            ? `Routed to OmniCellRouter gateway (:${gwPort}/v1 via model_providers.${CodexClientAdapter.PROVIDER_ID})`
            : `Routed to OmniCellRouter gateway (:${gwPort}/v1 via legacy openai_base_url — re-apply to move to the BYOK provider)`;
          mainValue = typeof data.model === 'string' ? data.model : undefined;
          // Profiles are rewritten on setup as [...virtuals, ...extras] (the
          // main pick is never a profile); virtual ids are stripped below so
          // the console sees the concrete extras only, and the active config
          // model is excluded because setup pins it to the main pick.
          extras = [
            ...new Set(
              this.listManagedProfiles(configDir)
                .map((p) => p.model)
                .filter((id) => id && id !== mainValue && !VIRTUAL_AUTO_IDS.has(id)),
            ),
          ];
        }
      } else {
        details = 'Config exists but could not be parsed as TOML — fix it manually, then re-apply';
      }
    } else {
      details = 'No Codex config file detected';
    }

    return {
      name: this.name,
      displayName: this.displayName,
      configPath,
      exists,
      hooked,
      backupExists,
      details,
      modelSlots: [{ key: 'main', value: hooked ? mainValue : undefined, default: 'auto' }],
      extraModels: extras,
    };
  }

  async setup(options?: {
    port?: number;
    models?: Record<string, string>;
    apiKey?: string;
    extraModels?: string[];
    virtualModels?: string[];
  }): Promise<{ success: boolean; message: string }> {
    const configPath = this.getConfigPath();
    const configDir = path.dirname(configPath);
    const port = options?.port || defaultGatewayPort();
    const targetUrl = `http://127.0.0.1:${port}/v1`;
    const apiKey = options?.apiKey?.trim();
    if (!apiKey) {
      return {
        success: false,
        message:
          'Codex takeover requires a gateway API key (stored as experimental_bearer_token on the OCR provider entry)',
      };
    }

    let data: TOML.JsonMap = {};
    if (fs.existsSync(configPath)) {
      const parsed = this.readToml(configPath);
      if (parsed === null) {
        return { success: false, message: `Could not parse TOML at ${configPath}; refusing to overwrite` };
      }
      data = parsed;
      createBackup(configPath);
    }

    // Shared composition: main leads, the (scoped) tier block follows, extras
    // close the list — tier chips migrate out of the block, never lost.
    const { main, virtuals, extras, ids } = composeHookModelIds(options?.models?.main, options);

    // A previous built-in-provider hook clobbered auth.json (deleted ChatGPT
    // tokens) — put the pre-hook snapshot back; the BYOK provider leaves
    // auth.json alone from here on.
    const authRestored = this.restoreAuthBackup();
    this.clearLegacyDesktopArtifacts(configDir);
    this.restoreBuiltinBaseUrl(data);

    data.model_provider = CodexClientAdapter.PROVIDER_ID;
    // Pin the main pick: an unrelated slug left in `model` while this
    // provider is active fails with `modelNotFound` (the official backend
    // does not know OCR ids, and the picker catalog lists this one first).
    // `model_reasoning_effort` stays untouched — setup never picks an effort.
    data.model = main;
    delete data.profile;
    if (data.profiles) delete data.profiles;

    const { path: catalogPath, count: catalogCount, ocrCount, officialCount, stockError, stockConsulted } = await this.writeCatalog(configDir, ids);
    data.model_catalog_json = catalogPath.replace(/\\/g, '/');

    const providers =
      data.model_providers && typeof data.model_providers === 'object'
        ? (data.model_providers as TOML.JsonMap)
        : {};
    providers[CodexClientAdapter.PROVIDER_ID] = {
      name: CodexClientAdapter.PROVIDER_NAME,
      base_url: targetUrl,
      wire_api: 'responses',
      experimental_bearer_token: apiKey,
    };
    data.model_providers = providers;

    this.writeToml(configPath, data);
    this.rewriteManagedProfiles(configDir, [...virtuals, ...extras]);

    return {
      success: true,
      message: `Codex configured to route via OCR (${targetUrl}, model_providers.${CodexClientAdapter.PROVIDER_ID}, wire_api=responses, ${catalogCount} picker entr${catalogCount === 1 ? 'y' : 'ies'}${officialCount > 0 ? ` — ${ocrCount} OCR + ${officialCount} official` : ''}, model: ${main}; ChatGPT login untouched${authRestored ? ', auth.json restored from pre-hook backup' : ''}). Fully quit and relaunch Codex CLI / ChatGPT Desktop so the picker reloads.${stockConsulted && officialCount === 0 ? (stockError
        ? ` The official model list could not be read (${stockError}) — fix that and re-apply so they join the picker.`
        : ' No official models were routable — connect the Codex CLI provider and pull its models, then re-apply so they join the picker.') : ''}${describeBackup(configPath)}`,
    };
  }

  async teardown(): Promise<{ success: boolean; message: string }> {
    const configPath = this.getConfigPath();
    const configDir = path.dirname(configPath);
    const authPath = this.authPath();

    if (
      !fs.existsSync(configPath) &&
      this.listManagedProfiles(configDir).length === 0 &&
      !fs.existsSync(this.catalogPath(configDir)) &&
      !fs.existsSync(path.join(configDir, CodexClientAdapter.LEGACY_DESKTOP_CATALOG)) &&
      !fs.existsSync(`${authPath}.bak.ocr`)
    ) {
      return { success: false, message: `Configuration file not found at ${configPath}` };
    }

    const restored = fs.existsSync(configPath) ? restoreBackup(configPath) : false;
    if (fs.existsSync(configPath)) {
      const data = this.readToml(configPath);
      if (data === null) {
        return { success: false, message: `Could not parse Codex config at ${configPath}` };
      }
      this.strip(data, configDir);
      this.writeToml(configPath, data);
    }
    this.clearManagedProfiles(configDir);
    this.clearCatalog(configDir);
    this.clearLegacyDesktopCatalog(configDir);
    const authRestored = this.restoreAuthBackup();

    return {
      success: true,
      message: restored
        ? `Codex configuration restored from backup (${configPath}.bak.ocr)${authRestored ? '; auth.json restored' : ''}`
        : `Codex configuration decoupled from OCR.${authRestored ? ' auth.json restored.' : ''}`,
    };
  }

  private ourProvider(data: TOML.JsonMap): { base_url?: unknown } | undefined {
    const providers = data.model_providers as TOML.JsonMap | undefined;
    const entry = providers?.[CodexClientAdapter.PROVIDER_ID];
    return entry && typeof entry === 'object' ? (entry as { base_url?: unknown }) : undefined;
  }

  private detectHook(data: TOML.JsonMap, configDir: string, gwPort: number): 'provider' | 'legacy' | null {
    const provider = this.ourProvider(data);
    const providerBase = typeof provider?.base_url === 'string' ? provider.base_url : '';
    if (data.model_provider === CodexClientAdapter.PROVIDER_ID && providerBase.includes(`127.0.0.1:${gwPort}`)) {
      return 'provider';
    }
    // Legacy built-in-openai override from the pre-BYOK hook: still reported as
    // hooked until the operator re-applies setup.
    const base = typeof data.openai_base_url === 'string' ? data.openai_base_url : '';
    const viaBuiltinBase =
      base.includes(`127.0.0.1:${gwPort}`) &&
      (data.model_provider === 'openai' || data.model_provider == null);
    const catalogPinned = this.isOurCatalogPath(data.model_catalog_json, configDir);
    if (data.model_provider === CodexClientAdapter.PROVIDER_ID || providerBase.includes(`127.0.0.1:${gwPort}`) || viaBuiltinBase || catalogPinned) {
      return 'legacy';
    }
    return null;
  }

  private strip(data: TOML.JsonMap, configDir: string): void {
    const providers = data.model_providers as TOML.JsonMap | undefined;
    if (providers?.[CodexClientAdapter.PROVIDER_ID]) {
      delete providers[CodexClientAdapter.PROVIDER_ID];
      if (Object.keys(providers).length === 0) delete data.model_providers;
    }
    if (data.model_provider === CodexClientAdapter.PROVIDER_ID) {
      data.model_provider = 'openai';
    }
    this.restoreBuiltinBaseUrl(data);
    if (this.isOurCatalogPath(data.model_catalog_json, configDir)) {
      delete data.model_catalog_json;
    }
    const legacyCat = path.join(configDir, CodexClientAdapter.LEGACY_DESKTOP_CATALOG);
    if (typeof data.model_catalog_json === 'string') {
      const norm = (p: string) => path.normalize(p.replace(/\//g, path.sep)).toLowerCase();
      if (norm(data.model_catalog_json) === norm(legacyCat)) delete data.model_catalog_json;
    }
  }

  /** Undo a legacy hook's `openai_base_url` override (restore the saved pre-hook URL, or drop a loopback one). */
  private restoreBuiltinBaseUrl(data: TOML.JsonMap): void {
    const previous = data._ocr_previous_openai_base_url;
    if (typeof previous === 'string' && previous) {
      data.openai_base_url = previous;
    } else if (typeof data.openai_base_url === 'string' && data.openai_base_url.includes('127.0.0.1:')) {
      delete data.openai_base_url;
    }
    delete data._ocr_previous_openai_base_url;
  }

  private clearLegacyDesktopArtifacts(configDir: string): void {
    this.clearLegacyDesktopCatalog(configDir);
    // Drop leftover helper profiles from the old Desktop-only prefix.
    if (fs.existsSync(configDir)) {
      let names: string[];
      try {
        names = fs.readdirSync(configDir);
      } catch {
        names = [];
      }
      for (const name of names) {
        if (!name.startsWith('chatgpt-') || !name.endsWith('.config.toml')) continue;
        try {
          fs.unlinkSync(path.join(configDir, name));
        } catch {
          /* ignore */
        }
      }
    }
  }

  /**
   * Picker catalog for the OCR provider. Codex's picker has ONE provider and
   * ONE catalog (a row carries no provider), so selected ids and official
   * models coexist by routing both through the gateway: the selected ids
   * first (cloned stock template when the id is official, else a synthetic
   * row), then every stock OpenAI row the live gateway can route. Stock rows
   * are consulted only when the gateway registry is live (the console runs
   * setup in-process); an unroutable slug would silently fall through to
   * auto, so it is withheld instead of listed.
   */
  private async writeCatalog(
    configDir: string,
    ocrIds: string[],
  ): Promise<{ path: string; count: number; ocrCount: number; officialCount: number; stockConsulted: boolean; stockError?: string }> {
    fs.mkdirSync(configDir, { recursive: true });
    const filePath = this.catalogPath(configDir);
    const stockConsulted = hasGatewayModelRegistry();
    let stockError: string | undefined;
    const loaded = stockConsulted ? await this.stockCatalogLoader() : [];
    const stock = Array.isArray(loaded) ? loaded : (stockError = loaded.error, loaded.models);
    const stockBySlug = new Map<string, CodexStockModel>();
    for (const row of stock) {
      const slug = typeof row?.slug === 'string' ? row.slug.trim() : '';
      if (!slug || stockBySlug.has(slug)) continue;
      if (row.visibility != null && row.visibility !== 'list') continue;
      stockBySlug.set(slug, row);
    }
    const ocrSet = new Set(ocrIds.filter(Boolean));
    const remaining = [...stockBySlug.keys()].filter((slug) => !ocrSet.has(slug));
    const routable = routableModelIds(remaining);
    // Live catalog truth per id (context window, modalities, effort ladder) for
    // both OCR rows and appended routable official rows; unresolved ids keep
    // the stock 256K shape.
    const meta = await resolveClientModelMeta([...new Set([...ocrIds, ...routable])]);
    const models: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let priority = 0;
    let ocrCount = 0;

    for (const slug of ocrIds) {
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      const template = stockBySlug.get(slug);
      if (template) {
        models.push(this.overlayLiveMeta({
          ...template,
          priority: priority++,
          visibility: 'list',
          hidden: false,
          supported_in_api: true,
        }, meta[slug]));
      } else {
        models.push(this.syntheticCatalogEntry(slug, priority++, meta[slug]));
      }
      ocrCount++;
    }

    let officialCount = 0;
    for (const slug of remaining) {
      if (!routable.has(slug)) continue;
      seen.add(slug);
      models.push(this.overlayLiveMeta({
        ...stockBySlug.get(slug)!,
        priority: priority++,
        visibility: 'list',
        hidden: false,
        supported_in_api: true,
      }, meta[slug]));
      officialCount++;
    }

    const tmp = `${filePath}.tmp.ocr`;
    fs.writeFileSync(tmp, JSON.stringify({ models }, null, 2));
    renameWithRetry(tmp, filePath);
    this.clearLegacyDesktopCatalog(configDir);
    return {
      path: filePath,
      count: models.length,
      ocrCount,
      officialCount,
      stockConsulted,
      ...(stockError ? { stockError } : {}),
    };
  }

  /**
   * A cloned stock row keeps the vendor's own shape, but the facts the LIVE
   * gateway knows win: an advertised context window the gateway would refuse,
   * an image modality the model cannot take, or a thinking level the router
   * would downgrade is a lie the picker tells the operator. Fields the gateway
   * says nothing about stay exactly as the vendor declared them.
   */
  private overlayLiveMeta(row: Record<string, unknown>, m?: ClientModelMeta): Record<string, unknown> {
    if (!m) return row;
    const out = { ...row };
    if (m.contextWindow) {
      out.context_window = m.contextWindow;
      out.max_context_window = m.contextWindow;
    }
    if (m.imageInput !== undefined) {
      out.input_modalities = m.imageInput ? ['text', 'image'] : ['text'];
    } else if (Array.isArray(m.input)) {
      out.input_modalities = m.input.includes('image') ? ['text', 'image'] : ['text'];
    }
    if (m.reasoning === false) {
      out.supported_reasoning_levels = [];
      out.supports_reasoning_summaries = false;
      out.default_reasoning_level = null;
    } else if (m.thinkingLevelMap && Array.isArray(row.supported_reasoning_levels)) {
      const filtered = (row.supported_reasoning_levels as Array<{ effort?: unknown }>)
        .filter((level) => typeof level?.effort === 'string' && m.thinkingLevelMap![level.effort] != null);
      out.supported_reasoning_levels = filtered;
      if (typeof out.default_reasoning_level === 'string') {
        const stillSupported = filtered.some((level) => level.effort === out.default_reasoning_level);
        if (!stillSupported) {
          out.default_reasoning_level = typeof filtered[0]?.effort === 'string' ? filtered[0].effort : null;
        }
      }
    }
    return out;
  }

  private syntheticCatalogEntry(
    slug: string,
    priority: number,
    m?: ClientModelMeta,
  ): Record<string, unknown> {
    // The static shape below is the legacy/unresolved claim (no registry was
    // live when the hook ran). When the id DOES resolve, every capability
    // fact comes from the catalog: per-model window, real modality claim
    // (a text-only model must not advertise image), and the effort rungs the
    // model actually takes (same filter rule as kimi's support_efforts).
    const window = m?.contextWindow ?? 262_144;
    // A live catalog row declares its modality; a virtual alias resolved from
    // the static declaration carries only its window and keeps the legacy
    // permissive image claim.
    const image = m
      ? m.imageInput !== undefined
        ? m.imageInput
        : Array.isArray(m.input)
          ? m.input.includes('image')
          : !hasGatewayModelRegistry() && VIRTUAL_AUTO_IDS.has(slug)
      : true;
    const CODEX_EFFORTS = ['low', 'medium', 'high'] as const;
    const reasoning = m ? !!m.reasoning : true;
    return {
      slug,
      display_name: slug,
      description: `OmniCellRouter: ${slug}`,
      supported_reasoning_levels: reasoning
        ? CODEX_EFFORTS.filter(lvl => !m?.thinkingLevelMap || m.thinkingLevelMap[lvl] != null).map(effort => ({
            effort,
            description: effort === 'low'
              ? 'Fast responses with lighter reasoning'
              : effort === 'medium'
                ? 'Balances speed and reasoning depth'
                : 'Greater reasoning depth for complex problems',
          }))
        : [],
      shell_type: 'shell_command',
      visibility: 'list',
      hidden: false,
      supported_in_api: true,
      priority,
      availability_nux: null,
      upgrade: null,
      base_instructions: CodexClientAdapter.CATALOG_INSTRUCTIONS,
      supports_reasoning_summaries: reasoning,
      support_verbosity: false,
      default_verbosity: null,
      apply_patch_tool_type: 'freeform',
      truncation_policy: { mode: 'bytes', limit: 10_000 },
      supports_parallel_tool_calls: true,
      experimental_supported_tools: [],
      context_window: window,
      max_context_window: window,
      // Compaction boundary (ADR-0050 §5, measured): the binary compacts at
      // this percent of `context_window`, and its own stock rows declare 95.
      // A synthetic row carries a window WE reported (a catalog
      // `contextWindow`, else 262,144), so an overflow is a hard 400 in the
      // middle of a session while early compaction costs one summary — 80
      // buys the room. Deliberately NOT paired with
      // `auto_compact_token_limit`: it declares the same boundary a second
      // time, and a percentage scales with whatever window the row carries.
      effective_context_window_percent: 80,
      input_modalities: image ? ['text', 'image'] : ['text'],
    };
  }

  /** Restore the pre-hook auth.json snapshot left by the legacy built-in-provider hook. */
  private restoreAuthBackup(): boolean {
    const authPath = this.authPath();
    const backupPath = `${authPath}.bak.ocr`;
    if (!fs.existsSync(backupPath)) return false;
    try {
      fs.copyFileSync(backupPath, authPath);
      fs.unlinkSync(backupPath);
      return true;
    } catch {
      return false;
    }
  }

  private rewriteManagedProfiles(configDir: string, modelIds: string[]): void {
    this.clearManagedProfiles(configDir);
    if (modelIds.length === 0) return;
    fs.mkdirSync(configDir, { recursive: true });
    const used = new Set<string>();
    for (const modelId of modelIds) {
      const stem = this.uniqueProfileStem(modelId, used);
      used.add(stem);
      const filePath = path.join(configDir, `${stem}.config.toml`);
      const body: TOML.JsonMap = {
        model: modelId,
        model_provider: CodexClientAdapter.PROVIDER_ID,
      };
      const tmp = `${filePath}.tmp.ocr`;
      fs.writeFileSync(tmp, TOML.stringify(body));
      renameWithRetry(tmp, filePath);
    }
  }

  private clearManagedProfiles(configDir: string): void {
    for (const entry of this.listManagedProfiles(configDir)) {
      try {
        fs.unlinkSync(entry.filePath);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Profiles this adapter owns: `ocr-*.config.toml` whose body points at the
   * OCR provider (or the legacy built-in `openai` provider).
   */
  private listManagedProfiles(configDir: string): Array<{ filePath: string; model: string }> {
    if (!fs.existsSync(configDir)) return [];
    let names: string[];
    try {
      names = fs.readdirSync(configDir);
    } catch {
      return [];
    }
    const out: Array<{ filePath: string; model: string }> = [];
    for (const name of names) {
      if (!name.startsWith(CodexClientAdapter.PROFILE_PREFIX) || !name.endsWith('.config.toml')) continue;
      const filePath = path.join(configDir, name);
      const data = this.readToml(filePath);
      if (!data) continue;
      if (
        data.model_provider !== CodexClientAdapter.PROVIDER_ID &&
        data.model_provider !== 'openai'
      ) {
        continue;
      }
      if (typeof data.model !== 'string' || !data.model) continue;
      out.push({ filePath, model: data.model });
    }
    return out;
  }

  private uniqueProfileStem(modelId: string, used: Set<string>): string {
    const safe = modelId.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'model';
    let stem = `${CodexClientAdapter.PROFILE_PREFIX}${safe}`;
    if (!used.has(stem)) return stem;
    let n = 2;
    while (used.has(`${stem}-${n}`)) n += 1;
    return `${stem}-${n}`;
  }

  private clearCatalog(configDir: string): void {
    try {
      const p = this.catalogPath(configDir);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      /* ignore */
    }
  }

  private clearLegacyDesktopCatalog(configDir: string): void {
    try {
      const p = path.join(configDir, CodexClientAdapter.LEGACY_DESKTOP_CATALOG);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      /* ignore */
    }
  }

  private catalogPath(configDir: string): string {
    return path.join(configDir, CodexClientAdapter.CATALOG_FILE);
  }

  private isOurCatalogPath(value: unknown, configDir: string): boolean {
    if (typeof value !== 'string' || !value) return false;
    const norm = (p: string) => path.normalize(p.replace(/\//g, path.sep)).toLowerCase();
    return norm(value) === norm(this.catalogPath(configDir));
  }

  private readToml(configPath: string): TOML.JsonMap | null {
    try {
      return TOML.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      return null;
    }
  }

  private writeToml(configPath: string, data: TOML.JsonMap): void {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const tmp = `${configPath}.tmp.ocr`;
    fs.writeFileSync(tmp, TOML.stringify(data));
    renameWithRetry(tmp, configPath);
  }
}
