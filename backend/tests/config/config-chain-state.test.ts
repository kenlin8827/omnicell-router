import '../helpers/sandbox-home.js';
import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_NATIVE_CHAIN_MAX_DISK_SESSIONS,
  DEFAULT_NATIVE_CHAIN_MAX_MEMORY_MB,
  DEFAULT_NATIVE_CHAIN_MAX_SCOPE_MB,
  DEFAULT_NATIVE_CHAIN_MAX_SCOPE_NODES,
  DEFAULT_NATIVE_CHAIN_MAX_SESSION_MB,
  DEFAULT_NATIVE_CHAIN_MAX_TOTAL_MB,
  DEFAULT_NATIVE_CHAIN_MEMORY_SESSIONS,
  DEFAULT_NATIVE_CHAIN_TTL_DAYS,
  DEFAULT_RESPONSES_CHAIN_MAX_MEMORY_MB,
  DEFAULT_RESPONSES_CHAIN_MAX_PINNED_CHAINS,
  DEFAULT_RESPONSES_CHAIN_MAX_TOTAL_MB,
  DEFAULT_RESPONSES_CHAIN_RETENTION_DAYS,
} from '../../src/config/defaults.js';
import { getConfigPath, loadConfig, saveConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import { responsesSurface } from '../../src/surfaces/responses.js';
import { migrateConfig, SCHEMA_VERSION, toDiskConfig, toRuntimeConfig } from '../../src/config/schema.js';
import { NATIVE_CHAIN_DEFAULTS, NativeChainStore } from '../../src/native-chain/store.js';
import { RespStore } from '../../src/session/resp-store.js';
import { currentYaml } from '../helpers/current-config.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-chain-state-cfg-'));
afterAll(() => {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
      return;
    } catch {
      /* Windows handle release retry */
    }
  }
});

function load(yaml: string): ReturnType<typeof loadConfig> {
  const p = path.join(sandbox, `c-${Math.random().toString(36).slice(2)}.yaml`);
  fs.writeFileSync(p, currentYaml(yaml), 'utf8');
  return loadConfig(p);
}

