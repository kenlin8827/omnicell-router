/**
 * The core-owned `local` provider (ADR-0044 §1–3, §7): ids are
 * `local/<name ?? installedId>` and carry more than one slash, the endpoint
 * resolves from the LIVE run rather than a config `baseUrl`, and a stopped run
 * is a 503 STATE that must never be recorded as an upstream failure.
 */
import '../helpers/sandbox-home.js';
import { describe, expect, test, beforeAll, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { modelsRoot, type InstalledModel } from '../../src/local/model-store.js';
import {
  LOCAL_BASE_SENTINEL,
  LOCAL_PROVIDER_ID,
  LocalDialProvider,
  LocalRunInactiveError,
  installedIdFromLocal,
  localBaseFor,
  localModelId,
  localModelRegistrations,
} from '../../src/local/local-provider.js';
import { setModelEnabled } from '../../src/local/model-store.js';
import { listLocalRuns, setLocalRunnerDepsForTests, startLocalRun, stopLocalRun } from '../../src/local/runner.js';
import { registerEngine, unregisterEngine, type EngineDef } from '../../src/local/engines.js';
import type { ModelRegistration } from '../../src/config/types.js';

const INSTALLED_ID = 'local-import/tiny-llama.gguf';
const REGISTRY_ID = `local/${INSTALLED_ID}`;
const NAMED_ID = 'local-import/named-llama.gguf';
const NAMED_NAME = 'my-llama';
const NAMED_REGISTRY_ID = `local/${NAMED_NAME}`;

/** Minimal registry record for the id helpers — only the fields they read. */
function recordOf(over: Partial<InstalledModel> & { id: string }): InstalledModel {
  return {
    repo: 'local-import',
    filename: over.id.split('/').pop() ?? over.id,
    filePath: path.join(modelsRoot(), over.filename ?? 'model.gguf'),
    size: 0,
    downloadedAt: 0,
    ...over,
  } as InstalledModel;
}

beforeAll(() => {
  const dir = modelsRoot();
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'tiny-llama.gguf');
  const namedFilePath = path.join(dir, 'named-llama.gguf');
  fs.writeFileSync(filePath, '');
  fs.writeFileSync(namedFilePath, '');
  fs.writeFileSync(path.join(dir, 'installed.json'), `${JSON.stringify({
    [INSTALLED_ID]: {
      id: INSTALLED_ID,
      repo: 'local-import',
      filename: 'tiny-llama.gguf',
      filePath,
      size: 0,
      downloadedAt: Date.now(),
    },
    [NAMED_ID]: {
      id: NAMED_ID,
      repo: 'local-import',
      filename: 'named-llama.gguf',
      filePath: namedFilePath,
      size: 0,
      downloadedAt: Date.now(),
      name: NAMED_NAME,
      launchDefaults: {
        'other-engine': { ctx: 16_384, ngl: -1, kvCacheQ8: true, autoRestart: false, headroom: false, extraArgs: [] },
        'llm-asm': { ctx: 32_768, ngl: -1, kvCacheQ8: true, autoRestart: true, headroom: true, extraArgs: [] },
      },
    },
  }, null, 2)}\n`);
});

describe('local model ids', () => {
  test('an unnamed record registers under its installed id, slashes and all', () => {
    expect(localModelId(recordOf({ id: INSTALLED_ID }))).toBe(REGISTRY_ID);
    expect(installedIdFromLocal(REGISTRY_ID)).toBe(INSTALLED_ID);
  });

  test('a named record registers under local/<name> and resolves back (ADR-0044 §7)', () => {
    expect(localModelId(recordOf({ id: NAMED_ID, name: NAMED_NAME }))).toBe(NAMED_REGISTRY_ID);
    // Reverse resolution prefers the operator name over the literal slice.
    expect(installedIdFromLocal(NAMED_REGISTRY_ID)).toBe(NAMED_ID);
  });

  test('a name that is only whitespace behaves as unnamed', () => {
    expect(localModelId(recordOf({ id: INSTALLED_ID, name: '   ' }))).toBe(REGISTRY_ID);
  });

  test('a foreign id is not a local id', () => {
    expect(installedIdFromLocal('openai/gpt-4o')).toBe(null);
  });
});

