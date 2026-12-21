import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import '../helpers/sandbox-home.js';
import { buildPackageFromSource, gatewayBackendDir, isVersionRef, sourceBuildReady } from '../../src/plugins/market-source.js';
import { packageIdOf } from '../../src/plugins/host.js';

/**
 * The `method: 'code'` source build (ADR-0037 §4a).
 *
 * The two things that must hold are (a) a source tree is built at the LAYOUT it
 * was written for — `plugins/<id>/` beside a `backend/`, because the reference
 * packages import the core's ADR-0035 mapper by that path at RUNTIME — and (b)
 * the bytes handed back are an installable package, not a source tree. `git`
 * and `bun install` are stubbed (a real clone + third-party dependency install
 * in a unit test would be neither hermetic nor fast); the BUNDLER is real, so
 * the workspace/layout promise is actually exercised.
 */

const PLUGIN_DIR = path.join(import.meta.dir, '..', '..', '..', 'plugins', 'qoder-models');

let workroot = '';

beforeEach(() => {
  workroot = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-src-test-'));
});

afterEach(() => {
  fs.rmSync(workroot, { recursive: true, force: true });
});

/**
 * A fake `git`: copies a local source tree to the path `bundlePluginDir` is
 * about to read (`<cwd>/checkout`). The real clone is the network step this
 * suite is not about; everything after it (workspace layout, manifest check,
 * bundling) is the real thing.
 */
function fakeGit(checkout: string) {
  return (command: string, args: string[], cwd: string) => {
    if (command === 'git') {
      fs.cpSync(checkout, path.join(cwd, 'checkout'), { recursive: true });
      return { ok: true, stdout: '', stderr: '' };
    }
    return { ok: true, stdout: '', stderr: '' };
  };
}

/** A minimal real source tree: a repository root that IS the plugin directory
 *  (`plugin.json` at its root, `index.js` beside it), which is the shape a
 *  `code` build expects when no `subdir` is given. */
function writeSimplePlugin(root: string, id: string, version: string): string {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, 'plugin.json'),
    JSON.stringify({ id, name: id, version, apiVersion: 2, type: 'model-service', wires: [id] }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(root, 'index.js'),
    'export function createPlugin() { return { createProvider() { return {}; } }; }\n',
    'utf8'
  );
  return root;
}

