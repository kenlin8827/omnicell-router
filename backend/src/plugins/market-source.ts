import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PLUGIN_PACKAGE_MAX_BYTES } from '../config/defaults.js';
import { listInstalledPlugins } from './host.js';
import { validatePluginManifest } from './manifest.js';
import { bundlePluginDir } from './pack.js';
import type { PluginManifest } from './types.js';

/**
 * The `method: 'code'` half of the plugin market (ADR-0037 §4a).
 *
 * A repository that publishes no release zip can still be installed from its
 * SOURCE, the way `bun run plugins:build` builds a checkout: clone at a ref,
 * install the plugin's own dependencies, run the SAME packager
 * (`bundlePluginDir` — one bundler, so a market-built package is byte-for-byte
 * the artifact `plugins:build` would produce), then hand the zip to the SAME
 * install pipeline an upload takes.
 *
 * Two consequences are deliberate and stated to the operator, never hidden:
 *
 *  - it needs `git` and `bun` on THIS machine (a packaged gateway is a compiled
 *    Bun binary, but its plugin builds still shell out to the real toolchain;
 *    a missing tool is a refusal naming which one);
 *  - it RUNS the dependency install of a third-party repository. That is the
 *    same trust the operator extends by installing the package at all, but it
 *    is why `code` is opt-in PER ENTRY and never the default.
 */

/** How long one source build may take, wall clock. A dependency install over a
 *  slow link is the long pole; the packager itself is seconds. */
const BUILD_TOTAL_TIMEOUT_MS = 8 * 60_000;
/** `bun install` alone gets the biggest slice. */
const INSTALL_TIMEOUT_MS = 5 * 60_000;

/** A tag an operator would paste for an OLDER version: `0.8.0` or `v0.8.0`. */
const VERSION_TAG_RE = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Run one command under a deadline. `spawnSync` is used on purpose: a build is
 * a bounded, sequential affair on a request nobody is streaming, and a
 * synchronous child keeps the "one build at a time per call" story simple (no
 * orphaned pipes, no interleaved output).
 */
function run(command: string, args: string[], cwd: string, timeoutMs: number, env?: NodeJS.ProcessEnv): CommandResult {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env: env ?? process.env,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    ok: result.status === 0 && !result.error,
    stdout: result.stdout ?? '',
    stderr: `${result.stderr ?? ''}${result.error ? String(result.error.message) : ''}`,
  };
}

/** A one-line, operator-legible reason from a failed child. Child output is
 *  verbose and mostly noise; the LAST line usually names the real cause. */
