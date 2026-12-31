import type http from 'node:http';
import type net from 'node:net';

import type { CallCredential, UpstreamEventContext } from '../providers/base.js';
import type { ModelRegistration } from '../config/types.js';
import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from '../types/openai.js';
import type { ClientAdapter } from '../cli/clients/base.js';
import type { QuotaAdapterContext, QuotaProbeOutcome } from '../quota/types.js';
import type { ProviderConfig } from '../config/types.js';
import type { AccessTap } from '../ingress-proxy/access-log.js';
import type { EgressVerdict, PluginEgressMode } from '../utils/proxy.js';

/**
 * OCR plugin system: vendor-specific protocol knowledge (native
 * transports, signing chains, vendored vendor binaries) lives in USER-INSTALLED
 * plugins, never distributed by OCR core. Four extension axes today:
 * 'model-service' (outbound provider executors), 'client-gateway' (inbound
 * native-protocol gateways, ADR-0017), 'client-adapter' (a Client Hub hook,
 * ADR-0027).
 *
 * A package declares ONE OR MORE of them through `parts` (ADR-0028). The axes
 * are independent capabilities, not a taxonomy of package kinds, so a single
 * install can legitimately fill more than one slot — OpenCode proxy mode is an
 * ingress hook (client-adapter) AND the traffic owner on the claimed hosts
 * (client-gateway), and splitting it into two packages forced the operator to
 * install one to make the other work. `type` remains as the single-part
 * shorthand; a package never declares both.
 *
 * Trust boundary: a plugin is executable code loaded from the operator's
 * plugin directory — installing it IS the authorization. The host passes
 * credentials INTO the plugin per call (never hands over the credential
 * store); the plugin owns derived-token caching (its ProviderAccessToken
 * layer) and returns a plain LLMProvider so routing/breakers/captures work
 * with zero special cases.
 */

import type { EngineDef } from '../local/engines.js';

/** The four extension axes a plugin can occupy (ADR-0017 / ADR-0027 /
 *  ADR-0049). */
export type PluginType = 'model-service' | 'client-gateway' | 'client-adapter' | 'local-engine';

/**
 * The fourth extension axis (ADR-0049): a LOCAL-ENGINE part. Its
 * contribution is one `EngineDef` handed to the local engine registry —
 * catalog facts, asset matching, and the `EngineRuntime` behaviors
 * (serve gate, spawn plan, operator profile). The part declares no wires,
 * hosts or egress: those belong to HTTP-traffic axes, and an engine owns
 * no traffic. The engine's BINARIES are not package content — they
 * download through the declared `resolveRelease`/`matchAssets` into the
 * core engines root, so the package stays a small declaration artifact
 * and the operator's install records survive an uninstall.
 */

/** The outbound egress a package declares for the traffic it owns (ADR-0018
 *  precedence step 3). `inherit` — the spelling of "absent" — means the
 *  catch-all row / the provider-model split still decides, so declaring an egress
 *  changes no routing.
 *
 *  Same three-state choice the operator's settings switch and a model-service
 *  package's `host.fetch` argument speak; there is ONE type for all of them
 *  (`PluginEgressMode`), because a second structural declaration would drift the
 *  moment either side grew a member (the rule `GatewayRelayTap` follows). The
 *  word "claim" is deliberately absent from this name: only a client-gateway
 *  claims hosts (ADR-0017), while every package that owns traffic declares a
 *  egress. */
export type PluginDeclaredEgress = PluginEgressMode;

/** The inbound ingress a client gateway asks for one of its claimed hosts
 *  (ADR-0018 Revision 7). Two states only, because "no opinion" is the absent
 *  hook (or `undefined`), which keeps the claim's historical default (decrypt):
 *  `intercept` = the package (or the built-in universal gateway behind it) reads
 *  the decrypted traffic; `passthrough` = the package owns nothing decrypted on
 *  this host, so the connection is a blind tunnel. */
export type PluginDeclaredIngress = 'intercept' | 'passthrough';

/**
 * One slot a package fills. `wires` belongs to a model-service part, `hosts`
 * and `egress` to a client-gateway part; a client-adapter part carries none of
 * them (its contribution is a Client Hub hook, not a wire or a claim).
 */
export interface PluginPart {
  type: PluginType;
  /** Per-axis plugin contract version (ADR-0036 Amendment 6). Required on each
   *  part of a multi-part manifest unless the manifest uses the legacy
   *  top-level `apiVersion` spelling (never both). */
  apiVersion?: number;
  /** Wire names this part provides executors for (e.g. ['qoder']).
   *  Required non-empty on a model-service part, rejected elsewhere. */
  wires?: string[];
  /** SNI hosts this part claims on the ingress proxy. Required non-empty on a
   *  client-gateway part, rejected elsewhere. */
  hosts?: string[];
  /** Where the bytes of EXACTLY these hosts leave the machine. Vendor knowledge
   *  ("this endpoint is unreachable direct here"), never an address: the
   *  outbound proxy it means is the operator's `config.proxy`. Rejected on a
   *  wildcard claim, which would pin every host on the machine. */
  egress?: PluginDeclaredEgress;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  /** Plugin contract version (ADR-0017 §6, ADR-0036 Amendments 6 & 7): the
   *  surface this package was written against, evaluated per plugin type
   *  against `PLUGIN_AXIS_API[type]`.
   *
   *  - Single-part manifests (`type` declared): required here at the top level.
   *  - Multi-part manifests (`parts` declared): each `part` declares its own
   *    `apiVersion`, and top-level `apiVersion` may be declared as a
   *    compatibility mirror equal to `max(parts[].apiVersion)` so older
   *    gateways see a valid manifest and refuse it cleanly via `contract-too-new`
   *    rather than failing manifest validation. Legacy multi-part packages may
   *    also omit `parts[].apiVersion` and declare top-level `apiVersion` alone.
   *
   *  There used to be a separate `engines: { plugin: <semver window> }` map
   *  beside it; it was removed because it could only ever restate the contract
   *  integer in a second vocabulary. A legacy `engines` key is ignored. */
  apiVersion?: number;
  /** Single-part shorthand (ADR-0028). Present on every one-axis package;
   *  a multi-part package declares `parts` instead and omits this — the two
   *  are mutually exclusive so the manifest never states its axes twice. */
  type?: PluginType;
  /** The slots this package fills, in load order (ADR-0028). Absent = the
   *  single part described by `type`. At most one entry per `type`. */
  parts?: PluginPart[];
  /** Wire names this plugin provides executors for (e.g. ['qoder']).
   *  Single-part form of `parts[].wires`; model-service only. */
  wires?: string[];
  /** SNI hosts this client-gateway claims on the ingress proxy (display
   *  metadata only — the runtime truth is the module's `hosts`). Single-part
   *  form of `parts[].hosts`. */
  hosts?: string[];
  /** Outbound egress for the claimed hosts. Single-part form of `parts[].egress`. */
  egress?: PluginDeclaredEgress;
  /** Plain string, or a locale map ({"zh-CN": …, "en-US": …}) — the console
   *  picks by current UI locale and falls back to en-US / the raw value. */
  description?: string | Record<string, string>;
  /** Operator-facing text for the setup advisories THIS package emits, keyed by
   *  the warning `code` it returns from `setup`/`teardown` (ADR-0017). Same
   *  locale-map convention as `description`; `{param}` slots are filled from the
   *  warning's `params`. Core-owned codes (`ca_not_trusted`, …) keep core
   *  wording — a package declares only codes it introduced. */
  warningLabels?: Record<string, string | Record<string, string>>;
  /** Package-owned client presentation texts (ADR-0027): success toasts, the
   *  card hint, per-reasonCode failure copy and family-card labels — every
   *  string the console used to hardcode per client id. Core must never
   *  string-reference a package client id; the copy travels with the package. */
  clientText?: ClientTextManifest;
  /** Roster sort key among contributed hooks (lower sorts first). Absent =
   *  alphabetical after every ranked hook; the core popularity table
   *  (`utils/popularity.ts`) stays host/core-only. */
  clientRank?: number;
  logo?: string;
  /** Files/directories THIS package writes under `<ocrHome>/`, relative to that
   *  directory (`plugins/workbuddy-auth.json`, `opencode-gateway.env-meta.json`).
   *  The uninstall sweep deletes exactly these, so a package can be removed
   *  without leaving login tokens, session maps or sidecars behind — and without
   *  core guessing at name prefixes.
   *
   *  Enumerated by the AUTHOR because only the package knows what it wrote.
   *  Accepted: a path inside `plugins/`, or a TOP-LEVEL entry whose name starts
   *  with `<id>.` / `<id>-`; a path escaping `<ocrHome>` (`..`, absolute) or a
   *  top-level name not prefixed with this id is a manifest error, so a
   *  declaration can never reach outside what uninstall owns. A path UNDER
   *  `plugins/` that another loaded package ALSO declares (`plugins/clients`,
   *  the shared launcher dir every gateway writes its scripts into) is left in
   *  place on uninstall — the sweep never deletes a sibling's live state. Keep
   *  the legacy-named artifact listed when a file was renamed on disk: an
   *  operator state file renamed would orphan a live login (AGENTS.md "plugin
   *  ids" rule). */
  state?: string[];
  /** Provider presets this plugin can pre-provision (shown on the plugins page). */
  presets?: PluginProviderPreset[];
  /** Release history shown by the console's Plugins page. Entries
   *  are declared NEWEST FIRST; the console renders them in manifest order and
   *  never re-sorts, so a pre-release or a backported fix keeps the author's
   *  placement. Purely presentational: nothing in the loader, router or config
   *  merge reads it. */
  changelog?: PluginChangelogEntry[];
  /** Operator-facing configuration fields (ADR-0017). Flat primitives only —
   *  the console renders the settings form generically from this; values are
   *  stored as a plugin artifact (<pluginsRoot>/config/<id>.json), never in
   *  the frozen config.yaml. */
  configSchema?: PluginConfigField[];
  /** Optional grouping for those fields. Declared ONCE here and referenced by
   *  id from each field (`section`), never repeated per field — a per-field
   *  title would be a drift twin. Rendering order is array order; fields that
   *  name no section render first, ungrouped. */
  configSections?: PluginConfigSection[];
}

