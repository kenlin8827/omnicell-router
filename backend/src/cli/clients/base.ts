import fs from 'node:fs';
import path from 'node:path';
import { ClientHookKind, ClientHookStatus, ClientUpdateSource, ClientVersionState } from '../types.js';
import { loadConfig, getRuntimeConfigRef } from '../../config/index.js';
import { DEFAULT_GATEWAY_PORT } from '../../config/defaults.js';
import { renameWithRetry } from '../../utils/atomic-write.js';
import { caCertPath } from '../../ingress-proxy/ca.js';
import { liveIngressListenPorts } from '../../ingress-proxy/ports.js';
import type { RouterConfig } from '../../config/types.js';
import { probePathDirs, runCommand } from '../../utils/run-command.js';
import { resolveRuntimeCliCommand } from '../../runtime/metadata.js';
import { getOcrHomeDir } from '../paths.js';
import type { ClientLaunchVerb } from './launcher.js';
/** Last-resort fallback URL when config is unreadable; mirrors the config default. */
export const OCR_DEFAULT_PORT = DEFAULT_GATEWAY_PORT;
export const OCR_DEFAULT_URL = `http://127.0.0.1:${OCR_DEFAULT_PORT}`;
export const OCR_DEFAULT_V1_URL = `${OCR_DEFAULT_URL}/v1`;
import type { ClientAckHandler } from './ack-types.js';

export const OCR_WATERMARK = 'omnicell-router-managed';

/**
 * Port the gateway actually listens on — config.yaml `port` is the single
 * source of truth (backend/src/index.ts listens on loadConfig().port). Client
 * hooks and daemon tooling MUST derive base URLs from here so what they write
 * always matches the running gateway. OCR_DEFAULT_PORT stays only as a
 * last-resort fallback for when config is unreadable (bare CLI outside a repo).
 */
export function defaultGatewayPort(): number {
  try {
    const port = loadConfig().port;
    return Number.isFinite(port) && port > 0 ? port : OCR_DEFAULT_PORT;
  } catch {
    return OCR_DEFAULT_PORT;
  }
}

/**
 * The gateway URL a client should be pointed at — VERIFIED, not assumed.
 *
 * `loadConfig().port` is the config's answer, but it is not always the port the
 * gateway is serving on: `bun run dev` boots with `PORT=4700` while the config may
 * still say 3000, and an installed desktop sidecar may be squatting 4000 with its
 * own key set. Writing an unverified port into a client's model profile produces
 * an agent that 401s on every turn, which is worse than a setup that says it could
 * not find the gateway.
 *
 * Candidates are tried in order and the winner must answer an AUTHENTICATED
 * `GET /v1/models` with 200 — unauthenticated `/v1/models` is public, so a bare
 * reachability probe would happily pick a different instance's gateway.
 */
export async function resolveGatewayBaseUrl(
  apiKey?: string,
  options: { timeoutMs?: number } = {},
): Promise<{ url: string; port: number; reachable: boolean }> {
  const ports: number[] = [];
  const push = (value: unknown) => {
    const port = Number(value);
    if (Number.isFinite(port) && port > 0 && port < 65536 && !ports.includes(port)) ports.push(port);
  };
  // The sidecar's own advertised port first: it is written at boot, so it is the
  // one number that cannot be stale relative to the process answering right now.
  try {
    const info = JSON.parse(fs.readFileSync(path.join(getOcrHomeDir(), 'ocr.info.json'), 'utf8')) as { port?: number };
    push(info.port);
  } catch {
    /* no sidecar info: fall through to config/env */
  }
  push(process.env.PORT);
  try {
    push(loadConfig().port);
  } catch {
    /* unreadable config: DEFAULT_GATEWAY_PORT still applies */
  }
  push(DEFAULT_GATEWAY_PORT);

  const timeoutMs = options.timeoutMs ?? 1500;
  for (const port of ports) {
    const url = `http://127.0.0.1:${port}`;
    try {
      const res = await fetch(`${url}/v1/models`, {
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      // Without a key nothing can be distinguished, so any 200 is the best answer available.
      if (res.ok || (!apiKey && res.status === 401)) return { url, port, reachable: res.ok };
    } catch {
      /* not listening: try the next candidate */
    }
  }
  return { url: `http://127.0.0.1:${ports[0] ?? DEFAULT_GATEWAY_PORT}`, port: ports[0] ?? DEFAULT_GATEWAY_PORT, reachable: false };
}

/** Strip json comments (line and block) without external dependency */
export function stripJsonComments(jsonStr: string): string {
  return jsonStr
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^\\:])\/\/.*$/gm, '$1');
}