describe('localModelRegistrations', () => {
  test('every installed model is registered under the one local provider', () => {
    const models = localModelRegistrations();
    const row = models.find((m) => m.id === REGISTRY_ID);
    expect(row).toBeDefined();
    const registration = row as ModelRegistration;
    expect(registration.provider).toBe(LOCAL_PROVIDER_ID);
    expect(registration.upstreamModel).toBe('tiny-llama');
    // Membership is opt-in: a local model never auto-enters a tier pool.
    // The stamp lets a manual list claim the id; auto admission still excludes `local`.
    expect(registration.tier).toBeUndefined();
    expect(registration.autoTier).toBe(true);
    // Declared zero, not derived zero (ADR-0044 §2 / ADR-0035).
    expect(registration.pricing).toEqual({ input: 0, output: 0, cacheRead: 0 });
    expect(registration.wire).toBe('openai-chat');
    // No launch form on record → no invented window (budget default applies).
    expect(registration.contextWindow).toBeUndefined();
  });

  test('the served context comes from launchDefaults ctx (highest across engines)', () => {
    const row = localModelRegistrations().find((m) => m.id === NAMED_REGISTRY_ID);
    expect(row?.contextWindow).toBe(32_768);
  });

  test('a named record registers as local/<name> and serves under that name', () => {
    const models = localModelRegistrations();
    const row = models.find((m) => m.id === NAMED_REGISTRY_ID);
    expect(row).toBeDefined();
    expect(row?.provider).toBe(LOCAL_PROVIDER_ID);
    // The upstream alias is the operator name (ADR-0044 §7), not the file stem.
    expect(row?.upstreamModel).toBe(NAMED_NAME);
    // The named record never ALSO registers under its registry id.
    expect(models.find((m) => m.id === `local/${NAMED_ID}`)).toBeUndefined();
  });

  test('a DISABLED model registers NOTHING, and re-enabling restores it', () => {
    // Retire the gateway id while the file and the record stay put.
    const off = setModelEnabled(INSTALLED_ID, false);
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    expect(off.model.enabled).toBe(false);
    const models = localModelRegistrations();
    expect(models.find((m) => m.id === REGISTRY_ID)).toBeUndefined();
    // The other model is untouched by the neighbouring toggle.
    expect(models.find((m) => m.id === NAMED_REGISTRY_ID)).toBeDefined();
    // Re-enable: the registration comes back through the same path.
    const on = setModelEnabled(INSTALLED_ID, true);
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.model.enabled).toBeUndefined();
    expect(localModelRegistrations().find((m) => m.id === REGISTRY_ID)).toBeDefined();
  });
});