/**
 * What a MULTI-PART package's `createPlugin(host)` returns (ADR-0028): one
 * field per part it declared, all produced by the single call. The host calls
 * `createPlugin` ONCE and refuses to load a package whose declared part is
 * missing from the result — a half-registered package would look installed
 * while answering nothing.
 */
export interface PluginEntryResult {
  /** The 'model-service' part (executor factory for `wires`). */
  provider?: ModelServicePlugin;
  /** The 'client-gateway' part (host claims + request handling). */
  gateway?: ClientGatewayPlugin;
  /** The 'client-adapter' part (Client Hub hook). */
  clientAdapter?: ClientAdapter;
  /** The 'local-engine' part (ADR-0049): the engine handed to the registry,
   *  DIRECTLY — like `provider`, `gateway` and `clientAdapter`, this member is
   *  the axis object itself, never a wrapper. */
  engine?: EngineDef;
  /**
   * Environment prerequisites THIS package needs in order to be USEFUL on this
   * machine (ADR-0042) — an installed client at a supported version, a vendor
   * CLI, a JBR `keytool`. Optional; absent means "nothing to check".
   *
   * This is the ONLY environment question the host asks, and it answers with
   * FACTS, not a verdict: it never decides whether the package may load, and it
   * is why the report is a list of codes rather than a boolean. Reporting
   * `unknown` for something the probe could not determine is REQUIRED — the
   * alternative (guessing `missing`) is how a probe turns an operator's
   * perfectly good install into a permanent red badge.
   *
   * Every judgment — WHICH binary, where it lives, whether a version is old
   * enough to matter — belongs to the package. The engine contributes only the
   * execution bound, the cache and the rendering, because it holds no
   * vendor knowledge and must not grow any: a path table or a minimum version
   * in core is a fact that only the package can keep true.
   *
   * Codes resolve through the owning manifest's `warningLabels` (each report
   * carries the `params` its `{name}` slots need), so a probe's copy travels
   * with the package like every other piece of its operator-facing text.
   *
   * Probes run on a console read or an explicit refresh — NEVER during
   * `loadInstalledPlugins()`. They are also read-only: looking at local state
   * only. A probe that dials, starts a daemon or mutates anything is a bug.
   */
  environment?(): Promise<PluginEnvironmentReport[]>;
}

/**
 * One prerequisite's state on this machine (ADR-0042). `unknown` is a
 * first-class answer and the DEFAULT a caller must assume when a probe fails,
 * times out or returns nothing: it renders as "not checked", never as a
 * failure, so a slow machine can never be mistaken for a broken install.
 *
 * `outdated` exists so "installed but not good enough" never has to be spelled
 * `missing`: the two carry different remedies (upgrade vs install), and
 * collapsing them tells the operator to install something that is already
 * there.
 */
export interface PluginEnvironmentReport {
  /** A key of the owning manifest's `warningLabels`. */
  code: string;
  /** Defaults to `unknown` when the package omits it. */
  status?: 'present' | 'missing' | 'outdated' | 'unsupported' | 'unknown';
  /** `{name}` slots for the label text. */
  params?: Record<string, string>;
}

/** One advisory as the console receives it (ADR-0042): the package's report
 *  plus the operator's acknowledgement state. Soft by construction — nothing
 *  here can stop a package from loading. */
export interface PluginEnvironmentAdvisory extends PluginEnvironmentReport {
  /** The operator dismissed this code for the installed VERSION. The badge stops
   *  counting it; the answer itself is still delivered (the panel lists it as
   *  ignored), so an acknowledgement hides a warning without hiding the fact. */
  acknowledged?: boolean;
}

/** One group of operator-facing fields. `advanced` moves the whole group behind
 *  a collapsed disclosure: hidden fields keep their values (the same rule as
 *  `visibleWhen`), so collapsing never discards operator input. */
export interface PluginConfigSection {
  id: string;
  /** Locale-text group heading. Omitted = a visual boundary with no heading. */
  title?: string | Record<string, string>;
  advanced?: boolean;
  /** Optional hint under the heading (the drawer/card shows it as an info
   *  tip). Same locale-map convention as `title`. */
  desc?: string | Record<string, string>;
}

/** The closed widget vocabulary the CONSOLE owns (ADR-0017 §7). A plugin names
 *  a control, never a layout, ordering or markup: 'text' is the default for a
 *  `string`, 'textarea' a multi-line box, 'model' a single model-ref picker
 *  bound to the gateway catalog, 'models' a multi-pick list of model refs,
 *  'mappings' a row table of `[!]client=target[@effort][#label]` mapping specs
 *  (a client's own model id on the left, an OCR model on the right; leading
 *  `!` disables a row without deleting it).
 *  A control that cannot drive the field's type fails the manifest. */
export type PluginConfigControl = 'text' | 'textarea' | 'model' | 'models' | 'mappings' | 'segmented' | 'apiKey';

/** One flat field of a plugin's operator-facing configuration. Primitives
 *  only: the console renders string/number/boolean/string[]/enum inputs
 *  generically. `title`/`desc` follow the manifest locale-map convention. */
export interface PluginConfigField {
  key: string;
  type: 'string' | 'number' | 'boolean' | 'string[]' | 'enum';
  /** Falls back per type when unset or when a stored value fails validation
   *  (string '', number 0, boolean false, string[] [], enum values[0]). */
  default?: string | number | boolean | string[];
  /** number: inclusive bounds. */
  min?: number;
  max?: number;
  /** enum: the allowed values. */
  values?: string[];
  /** enum: value → display label, same string-or-locale-map convention as
   *  `title`. Keys must be declared `values`; an unlabeled value renders raw.
   *  Without this the console can only print machine values ('follow'), which
   *  is the whole point of the map — the value carries operator-facing meaning. */
  enumLabels?: Record<string, string | Record<string, string>>;
  /** Widget override from the closed console vocabulary (see
   *  `PluginConfigControl`). Omitted = the type's default control. */
  control?: PluginConfigControl;
  /** Id of the `configSections` entry this field belongs to. Omitted = the
   *  leading ungrouped block. */
  section?: string;
  /** Display-only predicate: the console shows this field while the referenced
   *  field holds one of the listed values. Exactly one of `equals` / `in`.
   *  The referenced field must be an enum or boolean declared in this schema;
   *  `equals`/`in` values must be part of it. A hidden field is NOT cleared and
   *  NOT skipped by validation/merge — hiding is cosmetic, so toggling a mode
   *  back never loses what the operator entered. */
  visibleWhen?: { key: string; equals?: string | boolean; in?: (string | boolean)[] };
  /** Quick-mode marker: a field the console shows in the settings drawer's
   *  QUICK view (the essentials a typical operator needs). Fields without it
   *  render only in the ADVANCED view. A schema with no `essential` field at
   *  all has no quick view — the drawer skips the toggle and shows everything
   *  (the historical behavior). Pure display, like `visibleWhen`: storage,
   *  validation and merge are untouched either way. */
  essential?: boolean;
  title?: string | Record<string, string>;
  desc?: string | Record<string, string>;
  /** Where the console edits this field. `drawer` (default) = the plugin
   *  settings drawer; `card` = the Client Hub card the hook backs (its catalog
   *  editor), rendered generically from key/control/title/desc/default;
   *  `none` = stored but not edited (dead config for this hook). */
  placement?: 'drawer' | 'card' | 'none';
}