export function safeReadJson(filePath: string): any {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const cleaned = stripJsonComments(raw);
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

export function safeWriteJson(filePath: string, data: any): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const content = JSON.stringify(data, null, 2) + '\n';
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    renameWithRetry(tmpPath, filePath);
  } catch (e) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw e;
  }
}

export function createBackup(filePath: string): string | null {
  const backupPath = `${filePath}.bak.ocr`;
  // The FIRST snapshot is the operator's original: a re-setup (model change,
  // port move, console re-apply) reads an already-hooked file, and recopying
  // it would make teardown restore the hook itself. Keep the pristine copy —
  // a client teardown restores it and then deletes it; the harness writers
  // share this helper and keep it as their own pre-image.
  if (!fs.existsSync(filePath) || fs.existsSync(backupPath)) return null;
  try {
    fs.copyFileSync(filePath, backupPath);
    return backupPath;
  } catch {
    return null;
  }
}

export function restoreBackup(filePath: string): boolean {
  const backupPath = `${filePath}.bak.ocr`;
  if (!fs.existsSync(backupPath)) return false;
  try {
    fs.copyFileSync(backupPath, filePath);
    fs.unlinkSync(backupPath);
    return true;
  } catch {
    return false;
  }
}

/** Setup-result fragment naming the snapshot — only when one actually exists. */
export function describeBackup(filePath: string): string {
  const backupPath = `${filePath}.bak.ocr`;
  return fs.existsSync(backupPath) ? ` Backup at ${backupPath}` : '';
}

export interface ClientActionResult {
  success: boolean;
  /** Human-readable detail (English, backend-side); the console prefers the reasonCode template when one is mapped. */
  message: string;
  /** Machine-readable failure reason for console i18n mapping (absent = no dedicated key — the raw message shows). */
  reasonCode?: string;
  /** Template params for the reasonCode's i18n string. */
  params?: Record<string, string>;
  /** Advise-only findings from a SUCCESSFUL setup (CA trust, listener state). */
  warnings?: ClientActionWarning[];
  /** True when the client requires the user to paste the API key into its own SecretStorage UI. */
  secretStoragePending?: boolean;
}

/**
 * Non-blocking post-setup advisories: the setup itself succeeded and wrote the
 * artifact, but the hooked client will still fail at USE time until the
 * advisory is fixed. Rendered as a warning (never an error) so a launcher is
 * never withheld because the operator still has to import the CA.
 *
 * Vocabulary ownership is split: these core codes are shared by every hook and
 * localized by core. A hook that introduces its OWN code declares its text in
 * the owning package manifest's `warningLabels` (locale map), and the renderers
 * read it from there — the plugin keeps its wording, the host keeps rendering.
 * `(string & {})` keeps the core codes autocompleted while letting a package
 * code through.
 */
export type CoreWarningCode =
  | 'ca_not_trusted'
  | 'ca_trust_unknown'
  | 'proxy_not_running'
  | 'ide_running'
  | 'ide_truststore_readonly'
  | 'exclusive_teardown';

export interface ClientActionWarning {
  /** A `CoreWarningCode`, or a code the owning plugin declared in `warningLabels`. */
  code: CoreWarningCode | (string & {});
  /** Template params, filled into the resolved text's `{name}` slots. */
  params?: Record<string, string>;
}

/** Resolve a package-declared advisory text (`manifest.warningLabels`) for the
 *  CLI: English first, then the first declared locale; `{name}` slots filled
 *  from `params`. Undefined means the package declared no text for the code and
 *  the caller must fall back. */
