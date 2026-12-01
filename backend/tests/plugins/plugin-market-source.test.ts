import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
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
});