describe('source build', () => {
  it('recognises a version tag but not a branch name', () => {
    expect(isVersionRef('v0.8.0')).toBe(true);
    expect(isVersionRef('0.8.0')).toBe(true);
    expect(isVersionRef('main')).toBe(false);
    expect(isVersionRef('release/1.x')).toBe(false);
  });

  it('reports whether this machine can build from source', () => {
    // The suite runs under bun and beside a git checkout, so both tools answer.
    expect(sourceBuildReady()).toBe(true);
  });

  it('bundles a simple source tree into an installable package', async () => {
    const repo = path.join(workroot, 'repo');
    writeSimplePlugin(repo, 'src-simple', '1.2.3');

    const built = await buildPackageFromSource('acme/src-simple', {
      defaultBranch: 'main',
      backendDir: gatewayBackendDir(),
      runCommand: fakeGit(repo) as never,
    });
    expect('error' in built ? built.error : undefined).toBeUndefined();
    if ('error' in built) return;
    expect(built.version).toBe('1.2.3');
    // The bytes are a real plugin zip whose manifest the loader would accept.
    expect(packageIdOf(built.zip)).toBe('src-simple');
  });

  it('refuses a source tree that imports a core helper the build cannot expose', async () => {
    // The reference packages pull `../../backend/src/plugins/catalog-def.js` at
    // runtime. That resolves ONLY in a `<parent>/plugins/<id>` + `<parent>/backend`
    // layout — so prove the workspace provides it by building the real sibling.
    if (!fs.existsSync(path.join(PLUGIN_DIR, 'plugin.json'))) return;
    const built = await buildPackageFromSource('omnicell-router-plugins/qoder-models', {
      defaultBranch: 'main',
      backendDir: gatewayBackendDir(),
      runCommand: fakeGit(PLUGIN_DIR) as never,
    });
    // A build either SUCCEEDS (the layout honoured the import) or names the
    // layout problem; it must never fail with a bare bundler message.
    if ('error' in built) {
      expect(built.error).toMatch(/checkout-relative path|packager refused|backend/);
      return;
    }
    expect(packageIdOf(built.zip)).toBe('qoder-models');
  });

  it('names the missing toolchain instead of failing inside the bundler', async () => {
    // The generic toolchain probe (`git --version`) is the first thing a real
    // build does; stub it as absent so the refusal names the missing tool.
    const built = await buildPackageFromSource('acme/nope', {
      defaultBranch: 'main',
      backendDir: gatewayBackendDir(),
      runCommand: ((command: string) => ({
        ok: false,
        stdout: '',
        stderr: `${command}: command not found`,
      })) as never,
    });
    expect('error' in built).toBe(true);
    if ('error' in built) expect(built.error).toContain('clone');
  });

  it('names the ref it tried when the checkout is absent', async () => {
    const built = await buildPackageFromSource('acme/missing', {
      defaultBranch: 'main',
      backendDir: gatewayBackendDir(),
      runCommand: (() => ({ ok: false, stdout: '', stderr: "fatal: Remote branch main not found" })) as never,
    });
    expect('error' in built).toBe(true);
    if ('error' in built) expect(built.error).toContain('is not a branch or tag');
  });

  it('does not call a transport failure a bad ref', async () => {
    // The bug in the field: `SSL_ERROR_SYSCALL` plus git's "expected flush after
    // ref listing" was reported as "ref 'main' is not a branch or tag", sending
    // the operator to rename a branch that was fine.
    const built = await buildPackageFromSource('acme/private', {
      defaultBranch: 'main',
      backendDir: gatewayBackendDir(),
      token: 'github_pat_SECRET',
      egressProxy: 'http://127.0.0.1:4555',
      runCommand: (() => ({
        ok: false,
        stdout: '',
        stderr:
          "error: RPC failed; curl 35 OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0\nfatal: expected flush after ref listing",
      })) as never,
    });
    expect('error' in built).toBe(true);
    if (!('error' in built)) return;
    expect(built.error).toContain('never reached GitHub');
    // … and it names the egress it was told to use, so a dead proxy is visible.
    expect(built.error).toContain('http://127.0.0.1:4555');
    expect(built.error).not.toContain('is not a branch or tag');
  });

  /**
   * A PRIVATE repository reads fine over the API and then fails at the clone,
   * because `git` is a child process the market's credential model does not
   * reach on its own (ADR-0037 §8). These pin the two halves of the fix: the
   * credential rides the child's ENVIRONMENT, and a refusal is worded as an
   * authentication answer instead of "your ref is wrong".
   */
  describe('the clone carries the row credential', () => {
    /** A fake `git` that records every child's argv + environment while still
     *  producing the checkout `bundlePluginDir` reads. */
    function recordingGit(repo: string, log: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }>) {
      return (command: string, args: string[], cwd: string, _timeout?: number, env?: NodeJS.ProcessEnv) => {
        log.push({ command, args, env: env ?? {} });
        if (command === 'git') fs.cpSync(repo, path.join(cwd, 'checkout'), { recursive: true });
        return { ok: true, stdout: '', stderr: '' };
      };
    }

    it('sends the token as a git extraheader and never on argv', async () => {
      const repo = path.join(workroot, 'private');
      writeSimplePlugin(repo, 'src-private', '1.0.0');
      const log: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];

      const built = await buildPackageFromSource('acme/src-private', {
        defaultBranch: 'main',
        backendDir: gatewayBackendDir(),
        token: 'github_pat_SECRET',
        runCommand: recordingGit(repo, log) as never,
      });
      expect('error' in built ? built.error : undefined).toBeUndefined();

      const clone = log.find((call) => call.command === 'git')!;
      // argv is machine-readable by any process: the token must not be in it.
      expect(clone.args.join(' ')).not.toContain('github_pat_SECRET');
      const count = Number(clone.env.GIT_CONFIG_COUNT);
      const cfg = (key: string): string | undefined => {
        for (let i = 0; i < count; i += 1) {
          if (clone.env[`GIT_CONFIG_KEY_${i}`] === key) return clone.env[`GIT_CONFIG_VALUE_${i}`];
        }
        return undefined;
      };
      // The extraheader is the credential; the helper is emptied so a stored one
      // cannot answer instead; the version is pinned so flaky TLS cannot reset a
      // multiplexed pack; the low-speed guard stops a dead mirror from holding
      // the clone; `http.proxy` is absent because no egress is set.
      const expected = Buffer.from('x-access-token:github_pat_SECRET', 'utf8').toString('base64');
      expect(cfg('http.https://github.com/.extraheader')).toBe(`Authorization: Basic ${expected}`);
      expect(cfg('credential.helper')).toBe('');
      expect(cfg('http.version')).toBe('HTTP/1.1');
      expect(cfg('http.proxy')).toBeUndefined();
      expect(cfg('http.lowSpeedLimit')).toBe('1024');
      expect(cfg('http.lowSpeedTime')).toBe('30');
      expect(count).toBe(5);
      // A prompt would hang a gateway process that has no terminal.
      expect(clone.env.GIT_TERMINAL_PROMPT).toBe('0');
    });

    it('stays anonymous for a source that carries no token', async () => {
      const repo = path.join(workroot, 'public');
      writeSimplePlugin(repo, 'src-public', '1.0.0');
      const log: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];

      await buildPackageFromSource('acme/src-public', {
        defaultBranch: 'main',
        backendDir: gatewayBackendDir(),
        runCommand: recordingGit(repo, log) as never,
      });
      const clone = log.find((call) => call.command === 'git')!;
      // A public source must not inherit a credential it never claimed. The
      // config still carries the non-credential entries (helper + HTTP version +
      // low-speed guard).
      expect(clone.env.GIT_CONFIG_COUNT).toBe('4');
      expect(clone.env.GIT_CONFIG_KEY_0).toBe('http.version');
      expect(clone.env.GIT_CONFIG_KEY_1).toBe('credential.helper');
      expect(clone.env.GIT_CONFIG_KEY_2).toBe('http.lowSpeedLimit');
      expect(clone.env.GIT_CONFIG_KEY_3).toBe('http.lowSpeedTime');
      expect(JSON.stringify(clone.env)).not.toContain('Authorization');
      expect(JSON.stringify(clone.env)).not.toContain('extraheader');
    });

    it('dials the market egress proxy for git, but never hands the token to bun install', async () => {
      const repo = path.join(workroot, 'with-deps');
      writeSimplePlugin(repo, 'src-deps', '1.0.0');
      fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'src-deps', version: '1.0.0' }), 'utf8');
      const log: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
      const saved = { https_proxy: process.env.https_proxy, HTTPS_PROXY: process.env.HTTPS_PROXY };
      process.env.https_proxy = 'http://127.0.0.1:4555';
      process.env.HTTPS_PROXY = 'http://127.0.0.1:4555';
      try {
        await buildPackageFromSource('acme/src-deps', {
          defaultBranch: 'main',
          backendDir: gatewayBackendDir(),
          token: 'github_pat_SECRET',
          egressProxy: 'http://127.0.0.1:7890',
          runCommand: recordingGit(repo, log) as never,
        });
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }

      const clone = log.find((call) => call.command === 'git')!;
      // git goes through the MARKET's egress, stated as its own config …
      const keys = Array.from({ length: Number(clone.env.GIT_CONFIG_COUNT) }, (_, i) => clone.env[`GIT_CONFIG_KEY_${i}`]);
      expect(keys).toContain('http.proxy');
      expect(clone.env[`GIT_CONFIG_VALUE_${keys.indexOf('http.proxy')}`]).toBe('http://127.0.0.1:7890');
      // … and the ambient proxy (this machine's ingress proxy) is replaced, never
      // inherited: `http.proxy` outranks `https_proxy`, so a clone cannot be sent
      // back through the gateway that started it.
      expect(clone.env.https_proxy).toBe('http://127.0.0.1:7890');
      const install = log.find((call) => call.command === 'bun')!;
      // The dependency install rides the same egress …
      expect(install.env.https_proxy).toBe('http://127.0.0.1:7890');
      // … but a GitHub PAT has no business in an npm resolver, and `GIT_CONFIG_*`
      // would also leak it into any `git` a prepare script spawns.
      expect(install.env.GIT_CONFIG_COUNT).toBeUndefined();
      expect(install.env.GIT_CONFIG_VALUE_0).toBeUndefined();
    });
  });

  describe('an authentication refusal is not a bad ref', () => {
    const refusal = {
      ok: false,
      stdout: '',
      stderr:
        "remote: Invalid username or token. Password authentication is not supported for Git operations.\nfatal: Authentication failed for 'https://github.com/acme/private.git/'",
    };

    it('falls back to an ANONYMOUS clone when a token is refused', async () => {
      // GitHub answers 401 to a bad credential even for a PUBLIC repository, so a
      // stale token would break an install that needs none. The retry is what
      // keeps "no token / good token / stale token" all working on public repos.
      const repo = path.join(workroot, 'public-with-stale-token');
      writeSimplePlugin(repo, 'src-stale', '1.0.0');
      const log: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
      let gitCalls = 0;
      const built = await buildPackageFromSource('acme/src-stale', {
        defaultBranch: 'main',
        backendDir: gatewayBackendDir(),
        token: 'github_pat_STALE',
        runCommand: ((command: string, args: string[], cwd: string, _t?: number, env?: NodeJS.ProcessEnv) => {
          log.push({ command, args, env: env ?? {} });
          if (command !== 'git') return { ok: true, stdout: '', stderr: '' };
          gitCalls += 1;
          const sentAuth = String(env?.GIT_CONFIG_VALUE_0 ?? '').startsWith('Authorization:');
          if (gitCalls === 1) {
            // The credentialed attempt: GitHub refuses the stale token.
            return { ok: false, stdout: '', stderr: 'fatal: Authentication failed for https://github.com/acme/src-stale.git/' };
          }
          // The anonymous retry must carry NO credential, and lands the tree.
          expect(sentAuth).toBe(false);
          fs.cpSync(repo, path.join(cwd, 'checkout'), { recursive: true });
          return { ok: true, stdout: '', stderr: '' };
        }) as never,
      });
      expect('error' in built ? built.error : undefined).toBeUndefined();
      expect(gitCalls).toBe(2);
      if ('error' in built) return;
      expect(packageIdOf(built.zip)).toBe('src-stale');
      // The second git child has no Authorization header at all.
      const retry = log.filter((call) => call.command === 'git')[1]!;
      expect(JSON.stringify(retry.env)).not.toContain('Authorization');
    });

    it('still refuses a PRIVATE repository anonymously (the retry must not soften it)', async () => {
      const built = await buildPackageFromSource('acme/private', {
        defaultBranch: 'main',
        backendDir: gatewayBackendDir(),
        token: 'github_pat_STALE',
        runCommand: (() => refusal) as never,
      });
      expect('error' in built).toBe(true);
      if (!('error' in built)) return;
      expect(built.error).toContain('refused the clone');
      expect(built.error).toContain('fine-grained');
      // The bug this replaces: an auth failure read as "the ref does not exist".
      expect(built.error).not.toContain('is not a branch or tag');
      // A token value never reaches an error message.
      expect(built.error).not.toContain('github_pat_STALE');
    });

    it('says there was no token when the row had none', async () => {
      const built = await buildPackageFromSource('acme/private', {
        defaultBranch: 'main',
        backendDir: gatewayBackendDir(),
        runCommand: (() => refusal) as never,
      });
      expect('error' in built).toBe(true);
      if ('error' in built) {
        expect(built.error).toContain('refused the clone');
        expect(built.error).toContain('GITHUB_TOKEN');
      }
    });
  });

  it('refuses a tree with no plugin.json at the ref', async () => {
    const repo = path.join(workroot, 'repo-empty');
    fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
    const built = await buildPackageFromSource('acme/no-manifest', {
      defaultBranch: 'main',
      backendDir: gatewayBackendDir(),
      runCommand: fakeGit(repo) as never,
    });
    expect('error' in built).toBe(true);
    if ('error' in built) expect(built.error).toContain('has no plugin.json');
  });

  it('resolves the GATEWAY dependencies too, as a checkout root does', async () => {
    // A reference package imports `protobufjs` — a dependency of THIS gateway, not
    // of the plugin's repository (which carries no package.json at all). In a
    // checkout `<workspace>/plugins/<id>` walks up to the ROOT `node_modules`; the
    // market's workspace must expose the same tree or the build dies with
    // `Could not resolve: "protobufjs"`, which reads as the author's missing dep.
    const repo = path.join(workroot, 'needs-core-dep');
    writeSimplePlugin(repo, 'src-core-dep', '1.0.0');
    fs.writeFileSync(
      path.join(repo, 'index.js'),
      "import protobuf from 'protobufjs';\nexport function createPlugin() { return { pkg: protobuf } };\n",
      'utf8'
    );

    const built = await buildPackageFromSource('acme/src-core-dep', {
      defaultBranch: 'main',
      backendDir: gatewayBackendDir(),
      runCommand: fakeGit(repo) as never,
    });
    expect('error' in built ? built.error : undefined).toBeUndefined();
    if ('error' in built) return;
    expect(packageIdOf(built.zip)).toBe('src-core-dep');
  });
});

