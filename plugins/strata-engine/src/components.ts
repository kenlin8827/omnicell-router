/**
 * The components mirror the Strata front-end scans.
 *
 * A shape engine pack installed by the gateway lives under
 * `<ocrHome>/engines/strata/shapes/<shape>/<version>-<target>/` (and test
 * fixtures may place it under `<ocrHome>/engines/shapes/...`). The vendor
 * front-end only recognises components through its own components tree
 * (`<components>/shapes/<shape>/engine/<version>-<platform>-<backend>/` with
 * an `engine-component.json` manifest). `shapeComponentsEnv()` builds that
 * view as a single symlink/junction to the package being launched and returns
 * the env var (`STRATA_COMPONENTS_DIR`) that points the front-end at it.
 *
 * The mirror always holds EXACTLY the package of the launch being prepared:
 * every previous entry in `engine/` is removed first so a newer launch is
 * never outranked by a stale junction. A package without a readable manifest
 * is not mirrored (`undefined`) — the gates keep their conservative answer
 * rather than pass a version-gated flag on a guess.
 */
import fs from 'node:fs';
import path from 'node:path';
import { strataHost } from './host.js';

interface EngineComponentManifest {
  id?: string;
  version?: string;
  platform?: string;
  backend?: string;
  shape?: string;
}

function readComponentManifest(pkgDir: string): EngineComponentManifest | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(pkgDir, 'engine-component.json'), 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return undefined;
    const value = parsed as Record<string, unknown>;
    if (typeof value.version !== 'string' || !value.version) return undefined;
    if (typeof value.platform !== 'string' || !value.platform) return undefined;
    if (typeof value.backend !== 'string' || !value.backend) return undefined;
    if (typeof value.shape !== 'string' || !value.shape) return undefined;
    return value as EngineComponentManifest;
  } catch {
    return undefined;
  }
}

export function shapeComponentsEnv(engineExe: string): { STRATA_COMPONENTS_DIR: string } | undefined {
  if (!engineExe) return undefined;
  const pkgDir = path.dirname(path.resolve(engineExe));
  const manifest = readComponentManifest(pkgDir);
  if (!manifest) return undefined;
  const { version, platform, backend, shape } = manifest as Required<Pick<EngineComponentManifest, 'version' | 'platform' | 'backend' | 'shape'>>;

  const componentsRoot = path.join(strataHost().engineInstallRoot(), 'strata', 'components');
  const engineDir = path.join(componentsRoot, 'shapes', shape, 'engine');
  try {
    fs.mkdirSync(engineDir, { recursive: true });
    for (const entry of fs.readdirSync(engineDir)) {
      fs.rmSync(path.join(engineDir, entry), { recursive: true, force: true });
    }
    const linkPath = path.join(engineDir, `${version}-${platform}-${backend}`);
    fs.symlinkSync(pkgDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    return undefined;
  }
  return { STRATA_COMPONENTS_DIR: componentsRoot };
}
