/**
 * ADR-0045's promise, pinned: an engine is a DATA REGISTRATION, not a branch.
 *
 * The stub below is a full third engine — its own file extension, its own
 * placement authority, its own operator profile, its own argv — registered at
 * runtime with no edit to the runner, the routes or the console. If this test
 * ever needs to know the word "stub" anywhere outside this file, extensibility
 * has regressed to the pre-ADR-0045 state where every engine was a hardcoded
 * `=== 'strata'` in four modules.
 */
import '../helpers/sandbox-home.js';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import { zipSync, strToU8 } from 'fflate';
import { loadInstalledPlugins, pluginsRoot } from '../../src/plugins/host.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';
import {
  catalogModelGate,
  engineById,
  engineRuntimeInfo,
  engineSupportFor,
  registerEngine,
  unregisterEngine,
  writeInstalledEngines,
} from '../../src/local/engines.js';
import { modelsRoot } from '../../src/local/model-store.js';
// The strata engine is a PACKAGE now (ADR-0049 §2): its registry row exists
// only after the plugin boot installs it — the same seam a load performs.
import { loadStrataTestBoot, strataPluginAvailable } from '../helpers/strata-plugin.js';
import type { EngineLaunchTarget } from '../../src/local/engine-runtime.js';
import {
  DEFAULT_RUN_OPTIONS,
  setLocalRunnerDepsForTests,
  startLocalRun,
  stopLocalRun,
} from '../../src/local/runner.js';

const STUB_ID = 'stub-engine';
const STUB_BIN = 'stub-server';
const spawnCalls: { cmd: string; args: string[] }[] = [];
const alivePids = new Set<number>();
/** Rows the stub DECLARES as launchable without an install record — the shape
 *  engine's situation (`strata-hy4` beside `strata-engine`). Mutable so one case
 *  can put a machine in that state and restore it. */
let stubLaunchTargets: EngineLaunchTarget[] = [];

/** The third engine: serves `.stub` weight files, declares its own placement,
 *  and needs one operator-supplied directory. */
function registerStub(): void {
  registerEngine({
    id: STUB_ID,
    name: 'Stub Engine',
    repo: 'example/stub-engine',
    description: 'test double',
    binaryNames: [STUB_BIN],
    targets: (platform, arch) => [{ id: 'cpu', backend: 'cpu', label: 'CPU', requires: ['cpu'], approxBytes: 0 }],
    matchAssets: () => null,
    resolveRelease: async () => ({ tag: 'v0', assets: [] }),
    recommendTarget: () => 'cpu',
    runtime: {
      placement: 'engine',
      accepts: { ngl: false, threads: false, flashAttn: false, kv: false, reasoning: false, spec: false, vision: false },
      serves: ({ modelPath, profile }) => {
        if (!modelPath.endsWith('.stub')) return { serves: false, reason: 'stub only loads .stub files' };
        if (!profile) return { serves: false, needsSetup: true, family: true, reason: 'the stub engine needs its root directory' };
        return { serves: true, family: true };
      },
      resolveCtx: () => 4096,
      spawnPlan: async (facts) => [
        {
          key: facts.runId,
          cmd: facts.binary,
          args: ['--root', String((facts.profile as { root: string }).root), '--listen', String(facts.port), '--ctx', String(facts.ctx)],
          cwd: path.dirname(facts.binary),
          aux: false,
        },
      ],
      profile: {
        intro: 'localModels.strataProfileIntro',
        // One field per wire shape the contract allows: a path, an enum, a
        // toggle and an argv list. The console renders all four from this data
        // alone, which is what "the UI is an adapter too" means (ADR-0045).
        groups: [
          {
            id: 'core',
            label: 'localModels.strataSectionCore',
            fields: [
              { key: 'root', label: 'localModels.strataPack', kind: 'text', required: true },
              { key: 'mode', label: 'localModels.strataPack', kind: 'select', options: [{ value: 'fast', label: 'Fast' }, { value: 'exact', label: 'Exact' }] },
              { key: 'warmup', label: 'localModels.strataPack', kind: 'boolean' },
              { key: 'args', label: 'localModels.strataExtraArgs', kind: 'list' },
            ],
          },
        ],
        normalize: (raw) => {
          const root = (raw as { root?: unknown } | null)?.root;
          if (typeof root !== 'string' || !root.trim()) return { ok: false, code: 'profile-invalid', error: 'root is required' };
          return { ok: true, profile: { root: root.trim() } };
        },
        paths: (profile) => [(profile as { root: string }).root],
        describe: (profile, ctx) => ({ argv: [`--root ${(profile as { root: string }).root}`, `--ctx ${ctx}`], features: [] }),
      },
      // A catalog is optional adapter surface too: the engine declares the
      // models it officially offers, and the console grows a tab for it without
      // knowing which engine it is talking to.
      catalog: () => ({
        version: 'v0',
        families: [
          {
            id: 'stub-family',
            title: 'Stub Family',
            by: 'example',
            about: 'test double',
            // The layout is where a family declares how its weights become a
            // launch (`EngineCatalogFamily.layout`); a fixture that put
            // `arch` at the family root would only validate itself, since
            // test sources are outside the backend tsconfig.
            layout: { kind: 'gguf-inplace', arch: 'stubarch' },
            models: [
              {
                id: 'small',
                about: 'one shard',
                repo: 'example/stub-weights',
                revision: 'a'.repeat(40),
                files: [{ path: 'small-00001-of-00001.gguf', size: 1024, sha256: 'b'.repeat(64) }],
                downloadBytes: 1024,
                ramGb: 8,
              },
            ],
          },
        ],
      }),
      // Rows the engine starts without an install record (see the variable).
      launchTargets: () => stubLaunchTargets,
      // The parts this engine needs BESIDE its install record, declared with its
      // OWN ids. The catalog gate links whatever id this table returns, so a
      // third engine's refusal stays actionable with no core edit — nothing in
      // core spells `front-end` for anyone.
      assets: () => [
        { id: 'stub-runtime', kind: 'front-end' as const, label: 'test', name: 'stub-runtime.bin' },
        { id: 'stub-npu', kind: 'shape' as const, label: 'test', name: 'stub-npu', component: 'stub-npu' },
      ],
    },
  });
}

