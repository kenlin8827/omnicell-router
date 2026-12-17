/**
 * The vendor front-end gates a shape engine's optional flags on that engine's
 * VERSION, read from its own components tree
 * (`<root>/shapes/<shape>/engine/<package>/engine-component.json`; the
 * `STRATA_COMPONENTS_DIR` environment variable wins over the default). This
 * gateway installs engines into its own store and the run config names the
 * binary by ABSOLUTE path, so that scan finds nothing: `engine_has()` answers
 * False for every feature and the filter drops the flags it gates — including
 * `--ram-reserve-mib`, the only channel the q4-lite host reads the operator's
 * RAM-keep through (`resources.ts`).
 *
 * The mirror below is ONE directory junction to the installed package, laid
 * out the way the scan expects. It is read-only state for the front-end's
 * gates: the scan reads manifests and never hashes, and the run config keeps
 * using the absolute `exe`, so nothing is resolved or verified through it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { strataHomeDir } from './host.js';

interface EngineComponentManifest {
  id?: string;
  version?: string;
  platform?: string;
  backend?: string;
  shape?: string;
}

/**
 * The environment that shows the front-end this engine package, or undefined
 * when the mirror cannot be built (the launch then runs exactly as before —
 * the version-gated flags are dropped, never passed to an engine that might
 * not take them).
 */
export function shapeComponentsEnv(engineExe: string): Record<string, string> | undefined {
  try {
    const pkg = path.dirname(engineExe);
    const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'engine-component.json'), 'utf8')) as EngineComponentManifest;
    const shape = manifest.shape || (manifest.id ?? '').replace(/^strata-/, '').replace(/-/g, '_');
    if (!shape || !manifest.version) return undefined;
    const root = path.join(strataHomeDir(), 'components');
    const engineDir = path.join(root, 'shapes', shape, 'engine');
    fs.mkdirSync(engineDir, { recursive: true });
    // The scan counts EVERY readable package and `engine_has` takes the
    // newest — a junction left by an older engine must not outrank the one
    // this launch runs, so the mirror holds exactly this package.
    for (const entry of fs.readdirSync(engineDir)) {
      const full = path.join(engineDir, entry);
      // `fs.rmSync(full, { force: true })` fails with EFAULT on a Windows
      // directory junction (verified under Bun); rmdir removes only the
      // reparse point and never the target.
      if (fs.lstatSync(full).isSymbolicLink()) {
        if (process.platform === 'win32') fs.rmdirSync(full);
        else fs.unlinkSync(full);
      }
    }
    const name = [manifest.version, manifest.platform, manifest.backend].filter(Boolean).join('-');
    fs.symlinkSync(pkg, path.join(engineDir, name), process.platform === 'win32' ? 'junction' : 'dir');
    return { STRATA_COMPONENTS_DIR: root };
  } catch {
    return undefined;
  }
}
