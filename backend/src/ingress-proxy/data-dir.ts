import path from 'node:path';
import fs from 'node:fs';
import { getOcrHomeDir } from '../cli/paths.js';

/**
 * The inbound listener's own state directory under `<ocrHome>`:
 * `access-log/` (the traffic archive) and `system-proxy.json` (the OS-proxy
 * snapshot) live here.
 *
 * A LEAF module on purpose — `index.ts`, `access-log.ts` and `system-proxy.ts`
 * all need the name, and routing it through `index.ts` would make two of them
 * import their own parent. One spelling, one file.
 */
export const INGRESS_PROXY_DATA_DIR = 'ingress-proxy';

/** The pre-rename spelling. Read-only from here on: it is migration INPUT. */
export const LEGACY_PROXY_DATA_DIR = 'forward-proxy';

export function ingressProxyDataPath(...segments: string[]): string {
  return path.join(getOcrHomeDir(), INGRESS_PROXY_DATA_DIR, ...segments);
}

/**
 * Rename `<ocrHome>/forward-proxy` to `<ocrHome>/ingress-proxy`, once.
 *
 * Fail-safe in both directions:
 *  - the new directory already exists → nothing moves (a rename over it would
 *    orphan whatever new code already wrote);
 *  - the rename fails (cross-device, permissions, an open file) → the OLD path
 *    keeps serving, because losing the archive is worse than an old name.
 *
 * A `renameSync` on one filesystem, never a copy: the archive grows to many MB.
 */
export function migrateIngressProxyDataDir(): { migrated: boolean; dir: string } {
  const home = getOcrHomeDir();
  const next = path.join(home, INGRESS_PROXY_DATA_DIR);
  const legacy = path.join(home, LEGACY_PROXY_DATA_DIR);
  if (fs.existsSync(next) || !fs.existsSync(legacy)) return { migrated: false, dir: next };
  try {
    fs.renameSync(legacy, next);
    console.log(
      `[IngressProxy] moved ${LEGACY_PROXY_DATA_DIR}/ -> ${INGRESS_PROXY_DATA_DIR}/ (traffic archive + OS-proxy snapshot)`,
    );
    return { migrated: true, dir: next };
  } catch (err) {
    console.warn(
      `[IngressProxy] could not move ${LEGACY_PROXY_DATA_DIR}/ -> ${INGRESS_PROXY_DATA_DIR}/ (${(err as Error)?.message ?? err}); continuing on the old directory`,
    );
    return { migrated: false, dir: legacy };
  }
}
