/**
 * ONE manifest validator shared by the runtime loader (plugins/host.ts) and
 * the packager (scripts/build-plugins.ts). plugin.json IS the single manifest
 * truth, so build time and load time must enforce the same contract — a
 * manifest that passes `plugins:build` must never fail at load, and vice
 * versa. `label` prefixes every error (the packager passes the plugin dir,
 * the runtime its own context).
 *
 * Strictest-union semantics: client-gateway manifests may omit `wires` (their
 * extension point is claimed SNI hosts; the runtime view reads `wires ?? []`),
 * every other shape rule holds for both plugin types.
 */
import type { PluginDeclaredEgress, PluginConfigField, PluginManifest, PluginPart, PluginType } from './types.js';

/** Per-axis plugin contract window supported by this host (ADR-0036 Amendment 6). */
export interface PluginAxisApiWindow {
  readonly min: number;
  readonly current: number;
}

/**
 * The plugin CONTRACT windows this host implements, one per plugin axis
 * (`PluginType`, ADR-0036 Amendment 6).
 *
 * Each extension axis (`model-service`, `client-gateway`, `client-adapter`,
 * `local-engine`) has its own independent host SDK and lifecycle surface, so
 * bumping or retiring a contract on one axis never forces unrelated plugin
 * types to republish or sit inside an unguarded global range.
 *
 * Numbering continues seamlessly from the historical global engine; every axis
 * is at contract 4 (ADR-0036 Amendment 7) so a gateway that predates per-axis
 * windows (ceiling 3) refuses every current package as `contract-too-new`
 * instead of running it. The floors are unchanged, so every older package keeps
 * loading here:
 *  - `model-service`, `client-gateway`, `client-adapter` accept `2–4`
 *    (contract 1 stays retired).
 *  - `local-engine` was introduced in engine 3, so its floor is `3`.
 * Contract 4 changes no host method or answer shape: it is a version stamp, not
 * a new surface.
 */
export const PLUGIN_AXIS_API: Readonly<Record<PluginType, PluginAxisApiWindow>> = {
  'model-service': { min: 2, current: 4 },
  'client-gateway': { min: 2, current: 4 },
  'client-adapter': { min: 2, current: 4 },
  'local-engine': { min: 3, current: 4 },
};

/** Current contract version implemented by this host for `type`. */
export function supportedPluginApi(type: PluginType): number {
  return PLUGIN_AXIS_API[type].current;
}

/** Lowest contract version still accepted by this host for `type`. */
export function minSupportedPluginApi(type: PluginType): number {
  return PLUGIN_AXIS_API[type].min;
}

/**
 * @deprecated Derived from `PLUGIN_AXIS_API` for legacy callers/tests; new code
 * should read `PLUGIN_AXIS_API[type]` or `supportedPluginApi(type)` per axis.
 */
export const PLUGIN_ENGINE_VERSION = Math.max(...Object.values(PLUGIN_AXIS_API).map((w) => w.current));

/** @deprecated Derived from `PLUGIN_AXIS_API`; see {@link PLUGIN_ENGINE_VERSION}. */
export const SUPPORTED_PLUGIN_API = PLUGIN_ENGINE_VERSION;

/** @deprecated Derived from `PLUGIN_AXIS_API`; see {@link minSupportedPluginApi}. */
export const MIN_SUPPORTED_PLUGIN_API = Math.min(...Object.values(PLUGIN_AXIS_API).map((w) => w.min));

/** Why a package was refused. Two directions, never one sentence: a package
 *  that targeted a retired contract is fixed by installing its newer release;
 *  a package that needs a newer engine is fixed by updating the GATEWAY, and
 *  reinstalling it moves nothing. */
export type PluginEngineRefusalReason = 'contract-too-old' | 'contract-too-new';

/** One incompatible extension axis inside a manifest. */
export interface PluginAxisIncompatibility {
  type: PluginType;
  reason: PluginEngineRefusalReason;
  required: number;
  supported: PluginAxisApiWindow;
}

/** Whether a package may load on THIS host, and if not, which axis/axes
 *  failed, which side is behind, and what the operator has to do about it. */
export type PluginEngineCompatibility =
  | { compatible: true; required: number; apiVersions: Partial<Record<PluginType, number>> }
  | {
      compatible: false;
      reason: PluginEngineRefusalReason;
      required: number;
      axis: PluginType;
      supported: PluginAxisApiWindow;
      mismatches: PluginAxisIncompatibility[];
      apiVersions: Partial<Record<PluginType, number>>;
    };

/** Map every normalized part's plugin type to its resolved `apiVersion`. */
export function pluginApiVersions(manifest: PluginManifest): Partial<Record<PluginType, number>> {
  const out: Partial<Record<PluginType, number>> = {};
  for (const part of normalizePluginParts(manifest)) {
    const version = part.apiVersion ?? manifest.apiVersion;
    if (typeof version === 'number') out[part.type] = version;
  }
  return out;
}

/** Summary `apiVersion` for single-number legacy consumers: top-level if
 *  present, else the single shared part version, else the highest part version. */
export function primaryPluginApiVersion(manifest: PluginManifest): number | undefined {
  if (typeof manifest.apiVersion === 'number') return manifest.apiVersion;
  const versions = Object.values(pluginApiVersions(manifest)).filter((v): v is number => typeof v === 'number');
  if (versions.length === 0) return undefined;
  return Math.max(...versions);
}

function formatWindow(window: PluginAxisApiWindow): string {
  return window.min === window.current ? `${window.current}` : `${window.min}–${window.current}`;
}

/**
 * The whole compatibility rule, in ONE place (ADR-0036 + Amendment 6).
 * Checks every declared part against `PLUGIN_AXIS_API[part.type]`:
 *
 *  - `apiVersion` ABOVE `supported.current` — the package was written against
 *    an axis surface this build does not have. Fixed by updating the GATEWAY.
 *  - `apiVersion` BELOW `supported.min` — the axis contract it targets has
 *    been retired. Fixed by installing the package's newer release.
 *  - Otherwise all parts load.
 */
