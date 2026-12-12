import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type { OpenCodeServiceConfig } from '../connector.js';
import { maskSecret } from '../user-config.js';
import { readProviderDefsFile } from '../provider-defs.js';
import { CredentialPaths, defaultEnv, resolveDefaultPaths, serviceJsonCandidates } from './paths.js';
import {
  CredentialMeta,
  CredentialNotFoundError,
  CredentialOverview,
  CapabilityUnsupportedError,
  CredentialStore,
  CredentialType,
  EmptyCredentialTableError,
  IntegrationUnmatchedError,
  RawCred,
  ResolvedCredential,
  StoreCapabilities,
  StoreKind,
  StoreProbeResult,
  StoreUnreadableError,
  WriteFailedError,
  keyHashPrefix,
  sha256KeyHash,
} from './types.js';

/**
 * OpencodeV2Store — reads the v2 credential table via
 * bun:sqlite READONLY (bounded busy retry), writes ONLY through the v2
 * managed-service HTTP API (raw keys are not exportable over HTTP by design;
 * the official rule "do not edit the database to manage credentials" is
 * honored: this store never issues a sqlite write).
 *
 * Fallback rule: a failed write NEVER lands in OcrStore — read-side
 * degradation gets a badge, write-side proliferation does not.
 */

// ---------------------------------------------------------------------------
// SQLite seam — structural so tests can inject fakes without bun:sqlite
// ---------------------------------------------------------------------------

export interface OpencodeV2Database {
  query(sql: string): { all(params?: unknown[]): unknown[] };
  close(): void;
}

export type DbOpener = (file: string) => Promise<OpencodeV2Database>;

/** Dynamic-import + readonly open, mirroring trace/persist.ts:53-56,190-197. */
export const defaultOpenDatabase: DbOpener = async (file) => {
  let Database: typeof import('bun:sqlite').Database;
  try {
    ({ Database } = await import('bun:sqlite'));
  } catch {
    throw new StoreUnreadableError('cannot_open', 'bun:sqlite unavailable on this runtime', file);
  }
  const db = new Database(file, { readonly: true, create: false });
  try {
    db.run('PRAGMA busy_timeout = 2000');
  } catch {
    // older sqlite builds may reject on a readonly handle — bounded retry in
    // create() still covers contention
  }
  // Structural cast: bun's Statement satisfies the narrowed query seam above.
  return db as unknown as OpencodeV2Database;
};

/** Expected v2 schema; a missing/renamed column is a loud bind failure, never a partial read. */
const REQUIRED_COLUMNS = ['id', 'integration_id', 'label', 'value', 'active', 'time_created', 'time_updated'] as const;

// P3-13: deterministic row order (active first, newest updated first) — the
// in-memory selection still applies its own order, but a
// stable SQL order makes ties + TTL reloads reproducible.
const SELECT_CREDENTIALS = `SELECT ${REQUIRED_COLUMNS.join(', ')} FROM credential ORDER BY active DESC, time_updated DESC`;

// ---------------------------------------------------------------------------
// WIRE ADAPTER — v2 HTTP surface (live-probed on 2.0.15).
//
// Every assumption about the opencode v2 service wire lives in THIS section: routes,
// request bodies, response field extraction, service.json fields. A
// point-release drift is a one-file fix here and nowhere else.
//
// Deliberately NOT used: the documented GET/POST /api/credential COLLECTION
// routes — they 404 on 2.0.15 (docs run ahead of the build).
// ---------------------------------------------------------------------------

const API = {
  /** masked per-integration connections metadata */
  integrations: () => '/api/integration',
  /** re-read config files and re-register providers — the ONLY way a running
   *  service picks up a config-declared provider (live-probed 2.0.15, 2026-10-13). */
  reload: () => '/api/location/reload',
  /** every provider the SERVICE can serve: its own integration catalog + config nodes */
  providers: () => '/api/provider',
  connectKey: (integrationId: string) => `/api/integration/${encodeURIComponent(integrationId)}/connect/key`,
  activate: (credentialId: string) => `/api/credential/${encodeURIComponent(credentialId)}/activate`,
  rename: (credentialId: string) => `/api/credential/${encodeURIComponent(credentialId)}`,
  disconnect: (credentialId: string) => `/api/credential/${encodeURIComponent(credentialId)}`,
} as const;

const BODIES = {
  connectKey: (key: string, label?: string) => ({ key, ...(label !== undefined ? { label } : {}) }),
  rename: (label: string) => ({ label }),
} as const;

// Sent secrets < 8 chars are not secrets (maskSecret already exposes 4),
// and the floor keeps short non-secret body values (labels/flags) from
// over-redacting the diagnostic detail.
const REDACT_MIN_LEN = 8;

/**
 * An upstream error response may ECHO the request body (debug-style
 * validation errors repeating the offending value). The submitted secret
 * must never re-surface through error messages: those flow into management
 * route bodies (502 error), reconcile push-failure reasons persisted to the
 * state file, push failed[].reason and log lines (risk rule:
 * no management surface ever carries raw keys).
 * Exported: probe.ts reuses the same containment for upstream echo bodies.
 */
export function redactBodySecrets(text: string, body: unknown): string {
  if (!body || typeof body !== 'object') return text;
  let out = text;
  for (const v of Object.values(body as Record<string, unknown>)) {
    if (typeof v === 'string' && v.length >= REDACT_MIN_LEN && out.includes(v)) {
      out = out.split(v).join('[redacted]');
    }
  }
  return out;
}

/** credential row id from any plausible response wrapper (id | credential.id | data.id | result.id). */
function extractId(json: unknown): string | null {
  for (const path of [['id'], ['credential', 'id'], ['data', 'id'], ['result', 'id']] as const) {
    const v = dig(json, path);
    if (typeof v === 'string' && v) return v;
  }
  return null;
}