/** Options/result seam shared with opencode/probe.ts (concrete types live there). */
/** What the console hands a vendor web-login flow (ADR-0017 / ADR-0022).
 *
 *  `provider` is the provider-def id the operator is connecting. The console
 *  ALWAYS knows it (it is the route's `:id`), so a plugin that dials its
 *  vendor's login endpoints can hand it to `host.fetch` and let the operator's
 *  proxy split govern sign-in exactly as it governs inference — a login that
 *  has to reach a geo-blocked vendor host needs the same egress a completion
 *  does. Optional only for compatibility with packages written before the
 *  field existed; treat an absent value as "no provider-scoped rule matches". */
export interface PluginWebLoginOptions {
  baseURL: string;
  provider?: string;
}

export interface PluginProbeOptions {
  provider?: string;
  model: string;
  apiKey: string;
  baseURL: string;
  /** Capabilities the caller already knows about the model (from its def).
   *  A plugin probe builds a real request, so a model flag it has to guess is
   *  a model it can mis-test: qoder's probe once hardcoded "not a reasoning
   *  model" and reported 400 for every always-thinking model the gateway
   *  serves fine. Absent = the plugin's own pulled def decides. */
  capabilities?: { reasoning?: boolean; vision?: boolean };
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** One release note of a plugin's `changelog` (manifest presentation only).
 *  `version` need not equal the manifest version — the history keeps the
 *  versions an operator already knows, and the console marks the entry that
 *  matches the installed one. `notes` follows the manifest locale-map
 *  convention and is rendered as markdown. */
export interface PluginChangelogEntry {
  /** Release identifier as the package names it (semver is not required). */
  version: string;
  /** Release date, `YYYY-MM-DD`; display only. Absent = undated entry. */
  date?: string;
  /** Release notes — plain string or BCP-47 keyed map of strings. */
  notes: string | Record<string, string>;
}

/** A provider definition the plugin offers to pre-provision (e.g. one per
 *  region). Registration is ALWAYS an explicit operator action from the
 *  plugins page — the host never writes provider defs on install by itself
 *  (ADR-0010: providers.json is operator-owned). */
export interface PluginProviderPreset {
  presetId: string;
  /** Provider id to author (lowercase slug, becomes the defs-file key). */
  providerId: string;
  /** Human label — plain string or locale map (same contract as description). */
  displayName: string | Record<string, string>;
  /**
   * OCR protocol id (`openai-chat`, `anthropic-messages`, `systemone`, or a bare
   * plugin wire such as `qoder`). Never an SDK package. Older plugin builds
   * may still send the retired spelling on `npm` below.
   */
  protocol: string;
  /** Retired spelling of `protocol`, accepted from older plugin builds. */
  npm?: string;
  baseUrl: string;
  description?: string;
  /** How-to hint shown above the key form in the console add-credential
   *  dialog — plain string or locale map (same contract as displayName).
   *  Plugins use it for "where to get this key" guidance (qoder's PAT) or
   *  fallback-tab explanations (workbuddy: web-login first, pasted token
   *  as fallback). Optional; absent = the dialog renders no hint line. */
  keyHint?: string | Record<string, string>;
}

/** Credential methods the console may offer for this plugin's providers, in
 *  display order; the FIRST entry is the default selection.
 *  - `none` — connect with no OCR credential (the plugin owns login)
 *  - `webLogin` — console web login; requires the webLogin capability below
 *  - `key` — paste a credential
 *  Absent = legacy behavior (the key form always renders, the web tab appears
 *  after it when webLogin exists). */
export type PluginAuthType = 'none' | 'webLogin' | 'key';

/** Chat is the versioned external plugin contract, never the core IR. */
export interface ChatPluginProvider {
  name: string;
  createCompletion(
    request: ChatCompletionRequest,
    model: ModelRegistration,
    upstreamEventContext?: UpstreamEventContext,
    credential?: CallCredential,
    /**
     * Resolved OCR conversation id for this call (`x-session-id`, a minted
     * `sess_…`, or any other resolver result). Present on every routed
     * execution. The capture handle has no session field.
     */
    sessionId?: string,
    /**
     * Client abort signal (client disconnect → cancel upstream). Same contract
     * as `createStream`'s: OPTIONAL in both directions — a host that has no
     * signal passes undefined, a provider that cannot honour it ignores it.
     * The buffered path carries it so a cancelled turn stops generating
     * instead of billing for output nobody reads; the registry drain loop
     * remains the transport-independent cancel either way.
     */
    signal?: AbortSignal,
  ): Promise<ChatCompletionResponse>;
  createStream?(
    request: ChatCompletionRequest,
    model: ModelRegistration,
    upstreamEventContext?: UpstreamEventContext,
    credential?: CallCredential,
    /** Same conversation id as `createCompletion`. */
    sessionId?: string,
    /**
     * Client abort signal (client disconnect → cancel upstream). OPTIONAL in
     * both directions: a host that has no signal passes undefined, a provider
     * that cannot honour it ignores it — the registry drain loop is the
     * transport-independent cancel either way.
     */
    signal?: AbortSignal,
  ): Promise<AsyncIterable<ChatCompletionChunk>>;
}

export interface ModelServicePlugin {
  /** Build the versioned Chat executor for one declared plugin wire. */
  createProvider(config: ProviderConfig): ChatPluginProvider;
  /**
   * Declares that EVERY upstream this wire dials goes through `host.fetch`
   * (ADR-0022). The core then resolves the model-scoped proxy split for the
   * wire exactly as it does for the four built-in transports, so the trace can
   * stamp `egress` honestly instead of leaving it UNKNOWN.
   *
   * Absent = UNKNOWN, never `direct`: a plugin that owns its own socket (a
   * spawned vendor daemon, a child process) is not redirected by the core, so
   * the core must not claim a direction for it.
   *
   * Asking for this declaration is not a contract change — it is a new OPTIONAL
   * member, so a package written before it keeps loading and keeps reporting
   * UNKNOWN.
   */
  dialsViaHostFetch?: boolean;
  /** Model-catalog pull in PullResult shape (auto-pull.ts contract). */
  pullModels?(id: string, opts: { pattern?: string; ids?: string[]; dryRun?: boolean; apiKey?: string }): Promise<{
    httpStatus: number;
    body: Record<string, unknown>;
  }>;
  /** Console Test-button probe (exchange + minimal call). */
  probe?(opts: PluginProbeOptions): Promise<{
    ok: boolean;
    kind: string;
    model?: string;
    latencyMs: number;
    httpStatus?: number;
    authHint?: boolean;
    upstreamBody?: string;
    /**
     * Where this probe's bytes left (ADR-0018 / ADR-0022 vocabulary), read from
     * `host.egressProxyFor` — the no-dial twin of the `host.fetch` the probe
     * already dialed with. Omitting it is legal (UNKNOWN) but pointless for an
     * in-process wire: the core cannot see the hop, so the plugin is the only
     * party that can report it without guessing. A plugin whose child process
     * owns the socket must leave BOTH unset — the core never claims a direction
     * for a dial it did not make.
     */
    egress?: 'direct' | 'proxy';
    /** Redacted `scheme://host:port`; only with `egress: 'proxy'`. */
    egressProxy?: string;
  }>;
  /** Web authorization (device flow) driven from the console connect card —
   *  the plugin is the ONLY owner of its vendor's login protocol; core just
   *  relays start/poll (generic seam, same shape as probe). A done poll
   *  returns the fresh token so the console route can wire it into the
   *  credential store. */
  webLogin?: {
    /** Begin a login session and return the authorize URL for the browser. */
    start(opts: PluginWebLoginOptions): Promise<{ authUrl: string }>;
    /** Poll the in-flight session once. done+token = login finished and the
     *  plugin has already persisted its long-lived token bundle.
     *
     *  `label` is the vendor account's display name, when the plugin can read
     *  it from the account it just authorized. Core uses it ONLY as the initial
     *  name of a NEW credential row (ADR-0006 amendment): a dedup hit keeps the
     *  row's existing label, including an operator-cleared one, and the fixed
     *  machine-login name is never touched. Advisory and best-effort — a login
     *  without it still succeeds, and the row simply stays unnamed. */
    poll(opts: PluginWebLoginOptions): Promise<{ done: boolean; error?: string; token?: string; label?: string }>;
    /** Optional manual completion for off-box authorization: the operator
     *  opens the authorize URL on another machine (or copies a token from the
     *  vendor console) and pastes the resulting token/code back. Absent = the
     *  vendor flow has no user-visible token — the console hides the paste
     *  box and relies on poll alone. `label` follows the same contract as the
     *  poll result above. */
    submit?(opts: PluginWebLoginOptions & { code: string }): Promise<{ ok: boolean; error?: string; token?: string; label?: string }>;
  };