export function pluginEngineCompatibility(manifest: PluginManifest): PluginEngineCompatibility {
  const parts = normalizePluginParts(manifest);
  const apiVersions = pluginApiVersions(manifest);
  const mismatches: PluginAxisIncompatibility[] = [];
  for (const part of parts) {
    const supported = PLUGIN_AXIS_API[part.type];
    const required = part.apiVersion ?? manifest.apiVersion ?? 0;
    if (required > supported.current) {
      mismatches.push({ type: part.type, reason: 'contract-too-new', required, supported });
    } else if (required < supported.min) {
      mismatches.push({ type: part.type, reason: 'contract-too-old', required, supported });
    }
  }
  if (mismatches.length === 0) {
    return {
      compatible: true,
      required: primaryPluginApiVersion(manifest) ?? 0,
      apiVersions,
    };
  }
  const first = mismatches[0]!;
  return {
    compatible: false,
    reason: first.reason,
    required: first.required,
    axis: first.type,
    supported: first.supported,
    mismatches,
    apiVersions,
  };
}

/** The operator-facing sentence for a refused package. ONE wording, produced
 *  by CORE, never by a package: it is an instruction about what the operator
 *  must DO, and it names both the failing plugin type and the right side to
 *  act on. */
export function pluginEngineRefusal(manifest: PluginManifest): string | undefined {
  const verdict = pluginEngineCompatibility(manifest);
  if (verdict.compatible) return undefined;
  const who = `'${manifest.id}' ${manifest.version}`;
  if (verdict.mismatches.length === 1) {
    const m = verdict.mismatches[0]!;
    if (m.reason === 'contract-too-new') {
      return `plugin ${who} targets ${m.type} plugin contract ${m.required}, newer than this gateway's ${m.supported.current} — update OmniCellRouter to use this plugin`;
    }
    return `plugin ${who} targets ${m.type} plugin contract ${m.required}, which this gateway no longer supports (supported: ${formatWindow(m.supported)}) — update the plugin to a newer release`;
  }
  const details = verdict.mismatches
    .map((m) =>
      m.reason === 'contract-too-new'
        ? `${m.type} ${m.required} > ${m.supported.current}`
        : `${m.type} ${m.required} < ${formatWindow(m.supported)}`
    )
    .join('; ');
  const hasTooNew = verdict.mismatches.some((m) => m.reason === 'contract-too-new');
  const hasTooOld = verdict.mismatches.some((m) => m.reason === 'contract-too-old');
  const remedy =
    hasTooNew && hasTooOld
      ? 'update OmniCellRouter and the plugin'
      : hasTooNew
        ? 'update OmniCellRouter to use this plugin'
        : 'update the plugin to a newer release';
  return `plugin ${who} targets incompatible plugin contracts (${details}) — ${remedy}`;
}

/** Reject a package the host cannot run. Called at LOAD (and by the installer
 *  before it parks a package); the LOAD path turns the same verdict into a
 *  disabled console row instead of a failed one, so the message below is what
 *  the operator reads either way. */
export function assertSupportedPluginApi(manifest: PluginManifest): void {
  const refusal = pluginEngineRefusal(manifest);
  if (refusal) throw new Error(refusal);
}

/**
 * The INSTALL-time gate (ADR-0036 §5, amended 2026-12-01). A package this host
 * cannot run is still the operator's file: refusing it outright made the
 * console reject a picker they had already made, and cost them a second upload
 * of the same bytes after the upgrade that fixes it.
 *
 * So an incompatible upload is PARKED instead — written to disk and listed as a
 * disabled `incompatible: true` row, exactly the state a package already on
 * disk reaches when the gateway is downgraded under it (the loader refuses to
 * import it either way; see `doLoadInstalledPlugins`). The row adopts the
 * package in place the moment the mismatch is resolved, with no reinstall.
 *
 * The ONE thing a parked package may not do is take over an install that
 * WORKS. Install is over-the-top — the previous package file is replaced and
 * the console's rollback path deliberately skips incompatible rows — so parking
 * over a working install would trade a running plugin for a dead one with
 * nothing to restore it from. `replaced` is the manifest this upload would
 * displace; taking that place requires uninstalling it first, which is the
 * operator saying "yes, I mean the swap".
 */
export function assertInstallablePluginApi(manifest: PluginManifest, replaced?: PluginManifest): void {
  const refusal = pluginEngineRefusal(manifest);
  // A fresh id (or a same-id upgrade by a compatible package) is always fine.
  if (!refusal) return;
  if (!replaced) return;
  // The outgoing package is engine-refused too: it is not "working", so there
  // is nothing to protect — this replaces one parked row with another.
  if (pluginEngineRefusal(replaced)) return;
  throw new Error(
    `${refusal} — refused to replace the working '${replaced.id}' ${replaced.version}; uninstall it first if you really mean to swap it for a package this gateway cannot run`
  );
}

/** Where a config field is edited: the plugin drawer (default), the Client Hub
 *  card the hook backs, or nowhere (stored, but dead for this hook). */
export const CONFIG_PLACEMENTS = ['drawer', 'card', 'none'] as const;

/**
 * A declared `state` path, resolved to its path SEGMENTS relative to the OCR
 * home — or undefined when the declaration would reach outside what uninstall
 * owns. ONE reader, used by both the packager's refusal and the uninstall
 * sweep: two spellings of this rule would drift, and the drift would delete (or
 * refuse) the wrong files.
 *
 * Two shapes are accepted, because both are documented layouts:
 *
 *  - under `plugins/` — the envelope the host SDK describes for outliving state
 *    (`plugins/workbuddy-auth.json`, `plugins/traffic/<id>`, `plugins/clients`);
 *  - a TOP-LEVEL entry whose name starts with `<id>.` / `<id>-` — vendor-neutral
 *    plugin files that predate the `plugins/` envelope. Top level only: a
 *    foreign envelope must never become deletable by a name prefix.
 *
 * Absolute paths, drive letters, `..` and empty segments are REFUSED rather than
 * normalized (a normalizer would quietly turn a suspicious entry into a valid
 * one), and the install roots/ledgers (`unpacked`, `bundled`, `config`,
 * `traffic`) are core layout a package may not claim as a whole.
 */