/** integration array from any plausible response wrapper (bare array | data | integrations). */
function extractIntegrations(json: unknown): { id: string; connections: unknown[] }[] {
  const arr = Array.isArray(json) ? json : Array.isArray(dig(json, ['data'])) ? dig(json, ['data']) : dig(json, ['integrations']);
  if (!Array.isArray(arr)) return [];
  const out: { id: string; connections: unknown[] }[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const id = (item as Record<string, unknown>).id;
    if (typeof id !== 'string' || !id) continue;
    const conns = (item as Record<string, unknown>).connections;
    out.push({ id, connections: Array.isArray(conns) ? conns : [] });
  }
  return out;
}

/** service.json fields we accept: password (Basic auth), port or baseUrl (endpoint drift). */
function readFileServiceConfig(file: string): { password?: string; url?: string } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null; // missing or unparsable candidate — try the next one
  }
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const password = typeof rec.password === 'string' && rec.password ? rec.password : undefined;
  let url: string | undefined;
  if (typeof rec.baseUrl === 'string' && rec.baseUrl) url = rec.baseUrl;
  else if (typeof rec.port === 'number' || typeof rec.port === 'string') url = `http://127.0.0.1:${String(rec.port)}`;
  return { ...(password ? { password } : {}), ...(url ? { url } : {}) };
}

/**
 * Security P2-1 — write-target policy for the opencode v2 service endpoint. Raw keys
 * are POSTed to this URL, so a non-loopback plaintext HTTP target is refused
 * (first-boot reconcile would otherwise auto-push every auth.json key over
 * cleartext to a stale remote URL). No config knob: an explicit opt-in is
 * deliberately DEFERRED (loopback and https cover the real deployments; an
 * operator who needs plain HTTP to a remote host is a loud, rare ask that
 * deserves a designed flag, not a silent default).
 */
export type ServiceTargetPolicy = 'loopback' | 'remote_tls' | 'insecure_remote';

export interface OpencodeV2ServiceConfig extends OpenCodeServiceConfig {
  targetPolicy: ServiceTargetPolicy;
}

/** Literal loopback hosts per the security review (127.0.0.1 / localhost / ::1). */
function classifyServiceTarget(baseUrl: string): ServiceTargetPolicy {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    // Unparsable endpoint: fail closed for writes (reads never touch HTTP).
    return 'insecure_remote';
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return 'loopback';
  if (parsed.protocol === 'https:') return 'remote_tls';
  return 'insecure_remote';
}

/**
 * Opencode v2 service discovery over INJECTED paths/env (connector.ts semantics, but
 * the password resolves from the injected candidate paths so the homedir-only
 * fallback connector.ts:27-28 is never reached — touchpoint gap #5).
 * Module-level so the Decision 2 push endpoint can re-probe reachability
 * without a store instance; OpencodeV2Store.resolveServiceConfig delegates here.
 * Returns null when no Basic-auth password exists = no reachable service.
 */
/**
 * env first, then service.json candidates — password/url ONLY, no defaulting.
 * resolveServiceConfigForPaths applies the legacy loopback default; the async
 * write-path discovery (runServiceStatus) needs to know whether a url was
 * EXPLICIT, so the raw extraction lives in its own helper.
 */
function resolveRawServiceConfig(
  paths: CredentialPaths,
  env: Readonly<Record<string, string | undefined>>
): { password: string; url?: string } | null {
  let password = env.OPENCODE_SERVER_PASSWORD;
  let url = env.OPENCODE_SERVER_URL;
  if (!password || !url) {
    for (const candidate of serviceJsonCandidates(paths)) {
      const fromFile = readFileServiceConfig(candidate);
      if (!fromFile) continue;
      password = password ?? fromFile.password;
      url = url ?? fromFile.url;
      if (password) break; // first candidate holding a password wins (connector parity)
    }
  }
  if (!password) return null;
  return { password, ...(url ? { url } : {}) };
}

export function resolveServiceConfigForPaths(
  paths: CredentialPaths,
  env: Readonly<Record<string, string | undefined>> = defaultEnv()
): OpencodeV2ServiceConfig | null {
  const raw = resolveRawServiceConfig(paths, env);
  if (!raw) return null;
  // P2-7 (contract fix): construct the config EXPLICITLY from injected values.
  // OpenCodeConnector would fall through to the REAL process.env.OPENCODE_SERVER_URL
  // when the injected env carries no url — violating paths.ts' sole-env-read
  // contract and leaking ambient state into injected-seam resolution.
  const baseUrl = raw.url ?? DEFAULT_SERVICE_BASE_URL;
  const targetPolicy = classifyServiceTarget(baseUrl);
  if (targetPolicy === 'remote_tls') {
    console.warn(
      `[credentials] opencode v2 service target ${baseUrl} is NON-LOOPBACK over HTTPS — allowed, flagged in StoreStatus.detail`
    );
  }
  if (targetPolicy === 'insecure_remote') {
    console.warn(
      `[credentials] opencode v2 service target ${baseUrl} is NON-LOOPBACK over PLAINTEXT HTTP — credential writes are REFUSED (insecure_remote_target); sqlite reads unaffected`
    );
  }
  return {
    baseUrl,
    authHeader: 'Basic ' + Buffer.from(`opencode:${raw.password}`).toString('base64'),
    password: raw.password,
    targetPolicy,
  };
}

/** Legacy loopback default (connector.ts parity) — last resort when NO explicit url is resolvable. */
export const DEFAULT_SERVICE_BASE_URL = 'http://127.0.0.1:49374';

/** In-flight reloads keyed by service endpoint — concurrent def pushes share ONE POST. */
const serviceReloads = new Map<string, Promise<boolean>>();

