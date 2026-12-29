import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyEdits,
  modify,
  parse,
  type JSONPath,
  type ParseError,
} from 'jsonc-parser';
import { renameWithRetry } from '../utils/atomic-write.js';
import { readProviderDefsFile, writeProviderDefs } from './provider-defs.js';
import { providerLogoApiPath } from './provider-logos.js';
import { currentPackageFor } from './provider-package.js';
import { normalizeProtocols, primaryProtocol, DEFAULT_PROTOCOL } from '../providers/protocols-field.js';
import { resolveDefaultPaths, resolveOpencodeConfigPath, type CredentialPaths } from './credentials/paths.js';

/**
 * OpenCode-adjacent configuration management.
 *
 * Responsibilities:
 *  - Provider definitions  -> the OCR provider-defs file (<ocrHome>/providers.json,
 *    provider-defs.ts) — the single def truth. opencode.jsonc is a sync-client
 *    materialization target, never read or written here as truth; the one-shot
 *    port from jsonc lives in provider-defs.ts.
 *  - Credentials           -> OUT of this module entirely. The bound CredentialStore
 *    owns every credential write; the legacy auth.json snapshot is read ONLY by the
 *    credentials layer (one-shot import / v1 sync client) and feeds no view here.
 *
 * Hard rules:
 *  - The remaining JSONC writes here (patchJsonc) serve CLIENT integration surfaces
 *    (the opencode CLI hook), text-level via jsonc-parser (parse -> modify -> applyEdits)
 *    so user comments and formatting survive.
 *  - All writes are read-modify-write with atomic rename (temp file + rename).
 *  - Secrets are never returned unmasked from list/read APIs.
 */

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

export function getOpenCodeConfigDir(): string {
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'opencode');
}

export function getOpenCodeConfigPath(): string {
  // Delegates to the ONE candidate resolver (credentials/paths.ts) — the defs
  // materializer and the one-shot provider import resolve through the same function,
  // so a write can never target a different file than the read did.
  return resolveOpencodeConfigPath(resolveDefaultPaths());
}

// ---------------------------------------------------------------------------
// JSONC primitives (comment-preserving)
// ---------------------------------------------------------------------------

/** Parse a JSONC file tolerantly; returns undefined when missing or unparsable. */
export function readJsonc(filePath: string): any {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const errors: ParseError[] = [];
    const parsed = parse(raw, errors, { allowTrailingComma: true });
    if (errors.length > 0 || parsed === undefined) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function atomicWrite(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    renameWithRetry(tmpPath, filePath);
  } catch (e) {
    try {
      fs.unlinkSync(tmpPath);
    } catch { }
    throw e;
  }
}

function backupOnce(filePath: string, suffix: string): void {
  if (!fs.existsSync(filePath)) return;
  const backupPath = `${filePath}${suffix}`;
  if (!fs.existsSync(backupPath)) {
    try {
      fs.copyFileSync(filePath, backupPath);
    } catch {
      // best effort
    }
  }
}

/**
 * Patch a single location inside a JSONC file with a text-level edit.
 * Passing `undefined` as value removes the property (JSONPath must point at a property).
 * Preserves all comments and unrelated formatting.
 */
export function patchJsonc(
  filePath: string,
  jsonPath: JSONPath,
  value: any,
  opts: { backupSuffix?: string } = {}
): void {
  const raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';

  let edits;
  try {
    edits = modify(raw, jsonPath, value, {
      formattingOptions: { tabSize: 2, insertSpaces: true },
    });
  } catch {
    throw new Error(`Unable to compute JSONC edit for ${filePath} at ${jsonPath.join('.')}`);
  }

  const edited = applyEdits(raw, edits);
  if (edited === raw) return; // nothing changed

  if (opts.backupSuffix) backupOnce(filePath, opts.backupSuffix);
  atomicWrite(filePath, edited);
}

// ---------------------------------------------------------------------------
// Shared masking / env-template helpers (management-safe views + def readers)
// ---------------------------------------------------------------------------

/** Never expose a full secret through management APIs. */
export function maskSecret(secret?: string): string {
  if (!secret) return '';
  if (secret.length <= 10) return `${secret.slice(0, 2)}••••`;
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}

/** Expand OpenCode-style `{env:VAR}` templates against the current environment. */
export function expandEnvTemplate(value?: string): string {
  if (!value) return '';
  return value.replace(/\{env:([A-Za-z0-9_]+)\}/g, (_m, name) => process.env[name] ?? '');
}