export function resolvePluginStatePath(id: string, raw: unknown): string[] | undefined {
  if (typeof raw !== 'string') return undefined;
  const rel = raw.trim().replaceAll('\\', '/');
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return undefined;
  const segments = rel.split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) return undefined;
  if (segments[0] === 'plugins') {
    const inside = segments.slice(1);
    if (inside.length === 0) return undefined;
    if (inside.length === 1 && ['unpacked', 'bundled', 'config', 'traffic'].includes(inside[0]!)) return undefined;
    return segments;
  }
  if (segments.length !== 1) return undefined;
  const name = segments[0]!;
  if (!name.startsWith(`${id}.`) && !name.startsWith(`${id}-`)) return undefined;
  return segments;
}

/**
 * The plugin-level outbound-egress switch (ADR-0018 Revision 5), keyed and valued by
 * CORE. Once a package owns traffic — a claimed host, or a wire whose dial only
 * the package can make — the egress under it is the package's business. The
 * operator keeps the last word over the code they installed, and that word is
 * spoken ONCE per plugin, not once per host or per wire: one switch that reaches
 * every dial this package makes.
 *
 * The default is `inherit`, deliberately NOT the manifest's own declaration:
 * the switch sits ABOVE the plugin's code, and a default of `proxy` would make
 * every untouched plugin a silent override of its own `egressFor()` / `fetch`
 * argument. `inherit` is the state that leaves the package in charge.
 */
export const PLUGIN_EGRESS_CONFIG_KEY = 'egress';
export const PLUGIN_EGRESS_VALUES = ['inherit', 'proxy', 'direct'] as const;
export const PLUGIN_CAPTURE_CONFIG_KEY = 'captureTraffic';

/** The four extension axes (ADR-0017 / ADR-0027 / ADR-0049), in the order a console row
 *  prefers to label them: a package that is both an ingress hook and a traffic
 *  owner reads as a client adapter first, because that is the half the operator
 *  enables and sees in the Client Hub. */
export const PLUGIN_TYPES: readonly PluginType[] = ['client-adapter', 'client-gateway', 'model-service', 'local-engine'];

export function isPluginType(value: unknown): value is PluginType {
  return typeof value === 'string' && (PLUGIN_TYPES as readonly string[]).includes(value);
}

/**
 * The axes a package actually occupies. One place turns BOTH manifest
 * spellings into the same list, so the loader, the console row, the packager
 * and the typecheck gate never each re-derive "type or parts?" (ADR-0028).
 * Assumes a validated manifest.
 */
export function normalizePluginParts(manifest: PluginManifest): PluginPart[] {
  if (Array.isArray(manifest.parts) && manifest.parts.length > 0) {
    return manifest.parts.map((part) => ({
      ...part,
      apiVersion: part.apiVersion ?? manifest.apiVersion,
    }));
  }
  if (!isPluginType(manifest.type)) return [];
  return [
    {
      type: manifest.type,
      apiVersion: manifest.apiVersion,
      wires: manifest.wires,
      hosts: manifest.hosts,
      egress: manifest.egress,
    },
  ];
}

/** The hosts a manifest's client-gateway part claims, under BOTH spellings
 *  (`type`/top-level `hosts`, or the `parts` entry). Empty for a package that
 *  is not a gateway at all. */
export function gatewayClaimedHosts(manifest: PluginManifest): string[] {
  return normalizePluginParts(manifest).find((p) => p.type === 'client-gateway')?.hosts ?? [];
}

/**
 * Whether the console should offer the operator the plugin-level egress switch.
 *
 * A gateway qualifies with at least one CONCRETE claimed host: a wildcard
 * gateway claims no host, so a switch over it would be a switch over traffic it
 * does not own (the same refusal the manifest validator applies to `egress` on
 * `'*'`).
 *
 * A model-service qualifies with at least one WIRE, whether or not it dials
 * itself: its traffic leaves this machine on the egress the operator pays for, and
 * a package that spawns a vendor daemon (qoder-cli) has NO other way to be told
 * (ADR-0022 amendment). The switch names an egress, never an address, so it grants a
 * package no reach it did not already have.
 */
export function hasOwnableClaim(manifest: PluginManifest): boolean {
  if (normalizePluginParts(manifest).some((p) => p.type === 'model-service' && (p.wires?.length ?? 0) > 0)) {
    return true;
  }
  return gatewayClaimedHosts(manifest).some((h) => String(h).trim() !== '*');
}

/**
 * The field core injects into a package's `configSchema` so the operator's
 * switch appears in the plugin's own settings drawer (ADR-0018 Revision 5).
 * No `title`/`desc`/`enumLabels` on purpose: this row is CORE chrome, not
 * package content, so its wording comes from the console's translation tables
 * the same as every other label (`isCoreEgressField` in the frontend recognizes
 * it, and picks the gateway or model-service sentence by `type`) and never from
 * a package author's English.
 */
export function pluginEgressField(): PluginConfigField {
  return {
    key: PLUGIN_EGRESS_CONFIG_KEY,
    type: 'enum',
    values: [...PLUGIN_EGRESS_VALUES],
    default: 'inherit',
    control: 'segmented',
    essential: true,
  };
}

/**
 * The operator's EXPLICIT egress choice out of a merged plugin config. `inherit` —
 * the untouched default — is deliberately NOT a choice: it means "let the claim
 * answer", so it must not outrank the plugin's own `egressFor()` / `fetch`
 * argument the way a picked value does.
 */
export function operatorEgressChoice(values: Record<string, unknown>): PluginDeclaredEgress | undefined {
  const v = values[PLUGIN_EGRESS_CONFIG_KEY];
  return v === 'proxy' || v === 'direct' ? v : undefined;
}

/**
 * Add the core switch to a package manifest, idempotently and without touching
 * any other field. Called at MANIFEST READ, before the host SDK hands the
 * manifest to a plugin's `config()` closure: injected later, the drawer, the
 * merge and the plugin's own read would disagree about whether the key exists.
 */
export function withPluginEgressField(manifest: PluginManifest): PluginManifest {
  if (!hasOwnableClaim(manifest)) return manifest;
  const schema = manifest.configSchema ?? [];
  if (schema.some((f) => f.key === PLUGIN_EGRESS_CONFIG_KEY)) return manifest;
  return { ...manifest, configSchema: [pluginEgressField(), ...schema] };
}

