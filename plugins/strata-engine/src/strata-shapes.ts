/**
 * Strata shape-engine components (`strata-q4-lite`, `strata-hy4`, …).
 *
 * A shape engine is compiled for ONE model geometry and must not replace the
 * general `strata-engine` (vendor `packaging/UPDATES.md`). The pinned table
 * (`strata-assets.ts`) names every shape archive with its release tag, size
 * and digest; this module matches one for the host, installs it under
 * `<ocrHome>/engines/strata/shapes/`, and answers which components are present
 * so the catalog gate can clear.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { EngineAsset, EngineDetectSummary, InstallEvent } from '../../../backend/src/local/engine-runtime.js';
import { strataPackages, strataPackageUrl, type StrataPackage } from './strata-assets.js';
import { assetFrontEnd, assetShape } from './locale.js';
import { strataHost } from './host.js';
import { engineRef } from './host-ref.js';

/** Semantic version compare — the core's spelling, reimplemented locally
 *  (ADR-0049 §4: the engine cannot import the registry it registers into).
 *  Dot/hyphen/plus separated numeric segments, longest wins on ties. */
function compareVersions(left: string, right: string): number {
  const parts = (value: string) => value.split(/[.+-]/).map((piece) => Number.parseInt(piece, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

interface InstalledShapeComponent {
  /** Catalog component id (`strata-q4-lite`). */
  component: string;
  /** Archive spelling from the table (`q4-lite`). */
  shape: string;
  version: string;
  target: string;
  installDir: string;
  binaries: string[];
  installedAt: number;
}

interface ShapePackageMatch {
  component: string;
  shape: string;
  version: string;
  asset: string;
  url: string;
  sha256: string;
  target: string;
  size: number;
}

function shapeStateFile(): string {
  return path.join(strataHost().engineInstallRoot(), 'shape-components.json');
}

/** `<ocrHome>/engines/strata/shapes/<component>/<version>-<target>/`. */
function shapeInstallRoot(): string {
  return path.join(strataHost().engineInstallRoot(), 'strata', 'shapes');
}

function shapeInstallDir(component: string, version: string, target: string): string {
  return path.join(shapeInstallRoot(), component, `${version}-${target}`);
}

/** `strata-q4-lite` ↔ `q4_lite`; `strata-hy4` ↔ `hy4`. */
function shapeFromComponent(component: string): string {
  const raw = component.trim();
  const body = raw.toLowerCase().startsWith('strata-') ? raw.slice('strata-'.length) : raw;
  return body.replace(/-/g, '_');
}

function componentFromShape(shape: string): string {
  const body = shape.trim().replace(/_/g, '-');
  return body.toLowerCase().startsWith('strata-') ? body : `strata-${body}`;
}

/** The table keeps the ARCHIVE spelling (`q4-lite`); the component id and the
 *  installed record use the underscore form. Compare with both folded away. */
function shapeKey(shape: string): string {
  return shape.toLowerCase().replace(/[_-]/g, '');
}

function platformTag(): string | null {
  if (process.platform === 'win32') return 'windows-x86_64';
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'macos-arm64' : null;
  if (process.arch === 'x64') return 'linux-x86_64';
  if (process.arch === 'arm64') return 'linux-aarch64';
  return null;
}

/**
 * The entry every Strata run is launched THROUGH (`serve/server.py`). A shape
 * binary is never spawned directly: the Python front-end starts it as a child,
 * so a shape component without this tree cannot run — which is why the install
 * path lands the control bundle first.
 */
export const STRATA_FRONT_ENTRY = path.join('serve', 'server.py');

/**
 * The asset id the front-end row is installed by, the console echoes back to the
 * install route, and a refusal links to. One spelling: the row, both install and
 * remove branches, and `front-end-required`'s `part.asset` all read it from here.
 */
export const STRATA_FRONT_ASSET_ID = 'front-end';

/**
 * The i18n key of the front-end row's title — the noun the console puts in a
 * `front-end-required` sentence. Shared by the row's own declaration and the
 * verdict's `part.label` so the two can never drift apart. Each engine declares
 * its own key; Magnitude's declaration asset answers with its own.
 */
export const STRATA_FRONT_LABEL = assetFrontEnd;

/**
 * `shape:<component>` — the asset id of one shape binary, parsed by BOTH the
 * install and the remove branch. Minting it here is what keeps a refusal's
 * `part.asset` and the row it links to the same string.
 */
export function shapeAssetId(component: string): string {
  return `shape:${component}`;
}

/** The inverse of `shapeAssetId`: the component an asset id names, or null. */
export function shapeComponentOf(assetId: string): string | null {
  const prefix = 'shape:';
  return assetId.startsWith(prefix) && assetId.length > prefix.length ? assetId.slice(prefix.length) : null;
}

/** Version record written INSIDE an unpacked control tree (see `readControlState`). */
const CONTROL_STATE_FILE = '.ocr-install.json';

/**
 * Target id → table `variant` spellings (same tolerance as `STRATA.matchAssets`).
 * CUDA targets accept both `cuda13` and `cuda-cuda13`.
 */
function variantSpellings(targetId: string): string[] {
  if (targetId.startsWith('cuda')) {
    return [`cuda-${targetId}`, targetId];
  }
  return [targetId];
}

function packageMatchesTarget(row: StrataPackage, targetId: string): boolean {
  const variant = row.variant;
  if (!variant) return false;
  const spellings = variantSpellings(targetId);
  return spellings.includes(variant) || spellings.some((s) => variant.startsWith(`${s}-`));
}

function readShapeState(): Record<string, InstalledShapeComponent> {
  try {
    const parsed = JSON.parse(fs.readFileSync(shapeStateFile(), 'utf8')) as Record<string, InstalledShapeComponent>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, InstalledShapeComponent> = {};
    for (const [key, row] of Object.entries(parsed)) {
      if (!row?.component || !row.target || !row.installDir) continue;
      out[key.includes(':') ? key : shapeInstallKey(row.component, row.target)] = row;
    }
    return out;
  } catch {
    return {};
  }
}

function writeShapeState(state: Record<string, InstalledShapeComponent>): void {
  fs.mkdirSync(strataHost().engineInstallRoot(), { recursive: true });
  fs.writeFileSync(shapeStateFile(), `${JSON.stringify(state, null, 2)}\n`);
}

function shapeInstallKey(component: string, target: string): string {
  return `${component}:${target}`;
}

function findShapeBinaries(installDir: string, component: string): string[] {
  const wanted = new Set(
    [component, component.replace(/^strata-/i, ''), 'strata', 'strata-engine']
      .map((name) => name.toLowerCase()),
  );
  const found: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const stem = entry.name.replace(/\.(exe|bin)$/i, '').toLowerCase();
      if (wanted.has(stem)) found.push(full);
    }
  };
  visit(installDir, 0);
  // Prefer the component-named binary over the generic `strata` sibling.
  found.sort((a, b) => {
    const aStem = path.basename(a).replace(/\.(exe|bin)$/i, '').toLowerCase();
    const bStem = path.basename(b).replace(/\.(exe|bin)$/i, '').toLowerCase();
    const score = (stem: string) => (stem === component.toLowerCase() ? 0 : stem.startsWith('strata-') ? 1 : 2);
    return score(aStem) - score(bStem) || a.localeCompare(b);
  });
  return found;
}

/** Every installed shape component id (any target). */
export function installedShapeComponents(): Set<string> {
  const ids = new Set<string>();
  for (const row of Object.values(readShapeState())) {
    if (row.component && looksInstalled(row.installDir, row.component)) ids.add(row.component);
  }
  // Disk scan: an unpack that never wrote state still counts.
  const root = shapeInstallRoot();
  try {
    for (const component of fs.readdirSync(root)) {
      const componentDir = path.join(root, component);
      let builds: string[];
      try {
        builds = fs.readdirSync(componentDir);
      } catch {
        continue;
      }
      for (const build of builds) {
        if (looksInstalled(path.join(componentDir, build), component)) {
          ids.add(component);
          break;
        }
      }
    }
  } catch {
    // no shapes tree yet
  }
  return ids;
}

function looksInstalled(dir: string, component: string): boolean {
  return findShapeBinaries(dir, component).length > 0;
}

/**
 * Every installed shape component as a launch row — what the console's engine
 * picker lists and the runner resolves when the general engine has no record.
 * A shape engine is a peer of `strata-engine`, not a variant of it, so each row
 * carries its own target and binary. A build tree with no state row (an
 * interrupted finalize) is recovered from disk rather than hidden.
 */
export function installedShapeLaunchRows(): InstalledShapeComponent[] {
  const rows = new Map<string, InstalledShapeComponent>();
  for (const row of Object.values(readShapeState())) {
    if (looksInstalled(row.installDir, row.component)) rows.set(shapeInstallKey(row.component, row.target), row);
  }
  for (const component of installedShapeComponents()) {
    if ([...rows.values()].some((row) => row.component === component)) continue;
    const recovered = recoverShapeFromDisk(component);
    if (recovered) rows.set(shapeInstallKey(recovered.component, recovered.target), recovered);
  }
  return [...rows.values()].sort((a, b) => a.component.localeCompare(b.component));
}

/** Newest installed row for one component (any target, then preferred target). */export function installedShapeFor(component: string, preferredTarget?: string): InstalledShapeComponent | null {
  const rows = Object.values(readShapeState())
    .filter((row) => row.component === component && looksInstalled(row.installDir, row.component));
  if (rows.length === 0) {
    // Recover from a disk tree with no state row (interrupted finalize).
    const recovered = recoverShapeFromDisk(component, preferredTarget);
    return recovered;
  }
  if (preferredTarget) {
    const hit = rows.find((row) => row.target === preferredTarget);
    if (hit) return hit;
  }
  return rows.sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
}

function recoverShapeFromDisk(component: string, preferredTarget?: string): InstalledShapeComponent | null {
  const componentDir = path.join(shapeInstallRoot(), component);
  let builds: string[];
  try {
    builds = fs.readdirSync(componentDir);
  } catch {
    return null;
  }
  const candidates: InstalledShapeComponent[] = [];
  for (const build of builds) {
    const installDir = path.join(componentDir, build);
    const binaries = findShapeBinaries(installDir, component);
    if (binaries.length === 0) continue;
    const dash = build.lastIndexOf('-');
    const version = dash > 0 ? build.slice(0, dash) : build;
    const target = dash > 0 ? build.slice(dash + 1) : 'unknown';
    // `0.1.75.1-cuda13` → version has dots; last `-` split is wrong for
    // `0.1.75.1-cuda13` when version itself has no extra hyphen after the
    // last version digit. Prefer matching known target suffixes.
    const parsed = parseVersionTarget(build);
    candidates.push({
      component,
      shape: shapeFromComponent(component),
      version: parsed?.version ?? version,
      target: parsed?.target ?? target,
      installDir,
      binaries,
      installedAt: 0,
    });
  }
  if (candidates.length === 0) return null;
  if (preferredTarget) {
    const hit = candidates.find((row) => row.target === preferredTarget);
    if (hit) return hit;
  }
  return candidates.sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
}

/** `0.1.75.1-cuda13` / `0.1.67-hip-rdna3` → version + target. */
function parseVersionTarget(folder: string): { version: string; target: string } | null {
  const known = [
    'cuda12', 'cuda13', 'metal', 'sycl',
    'hip-halo', 'hip-rx6000', 'hip-rx7900', 'hip-rx9070', 'hip-rdna2', 'hip-rdna3', 'hip-strix', 'hip',
  ];
  for (const target of known) {
    const suffix = `-${target}`;
    if (folder.endsWith(suffix)) {
      return { version: folder.slice(0, -suffix.length), target };
    }
  }
  const at = folder.lastIndexOf('-');
  if (at <= 0) return null;
  return { version: folder.slice(0, at), target: folder.slice(at + 1) };
}

/** Absolute path of the shape binary this launch should run: the same target
 *  the general engine is installed for, so the two never disagree. */
export function shapeBinaryFor(component: string, preferredTarget?: string): string | undefined {
  const row = installedShapeFor(component, preferredTarget ?? preferredShapeTarget() ?? undefined);
  return row?.binaries[0];
}

/**
 * Pick the GPU target a shape install should use: the operator's installed
 * general Strata target when present, else the engine's recommendation.
 */
export function preferredShapeTarget(detect?: EngineDetectSummary): string | null {
  const installed = strataHost().installedEngines('strata');
  const gpu = installed.find((row) => row.target !== 'cpu');
  if (gpu) return gpu.target;
  if (installed[0]) return installed[0].target;
  const engine = engineRef();
  if (!engine?.recommendTarget || !detect) {
    const targets = engine?.targets(process.platform, process.arch) ?? [];
    return targets[0]?.id ?? null;
  }
  return engine.recommendTarget(detect) ?? engine.targets(process.platform, process.arch)[0]?.id ?? null;
}

/** Match the pinned archive for this component + target on the running host. */
function matchShapePackage(component: string, targetId: string): ShapePackageMatch | null {
  const osTag = platformTag();
  if (!osTag) return null;
  const shape = shapeFromComponent(component);
  const wantComponent = componentFromShape(shape);
  const wantShape = shapeKey(shape);
  const candidates = strataPackages().filter(
    (row) => row.kind === 'shape'
      && shapeKey(row.shape ?? '') === wantShape
      && row.platform === osTag
      && packageMatchesTarget(row, targetId),
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareVersions(b.version, a.version));
  const row = candidates[0]!;
  return {
    component: wantComponent,
    shape,
    version: row.version,
    asset: row.asset,
    url: strataPackageUrl(row),
    sha256: row.sha256,
    target: targetId,
    size: row.size,
  };
}

/** The pinned front-end archive for this host, when the table carries one. */
export function strataControlPackage(): StrataPackage | null {
  const osTag = platformTag();
  if (!osTag) return null;
  const rows = strataPackages().filter((row) => row.kind === 'control' && row.platform === osTag);
  if (rows.length === 0) return null;
  rows.sort((a, b) => compareVersions(b.version, a.version));
  return rows[0]!;
}

/**
 * What a control-bundle install left behind, read from INSIDE the unpacked tree.
 *
 * The record lives beside `serve/server.py` on purpose: the installer clears the
 * destination before extracting, so a version file anywhere else would outlive
 * (or outvote) the tree it describes. A gateway-owned tree unpacked before this
 * record existed simply has no version — the console says "installed", not a
 * guessed number.
 */
export function readControlState(dest: string): { version?: string; asset?: string; installedAt?: number } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dest, CONTROL_STATE_FILE), 'utf8')) as Record<string, unknown>;
    return {
      ...(typeof parsed.version === 'string' ? { version: parsed.version } : {}),
      ...(typeof parsed.asset === 'string' ? { asset: parsed.asset } : {}),
      ...(typeof parsed.installedAt === 'number' ? { installedAt: parsed.installedAt } : {}),
    };
  } catch {
    return null;
  }
}

