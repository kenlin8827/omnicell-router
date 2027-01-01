import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import type { ProxyConfig } from '../../src/config/types.js';
import type { MihomoChildLike } from '../../src/egress-proxy/mihomo-sidecar.js';
import { clearMihomoCoreLogs, mihomoCoreLogs } from '../../src/egress-proxy/mihomo-logs.js';
import {
  getMihomoStatus,
  mihomoLastErrorForTests,
  mihomoWorkDir,
  setMihomoSidecarDepsForTests,
  startMihomoSidecar,
  stopMihomoSidecar,
  stopSpawnedMihomoSync,
} from '../../src/egress-proxy/mihomo-sidecar.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-mihomo-side-'));
}

function healthyChild(pid = 4242): MihomoChildLike {
  return { pid, on: () => {}, unref: () => {} };
}

const SECRET = 'sidecar-secret-do-not-log';

function baseProxy(over: Partial<ProxyConfig> = {}): ProxyConfig {
  return {
    enabled: true,
    mode: 'mihomo',
    mihomo: {
      mixedPort: 7890,
      controllerPort: 9090,
      controllerSecret: SECRET,
      selectedGroup: 'PROXY',
      subscriptions: [{ id: 'alpha', name: 'Alpha', url: 'https://sub.example/a?token=hide-me', enabled: true }],
    },
    ...over,
  };
}