/**
 * True when this manifest claims at least one concrete SNI host as a client gateway.
 * Wildcard gateways (`'*'`) and model-service packages do not get the per-gateway
 * traffic-capture switch.
 */
export function hasGatewayClaim(manifest: PluginManifest): boolean {
  return gatewayClaimedHosts(manifest).some((h) => String(h).trim() !== '*');
}

/** Core-owned traffic-capture switch injected into concrete-host gateway schemas. */
export function pluginCaptureField(): PluginConfigField {
  return {
    key: PLUGIN_CAPTURE_CONFIG_KEY,
    type: 'boolean',
    default: false,
    essential: true,
  };
}

/** Operator's boolean traffic-capture choice out of a merged plugin config. */
export function operatorCaptureChoice(values: Record<string, unknown>): boolean {
  return values[PLUGIN_CAPTURE_CONFIG_KEY] === true;
}

/**
 * Inject the core traffic-capture switch into a concrete-host gateway manifest,
 * idempotently, right after `egress` when present (so `egress` stays index 0
 * and `captureTraffic` stays index 1).
 */
export function withPluginCaptureField(manifest: PluginManifest): PluginManifest {
  if (!hasGatewayClaim(manifest)) return manifest;
  const schema = manifest.configSchema ?? [];
  if (schema.some((f) => f.key === PLUGIN_CAPTURE_CONFIG_KEY)) return manifest;
  const egressAt = schema.findIndex((f) => f.key === PLUGIN_EGRESS_CONFIG_KEY);
  const next = [...schema];
  next.splice(egressAt >= 0 ? egressAt + 1 : 0, 0, pluginCaptureField());
  return { ...manifest, configSchema: next };
}

/** A plugin id is a PATH COMPONENT — `<pluginsRoot>/<id>.zip`,
 *  `<pluginsRoot>/unpacked/<id>/`, `<pluginsRoot>/bundled/<id>.zip` — so the
 *  manifest id is a slug: lowercase alphanumerics and dashes, starting
 *  alphanumeric. This is the ONE guard for that shape (the host's lifecycle
 *  routes call it too). Without it a hostile package steers those paths with
 *  `../..` (write AND recursive delete outside the plugins root), and the
 *  `ocr-` app-owned reservation would be bypassable by casing on a
 *  case-insensitive filesystem. */
const PLUGIN_ID = /^[a-z0-9][a-z0-9-]*$/;

export function isValidPluginId(id: unknown): id is string {
  return typeof id === 'string' && PLUGIN_ID.test(id);
}

/**
 * A wildcard gateway answers for EVERY host through `match()`, so an exact host
 * in the same list could never be consulted: once the wildcard's `match()`
 * accepts, no later row is asked. The mix is a claim its author cannot mean, so
 * it fails at the manifest instead of silently dropping the exact entries.
 */
function wildcardExclusive(hosts: unknown[], where: string, fail: (msg: string) => never): void {
  if (hosts.length > 1 && hosts.some((h) => String(h) === '*')) {
    fail(`${where} mixes '*' with exact hosts — a wildcard gateway answers for every host, so its own exact claims can never be reached`);
  }
}