export function pluginWarningText(
  labels: Record<string, string | Record<string, string>> | undefined,
  code: string,
  params?: Record<string, string>
): string | undefined {
  const label = labels?.[code];
  const text =
    typeof label === 'string' ? label : label ? (label['en-US'] ?? label['en'] ?? Object.values(label)[0]) : undefined;
  if (!text) return undefined;
  if (!params) return text;
  let out = text;
  for (const [k, v] of Object.entries(params)) out = out.split(`{${k}}`).join(v);
  return out;
}

export interface ClientAdapter {
  /** Any string id the package declares (ADR-0027: dynamic registration —
   *  `plugin-adapters.ts` refuses only core and retired ids). Core hooks type
   *  their literals through `CORE_ADAPTERS`' `CoreClientId` keys. */
  name: string;
  displayName: string;
  /** Where the hook lands; the registry stamps it into every status row. */
  hookKind: ClientHookKind;
  /**
   * Brand asset key the console draws for this hook (`assets/brands/<icon>.svg`
   * or `<icon>.color.svg`). Defaults to `name`, which is right for a hook whose
   * id IS the product (`opencode`, `claude`, …); a hook whose id describes a
   * MECHANISM (`cursor-proxy`, `opencode-gateway`) declares the product it
   * drives. Declared here so the console never carries a client→logo table.
   */
  icon?: string;
  /**
   * Hook ids this hook MUTUALLY EXCLUDES: setting this hook up tears any
   * hooked sibling down once this hook's own setup succeeds (rolling this hook
   * back if that teardown fails), and the registry applies the same rule when
   * one of the listed ids is set up (both directions need only ONE side to
   * declare). Only ids that can actually be installed are legal; the pairing
   * is consulted by the generic `setupClient` logic — never hardcoded per id.
   */
  exclusiveWith?: readonly string[];
  /**
   * Bare product name, for a surface whose context already implies the variant
   * (the Clients tab header shows `OpenCode`, the flat overview list shows
   * `OpenCode (Proxy Mode)`). Absent = `displayName` everywhere.
   */
  shortName?: string;
  /**
   * Oldest CLI release whose config contract this adapter's writes still
   * honor — the compatibility floor, NOT the newest verified version. Set
   * together with `versionCmd`; absent = no version gate for this client.
   */
  minVersion?: string;
  /** Command whose output reports the installed CLI version (e.g. `['kimi', '--version']`). */
  versionCmd?: string[];
  /**
   * Where the NEWEST PUBLISHED version of this client can be read. Declared by
   * the hook, because "where does this vendor publish releases" is vendor
   * knowledge — the engine only knows how to read a release source it is
   * given, and a vendor changing channels must be a hook/package release
   * (ADR-0042's split). Absent = this client has no verifiable release channel
   * and the console shows no update chip at all, rather than guessing one.
   */
  updateSource?: ClientUpdateSource;
  getConfigPath(): string;
  /** Async by contract: adapters may probe external processes (e.g. `opencode service get env`); never block the event loop. */
  getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>>;
  /**
   * Model slots: slotKey → model id | 'auto' (intelligent routing default).
   * Only slots present in the record are written; absent slots stay untouched
   * (the plain `ocr setup` CLI command passes no models). apiKey (optional):
   * gateway-issued key to write into the client's auth field.
   */
  setup(options?: {
    port?: number;
    models?: Record<string, string>;
    apiKey?: string;
    /** Context window tokens written to the client's context-management envs (claude: CLAUDE_CODE_MAX_CONTEXT_TOKENS + CLAUDE_CODE_AUTO_COMPACT_WINDOW) */
    contextWindow?: number;
    /** Extra concrete models to expose in the client's model switcher (adapters that publish a model list) */
    extraModels?: string[];
    /** Virtual tier entries to inject (follow mode): the subset of auto/lite/plus/pro/ultra the selected key's policy admits. Absent = the adapter's default block (all five where it injects any). */
    virtualModels?: string[];
    /** Effective agent bindings: agent/role name → resolved modelRef ('auto' = inherit the default model), written by the adapters that carry agent bindings. */
    agentModels?: Record<string, string>;
    /** Family adapters: hook ONLY this product (an id from `getStatus().products`); absent = every detected product. Single-product adapters ignore it. */
    product?: string;
    /**
     * The operator was TOLD the client is running and chose to hook anyway.
     * An adapter that positively detects a live process refuses with
     * `reasonCode: 'ide_running'` unless this is set: the write itself is not
     * wrong, it is just undone when the IDE exits and rewrites its settings
     * from memory. Absent = a live client is a hard stop.
     */
    acknowledgeRunning?: boolean;
  }): Promise<ClientActionResult>;
  /** Family adapters take the same optional `product` selector — teardown ONE
   *  product (the other, still-hooked one keeps its hook) or all of them.
   *  `acknowledgeRunning` carries the same consent as {@link setup}: a restore
   *  performed under a live IDE is overwritten when it exits. */
  teardown(options?: { product?: string; acknowledgeRunning?: boolean }): Promise<ClientActionResult>;
  /**
   * Passthrough launch verbs this hook publishes (`ocr cursor`,
   * `ocr antigravity-cli`) — see `launcher.ts`. Declared here, not in the CLI: a
   * packaged adapter must be able to add a launch command, and the console's
   * copy hint plus the generated help text both read THIS list.
   * Absent = this hook publishes no runnable script.
   */
  launchVerbs?(): ClientLaunchVerb[];
  /**
   * Set false when this config hook writes no per-model catalog metadata, so a
   * pool-rebuild metadata refresh would be a no-op or disruptive (BrowserKitten's
   * bridge state requires an extension reload). Default: true for config hooks.
   */
  modelMetadataSync?: boolean;
  /**
   * Extra model ids this hook materializes or derives metadata from beyond the
   * console's recorded selection (e.g. appended official catalog rows,
   * untouched config slot envs). Unioned into the auto-sync metadata fingerprint.
   */
  modelMetadataIds?(): Promise<string[]> | string[];
  /**
   * Plugin id that owns this client's MODEL SURFACE, when that surface is not
   * the hook's own config (a `client-gateway` package's catalog editor).
   * Declared by the adapter, so the console never carries a client→plugin
   * table of its own. Absent = the client has no gateway-owned catalog.
   */
  catalogPlugin?: string;
  /**
   * Re-materialize the model surface this hook publishes, after the console
   * saved `catalogPlugin`'s config (new list mode, re-followed key). Called by
   * the plugin-config save route for every adapter that declares that plugin.
   *
   * Only for surfaces that are MATERIALIZED outside the plugin's own files: it
   * must be a no-op (or an honest "nothing to refresh") on a machine where the
   * hook was never applied — a settings save must never provision a client.
   */
  refreshModelSurface?(): Promise<ClientActionResult>;
  /**
   * Optional inbound ack for a bridge/script this adapter wrote INSIDE the
   * client's own runtime (plugin-contributed adapters use this hook). The
   * generic `POST /api/client-bootstrap/:client/ack` route dispatches to the
   * client ack registry; the plugin host registers this method's handler
   * there at load time (transactionally, alongside the adapter). Core adapters
   * are mapped in `core-ack-handlers.ts`. Absent = the client
   * accepts no inbound acks.
   */
  handleClientAck?: ClientAckHandler;
}