/**
 * Not every host carries TypeScript. A prebuilt distribution and the desktop
 * installer both carry `backend/dist` and no `src` (the sidecar is a compiled
 * binary whose `import.meta.url` points inside the snapshot). Both name their
 * backend through `OCR_BACKEND_DIR`, and the workspace's `backend/src` links to
 * whatever that directory carries, so the SAME `../../backend/src/…` specifier
 * a checkout resolves keeps resolving there.
 */
describe('a host without sources', () => {
  const savedOverride = process.env.OCR_BACKEND_DIR;
  afterEach(() => {
    if (savedOverride === undefined) delete process.env.OCR_BACKEND_DIR;
    else process.env.OCR_BACKEND_DIR = savedOverride;
  });

  function carriedBackend(): string {
    const carried = path.join(workroot, 'carried', 'backend');
    fs.mkdirSync(path.join(carried, 'dist', 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(carried, 'dist', 'plugins', 'helper.js'),
      "export const marker = 'from-compiled';\n",
      'utf8'
    );
    return carried;
  }

  it('prefers a named OCR_BACKEND_DIR over the module location', () => {
    const carried = carriedBackend();
    process.env.OCR_BACKEND_DIR = carried;
    expect(gatewayBackendDir()).toBe(path.resolve(carried));
  });

  it('skips an override that carries no backend tree', () => {
    const empty = path.join(workroot, 'moved-away');
    fs.mkdirSync(empty, { recursive: true });
    process.env.OCR_BACKEND_DIR = empty;
    const resolved = gatewayBackendDir();
    expect(resolved).not.toBe(path.resolve(empty));
    // … and lands on a directory that really carries the backend.
    expect(
      fs.existsSync(path.join(resolved, 'src', 'plugins')) || fs.existsSync(path.join(resolved, 'dist', 'plugins'))
    ).toBe(true);
  });

  it('strips a Windows verbatim prefix before the junction, so the bundler can see the tree', async () => {
    if (process.platform !== 'win32') return;
    const carried = path.resolve(carriedBackend());
    process.env.OCR_BACKEND_DIR = `\\\\?\\${carried}`;
    expect(gatewayBackendDir()).toBe(carried);

    const repo = path.join(workroot, 'repo-verbatim');
    writeSimplePlugin(repo, 'src-verbatim', '1.0.0');
    fs.writeFileSync(
      path.join(repo, 'index.js'),
      "import { marker } from '../../backend/src/plugins/helper.js';\nexport function createPlugin() { return { marker }; };\n",
      'utf8'
    );
    const built = await buildPackageFromSource('acme/src-verbatim', {
      defaultBranch: 'main',
      backendDir: `\\\\?\\${carried}`,
      runCommand: fakeGit(repo) as never,
    });
    expect('error' in built ? built.error : undefined).toBeUndefined();
    if ('error' in built) return;
    expect(packageIdOf(built.zip)).toBe('src-verbatim');
  });

  it('resolves the checkout-relative specifier against a compiled tree', async () => {
    const carried = carriedBackend();
    const repo = path.join(workroot, 'repo-dist-only');
    writeSimplePlugin(repo, 'src-dist-only', '1.0.0');
    fs.writeFileSync(
      path.join(repo, 'index.js'),
      "import { marker } from '../../backend/src/plugins/helper.js';\nexport function createPlugin() { return { marker }; };\n",
      'utf8'
    );

    const built = await buildPackageFromSource('acme/src-dist-only', {
      defaultBranch: 'main',
      backendDir: carried,
      runCommand: fakeGit(repo) as never,
    });
    expect('error' in built ? built.error : undefined).toBeUndefined();
    if ('error' in built) return;
    expect(packageIdOf(built.zip)).toBe('src-dist-only');
  });

  it('refuses a backend that carries no plugins tree, naming the directory', async () => {
    const repo = path.join(workroot, 'repo-blind');
    writeSimplePlugin(repo, 'src-blind', '1.0.0');
    const empty = path.join(workroot, 'not-a-backend');
    fs.mkdirSync(empty, { recursive: true });

    const built = await buildPackageFromSource('acme/src-blind', {
      defaultBranch: 'main',
      backendDir: empty,
      runCommand: fakeGit(repo) as never,
    });
    expect('error' in built).toBe(true);
    if (!('error' in built)) return;
    expect(built.error).toContain('carries no gateway backend');
    expect(built.error).toContain('not-a-backend');
  });
});

/**
 * The desktop installer has no `bun install` step to fall back on, so the kit it
 * ships IS the link set `linkWorkspaceRoot` exposes. A plugin that ships its own
 * `package.json` gets `bun install`; one that does not must find every bare
 * RUNTIME import in the gateway's `node_modules`. Removing a resource from
 * `tauri.conf.json` breaks those builds silently — hence this guard.
 */
describe('desktop installer kit', () => {
  const repoRoot = path.resolve(import.meta.dir, '..', '..', '..');

  /** Package roots of a tree's runtime bare imports (`import type` excluded, and
   *  `tests/` with it — a fixture may import anything). */
  function runtimeBareImports(root: string): Set<string> {
    const found = new Set<string>();
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'tests' && entry.name !== 'node_modules' && entry.name !== 'docs') walk(full);
          continue;
        }
        if (!/\.(ts|js)$/.test(entry.name)) continue;
        const text = fs
          .readFileSync(full, 'utf8')
          .replace(/import\s+type\s*\{[\s\S]*?\}\s*from\s*['"][^'"]+['"]\s*;?/g, '')
          .replace(/import\s+type\s+[^;]*?from\s*['"][^'"]+['"]\s*;?/g, '');
        for (const match of text.matchAll(/(?:^|\n)[ \t]*(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]/g)) {
          const spec = match[1]!;
          // A prose comment can read `from "all set"`; no package id has a space.
          if (/\s/.test(spec)) continue;
          if (spec.startsWith('.') || spec.startsWith('node:') || spec.startsWith('bun:')) continue;
          if (builtinModules.includes(spec)) continue;
          found.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!);
        }
      }
    };
    walk(root);
    return found;
  }

  it('carries the backend tree and every package a bundle-only plugin imports', () => {
    const conf = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8')
    ) as { bundle: { resources: Record<string, string> } };
    const targets = Object.values(conf.bundle.resources);
    expect(targets).toContain('backend/dist/');
    expect(targets).toContain('backend/package.json');
    const carried = new Set<string>();
    for (const target of targets) {
      const match = /^node_modules\/((?:@[^/]+\/)?[^/]+)\/$/.exec(target);
      if (match) carried.add(match[1]!);
    }

    const missing: string[] = [];
    for (const entry of fs.readdirSync(path.join(repoRoot, 'plugins'), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const root = path.join(repoRoot, 'plugins', entry.name);
      if (!fs.existsSync(path.join(root, 'plugin.json'))) continue;
      if (fs.existsSync(path.join(root, 'package.json'))) continue;
      for (const spec of runtimeBareImports(root)) {
        if (!carried.has(spec)) missing.push(`${entry.name} imports ${spec}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