export function validatePluginManifest(manifest: unknown, label: string): void {
  const fail = (msg: string): never => {
    throw new Error(`${label}: ${msg}`);
  };
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) fail('not an object');
  const m = manifest as Record<string, unknown>;
  if (typeof m.id !== 'string' || !m.id) fail('id must be a non-empty string');
  else if (!isValidPluginId(m.id)) {
    fail(`id '${m.id}' must be a lowercase slug (a-z, 0-9, '-') — it is used as a plugin directory name`);
  }
  if (typeof m.name !== 'string' || !m.name) fail('name must be a non-empty string');
  if (typeof m.version !== 'string' || !m.version) fail('version must be a non-empty string');
  const isPositiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1;
  // `engines` is RETIRED (ADR-0036 Amendment 1): the engine version is the
  // contract version, so `apiVersion` (per part or top-level) is the whole
  // declaration. A package that still carries `engines` is not rejected for it.
  // --- Extension axes: `type` (exactly one) or `parts` (any subset) -------
  // ADR-0028: the axes are independent capabilities, so the manifest states
  // which slots a package fills. Both spellings are accepted, never together:
  // a manifest that names its axes twice has two truths to drift apart.
  const stringArray = (value: unknown, label: string): void => {
    if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' && v.trim())) {
      fail(`${label} must be a non-empty-string array`);
    }
  };
  // The claim's outbound-egress declaration (ADR-0018 step 3). Refused on a
  // wildcard claim: `'*'` is not a host, and a declaration that reached every
  // host would let one installed package pin the egress of the whole machine —
  // the exact blast radius Revision 4 was written to keep out of a claim.
  const declaredEgress = (value: unknown, label: string, hosts: unknown): void => {
    if (value === undefined) return;
    if (value !== 'inherit' && value !== 'proxy' && value !== 'direct') {
      fail(`${label} must be 'inherit', 'proxy' or 'direct'`);
    }
    if (Array.isArray(hosts) && hosts.some((h) => String(h).trim() === '*')) {
      fail(`${label} cannot ride a wildcard claim — it would pin the egress of every host`);
    }
  };
  if (m.type === undefined && m.parts === undefined) {
    if (m.apiVersion !== undefined && !isPositiveInt(m.apiVersion)) {
      fail('apiVersion must be a positive integer (the plugin contract version)');
    }
    fail('needs `type` (one axis) or `parts` (the axes this package occupies)');
  }
  if (m.type !== undefined && m.parts !== undefined) {
    fail('declares both `type` and `parts` — use `parts` for more than one axis, `type` for exactly one');
  }
  // Top-level wires/hosts are the SINGLE-part spelling of parts[].wires/hosts.
  if (m.wires !== undefined) stringArray(m.wires, 'wires');
  if (m.hosts !== undefined) stringArray(m.hosts, 'hosts');
  if (m.parts !== undefined) {
    if (!Array.isArray(m.parts) || m.parts.length === 0) fail('parts must be a non-empty array');
    // Not a cosmetic rule: a second copy of the claim list is exactly the kind
    // of drift a one-truth manifest exists to prevent.
    if (Array.isArray(m.wires) && m.wires.length > 0) {
      fail('a multi-part manifest declares `wires` on its model-service part, not at the top level');
    }
    if (Array.isArray(m.hosts) && m.hosts.length > 0) {
      fail('a multi-part manifest declares `hosts` on its client-gateway part, not at the top level');
    }
    if (m.apiVersion !== undefined && !isPositiveInt(m.apiVersion)) {
      fail('apiVersion must be a positive integer (the plugin contract version)');
    }
    const seen = new Set<string>();
    const partVersions: number[] = [];
    (m.parts as unknown[]).forEach((raw, i) => {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail(`parts[${i}] must be an object`);
      const part = raw as Record<string, unknown>;
      if (!isPluginType(part.type)) fail(`parts[${i}].type '${String(part.type)}' is not a plugin type`);
      // Validated above; the assertion keeps the rest of this block readable
      // without re-testing the same field.
      const partType = part.type as PluginType;
      // One instance per axis: the host registers one gateway and one adapter
      // per package id, so a second entry would silently lose.
      if (seen.has(partType)) fail(`parts declares '${partType}' twice — one part per extension axis`);
      seen.add(partType);
      if (part.apiVersion !== undefined && !isPositiveInt(part.apiVersion)) {
        fail(`parts[${i}].apiVersion must be a positive integer`);
      }
      if (m.apiVersion === undefined && !isPositiveInt(part.apiVersion)) {
        fail(`parts[${i}].apiVersion must be a positive integer (or declare top-level apiVersion for legacy packages)`);
      }
      partVersions.push((part.apiVersion ?? m.apiVersion) as number);
      if (part.wires !== undefined) stringArray(part.wires, `parts[${i}].wires`);
      if (part.hosts !== undefined) stringArray(part.hosts, `parts[${i}].hosts`);
      if (partType === 'model-service' && (!Array.isArray(part.wires) || part.wires.length === 0)) {
        fail(`parts[${i}] is a model-service part and needs a non-empty wires array`);
      }
      if (partType === 'client-gateway') {
        if (!Array.isArray(part.hosts) || part.hosts.length === 0) {
          fail(`parts[${i}] is a client-gateway part and needs a non-empty hosts array`);
        }
        wildcardExclusive(part.hosts as unknown[], `parts[${i}].hosts`, fail);
        declaredEgress(part.egress, `parts[${i}].egress`, part.hosts);
      } else if (part.egress !== undefined) {
        fail(`parts[${i}].egress declares the exit of a host, and only a client-gateway part claims hosts`);
      }
      if (partType === 'client-adapter' && (part.wires !== undefined || part.hosts !== undefined)) {
        fail(`parts[${i}] is a client-adapter part — it contributes a Client Hub hook, not wires or hosts`);
      }
      if (partType === 'local-engine' && (part.wires !== undefined || part.hosts !== undefined)) {
        fail(`parts[${i}] is a local-engine part — it contributes an engine definition, not wires or hosts`);
      }
    });
    // The top-level `apiVersion` of a multi-part manifest is a MIRROR for older
    // gateways (ADR-0036 Amendment 7): they only read that field, so it must
    // equal the highest per-part contract — otherwise an old gateway would judge
    // the package by a number the new one does not.
    if (m.apiVersion !== undefined) {
      const highest = Math.max(...partVersions);
      if (m.apiVersion !== highest) {
        fail(
          `top-level apiVersion ${String(m.apiVersion)} must equal the highest parts[].apiVersion (${highest}) — it is the compatibility mirror read by older gateways`
        );
      }
    }
  } else {
    if (!isPluginType(m.type)) fail(`unknown plugin type '${String(m.type)}'`);
    const singleType = m.type as PluginType;
    if (!isPositiveInt(m.apiVersion)) {
      const w = PLUGIN_AXIS_API[singleType];
      fail(`apiVersion must be a positive integer (the plugin contract version for ${singleType}; supported: ${formatWindow(w)})`);
    }
    if (m.type === 'model-service' && (!Array.isArray(m.wires) || m.wires.length === 0)) {
      fail('a model-service manifest needs a non-empty wires array');
    }
    if (m.type === 'client-gateway') {
      if (!Array.isArray(m.hosts) || m.hosts.length === 0) {
        fail('a client-gateway manifest needs a non-empty hosts array');
      }
      wildcardExclusive(m.hosts as unknown[], 'hosts', fail);
      declaredEgress(m.egress, 'egress', m.hosts);
    } else if (m.egress !== undefined) {
      fail('`egress` declares the exit of a host, and only a client-gateway plugin claims hosts');
    }
    if (m.type === 'local-engine' && (m.wires !== undefined || m.hosts !== undefined)) {
      fail('a local-engine manifest declares an engine, not wires or hosts');
    }
  }
  // Flat primitives only (ADR-0017 §7): a malformed schema fails loudly
  // instead of degrading silently in the console's generic form.
  if (m.configSchema !== undefined) validateConfigSchema(m.configSchema, label, m.configSections);
  if (m.configSections !== undefined && m.configSchema === undefined) {
    fail('configSections without configSchema groups nothing');
  }
  // The egress switch is core-owned vocabulary (`PLUGIN_EGRESS_CONFIG_KEY`), and
  // core INJECTS it into a package's schema. A package that declares the key
  // itself is refused here rather than silently shadowed: two rows named
  // `egress` in one drawer means the merged read can no longer say which one
  // the operator touched, and the operator's word on the egress is the whole
  // contract of that field. Refused for EVERY package type that could grow the
  // switch — model-service packages gain it too (ADR-0022 amendment).
  if (
    Array.isArray(m.configSchema) &&
    (m.configSchema as Array<Record<string, unknown>>).some((f) => f?.key === PLUGIN_EGRESS_CONFIG_KEY)
  ) {
    fail(`configSchema may not declare '${PLUGIN_EGRESS_CONFIG_KEY}' — the outbound-egress switch belongs to core`);
  }
  if (
    Array.isArray(m.configSchema) &&
    (m.configSchema as Array<Record<string, unknown>>).some((f) => f?.key === PLUGIN_CAPTURE_CONFIG_KEY)
  ) {
    fail(`configSchema may not declare '${PLUGIN_CAPTURE_CONFIG_KEY}' — the traffic-capture switch belongs to core`);
  }
  if (m.logo !== undefined && typeof m.logo !== 'string') fail('logo must be a string');
  // `state` paths are resolved against the OCR home and deleted on uninstall,
  // so a declaration must stay inside what uninstall owns: a path under
  // `plugins/`, or a top-level entry named `<id>.…` / `<id>-…`. The uninstall
  // sweep re-guards the same rule; this copy exists so the packager refuses the
  // package before an operator ever has it.
  if (m.state !== undefined) {
    stringArray(m.state, 'state');
    const id = String(m.id);
    for (const raw of m.state as string[]) {
      if (!resolvePluginStatePath(id, raw)) {
        fail(`state entry '${raw}' must be a path under 'plugins/' or a top-level '<id>.' / '<id>-' entry`);
      }
    }
  }
  if (
    m.description !== undefined &&
    typeof m.description !== 'string' &&
    (typeof m.description !== 'object' || m.description === null)
  ) {
    fail('description must be a string or locale map');
  }
  // Release history is presentation only, but a malformed entry is still a
  // packaging bug the console would render as a blank drawer: every field is
  // checked here, at the same install/load gate as the rest of the manifest.
  // Duplicate versions are refused because the console keys rows by version —
  // two notes for one release would silently collapse into one.
  if (m.changelog !== undefined) {
    if (!Array.isArray(m.changelog)) fail('changelog must be an array of release entries');
    const seenVersions = new Set<string>();
    (m.changelog as unknown[]).forEach((raw, i) => {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail(`changelog[${i}] must be an object`);
      const entry = raw as Record<string, unknown>;
      if (typeof entry.version !== 'string' || !entry.version.trim()) {
        fail(`changelog[${i}].version must be a non-empty string`);
      } else if (seenVersions.has(entry.version)) {
        fail(`changelog declares version '${entry.version}' twice`);
      } else {
        seenVersions.add(entry.version);
      }
      if (entry.date !== undefined && (typeof entry.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date))) {
        fail(`changelog[${i}].date must be a YYYY-MM-DD string`);
      }
      const notes = entry.notes;
      // EVERY declared locale must carry text: the console picks one locale and
      // renders it verbatim, so an empty value is a blank drawer for exactly the
      // operator whose language the author thought was translated.
      const notesPresent =
        typeof notes === 'string'
          ? notes.trim().length > 0
          : isTextOrLocaleMap(notes) &&
            Object.keys(notes as Record<string, string>).length > 0 &&
            Object.values(notes as Record<string, string>).every((text) => text.trim().length > 0);
      if (!notesPresent) fail(`changelog[${i}].notes must be a non-empty string or a locale map of strings`);
    });
  }
  if (m.warningLabels !== undefined) {
    if (typeof m.warningLabels !== 'object' || m.warningLabels === null || Array.isArray(m.warningLabels)) {
      fail('warningLabels must be an object keyed by warning code');
    }
    for (const [code, text] of Object.entries(m.warningLabels as Record<string, unknown>)) {
      // A code is the ABI the hook returns; the console looks it up verbatim.
      if (!/^[a-z][a-z0-9_]*$/.test(code)) fail(`warningLabels key '${code}' must be a lowercase code (a-z, 0-9, _)`);
      if (!isTextOrLocaleMap(text)) fail(`warningLabels['${code}'] must be a string or a locale map of strings`);
    }
  }
  if (m.clientText !== undefined) {
    const ct = m.clientText;
    if (typeof ct !== 'object' || ct === null || Array.isArray(ct)) {
      fail('clientText must be an object');
    } else {
      const rec = ct as Record<string, unknown>;
      for (const key of Object.keys(rec)) {
        if (key !== 'setupOk' && key !== 'teardownOk' && key !== 'hint' && key !== 'errors' && key !== 'family') {
          fail(`clientText key '${key}' is not one of setupOk, teardownOk, hint, errors, family`);
        }
      }
      for (const simple of ['setupOk', 'teardownOk', 'hint'] as const) {
        const v = rec[simple];
        if (v !== undefined && !isTextOrLocaleMap(v)) {
          fail(`clientText.${simple} must be a string or a locale map of strings`);
        }
      }
      for (const mapName of ['errors', 'family'] as const) {
        const map = rec[mapName];
        if (map === undefined) continue;
        if (typeof map !== 'object' || map === null || Array.isArray(map)) {
          fail(`clientText.${mapName} must be an object keyed by code`);
          continue;
        }
        for (const [code, text] of Object.entries(map as Record<string, unknown>)) {
          // A code is the ABI the hook returns; the console looks it up verbatim.
          if (!/^[a-z][a-zA-Z0-9_]*$/.test(code)) fail(`clientText.${mapName} key '${code}' must be a lowerCamel or snake_case code`);
          if (!isTextOrLocaleMap(text)) fail(`clientText.${mapName}['${code}'] must be a string or a locale map of strings`);
        }
      }
    }
  }
  if (m.clientRank !== undefined && (typeof m.clientRank !== 'number' || !Number.isInteger(m.clientRank) || m.clientRank < 1)) {
    fail('clientRank must be a positive integer');
  }
  if (m.presets !== undefined) {
    if (!Array.isArray(m.presets)) fail('presets must be an array');
    for (const preset of m.presets as unknown[]) {
      if (typeof preset !== 'object' || preset === null) fail('preset must be an object');
      const p = preset as Record<string, unknown>;
      if (typeof p.presetId !== 'string' || !p.presetId) fail('preset.presetId must be a non-empty string');
      if (typeof p.providerId !== 'string' || !p.providerId) fail('preset.providerId must be a non-empty string');
      const protocol = typeof p.protocol === 'string' && p.protocol ? p.protocol : p.npm;
      if (typeof protocol !== 'string' || !protocol) fail('preset.protocol must be a non-empty string');
      if (typeof p.baseUrl !== 'string' || !p.baseUrl) fail('preset.baseUrl must be a non-empty string');
      if (
        p.displayName !== undefined &&
        typeof p.displayName !== 'string' &&
        (typeof p.displayName !== 'object' || p.displayName === null)
      ) {
        fail('preset.displayName must be a string or locale map');
      }
    }
  }
}

