import { gitAuthorization, gitEnvFor, githubCloneSourcesFor } from '../utils/github.js';
import { fetchViaProxy } from '../utils/proxy.js';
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
  // A gateway started by a service manager, a desktop sidecar or a container
  // entrypoint often has a MINIMAL PATH that omits the installer's bin dir
  // (`~/.bun/bin`, `$BUN_INSTALL/bin`). The toolchain is present and working;
  // the process just cannot see it by bare name. Try PATH first, then the
  // well-known install locations, and only report "missing" when none spawn.
  let lastError: string | undefined;
  for (const bin of toolCandidates(command)) {
    const result = spawnSync(bin, args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      env: env ?? process.env,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error && (result.error as NodeJS.ErrnoException).code === 'ENOENT') {
      lastError = String(result.error.message);
      continue;
    }
    return {
      ok: result.status === 0 && !result.error,
      stdout: result.stdout ?? '',
      stderr: `${result.stderr ?? ''}${result.error ? String(result.error.message) : ''}`,
    };
  }
  return { ok: false, stdout: '', stderr: lastError ?? `${command}: not found` };
}

/** The command itself plus fallback binaries for tools whose installer puts them
 *  outside a service's PATH. Absolute paths are tried only when the bare name
 *  spawn fails with ENOENT, so a normally-installed tool behaves exactly as before. */
function toolCandidates(command: string): string[] {
  const exe = process.platform === 'win32' ? `${command}.exe` : command;
  const candidates = [command];
  if (command === 'bun') {
    const home = process.env.HOME || process.env.USERPROFILE || '';
    if (process.env.BUN_INSTALL) candidates.push(path.join(process.env.BUN_INSTALL, 'bin', exe));
    if (home) candidates.push(path.join(home, '.bun', 'bin', exe));
    if (process.platform === 'win32') {
      if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'bun', 'bin', exe));
    } else {
      candidates.push(path.join('/usr/local/bin', exe), path.join('/usr/bin', exe));
    }
  } else if (command === 'git') {
    if (process.platform === 'win32') {
      if (process.env.ProgramFiles) candidates.push(path.join(process.env.ProgramFiles, 'Git', 'cmd', exe));
      if (process.env['ProgramFiles(x86)']) candidates.push(path.join(process.env['ProgramFiles(x86)']!, 'Git', 'cmd', exe));
    } else {
      candidates.push(path.join('/usr/bin', exe), path.join('/usr/local/bin', exe), path.join('/opt/homebrew/bin', exe));
    }
  }
  return [...new Set(candidates)];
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

/** Whether a failed clone was refused by AUTHENTICATION rather than by a bad
 *  ref. The distinction is the whole operator-facing value here: the two
 *  answers ask for opposite fixes (issue/grant a token versus pick another
 *  branch), and git's own messages put them in different halves. */
function cloneRefusedAuth(result: CommandResult): boolean {
  return /authentication failed|could not read (username|password)|invalid username or (token|password)|terminal prompts disabled|support for password authentication|access denied|403/i.test(
    `${result.stderr}\n${result.stdout}`
  );
}

/** Whether git said the BRANCH/TAG itself does not exist. Only this answer earns
 *  the "ref is not a branch or tag" tail — a TLS or DNS failure appended that
 *  sentence sends the operator to rename a branch that was never the problem. */
function cloneRefMissingRef(result: CommandResult): boolean {
  return /remote branch .* not found|couldn't find remote ref|could not find remote branch|not a valid name|unknown revision/i.test(
    `${result.stderr}\n${result.stdout}`
  );
}

/** Whether the child never reached the server (TLS, DNS, proxy, packet loss).
 *  Reported as a transport failure, naming the egress so a proxy misconfiguration
 *  is visible instead of hiding behind a clone error. */
