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
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../cli/paths.js';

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
  /** The egress the market's reads and downloads take (ADR-0022 / ADR-0044).
   *  Absent = `direct`. */
  egress?: LocalEgress;
  /** Engine-level setup values, per engine id (ADR-0045 §10) — optional pins
   *  over the directories the gateway owns (Strata: workspace/dataRoot/python).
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
}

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

export function readLocalModelSettings(): LocalModelSettings {
  try {
    const parsed = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: LocalModelSettings = {};
    for (const key of ['hfEndpoint', 'hfToken', 'modelsDir'] as const) {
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
    // Engine console switches: a row stores an explicit boolean that DIVERGES
    // from the engine's default state (see ENGINES_DISABLED_BY_DEFAULT). Any
    // other value (junk, a string) reads as the default so a hand-edited file
    // can never hide an engine by accident.
    const engines = parsed.engines;
    if (engines && typeof engines === 'object' && !Array.isArray(engines)) {
      const clean: Record<string, { enabled?: boolean }> = {};
      for (const [engineId, blob] of Object.entries(engines as Record<string, unknown>)) {
        if (!blob || typeof blob !== 'object' || Array.isArray(blob)) continue;
        const enabled = (blob as { enabled?: unknown }).enabled;
        if (enabled === false) clean[engineId] = { enabled: false };
        else if (enabled === true && ENGINES_DISABLED_BY_DEFAULT.includes(engineId)) clean[engineId] = { enabled: true };
      }
      if (Object.keys(clean).length > 0) out.engines = clean;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeLocalModelSettings(next: LocalModelSettings): void {
  fs.mkdirSync(path.dirname(localSettingsFile()), { recursive: true });
  fs.writeFileSync(localSettingsFile(), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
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

/** Engines switched OFF unless the operator explicitly enables them.
 *  llm-asm is a niche combination (Linux x64 + Ampere/Blackwell NVIDIA,
 *  source-built): out of the box it costs every operator a catalog entry and
 *  a verdict pass it will almost never answer. The literal id, not the
 *  engines.ts constant — this module is imported BY engines.ts, and importing
 *  back would close a load-time cycle. */
const ENGINES_DISABLED_BY_DEFAULT = ['llm-asm'];

/** The engine's OUT-OF-BOX state: enabled, except ENGINES_DISABLED_BY_DEFAULT.
 *  The settings PUT stores a row only when the operator's choice diverges from
 *  this, so absence always reads as the default — never a stale override. */
export function isEngineEnabledByDefault(engineId: string): boolean {
  return !ENGINES_DISABLED_BY_DEFAULT.includes(engineId);
}

/** The per-engine console switch: a disabled engine stays registered but
 *  refuses to install/build/launch (ADR-0045 §10). Absent = the engine's
 *  default state (enabled, except ENGINES_DISABLED_BY_DEFAULT). */
export function resolveEngineEnabled(engineId: string): boolean {
  const stored = readLocalModelSettings().engines?.[engineId]?.enabled;
  if (typeof stored === 'boolean') return stored;
  return !ENGINES_DISABLED_BY_DEFAULT.includes(engineId);
}