const CONFIG_FIELD_TYPES: Record<string, true> = { string: true, number: true, boolean: true, 'string[]': true, enum: true };

/** Global contract key for every plugin config field using `control: 'mappings'`.
 *  Any plugin declaring a `mappings` control MUST use this key (and since keys
 *  are unique per schema, a plugin can declare at most one mapping table). */
export const PLUGIN_MODEL_MAPPINGS_KEY = 'modelMappings';

/** Closed console widget vocabulary → the field types each control can drive.
 *  A new widget is a CONSOLE capability (added here, in the renderer and in the
 *  ADR), never something a plugin can invent. */
const CONFIG_CONTROLS: Record<string, Record<string, true>> = {
  text: { string: true },
  textarea: { string: true, 'string[]': true },
  model: { string: true },
  models: { 'string[]': true },
  // A mapping table of `[!]client=target[@effort][#label]` specs; each row maps
  // one of the client's OWN model ids onto an OCR model the gateway rewrites to
  // (a leading `!` marks a disabled row that stays stored without firing).
  mappings: { 'string[]': true },
  // A short closed choice rendered as joined buttons instead of a dropdown --
  // the console's own mode switches (none / custom / follow) use the same shape.
  segmented: { enum: true },
  // The stable id of a gateway API key (the label/meta come from the live key
  // list); stored as a plain string so the plugin never receives the secret.
  apiKey: { string: true },
};