  /** Ordered credential methods for the console connect card (see PluginAuthType). */
  authTypes?: PluginAuthType[];
  /**
   * Optional: is the login this plugin OWNS usable on this machine right now, and
   * what command would fix it?
   *
   * Only meaningful for a plugin that declares `none` (its own login is a door).
   * The console asks this BEFORE rendering that door's connect action, so an
   * unusable login is stated up front instead of after a write. It must be CHEAP —
   * a stat or a cached read, never a network round trip or a spawned process: it
   * runs while a dialog opens.
   */
  localLogin?(providerId: string): { available: boolean; command?: string };
  /**
   * Quota-check capability (ADR-0009 L-e — plugin knowledge layer). A plugin
   * that knows its vendor's usage endpoint declares it here; the quota
   * scheduler covers every provider on the plugin's wire that holds
   * credentials and has no higher-layer coverage (built-in table / built-in
   * adapter / operator `quotaProbes:`). Same contract as QuotaCodeAdapter.
   *
   * Windows SHOULD carry a `nameCode` from the closed console vocabulary
   * (session5h / sessionHours / modelSession / rolling / weekly / weekly7d /
   * modelWeekly / monthly / limit / credits / balance). The code drives both
   * display classes (short-period caps sort ahead of slower burns) and the
   * localized label (i18n `quotaPage.wn.*`); a window without one renders
   * under its raw `name` in the middle class band — functional, but the
   * operator sees the vendor's untranslated wording and loses the
   * period-aware ordering.
   */
  quotaCheck?(ctx: QuotaAdapterContext): Promise<QuotaProbeOutcome>;
  /**
   * Optional: the upstream hosts this plugin talks to for a given provider
   * entry, so the core can build an egress-aware transport for INJECTED
   * seams (`quotaCheck`'s `fetchImpl`) without the plugin naming a proxy.
   *
   * Only needed where the core, not the plugin, owns the call — a plugin that
   * does its own dialing uses `host.fetch` instead. Returned URLs are matched
   * against `proxy.includes` / `proxy.excludes` per call site at dial time, so
   * an entry that spreads work over several origins is still classified
   * correctly, one origin per attempt.
   */
  egressOrigins?(providerId: string, baseURL?: string): readonly string[];
  /** Optional: notified after the operator saves plugin settings; the merged
   *  values arrive pre-validated (same object `host.config()` returns). */
  onConfigChange?(config: Record<string, unknown>): void | Promise<void>;
}
// ── generic plugin-traffic feed shapes (Wireshark dissector model) ──

/** One RAW captured exchange in a client-gateway plugin's traffic feed:
 *  the feed stores bytes, decode runs at read time. Bodies are base64,
 *  capped by the writing plugin. */
export interface TrafficExchange {
  id?: string;
  ts?: string;
  authority?: string;
  method?: string;
  path?: string;
  reqContentType?: string;
  resContentType?: string;
  status?: number;
  durationMs?: number;
  reqBody?: string;
  resBody?: string;
  reqTruncated?: boolean;
  resTruncated?: boolean;
  /** Wire protocol the exchange rode in on ('h1' | 'h2'), stamped by the
   *  core capture tap (`ingress-proxy/gateway-capture.ts`). */
  wire?: 'h1' | 'h2';
  [k: string]: unknown;
}

/** One decoded protocol layer a dissector produced for an exchange. */
export interface TrafficLayer {
  name: string;
  /** Which side of the exchange this layer decodes. REQUIRED in practice:
   *  without it the console cannot keep the request tree out of the response
   *  tab, and a row with an empty response body appears to decode anyway. */
  side?: 'req' | 'res';
  frames?: unknown[];
  [k: string]: unknown;
}

/** Dissector output: the plugin's protocol knowledge applied to one raw
 *  exchange, rendered by the console's generic protocol-traffic tab. */
export interface DissectedExchange {
  decoder: string;
  layers: TrafficLayer[];
}


/**
 * The backend capabilities a plugin may use, injected at load time
 * (createPlugin(host)) so the packaged plugin stays SELF-CONTAINED — it never
 * imports backend modules by path, because the unpacked plugin directory has
 * no `../../backend` sibling. Type-only references to backend shapes are fine
 * (erased at runtime); everything RUNTIME lives here.
 */
export interface ModelServicePluginHost {
  /** Error class the resilience/classifier layer recognizes (status/errorBody/retryAfterSeconds). */
  UpstreamError: new (options: {
    message: string;
    status?: number;
    errorBody?: string;
    provider?: string;
    modelId?: string;
    retryAfterSeconds?: number;
  }) => Error & {
    status?: number;
    errorBody?: string;
    provider?: string;
    modelId?: string;
    retryAfterSeconds?: number;
  };
  /**
   * The client-fault refusal for a request this wire cannot represent
   * faithfully (ADR prompt-integrity gate): `400 unsupported_parameter` on
   * every surface, never a silent drop. The class identity matters — the
   * orchestrator's pool/explicit error paths test `instanceof`, so a plugin
   * MUST throw this injected class rather than an object shaped like it.
   */
  IrUnsupportedError: new (code: string, message: string, protocol?: string) => Error & {
    readonly code: string;
    readonly statusCode: number;
    readonly protocol?: string;
    readonly name: string;
  };
  /** Capture-plane emitters — same contract as observability/upstream-events.ts. */
  upstream: {
    requestOnce(ctx: unknown, args: { url: string; method: string; requestHeaders: Record<string, string>; requestBody: string; model?: string }): string | undefined;
    responseOnce(ctx: unknown, args: { exchangeId: string | undefined; url: string; method: string; status: number; statusText: string; responseHeaders: Headers; responseBody: string; model?: string }): void;
    failureOnce(ctx: unknown, args: { exchangeId: string | undefined; url: string; method: string; status: number; statusText: string; error: string; model?: string }): void;
    failureGuard(ctx: unknown, exchangeId: string | undefined, url: string, method: string, fn: () => Promise<unknown>, model?: string): Promise<unknown>;
  };
  constants: {
    /** Per-STEP upstream wall-clock cap for plugin wires (config default). The
     *  plugin enforces it with no progress renewal, so it tracks the streamed
     *  path cap (60 min), never the smaller buffered one. */
    providerTimeoutMs: number;
  };
  /** Operator configuration, merged (defaults ← stored artifact, validated).
   *  Call-time lookup — always current after a console save. */
  config(): Record<string, unknown>;
  /**
   * Append one job-level activity row under
   * `<ocrHome>/plugins/activity/<pluginId>/` (day JSONL, auto-pruned).
   * For operator-visible jobs (check-in, catalog refresh) — never hot-path
   * traffic. Fail-open: a disk error must not break the job.
   */
  activity(event: {
    kind: string;
    message: string;
    level?: 'info' | 'warn' | 'error';
    detail?: Record<string, unknown>;
  }): void;
  /** The live OCR home directory — plugin state that must outlive the process
   *  (a device identity, sidecar files) belongs under it, never next to the
   *  packaged bundle, which an upgrade replaces. */
  ocrHome(): string;
  /** The directory this plugin's files were loaded from — the ONE asset root.
   *  Packaged plugins are a SINGLE flattened `index.js`, so a path derived
   *  from `import.meta.url` of an inner source module does not survive
   *  packaging; a plugin that ships data files (`prompts/`, `protos/`, ...)
   *  must resolve them from here (ADR-0017 §6). */
  pluginDir(): string;
  /**
   * Egress-aware `fetch` — the ONLY way a model-service plugin may DIAL its
   * upstream through the core (ADR-0022). Wraps the core's `proxiedFetch`, so
   * the operator's `proxy.includes` / `proxy.excludes` split, `proxy.enabled`,
   * the `manual`/`mihomo` endpoint choice and the loopback bypass all apply to
   * plugin wires exactly as they do to the four core transports.
   *
   * A plugin that calls the global `fetch` itself bypasses every one of those:
   * it goes direct whatever the operator configured, and the probe has no
   * honest egress to report (the trace leaves it UNKNOWN rather than claiming
   * `direct`). That is a capability gap, not a policy — hand the request to
   * this seam instead.
   *
   * `match` carries the logical caller so the include/exclude lists can
   * evaluate provider- and model-scoped patterns. Omitting it answers DIRECT
   * with `reason: 'no-target'` (an allowlist needs a caller to test), which is
   * why every real call passes one.
   *
   * `egress` is this package's own answer about the egress, applied BEFORE the
   * split is read (ADR-0022 amendment). Omit it (`inherit`) and the split
   * decides alone — that is the default, and what every call written before
   * this argument existed gets. `'proxy'` names the operator's outbound proxy
   * (the endpoint an `includes` hit would resolve to, never an address); with
   * no usable endpoint it is a REFUSAL (502), never a silent direct dial.
   * `'direct'` states the package needs no proxy.
   */
  fetch: (
    url: string,
    init?: RequestInit,
    match?: { provider?: string; model?: string },
    egress?: PluginEgressMode
  ) => Promise<Response>;
  /**
   * The operator's outbound egress for ONE target, as FACTS: whether the split
   * selects the proxy, why it did or did not, and where that proxy is. The
   * plugin decides how to dial — a vendor daemon the core cannot reach can be
   * pointed at `url` by the plugin that owns it, while an in-process wire keeps
   * handing its requests to `fetch` above.
   *
   * The `For` suffix is the host SDK's convention for "compute X for y": this
   * method takes a discriminant (`target` + `match` + `egress`) that decides
   * which egress comes back, while the no-argument getters beside it
   * (`ocrHome`, `pluginDir`, `config`, `ingressProxy`) name the value itself.
   * It also keeps the METHOD distinct from the `egressProxy: string` field a
   * `probe()` reports.
   *
   * Not to be confused with `ClientAdapterHost.ingressProxy()`, which is the
   * INBOUND listener's endpoint handed to a Client Hub hook. The two are not an
   * "inbound/outbound" pair and live on different SDKs: `ingressProxy()` says
   * which socket THIS gateway opens, while this method answers where one of the
   * package's OWN dials exits (see ADR-0036 Amendment 2 for the full plane
   * breakdown). The ingress proxy's real `ingress` / `egress` pair (ADR-0018)
   * describes ONE transit connection and is unrelated to either method.
   *
   * Never returns "unknown": `mode` is always decided, and `reason` names the
   * single cause, so a `probe()` reports a true egress instead of inferring one
   * from an absent field. `reason: 'plugin'` marks an egress the plugin-level
   * answer decided, which lets the console tell "the split named me" from "the
   * switch did".
   *
   * `egress` is the same optional answer `fetch` takes, with the same
   * precedence, and it defaults to FOLLOW — this method is the NO-DIAL twin, and
   * a daemon-backed plugin has no other way to ask (ADR-0022: "the egress as FACTS
   * so the plugin can point it at the operator's proxy itself").
   *
   * `url` is the DIALABLE endpoint, userinfo included. It is never persisted,
   * never logged (use `origin`), and never handed to a process OCR does not own
   * — a credential-bearing proxy URL written into a third-party child process
   * escapes the key lifecycle in ADR-0006, so that combination is documented as
   * unsupported, never silently attempted.
   *
   * This is the provider/model axis only. Host-mapped rules (`ingressProxy.rules`)
   * govern traffic that passes THROUGH the gateway, and `reject` is an admission
   * verdict on that path — neither reaches a plugin's own dial, which is why the
   * answer here is advisory rather than a gate the core can enforce.
   */
  egressProxyFor(
    target: string,
    match?: { provider?: string; model?: string },
    egress?: PluginEgressMode
  ): EgressVerdict;
  /** Model-pull services (the auto-pull.ts seams, host-implemented). */
  pull: {
    getProviderNode(id: string): { options?: { baseURL?: string; apiKey?: string } } | undefined;
    getModelDefs(id: string): Record<string, unknown>;
    upsertModel(id: string, modelId: string, def: Record<string, unknown>): { success: boolean; [k: string]: unknown };
    matchesGlob(pattern: string, id: string): boolean;
    expandEnvTemplate(v: string | undefined): string | undefined;
    resolveCredentialKey(id: string): string | undefined;
    catalogToDef(m: Record<string, unknown>): Record<string, unknown>;
    enrichFromCatalog(models: unknown[], excludeProviderId: string): Promise<unknown[]>;
  };
}
/**
 * Client-gateway plugin contract (the second plugin type, ADR-0017).
 *
 * A gateway claims whole SNI hosts on the inbound ingress proxy and handles
 * the DECRYPTED traffic of those hosts itself — native Connect/protobuf
 * wires (Cursor) etc. It sees node-http req/res on the h1 transport and the
 * http2 compatibility API (same shape) on the h2 transport; `handle` owns the
 * full request lifecycle (body read, terminal write, error frames). A
 * gateway that cannot answer a path must relay it upstream itself — the
 * core falls back to h1 forwarding, which h2-only vendors reject.
 */
/** One client-owned model entry returned by a gateway plugin for mapping/picker UIs. */
export interface ClientModelOption {
  id: string;
  label?: string;
  /**
   * A row the plugin SHIPS ready-made (a preset), not an id it observed in a
   * client catalog read — a provenance mark for the console, nothing more. A
   * preset is often a pattern that matches nothing in a given client build;
   * the mapping row built on it is then simply inert. It is never fabricated
   * into a catalog payload by the plugin that reported it.
   */
  preset?: boolean;
  /**
   * Suggested mapping target (an OCR ref such as a tier alias `lite`) shipped
   * with a preset row. The console prefills it when the row is added; it is
   * only a suggestion and the operator can still change it.
   */
  target?: string;
}

export interface ClientGatewayPlugin {
  /**
   * Claimed SNI hosts (e.g. ['api2.cursor.sh']), or the single wildcard `'*'`
   * for a universal gateway that answers every host no exact claim took
   * (ADR-0026). The claim says only "I am willing to answer here" — `match()`
   * is the per-request ACCEPT step that narrows it to real traffic, so a
   * wildcard never captures a host wholesale.
   */
  readonly hosts: readonly string[];
  /** Per-request acceptance (host already scoped by the registry lookup). */
  match(info: { method?: string; url?: string; headers: http.IncomingHttpHeaders }): boolean;
  /** Handle the decrypted request to completion. */
  handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
  /**
   * Optional: OWN an `Upgrade:` handshake on a claimed host (WebSocket or any
   * other upgrade protocol). `true` = the gateway took the socket and owns the
   * stream from here; `false` = fall through to the transparent upgrade relay
   * (ADR-0008 §3), which is what happens when this hook is absent.
   *
   * Ownership is total: the gateway writes the `101` itself (the relay's own
   * byte-verbatim splice is not involved), so a gateway that returns `true`
   * and then fails must destroy the socket — the core will not write an error
   * envelope over a stream it no longer owns.
   */
  handleUpgrade?(ctx: ClientGatewayUpgradeContext): boolean | Promise<boolean>;
  /** Optional decoder (Wireshark dissector model): the console's generic
   *  protocol-traffic tab lists every client gateway that declares one and
   *  calls it at READ time on the raw feed — never at capture time. A plugin
   *  that does not write a traffic feed has no dissector and no tab entry.
   *  Feed layout: day-JSONL files under
   *  `<ocrHome>/plugins/traffic/<pluginId>/<YYYY-MM-DD>.jsonl`, one base64-
   *  capped TrafficExchange per row, newest-first tail served by the route. */
  dissect?(exchange: TrafficExchange): DissectedExchange;
  /** Optional: notified after the operator saves plugin settings; the merged
   *  values arrive pre-validated (same object `host.config()` returns). */
  onConfigChange?(config: Record<string, unknown>): void | Promise<void>;
  /**
   * The outbound egress this gateway claims for one of its hosts (ADR-0018 Revision 5).
   * Evaluated PER REQUEST, so a gateway may change its mind as its own state
   * changes, and it may answer host by host — this is the half where vendor
   * knowledge lives, and it is the plugin's code speaking, never a rule row the
   * operator has to keep. `undefined` means "code has no opinion", and the
   * decision falls to what the operator set for this plugin, then to the
   * manifest declaration.
   *
   * It is OVERRULED, not consulted, when the operator explicitly picked an egress
   * for this plugin in the settings drawer: the plugin-level switch is the
   * operator's word on every host this package claims.
   *
   * A WILDCARD gateway gets no vote: `'*'` is a read permission over every host
   * the machine reaches, and an egress opinion attached to it would pin
   * traffic this package does not own.
   */
  egressFor?(info: { host: string }): PluginDeclaredEgress | undefined;
  /**
   * The INBOUND ingress this gateway asks for one of its hosts (ADR-0018
   * Revision 7). The mirror of `egressFor` on the other axis: a claim is a
   * statement that the package MAY read the host, not that it NEEDS to. A
   * package whose configuration leaves nothing to do on a host (a master
   * intercept switch turned off, no model mapping and no monitoring target)
   * answers `'passthrough'` so the core blind-tunnels the connection instead of
   * minting a certificate and decrypting bytes nobody reads.
   *
   * Evaluated PER REQUEST like `egressFor`, so the answer follows the live
   * config without a reload. `'intercept'` is the claim's default and
   * `undefined` is "no opinion" — both mean decrypt, and the hook being absent
   * keeps that default, so a package written before this hook behaves exactly
   * as it did. A throwing hook or an unknown value is silence (never a broken
   * proxy transport).
   *
   * Two rules keep the blast radius equal to the claim (compare `egressFor`):
   *  - a WILDCARD claim (`'*'`) never ORIGINATES a decision (a host claimed
   *    only by `'*'` keeps the caller's table / posture), but once a host IS
   *    exactly claimed, any wildcard gateway counts as a fellow reader and must
   *    explicitly answer `'passthrough'` for that host to clear the way;
   *  - when multiple gateways read the same host, ONLY unanimous
   *    `'passthrough'` tunnels it; any claimant that says `'intercept'` or has
   *    no opinion keeps the host decrypted, because the other package may still
   *    need to read it.
   *
   * A specific rule row still owns the ingress axis (as it does over a claim in
   * Revision 4): an explicit `intercept` / `passthrough` / `reject` row wins
   * over this hook in both directions. The `intercept: 'all'` audit posture does
   * NOT override an explicit `'passthrough'` answer, for the same reason a
   * specific `passthrough` row wins over it — an explicit statement about this
   * host beats the blanket default.
   */
  ingressFor?(info: { host: string }): PluginDeclaredIngress | undefined;
  /**
   * Optional: client-owned models this gateway knows locally (from observed
   * upstream catalog reads, built-in client tiers, or lightweight local state).
   * Must read memory or cheap local facts only — never dial the network or
   * spawn a process. Throwing or malformed entries are ignored so a plugin bug
   * never breaks `/api/admin/plugins/:id/config`.
   */
  clientModels?(): readonly (string | ClientModelOption)[] | Promise<readonly (string | ClientModelOption)[]>;
}

/** One decrypted `Upgrade:` handshake handed to a client gateway. */
export interface ClientGatewayUpgradeContext {
  /** The DECRYPTED client socket (TLS already terminated by the proxy). */
  socket: net.Socket;
  /**
   * Raw request head exactly as the client sent it — request line + headers +
   * CRLFCRLF, followed by any bytes the client pipelined behind the handshake.
   * Byte-verbatim, so nothing about the handshake was re-serialized.
   */
  head: Buffer;
  /** Target host/port parsed from the head's Host header (the relay's dial target). */
  host: string;
  port: number;
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
}

/** Sink the gateway host hands a gateway for ONE canonical chat completion.
 *  Terminal-send discipline holds: exactly one onJson XOR chunks→onEnd. */
export interface GatewayChatSink {
  /** One canonical OpenAI-shaped SSE frame, exactly as the /v1 wire writes it
   *  (`data: {…}\n\n`, terminating `data: [DONE]\n\n`). */
  onChunk(frame: string): void;
  /** Non-stream terminal (stream:false). `headers` carries wire hints the
   *  gateway should forward when its protocol has a header slot (429
   *  Retry-After / RateLimit-*); plugins may ignore it. */
  onJson(status: number, payload: unknown, headers?: Record<string, string>): void;
  /** Stream terminal (after the last onChunk). */
  onEnd(): void;
}

/**
 * Display-only client fingerprint a gateway forwards with an OCR-routed turn
 * (ADR-0002): the inbound User-Agent and/or the self-declared hint
 * (`x-ocr-client`, else the vendor IDE identity header). Never an identity or
 * routing input, and never raw headers wholesale.
 */
export interface GatewayClientFingerprint {
  /** Raw inbound `User-Agent` string. */
  userAgent?: string;
  /** Self-declared client id (forwarded to the synthetic transport as `x-ocr-client`). */
  clientHint?: string;
}

/** Optional per-turn hints for `ClientGatewayHost.chat`. */
export interface GatewayChatOptions {
  /** Client fingerprint for the synthetic transport the chat surface sees. */
  clientHeaders?: GatewayClientFingerprint;
}

/**
 * Capture hooks for a gateway relay — the core access tap's three calls, so a
 * gateway streams bytes into its own feed without owning the transport (and
 * without importing a backend module at runtime).
 *
 * An ALIAS, not a copy: a second structural declaration would drift the moment
 * either side grows a member. Type-only, so nothing is imported at runtime.
 */
export type GatewayRelayTap = AccessTap;

/**
 * Host SDK for client-gateway plugins — self-contained capabilities only
 * (same rule as ModelServicePluginHost: a packaged plugin never imports
 * backend modules by path).
 */
/**
 * A client-gateway plugin's view of ONE addressed id's capabilities.
 *
 * The catalog is where a vendor client learns what a model can do before it
 * shows a picker — its context budget, whether a thinking level exists, which
 * levels, whether it takes an image. A gateway that fabricates those rows from
 * constants lies to the client: a 1M-context model is advertised at 200K (so
 * the client compacts early) and a reasoning model exposes no level at all (so
 * the operator cannot pick one). Every field here is OPTIONAL and `undefined`
 * means "not stated" — never "false", never a default to invent.
 */
export interface GatewayCatalogCapabilities {
  /** Prompt window in tokens (models.dev `limit.context`). */
  contextWindow?: number;
  /** Max output tokens (models.dev `limit.output`). */
  maxOutputTokens?: number;
  /** Accepts image input. */
  vision?: boolean;
  /**
   * The model reasons at all (models.dev `reasoning`, or a declared
   * `reasoning_options` table). DISTINCT from `supportedEfforts`: a reasoning
   * model can have no level control (toggle-only) and still think. `undefined`
   * = not stated; `false` = the catalog says it does not reason.
   */
  thinking?: boolean;
  /**
   * The effort levels this id will actually serve, ascending. Absent = the id
   * has no explicit level control (a non-reasoning model, or one that only
   * toggles on/off); a non-empty array means a picker may offer exactly these.
   * `none` is included ONLY when the vendor allows thinking-off.
   */
  supportedEfforts?: readonly string[];
  /**
   * Pinned effort siblings (`<id>-<variant>` / `<id>#<variant>`) the registry
   * exposes. Each is routable on its own and pins its level, so a client that
   * renders per-configuration rows can offer them without a level control —
   * the same shape real vendor catalogs publish.
   */
  variants?: Array<{ id: string; effort: string }>;
  /**
   * The level this id serves when the client sends NONE — the registration's
   * `defaultEffort` pin, clamped onto `supportedEfforts` exactly as the
   * pipeline would clamp it. Absent = no pin (the vendor's own default
   * governs), which is distinct from "the lowest level": a picker that has to
   * pre-select something must not invent a level the operator never chose.
   */
  defaultEffort?: string;
}

/** Routing surface exposed to a client-gateway plugin. */
export interface GatewayCatalog {
  /** Virtual model ids in canonical order (auto/lite/plus/pro/ultra). */
  virtualModels: string[];
  /** Registered model refs (gateway-visible ids, all kinds). */
  models: { id: string; label?: string }[];
  /**
   * Capabilities keyed by gateway-visible id (virtual ids and registered ids
   * alike). ONE map, not a field on each entry: the advertised id is the
   * lookup key at request time, and a virtual alias has no entry of its own in
   * `models`. An id absent from the map is "not stated".
   */
  capabilities?: Record<string, GatewayCatalogCapabilities>;
}

/**
 * What a gateway-visible id means to the routing ladder, WITHOUT selecting a
 * member or advancing a rotation cursor (`resolveModel`, ADR-0003).
 *
 * Explicit kinds (`registered` / `variant` / `legacy`) name one physical model.
 * Virtual kinds (`tier` / `combo` / `auto`) resolve their member per request,
 * so they carry no `modelId` until the reservation seam lands.
 */
export interface GatewayModelResolution {
  kind: 'registered' | 'variant' | 'legacy' | 'tier' | 'combo' | 'auto' | 'unresolved' | 'unknown';
  /** The id the caller asked for, echoed verbatim. */
  rawModelId?: string;
  /** Physical model id (what the ladder expanded the ref to) — explicit kinds only. */
  factModelId?: string;
  provider?: string;
  wire?: string;
  /**
   * Catalog display name (`models.dev` `name`) looked up by `factModelId` in
   * the provider defs, when the catalog states one. Absent = not stated —
   * never a guess. Lets a gateway recognize a model whose ids are both opaque
   * deployment aliases.
   */
  factModelName?: string;
  /** Variant id when `kind === 'variant'`. */
  variantId?: string;
  /** Human-readable reason when the id is malformed or its combo is unusable. */
  error?: string;
}

/** One collected reply from a plugin-initiated upstream request
 * (`ClientGatewayHost.fetchUpstream`). `error` is set only when the
 * dial itself failed — admission, egress, timeout, socket — never for
 * an origin answer, however unsatisfying (a 401 IS a reply). */
export interface UpstreamFetchResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  error?: string;
  /** How the request exited — the honest egress for one log line. */
  via?: 'direct' | 'proxy';
}