let modelId = '';
let stubInstallDir = '';

/** The engine's OWN install record (one target), restored after the case that
 *  takes it away to model a shape-only machine. */
function writeStubInstall(): void {
  writeInstalledEngines({
    [`${STUB_ID}:cpu`]: {
      engine: STUB_ID,
      version: 'v0',
      target: 'cpu',
      installDir: stubInstallDir,
      binaries: [path.join(stubInstallDir, 'stub-server.exe')],
      installedAt: Date.now(),
    },
  });
}

beforeAll(async () => {
  const strata = await loadStrataTestBoot();
  strata?.installStrataForTests();
  const dir = modelsRoot();
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'stub-weights.stub');
  fs.writeFileSync(filePath, 'not weights, but the gate only reads the extension');
  const root = path.join(getOcrHomeDir(), 'stub-root');
  fs.mkdirSync(root, { recursive: true });
  modelId = 'local-import/stub-weights.stub';
  fs.writeFileSync(path.join(dir, 'installed.json'), `${JSON.stringify({
    [modelId]: {
      id: modelId,
      repo: 'local-import',
      filename: 'stub-weights.stub',
      filePath,
      size: fs.statSync(filePath).size,
      downloadedAt: Date.now(),
      profiles: { [STUB_ID]: { root } },
    },
  }, null, 2)}\n`);

  const installDir = path.join(getOcrHomeDir(), 'engines', STUB_ID, 'v0-cpu');
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, 'stub-server.exe'), '');
  stubInstallDir = installDir;
  writeStubInstall();

  alivePids.add(43210);
  setLocalRunnerDepsForTests({
    spawnImpl: (cmd, args) => {
      spawnCalls.push({ cmd, args });
      return { pid: 43210, on() {}, stdout: { on() {} }, stderr: { on() {} } };
    },
    killTreeImpl: (pid) => alivePids.delete(pid),
    pidAliveImpl: (pid) => alivePids.has(pid),
    healthProbe: async () => true,
    readyTimeoutMs: 5_000,
  });

  registerStub();
});

afterAll(() => {
  setLocalRunnerDepsForTests(null);
  unregisterEngine(STUB_ID);
  void loadStrataTestBoot().then((strata) => strata?.uninstallStrataForTests());
});