/** One version probe's answer: the version (when it could be read) plus what
 *  the probe actually learned. See `ClientVersionState`. */
export interface ClientVersionProbe {
  state: ClientVersionState;
  version: string | null;
}

/** Version-probe cache: one entry per command. Stale-while-revalidate: an
 *  existing entry (fresh or past VERSION_PROBE_TTL_MS) answers instantly and
 *  a past-TTL entry triggers a background re-probe, so status reads never pay
 *  the subprocess spawn again after the first call; only a cold cache blocks.
 *  CLI versions don't churn, and failures cache like successes. */
const versionProbeCache = new Map<string, { probe: ClientVersionProbe; at: number; probing?: Promise<ClientVersionProbe> }>();
const VERSION_PROBE_TTL_MS = 10 * 60 * 1000;

function runVersionProbe(cmd: string[]): Promise<ClientVersionProbe> {
  return (async () => {
    // POSIX probe PATH: a gateway launched by the desktop shell or a daemon
    // inherits a minimal GUI PATH, so the CLI dirs (`~/.local/bin`, Homebrew,
    // nvm…) the operator's CLIs actually live in are searched explicitly.
    // The shared runtime table resolves a bare command to its installed executable
    // (PATH, package-manager/installer homes, desktop-bundled launchers) so a CLI that
    // lives off PATH is probed instead of answered `missing`.
    const executable = resolveRuntimeCliCommand(cmd[0]) ?? cmd[0];
    const { ok, stdout, notFound } = await runCommand(executable, cmd.slice(1), 5000, { pathDirs: probePathDirs() });
    // Keep a prerelease/build suffix (`1.0.0-preview.1`) — dropping it turns a distinct
    // preview install into a fabricated release version.
    const version = ok
      ? stdout.match(/\d+(?:\.\d+)+(?:[-+][0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?/)?.[0] ?? null
      : null;
    // A command that is simply not there is the ONLY thing that may be called
    // "not installed"; a broken install (a shim whose package is gone), a
    // deadline or a non-zero exit all leave the question open.
    const probe: ClientVersionProbe = version
      ? { state: 'ok', version }
      : notFound
        ? { state: 'missing', version: null }
        : { state: 'unknown', version: null };
    versionProbeCache.set(cmd.join(' '), { probe, at: Date.now() });
    return probe;
  })();
}

/**
 * Probe the installed CLI version by running the adapter's version command.
 * Returns the first `major[.minor[.patch…]]` token in the output (CLI banners
 * are prose — "kimi version 2.4.1") plus what the probe actually learned:
 * `missing` (no such command) / `unknown` (it ran and told us nothing).
 */
export function probeClientVersionState(cmd: string[]): Promise<ClientVersionProbe> {
  const key = cmd.join(' ');
  const hit = versionProbeCache.get(key);
  if (!hit) return runVersionProbe(cmd); // cold cache: the one blocking call
  if (Date.now() - hit.at >= VERSION_PROBE_TTL_MS && !hit.probing) {
    // Deduplicate concurrent refreshes: everyone answers the stale value
    // while one background probe runs.
    hit.probing = runVersionProbe(cmd).finally(() => { hit.probing = undefined; });
  }
  return Promise.resolve(hit.probe);
}

/**
 * The installed version or null — the shape `ClientAdapterHost.probeVersion`
 * has always returned, so a package written against it keeps working. Callers
 * that must tell "not installed" from "could not tell" use
 * {@link probeClientVersionState}.
 */
export async function probeClientVersion(cmd: string[]): Promise<string | null> {
  return (await probeClientVersionState(cmd)).version;
}

/**
 * Client-facing ingress-proxy endpoint derived from the runtime config
 * snapshot. It carries no credential: the inbound proxy authenticates nobody
 * and binds loopback only (ADR-0008 §3), so there is nothing to authenticate
 * and a launcher must never embed a key in the proxy URL.
 */
export interface IngressProxyEndpoint {
  url: string;
  port: number;
  caPath: string;
}

/**
 * Effective ingress-proxy endpoint from the runtime config snapshot; null
 * when the ingress proxy is disabled or the config is unreadable.
 */
export function resolveIngressProxyEndpoint(): IngressProxyEndpoint | null {
  let cfg: RouterConfig | undefined;
  try {
    cfg = getRuntimeConfigRef() || loadConfig();
  } catch {
    return null;
  }
  const fp = cfg?.ingressProxy;
  if (!fp || fp.enabled !== true) return null;
  const port = liveIngressListenPorts(fp).port;
  // `host` is a LISTEN address — the client-facing URL must stay reachable
  // from the client on the same machine, so wildcard binds normalize to loopback.
  const host = !fp.host || fp.host === '0.0.0.0' || fp.host === '::' ? '127.0.0.1' : fp.host;
  return {
    url: `http://${host}:${port}`,
    port,
    caPath: caCertPath(fp.caDir),
  };
}