/**
 * Ask the v2 service to re-read its config (`POST /api/location/reload`).
 *
 * The defs write direction must call this after a CHANGED materialization
 * (ADR-0010 §5): a running service registers config-declared providers only on
 * config load, and the unmatched-write self-heal covers just the case where a
 * key follows the def. A def-only change (new model, price/limit edit, provider
 * delete) pushes no key, so without this call the client keeps serving the old
 * defs until the operator restarts opencode.
 *
 * Bounded + non-throwing: absent service config, insecure remote targets and
 * transport failures all answer `false`, never an exception — the documented
 * fallback is the resolve-time self-heal, and a reload failure must never fail
 * the push. `targetPolicy === 'insecure_remote'` is refused for the same reason
 * every other service call is (the Basic password never travels in plaintext).
 */
export function reloadOpencodeService(
  paths: CredentialPaths,
  env: Readonly<Record<string, string | undefined>> = defaultEnv(),
  opts: { fetchImpl?: typeof fetch } = {}
): Promise<boolean> {
  const cfg = resolveServiceConfigForPaths(paths, env);
  if (!cfg || cfg.targetPolicy === 'insecure_remote') return Promise.resolve(false);
  const key = cfg.baseUrl;
  const inFlight = serviceReloads.get(key);
  if (inFlight) return inFlight;
  const run = postReload(cfg, opts.fetchImpl ?? fetch).finally(() => serviceReloads.delete(key));
  serviceReloads.set(key, run);
  return run;
}

/**
 * The provider ids the CLIENT already defines itself (its own integration catalog).
 *
 * The defs write direction must not copy those into the operator's config: the
 * client knows their package, baseURL and model list, so writing them only adds
 * noise and pins choices the catalog would otherwise make. Keys still flow (the
 * key half of the push is untouched) — "built in ⇒ auth only, custom ⇒ config".
 *
 * Evidence, not a maintained id list: `GET /api/provider` returns `integrationID`
 * exactly for the catalog-defined providers; a node that only exists because it
 * was written into the config (a relay) has none. Bounded and non-throwing:
 * `undefined` means "cannot tell right now" (no service / refused target /
 * transport error) and the caller then writes the whole book — the safe side,
 * because a missing def breaks routing while a redundant one does not.
 */
