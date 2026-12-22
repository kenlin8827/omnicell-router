/**
 * Local-models settings (console-configurable, persisted at
 * `<ocrHome>/local-settings.json`).
 *
 * Three console fields override the environment defaults, each resolved at
 * use time with the chain  page setting → environment variable → built-in
 * default:
 * - hfEndpoint: the HuggingFace base URL (a mirror such as hf-mirror.com).
 *   Env: HF_ENDPOINT / OCR_HF_ENDPOINT; default: the public hub.
 * - hfToken: bearer token for gated repos. Env: HF_TOKEN / OCR_HF_TOKEN.
 * GitHub API token (raises the anonymous 60/h limit) is NOT here — it is a
 * NEUTRAL integration credential owned by `integrations/github.ts`, read by
 * the harness, plugin market and engine releases alike (ADR-0037).
 * - modelsDir: where GGUF weights are stored; default `<ocrHome>/models`.
 *
 * `hfEndpointPresets` is the operator's own mirror list (console-only): extra
 * rows in the settings page's preset picker. It is never a fallback — the
 * effective mirror stays `hfEndpoint` above, picked explicitly by the operator.
 *
 * `egress` is the market's outbound choice (console-only, no env spelling): `direct`
 * dials the runtime's own fetch, `proxy` dials the operator's outbound endpoint.
 * It is a separate axis from `hfEndpoint`: the mirror decides WHICH HOST is
 * asked, the egress decides HOW the connection leaves this machine, and the two
 * compose (a mirror read through the proxy is the common CN setup).
 *
 * The file is read on every use (a few hundred bytes): console edits apply
 * to the next request without a gateway restart.
 */
import path from 'node:path';
import { getOcrHomeDir } from '../cli/paths.js';
import { openJsonStore } from '../kv/json-store.js';
/**
 * Known on-disk model libraries the background sync can watch. The ids match
 * the import source switch (`path` is never a sync source: an operator path is
 * a one-off choice, not a library root).
 */
export const LIBRARY_SYNC_SOURCE_IDS = ['huggingface', 'lmstudio', 'ollama'] as const;
export type LibrarySyncSourceId = (typeof LIBRARY_SYNC_SOURCE_IDS)[number];

/** Per-source opt-in for automatic library import. Only `true` rows are
 *  stored — absence is the one spelling of "off", exactly like the engine
 *  switches below. */
export type LocalLibrarySyncSettings = Partial<Record<LibrarySyncSourceId, boolean>>;

export interface LocalModelSettings {
  /** HuggingFace base URL override (mirror). Absent = env/default. */
  hfEndpoint?: string;
  /** Operator-added mirrors, shown as extra rows in the settings page's
   *  preset list. Picker rows only — NEVER a fallback chain: the effective
   *  mirror stays the single `hfEndpoint` above, and picking a row is still an
   *  explicit apply. Absent = only the built-in presets. */
  hfEndpointPresets?: HfMirrorPreset[];
  /** Bearer token override. Absent = env/anonymous. */
  hfToken?: string;
  /** GGUF storage directory override. Absent = `<ocrHome>/models`. */
  modelsDir?: string;
  /** Python package index URL override (pip), used by pip installs the
   *  gateway spawns (the poly-strata front-end). Absent = env PIP_INDEX_URL /
   *  the interpreter's own pip config / public PyPI. */
  pipIndex?: string;
  /** The egress the market's reads and downloads take (ADR-0022 / ADR-0044).
   *  Absent = `direct`. */
  egress?: LocalEgress;
  /** Engine-level setup values, per engine id (ADR-0045 §10) — optional pins
   *  over the directories the gateway owns (workspace / dataRoot / python).
   *  Keys and values are validated by the owning engine's `setup.normalize`;
   *  this store keeps only string maps. */
  engineSetup?: Record<string, Record<string, string>>;
  /** Per-engine console switch (ADR-0045 §10): a disabled engine stays
   *  REGISTERED (its card, its files, its verdict vocabulary all survive) but
   *  refuses to install, build or launch, and its `serves()` verdict answers
   *  false so it never lands in a model's `runnable` list. Only DISABLED rows
   *  are stored — the flag mirrors `InstalledModel.enabled`, and absence is
   *  the one spelling of "enabled". */
  engines?: Record<string, { enabled?: boolean }>;
  /** Operator engine preference order (`/local-settings` engine card): engine
   *  ids, highest priority first. Listed engines lead the console catalog (the
   *  run picker included) and are the default pick ahead of unlisted engines,
   *  which keep the catalog order after them (ADR-0045 amendment 2026-12-13).
   *  Absent = catalog order alone. */
  engineOrder?: string[];
  /** Opt-in automatic import from known model libraries (ADR-0043). A source
   *  is watched only while its row is `true`; sync registers NEW GGUF files
   *  in place and never removes a row whose file disappeared. */
  librarySync?: LocalLibrarySyncSettings;
  /** Parallel range connections per large download (ADR-0059): 1 = sequential,
   *  2..MAX_DOWNLOAD_CONNECTIONS = split the file across that many connections.
   *  Absent = DEFAULT_DOWNLOAD_CONNECTIONS. */
  downloadConnections?: number;
}