describe('LocalDialProvider', () => {
  const model = { id: REGISTRY_ID, provider: LOCAL_PROVIDER_ID } as ModelRegistration;

  test('a stopped run resolves to nothing — no sentinel is ever dialed', () => {
    expect(localBaseFor(INSTALLED_ID)).toBe(null);
    const provider = new LocalDialProvider();
    // Egress reporting must stay non-throwing for an unserved model.
    expect(provider.dialBaseFor(model)).toBeUndefined();
    expect(LOCAL_BASE_SENTINEL).toContain(':0/');
  });

  test('the stopped state is a 503 breaker-exempt error, not a connection fault', async () => {
    const provider = new LocalDialProvider();
    let caught: unknown;
    try {
      await provider.createCompletion({} as never, model);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LocalRunInactiveError);
    const err = caught as LocalRunInactiveError;
    expect(err.statusCode).toBe(503);
    expect(err.code).toBe('local_run_inactive');
    expect(err.breakerExempt).toBe(true);
    expect(err.message).toContain('/local-run');
  });

  test('a non-local id is a caller bug and says so', async () => {
    const provider = new LocalDialProvider();
    let caught: unknown;
    try {
      await provider.createCompletion({} as never, { id: 'openai/gpt-4o', provider: 'openai' } as ModelRegistration);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('not a local model id');
  });
  test('a resolved served id reaches the WIRE as upstreamModel, never the registered name', async () => {
    // The 2026-12-09 Magnitude 404: `translated()` rewrote only `request.model`,
    // but the executor names the wire model from `model.upstreamModel` — the
    // registration's static name — so the resolved served id was silently
    // discarded and an engine whose ids are its own vocabulary (the ADR-0049 §3
    // seam) kept answering `model_not_found`. The decorator must hand the inner
    // executor a registration whose `upstreamModel` IS the served id.
    const ENGINE_ID = 'seam-engine';
    const SERVED = 'local:served:hash123';
    registerEngine({
      id: ENGINE_ID,
      name: 'Seam Engine',
      repo: 'example/seam-engine',
      description: 'test double declaring the resolveModelId seam',
      binaryNames: ['seam-server'],
      targets: () => [],
      matchAssets: () => null,
      resolveRelease: async () => ({ tag: 'v0', assets: [] }),
      recommendTarget: () => 'cpu',
      runtime: {
        placement: 'engine',
        accepts: { ngl: false, kv: false, spec: false, vision: false },
        serves: () => ({ serves: true, family: true }),
        resolveCtx: () => 4096,
        spawnPlan: async (facts: { runId: string; binary: string; port: number; host: string }) => [
          {
            key: facts.runId,
            cmd: path.join(modelsRoot(), '..', 'engines', ENGINE_ID, 'seam-server.exe'),
            args: ['--port', String(facts.port)],
            env: {},
            ports: [facts.port],
          },
        ],
        resolveModelId: async () => SERVED,
        validateRequest: (request: { tools?: unknown[] }) => request.tools?.length ? { parameter: 'tools', reason: 'This test runtime cannot execute tools' } : null,
      },
    } as unknown as EngineDef);
    // The runner's probe deps: the spawned "engine" is alive and healthy, so
    // the readiness poll flips the run to ready without a real process.
    setLocalRunnerDepsForTests({
      spawnImpl: (() => ({ pid: 43210, on() {}, stdout: { on() {} }, stderr: { on() {} } })) as never,
      pidAliveImpl: () => true,
      processCommandLineImpl: () => 'seam-server --port 55601',
      healthProbe: async () => true,
      readyTimeoutMs: 60_000,
      pollIntervalMs: 5,
    });
    // Seed the install record the launch gate reads (`engines/installed.json`).
    const { getOcrHomeDir } = await import('../../src/cli/paths.js');
    const enginesDir = path.join(getOcrHomeDir(), 'engines');
    fs.mkdirSync(path.join(enginesDir, ENGINE_ID), { recursive: true });
    fs.writeFileSync(path.join(enginesDir, 'installed.json'), `${JSON.stringify({
      [`${ENGINE_ID}:cpu`]: {
        engine: ENGINE_ID,
        version: '0',
        target: 'cpu',
        installDir: path.join(enginesDir, ENGINE_ID),
        binaries: ['seam-server.exe'],
        installedAt: Date.now(),
      },
    }, null, 2)}\n`);
    fs.writeFileSync(path.join(enginesDir, ENGINE_ID, 'seam-server.exe'), '');

    const realFetch = globalThis.fetch;
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({ id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    let runId: string | undefined;
    try {
      const launch = await startLocalRun({ modelId: INSTALLED_ID, engine: ENGINE_ID });
      expect(launch.ok).toBe(true);
      if (!launch.ok) return;
      runId = launch.run.id;
      // The readiness poll (pollIntervalMs 5, healthProbe true) flips the row to
      // ready; await the real status, never a guessed delay.
      const deadline = Date.now() + 5_000;
      for (;;) {
        const row = (await listLocalRuns()).find((r) => r.id === runId);
        if (row?.status === 'ready') break;
        if (Date.now() > deadline) throw new Error('run never became ready');
        await new Promise<void>((r) => setImmediate(r)); // poll loop, not a fixed wait
      }
      const provider = new LocalDialProvider();
      const withTools = { model: REGISTRY_ID, stream: false, input: [], tools: [{ type: 'function', name: 'f', parameters: {} }] };
      await expect(provider.createCompletion(withTools as never, model)).rejects.toMatchObject({ statusCode: 400, code: 'tools' });
      await expect(provider.createStream(withTools as never, model)).rejects.toMatchObject({ statusCode: 400, code: 'tools' });
      expect(bodies).toHaveLength(0);
      await provider.createCompletion(
        {
          model: REGISTRY_ID,
          input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as never,
        { ...model, upstreamModel: 'tiny-llama' } as ModelRegistration,
      );
      expect(bodies.length).toBeGreaterThan(0);
      // THE assertion: the wire carries the SERVED id, never the registration's
      // static upstreamModel.
      expect(bodies[0].model).toBe(SERVED);
      expect(bodies[0].model).not.toBe('tiny-llama');
    } finally {
      globalThis.fetch = realFetch;
      setLocalRunnerDepsForTests(null);
      if (runId) stopLocalRun(runId);
      unregisterEngine(ENGINE_ID);
    }
  });
});

