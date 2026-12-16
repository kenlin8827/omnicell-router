/**
 * The local-settings drafter fetch spawns the control bundle's own command
 * (never a gateway download) into the gateway data directory, and passes the
 * mirror already in effect as HF_ENDPOINT.
 */
import './sandbox-home.js';
import { installStrataForTests, uninstallStrataForTests } from '../test-boot.js';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../../../backend/src/cli/paths.js';
import { resolveHfEndpoint, writeLocalModelSettings } from '../../../backend/src/local/settings.js';
import { initProxyConfig } from '../../../backend/src/utils/proxy.js';
import {
  cancelDrafterFetch,
  drafterStatus,
  setDrafterFetchDepsForTests,
  startDrafterFetch,
} from '../src/drafting.js';
import type { LocalRunChildLike } from '../../../backend/src/local/engine-runtime.js';

let spawned: { cmd: string; args: string[]; env: Record<string, string | undefined> } | null = null;
let stdoutSend: ((chunk: unknown) => void) | null = null;

function fakeSpawn(cmd: string, args: string[], opts: Record<string, unknown>): LocalRunChildLike {
  spawned = { cmd, args, env: (opts.env ?? {}) as Record<string, string | undefined> };
  return {
    pid: process.pid,
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event === 'exit') queueMicrotask(() => listener(0));
    },
    stdout: {
      on(event: string, listener: (chunk: unknown) => void) {
        if (event === 'data') stdoutSend = listener;
      },
    },
    stderr: { on() {} },
  };
}

afterAll(() => {
  setDrafterFetchDepsForTests(null);
  fs.rmSync(path.join(getOcrHomeDir(), 'engines', 'strata'), { recursive: true, force: true });
});

beforeAll(() => installStrataForTests());
afterAll(() => uninstallStrataForTests());