export async function fetchClientDefinedProviderIds(
  paths: CredentialPaths,
  env: Readonly<Record<string, string | undefined>> = defaultEnv(),
  opts: { fetchImpl?: typeof fetch } = {}
): Promise<Set<string> | undefined> {
  const cfg = resolveServiceConfigForPaths(paths, env);
  if (!cfg || cfg.targetPolicy === 'insecure_remote') return undefined;
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${cfg.baseUrl}${API.providers()}`, {
      redirect: 'manual',
      headers: { Authorization: cfg.authHeader, Accept: 'application/json' },
      signal: AbortSignal.timeout(ADMIN_HTTP_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { data?: Array<{ id?: unknown; integrationID?: unknown }> };
    if (!Array.isArray(body?.data)) return undefined;
    const ids = new Set<string>();
    for (const p of body.data) {
      if (typeof p?.id === 'string' && typeof p.integrationID === 'string' && p.integrationID) ids.add(p.id);
    }
    return ids;
  } catch {
    return undefined;
  }
}

async function postReload(cfg: OpencodeV2ServiceConfig, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${cfg.baseUrl}${API.reload()}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Authorization: cfg.authHeader, Accept: 'application/json' },
      signal: AbortSignal.timeout(ADMIN_HTTP_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * `opencode service status` runner — the live-discovery seam for the write path.
 * Default impl: execFile (args array, no shell), 5 s timeout, first http(s)
 * URL line of stdout. Returns null on ANY failure — callers keep the legacy
 * default, so this only ever widens reachability, never breaks it.
 * Wire-adapter material: the CLI's status answer is a v2-service-wire fact
 * (live-probed 2.0.32, 2026-10-18).
 */
export type ServiceStatusRunner = () => Promise<string | null>;

export const defaultServiceStatusRunner: ServiceStatusRunner = () =>
  new Promise((resolve) => {
    execFile('opencode', ['service', 'status'], { timeout: 5_000, windowsHide: true }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      const line = String(stdout)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => /^https?:\/\//i.test(l));
      resolve(line ?? null);
    });
  });

/**
 * Service discovery shared by the credential write path and read-only runtime probes.
 *
 * Stage 1: the sync file/env resolution (uncached on purpose: a failed call re-reads service.json
 * to pick up password rotation / port drift). Stage 2 (live gap, opencode 2.0.32, observed
 * 2026-10-18): when env/service.json carry NO explicit url, the sync stage would fall back to the
 * legacy default — but current builds pick an ephemeral port per boot and no longer record it in
 * service.json (the file holds {password, env} only, while `opencode service status` answers the
 * real URL). Ask the CLI instead; a failed probe keeps the legacy default, so this only ever widens
 * reachability, never breaks it.
 */
export async function discoverOpencodeServiceConfig(
  paths: CredentialPaths,
  env: Readonly<Record<string, string | undefined>> = defaultEnv(),
  runServiceStatus: ServiceStatusRunner = defaultServiceStatusRunner
): Promise<OpencodeV2ServiceConfig | null> {
  const cfg = resolveServiceConfigForPaths(paths, env);
  if (!cfg) return null;
  const raw = resolveRawServiceConfig(paths, env);
  if (raw?.url) return cfg; // explicit env/service.json url — never second-guessed
  const live = await runServiceStatus();
  if (!live || live === cfg.baseUrl) return cfg;
  const targetPolicy = classifyServiceTarget(live);
  if (targetPolicy !== 'loopback') {
    console.warn(
      `[credentials] opencode v2 service discovered via CLI at ${live} (${targetPolicy}) — service.json carries no explicit url`
    );
  }
  return { ...cfg, baseUrl: live, targetPolicy };
}

// ---------------------------------------------------------------------------
// end WIRE ADAPTER
// ---------------------------------------------------------------------------

function dig(obj: unknown, keys: readonly string[]): unknown {
  let cur: unknown = obj;
  for (const key of keys) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function msgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** SQLITE_BUSY / -shm contention markers — retried, NOT misclassified as unreadable (false red badge forbidden). */
function looksBusy(e: unknown): boolean {
  return /busy|locked|shm/i.test(msgOf(e));
}

interface OpencodeV2Row {
  id: string;
  integrationId: string;
  label: string | null;
  type: CredentialType;
  key?: string;
  active: boolean;
  timeUpdated: number | null;
  routable: boolean;
}

function mapValue(raw: unknown): { type: CredentialType; key?: string } {
  if (typeof raw !== 'string') return { type: 'unknown' };
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { type: 'unknown' };
  }
  if (!v || typeof v !== 'object') return { type: 'unknown' };
  const rec = v as Record<string, unknown>;
  if (rec.type === 'key' && typeof rec.key === 'string') return { type: 'api', key: rec.key };
  if (rec.type === 'oauth') return { type: 'oauth' };
  // {type:'key'} without a string key — malformed; listed and badged, never routed.
  return { type: 'unknown' };
}

function rowToMeta(row: OpencodeV2Row): CredentialMeta {
  return {
    id: row.id,
    providerId: row.integrationId,
    ...(row.label !== null ? { label: row.label } : {}),
    type: row.type,
    active: row.active,
    routable: row.routable,
    ...(row.key ? { keyHashPrefix: keyHashPrefix(row.key), maskedKey: maskSecret(row.key) } : {}),
  };
}

function rowToRaw(row: OpencodeV2Row): RawCred {
  // routable rows always carry a key string.
  return {
    credentialId: row.id,
    providerId: row.integrationId,
    ...(row.label !== null ? { label: row.label } : {}),
    key: row.key ?? '',
    keyHash: sha256KeyHash(row.key ?? ''),
    active: row.active,
    ...(row.timeUpdated !== null ? { timeUpdated: row.timeUpdated } : {}),
  };
}

export interface OpencodeV2StoreDeps {
  paths?: CredentialPaths;
  /** false constructs the OpencodeV2Store-readonly variant (CLI absent, db present). */
  writable?: boolean;
  fetchImpl?: typeof fetch;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  /** Poll backoff seam — tests inject an instant resolve so the 30 s budget costs nothing. */
  sleep?: (ms: number) => Promise<void>;
  openDatabase?: DbOpener;
  /** Live service-url discovery seam (write path stage 2) — tests inject a canned answer. */
  runServiceStatus?: ServiceStatusRunner;
  ttlMs?: number;
  busyAttempts?: number;
  busyBackoffMs?: number;
}

/** View freshness: 60 s TTL + explicit invalidate() (pattern copied from catalog/repository.ts probeService()). */
const VIEW_TTL_MS = 60_000;

/**
 * Post-reload registry polls — upstream applies reload ASYNC (204 arrives before
 * the swap; live-caused 2026-10-13), and v2 carries a config watcher + /reload
 * by design (issue #6719, maintainer-confirmed 2026-10-01) — never a restart.
 * Timing from live probes: the POST blocks ~2.4 s SYNC before 204, then the id
 * lands ~1.7 s after. So each probe SLEEPS FIRST (a GET at +0 ms is a wasted
 * round-trip) and probes at +1 s / +3 s / +7 s — the 7 s horizon keeps headroom
 * for the swap when concurrent reloads queue behind each other on the service.
 * Healthy: heals on probe 1 (~+1 s). Truly unknown id: honest 409 + keep-def,
 * bounded by RELOAD_ROUNDS × (2.4 s sync + 7 s poll) ≈ 20 s — not a 30 s hang.
 * Tests inject `sleep` to make the schedule instant.
 */
const RELOAD_POLL_SCHEDULE_MS = [1000, 2000, 4000];
/** reload+poll rounds before the honest 409 (see resolveIntegrationId — contention cover). */
const RELOAD_ROUNDS = 2;

export class OpencodeV2Store implements CredentialStore {
  readonly kind: StoreKind;
  readonly capabilities: StoreCapabilities;

  private readonly paths: CredentialPaths;
  private readonly fetchImpl: typeof fetch;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly runServiceStatus: ServiceStatusRunner;
  private readonly dbFile: string;
  private readonly ttlMs: number;
  private db: OpencodeV2Database;

  private view: Map<string, OpencodeV2Row[]> | null = null;
  private viewAt = 0;
  private integrations: { ids: string[]; at: number } | null = null;

  private constructor(deps: OpencodeV2StoreDeps, paths: CredentialPaths, db: OpencodeV2Database, private readonly writable: boolean) {
    this.paths = paths;
    this.db = db;
    this.dbFile = paths.opencodeDbPath;
    this.writable = writable;
    this.kind = writable ? 'opencode-v2' : 'opencode-v2-readonly';
    this.capabilities = {
      multiCredential: true,
      activate: writable,
      reorder: writable,
      // The v2 service exposes no weight field — v2 rows always weigh 1 and
      // the console set-weight route refuses via this flag.
      weight: false,
      rename: writable,
      oauth: false, // OAuth is excluded on every store
      envVisible: true,
      integrationScoped: true, // writes address a registered integration by id
    };
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    this.env = deps.env ?? defaultEnv();
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.runServiceStatus = deps.runServiceStatus ?? defaultServiceStatusRunner;
    this.ttlMs = deps.ttlMs ?? VIEW_TTL_MS;
  }

  /**
   * Open with bounded busy retry, capability-probe the `credential` columns,
   * and load the first view. "Cannot open" -> StoreUnreadableError; a
   * missing/renamed column -> StoreUnreadableError('schema_mismatch') — loud,
   * never partial. Zero rows is NOT an open failure (EmptyCredentialTableError
   * is a probe() state — a fresh v2 install is legal).
   */
  static async create(deps: OpencodeV2StoreDeps = {}): Promise<OpencodeV2Store> {
    const paths = deps.paths ?? resolveDefaultPaths();
    const opener = deps.openDatabase ?? defaultOpenDatabase;
    const attempts = Math.max(1, deps.busyAttempts ?? 4);
    const backoffMs = deps.busyBackoffMs ?? 20;

    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let db: OpencodeV2Database | null = null;
      try {
        db = await opener(paths.opencodeDbPath);
        probeColumns(db, paths.opencodeDbPath); // deterministic — never retried
        const store = new OpencodeV2Store(deps, paths, db, deps.writable ?? true);
        store.refreshView(); // first eager load; later loads follow the TTL
        return store;
      } catch (e) {
        try {
          db?.close();
        } catch {
          // already closed / open failed — best effort
        }
        if (e instanceof StoreUnreadableError && e.reason === 'schema_mismatch') throw e;
        lastError = e;
        const contention = looksBusy(e) || (/unable to open/i.test(msgOf(e)) && fs.existsSync(paths.opencodeDbPath));
        if (!contention) {
          throw new StoreUnreadableError('cannot_open', msgOf(e), paths.opencodeDbPath);
        }
        if (attempt < attempts && backoffMs > 0) await sleep(backoffMs * attempt);
      }
    }
    throw new StoreUnreadableError(
      'cannot_open',
      `contention (SQLITE_BUSY/-shm) still present after ${attempts} attempts: ${msgOf(lastError)}`,
      paths.opencodeDbPath
    );
  }

  /** Weights are OCR-file state; the v2 service has nowhere to persist one. */
  async setWeight(): Promise<CredentialMeta> {
    throw new CapabilityUnsupportedError('setWeight', 'opencode v2 exposes no weight field');
  }

  probe(): StoreProbeResult {
    let view: Map<string, OpencodeV2Row[]>;
    try {
      view = this.refreshView();
    } catch (e) {
      if (e instanceof StoreUnreadableError) {
        return {
          ok: false,
          kind: this.kind,
          state: 'unreadable',
          degradedCode: 'db_unreadable',
          detail: e.message,
          credentialCount: 0,
        };
      }
      throw e;
    }
    let total = 0;
    for (const rows of view.values()) total += rows.length;
    if (total === 0) {
      // Distinct from "unreadable" by design — consumers (reconcile,
      // badge logic) must handle it separately, so it is a typed throw.
      throw new EmptyCredentialTableError(this.dbFile);
    }
    return { ok: true, kind: this.kind, state: 'ready', credentialCount: total };
  }

  listCredentials(providerId: string): CredentialMeta[] {
    return (this.currentView().get(providerId) ?? []).map(rowToMeta);
  }

  resolveKey(providerId: string): ResolvedCredential | null {
    const rows = this.routableRows(providerId);
    if (rows.length === 0) return null;
    // active=1 first, sole row next, newest time_updated last.
    const picked =
      rows.find((r) => r.active) ??
      (rows.length === 1 ? rows[0] : [...rows].sort((a, b) => (b.timeUpdated ?? 0) - (a.timeUpdated ?? 0))[0]);
    return picked ? { key: picked.key ?? '', credential: rowToMeta(picked) } : null;
  }

  resolveKeyChain(providerId: string): RawCred[] {
    const rows = this.routableRows(providerId);
    const active = rows.filter((r) => r.active);
    const rest = rows.filter((r) => !r.active).sort((a, b) => (b.timeUpdated ?? 0) - (a.timeUpdated ?? 0));
    return [...active, ...rest].map(rowToRaw);
  }

  /**
   * Sqlite READ, so the readonly binding
   * (cli-absent-db-present) reveals too: no assertWritable here. opencode's own
   * HTTP surface cannot export keys; the local db read can, which
   * is exactly why the route gating this is password-first.
   */
  revealKey(credentialId: string): string {
    const row = this.findRow(credentialId);
    if (!row) throw new CredentialNotFoundError(credentialId);
    if (!row.routable || !row.key) {
      throw new CapabilityUnsupportedError('revealKey', `credential ${credentialId} is type '${row.type}' — only api keys reveal`);
    }
    return row.key;
  }

  async connectKey(providerId: string, key: string, label?: string): Promise<CredentialMeta> {
    this.assertWritable('connectKey');
    if (!key) throw new Error('connectKey requires a non-empty key');
    const integrationId = await this.resolveIntegrationId(providerId);
    // Baseline of existing row ids: "landed" must mean a NEW row, not an older key
    // under the same integration (second-key adds would otherwise self-verify).
    const prior = new Set((this.currentView().get(integrationId) ?? []).map((r) => r.id));
    const post = () =>
      this.callService('connectKey', (cfg) => this.http(cfg, 'POST', API.connectKey(integrationId), BODIES.connectKey(key, label)));
    const json = await post();
    this.invalidate();
    let credId = extractId(json);
    // [Fact-observed 2026-10-13, twice] the service can answer 2xx WITHOUT an id and
    // WITHOUT persisting the credential (operator zhipu4 row appeared then vanished;
    // probe e2e-store-x identical). The operator's fix was "try again" — so the CODE
    // now tries again: verify a new row landed, one retry, and never fabricate a
    // synthetic-id success for a write that did not happen.
    if (!credId) {
      let row = await this.waitForNewRow(integrationId, prior);
      if (!row) {
        const retry = await post();
        this.invalidate();
        credId = extractId(retry);
        row = await this.waitForNewRow(integrationId, prior);
      }
      if (!credId && !row) {
        throw new WriteFailedError('connectKey', `credential_not_landed: service accepted connect/key for '${providerId}' but no credential row exists after one retry — the key was NOT stored`);
      }
      credId = credId ?? row!.id;
    }
    return {
      id: credId,
      providerId,
      ...(label !== undefined ? { label } : {}),
      type: 'api',
      active: true,
      routable: true,
      keyHashPrefix: keyHashPrefix(key),
      maskedKey: maskSecret(key),
    };
  }

  async activate(credentialId: string): Promise<CredentialMeta> {
    this.assertWritable('activate');
    await this.callService('activate', (cfg) => this.http(cfg, 'POST', API.activate(credentialId)));
    const known = this.findRow(credentialId);
    this.invalidate();
    return known ? { ...rowToMeta(known), active: true } : { id: credentialId, providerId: '(unknown)', type: 'api', active: true, routable: true };
  }

  /**
   * The v2 service exposes NO order API (ADR-0006 amendment), so reorder
   * DEGRADES to a head-set: activate orderedIds[0] (skipped when that row is
   * already active) and let the service's `active DESC, time_updated DESC`
   * read order stand for the standbys. `orderedIds` is still validated as a
   * permutation of the provider's rows first (unknown id →
   * CredentialNotFoundError; duplicates/length mismatch → Error).
   */
  async reorder(providerId: string, orderedIds: string[]): Promise<CredentialMeta[]> {
    this.assertWritable('reorder');
    const rows = this.currentView().get(providerId) ?? [];
    const rowIds = new Set(rows.map((r) => r.id));
    const seen = new Set<string>();
    for (const id of orderedIds) {
      if (!rowIds.has(id)) throw new CredentialNotFoundError(id);
      if (seen.has(id)) throw new Error(`reorder: duplicate credential id '${id}'`);
      seen.add(id);
    }
    if (seen.size !== rows.length) {
      throw new Error(`reorder: expected ${rows.length} credential ids for provider '${providerId}', received ${seen.size}`);
    }
    const headId = orderedIds[0];
    const head = rows.find((r) => r.id === headId);
    if (head && !head.active) {
      await this.activate(headId);
    } else {
      this.invalidate();
    }
    return this.listCredentials(providerId);
  }

  async rename(credentialId: string, label: string): Promise<CredentialMeta> {
    this.assertWritable('rename');
    await this.callService('rename', (cfg) => this.http(cfg, 'PATCH', API.rename(credentialId), BODIES.rename(label)));
    const known = this.findRow(credentialId);
    this.invalidate();
    return known ? { ...rowToMeta(known), label: label || undefined } : { id: credentialId, providerId: '(unknown)', type: 'api', active: false, routable: false };
  }

  async disconnect(credentialId: string): Promise<void> {
    this.assertWritable('disconnect');
    await this.callService('disconnect', (cfg) => this.http(cfg, 'DELETE', API.disconnect(credentialId)));
    this.invalidate();
  }

  async beginOAuth(): Promise<unknown> {
    throw new CapabilityUnsupportedError('beginOAuth', 'OAuth is excluded from every credential store');
  }

  async completeOAuth(): Promise<CredentialMeta> {
    throw new CapabilityUnsupportedError('completeOAuth', 'OAuth is excluded from every credential store');
  }

  /** Any console credential action calls this (Decision 3 — no zombie keys). */
  invalidate(): void {
    this.view = null;
    this.viewAt = 0;
    this.integrations = null;
  }

  credentialsOverview(): CredentialOverview[] {
    const out: CredentialOverview[] = [];
    for (const [providerId, rows] of this.currentView()) {
      out.push({
        providerId,
        total: rows.length,
        routable: rows.filter((r) => r.routable).length,
        activeCredentialId: rows.find((r) => r.active && r.routable)?.id ?? null,
      });
    }
    return out;
  }

  /** Class-only — factory/test cleanup of the readonly handle. */
  close(): void {
    try {
      this.db.close();
    } catch {
      // already closed — best effort
    }
  }

  // --- internals -----------------------------------------------------------

  private assertWritable(method: string): void {
    if (!this.writable) {
      throw new CapabilityUnsupportedError(method, 'cli-absent-db-present'); // factory-built readonly variant
    }
  }

  private routableRows(providerId: string): OpencodeV2Row[] {
    return (this.currentView().get(providerId) ?? []).filter((r) => r.routable);
  }

  private findRow(credentialId: string): OpencodeV2Row | null {
    for (const rows of this.currentView().values()) {
      const hit = rows.find((r) => r.id === credentialId);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * Post-write confirmation for connect/key: the credential COMMIT can trail the
   * HTTP response (observed), so poll the sqlite view ~2.2 s for a row id that
   * was not there before the POST. Cheap (local reads), never blocks longer
   * than the backoff horizon.
   */
  private async waitForNewRow(integrationId: string, priorIds: ReadonlySet<string>): Promise<OpencodeV2Row | null> {
    for (const waitMs of [0, 600, 1600]) {
      if (waitMs) await this.sleep(waitMs);
      this.invalidate();
      const hit = (this.currentView().get(integrationId) ?? []).find((r) => !priorIds.has(r.id));
      if (hit) return hit;
    }
    return null;
  }

  private currentView(): Map<string, OpencodeV2Row[]> {
    if (!this.view || this.now() - this.viewAt >= this.ttlMs) return this.refreshView();
    return this.view;
  }

  /** Re-query the credential table (the open handle is retained; busy_timeout bounds blocking). */
  private refreshView(): Map<string, OpencodeV2Row[]> {
    let raw: unknown[];
    try {
      raw = this.db.query(SELECT_CREDENTIALS).all();
    } catch (e) {
      throw new StoreUnreadableError('cannot_open', `credential read failed: ${msgOf(e)}`, this.dbFile);
    }
    const view = new Map<string, OpencodeV2Row[]>();
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = asString(rec.id);
      const integrationId = asString(rec.integration_id);
      if (!id || !integrationId) continue; // structurally unusable row — loud via overview count anyway
      const value = mapValue(rec.value);
      // P2-2: shape assertions — non-coercible active/time_updated is a loud
      // schema drift, never a silent false-active or dropped timestamp.
      const active = coerceActive(rec.active, id, this.dbFile);
      const timeUpdated = coerceTimeUpdated(rec.time_updated, id, this.dbFile);
      const row: OpencodeV2Row = {
        id,
        integrationId,
        label: asString(rec.label) ?? null,
        type: value.type,
        ...(value.key !== undefined ? { key: value.key } : {}),
        active,
        timeUpdated,
        routable: value.type === 'api' && typeof value.key === 'string' && value.key.length > 0,
      };
      const bucket = view.get(integrationId);
      if (bucket) bucket.push(row);
      else view.set(integrationId, [row]);
    }
    this.view = view;
    this.viewAt = this.now();
    return view;
  }

  /**
   * The provider ids this sink will accept a credential write for — the registry
   * `resolveIntegrationId()` consults, UNIONED with the ids declared in the OCR
   * defs file: an unmatched write self-heals via the materialize → reload path
   * (boot-registered ids become resolvable), so a declared id IS writable and
   * the gate must say so — the "gates can never disagree with the 409" contract
   * holds through the reload path, not despite it.
   * Empty array = the registry itself was unreachable: callers must read that as
   * UNKNOWN and not disable anything (a false refusal is worse than a real 409).
   */
  async listIntegrationIds(): Promise<string[]> {
    try {
      return [...new Set([...(await this.integrationIds()), ...this.declaredProviderIds()])];
    } catch {
      return [];
    }
  }

  /**
   * Provider ids declared in the OCR defs file's `providers` map — the ids a
   * materialization + reload can register upstream. Read errors (no file,
   * junk) = empty, never fatal.
   */
  private declaredProviderIds(): string[] {
    return Object.keys(readProviderDefsFile(this.paths)?.providers ?? {});
  }

  private reloadInFlight: Promise<boolean> | null = null;

  /**
   * Ask the service to re-read config files (`POST /api/location/reload`, 204).
   * Live probe on the operator's 2.0.15: a just-written def is absent from
   * GET /api/integration, appears after this call, disappears (def removed +
   * reload). Returns false when the endpoint refuses/fails — older builds simply
   * 404, and the caller then falls through to the honest unmatched refusal.
   * Bounded: exactly ONE reload per unmatched write attempt, never on the happy path.
   * Single-flight: the endpoint is GLOBAL and blocks ~2.4 s per call, so
   * concurrent misses SHARE one in-flight reload instead of stacking POSTs
   * (each queued reload delays every other caller's swap — operator-observed
   * contention 2026-10-13). A caller that joins mid-flight can have its def miss
   * the shared reload's config read; its +7 s poll horizon usually still lands,
   * and the next attempt's fresh reload covers the pathological case.
   */
  private reloadConfiguration(): Promise<boolean> {
    if (!this.reloadInFlight) {
      this.reloadInFlight = this.reloadOnce().finally(() => {
        this.reloadInFlight = null;
      });
    }
    return this.reloadInFlight;
  }

  private async reloadOnce(): Promise<boolean> {
    try {
      await this.callService('reloadConfig', (cfg) => this.http(cfg, 'POST', API.reload()));
      this.integrations = null; // the registry just changed upstream
      return true;
    } catch {
      return false;
    }
  }

  private async integrationIds(): Promise<string[]> {
    if (this.integrations && this.now() - this.integrations.at < this.ttlMs) return this.integrations.ids;
    const json = await this.callService('listIntegrations', (cfg) => this.http(cfg, 'GET', API.integrations()));
    const ids = extractIntegrations(json).map((i) => i.id);
    this.integrations = { ids, at: this.now() };
    return ids;
  }

  /** auth-path providerId -> v2 integration id: exact, then case-insensitive; unmatched is typed for reconcile (B3). */
  private async resolveIntegrationId(providerId: string): Promise<string> {
    const match = (ids: string[]): string | undefined => {
      const exact = ids.find((i) => i === providerId);
      if (exact) return exact;
      const target = providerId.toLowerCase();
      return ids.find((i) => i.toLowerCase() === target);
    };
    let current = await this.integrationIds();
    const hit = match(current);
    if (hit) return hit;
    // The service registers config-declared providers when it LOADS config, and a
    // running instance loads it at boot — so an id missing here may simply be a def
    // the service has not re-read yet. Reload once, then POLL the refreshed
    // registry (the swap is async upstream); a true unknown id still lands in the
    // honest 409 below.
    // Escalated rounds: a reload queued BEHIND another caller's reload can read
    // config before our def-write lands (observed live 2026-10-13: fresh def
    // missed round-1's window, succeeded on the very next attempt). One more
    // reload+poll round before the honest verdict makes the FIRST gesture succeed.
    for (let round = 0; round < RELOAD_ROUNDS; round++) {
      if (round) await this.sleep(1200); // let any pending swap settle before re-reloading
      if (!(await this.reloadConfiguration())) break; // unsupported/refused: no second round
      for (const waitMs of RELOAD_POLL_SCHEDULE_MS) {
        await this.sleep(waitMs); // sleep BEFORE querying: the swap never lands at +0 ms
        this.integrations = null; // each poll must re-hit the service
        current = await this.integrationIds();
        const healed = match(current);
        if (healed) return healed;
      }
    }
    throw new IntegrationUnmatchedError(providerId, current);
  }

  /**
   * One service call with retry: on failure, RE-READ service.json
   * (password rotation / port drift — discoverOpencodeServiceConfig is uncached) and
   * retry once; the second failure surfaces as WriteFailedError.
   */
  private async callService(label: string, fn: (cfg: OpencodeV2ServiceConfig) => Promise<unknown>): Promise<unknown> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const cfg = await discoverOpencodeServiceConfig(this.paths, this.env, this.runServiceStatus);
      if (!cfg) {
        lastError = new Error('no opencode v2 service config (OPENCODE_SERVER_PASSWORD / service.json absent)');
        continue;
      }
      try {
        return await fn(cfg);
      } catch (e) {
        if (e instanceof IntegrationUnmatchedError) throw e; // not a transport problem — retrying cannot help
        lastError = e;
      }
    }
    throw new WriteFailedError(label, msgOf(lastError), lastError);
  }

  private async http(cfg: OpencodeV2ServiceConfig, method: string, route: string, body?: unknown): Promise<unknown> {
    // Security P2-1: never hand raw keys (or the Basic password) to a
    // non-loopback plaintext HTTP target. Refused BEFORE any fetch — every
    // HTTP call of this store (incl. the integration-list GET a write needs)
    // carries credentials, so the refusal covers all verbs. sqlite reads are
    // unaffected. The reason token lands in the WriteFailedError message and
    // from there into reconcile excluded / push failed[] — machine-readable.
    if (cfg.targetPolicy === 'insecure_remote') {
      throw new Error(
        `insecure_remote_target: refusing ${method} ${route} against non-loopback plaintext HTTP service (${cfg.baseUrl}) — bind the service URL to loopback or https`
      );
    }
    const init: RequestInit = {
      method,
      // P3-4: no automatic redirect following (a 3xx is refused below, never
      // re-issued with the key against the Location target).
      redirect: 'manual',
      headers: {
        Authorization: cfg.authHeader,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      // P3-3: every admin-served v2 call is bounded — a hung service must not
      // hold the console request (and the reconcile boot gate) open forever.
      signal: AbortSignal.timeout(ADMIN_HTTP_TIMEOUT_MS),
    };
    let res: Response;
    try {
      res = await this.fetchImpl(`${cfg.baseUrl}${route}`, init);
    } catch (e) {
      if (isTimeoutError(e)) {
        throw new Error(`timeout: ${method} ${route} exceeded ${ADMIN_HTTP_TIMEOUT_MS}ms against ${cfg.baseUrl}`);
      }
      throw e;
    }
    const text = await res.text();
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`redirect_refused: ${method} ${route} -> HTTP ${res.status} (redirects are never followed)`);
    }
    if (!res.ok) {
      // Redact any request-body secret the upstream echoed back BEFORE the
      // 200-char cut — truncating first would let an echo starting near the
      // boundary re-expose key characters (security review, runtime-proven).
      // The method/route/status diagnostic details survive (Decision 1 risk branch).
      throw new Error(`${method} ${route} -> HTTP ${res.status}: ${redactBodySecrets(text, body).slice(0, 200)}`);
    }
    if (!text) return undefined; // 2xx empty body = accepted
    try {
      return JSON.parse(text);
    } catch {
      return undefined; // 2xx non-JSON body = accepted without payload
    }
  }
}

// P3-3: bound for admin-served opencode v2 service calls (writes, integration probes).
const ADMIN_HTTP_TIMEOUT_MS = 8_000;

/** AbortSignal.timeout() surfaces as a TimeoutError-named rejection. */
function isTimeoutError(e: unknown): boolean {
  if (typeof e === 'object' && e !== null && (e as { name?: string }).name === 'TimeoutError') return true;
  return /the operation was aborted due to timeout|timeout expired/i.test(msgOf(e));
}

// ---------------------------------------------------------------------------
// P2-2 value-shape assertions — the row shape IS the contract. A column
// drift (TEXT 'true' in active, garbage time_updated) must fail the whole
// read LOUD (schema_mismatch -> db_unreadable badge), never silently resolve
// a wrong key or drop the row.
// ---------------------------------------------------------------------------

function coerceInteger(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && v.trim() !== '') return Number(v);
  return Number.NaN; // booleans, objects, empty strings, null-ish handled by callers
}

function coerceActive(v: unknown, rowId: string, file: string): boolean {
  if (v === null || v === undefined) return false; // NULL column = inactive (Number-0 parity)
  const n = coerceInteger(v);
  if (!Number.isInteger(n) || (n !== 0 && n !== 1)) {
    throw new StoreUnreadableError(
      'schema_mismatch',
      `credential row ${rowId}: active is not a 0/1 integer (${String(v)})`,
      file
    );
  }
  return n === 1;
}

function coerceTimeUpdated(v: unknown, rowId: string, file: string): number | null {
  if (v === null || v === undefined) return null;
  const n = coerceInteger(v);
  if (!Number.isInteger(n)) {
    throw new StoreUnreadableError(
      'schema_mismatch',
      `credential row ${rowId}: time_updated is not an integer (${String(v)})`,
      file
    );
  }
  return n;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined;
}

function probeColumns(db: OpencodeV2Database, file: string): void {
  const info = db.query('PRAGMA table_info(credential)').all();
  const names = new Set(
    info
      .map((r) => (r && typeof r === 'object' ? asString((r as Record<string, unknown>).name) : undefined))
      .filter((n): n is string => Boolean(n))
  );
  if (names.size === 0) {
    throw new StoreUnreadableError('schema_mismatch', 'table credential does not exist', file);
  }
  const missing = REQUIRED_COLUMNS.filter((c) => !names.has(c));
  if (missing.length > 0) {
    throw new StoreUnreadableError('schema_mismatch', `missing/renamed columns on credential: ${missing.join(', ')}`, file);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