describe('a runtime-registered engine', () => {
  test('participates in file gating with its own reason', () => {
    const support = engineSupportFor('model.stub', null, { [STUB_ID]: { root: '/x' } });
    expect(support.runnable).toContain(STUB_ID);
    // llama.cpp never claims a non-GGUF file: the verdict is per engine.
    expect(support.runnable).not.toContain('llamacpp');
    const gated = engineSupportFor('model.stub', null);
    expect(gated.engines[STUB_ID]?.needsSetup).toBe(true);
    expect(gated.engines[STUB_ID]?.reason).toContain('root directory');
  });

  test('exposes its profile schema and placement to the console', () => {
    const info = engineRuntimeInfo(engineById(STUB_ID)!);
    expect(info?.placement).toBe('engine');
    expect(info?.accepts.ngl).toBe(false);
    // Derived from the runtime, not declared: this stub maps ctx itself.
    expect(info?.ctxInput).toBe(true);
    const fields = info?.profile?.groups[0].fields ?? [];
    expect(fields.map((field) => field.kind)).toEqual(['text', 'select', 'boolean', 'list']);
    // The enum choices travel as data — the console does not know the values.
    expect(fields[1]?.options?.map((option) => option.value)).toEqual(['fast', 'exact']);
  });

  test('its own catalog reaches the console as data, pins included', () => {
    const info = engineRuntimeInfo(engineById(STUB_ID)!);
    expect(info?.catalog).toBe(true);
    const catalog = engineById(STUB_ID)!.runtime!.catalog?.();
    expect(catalog?.families[0].layout).toEqual({ kind: 'gguf-inplace', arch: 'stubarch' });
    const model = catalog?.families[0].models[0];
    expect(model?.revision).toHaveLength(40);
    expect(model?.files[0].sha256).toHaveLength(64);
    // An engine without a catalog shows no tab — llama.cpp offers its models
    // through the Hub market, not through a vendor family table.
    expect(engineRuntimeInfo(engineById('llamacpp')!)?.catalog).toBeUndefined();
  });

  test('an optional drafter is declared, never matched by engine id', () => {
    // Strata's DFlash2 row is rendered from this flag; the console must not
    // contain `engine.id === 'strata'` (ADR-0045 §5, registerEngine()).
    if (strataPluginAvailable()) expect(engineRuntimeInfo(engineById('strata')!)?.drafter).toBe(true);
    // An engine without one shows no row — llama.cpp drafts from `--spec-type`
    // and its own -md file, fetched by nobody.
    expect(engineRuntimeInfo(engineById('llamacpp')!)?.drafter).toBeUndefined();
    // A runtime-registered engine that does not declare one gets none either.
    expect(engineRuntimeInfo(engineById(STUB_ID)!)?.drafter).toBeUndefined();
  });

  test('the run page owns the draft select by DECLARATION, not by label', () => {
    // The profile drawer hides every field the engine marks `runPageOwned`, and
    // the run page's draft picker finds its select the same way. Matching a
    // label/key string instead would break the day an engine renames its field.
    for (const id of strataPluginAvailable() ? ['llamacpp', 'strata'] : ['llamacpp']) {
      const info = engineRuntimeInfo(engineById(id)!);
      const fields = (info?.profile?.groups ?? []).flatMap((group) => group.fields);
      const owned = fields.filter((field) => field.runPageOwned === true);
      expect(owned.length).toBeGreaterThan(0);
      // Exactly one run-page-owned SELECT: the draft choice.
      expect(owned.filter((field) => field.kind === 'select')).toHaveLength(1);
    }
    // A plain engine marks nothing, so its whole profile stays in the drawer.
    const stubFields = (engineRuntimeInfo(engineById(STUB_ID)!)?.profile?.groups ?? []).flatMap((g) => g.fields);
    expect(stubFields.some((field) => field.runPageOwned === true)).toBe(false);
  });

  test('its parts reach the catalog gate by the engine OWN asset ids', () => {
    // A family gated on a component and a launch that needs the front-end both
    // answer from the stub's `assets()` table. The gate links the id it finds
    // there (`stub-runtime`, `stub-npu`) — the word "front-end" appears nowhere
    // in core for this engine, which is what a fourth engine inherits free.
    const machine = { platform: 'win32', arch: 'x64', nvidia: false, cudaMajor: 0, amdRocm: false, vulkan: false };
    const assets = engineById(STUB_ID)!.runtime!.assets?.() ?? [];
    const component = catalogModelGate({}, { machine, component: 'stub-npu', assets });
    expect(component.ok).toBe(false);
    if (component.ok) return;
    expect(component.code).toBe('shape-engine-required');
    expect(component.part).toEqual({ asset: 'stub-npu', name: 'stub-npu', label: 'test' });
    const frontEnd = catalogModelGate({}, { machine, engineInstalled: true, assets });
    expect(frontEnd.ok).toBe(false);
    if (frontEnd.ok) return;
    expect(frontEnd.code).toBe('front-end-required');
    expect(frontEnd.part).toEqual({ asset: 'stub-runtime', name: 'stub-runtime.bin', label: 'test' });
  });

  test('version-tag listing is optional adapter surface, not a name check', () => {    // llama.cpp offers a nightly tag STREAM (the picker needs the list);
    // Strata has one stable channel (the picker shows that tag). Both are the
    // engine's own answer, so the route branches on the capability, not the id.
    expect(typeof engineById('llamacpp')?.listTags).toBe('function');
    if (strataPluginAvailable()) expect(engineById('strata')?.listTags).toBeUndefined();
  });

  test('launches through the runner with its own argv and declared ctx', async () => {
    const res = await startLocalRun({ modelId, engine: STUB_ID, options: { ...DEFAULT_RUN_OPTIONS } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.run.ctx).toBe(4096); // resolveCtx, not the layer planner
    expect(res.run.ngl).toBe(-1); // declared placement
    const call = spawnCalls[spawnCalls.length - 1];
    expect(call.cmd).toContain(STUB_BIN);
    expect(call.args[0]).toBe('--root');
    expect(call.args).toContain('--listen');
    stopLocalRun(res.run.id);
  });

  test('a DECLARED launch row stands in for a missing install record', async () => {
    // Strata's shape engines are compiled per model geometry and unpacked
    // beside the general engine, so the gateway holds no install record for
    // them. Without this hook a shape-only machine reads "not installed" after
    // a successful, checksum-verified install (ADR-0045 §7).
    writeInstalledEngines({});
    stubLaunchTargets = [{
      target: 'cpu',
      version: 'v0',
      installDir: stubInstallDir,
      binaries: [path.join(stubInstallDir, 'stub-server.exe')],
      installedAt: Date.now(),
      component: 'stub-shape',
    }];
    try {
      // An explicit target picks among the declared rows; no target takes the
      // first, exactly like the install path.
      const picked = await startLocalRun({ modelId, engine: STUB_ID, target: 'cpu' });
      expect(picked.ok).toBe(true);
      if (picked.ok) {
        expect(picked.run.target).toBe('cpu');
        expect(picked.run.binary).toContain(STUB_BIN);
        stopLocalRun(picked.run.id);
      }
      const fallback = await startLocalRun({ modelId, engine: STUB_ID, options: { ...DEFAULT_RUN_OPTIONS } });
      expect(fallback.ok).toBe(true);
      if (fallback.ok) stopLocalRun(fallback.run.id);

      // No record AND no declared row is still a refusal — the hook is not a
      // blanket "launch anyway".
      stubLaunchTargets = [];
      const refused = await startLocalRun({ modelId, engine: STUB_ID });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.code).toBe('engine-not-installed');
    } finally {
      stubLaunchTargets = [];
      writeStubInstall();
    }
  });

  test('a plugin-registered engine survives the plugin-load commit sweep', async () => {
    // The commit sweep unregisters ONLY engines this load no longer declares.
    // It once keyed off the model-service provider registry instead, so an
    // engine part (no provider half) was unregistered the moment its own load
    // committed — the console's card vanished with the plugin row still green.
    const manifest = { id: 'stub-engine', name: 'Stub', version: '1.0.0', apiVersion: SUPPORTED_PLUGIN_API, type: 'local-engine' };
    const zip = zipSync({
      'plugin.json': strToU8(JSON.stringify(manifest)),
      'index.js': strToU8('export function createPlugin() { return { engine: null }; }'),
    });
    fs.mkdirSync(pluginsRoot(), { recursive: true });
    fs.writeFileSync(path.join(pluginsRoot(), 'stub-engine.zip'), zip);
    try {
      // A packaged engine part whose createPlugin returns no engine is a LOAD
      // failure, not a registry state: the row refuses, the core stub stays.
      await loadInstalledPlugins();
      expect(engineById(STUB_ID)).not.toBeNull();
    } finally {
      fs.rmSync(path.join(pluginsRoot(), 'stub-engine.zip'), { force: true });
      fs.rmSync(path.join(pluginsRoot(), 'unpacked', 'stub-engine'), { recursive: true, force: true });
      await loadInstalledPlugins();
    }
  });
});