/** Parallel range connections for a single-source transfer (ADR-0059). The
 *  default is deliberately modest — a single CDN connection is often capped
 *  around 11 MB/s while the host link allows far more, and six streams clear
 *  that cap without hammering the origin. */
export const DEFAULT_DOWNLOAD_CONNECTIONS = 6;
export const MAX_DOWNLOAD_CONNECTIONS = 16;

/** The market's egress: `direct` uses the runtime's own fetch, `proxy` the
 *  operator's outbound endpoint — never a third "guess" egress. */
export type LocalEgress = 'direct' | 'proxy';

/** One operator-added mirror: the base URL plus the short label the settings
 *  page paints as the row's chip (the built-ins carry regional badges instead,
 *  custom rows have no built-in identity, so the operator names them). */
export interface HfMirrorPreset {
  url: string;
  label: string;
}

/** Upper bound on operator-added mirror presets: the list is picker rows, not
 *  a browsing surface, and an unbounded array would turn the settings file
 *  into a host list nobody scrolls. */
export const HF_MIRROR_PRESETS_MAX = 12;

/** Row labels are chips, not descriptions: ten characters, counted by code
 *  point so ten CJK characters fit and an emoji is one. */
export const HF_MIRROR_PRESET_LABEL_MAX = 10;

/** Trim + drop trailing slashes — the one spelling of a mirror URL, shared by
 *  the stored endpoint, the env fallback and every preset row. */
export function normalizeMirrorUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

/** A preset is a real HTTP(S) base URL, nothing else. */
export function isMirrorUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/** Trim + slice a label to the chip budget, by code point. */
export function clampMirrorLabel(raw: string): string {
  return [...raw.trim()].slice(0, HF_MIRROR_PRESET_LABEL_MAX).join('').trim();
}

/** The label to store/display: the clamped input, or a hostname-derived chip
 *  for a legacy URL-only row / hand-edited entry missing its label — the
 *  picker row always needs something to paint. A host longer than the budget
 *  is reduced to its leading label (the part that names the mirror; an IPv4
 *  address keeps all four parts and just clamps). */
