/**
 * An engine UPGRADE, end to end against a fake release host: the installer must
 * report the directory it supersedes, and the record must move to the new
 * version instead of accumulating a second row.
 *
 * This pins the contract the route relies on — `installEngine` never decides
 * whether the old directory may be deleted (that is run knowledge, held by the
 * route), it only states which directory the new record just orphaned.
 */
import '../helpers/sandbox-home.js';
import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  engineById,
  engineInstallRoot,
  readInstalledEngines,
  registerEngine,
  unregisterEngine,
  writeInstalledEngines,
} from '../../src/local/engines.js';
import { installEngine } from '../../src/local/install.js';

const ENGINE_ID = 'prune-upgrade-engine';
const BIN = 'prune-upgrade-server';
const BLOCK = 512;

function tarHeader(name: string, size: number, type: string, mode = 0o755): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, 'utf8');
  header.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write(type, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function tarEntry(name: string, data: Buffer): Buffer {
  const padded = data.length + ((BLOCK - (data.length % BLOCK)) % BLOCK);
  return Buffer.concat([tarHeader(name, data.length, '0'), data, Buffer.alloc(padded - data.length)]);
}

/** One single-binary release archive, as the fake host serves it. */
function releaseAsset(version: string): Buffer {
  const tar = Buffer.concat([
    tarEntry(`bin/${BIN}`, Buffer.from(`#!/bin/sh\necho ${version}\n`)),
    Buffer.alloc(BLOCK * 2),
  ]);
  return gzipSync(tar);
}

const ARCHIVE_BY_TAG = new Map<string, Buffer>();
const realFetch = globalThis.fetch;

/** Serves `releases/latest` and the tag-addressed asset of the fake engine. */
function installFakeFetch(): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/releases/latest')) {
      const tag = [...ARCHIVE_BY_TAG.keys()].at(-1)!;
      return new Response(JSON.stringify({
        tag_name: tag,
        assets: [{ name: `prune-engine-${tag}.tar.gz` }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const match = /prune-engine-(.+)\.tar\.gz$/.exec(url);
    const archive = match ? ARCHIVE_BY_TAG.get(decodeURIComponent(match[1])) : undefined;
    if (!archive) return new Response('not found', { status: 404 });
    // A body with no validators keeps the download on the simple path.
    return new Response(archive, { status: 200, headers: { 'content-length': String(archive.length) } });
  }) as typeof fetch;
}

function registerFakeEngine(): void {
  registerEngine({
    id: ENGINE_ID,
    name: 'Prune Upgrade Engine',
    repo: 'example/prune-upgrade',
    description: 'test double',
    binaryNames: [BIN],
    targets: () => [{ id: 'cpu', backend: 'cpu', label: 'CPU', requires: ['cpu'], approxBytes: 0 }],
    matchAssets: ({ tag }) => ({ assets: [`prune-engine-${tag}.tar.gz`], version: tag }),
    resolveRelease: async () => {
      const tag = [...ARCHIVE_BY_TAG.keys()].at(-1)!;
      return { tag, assets: [`prune-engine-${tag}.tar.gz`] };
    },
  });
}

afterAll(() => {
  globalThis.fetch = realFetch;
  unregisterEngine(ENGINE_ID);
});

describe('installEngine on an upgrade', () => {
  test('reports the superseded directory and moves the record to the new version', async () => {
    registerFakeEngine();
    installFakeFetch();

    ARCHIVE_BY_TAG.set('b1000', releaseAsset('b1000'));
    const first = await installEngine({ engineId: ENGINE_ID, target: 'cpu' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.supersededDir).toBeUndefined();
    const oldDir = first.installed.installDir;
    expect(fs.existsSync(path.join(oldDir, 'bin', BIN))).toBe(true);

    // The upgrade: a newer tag, same target → same state key.
    ARCHIVE_BY_TAG.set('b2000', releaseAsset('b2000'));
    const second = await installEngine({ engineId: ENGINE_ID, target: 'cpu' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    // The installer names what it orphaned so the route can sweep it — and
    // leaves the directory alone (whether it may go is run knowledge).
    expect(second.supersededDir).toBe(oldDir);
    expect(fs.existsSync(oldDir)).toBe(true);

    // One row per target, pointing at the new build: an upgrade never stacks.
    const state = readInstalledEngines();
    const rows = Object.values(state).filter((row) => row.engine === ENGINE_ID);
    expect(rows.length).toBe(1);
    expect(rows[0].version).toBe('b2000');
    expect(path.resolve(rows[0].installDir).startsWith(path.resolve(engineInstallRoot()))).toBe(true);
  }, 60_000);

  test('a same-version reinstall supersedes nothing', async () => {
    registerFakeEngine();
    installFakeFetch();

    ARCHIVE_BY_TAG.set('b3000', releaseAsset('b3000'));
    const first = await installEngine({ engineId: ENGINE_ID, target: 'cpu' });
    expect(first.ok).toBe(true);
    // Reinstalling the SAME tag unpacks into the same directory, so there is no
    // orphan to report — the sweep must never be handed its own destination.
    const again = await installEngine({ engineId: ENGINE_ID, target: 'cpu' });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.supersededDir).toBeUndefined();
    expect(engineById(ENGINE_ID)).not.toBeNull();
  }, 60_000);
});

/** afterInstall: core hands the freshly unpacked dir, and the derivation lands
 *  BEFORE the install record — a failed derivation must leave no "installed"
 *  row whose front-end gate would stay red (ADR-0045 amendment 2026-12-09). */
describe('installEngine post-install derivation', () => {
  const DERIVE_ID = 'derive-on-install-engine';
  const DERIVE_BIN = 'derive-server';
  const MARKER = 'derived.json';
  const realFetch = globalThis.fetch;
  let hookCalls: { installDir: string; version: string; target: string }[] = [];
  let deriveRefuse = false;
  /** Whether the marker was already on disk when the hook ran. */
  let recordExistedAtHook = false;

  function releaseAsset(version: string): Buffer {
    const tar = Buffer.concat([
      tarEntry(`bin/${DERIVE_BIN}`, Buffer.from(`#!/bin/sh\necho ${version}\n`)),
      Buffer.alloc(BLOCK * 2),
    ]);
    return gzipSync(tar);
  }

  function registerDeriveEngine(): void {
    registerEngine({
      id: DERIVE_ID,
      name: 'Derive On Install Engine',
      repo: 'example/derive-install',
      description: 'test double',
      binaryNames: [DERIVE_BIN],
      targets: () => [{ id: 'cpu', backend: 'cpu', label: 'CPU', requires: ['cpu'], approxBytes: 0 }],
      matchAssets: ({ tag }) => ({ assets: [`derive-engine-${tag}.tar.gz`], version: tag }),
      resolveRelease: async () => ({ tag: 'd1000', assets: ['derive-engine-d1000.tar.gz'] }),
      runtime: {
        placement: 'gateway',
        accepts: { ngl: false, kv: false, spec: false, vision: false },
        serves: () => ({ serves: false, reason: 'test double' }),
        spawnPlan: async () => [],
        afterInstall: async ({ installDir, version, target }) => {
          hookCalls.push({ installDir, version, target });
          recordExistedAtHook = Object.values(readInstalledEngines()).some(
            (row) => path.resolve(row.installDir) === path.resolve(installDir),
          );
          if (deriveRefuse) return { ok: false, code: 'derive-failed', error: 'test refusal' };
          fs.writeFileSync(path.join(installDir, MARKER), version);
          return { ok: true };
        },
      },
    });
  }

  function installFakeFetch(): void {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/releases/latest')) {
        return new Response(JSON.stringify({ tag_name: 'd1000', assets: ['derive-engine-d1000.tar.gz'] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('derive-engine-d1000.tar.gz')) {
        return new Response(releaseAsset('d1000'), {
          status: 200, headers: { 'content-length': String(releaseAsset('d1000').length) },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
  }

  function rowsForThisEngine() {
    return Object.values(readInstalledEngines()).filter((row) => row.engine === DERIVE_ID);
  }

  /** Both cases install the same id/target, so each starts from a clean state. */
  function clearDeriveState(): void {
    const state = readInstalledEngines();
    for (const key of Object.keys(state)) {
      if (state[key].engine === DERIVE_ID) delete state[key];
    }
    // writeInstalledEngines takes the whole state map; import it lazily so this
    // test double mirrors how the installer persists its record.
    writeInstalledEngines(state);
  }

  afterAll(() => {
    globalThis.fetch = realFetch;
    unregisterEngine(DERIVE_ID);
    clearDeriveState();
  });

  test('derives the marker in the exact unpacked dir before writing the record', async () => {
    registerDeriveEngine();
    installFakeFetch();
    clearDeriveState();
    hookCalls = [];
    deriveRefuse = false;

    const result = await installEngine({ engineId: DERIVE_ID, target: 'cpu' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(hookCalls).toHaveLength(1);
    expect(hookCalls[0]).toEqual({ installDir: result.installed.installDir, version: 'd1000', target: 'cpu' });
    expect(recordExistedAtHook).toBe(false);
    expect(fs.readFileSync(path.join(result.installed.installDir, MARKER), 'utf8')).toBe('d1000');
    expect(rowsForThisEngine()).toHaveLength(1);
  }, 60_000);

  test('a failed derivation aborts the install and writes no record', async () => {
    registerDeriveEngine();
    installFakeFetch();
    clearDeriveState();
    hookCalls = [];
    deriveRefuse = true;

    const result = await installEngine({ engineId: DERIVE_ID, target: 'cpu' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('derive-failed');
    expect(result.error).toBe('test refusal');
    expect(hookCalls).toHaveLength(1);
    expect(rowsForThisEngine()).toHaveLength(0);
  }, 60_000);
});

describe('installEngine release lookup failures', () => {
  const RATE_ID = 'rate-limited-engine';

  function registerFailingEngine(id: string, message: string): void {
    registerEngine({
      id,
      name: 'Failing Engine',
      repo: 'example/failing',
      description: 'test double',
      binaryNames: [BIN],
      targets: () => [{ id: 'cpu', backend: 'cpu', label: 'CPU', requires: ['cpu'], approxBytes: 0 }],
      matchAssets: () => null,
      resolveRelease: async () => {
        throw new Error(message);
      },
    });
  }

  test('a 403 quota refusal is reported as rate-limited, not a generic lookup failure', async () => {
    registerFailingEngine(RATE_ID, 'llama.cpp release lookup failed (403)');
    try {
      const result = await installEngine({ engineId: RATE_ID, target: 'cpu' });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe('release-lookup-rate-limited');
      expect(result.error).toContain('403');
    } finally {
      unregisterEngine(RATE_ID);
    }
  });

  test('any other lookup failure keeps the generic code and its message', async () => {
    registerFailingEngine(RATE_ID, 'The operation was aborted due to timeout');
    try {
      const result = await installEngine({ engineId: RATE_ID, target: 'cpu' });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe('release-lookup-failed');
      expect(result.error).toContain('timeout');
    } finally {
      unregisterEngine(RATE_ID);
    }
  });
});