function writeControlState(dest: string, state: { version: string; asset: string }): void {
  try {
    fs.writeFileSync(path.join(dest, CONTROL_STATE_FILE), `${JSON.stringify({ ...state, installedAt: Date.now() }, null, 2)}\n`);
  } catch {
    // A missing record only costs the console a version label; the tree is
    // what runs. Never fail an install over bookkeeping.
  }
}

/**
 * Ensure the Python front-end is on disk at `dest`. No-ops when something
 * already landed `serve/server.py` (a previous install, or the engine install's
 * companion): the destination is CLEARED before extraction, so re-running blind
 * would delete a working front-end the moment a weight download is retried.
 */
export async function ensureControlBundle(opts: {
  dest: string;
  /** Re-unpack even when the entry is already present (the console's
   *  reinstall action). Without it a retried weight download must NOT wipe a
   *  working tree — see above. */
  force?: boolean;
  /** Discard the staged partial and download from byte zero. */
  restart?: boolean;
  position?: { assetIndex: number; assetTotal: number };
  signal?: AbortSignal;
  onEvent?: (event: InstallEvent) => void;
}): Promise<{ ok: true; fetched: boolean; version: string } | { ok: false; code: string; error: string }> {
  if (!opts.force && fs.existsSync(path.join(opts.dest, STRATA_FRONT_ENTRY))) {
    return { ok: true, fetched: false, version: '' };
  }
  const matched = strataControlPackage();
  if (!matched) {
    const host = platformTag() ?? `${process.platform}/${process.arch}`;
    return {
      ok: false,
      code: 'unsupported-platform',
      error: `the pinned Strata table has no front-end bundle for ${host}`,
    };
  }
  const emit = (event: InstallEvent) => opts.onEvent?.(event);
  const position = opts.position ?? { assetIndex: 1, assetTotal: 1 };
  emit({ type: 'stage', stage: 'download', asset: matched.asset, ...position });
  const landed = await strataHost().installArchive({
    url: strataPackageUrl(matched),
    dest: opts.dest,
    sha256: matched.sha256,
    ...(matched.size ? { size: matched.size } : {}),
    ...(opts.restart ? { restart: true } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    onEvent: (event) => {
      if (event.phase === 'progress') emit({ type: 'progress', asset: matched.asset, downloaded: event.done ?? 0, total: event.total ?? 0 });
    },
  });
  if (!landed.ok) {
    return { ok: false, code: landed.code, error: landed.error };
  }
  emit({ type: 'stage', stage: 'finalize' });
  if (!fs.existsSync(path.join(opts.dest, STRATA_FRONT_ENTRY))) {
    return {
      ok: false,
      code: 'binary-missing',
      error: `the ${matched.asset} archive carries no ${STRATA_FRONT_ENTRY}`,
    };
  }
  writeControlState(opts.dest, { version: matched.version, asset: matched.asset });
  return { ok: true, fetched: true, version: matched.version };
}

type InstallShapeResult =
  | { ok: true; installed: InstalledShapeComponent; fetched: boolean }
  | { ok: false; code: string; error: string };

/**
 * Ensure one shape component is on disk for this target. No-ops when a usable
 * install is already present (unless `force`).
 */
export async function ensureShapeComponent(opts: {
  component: string;
  target?: string;
  detect?: EngineDetectSummary;
  force?: boolean;
  /** Discard the staged partial and download from byte zero. */
  restart?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: InstallEvent) => void;
}): Promise<InstallShapeResult> {
  const component = componentFromShape(shapeFromComponent(opts.component));
  const target = opts.target ?? preferredShapeTarget(opts.detect);
  if (!target) {
    return { ok: false, code: 'unsupported-platform', error: `no Strata shape target for ${process.platform}/${process.arch}` };
  }
  const existing = installedShapeFor(component, target);
  if (existing && !opts.force) {
    return { ok: true, installed: existing, fetched: false };
  }

  const emit = (event: InstallEvent) => opts.onEvent?.(event);
  emit({ type: 'stage', stage: 'resolve' });

  const matched = matchShapePackage(component, target);
  if (!matched) {
    return {
      ok: false,
      code: 'asset-missing',
      error: `the pinned Strata table has no ${component} package for target '${target}' on this platform`,
    };
  }
  emit({ type: 'resolve', tag: matched.version, version: matched.version });

  const installDir = shapeInstallDir(component, matched.version, target);
  emit({ type: 'stage', stage: 'download', asset: matched.asset, assetIndex: 1, assetTotal: 1 });
  const landed = await strataHost().installArchive({
    url: matched.url,
    dest: installDir,
    sha256: matched.sha256,
    ...(matched.size ? { size: matched.size } : {}),
    ...(opts.restart ? { restart: true } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    onEvent: (event) => {
      if (event.phase === 'progress') emit({ type: 'progress', asset: matched.asset, downloaded: event.done ?? 0, total: event.total ?? 0 });
    },
  });
  if (!landed.ok) {
    return { ok: false, code: landed.code, error: landed.error };
  }

  emit({ type: 'stage', stage: 'finalize' });
  const binaries = findShapeBinaries(installDir, component);
  if (binaries.length === 0) {
    return { ok: false, code: 'binary-missing', error: `no ${component} binary under ${installDir}` };
  }
  const record: InstalledShapeComponent = {
    component,
    shape: matched.shape,
    version: matched.version,
    target,
    installDir,
    binaries,
    installedAt: Date.now(),
  };
  const state = readShapeState();
  state[shapeInstallKey(component, target)] = record;
  writeShapeState(state);
  return { ok: true, installed: record, fetched: true };
}

/**
 * Every shape component this machine can have, as console rows: one per
 * component id — present or absent. The pinned table decides what is
 * INSTALLABLE for this host; an installed component the table no longer pins
 * still gets a row, so it can be removed instead of lingering invisibly.
 *
 * A component installed for several targets is one row (an operator manages
 * "the hy4 engine", not one build directory per backend); the preferred build
 * is what the row reports.
 */
export function shapeAssetItems(): EngineAsset[] {
  const osTag = platformTag();
  const preferred = preferredShapeTarget();
  const pinned = new Map<string, StrataPackage>();
  for (const row of strataPackages()) {
    if (row.kind !== 'shape' || !row.shape || row.platform !== osTag) continue;
    const component = componentFromShape(row.shape);
    const prev = pinned.get(component);
    if (!prev || compareVersions(row.version, prev.version) > 0) pinned.set(component, row);
  }
  const installedRows = installedShapeLaunchRows();
  const components = new Set<string>(pinned.keys());
  for (const row of installedRows) components.add(row.component);
  return [...components].sort().map((component) => {
    const rows = installedRows.filter((row) => row.component === component);
    const picked = (preferred ? rows.find((row) => row.target === preferred) : undefined) ?? rows[0];
    const matched = preferred ? matchShapePackage(component, preferred) : null;
    return {
      id: shapeAssetId(component),
      kind: 'shape' as const,
      label: assetShape,
      name: component,
      component,
      ...(picked
        ? {
          installed: {
            version: picked.version,
            target: picked.target,
            installDir: picked.installDir,
            installedAt: picked.installedAt,
            managed: true,
          },
        }
        : {}),
      ...(matched
        ? { offered: { version: matched.version, target: matched.target, bytes: matched.size } }
        : {}),
    };
  });
}

/**
 * Delete every build of one component (the whole `<shapes>/<component>` tree)
 * and the state rows that pointed into it. The caller has already refused this
 * while a run of the engine is live.
 */
export function removeShapeComponent(component: string): { ok: true } | { ok: false; code: string; error: string } {
  const id = componentFromShape(shapeFromComponent(component));
  const dir = path.join(shapeInstallRoot(), id);
  const resolved = path.resolve(dir);
  const inside = (value: string): boolean => {
    const target = path.resolve(value);
    return target === resolved || target.startsWith(resolved + path.sep);
  };
  const state = readShapeState();
  const kept: Record<string, InstalledShapeComponent> = {};
  let pruned = false;
  for (const [key, row] of Object.entries(state)) {
    if (row.component === id || inside(row.installDir)) pruned = true;
    else kept[key] = row;
  }
  const exists = fs.existsSync(dir);
  if (!exists && !pruned) {
    return { ok: false, code: 'asset-missing', error: `${id} is not installed` };
  }
  if (exists) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      return { ok: false, code: 'delete-failed', error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (pruned) writeShapeState(kept);
  return { ok: true };
}