/** `title`/`desc` follow the manifest locale-map convention: a plain string or
 *  a BCP-47 keyed map of strings. */
function isTextOrLocaleMap(v: unknown): boolean {
  if (typeof v === 'string') return true;
  return (
    typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every((text) => typeof text === 'string')
  );
}

/** A declared `default` must already be valid for its own type: the merge
 *  falls back silently on a wrong-typed stored value, so a wrong-typed DEFAULT
 *  would hand the plugin a value its own schema forbids. Returns the complaint
 *  or null when the default is fine. */
function defaultComplaint(field: Record<string, unknown>): string | null {
  const d = field.default;
  switch (field.type) {
    case 'boolean':
      return typeof d === 'boolean' ? null : 'must be a boolean';
    case 'number':
      if (typeof d !== 'number' || !Number.isFinite(d)) return 'must be a finite number';
      if (typeof field.min === 'number' && d < field.min) return `must be >= min (${field.min})`;
      if (typeof field.max === 'number' && d > field.max) return `must be <= max (${field.max})`;
      return null;
    case 'string':
      return typeof d === 'string' ? null : 'must be a string';
    case 'string[]':
      return Array.isArray(d) && d.every((x) => typeof x === 'string') ? null : 'must be a string array';
    case 'enum':
      return typeof d === 'string' && (field.values as string[]).includes(d)
        ? null
        : 'must be one of the declared enum values';
    default:
      return null;
  }
}

/** Validate one plugin's `configSchema` (flat primitive fields, ADR-0017 §7)
 *  and, when given, its `configSections` grouping. */
export function validateConfigSchema(schema: unknown, label: string, sections?: unknown): void {
  const fail = (msg: string): never => {
    throw new Error(`${label}: ${msg}`);
  };
  if (!Array.isArray(schema)) fail('configSchema must be an array');
  const seen = new Set<string>();
  for (const field of schema as Array<Record<string, unknown>>) {
    if (!field || typeof field !== 'object') fail('configSchema field must be an object');
    if (typeof field.key !== 'string' || !field.key) fail('every configSchema field needs a non-empty key');
    // checked above — TS cannot narrow the property access through `fail`
    const key = field.key as string;
    if (seen.has(key)) fail(`duplicate configSchema key '${key}'`);
    seen.add(key);
    if (typeof field.type !== 'string' || CONFIG_FIELD_TYPES[field.type] !== true) {
      fail(`'${field.key}' has unknown configSchema type '${String(field.type)}'`);
    }
    if (field.type === 'enum' && (!Array.isArray(field.values) || field.values.length === 0 || !field.values.every((v) => typeof v === 'string'))) {
      fail(`enum '${field.key}' needs a non-empty string values[]`);
    }
    // The label/description and the numeric bounds are DATA the console renders
    // and coerces against. They are declared in the same block as `key`, so an
    // unvalidated wrong type here would break the form (or the number bounds)
    // silently after a successful install — the opposite of this validator's
    // promise.
    for (const prop of ['title', 'desc'] as const) {
      if (field[prop] !== undefined && !isTextOrLocaleMap(field[prop])) {
        fail(`'${key}' ${prop} must be a string or a locale map of strings`);
      }
    }
    for (const prop of ['min', 'max'] as const) {
      if (field[prop] !== undefined && typeof field[prop] !== 'number') fail(`'${key}' ${prop} must be a number`);
    }
    if (field.default !== undefined) {
      const complaint = defaultComplaint(field);
      if (complaint !== null) fail(`'${key}' default ${complaint}`);
    }
    if (field.control !== undefined) {
      const drives = typeof field.control === 'string' ? CONFIG_CONTROLS[field.control] : undefined;
      if (!drives) fail(`'${key}' has unknown control '${String(field.control)}'`);
      if ((drives as Record<string, true>)[field.type as string] !== true) {
        fail(`'${key}' control '${String(field.control)}' cannot drive a ${String(field.type)} field`);
      }
      if (field.control === 'mappings' && key !== PLUGIN_MODEL_MAPPINGS_KEY) {
        fail(`'${key}' control 'mappings' must use the contract key '${PLUGIN_MODEL_MAPPINGS_KEY}'`);
      }
    }
    if (field.placement !== undefined && !CONFIG_PLACEMENTS.includes(field.placement as never)) {
      fail(`'${key}' placement must be one of ${CONFIG_PLACEMENTS.join(', ')}`);
    }
    if (field.enumLabels !== undefined) {
      if (field.type !== 'enum') fail(`'${key}' enumLabels is only meaningful on an enum field`);
      const labels = field.enumLabels;
      if (typeof labels !== 'object' || labels === null || Array.isArray(labels)) {
        fail(`'${key}' enumLabels must be an object keyed by value`);
      }
      const declared = new Set((field.values as string[] | undefined) ?? []);
      for (const [value, text] of Object.entries(labels as Record<string, unknown>)) {
        if (!declared.has(value)) fail(`'${key}' enumLabels names undeclared value '${value}'`);
        if (!isTextOrLocaleMap(text)) fail(`'${key}' enumLabels['${value}'] must be a string or a locale map of strings`);
      }
    }
    if (field.essential !== undefined && typeof field.essential !== 'boolean') {
      fail(`'${key}' essential must be a boolean`);
    }
  }

  // Second pass — `visibleWhen` names a SIBLING field, so a forward reference is
  // legal and the target must already be validated above. Display-only: the
  // merge never reads this, but a wrong reference would silently show a field
  // that can never apply (or hide one forever), which is exactly the silent
  // degradation this validator exists to prevent.
  const fields = schema as Array<Record<string, unknown>>;
  const byKey = new Map<string, Record<string, unknown>>();
  for (const field of fields) byKey.set(field.key as string, field);
  for (const field of fields) {
    if (field.visibleWhen === undefined) continue;
    const key = field.key as string;
    const when = field.visibleWhen as Record<string, unknown> | null;
    if (typeof when !== 'object' || when === null || Array.isArray(when)) {
      fail(`'${key}' visibleWhen must be an object`);
    }
    const cond = when as { key?: unknown; equals?: unknown; in?: unknown };
    if (typeof cond.key !== 'string' || !cond.key) fail(`'${key}' visibleWhen needs a field key`);
    if (cond.key === key) fail(`'${key}' visibleWhen cannot reference itself`);
    const target = byKey.get(cond.key as string);
    if (!target) fail(`'${key}' visibleWhen references unknown field '${String(cond.key)}'`);
    const allowed = discreteValues(target as Record<string, unknown>);
    if (allowed === null) {
      fail(`'${key}' visibleWhen references '${String(cond.key)}', which is not an enum or boolean field`);
    }
    const hasEquals = cond.equals !== undefined;
    const hasIn = cond.in !== undefined;
    if (hasEquals === hasIn) fail(`'${key}' visibleWhen needs exactly one of equals / in`);
    if (hasEquals && !(allowed as Set<unknown>).has(cond.equals)) {
      fail(`'${key}' visibleWhen equals ${JSON.stringify(cond.equals)}, which '${String(cond.key)}' never holds`);
    }
    if (hasIn) {
      const list = cond.in;
      if (!Array.isArray(list) || list.length === 0) fail(`'${key}' visibleWhen.in must be a non-empty array`);
      for (const value of list as unknown[]) {
        if (!(allowed as Set<unknown>).has(value)) {
          fail(`'${key}' visibleWhen.in names ${JSON.stringify(value)}, which '${String(cond.key)}' never holds`);
        }
      }
    }
  }
  assertNoVisibilityCycle(fields, fail);
  if (sections !== undefined) validateSections(sections, fields, fail);
}