export interface ClientGatewayHost {
  log(...args: unknown[]): void;
  /** The live OCR home directory (bookkeeping, CA material paths). */
  ocrHome(): string;
  /** The directory this plugin's files were loaded from — the ONE asset root.
   *  A packaged plugin is a single flattened `index.js`, so resolving a data
   *  file relative to an inner source module's `import.meta.url` breaks once
   *  packaged; always resolve shipped assets from here (ADR-0017 §6). */
  pluginDir(): string;
  /** Operator configuration, merged (defaults ← stored artifact, validated).
   *  Call-time lookup — always current after a console save. */
  config(): Record<string, unknown>;
  /** Run one canonical OpenAI-shaped chat completion through the SAME
   *  dispatch pipeline as /v1/chat/completions (model resolution, tiers,
   *  breakers, captures all apply). `signal` aborts with the client.
   *  `opts.clientHeaders` carries the display-only client fingerprint
   *  (ADR-0002) so gateway-driven sessions classify like direct HTTP turns. */
  chat(
    body: Record<string, unknown>,
    sink: GatewayChatSink,
    signal?: AbortSignal,
    opts?: GatewayChatOptions
  ): Promise<void>;
  /** Current routing surface for AvailableModels-style fabrication. */
  catalog(): GatewayCatalog;
  /**
   * Describe what a gateway-visible id addresses, using the SAME ladder the
   * chat pipeline executes. Pure and draw-free: it reads the registry and
   * never advances a tier/combo rotation cursor. Optional so a plugin stays
   * loadable against a host that predates it (callers fall back to the
   * vendor-neutral metadata pair).
   */
  resolveModel?(modelId: string): GatewayModelResolution;
  /**
   * Relay a decrypted exchange upstream through the CORE transport policy:
   * `ingressProxy.rules` egress (direct / proxy / auto / `proxy.url`) and upstream TLS trust
   * (ADR-0019), re-originating h2 faithfully with an h1 fallback. The gateway
   * owns capture via `tap`; it must never dial an origin itself.
   *
   * `h2: true` = the inbound transport is h2 (the request carries `:authority`), so
   * the h2 relay is tried first. Returns the wire that actually served it.
   *
   * `secure` = the ORIGIN scheme the caller is claiming: default `true` (TLS),
   * `false` for a plaintext origin. It changes the dial scheme and nothing
   * else — the ADR-0018 admission gate and the rule-table egress apply exactly
   * as on the TLS transport (a plaintext origin simply has no certificate to trust).
   * The h2 transport is TLS-only, so a plaintext origin is served by the h1 transport.
   *
   * `preface` = request-body bytes the plugin already consumed while deciding
   * whether to relay (model routing). They are written upstream before the
   * live stream, on both the h2 and h1 transports, so a peeked request loses nothing.
   * `ended: true` means the captured bytes are the complete body.
   *
   * `rejected: true` = the rule table's admission gate answered 403 before any
   * dial: nothing was sent upstream, the tap carries the row and `res` already
   * holds the refusal. `wire` is the transport the request arrived on.
   */
  relayUpstream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts: {
      host: string;
      port: number;
      path?: string;
      h2?: boolean;
      secure?: boolean;
      tap?: GatewayRelayTap;
      preface?: { chunks: Buffer[]; ended?: boolean };
    }
  ): Promise<{ wire: 'h1' | 'h2'; rejected?: true }>;
  /**
   * One buffered outbound request the plugin initiates ITSELF — the
   * active-pull twin of `relayUpstream`. `relayUpstream` forwards an
   * exchange a CLIENT opened; this opens one the plugin owns (a
   * scheduled catalog refresh), over the SAME transport policy: the
   * ADR-0018 admission gate, the host's rule-table egress
   * (`direct` / `proxy` / `auto`, the upstream proxy included) and the
   * ADR-0019 upstream TLS trust. The whole reply is collected, not
   * streamed — a pull wants the body in one piece.
   *
   * A transport failure is a RESULT, never a throw: `status` carries
   * the refusal class (403 admission, 502 dial, 504 hang) and `error`
   * the note, so the caller logs one line instead of try/catching the
   * dial. An HTTP error status (401/403/500 from the origin) is NOT a
   * transport failure — the origin answered, and that is the caller's
   * fact to interpret.
   *
   * Optional so a plugin stays loadable against a host that predates it.
   */
  fetchUpstream?(init: {
    host: string;
    port?: number;
    path: string;
    method?: string;
    headers?: Record<string, string>;
    body?: Buffer;
    secure?: boolean;
    /** Overall dial + read bound (default 30s). */
    timeoutMs?: number;
  }): Promise<UpstreamFetchResult>;
}