describe('mihomo sidecar', () => {
  test('spawns mihomo with -d/-f, writes a config that keeps the secret out of the error log', async () => {
    const dir = tempDir();
    const spawned: Array<{ cmd: string; args: string[] }> = [];
    let probes = 0;
    const fetchImpl = (() => {
      probes += 1;
      if (probes === 1) return Promise.reject(new Error('connection refused'));
      return Promise.resolve(new Response(JSON.stringify({ version: 'v1.19.15' }), { status: 200 }));
    }) as typeof fetch;
    const result = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl,
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: (cmd, args) => {
        spawned.push({ cmd, args });
        return healthyChild();
      },
      pidByPortImpl: () => 4242,
    });
    expect(result.ok).toBe(true);
    expect(result.action).toBe('start');
    expect(spawned[0].cmd).toBe('/opt/mihomo');
    expect(spawned[0].args[0]).toBe('-d');
    expect(spawned[0].args[2]).toBe('-f');
    expect(spawned[0].args.join(' ')).not.toContain(SECRET);
    const doc = parse(fs.readFileSync(path.join(dir, 'config.yaml'), 'utf8')) as any;
    expect(doc.secret).toBe(SECRET);
    expect(doc.authentication).toHaveLength(1);
    expect(doc.authentication[0]).toMatch(/^ocr:[0-9a-f]{32}$/);
    expect(doc.authentication[0]).not.toContain(SECRET);
    expect(doc['external-controller']).toBe('127.0.0.1:9090');
    expect(doc['proxy-providers'].alpha.url).toContain('token=hide-me');
    expect(JSON.stringify(mihomoLastErrorForTests())).not.toContain(SECRET);
    expect(JSON.stringify(mihomoLastErrorForTests())).not.toContain('hide-me');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('captures the core\'s piped output into the shared log ring', async () => {
    clearMihomoCoreLogs();
    const dir = tempDir();
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    let probes = 0;
    const fetchImpl = (() => {
      probes += 1;
      if (probes === 1) return Promise.reject(new Error('connection refused'));
      return Promise.resolve(new Response(JSON.stringify({ version: 'v1' }), { status: 200 }));
    }) as typeof fetch;
    const child: MihomoChildLike = { pid: 777, on: () => {}, unref: () => {}, stdout, stderr };
    const started = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl,
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => child,
      pidByPortImpl: () => 777,
    });
    expect(started.ok).toBe(true);
    stdout.emit('data', 'level=warning msg="provider fetch failed"\npartial');
    stderr.emit('data', '\u001b[31mlevel=error boom\u001b[0m\n');
    stdout.emit('data', ' line-done\n');
    const lines = mihomoCoreLogs();
    // The spawn marker is the ring's first row, so a restart is legible in a
    // pane that also holds the previous process's last words.
    expect(lines[0]).toMatchObject({ stream: 'gateway', text: 'core process started (pid 777)' });
    const texts = lines.map((line) => line.text);
    expect(texts).toContain('level=warning msg="provider fetch failed"');
    // ANSI colour codes never reach the console.
    expect(texts).toContain('level=error boom');
    // A partial line is held until its newline arrives.
    expect(texts).toContain('partial line-done');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('re-selects the remembered node as soon as the group lists it', async () => {
    const dir = tempDir();
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    const fetchImpl = (async (input: any, init?: any) => {
      const url = String(input);
      calls.push({ method: init?.method ?? 'GET', url, body: init?.body });
      if (url.endsWith('/version')) return new Response(JSON.stringify({ version: 'v1' }), { status: 200 });
      if (url.endsWith('/proxies')) {
        return new Response(JSON.stringify({
          proxies: { PROXY: { name: 'PROXY', type: 'Selector', now: 'node-a', all: ['node-a', 'node-b'] } },
        }), { status: 200 });
      }
      if (url.endsWith('/proxies/PROXY') && init?.method === 'PUT') return new Response(null, { status: 204 });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const config = baseProxy();
    config.mihomo = { ...config.mihomo, selectedNodes: { PROXY: 'node-b' } };

    const started = await startMihomoSidecar({
      config,
      workDir: dir,
      fetchImpl,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(),
    });
    expect(started.ok).toBe(true);
    const selection = calls.find((call) => call.method === 'PUT' && call.url.endsWith('/proxies/PROXY'));
    expect(selection?.body).toBe(JSON.stringify({ name: 'node-b' }));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('an automatic group is never pinned to the remembered pick', async () => {
    const dir = tempDir();
    const calls: Array<{ method: string; url: string }> = [];
    const fetchImpl = (async (input: any, init?: any) => {
      const url = String(input);
      calls.push({ method: init?.method ?? 'GET', url });
      if (url.endsWith('/proxies')) {
        return new Response(JSON.stringify({
          proxies: { PROXY: { name: 'PROXY', type: 'URLTest', now: 'node-a', all: ['node-a', 'node-b'] } },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ version: 'v1' }), { status: 200 });
    }) as typeof fetch;
    const config = baseProxy();
    config.mihomo = { ...config.mihomo, groupType: 'url-test', selectedNodes: { PROXY: 'node-b' } };

    const started = await startMihomoSidecar({
      config,
      workDir: dir,
      fetchImpl,
      persistSecret: () => {},
      binaryResolver: () => ({ path: null, source: null }),
      spawnImpl: () => healthyChild(),
    });
    expect(started.ok).toBe(true);
    // PUT /proxies/{group} is mihomo's Set — a PIN that outranks the group's own
    // delay ordering while the node stays alive, i.e. it would freeze the
    // auto-switch this group type exists for.
    expect(calls.some((call) => call.method === 'PUT' && call.url.endsWith('/proxies/PROXY'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('restores a remembered node in every select group', async () => {
    const dir = tempDir();
    const puts: Array<{ url: string; body?: string }> = [];
    const fetchImpl = (async (input: any, init?: any) => {
      const url = String(input);
      if (url.endsWith('/version')) return new Response(JSON.stringify({ version: 'v1' }), { status: 200 });
      if (url.endsWith('/proxies')) {
        return new Response(JSON.stringify({
          proxies: {
            PROXY: { name: 'PROXY', type: 'Selector', now: 'node-a', all: ['node-a', 'node-b'] },
            Asia: { name: 'Asia', type: 'Selector', now: 'node-c', all: ['node-c', 'node-d'] },
            Backup: { name: 'Backup', type: 'Selector', now: 'node-e', all: ['node-e'] },
            Auto: { name: 'Auto', type: 'URLTest', now: 'node-a', all: ['node-a', 'node-b'] },
          },
        }), { status: 200 });
      }
      if (init?.method === 'PUT' && url.includes('/proxies/')) {
        puts.push({ url, body: init.body });
        return new Response(null, { status: 204 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const config = baseProxy();
    config.mihomo = {
      ...config.mihomo,
      groups: [
        { name: 'Asia', type: 'select', subscriptionNodes: { alpha: ['node-a'] } },
        { name: 'Backup', type: 'select', subscriptionNodes: { alpha: ['node-e'] } },
        { name: 'Auto', type: 'url-test', subscriptionNodes: { alpha: ['node-a'] } },
      ],
      selectedNodes: { PROXY: 'node-b', Asia: 'node-d', Backup: 'node-e', Auto: 'node-b' },
    };

    const started = await startMihomoSidecar({
      config,
      workDir: dir,
      fetchImpl,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(),
    });
    expect(started.ok).toBe(true);
    const byGroup = Object.fromEntries(puts.map((put) => {
      const group = put.url.split('/proxies/')[1];
      return [group, JSON.parse(put.body ?? '{}').name];
    }));
    expect(byGroup).toEqual({ PROXY: 'node-b', Asia: 'node-d', Backup: 'node-e' });
    expect(puts.some((put) => put.url.endsWith('/proxies/Auto'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a custom select group still restores when the main group is automatic', async () => {
    const dir = tempDir();
    const puts: Array<{ url: string; body?: string }> = [];
    const fetchImpl = (async (input: any, init?: any) => {
      const url = String(input);
      if (url.endsWith('/version')) return new Response(JSON.stringify({ version: 'v1' }), { status: 200 });
      if (url.endsWith('/proxies')) {
        return new Response(JSON.stringify({
          proxies: {
            PROXY: { name: 'PROXY', type: 'URLTest', now: 'node-a', all: ['node-a', 'node-b'] },
            Asia: { name: 'Asia', type: 'Selector', now: 'node-a', all: ['node-a', 'node-b'] },
          },
        }), { status: 200 });
      }
      if (init?.method === 'PUT' && url.includes('/proxies/')) {
        puts.push({ url, body: init.body });
        return new Response(null, { status: 204 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const config = baseProxy();
    config.mihomo = {
      ...config.mihomo,
      groupType: 'url-test',
      groups: [{ name: 'Asia', type: 'select', subscriptionNodes: { alpha: ['node-a'] } }],
      selectedNodes: { PROXY: 'node-b', Asia: 'node-b' },
    };

    const started = await startMihomoSidecar({
      config,
      workDir: dir,
      fetchImpl,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(),
    });
    expect(started.ok).toBe(true);
    expect(puts.map((put) => put.url)).toEqual([expect.stringMatching(/\/proxies\/Asia$/)]);
    expect(puts[0].body).toBe(JSON.stringify({ name: 'node-b' }));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('load-balance groups are never pinned while a select group restores a nested group pick', async () => {
    const dir = tempDir();
    const puts: Array<{ url: string; body?: string }> = [];
    const fetchImpl = (async (input: any, init?: any) => {
      const url = String(input);
      if (url.endsWith('/version')) return new Response(JSON.stringify({ version: 'v1' }), { status: 200 });
      if (url.endsWith('/proxies')) {
        return new Response(JSON.stringify({
          proxies: {
            PROXY: { name: 'PROXY', type: 'Selector', now: 'node-a', all: ['LB', 'node-a'] },
            LB: { name: 'LB', type: 'LoadBalance', all: ['node-a', 'node-b'] },
          },
        }), { status: 200 });
      }
      if (init?.method === 'PUT' && url.includes('/proxies/')) {
        puts.push({ url, body: init.body });
        return new Response(null, { status: 204 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const config = baseProxy();
    config.mihomo = {
      ...config.mihomo,
      groups: [{ name: 'LB', type: 'load-balance', strategy: 'round-robin', subscriptionNodes: { alpha: ['node-a'] } }],
      selectedNodes: { PROXY: 'LB', LB: 'node-a' },
    };

    const started = await startMihomoSidecar({
      config,
      workDir: dir,
      fetchImpl,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(),
    });
    expect(started.ok).toBe(true);
    expect(puts.map((put) => put.url)).toEqual([expect.stringMatching(/\/proxies\/PROXY$/)]);
    expect(puts[0].body).toBe(JSON.stringify({ name: 'LB' }));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('adopts a healthy controller without spawning', async () => {
    const dir = tempDir();
    let spawned = false;
    const fetchImpl = (() => Promise.resolve(new Response(JSON.stringify({ version: 'v9' }), { status: 200 }))) as typeof fetch;
    const first = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl,
      persistSecret: () => {},
      binaryResolver: () => ({ path: null, source: null }),
      spawnImpl: () => {
        spawned = true;
        return healthyChild();
      },
    });
    expect(first.ok).toBe(true);
    expect(first.action).toBe('reload');
    const result = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl,
      persistSecret: () => {},
      binaryResolver: () => ({ path: null, source: null }),
      spawnImpl: () => {
        spawned = true;
        return healthyChild();
      },
    });
    expect(result.ok).toBe(true);
    expect(result.action).toBe('adopt');
    expect(result.version).toBe('v9');
    expect(spawned).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('refuses to start under the legacy rule (no autoStart, mode manual) and reports a missing binary', async () => {
    // `autoStart` absent means "follow the mode", so this stays a refusal —
    // the pre-split behaviour existing configs rely on.
    const manual = await startMihomoSidecar({
      config: { enabled: true, mode: 'manual', url: 'http://127.0.0.1:7890' },
      workDir: tempDir(),
      persistSecret: () => {},
    });
    expect(manual.ok).toBe(false);
    expect(manual.code).toBe('disabled');

    const missing = await startMihomoSidecar({
      config: baseProxy(),
      workDir: tempDir(),
      fetchImpl: (() => Promise.reject(new Error('down'))) as typeof fetch,
      readyTimeoutMs: 50,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: null, source: null }),
    });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe('binary-missing');
    expect(missing.error || '').not.toContain(SECRET);
  });

  test('a geo rule list stops the start before spawning while the databases are missing', async () => {
    const dir = tempDir();
    const proxy = baseProxy();
    proxy.mihomo!.rules = [{ type: 'GEOIP', payload: 'CN', target: 'DIRECT' }];
    let spawned = 0;
    const refused = await startMihomoSidecar({
      config: proxy,
      workDir: dir,
      fetchImpl: (() => Promise.resolve(new Response('{}', { status: 200 }))) as typeof fetch,
      readyTimeoutMs: 1000,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => {
        spawned += 1;
        return healthyChild();
      },
    });
    // The core would exit fatally mid-download; the start answers a code the
    // console can explain instead, and no process is ever created.
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe('geo-missing');
    expect(spawned).toBe(0);

    // With both databases installed the same list starts normally.
    fs.writeFileSync(path.join(dir, 'geoip.metadb'), 'stub');
    fs.writeFileSync(path.join(dir, 'GeoSite.dat'), 'stub');
    let probes = 0;
    const healthy = await startMihomoSidecar({
      config: proxy,
      workDir: dir,
      fetchImpl: (() => {
        probes += 1;
        if (probes === 1) return Promise.reject(new Error('connection refused'));
        return Promise.resolve(new Response(JSON.stringify({ version: 'v1' }), { status: 200 }));
      }) as typeof fetch,
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(),
      pidByPortImpl: () => 4242,
    });
    expect(healthy.ok).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('runs the core on its own while outbound stays manual (autoStart overrides the mode)', async () => {
    // The whole point of the split: outbound is direct, the core is still ours.
    const proxy = baseProxy();
    const result = await startMihomoSidecar({
      config: {
        ...proxy,
        enabled: false,
        mode: 'manual',
        url: 'http://127.0.0.1:7890',
        mihomo: { ...(proxy.mihomo ?? {}), autoStart: true },
      },
      workDir: tempDir(),
      fetchImpl: (() => Promise.resolve(new Response(JSON.stringify({ version: 'v9' }), { status: 200 }))) as typeof fetch,
      persistSecret: () => {},
      binaryResolver: () => ({ path: null, source: null }),
    });
    expect(result.ok).toBe(true);
    expect(result.reused).toBe(true);
  });

  test('honours an explicit autoStart: false even in mihomo mode', async () => {
    // Stopped by hand must not be "fixed" by an unrelated config save.
    const proxy = baseProxy();
    const result = await startMihomoSidecar({
      config: { ...proxy, mihomo: { ...(proxy.mihomo ?? {}), autoStart: false } },
      workDir: tempDir(),
      persistSecret: () => {},
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('disabled');
  });

  test('a core that never becomes ready is reaped, and its bind refusal reads as port-in-use', async () => {
    setMihomoSidecarDepsForTests(null);
    const dir = tempDir();
    const stdout = new EventEmitter();
    const killed: number[] = [];
    const child: MihomoChildLike = { pid: 6111, on: () => {}, unref: () => {}, stdout, stderr: new EventEmitter() };
    const pending = startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: (() => Promise.reject(new Error('down'))) as typeof fetch,
      readyTimeoutMs: 120,
      pollIntervalMs: 20,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => child,
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      pidByPortImpl: () => null,
    });
    setTimeout(() => stdout.emit('data', 'listen tcp 127.0.0.1:7890: bind: Only one usage of each socket address\n'), 10);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.code).toBe('port-in-use');
    expect(result.error).toContain('127.0.0.1:7890');
    // The failed attempt must not leak the process it just spawned.
    expect(killed).toEqual([6111]);
    expect(fs.existsSync(path.join(dir, 'mihomo.pid'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'owner'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a silent start failure reaps the child and reports not-ready', async () => {
    setMihomoSidecarDepsForTests(null);
    const dir = tempDir();
    const killed: number[] = [];
    const result = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: (() => Promise.reject(new Error('down'))) as typeof fetch,
      readyTimeoutMs: 80,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(6112),
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      pidByPortImpl: () => null,
      // The not-ready diagnosis TCP-probes the controller port; pinned so the
      // verdict never depends on what happens to listen on 9090 this machine.
      portProbeImpl: () => false,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('not-ready');
    expect(killed).toEqual([6112]);
    expect(fs.existsSync(path.join(dir, 'mihomo.pid'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a listening core the probe cannot reach reports probe-blocked, not not-ready', async () => {
    setMihomoSidecarDepsForTests(null);
    const dir = tempDir();
    const killed: number[] = [];
    const result = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      // The controller never answers HTTP — the probe stays blind for the
      // whole window — while the port probe says the listener is THERE.
      fetchImpl: (() => Promise.reject(new Error('down'))) as typeof fetch,
      readyTimeoutMs: 80,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(6112),
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      pidByPortImpl: () => null,
      portProbeImpl: () => true,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('probe-blocked');
    expect(result.error).toContain('pid 6112');
    expect(result.error).toContain('127.0.0.1:9090');
    expect(result.error).toContain('NO_PROXY');
    expect(killed).toEqual([6112]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a controller port answered by a FOREIGN process reports port-in-use, not started', async () => {
    setMihomoSidecarDepsForTests(null);
    const dir = tempDir();
    const killed: number[] = [];
    let probes = 0;
    const result = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      // The readiness probe is satisfied IMMEDIATELY — by the occupier, not
      // by the spawned core. Without the identity check this used to report
      // a successful start while the child was still dying of its bind
      // refusal (two OCR instances sharing the controller secret are exactly
      // this shape). The first probe REJECTS so the pre-spawn adopt path
      // (which would legitimately adopt the occupier) does not pre-empt the
      // spawn path this test exercises.
      fetchImpl: (() => {
        probes += 1;
        if (probes === 1) return Promise.reject(new Error('down'));
        return Promise.resolve(new Response(JSON.stringify({ version: 'v1.19.34' }), { status: 200 }));
      }) as typeof fetch,
      readyTimeoutMs: 500,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(6114),
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      // The listener on the controller port is NOT the child we spawned.
      pidByPortImpl: () => 9999,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('port-in-use');
    expect(result.error).toContain('9999');
    expect(result.error).toContain('6114');
    expect(killed).toEqual([6114], 'the mis-born child is reaped');
    expect(fs.existsSync(path.join(dir, 'mihomo.pid'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'owner'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('reaps a recorded core that holds neither port before spawning a replacement', async () => {
    setMihomoSidecarDepsForTests(null);
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    // A live pid is required so the self-heal branch runs; this test's own
    // process is the only pid guaranteed to exist.
    fs.writeFileSync(path.join(dir, 'mihomo.pid'), String(process.pid));
    fs.writeFileSync(path.join(dir, 'owner'), 'spawned');
    const killed: number[] = [];
    let probes = 0;
    const fetchImpl = (() => {
      probes += 1;
      if (probes === 1) return Promise.reject(new Error('down'));
      return Promise.resolve(new Response(JSON.stringify({ version: 'v1' }), { status: 200 }));
    }) as typeof fetch;
    const result = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl,
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(5151),
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      pidByPortImpl: () => null,
    });
    expect(result.ok).toBe(true);
    expect(killed).toEqual([process.pid]);
    expect(fs.readFileSync(path.join(dir, 'mihomo.pid'), 'utf8')).toBe('5151');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('never reaps an operator core, even when it holds no port', async () => {
    setMihomoSidecarDepsForTests(null);
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mihomo.pid'), String(process.pid));
    fs.writeFileSync(path.join(dir, 'owner'), 'adopted');
    const killed: number[] = [];
    let probes = 0;
    const fetchImpl = (() => {
      probes += 1;
      if (probes === 1) return Promise.reject(new Error('down'));
      return Promise.resolve(new Response(JSON.stringify({ version: 'v1' }), { status: 200 }));
    }) as typeof fetch;
    const result = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl,
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(5152),
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      pidByPortImpl: () => null,
    });
    expect(result.ok).toBe(true);
    expect(killed).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('takes ownership of an orphan it spawned before, and the exit teardown kills only that', async () => {
    setMihomoSidecarDepsForTests(null);
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mihomo.pid'), String(process.pid));
    fs.writeFileSync(path.join(dir, 'owner'), 'spawned');
    const adopted = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: (() => Promise.resolve(new Response(JSON.stringify({ version: 'v9' }), { status: 200 }))) as typeof fetch,
      persistSecret: () => {},
      binaryResolver: () => ({ path: null, source: null }),
      spawnImpl: () => {
        throw new Error('must not spawn over a live controller');
      },
    });
    expect(adopted.ok).toBe(true);
    const killed: number[] = [];
    stopSpawnedMihomoSync((pid) => {
      killed.push(pid);
      return true;
    });
    expect(killed).toEqual([process.pid]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('never kills an operator core it merely adopted', async () => {
    setMihomoSidecarDepsForTests(null);
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mihomo.pid'), String(process.pid));
    fs.writeFileSync(path.join(dir, 'owner'), 'adopted');
    const adopted = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: (() => Promise.resolve(new Response(JSON.stringify({ version: 'v9' }), { status: 200 }))) as typeof fetch,
      persistSecret: () => {},
      binaryResolver: () => ({ path: null, source: null }),
    });
    expect(adopted.ok).toBe(true);
    const killed: number[] = [];
    stopSpawnedMihomoSync((pid) => {
      killed.push(pid);
      return true;
    });
    expect(killed).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a core that exits on its own leaves no markers behind', async () => {
    setMihomoSidecarDepsForTests(null);
    const dir = tempDir();
    const handlers = new Map<string, (...args: any[]) => void>();
    const stdout = new EventEmitter();
    let probes = 0;
    const fetchImpl = (() => {
      probes += 1;
      if (probes === 1) return Promise.reject(new Error('down'));
      return Promise.resolve(new Response(JSON.stringify({ version: 'v1' }), { status: 200 }));
    }) as typeof fetch;
    const started = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl,
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => ({
        pid: 6333,
        on: (event, listener) => {
          handlers.set(event, listener);
        },
        unref: () => {},
        stdout,
        stderr: new EventEmitter(),
      }),
      pidByPortImpl: () => 6333,
    });
    expect(started.ok).toBe(true);
    expect(fs.existsSync(path.join(dir, 'mihomo.pid'))).toBe(true);
    handlers.get('exit')?.(0, null);
    expect(fs.existsSync(path.join(dir, 'mihomo.pid'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'owner'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a failed kill keeps the child\'s markers so the next start can find it', async () => {
    setMihomoSidecarDepsForTests(null);
    const dir = tempDir();
    const result = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: (() => Promise.reject(new Error('down'))) as typeof fetch,
      readyTimeoutMs: 80,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(6113),
      // Access denied / taskkill refused: the process is still alive.
      killTreeImpl: () => false,
      pidByPortImpl: () => null,
      // The not-ready diagnosis TCP-probes the controller port; pinned so the
      // verdict never depends on what happens to listen on 9090 this machine.
      portProbeImpl: () => false,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('not-ready');
    expect(fs.readFileSync(path.join(dir, 'mihomo.pid'), 'utf8')).toBe('6113');
    expect(fs.readFileSync(path.join(dir, 'owner'), 'utf8')).toBe('spawned');
    // The child is still alive, so the result makes no statement the TUN
    // controller could take as a disarm proof.
    expect(result.coreStopped).toBeUndefined();
    setMihomoSidecarDepsForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the exit teardown refuses a pid the markers no longer name', async () => {
    setMihomoSidecarDepsForTests(null);
    const dir = tempDir();
    let probes = 0;
    const fetchImpl = (() => {
      probes += 1;
      if (probes === 1) return Promise.reject(new Error('down'));
      return Promise.resolve(new Response(JSON.stringify({ version: 'v1' }), { status: 200 }));
    }) as typeof fetch;
    const started = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl,
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(6444),
      pidByPortImpl: () => 6444,
    });
    expect(started.ok).toBe(true);
    // The default work dir is what the exit hook reads; a marker there naming a
    // different pid means ownership moved on (or the pid was reused).
    const markerDir = mihomoWorkDir();
    fs.mkdirSync(markerDir, { recursive: true });
    fs.writeFileSync(path.join(markerDir, 'mihomo.pid'), '4242');
    fs.writeFileSync(path.join(markerDir, 'owner'), 'spawned');
    const killed: number[] = [];
    stopSpawnedMihomoSync((pid) => {
      killed.push(pid);
      return true;
    });
    expect(killed).toEqual([]);
    fs.rmSync(path.join(markerDir, 'mihomo.pid'), { force: true });
    fs.rmSync(path.join(markerDir, 'owner'), { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('stale spawned markers beside a dead pid are rewritten to adopted on adoption', async () => {
    setMihomoSidecarDepsForTests(null);
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    // A pid that cannot exist: the live core behind the controller is not the
    // one the marker recorded, i.e. an operator's core.
    fs.writeFileSync(path.join(dir, 'mihomo.pid'), '2147483647');
    fs.writeFileSync(path.join(dir, 'owner'), 'spawned');
    const adopted = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: (() => Promise.resolve(new Response(JSON.stringify({ version: 'v9' }), { status: 200 }))) as typeof fetch,
      persistSecret: () => {},
      binaryResolver: () => ({ path: null, source: null }),
      spawnImpl: () => {
        throw new Error('must not spawn over a live controller');
      },
    });
    expect(adopted.ok).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'owner'), 'utf8')).toBe('adopted');
    const killed: number[] = [];
    stopSpawnedMihomoSync((pid) => {
      killed.push(pid);
      return true;
    });
    expect(killed).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('stop kills the recorded pid', async () => {
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mihomo.pid'), '5151');
    fs.writeFileSync(path.join(dir, 'owner'), 'spawned');
    const killed: number[] = [];
    const result = await stopMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      // The recorded pid is not a live process; pretend the kill path still
      // runs by making the status probe fail so we only use the pid file when
      // pidAlive says no. A dead pid falls through to a no-op unless the
      // controller is up. Drive the controller-up + discovered-pid path.
      fetchImpl: (() => Promise.resolve(new Response(JSON.stringify({ version: 'v1' }), { status: 200 }))) as typeof fetch,
      pidByPortImpl: () => 5151,
    });
    expect(result.ok).toBe(true);
    expect(killed).toEqual([5151]);
    expect(fs.existsSync(path.join(dir, 'mihomo.pid'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('status reports installed and secretConfigured without returning the secret', async () => {
    const dir = tempDir();
    const bin = path.join(dir, 'mihomo');
    fs.writeFileSync(bin, '');
    const status = await getMihomoStatus({
      config: baseProxy({ mihomo: { ...baseProxy().mihomo, binaryPath: bin } }),
      workDir: dir,
      fetchImpl: (() => Promise.reject(new Error('down'))) as typeof fetch,
      binaryResolver: () => ({ path: bin, source: 'configured' }),
    });
    expect(status.installed).toBe(true);
    expect(status.secretConfigured).toBe(true);
    expect(status.running).toBe(false);
    expect(JSON.stringify(status)).not.toContain(SECRET);
    setMihomoSidecarDepsForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('TUN capture requires the core to report tun.enable true after spawn', async () => {
    const dir = tempDir();
    const tunState = {
      version: 1 as const,
      platform: process.platform,
      setAt: new Date().toISOString(),
      ingressPort: 4555,
      directPort: 4666,
      directListenerName: 'ocr-direct',
    };
    let probes = 0;
    const fetchImpl = (async (input: any) => {
      const url = String(input);
      if (url.endsWith('/version')) {
        probes += 1;
        if (probes === 1) throw new Error('connection refused');
        return new Response(JSON.stringify({ version: 'v1.19.34' }), { status: 200 });
      }
      if (url.endsWith('/configs')) return new Response(JSON.stringify({ tun: { enable: true } }), { status: 200 });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const started = await startMihomoSidecar({
      config: baseProxy({ mihomo: { ...baseProxy().mihomo, autoStart: undefined } }),
      workDir: dir,
      fetchImpl,
      tunState,
      ingressRunning: () => true,
      // This suite pins the privileged-gateway path (the core as OUR child);
      // the supervisor path has its own suite.
      gatewayElevated: () => true,
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => healthyChild(6161),
      pidByPortImpl: () => 6161,
    });
    expect(started.ok).toBe(true);
    expect(started.action).toBe('start');
    const doc = parse(fs.readFileSync(path.join(dir, 'config.yaml'), 'utf8')) as any;
    expect(doc.tun.enable).toBe(true);
    expect(doc.listeners[0]).toMatchObject({ name: 'ocr-direct', type: 'mixed', port: 4666, udp: true });
    expect(doc.rules.slice(0, 5)).toEqual([
      'IN-NAME,ocr-direct,DIRECT',
      'AND,((NETWORK,UDP),(IN-TYPE,TUN)),REJECT',
      'AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,80)),OCR-INGRESS',
      'AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,443)),OCR-INGRESS',
      'AND,((NETWORK,TCP),(IN-TYPE,TUN)),OCR-SOCKS',
    ]);
    setMihomoSidecarDepsForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('TUN capture refuses to reload into an operator-owned core', async () => {
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mihomo.pid'), String(process.pid));
    fs.writeFileSync(path.join(dir, 'owner'), 'adopted');
    let spawned = false;
    const fetchImpl = (async (input: any) => {
      const url = String(input);
      if (url.endsWith('/configs')) return new Response(JSON.stringify({ tun: { enable: true } }), { status: 200 });
      return new Response(JSON.stringify({ version: 'v1' }), { status: 200 });
    }) as typeof fetch;
    const result = await startMihomoSidecar({
      config: baseProxy(),
      workDir: dir,
      fetchImpl,
      tunState: {
        version: 1,
        platform: process.platform,
        setAt: new Date().toISOString(),
        ingressPort: 4555,
        directPort: 4666,
        directListenerName: 'ocr-direct',
      },
      ingressRunning: () => true,
      persistSecret: () => {},
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      spawnImpl: () => {
        spawned = true;
        return healthyChild();
      },
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('tun-failed');
    expect(result.error).toContain('OCR-owned');
    expect(spawned).toBe(false);
    setMihomoSidecarDepsForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('refuses start with geo-missing when geo-based DNS split is enabled without geo files', async () => {
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    try {
      const result = await startMihomoSidecar({
        config: {
          ...baseProxy(),
          mihomo: {
            ...baseProxy().mihomo,
            rules: [],
            dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query'], splitMode: 'rules', directCountry: 'CN' },
          },
        },
        workDir: dir,
        persistSecret: () => {},
        binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
        spawnImpl: () => healthyChild(),
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('geo-missing');
      expect(fs.existsSync(path.join(dir, 'config.yaml'))).toBe(false);
    } finally {
      setMihomoSidecarDepsForTests(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses start with dns-country-required when geo-fallback lacks directCountry', async () => {
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    try {
      const result = await startMihomoSidecar({
        config: {
          ...baseProxy(),
          mihomo: {
            ...baseProxy().mihomo,
            rules: [],
            dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query'], splitMode: 'geo-fallback' },
          },
        },
        workDir: dir,
        persistSecret: () => {},
        binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
        spawnImpl: () => healthyChild(),
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('dns-country-required');
    } finally {
      setMihomoSidecarDepsForTests(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses start with ruleset-missing when a RULE-SET local file is absent and still reloads after asset arrives', async () => {
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    try {
      let reloadCalls = 0;
      const fetchImpl = (async (input: any, init?: any) => {
        const url = String(input);
        if (url.endsWith('/version')) {
          return new Response(JSON.stringify({ version: 'v1.19.34' }), { status: 200 });
        }
        if (url.includes('/configs') && init?.method === 'PUT') {
          reloadCalls += 1;
          return new Response('', { status: 204 });
        }
        return new Response('{}', { status: 200 });
      }) as typeof fetch;
      const ruleSetProxy = {
        ...baseProxy(),
        mihomo: {
          ...baseProxy().mihomo,
          ruleProviders: [
            { id: 'geosite-cn', name: 'CN', behavior: 'domain' as const, format: 'mrs' as const, url: 'https://example.com/cn.mrs', enabled: true },
          ],
          rules: [{ type: 'RULE-SET' as const, payload: 'geosite-cn', target: 'DIRECT' }],
        },
      };
      const result = await startMihomoSidecar({
        config: ruleSetProxy,
        workDir: dir,
        fetchImpl,
        persistSecret: () => {},
        binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
        spawnImpl: () => healthyChild(),
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('ruleset-missing');
      expect(fs.existsSync(path.join(dir, 'config.yaml'))).toBe(false);

      // Once the missing asset arrives, starting without forceReload must write & reload.
      fs.mkdirSync(path.join(dir, 'rulesets'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'rulesets', 'geosite-cn.mrs'), Buffer.from('mrs-bytes'));
      const after = await startMihomoSidecar({
        config: ruleSetProxy,
        workDir: dir,
        fetchImpl,
        persistSecret: () => {},
        binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
        spawnImpl: () => {
          throw new Error('must not spawn over a live controller');
        },
      });
      expect(after.ok).toBe(true);
      expect(after.action).toBe('reload');
      expect(reloadCalls).toBe(1);
    } finally {
      setMihomoSidecarDepsForTests(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('forceReload reloads a healthy running core even when config.yaml is unchanged', async () => {
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    try {
      let reloadCalls = 0;
      const fetchImpl = (async (input: any, init?: any) => {
        const url = String(input);
        if (url.endsWith('/version')) {
          return new Response(JSON.stringify({ version: 'v1.19.34' }), { status: 200 });
        }
        if (url.includes('/configs') && init?.method === 'PUT') {
          reloadCalls += 1;
          return new Response('', { status: 204 });
        }
        return new Response('{}', { status: 200 });
      }) as typeof fetch;

      const first = await startMihomoSidecar({
        config: baseProxy(),
        workDir: dir,
        fetchImpl,
        persistSecret: () => {},
        binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
        spawnImpl: () => {
          throw new Error('must not spawn over a live controller');
        },
      });
      expect(first.ok).toBe(true);
      expect(first.action).toBe('reload');
      const reloadsAfterFirst = reloadCalls;
      expect(reloadsAfterFirst).toBe(1);

      // Second call without forceReload sees unchanged YAML and adopts without reloading.
      const unchanged = await startMihomoSidecar({
        config: baseProxy(),
        workDir: dir,
        fetchImpl,
        persistSecret: () => {},
        binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
        spawnImpl: () => {
          throw new Error('must not spawn over a live controller');
        },
      });
      expect(unchanged.ok).toBe(true);
      expect(unchanged.action).toBe('adopt');
      expect(reloadCalls).toBe(reloadsAfterFirst);

      // Third call with forceReload must reload even though YAML bytes are identical.
      const forced = await startMihomoSidecar({
        config: baseProxy(),
        workDir: dir,
        fetchImpl,
        forceReload: true,
        persistSecret: () => {},
        binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
        spawnImpl: () => {
          throw new Error('must not spawn over a live controller');
        },
      });
      expect(forced.ok).toBe(true);
      expect(forced.action).toBe('reload');
      expect(reloadCalls).toBe(reloadsAfterFirst + 1);
    } finally {
      setMihomoSidecarDepsForTests(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