describe('strata drafter fetch', () => {
  test('refuses when the control bundle Python is not installed', () => {
    setDrafterFetchDepsForTests(null);
    const result = startDrafterFetch();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('runtime-missing');
    expect(drafterStatus().available).toBe(false);
  });

  test('spawns the bundle fetch with the saved mirror and reports progress', async () => {
    const python = process.platform === 'win32'
      ? path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime', 'python', 'python.exe')
      : path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime', 'python', 'bin', 'python3');
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, '');
    spawned = null;
    stdoutSend = null;
    setDrafterFetchDepsForTests({ spawnImpl: fakeSpawn });

    const started = startDrafterFetch();
    expect(started.ok).toBe(true);
    expect(spawned?.cmd).toBe(python);
    expect(spawned?.args[0]).toBe('-u');
    expect(spawned?.args[1]).toBe('-c');
    expect(spawned?.args[2]).toContain('drafting_cmd');
    expect(spawned?.args[3]).toBe(path.join(getOcrHomeDir(), 'engines', 'strata', 'data'));
    expect(spawned?.env.HF_ENDPOINT).toBe(resolveHfEndpoint().url);
    expect(spawned?.env.PYTHONUNBUFFERED).toBe('1');
    stdoutSend?.(JSON.stringify({ event: 'progress', step: 'Downloading the DFlash2 drafter…', done: 5, total: 50 }) + '\n');
    expect(drafterStatus().job?.done).toBe(5);
    expect(drafterStatus().job?.step).toContain('Downloading');
    await Promise.resolve();
    expect(drafterStatus().job?.status).toBe('done');

    const pack = path.join(getOcrHomeDir(), 'engines', 'strata', 'data', 'dflash2', 'qwen3.8-flash-next-dflash2.q4_0.pack');
    fs.mkdirSync(path.dirname(pack), { recursive: true });
    fs.writeFileSync(pack, 'x');
    expect(drafterStatus().present).toBe(true);
  });

  test('a fetching job reports the partial file, not only the tool\'s stdout', () => {
    const python = process.platform === 'win32'
      ? path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime', 'python', 'python.exe')
      : path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime', 'python', 'bin', 'python3');
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, '');
    setDrafterFetchDepsForTests({
      spawnImpl: () => ({ pid: process.pid, on() {}, stdout: { on() {} }, stderr: { on() {} } }),
    });
    const part = path.join(getOcrHomeDir(), 'engines', 'strata', 'data', 'dflash2', 'src', 'model.safetensors.part');
    fs.mkdirSync(path.dirname(part), { recursive: true });
    fs.writeFileSync(part, Buffer.alloc(1000));
    expect(startDrafterFetch().ok).toBe(true);
    const status = drafterStatus();
    expect(status.job?.status).toBe('fetching');
    expect(status.job?.done).toBe(1000);
    expect(status.job?.total).toBe(1236 + 1_206_140_008);
  });

  test('a fetch whose process has gone is not left on downloading', () => {
    const python = process.platform === 'win32'
      ? path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime', 'python', 'python.exe')
      : path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime', 'python', 'bin', 'python3');
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, '');
    setDrafterFetchDepsForTests(null);
    setDrafterFetchDepsForTests({
      spawnImpl: () => ({ pid: 2_000_000_000, on() {}, stdout: { on() {} }, stderr: { on() {} } }),
    });
    expect(startDrafterFetch().ok).toBe(true);
    expect(drafterStatus().job?.status).toBe('failed');
  });

  test('cancel stops the process and keeps the partial file', () => {
    const python = process.platform === 'win32'
      ? path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime', 'python', 'python.exe')
      : path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime', 'python', 'bin', 'python3');
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, '');
    const killed: number[] = [];
    setDrafterFetchDepsForTests(null);
    setDrafterFetchDepsForTests({
      spawnImpl: () => ({ pid: process.pid, on() {}, stdout: { on() {} }, stderr: { on() {} } }),
      killImpl: (pid) => { killed.push(pid); },
    });
    const part = path.join(getOcrHomeDir(), 'engines', 'strata', 'data', 'dflash2', 'src', 'model.safetensors.part');
    fs.mkdirSync(path.dirname(part), { recursive: true });
    fs.writeFileSync(part, Buffer.alloc(50));
    expect(startDrafterFetch().ok).toBe(true);
    expect(cancelDrafterFetch()?.errorCode).toBe('cancelled');
    expect(killed).toEqual([process.pid]);
    expect(fs.statSync(part).size).toBe(50);
    expect(drafterStatus().job?.status).toBe('failed');
  });

  test('a proxy market hands its endpoint to the child, and refuses without one', () => {
    const python = process.platform === 'win32'
      ? path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime', 'python', 'python.exe')
      : path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime', 'python', 'bin', 'python3');
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, '');
    const settingsFile = path.join(getOcrHomeDir(), 'local-settings.json');
    spawned = null;
    // `fakeSpawn` reports the test's own pid; a kill must never reach it.
    setDrafterFetchDepsForTests({ spawnImpl: fakeSpawn, killImpl: () => {} });

    // Proxy picked with nothing to dial: the fetch is REFUSED, never dialed direct.
    writeLocalModelSettings({ egress: 'proxy' });
    const refused = startDrafterFetch();
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe('egress-unavailable');
    expect(spawned).toBeNull();

    // With an endpoint, the child gets it as the proxy environment.
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7890' });
    const started = startDrafterFetch();
    expect(started.ok).toBe(true);
    expect(spawned?.env.https_proxy).toBe('http://127.0.0.1:7890');
    expect(spawned?.env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');

    fs.rmSync(settingsFile, { force: true });
    initProxyConfig(undefined);
    cancelDrafterFetch();
  });

  test('a cancel never kills a pid it cannot prove is its own child', () => {
    // The exit went UNOBSERVED (the case `drafterStatus`' pid probe exists for):
    // the OS may already have handed that pid to something else. Taking its tree
    // down with `taskkill /T` would kill a stranger, so the job closes without a
    // kill — the same "a pid is not an identity" rule the run supervisor applies.
    const python = process.platform === 'win32'
      ? path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime', 'python', 'python.exe')
      : path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime', 'python', 'bin', 'python3');
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, '');
    const killed: number[] = [];
    setDrafterFetchDepsForTests(null);
    setDrafterFetchDepsForTests({
      // A handle that already reports an exit code but never delivered the event.
      spawnImpl: () => ({ pid: process.pid, exitCode: 1, on() {}, stdout: { on() {} }, stderr: { on() {} } } as never),
      killImpl: (pid) => { killed.push(pid); },
    });
    expect(startDrafterFetch().ok).toBe(true);
    expect(cancelDrafterFetch()?.errorCode).toBe('cancelled');
    expect(killed).toEqual([]);
    expect(drafterStatus().job?.status).toBe('failed');
  });
});