describe('ops.responsesChain and ops.nativeChain config (schemaVersion 21)', () => {
  it('defaults to 100-256+ concurrent-session gateway budgets and matches store constants', () => {
    const c = load('client:\n  port: 3999\n');
    expect(c.responsesChain).toEqual({
      retentionDays: 7,
      maxTotalMB: 4096,
      maxMemoryMB: 256,
      maxPinnedChains: 256,
    });
    expect(c.nativeChain).toEqual({
      ttlDays: 7,
      maxTotalMB: 4096,
      maxMemoryMB: 512,
      memorySessions: 512,
      maxDiskSessions: 4096,
      maxSessionMB: 64,
      maxScopeMB: 32,
      maxScopeNodes: 2048,
    });

    // Lockstep check: config defaults and bare store constructors share one source.
    expect(NATIVE_CHAIN_DEFAULTS.ttlMs).toBe(DEFAULT_NATIVE_CHAIN_TTL_DAYS * 86_400_000);
    expect(NATIVE_CHAIN_DEFAULTS.maxTotalBytes).toBe(DEFAULT_NATIVE_CHAIN_MAX_TOTAL_MB * 1024 * 1024);
    expect(NATIVE_CHAIN_DEFAULTS.maxMemoryBytes).toBe(DEFAULT_NATIVE_CHAIN_MAX_MEMORY_MB * 1024 * 1024);
    expect(NATIVE_CHAIN_DEFAULTS.memorySessions).toBe(DEFAULT_NATIVE_CHAIN_MEMORY_SESSIONS);
    expect(NATIVE_CHAIN_DEFAULTS.maxDiskSessions).toBe(DEFAULT_NATIVE_CHAIN_MAX_DISK_SESSIONS);
    expect(NATIVE_CHAIN_DEFAULTS.maxSessionBytes).toBe(DEFAULT_NATIVE_CHAIN_MAX_SESSION_MB * 1024 * 1024);
    expect(NATIVE_CHAIN_DEFAULTS.maxScopeBytes).toBe(DEFAULT_NATIVE_CHAIN_MAX_SCOPE_MB * 1024 * 1024);
    expect(NATIVE_CHAIN_DEFAULTS.maxScopeNodes).toBe(DEFAULT_NATIVE_CHAIN_MAX_SCOPE_NODES);

    const rs = new RespStore();
    rs.enablePersistence({ filePath: path.join(sandbox, 'lockstep-chain.jsonl') });
    const stats = rs.persistenceStats()!;
    expect(stats.maxTotalBytes).toBe(DEFAULT_RESPONSES_CHAIN_MAX_TOTAL_MB * 1024 * 1024);
    expect(stats.maxMemoryBytes).toBe(DEFAULT_RESPONSES_CHAIN_MAX_MEMORY_MB * 1024 * 1024);
    expect(stats.maxPinnedChains).toBe(DEFAULT_RESPONSES_CHAIN_MAX_PINNED_CHAINS);
    expect(DEFAULT_RESPONSES_CHAIN_RETENTION_DAYS).toBe(7);
  });

  it('round-trips both sections under ops.* through disk and runtime', () => {
    const responsesChain = { retentionDays: 14, maxTotalMB: 8192, maxMemoryMB: 512, maxPinnedChains: 384 };
    const nativeChain = {
      ttlDays: 14,
      maxTotalMB: 8192,
      maxMemoryMB: 1024,
      memorySessions: 1024,
      maxDiskSessions: 8192,
      maxSessionMB: 128,
      maxScopeMB: 64,
      maxScopeNodes: 4096,
    };
    const disk = toDiskConfig({ responsesChain, nativeChain }) as Record<string, unknown>;
    expect((disk.ops as Record<string, unknown>).responsesChain).toEqual(responsesChain);
    expect((disk.ops as Record<string, unknown>).nativeChain).toEqual(nativeChain);
    expect('responsesChain' in disk).toBe(false);
    expect('nativeChain' in disk).toBe(false);

    const back = toRuntimeConfig(disk as never) as Record<string, unknown>;
    expect(back.responsesChain).toEqual(responsesChain);
    expect(back.nativeChain).toEqual(nativeChain);
  });

  it('clamps non-positive numbers to 1 and falls back on non-numeric values', () => {
    const c = load(
      'ops:\n' +
      '  responsesChain:\n' +
      '    retentionDays: 0\n' +
      '    maxTotalMB: -100\n' +
      '    maxMemoryMB: "oops"\n' +
      '    maxPinnedChains: -1\n' +
      '  nativeChain:\n' +
      '    ttlDays: -3\n' +
      '    maxTotalMB: 0\n' +
      '    maxMemoryMB: -10\n' +
      '    memorySessions: 0\n' +
      '    maxDiskSessions: -5\n' +
      '    maxSessionMB: 0\n' +
      '    maxScopeMB: "nan"\n' +
      '    maxScopeNodes: 0\n',
    );
    expect(c.responsesChain).toEqual({
      retentionDays: 1,
      maxTotalMB: 1,
      maxMemoryMB: 256,
      maxPinnedChains: 1,
    });
    expect(c.nativeChain).toEqual({
      ttlDays: 1,
      maxTotalMB: 1,
      maxMemoryMB: 1,
      memorySessions: 1,
      maxDiskSessions: 1,
      maxSessionMB: 1,
      maxScopeMB: 32,
      maxScopeNodes: 1,
    });

    const storeRoot = path.join(sandbox, 'nc-opts');
    const nc = c.nativeChain!;
    const store = new NativeChainStore({
      rootDir: storeRoot,
      sweepIntervalMs: 0,
      ttlMs: nc.ttlDays! * 86_400_000,
      maxTotalBytes: nc.maxTotalMB! * 1024 * 1024,
      maxMemoryBytes: nc.maxMemoryMB! * 1024 * 1024,
      memorySessions: nc.memorySessions,
      maxDiskSessions: nc.maxDiskSessions,
      maxSessionBytes: nc.maxSessionMB! * 1024 * 1024,
      maxScopeBytes: nc.maxScopeMB! * 1024 * 1024,
      maxScopeNodes: nc.maxScopeNodes,
    });
    expect(store.stats().limits).toEqual({
      ttlMs: 86_400_000,
      maxTotalBytes: 1024 * 1024,
      maxMemoryBytes: 1024 * 1024,
      memorySessions: 1,
      maxDiskSessions: 1,
      maxSessionBytes: 1024 * 1024,
      maxScopeBytes: 32 * 1024 * 1024,
      maxScopeNodes: 1,
    });
  });

  it('migrates a v20 file to v21 via an identity transform without losing keys', () => {
    const r = migrateConfig({
      schemaVersion: 20,
      client: { port: 4000 },
      ops: { sessionSnapshots: { enabled: true, maxTotalMB: 1024 } },
    });
    expect(r.tooNew).toBe(false);
    expect(r.disk.schemaVersion).toBe(SCHEMA_VERSION);
    expect((r.disk as Record<string, unknown>).client).toEqual({ port: 4000 });
    expect((r.disk.ops as Record<string, unknown>).sessionSnapshots).toEqual({ enabled: true, maxTotalMB: 1024 });
    expect(migrateConfig(r.disk as unknown as Record<string, unknown>).disk).toEqual(r.disk);
  });

  it('sanitizes negative values at the saveConfig write boundary and hot-applies budgets + clear cascade over HTTP', async () => {
    // 1) Write-boundary sanitization: negative/zero inputs are clamped before hitting config.yaml.
    const cfgFile = getConfigPath();
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.writeFileSync(cfgFile, currentYaml('client:\n  port: 3999\n'), 'utf8');
    expect(saveConfig({
      responsesChain: { retentionDays: -3, maxTotalMB: 0, maxMemoryMB: -10, maxPinnedChains: 0 },
      nativeChain: { ttlDays: 0, maxTotalMB: -1, maxMemoryMB: 0, memorySessions: -5, maxDiskSessions: 0, maxSessionMB: -2, maxScopeMB: 0, maxScopeNodes: -8 },
    }).success).toBe(true);
    const reloaded = loadConfig(cfgFile);
    expect(reloaded.responsesChain).toEqual({ retentionDays: 1, maxTotalMB: 1, maxMemoryMB: 1, maxPinnedChains: 1 });
    expect(reloaded.nativeChain).toEqual({
      ttlDays: 1, maxTotalMB: 1, maxMemoryMB: 1, memorySessions: 1,
      maxDiskSessions: 1, maxSessionMB: 1, maxScopeMB: 1, maxScopeNodes: 1,
    });

    // 2) End-to-end admin hot-apply + clear cascade on a live server instance.
    const bootCfg = loadConfig(cfgFile);
    bootCfg.webAuth = { enabled: false };
    const { app } = createServer(bootCfg, true);
    await app.ready();
    try {
      const saveRes = await app.inject({
        method: 'POST',
        url: '/api/admin/config',
        payload: {
          responsesChain: { retentionDays: 9, maxTotalMB: 3072, maxMemoryMB: 192, maxPinnedChains: 128 },
          nativeChain: { ttlDays: 10, maxTotalMB: 2048, maxMemoryMB: 384, memorySessions: 300, maxDiskSessions: 2500, maxSessionMB: 48, maxScopeMB: 24, maxScopeNodes: 1500 },
        },
      });
      expect(saveRes.statusCode).toBe(200);

      const stateRes = await app.inject({ method: 'GET', url: '/api/admin/chain-state' });
      expect(stateRes.statusCode).toBe(200);
      const stateBody = stateRes.json();
      expect(stateBody.responsesChain.maxTotalBytes).toBe(3072 * 1024 * 1024);
      expect(stateBody.responsesChain.maxMemoryBytes).toBe(192 * 1024 * 1024);
      expect(stateBody.responsesChain.maxPinnedChains).toBe(128);
      expect(stateBody.nativeChain.limits).toMatchObject({
        ttlMs: 10 * 86_400_000,
        maxTotalBytes: 2048 * 1024 * 1024,
        maxMemoryBytes: 384 * 1024 * 1024,
        memorySessions: 300,
        maxDiskSessions: 2500,
        maxSessionBytes: 48 * 1024 * 1024,
        maxScopeBytes: 24 * 1024 * 1024,
        maxScopeNodes: 1500,
      });

      // Seed a Responses node, then verify POST /api/admin/sessions/clear wipes RespStore too.
      const parsed = responsesSurface.parse({ model: 'auto', input: 'seed-before-clear' });
      expect(parsed.error).toBeUndefined();
      const respId = (parsed.state as { respId: string }).respId;
      responsesSurface.afterResult!({
        response: { id: 'u1', createdAt: 1, model: 'm', status: 'completed', reason: 'stop', output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        tierUsed: 'lite', modelUsed: 'm', fallbackOccurred: false, latencyMs: 1, sessionId: 'sess-clear-e2e', requestId: 'req-1',
      }, parsed.state);

      expect(responsesSurface.parse({ model: 'auto', input: 'cont', previous_response_id: respId }).error).toBeUndefined();
      const clearRes = await app.inject({ method: 'POST', url: '/api/admin/sessions/clear' });
      expect(clearRes.statusCode).toBe(200);
      const afterClear = responsesSurface.parse({ model: 'auto', input: 'cont', previous_response_id: respId });
      expect(afterClear.error).toContain('Unknown previous_response_id');
    } finally {
      await app.close();
    }
  });
});