function failureLine(command: string, result: CommandResult): string {
  const text = `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const tail = text.slice(-3).join(' | ');
  return tail ? `${command} failed: ${tail}` : `${command} failed`;
}

function toolMissing(command: string): string | undefined {
  const probe = run(command, ['--version'], process.cwd(), 15_000);
  if (probe.ok) return undefined;
  return `${command} is required to build a plugin from source but is not available on this machine`;
}

/** Whether this machine can build from source at all (`git` + `bun` present).
 *  The card reads it so a build the gateway would refuse is stated BEFORE the
 *  operator clicks, instead of failing after a clone. Cached after the first
 *  probe: the answer cannot change under a running process in a way that
 *  matters, and the probe spawns two children. */
let buildReadyCache: boolean | undefined;
export function sourceBuildReady(): boolean {
  if (buildReadyCache === undefined) {
    buildReadyCache = toolMissing('git') === undefined && toolMissing('bun') === undefined;
  }
  return buildReadyCache;
}

/**
 * Build one plugin from a GitHub repository's source and return an installable
 * zip. Never throws on a build/tool failure — it answers a reason the console
 * shows on the card.
 *
 * `ref` selection, per ADR-0037 §4a:
 *  - a caller-supplied ref (the console's version picker) is used verbatim;
 *  - otherwise the repository's DEFAULT BRANCH is the latest version — the
 *    source tree is the product, and a repository that ships no release has no
 *    "latest release" to compare against;
 *  - an OLDER version can only be reached by a TAG (`v0.8.0`), which the card
 *    offers from the repository's own tag list.
 *
 * WORKSPACE LAYOUT. A plugin source tree is built as if it sat in a checkout's
 * `plugins/<id>/`, because that is the layout every published plugin is written
 * for: the reference packages import shared core helpers as
 * `../../backend/src/…` (`qoder-models` pulls `plugins/catalog-def.js`, the
 * ADR-0035 mapper, at RUNTIME). Bundling such a tree in a flat temp dir fails
 * with `Could not resolve: "../../backend/src/…"`, which is not a repository
 * error but a LAYOUT one. So the workspace is `<parent>/plugins/<id>/` with
 * `<parent>/backend` pointing at THIS gateway's backend — the plugin gets the
 * core it was written against, at the path it names.
 */
export async function buildPackageFromSource(
  repo: string,
  opts: {
    ref?: string;
    subdir?: string;
    /** The default branch, resolved by the caller from the repository metadata. */
    defaultBranch: string;
    /** This gateway's backend directory. The plugin's `../../backend/src/…`
     *  imports are resolved against it. */
    backendDir: string;
    /** Test seam: the real `bun install` on a third-party tree is the one step a
     *  unit test must not run. */
    runCommand?: typeof run;
    onLog?: (line: string) => void;
  }
): Promise<{ zip: Uint8Array; version: string } | { error: string }> {
  const exec = opts.runCommand ?? run;
  // The toolchain probe honours the SAME seam: a test that stubs `git`/`bun`
  // must not be answered by the machine's real ones.
  const missing = exec === run ? toolMissing('git') ?? toolMissing('bun') : undefined;
  if (missing) return { error: missing };

  const ref = opts.ref ?? opts.defaultBranch;
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-market-src-'));
  // The checkout lives inside the workspace so a plugin's `../../backend/src/…`
  // resolves: `<workspace>/plugins/<id>` sits beside `<workspace>/backend`.
  const workspace = path.join(workdir, 'ws');
  fs.mkdirSync(path.join(workspace, 'plugins'), { recursive: true });
  try {
    const clone = exec(
      'git',
      ['clone', '--depth', '1', '--branch', ref, '--single-branch', `https://github.com/${repo}.git`, 'checkout'],
      workspace,
      BUILD_TOTAL_TIMEOUT_MS / 2
    );
    if (!clone.ok) {
      // A missing toolchain is not a bad ref: the child's own error names the
      // command, and appending "not a branch or tag" there would send the
      // operator chasing the wrong thing.
      const missingTool = /command not found|not recognized|ENOENT/i.test(clone.stderr);
      return {
        error:
          failureLine(`git clone ${repo}@${ref}`, clone) +
          (missingTool || VERSION_TAG_RE.test(ref) ? '' : ` — ref '${ref}' is not a branch or tag of the repository`),
      };
    }
    const checkout = path.join(workspace, 'checkout');
    const repoPluginDir = opts.subdir ? path.join(checkout, ...opts.subdir.split('/')) : checkout;

    const manifestPath = path.join(repoPluginDir, 'plugin.json');
    if (!fs.existsSync(manifestPath)) {
      return { error: `${repo}${opts.subdir ? `/${opts.subdir}` : ''} has no plugin.json at ref '${ref}'` };
    }
    let manifest: PluginManifest;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
      validatePluginManifest(parsed, 'plugin.json');
      manifest = parsed as PluginManifest;
    } catch (err) {
      return { error: `invalid plugin.json at '${ref}': ${err instanceof Error ? err.message : String(err)}` };
    }
    const existing = listInstalledPlugins().find((view) => view.id === manifest.id);
    if (existing && existing.version === manifest.version && !opts.ref) {
      return { error: `'${manifest.id}' ${manifest.version} is already installed — rebuild only after the repository moves` };
    }

    // The checkout-shaped workspace: the plugin becomes `<workspace>/plugins/<id>`
    // with `<workspace>/backend` pointing at this gateway. A monorepo `subdir`
    // is moved whole, so the tree keeps its own relative layout.
    const pluginDir = path.join(workspace, 'plugins', manifest.id);
    fs.renameSync(repoPluginDir, pluginDir);
    linkBackend(workdir, opts.backendDir);

    // Dependencies are the plugin's OWN (`bun install` beside its manifest). The
    // packager inlines them into the bundle, so this step is what makes the
    // result self-contained (ADR-0017 §6).
    if (fs.existsSync(path.join(pluginDir, 'package.json'))) {
      opts.onLog?.(`bun install in ${repo}`);
      const install = exec('bun', ['install', '--no-env-file'], pluginDir, INSTALL_TIMEOUT_MS);
      if (!install.ok) return { error: failureLine('bun install', install) };
    }

    opts.onLog?.(`bundling ${manifest.id} ${manifest.version}`);
    let zip: Uint8Array;
    try {
      // `bundlePluginDir` resolves this module's own imports from ITS location;
      // the plugin dir only has to be walkable, so the workspace layout above
      // is all it needs.
      zip = await bundlePluginDir(pluginDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const unresolvable = /Could not resolve: "([^"]+)"/.exec(message);
      if (unresolvable && unresolvable[1]!.includes('backend/')) {
        return {
          error:
            `this plugin imports a core helper by a checkout-relative path (${unresolvable[1]}) that this build could not ` +
            'satisfy — the plugin repository must be laid out as `plugins/<id>/` beside a `backend/`, or publish a release zip instead',
        };
      }
      return { error: `the packager refused this source tree: ${message}` };
    }
    if (zip.byteLength > PLUGIN_PACKAGE_MAX_BYTES) {
      return { error: `the built package exceeds the ${Math.round(PLUGIN_PACKAGE_MAX_BYTES / 1024 / 1024)} MiB cap` };
    }
    return { zip, version: manifest.version };
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
}

/** This gateway's `backend/` directory, as the source build must expose it at
 *  the workspace root (module location is `<root>/backend/{src|dist}/plugins/`). */
export function gatewayBackendDir(): string {
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  return path.resolve(here, '../..');
}

/**
 * Give the workspace a `backend/` beside `plugins/`, so a plugin's
 * `../../backend/src/…` specifier resolves. A junction keeps it one hop with no
 * copying of this gateway's sources; a platform that cannot make one gets a
 * REFUSAL that says why, never a half-linked tree that fails later inside the
 * bundler with an unrelated message.
 */
function linkBackend(workdir: string, backendDir: string): void {
  const target = path.join(workdir, 'ws', 'backend');
  try {
    fs.symlinkSync(backendDir, target, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    throw new Error(
      `cannot expose this gateway's backend to the build at ${target}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** Whether a ref looks like a version tag (so the console can distinguish "the
 *  latest source" from "an older published version"). */
export function isVersionRef(ref: string | undefined): boolean {
  return typeof ref === 'string' && VERSION_TAG_RE.test(ref.trim());
}