/**
 * Host SDK for `client-adapter` plugins (ADR-0027).
 *
 * A client adapter is the Client Hub hook for ONE client — the thing that
 * writes a proxy env, a launcher script or a config file so a tool talks to the
 * gateway. It is self-contained runtime code plus the small facts only the host
 * knows: where OCR lives, what the LIVE ingress-proxy endpoint is, and where
 * the MITM CA sits. Everything else (spawning the client's CLI, parsing its
 * output, sidecar files) the plugin does itself, which is what makes a third
 * party able to add a client without a core release.
 *
 * Deliberately NOT exposed: config mutation (find-or-mint a key instead, see
 * `apiKeys`/`createApiKey`) and the client-hook result vocabulary. A plugin
 * returns plain objects; the core's registry types them at the boundary, so a
 * plugin can never widen the contract by drifting.
 */
export interface ClientAdapterHost {
  log(...args: unknown[]): void;
  /** The live OCR home directory (sidecar/backup files belong under it). */
  ocrHome(): string;
  /** The directory this plugin was loaded from — the ONE asset root. */
  pluginDir(): string;
  /** Operator configuration, merged and validated (defaults ← stored artifact). */
  config(): Record<string, unknown>;
  /**
   * The INBOUND ingress-proxy endpoint from the runtime config snapshot, or
   * `null` when `ingressProxy` is disabled. Resolved from the live snapshot,
   * never a fresh config read, so the advertised port is the one the running
   * proxy actually listens on.
   *
   * There is deliberately NO credential field (ADR-0008 §3): the inbound proxy
   * authenticates nobody and binds loopback only, so a launcher must never
   * embed a key in the proxy URL. The retired `requireCredential` was removed
   * outright rather than pinned to `false` — a package still branching on it
   * fails `typecheck-plugins` with the exact line, which is the point.
   */
  ingressProxy(): { url: string; port: number; caPath: string } | null;
  /** The MITM CA path this install uses, resolved even when the proxy is off. */
  caCertPath(): string;
  /**
   * Is the inbound ingress proxy LISTENING right now? A hook is only usable
   * while it is, and the answer is runtime state the host owns (the proxy's
   * module singleton). A packaged adapter cannot derive it from the endpoint:
   * `ingressProxy()` reports configuration, not liveness.
   */
  ingressProxyStatus(): { running: boolean; port?: number; host?: string; error?: string };
  /**
   * Is the MITM root trusted by this machine's store? `trusted: 'unknown'`
   * means the probe could not run (unsupported platform, no store access) —
   * never report that as false, a false negative sends the operator to
   * re-import a CA that is already there. Cached with a TTL; `force` bypasses
   * it, which is what a post-setup warning wants (a cached "trusted" from
   * before the import must not silence the advisory).
   */
  caTrust(caPath?: string, opts?: { force?: boolean }): Promise<{ trusted: boolean | 'unknown' }>;
  /** Common Name of the CA this install mints — the constant a truststore
   *  alias is matched against, so an adapter can recognise its own root. */
  caCommonName(): string;
  /**
   * Installed version of a client CLI, or null when the command fails/does not
   * exist. Cached for 10 minutes per command: status polling must not spawn a
   * subprocess every refresh. The adapter declares WHICH command reports the
   * version; only the probing (and the cache) is host work.
   */
  probeVersion(cmd: string[]): Promise<string | null>;
  /**
   * The VERIFIED base URL of the running gateway: candidates (sidecar record,
   * env, config) are probed with an authenticated `GET /v1/models`, so a hook
   * that must write a base URL into a client never records a stale port — an
   * agent pointed at a port nothing serves 401s on every turn.
   */
  gatewayBaseUrl(apiKey?: string): Promise<{ url: string; port: number; reachable: boolean }>;
  /**
   * The gateway API keys this install holds. A hook that must WRITE a usable
   * key into a client's own config (an IDE's ACP agent model list) has to pick
   * one, and the policy — which name is "ours", what to do when none is usable
   * — stays with the hook. The store itself is host property: a package must
   * not re-implement where keys live.
   */
  apiKeys(): { id: string; name: string; key: string; enabled?: boolean; expiresAt?: string }[];
  /** Mint a key in that same store (the `ocr` command's own mint path). Null
   *  when creation fails — the hook then reports its own advisory. */
  createApiKey(opts: { name: string; description?: string }): { key: string } | null;
  /**
   * Egress-aware `fetch` — the ONLY way a hook may DIAL an external host
   * (ADR-0022, same contract as `ModelServicePluginHost.fetch`).
   *
   * A hook that downloads a vendor artifact (a JetBrains agent archive, a
   * client bundle) makes a REAL outbound request, and the global `fetch` it
   * would otherwise reach for ignores every part of the operator's egress
   * policy: `proxy.enabled`, the provider/model split, and this package's own
   * egress switch. On a filtered network that is the difference between "setup
   * works" and an unexplainable timeout, and the console has no way to see the
   * hop the core never made.
   *
   * `match` carries the logical caller for the include/exclude lists (absent =
   * no provider-scoped rule matches, so only the switch can select the proxy);
   * `egress` is this package's own answer about the egress, applied before the
   * split is read. Omitting both reproduces the historical behavior.
   *
   * OPTIONAL, so a hook written before this seam keeps working on any host:
   * a package must fall back to the global `fetch` when it is absent (an older
   * gateway), and the call site should say why in a comment. Adding it is
   * additive — `PLUGIN_ENGINE_VERSION` does not move.
   */
  fetch?(
    url: string,
    init?: RequestInit,
    match?: { provider?: string; model?: string },
    egress?: PluginEgressMode
  ): Promise<Response>;