/** `configSections` is grouping only (no layout, no tabs): ids must be unique,
 *  every `field.section` must name one of them, and the titles follow the same
 *  locale-map convention as everything else. A dangling reference would put a
 *  field in a group nobody renders, so it fails at install instead. */
function validateSections(
  sections: unknown,
  fields: Array<Record<string, unknown>>,
  fail: (msg: string) => never
): void {
  if (!Array.isArray(sections)) fail('configSections must be an array');
  const ids = new Set<string>();
  const referenced = new Set<string>();
  for (const section of sections as Array<Record<string, unknown>>) {
    if (!section || typeof section !== 'object' || Array.isArray(section)) fail('configSections entry must be an object');
    if (typeof section.id !== 'string' || !section.id) fail('every configSections entry needs a non-empty id');
    const id = section.id as string;
    if (ids.has(id)) fail(`duplicate configSections id '${id}'`);
    ids.add(id);
    if (section.title !== undefined && !isTextOrLocaleMap(section.title)) {
      fail(`section '${id}' title must be a string or a locale map of strings`);
    }
    if (section.desc !== undefined && !isTextOrLocaleMap(section.desc)) {
      fail(`section '${id}' desc must be a string or a locale map of strings`);
    }
    if (section.advanced !== undefined && typeof section.advanced !== 'boolean') {
      fail(`section '${id}' advanced must be a boolean`);
    }
  }
  for (const field of fields) {
    if (field.section === undefined) continue;
    if (typeof field.section !== 'string' || !field.section) fail(`'${String(field.key)}' section must be a non-empty string`);
    if (!ids.has(field.section as string)) {
      fail(`'${String(field.key)}' names unknown configSections id '${String(field.section)}'`);
    }
    referenced.add(field.section as string);
  }
  // A declared group nothing references is either a typo in a field or dead
  // declaration — both render as a heading that never appears, so they fail here.
  for (const id of ids) {
    if (!referenced.has(id)) fail(`configSections id '${id}' is not referenced by any field`);
  }
}

/** The value domain of a condition target: an enum's declared values, or
 *  booleans. Anything else has no discrete values to test against. */
function discreteValues(field: Record<string, unknown>): Set<unknown> | null {
  if (field.type === 'enum') return new Set((field.values as string[] | undefined) ?? []);
  if (field.type === 'boolean') return new Set([true, false]);
  return null;
}

/** `visibleWhen` chains must not cycle: 'A while B' plus 'B while A' could never
 *  both be shown, so the form would silently lose a field. */
function assertNoVisibilityCycle(fields: Array<Record<string, unknown>>, fail: (msg: string) => never): void {
  const edge = new Map<string, string>();
  for (const field of fields) {
    const when = field.visibleWhen as { key?: unknown } | null | undefined;
    if (when && typeof when.key === 'string') edge.set(field.key as string, when.key);
  }
  const state = new Map<string, 1 | 2>();
  const visit = (key: string): void => {
    const seen = state.get(key);
    if (seen === 2) return;
    if (seen === 1) fail(`visibleWhen cycle through '${key}'`);
    state.set(key, 1);
    const next = edge.get(key);
    if (next !== undefined) visit(next);
    state.set(key, 2);
  };
  for (const key of edge.keys()) visit(key);
}