export function presetLabelOrDefault(raw: string, url: string): string {
  const label = clampMirrorLabel(raw);
  if (label) return label;
  try {
    const host = new URL(url).hostname.replace(/^www\./i, '');
    if ([...host].length <= HF_MIRROR_PRESET_LABEL_MAX) return host;
    if (/^\d+(?:\.\d+){3}$/.test(host)) return clampMirrorLabel(host);
    return clampMirrorLabel(host.split('.')[0]);
  } catch {
    return clampMirrorLabel(url.replace(/^https?:\/\//i, ''));
  }
}

export function localSettingsFile(): string {
  return path.join(getOcrHomeDir(), 'local-settings.json');
}

/** The built-in storage location every fallback ends at. */
export function defaultModelsDir(): string {
  return path.join(getOcrHomeDir(), 'models');
}

/**
 * A handle per operation: the path follows `OCR_HOME`, which tests and the
 * portable layout move under a live process, so it must not be memoized.
 */
function settingsStore() {
  return openJsonStore({
    filePath: localSettingsFile,
    logTag: '[local-settings]',
    throwOnPersistError: true,
  });
}

/** Anything that is not a JSON object (an array included) is not a settings document. */
function settingsRecord(parsed: unknown): Record<string, unknown> | null {
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

export function readLocalModelSettings(): LocalModelSettings {
  const outcome = settingsStore().load(settingsRecord);
  if (outcome.status !== 'ok') return {};
  {
    const parsed = outcome.value;
    const out: LocalModelSettings = {};
    for (const key of ['hfEndpoint', 'hfToken', 'modelsDir', 'pipIndex'] as const) {
      const value = parsed[key];
      if (typeof value === 'string' && value.trim()) out[key] = value.trim();
    }
    // Preset rows: drop anything that is not a usable base URL (a hand-edited
    // file must not put junk in the picker), then dedupe and bound. A bare URL
    // string is the interim shape this file briefly stored — read it with the
    // host as label instead of losing the row.
    if (Array.isArray(parsed.hfEndpointPresets)) {
      const presets: HfMirrorPreset[] = [];
      for (const raw of parsed.hfEndpointPresets) {
        const url = typeof raw === 'string' ? raw : (raw as { url?: unknown } | null)?.url;
        if (typeof url !== 'string') continue;
        const normalized = normalizeMirrorUrl(url);
        if (!isMirrorUrl(normalized) || presets.some((preset) => preset.url === normalized)) continue;
        const rawLabel = typeof raw === 'string' ? '' : (raw as { label?: unknown }).label;
        presets.push({
          url: normalized,
          label: presetLabelOrDefault(typeof rawLabel === 'string' ? rawLabel : '', normalized),
        });
        if (presets.length >= HF_MIRROR_PRESETS_MAX) break;
      }
      if (presets.length > 0) out.hfEndpointPresets = presets;
    }
    if (parsed.egress === 'proxy') out.egress = 'proxy';
    else if (parsed.egress === 'direct') out.egress = 'direct';
    // Engine setup maps: keep only string→string entries; the owning engine's
    // normalize() decides which KEYS are real when the value is read.
    const setup = parsed.engineSetup;
    if (setup && typeof setup === 'object' && !Array.isArray(setup)) {
      const clean: Record<string, Record<string, string>> = {};
      for (const [engineId, blob] of Object.entries(setup as Record<string, unknown>)) {
        if (!blob || typeof blob !== 'object' || Array.isArray(blob)) continue;
        const values: Record<string, string> = {};
        for (const [key, value] of Object.entries(blob as Record<string, unknown>)) {
          if (typeof value === 'string' && value.trim()) values[key] = value.trim();
        }
        if (Object.keys(values).length > 0) clean[engineId] = values;
      }
      if (Object.keys(clean).length > 0) out.engineSetup = clean;
    }
    // Engine console switches: a row holds an explicit boolean; which value is
    // the DIVERGENT one depends on the engine's own `enabledByDefault`, which
    // this module cannot know (engines.ts imports settings.ts). Any other
    // value (junk, a string) reads as the default so a hand-edited file can
    // never hide an engine by accident.
    const engines = parsed.engines;
    if (engines && typeof engines === 'object' && !Array.isArray(engines)) {
      const clean: Record<string, { enabled?: boolean }> = {};
      for (const [engineId, blob] of Object.entries(engines as Record<string, unknown>)) {
        if (!blob || typeof blob !== 'object' || Array.isArray(blob)) continue;
        const enabled = (blob as { enabled?: unknown }).enabled;
        if (typeof enabled === 'boolean') clean[engineId] = { enabled };
      }
      if (Object.keys(clean).length > 0) out.engines = clean;
    }
    // Operator engine preference order: strings only, trimmed and deduped.
    // Unknown ids are KEPT — a package engine can be unregistered for a while,
    // and its position must survive to the reinstall; the sorter skips ids no
    // registry row carries.
    if (Array.isArray(parsed.engineOrder)) {
      const order: string[] = [];
      for (const raw of parsed.engineOrder) {
        if (typeof raw !== 'string') continue;
        const id = raw.trim();
        if (id && !order.includes(id)) order.push(id);
      }
      if (order.length > 0) out.engineOrder = order;
    }
    // Library auto-sync opt-ins: only an explicit `true` turns a source on.
    // `false`/junk read as off and are dropped on the next write, so a
    // hand-edited file can never activate a background scan by accident.
    const librarySync = parsed.librarySync;
    if (librarySync && typeof librarySync === 'object' && !Array.isArray(librarySync)) {
      const clean: LocalLibrarySyncSettings = {};
      for (const source of LIBRARY_SYNC_SOURCE_IDS) {
        if ((librarySync as Record<string, unknown>)[source] === true) clean[source] = true;
      }
      if (Object.keys(clean).length > 0) out.librarySync = clean;
    }
    // Parallel connections: a hand-edited junk value falls back to the default
    // rather than breaking downloads; only a bounded integer is honoured.
    if (
      typeof parsed.downloadConnections === 'number' &&
      Number.isInteger(parsed.downloadConnections) &&
      parsed.downloadConnections >= 1 &&
      parsed.downloadConnections <= MAX_DOWNLOAD_CONNECTIONS
    ) {
      out.downloadConnections = parsed.downloadConnections;
    }
    return out;
  }
}

export function writeLocalModelSettings(next: LocalModelSettings): void {
  const store = settingsStore();
  // Load first so a malformed document is moved aside instead of overwritten.
  store.load(settingsRecord);
  store.write(next);
}

export type SettingsSource = 'setting' | 'env' | 'default';

/** Effective HuggingFace base URL (trailing slashes stripped). */
export function resolveHfEndpoint(): { url: string; source: SettingsSource } {
  const stored = readLocalModelSettings().hfEndpoint;
  if (stored) return { url: normalizeMirrorUrl(stored), source: 'setting' };
  const env = process.env.HF_ENDPOINT?.trim() || process.env.OCR_HF_ENDPOINT?.trim();
  if (env) return { url: normalizeMirrorUrl(env), source: 'env' };
  return { url: 'https://huggingface.co', source: 'default' };
}

/** Effective pip index URL (trailing slashes stripped). The origin is the
 *  simple-index root pip expects (`--index-url`). */
export function resolvePipIndex(): { url: string; source: SettingsSource } {
  const stored = readLocalModelSettings().pipIndex;
  if (stored) return { url: normalizeMirrorUrl(stored), source: 'setting' };
  const env = process.env.PIP_INDEX_URL?.trim();
  if (env) return { url: normalizeMirrorUrl(env), source: 'env' };
  return { url: 'https://pypi.org/simple', source: 'default' };
}

/** Effective bearer token ('' when anonymous). */
export function resolveHfToken(): { token: string; source: 'setting' | 'env' | 'none' } {
  const stored = readLocalModelSettings().hfToken;
  if (stored) return { token: stored, source: 'setting' };
  const env = process.env.HF_TOKEN?.trim() || process.env.OCR_HF_TOKEN?.trim();
  if (env) return { token: env, source: 'env' };
  return { token: '', source: 'none' };
}

/** Effective GGUF storage directory. */
export function resolveModelsDir(): { dir: string; source: 'setting' | 'default' } {
  const stored = readLocalModelSettings().modelsDir;
  if (stored) return { dir: stored, source: 'setting' };
  return { dir: defaultModelsDir(), source: 'default' };
}

/** Effective market egress. No environment spelling on purpose: the console switch
 *  IS the operator's decision, and a launch-time export silently overriding a
 *  saved `direct` would be the same leak the switch exists to prevent. */
export function resolveLocalEgress(): { egress: LocalEgress; source: 'setting' | 'default' } {
  const stored = readLocalModelSettings().egress;
  if (stored) return { egress: stored, source: 'setting' };
  return { egress: 'direct', source: 'default' };
}

/** The engine's OUT-OF-BOX state: enabled unless its `EngineDef` declares
 *  `enabledByDefault: false` (ADR-0045 §10). Core holds no engine-id list —
 *  the declaration travels with the engine, so a package states its own
 *  default. The settings PUT stores a row only when the operator's choice
 *  diverges from this, so absence always reads as the default. */
export function isEngineEnabledByDefault(enabledByDefault = true): boolean {
  return enabledByDefault !== false;
}

/** The per-engine console switch: a disabled engine stays registered but
 *  refuses to install/build/launch (ADR-0045 §10). `enabledByDefault` is the
 *  engine's OWN declaration; a stored operator row always wins. */
export function resolveEngineEnabled(engineId: string, enabledByDefault = true): boolean {
  const stored = readLocalModelSettings().engines?.[engineId]?.enabled;
  if (typeof stored === 'boolean') return stored;
  return enabledByDefault !== false;
}

/** Effective parallel download connections (ADR-0059). */
export function resolveDownloadConnections(): { connections: number; source: SettingsSource } {
  const stored = readLocalModelSettings().downloadConnections;
  if (typeof stored === 'number') return { connections: stored, source: 'setting' };
  return { connections: DEFAULT_DOWNLOAD_CONNECTIONS, source: 'default' };
}

/** Enabled library sources, in the console's fixed order. Reads the store on
 *  every call: the scheduler has no cached copy, so a console toggle applies
 *  on the next tick without a gateway restart. */
export function resolveLibrarySyncSources(settings: LocalModelSettings = readLocalModelSettings()): LibrarySyncSourceId[] {
  return LIBRARY_SYNC_SOURCE_IDS.filter((source) => settings.librarySync?.[source] === true);
}