  /**
   * The gateway catalog with per-id capabilities — the same snapshot the
   * gateway half of a multi-part package sees (`ClientGatewayHost.catalog()`).
   *
   * A client-adapter hook that materializes model files into a vendor client
   * (the jetbrains Junie profiles) needs the declared window per gateway id:
   * the vendor stores ONE `maxContextLength`, and a blanket default truncates
   * a 1M-context rung. OPTIONAL like `fetch?`: absent (an older gateway, or a
   * package whose runtime host is adapter-only) means fall back to the
   * package default, never a crash. Additive — `PLUGIN_ENGINE_VERSION` does not
   * move.
   */
  catalog?(): GatewayCatalog;
}

/** Text or locale map — the same shape `description` / `warningLabels` use;
 *  `{param}` placeholders interpolate like the warning labels do. */
export type ClientTextEntry = string | Record<string, string>;

/**
 * Package-owned client presentation texts (ADR-0027). `errors` keys mirror the
 * adapter's own `ClientActionResult.reasonCode` spellings (lowerCamel or
 * snake_case, verbatim); `family` keys label the `ClientHookStatus.products`
 * rendering (product_count, ca, ca_imported, …).
 */
export interface ClientTextManifest {
  setupOk?: ClientTextEntry;
  teardownOk?: ClientTextEntry;
  hint?: ClientTextEntry;
  errors?: Record<string, ClientTextEntry>;
  family?: Record<string, ClientTextEntry>;
}