// ---------------------------------------------------------------------------
// Provider definitions (the OCR provider-defs file — `providers` map)
// ---------------------------------------------------------------------------

export const ROUTER_PROVIDER_ID = 'omnicell-router';
const DEFAULT_PROTOCOLS: string[] = [DEFAULT_PROTOCOL];

/**
 * OCR provider defs have ONE shape and ONE home — `protocols`/`settings`/
 * `headers`/`env`/`canonical`/`body` in the defs file's `providers` map
 * (ADR-0010). The opencode client's `package` spelling is materialize-only.
 */

export interface ProviderDefInput {
  id: string;
  name?: string;
  /** Ordered outbound protocol set. */
  protocols?: string[];
  baseURL?: string;
  /**
   * Credential slot of the def write. A FULL `{env:VAR}` value becomes
   * `env:["VAR"]` (an environment reference — no secret material in the
   * file). A LITERAL key is REFUSED: the inline mode is abolished
   * (ADR-0006 amendment), the bound credential store is the only home
   * of key material. A literal already resident in the file rides the
   * `options` passthrough and is carried verbatim (never lost, never
   * newly written).
   */
  apiKey?: string;
  headers?: Record<string, string>;
  /** Passthrough merged into `settings` (apiKey/headers extracted to their v2 slots first). */
  options?: Record<string, any>;
  models?: Record<string, any>;
  /** Env-var NAMES the runtime reads as credentials (no secret material). */
  env?: string[];
  /** Built-in provider id whose catalog this def inherits. */
  canonical?: string;
  /** Provider-level request-body defaults. */
  body?: Record<string, any>;
}

export interface OpenCodeProviderView {
  id: string;
  name?: string;
  protocols?: string[];
  baseURL?: string;
  models: string[];
  /** Per-provider auto-pull whitelist (catalog.autoPullPatterns) — shown/prefilled by the console. */
  autoPullPattern?: string;
  /** Console logo (catalog store or plugin preset) — rendered by the roster cards. */
  logo?: string;
  /** credential summary — defs-file inline options ∪ bound-store credentials (masked) */
  auth: {
    connected: boolean;
    type?: 'api' | 'oauth' | 'wellknown';
    keyMasked?: string;
    inline?: boolean;
  };
  /** Plugin-declared credential methods. An empty array means the plugin owns
   *  login and the console must not collect a credential. */
  authTypes?: Array<'none' | 'webLogin' | 'key'>;
  /** Already-localized how-to line from the owning preset. */
  keyHint?: string;
}

/**
 * Valid custom-provider id - lowercase slug only (`[a-z0-9._-]`, leading
 * letter/digit). The id is a verbatim key across case-sensitive stores (defs
 * file, credential store, quota (provider × keyHashPrefix) credentials, breaker
 * state, modelRef `provider/model` strings) and every built-in/catalog
 * vocabulary id is lowercase, so a mixed-case id would fork the namespace.
 * Enforced on every def write (upsertProviderDef); the console form
 * normalizes input live so users never see a silent rewrite.
 */
export function isValidProviderId(id: string): boolean {
  if (RESERVED_DEF_PROVIDER_IDS.has(id)) return false;
  return Boolean(id) && /^[a-z0-9][a-z0-9._-]*$/.test(id);
}

/**
 * Def-file provider ids CORE owns — a custom def must never take them.
 * `local` is the synthesized local-model provider (ADR-0044,
 * `local/local-provider.ts`): boot registers an executor under this name and
 * its models live in the SAME `provider/model` id namespace (`local/<name>`),
 * so an operator def here would collide with the routing pool in both maps.
 * A literal (not the LOCAL_PROVIDER_ID import): importing the local runtime
 * into this leaf config module would drag runner/model-store/engines into
 * every credential-store load.
 */
export const RESERVED_DEF_PROVIDER_IDS: ReadonlySet<string> = new Set(['local']);

/** Human-readable statement of the id rule, interpolated verbatim by every
 *  rejection site (console route 400, defs-funnel error) so the wording can
 *  never drift apart. */
export const PROVIDER_ID_RULE =
  'lowercase letters, digits, ".", "_" or "-" only, starting with a letter or digit ("local" is reserved for local models)';

// ---------------------------------------------------------------------------
// opencode v2 provider-shape READ normalization 
// ---------------------------------------------------------------------------