function cloneTransportFailure(result: CommandResult): boolean {
  return /ssl_error|openssl|curl \d+|could not resolve host|failed to connect|connection (refused|reset|timed out)|rpc failed|expected flush after ref listing|network is unreachable/i.test(
    `${result.stderr}\n${result.stdout}`
  );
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
 * ADR-0035 mapper, at RUNTIME), and they import the gateway's OWN dependencies
 * (`protobufjs` in `cursor-gateway`) by bare specifier. Bundling such a tree in
 * a flat temp dir fails with `Could not resolve: …`, which is not a repository
 * error but a LAYOUT one. So the workspace root is linked the way a checkout
 * root is: `<parent>/plugins/<id>/` beside `<parent>/backend` (THIS gateway's
 * backend) and `<parent>/node_modules` (THIS gateway's dependency tree).
 *
 * The host may carry no TypeScript: a prebuilt distribution and the desktop
 * installer both ship `backend/dist` with no `src` (the sidecar is a compiled
 * binary). There `gatewayBackendDir()` is named by `OCR_BACKEND_DIR` and the
 * workspace's `backend/src` links to the COMPILED tree, so the plugin's
 * `../../backend/src/…` specifier still resolves.
 *
 * PRIVATE REPOSITORIES. Everything the card read with rides the build too: the
 * source's token authenticates the clone (`x-access-token`, delivered through
 * the child's environment, never argv), and `egress: 'proxy'` sends the clone
 * and the dependency install down the same outbound egress the card was read on.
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
    /** The credential that read this row's card (ADR-0037 §8). Omitted or empty
     *  = anonymous, which is what a public source is. A private source's token
     *  must ride the clone too: the card's reads succeeding and the clone then
     *  failing with `Invalid username or token` is a half-working install. */
    token?: string;
    /**
     * The outbound egress the market is set to, resolved by the caller from
     * `utils/proxy.ts` (`proxy.url` in manual mode, the proxy core mixed port in
     * mihomo mode). Omitted = direct: a market read and the build it starts
     * must not leave the machine on two different routes.
     *
     * Set through `git`'s OWN `http.proxy` rather than the ambient `https_proxy`
     * variable: git honours BOTH, so an inherited `https_proxy` pointing at THIS
     * gateway's ingress proxy would send the gateway through itself, and the
     * child must not inherit a route the operator did not choose for it.
     */
    egressProxy?: string;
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
    const token = opts.token?.trim() || undefined;
    // `git` gets the credential and the proxy; the dependency install gets ONLY
    // the proxy — a GitHub token has no business in an npm/bun dependency
    // resolver, and `GIT_CONFIG_*` would leak it to every `git` a package's
    // prepare script might spawn.
    //
    // The ambient `https_proxy`/`HTTPS_PROXY` are DROPPED from both children:
    // this gateway commonly runs with them pointed at its own ingress proxy, and
    // an inherited value would silently override the market's choice — for git it
    // would even route the clone back through the gateway itself.
    const env = { ...process.env };
    delete env.https_proxy;
    delete env.HTTPS_PROXY;
    // The AMBIENT `GIT_CONFIG_*` set is replaced, never merged: a stale count or
    // key from the spawning shell would survive into a child that must carry
    // only the config this build chose (and none at all for `bun install`).
    for (const key of Object.keys(env)) {
      if (key.startsWith('GIT_CONFIG_')) delete env[key];
    }
    const proxyEnv: NodeJS.ProcessEnv = opts.egressProxy ? { https_proxy: opts.egressProxy, HTTPS_PROXY: opts.egressProxy } : {};
    // The dependency install rides the same egress but never the credential: a
    // GitHub PAT is meaningless to an npm resolver, and `GIT_CONFIG_*` (carrying
    // the extraheader) would hand it to any `git` a prepare script spawns.
    const installEnv: NodeJS.ProcessEnv = { ...env, ...proxyEnv };
    const repoUrl = `https://github.com/${repo}.git`;
    const cloneArgs = ['clone', '--depth', '1', '--branch', ref, '--single-branch', repoUrl, 'checkout'];
    const clearCheckout = () => {
      fs.rmSync(path.join(workspace, 'checkout'), { recursive: true, force: true });
    };
    const cloneAs = (extraheader: string | undefined, mirror?: string): CommandResult =>
      exec(
        'git',
        cloneArgs,
        workspace,
        BUILD_TOTAL_TIMEOUT_MS / 2,
        // No credential means no extraheader AT ALL — `x-access-token:` with an
        // empty password is a 401, not "anonymous".
        { ...env, ...gitEnvFor({ authorization: extraheader, mirror, proxy: opts.egressProxy }), ...proxyEnv }
      );
    const withToken = token ? gitAuthorization(token) : undefined;
    const cloneAnonymously = async (): Promise<CommandResult> => {
      // A name-only mirror is probed for the smart HTTP protocol BEFORE it is
      // handed to git; a mirror that cannot serve `info/refs` would fail the
      // clone with a misleading "repository not found".
      const probe: typeof fetch = opts.egressProxy
        ? ((input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          return fetchViaProxy(url, init ?? {}, opts.egressProxy!);
        }) as typeof fetch
        : fetch;
      const mirrors = exec === run
        ? await githubCloneSourcesFor(repoUrl, opts.egressProxy ? `proxy:${opts.egressProxy}` : 'direct', probe)
        : [];
      let last: CommandResult | undefined;
      for (const mirror of [...mirrors, undefined]) {
        if (last) clearCheckout();
        last = cloneAs(undefined, mirror);
        if (last.ok) {
          if (mirror) opts.onLog?.(`${repo} cloned through the configured GitHub mirror`);
          return last;
        }
      }
      return last!;
    };
    let clone = withToken ? cloneAs(withToken) : await cloneAnonymously();
    if (!clone.ok && withToken && cloneRefusedAuth(clone)) {
      // GITHUB ANSWERS 401 TO A BAD CREDENTIAL EVEN FOR A PUBLIC REPOSITORY, so a
      // token that expired (or a fine-grained one that lost repository access)
      // would break an install that needs no credential at all. One anonymous
      // retry costs nothing when the repository really is private — that clone
      // fails exactly as it would have — and turns a stale token from "nothing
      // installs" into "everything public still installs".
      //
      // A TRANSPORT failure is never retried: the token was not the problem, and
      // a second attempt would only double a slow timeout.
      opts.onLog?.(`the credential for ${repo} was refused; retrying the clone anonymously`);
      clearCheckout();
      clone = await cloneAnonymously();
      if (clone.ok) {
        opts.onLog?.(
          `${repo} cloned ANONYMOUSLY — it is readable without the token that was supplied, so that token is expired, revoked, or not scoped to it`
        );
      }
    }
    if (!clone.ok) {
      // THREE different failures leave this line, and collapsing them lies:
      // a missing toolchain is not a bad ref, a TLS/DNS failure is not a bad ref,
      // and only the server's own "remote branch not found" earns the ref tail.
      const missingTool = /command not found|not recognized|ENOENT/i.test(clone.stderr);
      const refusal = failureLine(`git clone ${repo}@${ref}`, clone);
      if (cloneRefusedAuth(clone)) {
        // The token said "no", or there was none to say anything. Naming the
        // SCOPE (this row's source, or the env tier for a registry entry) is the
        // actionable half — a bare "not a branch" here reads as a wrong ref.
        return {
          error:
            `${refusal} — GitHub refused the clone. ` +
            (token
              ? 'the token that read this card could not clone the repository: a fine-grained token must list it under Repository access with Contents: Read-only, and it must not be expired'
              : 'no token was available for this row — add one to the SOURCE that found this repository, or set GITHUB_TOKEN for a registry entry'),
        };
      }
      if (cloneTransportFailure(clone)) {
        return {
          error:
            `${refusal} — the clone never reached GitHub (TLS/DNS/connection). ` +
            (opts.egressProxy
              ? `this build was set to leave through ${opts.egressProxy}; a proxy that cannot reach github.com fails here, and the clone is NOT retried directly`
              : 'no outbound proxy was used for this build — if this machine needs one, set the market egress to `proxy`'),
        };
      }
      return {
        error:
          refusal +
          (missingTool || VERSION_TAG_RE.test(ref) || !cloneRefMissingRef(clone)
            ? ''
            : ` — ref '${ref}' is not a branch or tag of the repository`),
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
    try {
      linkWorkspaceRoot(workdir, opts.backendDir);
    } catch (err) {
      // A host that cannot expose its backend is a fact about THIS deployment,
      // not about the repository: answer it as a reason instead of throwing.
      return { error: err instanceof Error ? err.message : String(err) };
    }

    // Dependencies are the plugin's OWN (`bun install` beside its manifest). The
    // packager inlines them into the bundle, so this step is what makes the
    // result self-contained (ADR-0017 §6).
    if (fs.existsSync(path.join(pluginDir, 'package.json'))) {
      opts.onLog?.(`bun install in ${repo}`);
      // The dependency install leaves the machine too, so it rides the SAME egress
      // and the same credential-free environment as the clone (a registry that
      // needs a token is a `registry` setting in the plugin's own .npmrc).
      const install = exec('bun', ['install', '--no-env-file'], pluginDir, INSTALL_TIMEOUT_MS, installEnv);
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

/**
 * Drop a Windows verbatim prefix (`\\?\C:\…`, `\\?\UNC\server\…`).
 *
 * Win32 accepts the prefix, and `path.resolve` keeps it, but a directory
 * junction whose target still carries it is invisible to Bun's bundler:
 * `existsSync` through the link is false, and the build reports
 * `Could not resolve: "../../backend/src/…"` for a file that is on disk.
 * Tauri's `resource_dir()` is a verbatim path, and the desktop shell copies
 * that string into `OCR_BACKEND_DIR`.
 */
function withoutVerbatimPrefix(p: string): string {
  if (process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice('\\\\?\\UNC\\'.length)}`;
  if (p.startsWith('\\\\?\\')) return p.slice('\\\\?\\'.length);
  return p;
}

/** Whether a directory carries the backend tree a source build can expose:
 *  the sources of a checkout, or the compiled output a prebuilt/packaged host
 *  carries instead. */
function carriesBackend(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, 'src', 'plugins')) || fs.existsSync(path.join(dir, 'dist', 'plugins'))
  );
}

/**
 * This gateway's `backend/` directory, as the source build must expose it at
 * the workspace root (module location is `<root>/backend/{src|dist}/plugins/`).
 *
 * `import.meta.url` is only meaningful in a source-launched host. A compiled
 * Bun binary reports `file:///…/~BUN/root/…`, which exists nowhere on disk, and
 * the desktop sidecar additionally has no checkout beside it — so the shells
 * that carry their backend name it as `OCR_BACKEND_DIR`, and the executable /
 * cwd fallbacks cover a portable unpacks-next-to-the-binary layout. A
 * candidate wins only when it actually carries a backend tree, so a moved or
 * half-installed override is skipped instead of trusted.
 */
export function gatewayBackendDir(): string {
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const moduleRelative = path.resolve(here, '../..');
  const candidates = [
    process.env.OCR_BACKEND_DIR?.trim(),
    moduleRelative,
    path.join(path.dirname(process.execPath), 'backend'),
    path.join(process.cwd(), 'backend'),
  ];
  for (const candidate of candidates) {
    const normalized = candidate ? withoutVerbatimPrefix(candidate) : '';
    if (normalized && carriesBackend(normalized)) return path.resolve(normalized);
  }
  return path.resolve(withoutVerbatimPrefix(moduleRelative));
}

/**
 * Give the workspace the checkout's shape at its root, so what resolves in a
 * real checkout resolves in a market build too:
 *
 *  - `backend/src` (and `backend/dist`) — a plugin's `../../backend/src/…`
 *    specifier (the ADR-0035 mapper, and every core helper the reference
 *    packages import). The host may carry no sources, so `src` links to the
 *    COMPILED tree when that is all there is; the compiled output stays
 *    reachable at `backend/dist` either way;
 *  - `node_modules/` — the GATEWAY's dependencies. A source tree carries no
 *    `package.json` of its own in the reference repositories, and one of them
 *    imports `protobufjs`, which is the gateway's dependency, not the plugin's:
 *    in a checkout `<workspace>/plugins/<id>` walks up to `<workspace>`'s
 *    `node_modules` and finds it. Without the link the same tree fails with
 *    `Could not resolve: "protobufjs"`, which reads as a missing dependency the
 *    plugin author cannot fix.
 *
 * All are junctions/links (one hop, no copying of this gateway's sources); a
 * platform that cannot make one gets a REFUSAL that says why, never a
 * half-linked tree that fails later inside the bundler with an unrelated
 * message. A gateway installed without `node_modules` (a self-contained build)
 * simply has none to expose, and the plugin's own `bun install` covers it.
 */
function linkWorkspaceRoot(workdir: string, backendDir: string): void {
  // Junction targets must be absolute on Windows, and must NOT keep a
  // `\\?\` prefix — a junction aimed at one does not resolve for the bundler
  // (see `withoutVerbatimPrefix`).
  const backendRoot = path.resolve(withoutVerbatimPrefix(backendDir));
  const ws = path.join(workdir, 'ws');
  const source = path.join(backendRoot, 'src');
  const compiled = path.join(backendRoot, 'dist');
  const srcTarget = fs.existsSync(path.join(source, 'plugins')) ? source : compiled;
  if (!fs.existsSync(path.join(srcTarget, 'plugins'))) {
    throw new Error(
      `this host carries no gateway backend at ${backendRoot}: neither src/plugins nor dist/plugins exists, so a plugin's \`../../backend/src/…\` import cannot resolve`
    );
  }
  const backendLink = path.join(ws, 'backend');
  fs.mkdirSync(backendLink, { recursive: true });
  const links: Array<{ from: string; to: string; required: boolean }> = [
    // `<backend>/../node_modules` is the checkout root's dependency tree.
    { from: path.join(backendRoot, '..', 'node_modules'), to: path.join(ws, 'node_modules'), required: false },
    { from: srcTarget, to: path.join(backendLink, 'src'), required: true },
    ...(fs.existsSync(compiled)
      ? [{ from: compiled, to: path.join(backendLink, 'dist'), required: true }]
      : []),
  ];
  for (const link of links) {
    if (!link.required && !fs.existsSync(link.from)) continue;
    if (fs.existsSync(link.to)) continue;
    try {
      fs.symlinkSync(link.from, link.to, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err) {
      throw new Error(
        `cannot expose ${link.from} to the build at ${link.to}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

/** Whether a ref looks like a version tag (so the console can distinguish "the
 *  latest source" from "an older published version"). */
export function isVersionRef(ref: string | undefined): boolean {
  return typeof ref === 'string' && VERSION_TAG_RE.test(ref.trim());
}