/** One plugin known to the host — loaded, or the reason it could not load. */
export interface PluginView {
  id: string;
  name: string;
  version: string;
  /** Summary plugin contract version for backward compatibility (ADR-0036):
   *  equals the single declared version when all parts share one, or the max
   *  across parts. Absent only for a view whose manifest was unreadable. */
  apiVersion?: number;
  /** Per-axis contract versions declared by this package (ADR-0036 Amendment 6),
   *  keyed by `PluginType`. Present for every readable manifest. */
  apiVersions?: Partial<Record<PluginType, number>>;
  /** Primary part type (`types[0]`) — kept because every existing consumer
   *  reads a row as one kind; multi-part rows are described by `types`. */
  type: string;
  /** Every axis this package occupies, manifest order (ADR-0028). A console
   *  row renders one label per entry; single-part packages have exactly one. */
  types: string[];
  wires: string[];
  description?: string | Record<string, string>;
  /** This package's own advisory texts, keyed by warning code (see PluginManifest). */
  warningLabels?: Record<string, string | Record<string, string>>;
  /** Package-owned client presentation texts (see PluginManifest.clientText). */
  clientText?: ClientTextManifest;
  /** Release history (see PluginManifest.changelog); rendered in declared order. */
  changelog?: PluginChangelogEntry[];
  presets?: PluginProviderPreset[];
  /** Logo asset inside the package (served at /api/admin/plugins/:id/logo). */
  logo?: string;
  /** Where the runtime code was loaded from (packaged extract or dev dir). */
  source: 'packaged' | 'dev';
  path: string;
  disabled?: boolean;
  loaded: boolean;
  /** Wall-clock ms when this view's code was imported into the runtime (undefined for disabled/failed rows). */
  loadedAt?: number;
  error?: string;
  /** True when the loader refused this package on ENGINE compatibility
   *  (ADR-0036). `disabled` is set too — a refused package answers nothing —
   *  but the cause and the remedy differ: the fix is a newer gateway or a
   *  newer package, never the disable switch. */
  incompatible?: boolean;
  /**
   * What this package's `environment()` reported on the last probe (ADR-0042) —
   * a SEPARATE axis from `incompatible`, deliberately:
   *
   *  - `incompatible` is a fact about CODE (the package and this engine
   *    disagree about the plugin surface). It is decided from the manifest
   *    before any import, the fix is an upgrade of one side, and the row is
   *    DISABLED.
   *  - this is a fact about THIS MACHINE (a client is not installed, a vendor
   *    CLI is missing). The package loads and works for whatever does not need
   *    the missing piece; the fix is an operator action on the machine, and the
   *    row stays LOADED.
   *
   * Absent means "not probed yet" as well as "nothing to report" — the console
   * renders the badge from `reports` only, so the two need no distinction.
   */
  environment?: PluginEnvironmentState;
  /** Environment advisories readable by a renderer without importing the
   *  package: each carries its peer's code + params so an API consumer can
   *  translate it through `warningLabels`. */
}

/** One package's last environment answer (ADR-0042). `checkedAt` is what makes
 *  a stale report honest: the console can say "checked 12 minutes ago" instead
 *  of presenting a cached fact as live truth. */
export interface PluginEnvironmentState {
  reports: PluginEnvironmentAdvisory[];
  /** Wall-clock ms of the probe that produced `reports`. */
  checkedAt: number;
  /** True when the answer came from cache after a failed/expired refresh
   *  (stale-while-revalidate): the values are the previous probe's. */
  stale?: boolean;
}

export type { CallCredential };