/**
 * OCR / client-shaped provider nodes carry `settings` (and optionally
 * `protocols` or, on import-only client copies, `package`).
 */
function isSettingsShapedDef(raw: Record<string, any>): boolean {
  return (
    raw.protocols !== undefined ||
    raw.package !== undefined ||
    raw.settings !== undefined ||
    raw.canonical !== undefined ||
    raw.body !== undefined
  );
}

/**
 * Normalize one provider def for OCR consumers:
 *  - `protocols` is the dial set (import may still carry client `package` —
 *    lifted here into protocols, then dropped)
 *  - `settings` ≙ `options` (fill-missing overlay)
 *  - top-level `headers` ≙ `options.headers`
 */
export function normalizeProviderDef(raw: unknown): any {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, any>;
  if (!isSettingsShapedDef(rec)) return raw;
  const def: Record<string, any> = { ...rec };
  delete def.npm;
  delete def.package;
  delete def.protocol;
  const fromPackage =
    typeof rec.package === 'string' ? normalizeProtocols(currentPackageFor(rec.package)) : [];
  const fromNpm = typeof rec.npm === 'string' ? normalizeProtocols(currentPackageFor(rec.npm)) : [];
  const fromProtocols = normalizeProtocols(
    normalizeProtocols(rec.protocols).map((p) => currentPackageFor(p)),
  );
  const protocols = fromProtocols.length > 0 ? fromProtocols : fromPackage.length > 0 ? fromPackage : fromNpm;
  if (protocols.length > 0) def.protocols = protocols;
  else delete def.protocols;
  const settings = rec.settings && typeof rec.settings === 'object' ? rec.settings : {};
  const options: Record<string, any> = rec.options && typeof rec.options === 'object' ? { ...rec.options } : {};
  for (const [k, v] of Object.entries(settings)) {
    if (options[k] === undefined) options[k] = v;
  }
  if (options.headers === undefined && rec.headers && typeof rec.headers === 'object') {
    options.headers = rec.headers;
  }
  if (options.apiKey === undefined && Array.isArray(rec.env) && rec.env.length > 0) {
    const names = rec.env.filter((n: unknown): n is string => typeof n === 'string' && n.length > 0);
    const resolved = names.find((n) => (process.env[n] ?? '') !== '');
    const chosen = resolved ?? names[0];
    if (chosen !== undefined) options.apiKey = `{env:${chosen}}`;
  }
  def.options = options;
  return def;
}

/**
 * Model-def sibling: lift `provider.package`/`provider.npm` into
 * `provider.protocols` for boot-direct resolution.
 */
function normalizeModelDef(raw: unknown): any {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, any>;
  const provider = rec.provider && typeof rec.provider === 'object' ? (rec.provider as Record<string, any>) : undefined;
  if (!provider) return raw;
  const fromProtocols = normalizeProtocols(
    normalizeProtocols(provider.protocols).map((p) => currentPackageFor(p)),
  );
  const fromPackage =
    typeof provider.package === 'string' ? normalizeProtocols(currentPackageFor(provider.package)) : [];
  const fromNpm =
    typeof provider.npm === 'string' ? normalizeProtocols(currentPackageFor(provider.npm)) : [];
  const protocols = fromProtocols.length > 0 ? fromProtocols : fromPackage.length > 0 ? fromPackage : fromNpm;
  const nextProvider: Record<string, any> = { ...provider };
  delete nextProvider.npm;
  delete nextProvider.package;
  delete nextProvider.protocol;
  if (protocols.length > 0) nextProvider.protocols = protocols;
  else delete nextProvider.protocols;
  return { ...rec, provider: nextProvider };
}

/**
 * Retired package spellings are translated by the shared protocol map
 * (`providers/protocol.ts`) — the same table `wireFor` uses. This re-export
 * keeps the defs/read-write call sites on one name.
 */
export { currentPackageFor };

/**
 * Protocol id of the chat-compatible runtime. The defs book stores this id;
 * the materializer maps it to the opencode SDK package on the client copy.
 * Also the fallback for wires the client has no package for
 * (CLIENT_PACKAGE_FALLBACK in credentials/def-materialize.ts).
 */
export const CLIENT_COMPATIBLE_PACKAGE = 'openai-chat';

// opencode v2 has no inline `{env:VAR}` string concept — the runtime reads the
// variables NAMED in the `env` array itself. A full-string template translates;
// a wrapped template ('Bearer {env:X}') cannot be expressed by `env` and is
// treated as literal key material (known ceiling: OCR only ever writes the
// full-string form today, the console form never produces wrapped templates).
const ENV_TEMPLATE_FULL_RE = /^\{env:([A-Za-z0-9_]+)\}$/;
const ENV_NAME_RE = /^[A-Za-z0-9_]+$/;

/** True when the value is a FULL `{env:VAR}` environment reference —
 *  the one credential form a def write accepts besides the bound store.
 *  Exported for the console routes: they branch on it to keep a
 *  template OUT of the credential store (storing '{env:X}' as key
 *  material would send that string to the upstream verbatim). */
export function isEnvVarKeyRef(value: unknown): value is string {
  return typeof value === 'string' && ENV_TEMPLATE_FULL_RE.test(value);
}

function isPlainRecord(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * The `providers` map key — one name shared by the defs file and the jsonc
 * materialization target.
 *
 * Slot matters more than it looks — opencode's normalizer picks its decoder BY SLOT
 * (`providers` = the v2 schema, the retired singular `provider` = the v1 schema), so
 * a node whose shape disagrees with its slot is decoded by the wrong schema and one
 * type-enforced key mismatch silently drops the WHOLE provider, every model with it.
 * Writing exactly one shape into exactly one slot removes that failure mode, and
 * `legacyShapedSlotEntries` (applied by `normalizeSlotMap`) drops and reports
 * retired-shape nodes instead of routing providers opencode never registered.
 */
/**
 * Retired NODE spellings the defs reader cannot route: node-level `npm`/
 * `package`/`protocol` (the boot hop rewrites them to `protocols`) and the
 * opencode-v1 `options` bag (moved to `settings`).
 *
 * MODEL-level defs are deliberately NOT gated. Verified against the decoder schema
 * embedded in opencode v2.0.15: `providers.<id>.models` validates the models.dev
 * config shape — flat snake_case `cost.cache_read/cache_write`, keyed-Record
 * `variants`, and model-level `provider.npm` are the CURRENT file spellings. The
 * nested `cache:{read,write}`, array `variants`, and model `package` forms are
 * opencode's INTERNAL domain shape (Model.Info), produced by its own read-time
 * conversion. An earlier model-level gate refused the file spelling as 'legacy' and
 * broke every cache-priced model (pull + editor save) — a false positive, not a guard.
 */
export function legacyShapedProviderPaths(def: Record<string, any>): string[] {
  const bad: string[] = [];
  // OCR truth forbids retired singular protocol slots and the opencode-v1 options bag.
  if (def.npm !== undefined) bad.push('npm');
  if (def.package !== undefined) bad.push('package');
  if (def.protocol !== undefined) bad.push('protocol');
  if (def.options !== undefined) bad.push('options');
  return bad;
}

/**
 * Persist model defs with OCR `provider.protocols` only (no npm/package).
 */
function ocrModelDefs(models: Record<string, any> | undefined): Record<string, any> | undefined {
  if (!models) return undefined;
  const out: Record<string, any> = {};
  for (const [mid, m] of Object.entries(models)) {
    const provider = isPlainRecord(m) && isPlainRecord(m.provider) ? m.provider : undefined;
    if (!provider) {
      out[mid] = m;
      continue;
    }
    const protocols = normalizeProtocols(
      provider.protocols ?? provider.package ?? provider.npm,
    );
    const providerOut: Record<string, any> = { ...provider };
    delete providerOut.npm;
    delete providerOut.package;
    delete providerOut.protocol;
    if (protocols.length > 0) providerOut.protocols = protocols;
    else delete providerOut.protocols;
    out[mid] = { ...m, provider: providerOut };
  }
  return out;
}

/**
 * Materialize-time: OCR `provider.protocols` → client `provider.package`
 * (singular primary). Used only when writing the opencode client copy.
 */
export function opencodeV2ModelDefs(models: Record<string, any> | undefined): Record<string, any> | undefined {
  if (!models) return undefined;
  const out: Record<string, any> = {};
  for (const [mid, m] of Object.entries(models)) {
    const provider = isPlainRecord(m) && isPlainRecord(m.provider) ? m.provider : undefined;
    if (!provider) {
      out[mid] = m;
      continue;
    }
    const protocols = normalizeProtocols(
      provider.protocols ?? provider.package ?? provider.npm,
    );
    const providerOut: Record<string, any> = { ...provider };
    delete providerOut.npm;
    delete providerOut.protocols;
    delete providerOut.protocol;
    if (protocols.length > 0) providerOut.package = primaryProtocol(protocols);
    else delete providerOut.package;
    out[mid] = { ...m, provider: providerOut };
  }
  return out;
}

/**
 * Assemble the opencode-v2 shaped `provider.<id>` node from a ProviderDefInput.
 * Returns {error} without touching the file when the def cannot be written
 * honestly (cp-failfast) — never a silent credential drop.
 */
export function buildV2ProviderNode(def: ProviderDefInput): { node?: Record<string, any>; error?: string } {
  // settings ← opencode v1 `options` passthrough, minus the slots opencode v2 moved out of it.
  const settings: Record<string, any> = { ...(def.options || {}) };
  const passthroughHeaders = isPlainRecord(settings.headers) ? settings.headers : undefined;
  delete settings.headers;
  const passthroughKey = typeof settings.apiKey === 'string' ? settings.apiKey : undefined;
  delete settings.apiKey;
  if (def.baseURL) settings.baseURL = def.baseURL;

  const envNames = new Set<string>(
    (Array.isArray(def.env) ? def.env : []).filter((n) => typeof n === 'string' && ENV_NAME_RE.test(n))
  );

  // Credential slot. On opencode v2 the BOUND store owns secrets — this writer NEVER
  // touches auth.json (that write is dead on an opencode v2 install). Rules:
  //  - full `{env:X}` value → translate to env:["X"], drop the fake inline key
  //    (a literal '{env:X}' string in settings.apiKey is not an opencode v2 concept);
  //  - a NEW literal key (def.apiKey) is REFUSED outright — the inline
  //    mode is abolished (ADR-0006 amendment); the console routes push
  //    such keys through store.connectKey and pass no apiKey;
  //  - a literal already living in the file (options passthrough from an
  //    update route or a client import) is carried over — shape
  //    migration must never LOSE working inline config, but no surface
  //    can write a new one (the read side of Decision 1 is unchanged).
  const keyMaterial = def.apiKey ?? passthroughKey;
  const keyIsNew = def.apiKey !== undefined;
  if (keyMaterial !== undefined) {
    if (typeof keyMaterial !== 'string') return { error: 'apiKey must be a string' };
    const m = ENV_TEMPLATE_FULL_RE.exec(keyMaterial);
    if (m) envNames.add(m[1] as string);
    else if (!keyIsNew) settings.apiKey = keyMaterial;
    else
      return {
        error:
          'provider defs never carry key material (the inline mode is abolished) — connect the key through the bound credential store, or pass a full {env:VAR} environment reference',
      };
  }

  // Explicit `def.headers` (even {}) fully replaces — presence = the whole truth,
  // so an empty map CLEARS (and never falls back to legacy `options.headers`).
  // Absent `headers` keeps a legacy `options.headers` passthrough if one exists.
  const headers =
    def.headers !== undefined
      ? Object.keys(def.headers).length > 0
        ? def.headers
        : undefined
      : passthroughHeaders;

  const node: Record<string, any> = {};
  if (def.name) node.name = def.name;
  const protocols = normalizeProtocols(
    normalizeProtocols(def.protocols).map((p) => currentPackageFor(p)),
  );
  // An empty set is NEVER written as `protocols: []`. The client copy renders its
  // `package` from this list (`credentials/def-materialize.ts`), and a provider
  // node with no package is a node the opencode client cannot load, so both the
  // undeclared input (`undefined`) and a cleared editor (`[]`) materialize the
  // default wire — which is exactly what an undeclared provider routes on, and is
  // what "the operator cleared every chip" means downstream.
  node.protocols = protocols.length > 0 ? protocols : [...DEFAULT_PROTOCOLS];
  if (def.canonical) node.canonical = def.canonical;
  if (envNames.size > 0) node.env = [...envNames];
  if (Object.keys(settings).length > 0) node.settings = settings;
  if (headers && Object.keys(headers).length > 0) node.headers = headers;
  if (isPlainRecord(def.body) && Object.keys(def.body).length > 0) node.body = def.body;
  const models = ocrModelDefs(def.models);
  if (models && Object.keys(models).length > 0) node.models = models;
  return { node };
}

/**
 * Provider defs from the defs file's `providers` map, normalized to the internal shape
 * (`package`≙`npm`, `settings`≙`options` — the aliasing in normalizeProviderDef).
 * The retired singular `provider` slot is not read: one shape, one home. opencode.jsonc
 * is NOT a source here — the defs file is the only def truth (the one-shot import in
 * provider-defs.ts fed it from jsonc once).
 */
function getProviderNode(): Record<string, any> {
  return normalizeSlotMap(readProviderDefsFile()?.providers ?? {});
}

/**
 * Copy-on-change normalization of the slot map (Decision 9).
 *
 * A node in the RETIRED shape (node-level `npm`/`options`) is dropped here instead
 * of passed through, so OCR never routes through a node whose v2 wire config is
 * unproven. Rationale, measured rather than assumed: opencode v2.0.0 does NOT
 * reject such a node outright — its models still enumerate (live check
 * 2026-10-23: a `npm`+`options` probe node listed its model). What it cannot be
 * shown to honor is the retired WIRE spelling, so the realistic failure is a
 * provider that looks registered while its baseURL/headers are ignored — a
 * silently wrong endpoint, worse than a missing provider. Hence: exclude loudly.
 * `legacyShapedSlotEntries()` reports the same ids with the offending paths and
 * boot-direct surfaces them in its exclusion list, so the drop is never silent.
 * (Superseded claim: an earlier revision of this comment asserted the decoder
 * discards the whole node — that was never verified and is false on 2.0.0.)
 */
function normalizeSlotMap(node: Record<string, any>): Record<string, any> {
  let normalized: Record<string, any> | undefined;
  for (const [id, def] of Object.entries(node as Record<string, unknown>)) {
    if (isPlainRecord(def) && legacyShapedProviderPaths(def as Record<string, any>).length > 0) {
      normalized ??= { ...node };
      delete normalized[id];
      continue;
    }
    const norm = normalizeProviderDef(def);
    if (norm === def) continue;
    const acc = normalized ?? { ...node };
    acc[id] = norm;
    normalized = acc;
  }
  return normalized ?? node;
}

/**
 * Entries of the defs file's `providers` map the reader drops and the writer refuses:
 * retired node shapes (node-level npm/options — see legacyShapedProviderPaths for
 * the model-level analysis: those defs are current file spelling, not retired).
 * Consumers use this to tell the operator WHY a provider they defined is missing —
 * a drop they cannot see is the bug being removed.
 */
export function legacyShapedSlotEntries(): { id: string; paths: string[] }[] {
  const entries: { id: string; paths: string[] }[] = [];
  for (const [id, def] of Object.entries(readProviderDefsFile()?.providers ?? {})) {
    if (!isPlainRecord(def)) continue;
    const paths = legacyShapedProviderPaths(def as Record<string, any>);
    if (paths.length > 0) entries.push({ id, paths });
  }
  return entries;
}

/** Raw (unmasked) provider definition from the defs file — internal use only. */
export function getProviderNodeById(id: string): any | undefined {
  const node = getProviderNode();
  const def = node[id];
  return def && typeof def === 'object' ? def : undefined;
}

/** Masked, management-safe view of every provider defined in the defs file. */
export function listConfigProviders(): OpenCodeProviderView[] {
  const node = getProviderNode();
  return Object.entries(node).map(([id, def]: [string, any]) => {
    const options = def?.options && typeof def.options === 'object' ? def.options : {};
    const models = def?.models && typeof def.models === 'object' ? Object.keys(def.models) : [];
    const inlineKey = expandEnvTemplate(options.apiKey);
    return {
      id,
      name: def?.name || undefined,
      protocols: normalizeProtocols(def?.protocols),
      baseURL: options.baseURL || undefined,
      models,
      // Operator-uploaded console logo (provider-logos.ts), when one is
      // stored. The catalog aggregate copies it at defs precedence, so
      // it outranks the catalog's own guess in every consumer.
      logo: providerLogoApiPath(id),
      auth: {
        connected: Boolean(inlineKey),
        keyMasked: inlineKey ? maskSecret(inlineKey) : undefined,
        inline: Boolean(options.apiKey),
      },
    };
  });
}

/**
 * Upsert a custom provider into the OCR defs file's `providers` map, in the OCR
 * node shape (`protocols`/`settings`/`headers`/`env`/`canonical`/`body`).
 *
 * This writer NEVER touches credential files: the bound credential store owns
 * secrets, so a literal key is pushed through store.connectKey once the def
 * has landed (the console routes do this) and a `{env:VAR}` value becomes
 * the def's env reference. The inline mode is abolished — a literal key
 * handed to this writer is a REFUSAL, never a file write. Content the
 * v2 shape forbids (a retired NODE shape) is REFUSED up front — cp-failfast: a
 * rejected write is recoverable, a provider that silently vanishes from the
 * routing pool is not. Model-level defs are passed through as written (see
 * legacyShapedProviderPaths for why).
 *
 * Atomic whole-map rewrite of <ocrHome>/providers.json.
 *
 * `paths` is optional and only exists so an INJECTED path set (tests, the boot
 * bind's `BindOverrides.paths`) writes its own book instead of the env-resolved
 * one; every console route keeps relying on the default.
 */
export function upsertProviderDef(
  def: ProviderDefInput,
  paths: CredentialPaths = resolveDefaultPaths()
): { success: boolean; error?: string } {
  if (!isValidProviderId(def.id)) {
    return { success: false, error: `Invalid provider id '${def.id}' - ${PROVIDER_ID_RULE}` };
  }

  const built = buildV2ProviderNode(def);
  if (built.error) return { success: false, error: built.error };
  const node = built.node as Record<string, any>;

  const stale = legacyShapedProviderPaths(node);
  if (stale.length > 0) {
    return {
      success: false,
      error: `refused: legacy-shaped provider def for '${def.id}' (${stale.join(', ')}) — opencode v2 would drop the whole node`,
    };
  }

  try {
    const providers = { ...(readProviderDefsFile(paths)?.providers ?? {}) };
    providers[def.id] = node;
    writeProviderDefs(providers, paths);
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/** Delete a custom provider from the defs file's `providers` map. */
export function deleteProviderDef(id: string): { success: boolean; error?: string } {
  const providers = readProviderDefsFile()?.providers ?? {};
  if (!Object.hasOwn(providers, id)) {
    return { success: false, error: `Provider '${id}' is not defined in the provider defs file` };
  }
  try {
    const next = { ...providers };
    delete next[id];
    writeProviderDefs(next);
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

// ---------------------------------------------------------------------------
// Per-provider model maintenance (defs file `providers.<id>.models`)
// ---------------------------------------------------------------------------

/** Valid model id inside a provider's `models` map — `/` allowed (aggregator
 *  gateways return vendor-scoped ids like 'vendor/model'; the key is sent
 *  verbatim as the upstream `model` field). */
function isValidModelId(id: string): boolean {
  return Boolean(id) && /^[A-Za-z0-9][A-Za-z0-9._:\-/]*$/.test(id);
}

/**
 * Glob-style pattern match used by model pull/clear.
 * - Comma-separated alternatives (`gpt-4*, o3*`)
 * - `*` / `?` wildcards when present, otherwise case-insensitive substring
 */
export function matchesGlobPattern(pattern: string, value: string): boolean {
  const parts = pattern.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (parts.length === 0) return true;
  const v = value.toLowerCase();
  return parts.some((p) => {
    if (!/[*?]/.test(p)) return v.includes(p);
    const regex = new RegExp(
      '^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$'
    );
    return regex.test(v);
  });
}

/**
 * Raw model definitions of a config-defined provider ({} when the node has
 * no models yet). Values are opencode v2-read-normalized (normalizeModelDef) — the
 * returned objects are internal opencode-v1 shaped views, never the file itself.
 */
export function getProviderModelDefs(id: string): Record<string, any> | undefined {
  const def = getProviderNodeById(id);
  if (!def) return undefined;
  if (!def.models || typeof def.models !== 'object') return {};
  const out: Record<string, any> = {};
  for (const [mid, m] of Object.entries(def.models as Record<string, unknown>)) {
    out[mid] = normalizeModelDef(m);
  }
  return out;
}

/**
 * Add or replace one model inside `providers.<id>.models` (atomic defs-file
 * rewrite). `definition` is the models.dev FILE shape (flat cost cache keys,
 * keyed variants, model-level provider.npm); the protocol slot is normalized
 * to `provider.protocols` on write (ADR-0010), everything else is verbatim.
 */
export function upsertProviderModel(
  providerId: string,
  modelId: string,
  definition: Record<string, any>
): { success: boolean; error?: string } {
  if (!getProviderNodeById(providerId)) {
    return { success: false, error: `Provider '${providerId}' is not defined in the provider defs file` };
  }
  if (!isValidModelId(modelId)) {
    return { success: false, error: `Invalid model id: '${modelId}'` };
  }
  if (!definition || typeof definition !== 'object') {
    return { success: false, error: 'Model definition must be an object' };
  }
  try {
    const providers = { ...(readProviderDefsFile()?.providers ?? {}) };
    const node = { ...providers[providerId] };
    const models = { ...(node.models && typeof node.models === 'object' ? node.models : {}) };
    models[modelId] = definition;
    node.models = models;
    providers[providerId] = node;
    writeProviderDefs(providers);
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/** Remove one model from `providers.<id>.models`. */
export function removeProviderModel(providerId: string, modelId: string): { success: boolean; error?: string } {
  const defs = getProviderModelDefs(providerId);
  if (defs === undefined) {
    return { success: false, error: `Provider '${providerId}' is not defined in the provider defs file` };
  }
  if (!(modelId in defs)) {
    return { success: false, error: `Model '${modelId}' is not defined for provider '${providerId}'` };
  }
  try {
    const providers = { ...(readProviderDefsFile()?.providers ?? {}) };
    const node = { ...providers[providerId] };
    const models = { ...(node.models && typeof node.models === 'object' ? node.models : {}) };
    delete models[modelId];
    node.models = models;
    providers[providerId] = node;
    writeProviderDefs(providers);
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Reorder `providers.<id>.models` to an explicit id order.
 *
 * The defs file IS the order truth: `materializeDefs` renders the node verbatim
 * into the client config and its drift check is order-sensitive, so moving a row
 * is a real write (one client defs push), never a console-only preference.
 *
 * `ids` is advisory: ids the node does not have are ignored (a stale row must
 * never resurrect a deleted model) and ids the caller omitted keep their
 * relative order at the tail. An order that already matches is a no-op success —
 * no rewrite, so no pointless push.
 */
export function reorderProviderModels(
  providerId: string,
  ids: readonly string[]
): { success: boolean; order?: string[]; changed?: boolean; error?: string } {
  if (!getProviderNodeById(providerId)) {
    return { success: false, error: `Provider '${providerId}' is not defined in the provider defs file` };
  }
  try {
    const providers = { ...(readProviderDefsFile()?.providers ?? {}) };
    const node = { ...providers[providerId] };
    const models: Record<string, any> =
      node.models && typeof node.models === 'object' ? (node.models as Record<string, any>) : {};
    const current = Object.keys(models);
    if (current.length === 0) return { success: true, order: [], changed: false };
    const next: Record<string, any> = {};
    for (const mid of ids) {
      if (mid in models && !(mid in next)) next[mid] = models[mid];
    }
    for (const mid of current) if (!(mid in next)) next[mid] = models[mid];
    const order = Object.keys(next);
    const changed = order.length !== current.length || order.some((mid, i) => mid !== current[i]);
    if (changed) {
      node.models = next;
      providers[providerId] = node;
      writeProviderDefs(providers);
    }
    return { success: true, order, changed };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Clear models of a config-defined provider. Without a pattern the whole
 * `models` node is dropped; with a pattern only matching ids are removed
 * (a pattern that matches every id removes the empty `models` node too).
 */
export function clearProviderModels(
  providerId: string,
  pattern?: string
): { success: boolean; removed?: number; error?: string } {
  if (!getProviderNodeById(providerId)) {
    return { success: false, error: `Provider '${providerId}' is not defined in the provider defs file` };
  }
  const defs = getProviderModelDefs(providerId) || {};
  const ids = Object.keys(defs);
  if (ids.length === 0) return { success: true, removed: 0 };
  try {
    const providers = { ...(readProviderDefsFile()?.providers ?? {}) };
    const node = { ...providers[providerId] };
    const models = { ...(node.models && typeof node.models === 'object' ? node.models : {}) };
    let removed = 0;
    for (const mid of ids) {
      if (!matchesGlobPattern(pattern ?? '', mid)) continue;
      delete models[mid];
      removed++;
    }
    if (!pattern || !pattern.trim() || removed === ids.length) {
      // everything matched — drop the now-empty models node too
      delete node.models;
    } else {
      node.models = models;
    }
    providers[providerId] = node;
    writeProviderDefs(providers);
    return { success: true, removed };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

