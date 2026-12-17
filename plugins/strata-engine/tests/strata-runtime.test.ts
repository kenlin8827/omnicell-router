/**
 * The Strata runtime's launch contract (ADR-0045 §7–§8).
 *
 * Two field facts this file pins:
 *
 *  1. `strata.exe` is a stdin worker that exits 2 on any unknown flag (`--port`
 *     included), so the spawned process is the vendor front-end (`serve/server.py`).
 *  2. The front-end reads a run config whose contents ARE the engine command
 *     line. That config is GENERATED here. The front-end and the data
 *     directory live under the gateway home (`<ocrHome>/engines/strata/runtime` and
 *     `strata/data`, ADR-0045 §13) — a checkout beside the model file is not
 *     an install. The exe is the one this gateway installed.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  STRATA_RUNTIME,
  buildStrataConfig,
  normalizeStrataProfile,
  projectorChoicesForModel,
  resolveStrataLayout,
  resourcePlan,
  setStrataCatalogForTests,
  strataConfigPath,
  strataEngineArgs,
  strataPackTarget,
  strataRuntimeDir,
} from '../src/index.js';
import type { EngineCatalog } from '../../../backend/src/local/engine-runtime.js';
import { getOcrHomeDir } from '../../../backend/src/cli/paths.js';
import { installStrataForTests, uninstallStrataForTests } from '../test-boot.js';
import { shapeComponentsEnv } from '../src/components.js';
import { makeStrataWorkspace, type StrataFixture } from './strata-fixture.js';

const fixtures: StrataFixture[] = [];
const extraRoots: string[] = [];
let home = '';

// Generated configs land under the gateway home; keep them out of the real one.
// The PREVIOUS value is restored, not deleted: under the isolated runner that
// value is the per-file sandbox, and deleting it would send every later file in
// the same process to the operator's real `~/.omnicell-router`.
const previousHome = process.env.OCR_HOME;
beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-home-'));
  process.env.OCR_HOME = home;
  installStrataForTests();
});

afterAll(() => {
  uninstallStrataForTests();
  if (previousHome === undefined) delete process.env.OCR_HOME;
  else process.env.OCR_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function workspace(options?: { modelDir?: string; fileName?: string; withPack?: boolean }): StrataFixture {
  const fixture = makeStrataWorkspace(options);
  fixtures.push(fixture);
  // The fixture model is a READY-MADE pack row. Without a pinned family the
  // policy gate would refuse it before any layout could resolve, so the
  // fixture registers the family a local install of one would have.
  setStrataCatalogForTests(readyCatalogFor(fixture.modelPath));
  return fixture;
}

/** A ready-pack family pinning the fixture's own anchor: the roles a local
 *  install of a dedicated-pack family carries. */
function readyCatalogFor(modelPath: string): EngineCatalog {
  const fileName = path.basename(modelPath);
  const files = [
    { path: fileName, size: 1, sha256: 'a'.repeat(64), role: 'dense' },
    { path: 'ple-fp8.gguf', size: 1, sha256: 'a'.repeat(64), role: 'ple' },
    { path: 'pack/index.txt', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: 'pack/dense.bin', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: 'pack/native_experts.txt', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: 'pack/tokenizer/tokenizer.json', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
  ];
  return {
    families: [
      {
        id: 'fixture-ready',
        title: 'Fixture ready pack',
        by: 'vendor',
        about: '',
        layout: { kind: 'ready-pack', roles: ['pack', 'dense', 'ple'] },
        models: [
          {
            id: 'fixture',
            about: '',
            repo: 'vendor/fixture',
            revision: 'a'.repeat(40),
            files,
            downloadBytes: files.length,
          },
        ],
      },
    ],
  };
}

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fs.rmSync(fixture.root, { recursive: true, force: true });
  for (const dir of extraRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  setStrataCatalogForTests(undefined);
});

describe('strata profile', () => {
  test('is optional: an empty record is valid, and unknown keys are dropped', () => {
    const empty = normalizeStrataProfile(undefined);
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.profile).toEqual({});

    // A record an older build wrote (`root`/`workspace`/`config`/`pack`) still
    // loads: the installation facts are simply DROPPED — engine setup owns them
    // since §10 — `config` was already ignored, and `pack` is no longer a field
    // at all (§11: a tie is refused, never overridden). Failing here would
    // strand an existing model.
    const legacy = normalizeStrataProfile({ root: ' D:\\Strata\\Strata-main ', workspace: 'W', config: 'C', pack: 'P', bogus: 1 });
    expect(legacy.ok).toBe(true);
    if (legacy.ok) expect(legacy.profile).toEqual({});

    const full = normalizeStrataProfile({ kv: 'q4_0', maxContext: 8192, parallel: 4, extra: 'x' });
    expect(full.ok).toBe(true);
    if (full.ok) expect(full.profile).toEqual({ kv: 'q4_0', maxContext: 8192, parallel: 4 });
    // The old spec switch stored off on `mtp`. It folds into `drafting` so a
    // later auto (no drafting key) is not pinned off forever.
    const legacyOff = normalizeStrataProfile({ mtp: 'off' });
    if (legacyOff.ok) expect(legacyOff.profile).toEqual({ drafting: 'off' });
    const named = normalizeStrataProfile({ drafting: 'dflash2', mtp: 'off' });
    if (named.ok) expect(named.profile).toEqual({ drafting: 'dflash2' });
    const dropped = normalizeStrataProfile({ drafting: 'llama' });
    if (dropped.ok) expect(dropped.profile.drafting).toBeUndefined();
    // An unknown kv value is dropped rather than passed to the engine as a flag.
    const badKv = normalizeStrataProfile({ kv: 'q2' });
    if (badKv.ok) expect(badKv.profile.kv).toBeUndefined();
    // Out-of-domain parallel counts are dropped: 1 is the default spelled
    // weirdly, 9+ is beyond the engine's batch window, a fraction is neither.
    for (const n of [1, 9, 2.5, 'two']) {
      const bad = normalizeStrataProfile({ parallel: n });
      if (bad.ok) expect(bad.profile.parallel).toBeUndefined();
    }
  });
});

describe('layout discovery', () => {
  test('finds the front-end, the pack, the draft head and the projector under the gateway home', () => {
    const ws = workspace();
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const { layout } = resolved;
    expect(layout.workspace).toBe(ws.workspace);
    expect(layout.entry).toBe(ws.entry);
    expect(layout.python).toBe(ws.python);
    expect(layout.dataRoot).toBe(ws.dataRoot);
    expect(layout.pack).toBe(ws.pack);
    expect(layout.tokenizer).toBe(path.join(ws.pack, 'tokenizer'));
    expect(layout.mtp).toBe(ws.mtp);
    expect(layout.mmproj).toBe(ws.mmproj);
    expect(layout.expertProfile).toBe(ws.expertProfile);
    expect(layout.modelName).toBe('abl-iq2_xs');
  });

  test('a serving verdict declares the capability tags its layout carries', () => {
    const ws = workspace();
    const meta = { ok: true as const, arch: 'qwen3moe', experts: 128 };
    const served = STRATA_RUNTIME.serves({ modelPath: ws.modelPath, meta: meta as never });
    expect(served.serves).toBe(true);
    expect(served.capabilities).toEqual(['vision']);

    // The operator's `off` sentinel detaches the projector, so the tag goes
    // with it: a chip is a fact about THIS launch, not about the family.
    const textOnly = STRATA_RUNTIME.serves({ modelPath: ws.modelPath, meta: meta as never, profile: { mmproj: 'off' } });
    expect(textOnly.serves).toBe(true);
    expect(textOnly.capabilities).toBeUndefined();
  });

  test('a workspace that is not on disk is reported by artefact, not by asking for a directory', () => {
    // The model IS in a dedicated family; only the front-end is gone. That gap
    // is a part the engines page installs, so the refusal is CODED: the
    // console translates it and links to that part's row instead of rendering
    // the English prose verbatim.
    const ws = workspace();
    fs.rmSync(ws.workspace, { recursive: true, force: true });
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.missing.join(' ')).toContain(strataRuntimeDir());
    expect(resolved.reason).toContain('front-end runtime');
    expect(resolved.reason).toContain('Inference Engines');
    expect(resolved.code).toBe('front-end-required');
  });

  test('a file no dedicated family pins is refused by name, with the console code', () => {
    // The retired generic GGUF routes would have read this file as it is (or
    // packed it) — `gguf-inplace` is what kept Ornith's 18.66 GiB of experts
    // in host RAM and tripped the ADR-0055 floor. This engine now serves its
    // dedicated packs only, and the refusal says where the file DOES run.
    const orphan = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-generic-'));
    extraRoots.push(orphan);
    const modelPath = path.join(orphan, 'Ornith-1.5-35B-A3B-Q4_K_M.gguf');
    fs.writeFileSync(modelPath, '');
    const resolved = resolveStrataLayout({ modelPath });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.code).toBe('dedicated-pack-required');
    expect(resolved.reason).toContain('PolyStrata');
    // Nothing the gateway can build, and nothing to install on the engines
    // page: the fix is a different engine, not a part.
    expect(resolved.buildable).toBeUndefined();
    expect(resolved.part).toBeUndefined();
  });

  test('a pack without the completion marker is not a pack', () => {
    // The packer publishes native_experts.txt LAST; a folder with weights but
    // no marker is a half-written pack (an interrupted install) and must never
    // match — the engine would load a truncated weight set.
    const ws = workspace();
    fs.rmSync(path.join(ws.pack, 'native_experts.txt'));
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.missing.join(' ')).toContain('native_experts.txt');
    // A ready-made pack is INSTALLED, never built by the gateway.
    expect(resolved.buildable).toBeUndefined();
  });

  test('a model file anywhere uses the gateway runtime (ADR-0045 §13)', () => {
    workspace();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-outside-'));
    extraRoots.push(outside);
    const repo = path.join(outside, 'moe-model');
    const outsideModel = path.join(repo, 'moe.gguf');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(outsideModel, '');
    // A ready pack's role files travel WITH the model's repo tree...
    for (const rel of ['ple-fp8.gguf', 'pack/index.txt', 'pack/dense.bin', 'pack/native_experts.txt']) {
      const file = path.join(repo, ...rel.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
    }
    setStrataCatalogForTests(readyCatalogFor(outsideModel));
    const resolved = resolveStrataLayout({ modelPath: outsideModel, profile: { drafting: 'off' } });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    // ...while the front-end and the data dir still come from the gateway home.
    expect(resolved.layout.workspace).toBe(strataRuntimeDir());
    expect(resolved.layout.pack).toBe(path.join(repo, 'pack'));
  });

  test('a setup pin to a real front-end overrides the gateway runtime', async () => {
    const ws = workspace();
    const pin = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-pin-'));
    extraRoots.push(pin);
    const pinWs = path.join(pin, 'runtime');
    const entry = path.join(pinWs, 'serve', 'server.py');
    const python = process.platform === 'win32'
      ? path.join(pinWs, '.venv', 'Scripts', 'python.exe')
      : path.join(pinWs, '.venv', 'bin', 'python3');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '');
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, '');
    const settingsFile = path.join(getOcrHomeDir(), 'local-settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ engineSetup: { strata: { workspace: pinWs } } }), 'utf8');
    try {
      const steps = await STRATA_RUNTIME.spawnPlan!(
        {
          runId: 'pin-1',
          modelPath: ws.modelPath,
          profile: undefined,
          port: 8000,
          host: '127.0.0.1',
          ctx: 4096,
          ngl: -1,
          options: { kvCacheQ8: true, extraArgs: [] },
          backend: 'cuda',
          target: 'cuda13',
          binary: 'strata.exe',
        } as never,
        { allocatePort: async () => 8001 } as never,
      );
      expect(Array.isArray(steps)).toBe(true);
      if (!Array.isArray(steps)) return;
      expect(steps[0].cwd).toBe(pinWs);
      expect(steps[0].cmd).toBe(python);
    } finally {
      fs.rmSync(settingsFile, { force: true });
    }
  });
});

describe('projector discovery', () => {
  test('a shape pack offers only its pinned vision role, never a stray mmproj', () => {
    const PACK = 'Qwen4-35B-A3B-Compact.strata';
    const PLE = 'Qwen4-35B-A3B-PLE-Q4.gguf';
    const VIS = 'Qwen4-35B-A3B-Vision.strata';
    const ws = workspace({ modelDir: 'shape-vision', fileName: PACK, withPack: false });
    const dir = path.dirname(ws.modelPath);
    fs.writeFileSync(path.join(dir, PLE), '');
    fs.writeFileSync(path.join(dir, VIS), '');
    // A GGUF projector beside a shape pack is unreadable by that layout.
    fs.writeFileSync(path.join(dir, 'mmproj-decoy.gguf'), '');
    setStrataCatalogForTests({
      families: [{
        id: 'q4lite',
        title: 'Shape family',
        by: 'vendor',
        about: '',
        layout: { kind: 'shape-pack', roles: ['pack', 'ple', 'vision'], component: 'strata-q4-lite' },
        models: [{
          id: 'compact',
          about: '',
          repo: 'vendor/shape-family',
          files: [
            { path: PACK, size: 1, sha256: 'e'.repeat(64), role: 'pack' },
            { path: PLE, size: 1, sha256: 'e'.repeat(64), role: 'ple' },
            { path: VIS, size: 1, sha256: 'e'.repeat(64), role: 'vision' },
          ],
          downloadBytes: 3,
        }],
      }],
    } as never);

    const choices = projectorChoicesForModel({ modelPath: ws.modelPath });
    expect(choices).toEqual([{ filePath: path.resolve(path.join(dir, VIS)), source: 'catalog' }]);
    expect(STRATA_RUNTIME.projectorChoices?.({ filePath: ws.modelPath, meta: null, companions: [] })).toEqual(choices);
  });

  test('a ready pack offers its companions, the catalog pin and the on-disk scan', () => {
    const MODEL = 'Qwen3.8-Flash-Next-GSQ-RCO-IQ2_XS-00001-of-00002.gguf';
    const MM = 'mmproj-Qwen3.8-Flash-Next-BF16.gguf';
    const ws = workspace({ modelDir: 'qwen-iq2', fileName: MODEL });
    const companion = path.join(ws.dataRoot, 'shared', 'mmproj-extra.gguf');
    fs.mkdirSync(path.dirname(companion), { recursive: true });
    fs.writeFileSync(companion, '');
    // The catalog's own pin lives in the repo tree, joined to the anchor's dir.
    const pinned = path.join(path.dirname(ws.modelPath), MM);
    fs.writeFileSync(pinned, '');
    const catalog = readyCatalogFor(ws.modelPath);
    catalog.families[0].models[0].mmproj = { path: MM, size: 1, sha256: 'a'.repeat(64) };
    setStrataCatalogForTests(catalog);

    const rows = projectorChoicesForModel({ modelPath: ws.modelPath, companions: [companion] });
    expect(rows[0]).toEqual({ filePath: companion, source: 'model' });
    expect(rows[1]).toEqual({ filePath: pinned, source: 'catalog' });
    // The fixture's `data/models/mmproj-*.gguf` is seen by the generic scan.
    expect(rows).toContainEqual({ filePath: ws.mmproj, source: 'scan' });
  });

  test('a file outside every Strata family is never offered a projector', () => {
    const ws = workspace({ modelDir: 'stray', fileName: 'not-a-strata-model.gguf', withPack: false });
    // The fixture registered its own family; the real question is a file NO
    // family pins, so the table is emptied for this call.
    setStrataCatalogForTests(null);
    expect(projectorChoicesForModel({ modelPath: ws.modelPath })).toEqual([]);
  });
});

describe('draft sidecar discovery', () => {
  const PACK = 'Qwen4-35B-A3B-Compact.strata';
  const PLE = 'Qwen4-35B-A3B-PLE-Q4.gguf';
  const MTP = 'Qwen4-35B-A3B-MTP.strata';

  function shapeFamilyWorkspace(): { modelPath: string; dir: string } {
    const ws = workspace({ modelDir: 'shape-draft', fileName: PACK, withPack: false });
    const dir = path.dirname(ws.modelPath);
    fs.writeFileSync(path.join(dir, PLE), '');
    setStrataCatalogForTests({
      families: [{
        id: 'q4lite',
        title: 'Shape family',
        by: 'vendor',
        about: '',
        layout: { kind: 'shape-pack', roles: ['pack', 'ple', 'mtp'], component: 'strata-q4-lite', flags: { model: '--native', mtp: '--mtp', spec: '--spec' } },
        models: [{
          id: 'compact',
          about: '',
          repo: 'vendor/shape-family',
          files: [
            { path: PACK, size: 1, sha256: 'e'.repeat(64), role: 'pack' },
            { path: PLE, size: 1, sha256: 'e'.repeat(64), role: 'ple' },
            { path: MTP, size: 1, sha256: 'e'.repeat(64), role: 'mtp' },
          ],
          downloadBytes: 3,
        }],
      }],
    } as never);
    return { modelPath: ws.modelPath, dir };
  }

  test('a shape pack answers its pinned MTP sidecar, present or missing', () => {
    const { modelPath, dir } = shapeFamilyWorkspace();
    const expected = path.join(dir, MTP);
    // Missing on disk: the row is still ANSWERED (the store marks it
    // unavailable), so the run form shows "MTP — missing file" instead of
    // silently offering no drafter at all.
    expect(STRATA_RUNTIME.draftChoices?.({ filePath: modelPath, meta: null })).toEqual([
      { value: 'mtp', label: 'MTP', source: 'artifact', filePath: expected },
    ]);
    fs.writeFileSync(expected, '');
    expect(STRATA_RUNTIME.draftChoices?.({ filePath: modelPath, meta: null })).toEqual([
      { value: 'mtp', label: 'MTP', source: 'artifact', filePath: expected },
    ]);
  });

  test('a family that pins no sidecar answers nothing', () => {
    const ws = workspace({ modelDir: 'shape-nodraft', fileName: PACK, withPack: false });
    const dir = path.dirname(ws.modelPath);
    fs.writeFileSync(path.join(dir, PLE), '');
    setStrataCatalogForTests({
      families: [{
        id: 'q4lite',
        title: 'Shape family',
        by: 'vendor',
        about: '',
        layout: { kind: 'shape-pack', roles: ['pack', 'ple'], component: 'strata-q4-lite' },
        models: [{
          id: 'compact',
          about: '',
          repo: 'vendor/shape-nodraft',
          files: [
            { path: PACK, size: 1, sha256: 'e'.repeat(64), role: 'pack' },
            { path: PLE, size: 1, sha256: 'e'.repeat(64), role: 'ple' },
          ],
          downloadBytes: 2,
        }],
      }],
    } as never);
    expect(STRATA_RUNTIME.draftChoices?.({ filePath: ws.modelPath, meta: null })).toEqual([]);
  });

  test('a file outside every family answers nothing', () => {
    const ws = workspace({ modelDir: 'stray-draft', fileName: 'not-a-strata-model.gguf', withPack: false });
    setStrataCatalogForTests(null);
    expect(STRATA_RUNTIME.draftChoices?.({ filePath: ws.modelPath, meta: null })).toEqual([]);
  });
});

describe('setup card paths (ADR-0045 §13)', () => {
  test('shows the gateway directories even when the files are not there yet', () => {
    fs.rmSync(path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime'), { recursive: true, force: true });
    const resolved = STRATA_RUNTIME.setup?.resolve?.({});
    const workspaceDir = strataRuntimeDir();
    expect(resolved?.workspace).toBe(workspaceDir);
    expect(resolved?.dataRoot).toBe(path.join(getOcrHomeDir(), 'engines', 'strata', 'data'));
    const pythonName = process.platform === 'win32' ? path.join('python', 'python.exe') : path.join('python', 'bin', 'python3');
    expect(resolved?.python).toBe(path.join(workspaceDir, pythonName));
  });

  test('a shipped interpreter replaces the not-yet-installed path', () => {
    const ws = workspace();
    const resolved = STRATA_RUNTIME.setup?.resolve?.({});
    expect(resolved?.python).toBe(ws.python);
  });

  test('never echoes a stored override back as the shown default', () => {
    const ws = workspace();
    const settingsFile = path.join(getOcrHomeDir(), 'local-settings.json');
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ engineSetup: { strata: { workspace: path.join(ws.root, 'stale-pin') } } }), 'utf8');
    try {
      const resolved = STRATA_RUNTIME.setup?.resolve?.({});
      expect(resolved?.workspace).toBe(strataRuntimeDir());
    } finally {
      fs.rmSync(settingsFile, { force: true });
    }
  });
});

describe('the generated config', () => {
  test('carries the engine command line: pack, dense anchor, PLE, expert profile, draft, ctx, kv', () => {
    const ws = workspace();
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    if (!resolved.ok) throw new Error(resolved.reason);
    const args = strataEngineArgs({ layout: resolved.layout, modelPath: ws.modelPath, ctx: 32768, kv: 'int8' });
    expect(args.slice(0, 6)).toEqual(['--pack', ws.pack, '--native', ws.modelPath, '--native-dense-gguf', ws.modelPath]);
    expect(args[args.indexOf('--ple-gguf') + 1]).toBe(path.join(path.dirname(ws.modelPath), 'ple-fp8.gguf'));
    expect(args[args.indexOf('--expert-profile') + 1]).toBe(ws.expertProfile);
    expect(args[args.indexOf('--expert-cache') + 1]).toBe('auto');
    expect(args[args.indexOf('--spec') + 1]).toBe('4');
    expect(args[args.indexOf('--mtp') + 1]).toBe(ws.mtp);
    expect(args[args.indexOf('--max-context') + 1]).toBe('32768');
    expect(args[args.indexOf('--kv') + 1]).toBe('int8');
    // A shared knob the front-end does not take is never invented.
    expect(args).not.toContain('-ngl');
    expect(args).not.toContain('--port');
  });

  test('naming DFlash2 does not attach the MTP folder', () => {
    const ws = workspace();
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'dflash2' } });
    if (!resolved.ok) throw new Error(resolved.reason);
    expect(resolved.layout.mtp).toBeUndefined();
    const asked = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'mtp' } });
    if (!asked.ok) throw new Error(asked.reason);
    expect(asked.layout.mtp).toBe(ws.mtp);
  });

  test('a native pack still gets --spec when the MTP runtime is off', () => {
    const ws = workspace();
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: { mtp: 'off' } });
    if (!resolved.ok) throw new Error(resolved.reason);
    const args = strataEngineArgs({ layout: resolved.layout, modelPath: ws.modelPath, ctx: 32768, kv: 'int8' });
    expect(args[args.indexOf('--spec') + 1]).toBe('4');
    expect(args).not.toContain('--mtp');
    expect(args[args.indexOf('--prefill') + 1]).toBe('auto');
    expect(args[args.indexOf('--native') + 1]).toBe(ws.modelPath);
  });

  test('a pack that is not a native IQ pack does not get a fixed spec window', () => {
    const ws = workspace();
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: { mtp: 'off' } });
    if (!resolved.ok) throw new Error(resolved.reason);
    const plain = path.join(ws.dataRoot, 'packs', 'plain');
    fs.mkdirSync(plain, { recursive: true });
    fs.writeFileSync(path.join(plain, 'experts.bin'), '');
    const args = strataEngineArgs({
      layout: { ...resolved.layout, pack: plain, mtp: undefined },
      modelPath: ws.modelPath,
      ctx: 32768,
      kv: 'int8',
    });
    expect(args).not.toContain('--spec');
    expect(args).not.toContain('--mtp');
  });

  test('a projector downloaded beside the model’s repo folder is found', () => {
    // A catalog download writes `<modelsRoot>/<owner>/<repo>/<file>`, so the
    // projector the same install fetched sits in a SIBLING folder of the model
    // — never in the model's own directory. The scan must reach it, or every
    // catalog install silently launches text-only.
    const ws = workspace();
    const modelsRoot = path.join(home, 'models');
    const fetched = path.join(modelsRoot, 'ISTA-DASLab', 'Qwen3.8-Flash-Next-GSQ-RCO-GGUF', 'mmproj-Qwen3.8-Flash-Next-BF16.gguf');
    fs.mkdirSync(path.dirname(fetched), { recursive: true });
    fs.writeFileSync(fetched, '');
    // The fixture's own projector would win the tie (it sits beside the model),
    // so remove it: this pins the widened scan, not the old answer.
    fs.rmSync(ws.mmproj, { force: true });
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.layout.mmproj).toBe(fetched);
  });

  test('names the installed engine binary and the projector, and drops vision without one', () => {
    const ws = workspace();
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    if (!resolved.ok) throw new Error(resolved.reason);
    const visionExe = path.join(path.dirname(ws.workspace), 'engine', 'strata-vision.exe');
    fs.mkdirSync(path.dirname(visionExe), { recursive: true });
    fs.writeFileSync(visionExe, '');
    const withVision = resolveStrataLayout({ modelPath: ws.modelPath, binary: path.join(path.dirname(visionExe), 'strata.exe') });
    if (!withVision.ok) throw new Error(withVision.reason);

    const config = buildStrataConfig({
      layout: withVision.layout,
      modelPath: ws.modelPath,
      engineExe: path.join(path.dirname(visionExe), 'strata.exe'),
      ctx: 16384,
      kv: 'fp16',
    });
    expect(config.exe).toContain('strata.exe');
    expect(config.cwd).toBe(ws.workspace);
    expect(config.model_name).toBe('abl-iq2_xs');
    expect(config.drafting).toBe('auto');
    expect(config.mtp).toBeUndefined();
    const forced = buildStrataConfig({
      layout: withVision.layout,
      modelPath: ws.modelPath,
      engineExe: 'strata.exe',
      ctx: 4096,
      kv: 'int8',
      drafting: 'dflash2',
    });
    expect(forced.drafting).toBe('dflash2');
    expect(forced.mtp).toBeUndefined();
    const off = buildStrataConfig({
      layout: withVision.layout,
      modelPath: ws.modelPath,
      engineExe: 'strata.exe',
      ctx: 4096,
      kv: 'int8',
      drafting: 'off',
    });
    expect(off.drafting).toBe('off');
    expect(off.mtp).toBe(false);
    expect(config.backend).toBeUndefined();
    expect(buildStrataConfig({
      layout: withVision.layout,
      modelPath: ws.modelPath,
      engineExe: 'strata.exe',
      ctx: 4096,
      kv: 'int8',
      engineBackend: 'rocm',
    }).backend).toBe('hip');
    expect(buildStrataConfig({
      layout: withVision.layout,
      modelPath: ws.modelPath,
      engineExe: 'strata.exe',
      ctx: 4096,
      kv: 'int8',
      engineBackend: 'cuda',
    }).backend).toBe('cuda');
    expect(config.tokenizer).toBe(path.join(ws.pack, 'tokenizer'));
    expect(config.vision).toEqual({ exe: visionExe, mmproj: ws.mmproj, model: ws.modelPath });

    const textOnly = buildStrataConfig({
      layout: { ...withVision.layout, visionExe: undefined, mmproj: undefined },
      modelPath: ws.modelPath,
      engineExe: 'strata.exe',
      ctx: 16384,
      kv: 'fp16',
    });
    expect(textOnly.vision).toBeUndefined();
  });

  test('the installed engine is the exe that runs, even when a binary sits in the runtime tree', () => {
    const ws = workspace();
    const stray = path.join(ws.workspace, 'engine-cuda12', 'strata.exe');
    fs.mkdirSync(path.dirname(stray), { recursive: true });
    fs.writeFileSync(stray, '');
    const installed = path.join(ws.root, 'installed', 'strata.exe');
    const installedVision = path.join(path.dirname(installed), 'strata-vision.exe');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, '');
    fs.writeFileSync(installedVision, '');

    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, binary: installed });
    if (!resolved.ok) throw new Error(resolved.reason);
    expect(resolved.layout.engineExe).toBe(installed);
    expect(resolved.layout.visionExe).toBe(installedVision);

    const config = buildStrataConfig({ layout: resolved.layout, modelPath: ws.modelPath, engineExe: installed, ctx: 4096, kv: 'int8' });
    expect(config.exe).toBe(installed);
  });

  test('a runtime with no binary of its own uses the installed engine', () => {
    const ws = workspace();
    const installed = path.join(path.dirname(ws.workspace), 'installed', 'strata.exe');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, '');
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, binary: installed });
    if (!resolved.ok) throw new Error(resolved.reason);
    expect(resolved.layout.engineExe).toBe(installed);
  });

  test('is written per (model, ctx) under the gateway home, not inside the vendor tree', () => {
    const ws = workspace();
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    if (!resolved.ok) throw new Error(resolved.reason);
    const target = strataConfigPath(resolved.layout, 32768);
    expect(path.basename(target)).toBe('abl-iq2_xs-ctx32768.json');
    expect(target).not.toContain(ws.workspace);
  });

  test('a tuned resource mode survives normalization; anything else is dropped', () => {
    const tuned = normalizeStrataProfile({ drafting: 'auto', resourceMode: 'performance' });
    expect(tuned.ok).toBe(true);
    if (tuned.ok) expect(tuned.profile.resourceMode).toBe('performance');
    const junk = normalizeStrataProfile({ resourceMode: 'turbo' });
    expect(junk.ok).toBe(true);
    if (junk.ok) expect(junk.profile.resourceMode).toBeUndefined();
  });

  test('the resource switch writes the reserve and the RAM-keep env', () => {
    const ws = workspace();
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    if (!resolved.ok) throw new Error(resolved.reason);
    const work = buildStrataConfig({
      layout: resolved.layout,
      modelPath: ws.modelPath,
      engineExe: 'strata.exe',
      ctx: 4096,
      kv: 'int8',
      resources: { mode: 'work', reserveMib: 1536, host: 'general', ramKeepGib: 7 },
    });
    const args = work.args as string[];
    expect(args[args.indexOf('--vram-reserve-mib') + 1]).toBe('1536');
    expect(work.env).toEqual({ STRATA_RAM_KEEP_GIB: '7' });

    const perf = buildStrataConfig({
      layout: resolved.layout,
      modelPath: ws.modelPath,
      engineExe: 'strata.exe',
      ctx: 4096,
      kv: 'int8',
      resources: { mode: 'performance', reserveMib: 1024, host: 'general' },
    });
    expect((perf.args as string[])[(perf.args as string[]).indexOf('--vram-reserve-mib') + 1]).toBe('1024');
    expect(perf.env).toBeUndefined();

    // The switch is unknown: the engine's own defaults stand, no flag invented.
    const none = buildStrataConfig({ layout: resolved.layout, modelPath: ws.modelPath, engineExe: 'strata.exe', ctx: 4096, kv: 'int8' });
    expect(none.args as string[]).not.toContain('--vram-reserve-mib');
  });

  test('the RAM-keep rule follows the HOST: q4-lite keeps its vendor figures', () => {
    const gb = 1_073_741_824;
    // The q4-lite host (Qwen4 family): a fifth of the machine at "leave
    // room" — 13 GiB on a 64 GB PC, not the general rule's 8 — and a fixed
    // 2 GiB at "full performance", so the switch moves a RAM figure in BOTH
    // modes (its VRAM figures are equal on a ≤16 GB card by the same rule).
    expect(resourcePlan({ headroom: true, host: 'q4-lite', vramMb: 12288, ramBytes: 64 * gb }))
      .toEqual({ mode: 'work', reserveMib: 1536, host: 'q4-lite', ramKeepGib: 13 });
    expect(resourcePlan({ headroom: false, host: 'q4-lite', vramMb: 12288, ramBytes: 64 * gb }))
      .toEqual({ mode: 'performance', reserveMib: 1536, host: 'q4-lite', ramKeepGib: 2 });
    // The general engine keeps the launch-budget rule unchanged: 5–8 GiB in
    // work, no extra figure in performance.
    expect(resourcePlan({ headroom: true, vramMb: 12288, ramBytes: 64 * gb }))
      .toEqual({ mode: 'work', reserveMib: 1536, host: 'general', ramKeepGib: 8 });
    expect(resourcePlan({ headroom: false, vramMb: 12288, ramBytes: 64 * gb }))
      .toEqual({ mode: 'performance', reserveMib: 1536, host: 'general' });
  });

  test('the q4-lite host reads the RAM keep as its own flag, never as the env name', () => {
    const ws = workspace();
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    if (!resolved.ok) throw new Error(resolved.reason);
    // The vendor's channel for this family is the engine flag (MiB); the
    // `STRATA_RAM_KEEP_GIB` variable is a name only the general program reads.
    const work = buildStrataConfig({
      layout: resolved.layout,
      modelPath: ws.modelPath,
      engineExe: 'strata.exe',
      ctx: 4096,
      kv: 'int8',
      resources: { mode: 'work', reserveMib: 1536, host: 'q4-lite', ramKeepGib: 13 },
    });
    const args = work.args as string[];
    expect(args[args.indexOf('--ram-reserve-mib') + 1]).toBe('13312');
    expect(work.env).toBeUndefined();

    // "Full performance" still states the vendor's fixed 2 GiB — the engine's
    // own default is not the contract.
    const perf = buildStrataConfig({
      layout: resolved.layout,
      modelPath: ws.modelPath,
      engineExe: 'strata.exe',
      ctx: 4096,
      kv: 'int8',
      resources: { mode: 'performance', reserveMib: 1536, host: 'q4-lite', ramKeepGib: 2 },
    });
    expect((perf.args as string[])[(perf.args as string[]).indexOf('--ram-reserve-mib') + 1]).toBe('2048');
  });

  test('the components mirror shows the installed engine so its version-gated flags survive', () => {
    // The front-end keeps `--ram-reserve-mib` only when its components scan can
    // read this engine's manifest (STRATA_COMPONENTS_DIR wins over the default
    // tree); the gateway's own store is invisible to that scan, so the launch
    // mirrors the package as one junction in the shape the scan expects.
    const pkg = path.join(home, 'engines', 'shapes', 'q4_lite', '0.1.75.1-cuda13');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'engine-component.json'), JSON.stringify({ id: 'strata-q4-lite', version: '0.1.75.1', platform: 'windows-x86_64', backend: 'cuda', shape: 'q4_lite' }));
    const env = shapeComponentsEnv(path.join(pkg, 'strata-q4-lite.exe'));
    const engineDir = path.join(home, 'engines', 'strata', 'components', 'shapes', 'q4_lite', 'engine');
    expect(env).toEqual({ STRATA_COMPONENTS_DIR: path.join(home, 'engines', 'strata', 'components') });
    const link = path.join(engineDir, '0.1.75.1-windows-x86_64-cuda');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    // The scan reads the manifest through the junction; the run config keeps
    // its absolute exe, so nothing is resolved or hashed through this view.
    expect(JSON.parse(fs.readFileSync(path.join(link, 'engine-component.json'), 'utf8')).version).toBe('0.1.75.1');
    // A later launch on another engine must not be outranked by a stale
    // junction: the mirror holds exactly the package being launched.
    const newer = path.join(home, 'engines', 'shapes', 'q4_lite', '0.1.76-cuda13');
    fs.mkdirSync(newer, { recursive: true });
    fs.writeFileSync(path.join(newer, 'engine-component.json'), JSON.stringify({ id: 'strata-q4-lite', version: '0.1.76', platform: 'windows-x86_64', backend: 'cuda', shape: 'q4_lite' }));
    shapeComponentsEnv(path.join(newer, 'strata-q4-lite.exe'));
    expect(fs.readdirSync(engineDir)).toEqual(['0.1.76-windows-x86_64-cuda']);
    // A package without a manifest is not mirrored: the gates answer exactly
    // as they did before (flags dropped), never pass a flag on a guess.
    expect(shapeComponentsEnv(path.join(home, 'engines', 'shapes', 'nowhere', 'strata-q4-lite.exe'))).toBeUndefined();
  });

  test('parallel is a server-level config key, never an engine flag (ADR-0045 §12)', () => {
    const ws = workspace();
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    if (!resolved.ok) throw new Error(resolved.reason);
    const withBatch = buildStrataConfig({ layout: resolved.layout, modelPath: ws.modelPath, engineExe: 'strata.exe', ctx: 4096, kv: 'int8', parallel: 4 });
    expect(withBatch.parallel).toBe(4);
    // server.py translates it to --batch itself; the engine args stay clean.
    expect(withBatch.args).not.toContain('--batch');
    const solo = buildStrataConfig({ layout: resolved.layout, modelPath: ws.modelPath, engineExe: 'strata.exe', ctx: 4096, kv: 'int8' });
    expect(solo.parallel).toBeUndefined();
  });
});

describe('strata runtime', () => {
  test('refuses a generic GGUF by name, whatever its header says', () => {
    // The retired `gguf-inplace` route is what kept every expert resident in
    // host RAM and tripped the ADR-0055 floor on the Ornith launch; both
    // generic GGUF routes now belong to the PolyStrata engine and llama.cpp.
    // The policy gate answers before any header (or the front-end) is read,
    // and `family: false` says this engine has no row for the file at all.
    for (const meta of [{ ok: true, arch: 'qwen3moe', experts: 128 }, { ok: false, reason: 'truncated' }, null]) {
      const verdict = STRATA_RUNTIME.serves({ modelPath: 'loose/moe.gguf', meta: meta as never, profile: undefined });
      expect(verdict.serves).toBe(false);
      expect(verdict.family).toBe(false);
      expect(verdict.code).toBe('dedicated-pack-required');
      expect(verdict.reason).toContain('PolyStrata');
      expect(verdict.needsSetup).toBeUndefined();
    }
  });

  test('serves a dedicated pack whose workspace resolves, with NO profile at all', () => {
    // The complaint this rule answers: a supported model must not be shown as
    // "needs setup" because the operator declined to type a directory.
    const ws = workspace();
    const ready = STRATA_RUNTIME.serves({ modelPath: ws.modelPath, meta: { ok: true, arch: 'qwen4exp', layers: 48, experts: 512 } as never, profile: undefined });
    expect(ready.serves).toBe(true);
    expect(ready.family).toBe(true);
  });

  test('a shape family with no component names the missing engine as a part to install', () => {
    // Every file the launch reads is on disk; only the COMPILED engine is
    // absent. That gap is a part the engines page installs, so the refusal
    // carries a code (`shape-engine-required` + the component) — the console
    // translates it and jumps to that part's row, where prose alone left the
    // operator with a sentence and no button.
    const PACK = 'model.strata';
    const PLE = 'ple.gguf';
    const catalog = {
      families: [
        {
          id: 'q4lite',
          title: 'Shape family',
          by: 'vendor',
          about: '',
          layout: { kind: 'shape-pack' as const, roles: ['pack', 'ple'], component: 'strata-q4-lite' },
          models: [
            {
              id: 'lite',
              about: '',
              repo: 'vendor/shape-family',
              files: [
                { path: PACK, size: 1, sha256: 'e'.repeat(64), role: 'pack' },
                { path: PLE, size: 1, sha256: 'e'.repeat(64), role: 'ple' },
              ],
              downloadBytes: 2,
            },
          ],
        },
      ],
    };
    const ws = workspace({ modelDir: 'shape-lite', fileName: PACK, withPack: false });
    for (const name of [PACK, PLE]) fs.writeFileSync(path.join(path.dirname(ws.modelPath), name), '');
    setStrataCatalogForTests(catalog as never);

    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.code).toBe('shape-engine-required');
    expect(resolved.part).toEqual({ asset: 'shape:strata-q4-lite', name: 'strata-q4-lite' });
    // Not buildable: no gateway tool compiles a shape engine.
    expect(resolved.buildable).toBeUndefined();

    const verdict = STRATA_RUNTIME.serves({
      modelPath: ws.modelPath,
      meta: { ok: true, arch: 'qwen3moe', experts: 128 } as never,
      profile: { drafting: 'off' },
    });
    expect(verdict.serves).toBe(false);
    expect(verdict.code).toBe('shape-engine-required');
    expect(verdict.part).toEqual({ asset: 'shape:strata-q4-lite', name: 'strata-q4-lite' });
  });

  /**
   * A shape family's Section 0 carries the chat template, not the vocabulary —
   * so the front-end exits 2 on a missing `vocab.json` and the gateway has to
   * build one from the Hugging Face files beside the weights. The fixture is the
   * smallest family that reaches that gate: a compiled shape engine on disk, the
   * role files, and (optionally) the companion the converter reads.
   */
  const SHAPE_PACK = 'model.strata';
  const SHAPE_PLE = 'ple.gguf';
  const shapeCatalog = (
    tokenizer: { tool: string; via: 'manifest' | 'hf'; pre?: string } | undefined,
    sidecar?: { path: string },
    vision?: { path: string },
  ) => ({
    families: [
      {
        id: 'q4lite',
        title: 'Shape family',
        by: 'vendor',
        about: '',
        layout: {
          kind: 'shape-pack' as const,
          roles: [
            'pack',
            'ple',
            'tokenizer',
            ...(sidecar ? ['mtp'] : []),
            ...(vision ? ['vision'] : []),
          ],
          component: 'strata-q4-lite',
          arch: 'qwen4exp_q4_lite',
          flags: { model: '--native', ple: '--ple-gguf', ctx: '--max-context', kv: true, mtp: '--mtp', spec: '--spec', vision: '--vision' },
          ...(sidecar ? { mtpSpec: 2 } : {}),
          ...(tokenizer ? { tokenizer } : {}),
        },
        models: [
          {
            id: 'lite',
            about: '',
            repo: 'vendor/shape-family',
            files: [
              { path: SHAPE_PACK, size: 1, sha256: 'e'.repeat(64), role: 'pack' },
              { path: SHAPE_PLE, size: 1, sha256: 'e'.repeat(64), role: 'ple' },
              ...(sidecar ? [{ path: sidecar.path, size: 1, sha256: 'e'.repeat(64), role: 'mtp' }] : []),
              ...(vision ? [{ path: vision.path, size: 1, sha256: 'e'.repeat(64), role: 'vision' }] : []),
              ...(tokenizer ? [{ path: 'tokenizer.json', size: 1, sha256: 'e'.repeat(64), role: 'tokenizer' }] : []),
            ],
            downloadBytes: 2 + (sidecar ? 1 : 0) + (vision ? 1 : 0),
          },
        ],
      },
    ],
  });
  /** The compiled shape engine the gate requires, as an on-disk install. */
  const plantShapeEngine = (component = 'strata-q4-lite') => {
    const dir = path.join(getOcrHomeDir(), 'engines', 'strata', 'shapes', component, 'cuda13');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${component}.exe`), '');
  };
  const shapeWorkspace = () => {
    const ws = workspace({ modelDir: 'shape-lite', fileName: SHAPE_PACK, withPack: false });
    fs.writeFileSync(path.join(path.dirname(ws.modelPath), SHAPE_PLE), '');
    plantShapeEngine();
    return ws;
  };
  const plantPrepared = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ['vocab.json', 'chat_template.jinja']) fs.writeFileSync(path.join(dir, name), '');
  };

  test('a shape family with no tokenizer refuses the launch and offers the build', () => {
    const ws = shapeWorkspace();
    setStrataCatalogForTests(shapeCatalog({ tool: 'strata_tokenizer.py', via: 'hf', pre: 'qwen35' }) as never);
    // Neither input the build needs is on disk: no companion beside the weights,
    // no converter in the runtime. Nothing is offered, and the prose names both.
    const bare = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(bare.ok).toBe(false);
    if (bare.ok) return;
    expect(bare.buildable).toBeUndefined();
    expect(bare.reason).toContain('tokenizer');

    // Both landed (a reinstall fetched the companion, the front-end ships the
    // converter): the same refusal is now work the engine can do.
    fs.writeFileSync(path.join(path.dirname(ws.modelPath), 'tokenizer.json'), '');
    fs.writeFileSync(path.join(ws.workspace, 'tools', 'strata_tokenizer.py'), '');
    const buildable = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(buildable.ok).toBe(false);
    if (buildable.ok) return;
    expect(buildable.buildable).toBe(true);

    const verdict = STRATA_RUNTIME.serves({
      modelPath: ws.modelPath,
      meta: { ok: true, arch: 'qwen4exp_q4_lite', experts: 128 } as never,
      profile: { drafting: 'off' },
    });
    expect(verdict.serves).toBe(false);
    expect(verdict.family).toBe(true);
    expect(verdict.buildable).toBe(true);

    // Prepared: the launch resolves and the config names the directory.
    const prepared = path.join(strataPackTarget(ws.dataRoot, ws.modelPath), 'tokenizer');
    plantPrepared(prepared);
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.layout.tokenizer).toBe(prepared);
    expect(buildStrataConfig({
      layout: resolved.layout,
      modelPath: ws.modelPath,
      engineExe: 'strata.exe',
      ctx: 32768,
      kv: 'int8',
      drafting: 'off',
    }).tokenizer).toBe(prepared);
  });

  test('a size whose files carry no companion says so instead of promising a reinstall', () => {
    // An Inkling chat template in Section 0 with no `tokenizer.json` anywhere and
    // no catalog companion: reinstalling cannot fix it, so the refusal must not
    // claim it can.
    const ws = shapeWorkspace();
    const catalog = structuredClone(shapeCatalog({ tool: 'strata_tokenizer.py', via: 'hf', pre: 'qwen35' })) as any;
    catalog.families[0].models[0].files = catalog.families[0].models[0].files.filter((file: any) => file.role !== 'tokenizer');
    setStrataCatalogForTests(catalog);
    fs.writeFileSync(path.join(ws.workspace, 'tools', 'strata_tokenizer.py'), '');
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.reason).toContain('carry none');
    expect(resolved.buildable).toBeUndefined();
  });

  test('the build converts the companion with the declared converter', async () => {
    const ws = shapeWorkspace();
    fs.writeFileSync(path.join(path.dirname(ws.modelPath), 'tokenizer.json'), '');
    fs.writeFileSync(path.join(ws.workspace, 'tools', 'strata_tokenizer.py'), '');
    setStrataCatalogForTests(shapeCatalog({ tool: 'strata_tokenizer.py', via: 'hf', pre: 'qwen35' }) as never);
    const steps = await STRATA_RUNTIME.build!({ jobId: 'shape-1', modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(Array.isArray(steps)).toBe(true);
    if (!Array.isArray(steps)) return;
    // ONE step, and it is the tokenizer: a `.strata` anchor is already the launch
    // input, so the packer must never run on it.
    expect(steps.map((step) => step.name)).toEqual(['tokenizer']);
    expect(steps[0].cmd).toBe(ws.python);
    expect(steps[0].args.slice(0, 2)).toEqual(['-u', '-c']);
    // The CLI reads a GGUF only, so its `extract_hf` is called directly.
    expect(steps[0].args[3]).toBe(path.join(ws.workspace, 'tools'));
    expect(steps[0].args[4]).toBe('strata_tokenizer');
    expect(steps[0].args[5]).toBe(path.dirname(ws.modelPath));
    expect(steps[0].args[6]).toBe(strataPackTarget(ws.dataRoot, ws.modelPath));
    expect(steps[0].args[7]).toBe('qwen35');
    expect(steps[0].port).toBeUndefined();
    expect(steps[0].skipIf?.()).toBe(false);

    plantPrepared(path.join(strataPackTarget(ws.dataRoot, ws.modelPath), 'tokenizer'));
    expect(steps[0].skipIf?.()).toBe(true);
  });

  test('a converter with its own CLI is driven through that CLI', async () => {
    const ws = shapeWorkspace();
    fs.writeFileSync(path.join(path.dirname(ws.modelPath), 'tokenizer.json'), '');
    fs.writeFileSync(path.join(ws.workspace, 'tools', 'inkling_tokenizer.py'), '');
    setStrataCatalogForTests(shapeCatalog({ tool: 'inkling_tokenizer.py', via: 'manifest' }) as never);
    const steps = await STRATA_RUNTIME.build!({ jobId: 'shape-2', modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(Array.isArray(steps)).toBe(true);
    if (!Array.isArray(steps)) return;
    const prepared = path.join(strataPackTarget(ws.dataRoot, ws.modelPath), 'tokenizer');
    expect(steps.map((step) => step.name)).toEqual(['tokenizer']);
    expect(steps[0].args).toEqual([
      path.join(ws.workspace, 'tools', 'inkling_tokenizer.py'),
      '--strata', ws.modelPath,
      '--hf-json', path.join(path.dirname(ws.modelPath), 'tokenizer.json'),
      '--out', prepared,
    ]);
    // Already prepared is not re-prepared, and that is reported as such.
    plantPrepared(prepared);
    expect(steps[0].skipIf?.()).toBe(true);
    const again = await STRATA_RUNTIME.build!({ jobId: 'shape-3', modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(Array.isArray(again)).toBe(false);
  });

  test('a shape family drafts from its own sidecar, at the family’s depth', () => {
    // The spec window on these engines is not a pack floor: it is the K that
    // goes with the family's own `.strata` MTP file (`--mtp FILE --spec 2`), so
    // it is written only beside that file — and the console's draft switch
    // still removes it, or "off" would keep drafting.
    const MTP = 'sidecar-MTP.strata';
    const ws = shapeWorkspace();
    const sidecar = path.join(path.dirname(ws.modelPath), MTP);
    fs.writeFileSync(sidecar, '');
    plantPrepared(path.join(strataPackTarget(ws.dataRoot, ws.modelPath), 'tokenizer'));
    setStrataCatalogForTests(shapeCatalog(undefined, { path: MTP }) as never);

    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: undefined });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.layout.mtp).toBe(sidecar);
    expect(resolved.layout.mtpSpec).toBe(2);
    const args = strataEngineArgs({ layout: resolved.layout, modelPath: ws.modelPath, ctx: 32768, kv: 'int8' });
    expect(args).toEqual([
      '--native', ws.modelPath,
      '--ple-gguf', path.join(path.dirname(ws.modelPath), SHAPE_PLE),
      '--mtp', sidecar, '--spec', '2',
      '--max-context', '32768', '--kv', 'int8',
    ]);

    // "off" answers the same question the switch asks.
    const off = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    expect(off.layout.mtp).toBeUndefined();
    expect(strataEngineArgs({ layout: off.layout, modelPath: ws.modelPath, ctx: 32768, kv: 'int8' }))
      .not.toContain('--mtp');

    // A missing sidecar is never a refusal: the launch is slower, not broken.
    fs.rmSync(sidecar);
    const absent = resolveStrataLayout({ modelPath: ws.modelPath, profile: undefined });
    expect(absent.ok).toBe(true);
    if (!absent.ok) return;
    expect(absent.layout.mtp).toBeUndefined();
    expect(absent.layout.mtpSpec).toBeUndefined();
  });

  test('a shape family’s projector goes into the engine argv, and "off" still wins', () => {
    // Every shape engine reads the projector ITSELF (`--vision <file>`): its
    // release carries no `strata-vision` sibling at all, so a config `vision`
    // block would name a file a reinstall can never put there. Hy4 / Inkling /
    // Ling / Q4-lite all ship `<name>-Vision.strata` and take it here.
    const VISION = 'shape-Vision.strata';
    const ws = shapeWorkspace();
    const projector = path.join(path.dirname(ws.modelPath), VISION);
    fs.writeFileSync(projector, '');
    plantPrepared(path.join(strataPackTarget(ws.dataRoot, ws.modelPath), 'tokenizer'));
    setStrataCatalogForTests(shapeCatalog(undefined, undefined, { path: VISION }) as never);

    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: undefined });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.layout.mmproj).toBe(projector);
    expect(resolved.layout.visionInEngine).toBe(true);
    // No sibling encoder exists in a shape build, so none is named.
    expect(resolved.layout.visionExe).toBeUndefined();
    const config = buildStrataConfig({
      layout: resolved.layout,
      modelPath: ws.modelPath,
      engineExe: path.join(getOcrHomeDir(), 'engines', 'strata', 'shapes', 'strata-q4-lite', 'cuda13', 'strata-q4-lite.exe'),
      ctx: 32768,
      kv: 'int8',
      drafting: 'off',
    });
    expect(config.vision).toBeUndefined();
    const args = config.args as string[];
    expect(args).toContain('--vision');
    expect(args[args.indexOf('--vision') + 1]).toBe(projector);

    // The switch's "off" sentinel outranks every discovery path.
    const off = resolveStrataLayout({ modelPath: ws.modelPath, profile: { mmproj: 'off' } });
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    expect(off.layout.mmproj).toBeUndefined();
    expect(off.layout.visionInEngine).toBeUndefined();
    const offConfig = buildStrataConfig({
      layout: off.layout,
      modelPath: ws.modelPath,
      engineExe: 'strata-q4-lite.exe',
      ctx: 32768,
      kv: 'int8',
      drafting: 'off',
    });
    const offArgs = offConfig.args as string[];
    expect(offArgs).not.toContain('--vision');

    // The operator's typed path is NOT a knob here: the projector is the
    // family's pinned role artefact, and every other file is either unreadable
    // by this engine (a `.gguf`) or a reader that does not match these weights.
    // The form offers the switch only, so the value is ignored — not shadowed.
    const own = path.join(path.dirname(ws.modelPath), 'my-projector.strata');
    fs.writeFileSync(own, '');
    const typed = resolveStrataLayout({ modelPath: ws.modelPath, profile: { mmproj: own } });
    expect(typed.ok).toBe(true);
    if (!typed.ok) return;
    expect(typed.layout.mmproj).toBe(projector);
    fs.rmSync(own);
    const foreign = path.join(path.dirname(ws.modelPath), 'typed-mmproj.gguf');
    fs.writeFileSync(foreign, '');
    const typedGguf = resolveStrataLayout({ modelPath: ws.modelPath, profile: { mmproj: foreign } });
    expect(typedGguf.ok).toBe(true);
    if (!typedGguf.ok) return;
    expect(typedGguf.layout.mmproj).toBe(projector);
    fs.rmSync(foreign);

    // A missing role file is not a refusal: the launch proceeds text-only. It
    // must NOT fall back to discovery either — the fixture's host already has
    // `mmproj-Swift-MoE-BF16.gguf`, a projector for a DIFFERENT model, and a
    // shape engine cannot read a `.gguf` projector at all. Pairing it would
    // garble vision output instead of failing.
    fs.rmSync(projector);
    const absent = resolveStrataLayout({ modelPath: ws.modelPath, profile: undefined });
    expect(absent.ok).toBe(true);
    if (!absent.ok) return;
    expect(absent.layout.mmproj).toBeUndefined();
    expect(absent.layout.visionInEngine).toBeUndefined();
  });

  test('a component that ships the general `strata` program keeps the config vision block', () => {
    // q4-lite is the one component whose archive carries the general program
    // plus `strata-vision` on macOS (its `.strata` tiers are converted for
    // Metal). There the projector is NOT an argv value: `server.py` spawns the
    // sibling encoder from the config's `vision` block. Reading the pack's
    // extension instead of the program's name broke that launch.
    const ws = shapeWorkspace();
    const VISION = 'shape-Vision.strata';
    const projector = path.join(path.dirname(ws.modelPath), VISION);
    fs.writeFileSync(projector, '');
    plantPrepared(path.join(strataPackTarget(ws.dataRoot, ws.modelPath), 'tokenizer'));
    setStrataCatalogForTests(shapeCatalog(undefined, undefined, { path: VISION }) as never);
    const dir = path.join(getOcrHomeDir(), 'engines', 'strata', 'shapes', 'strata-q4-lite', 'cuda13');
    fs.rmSync(path.join(dir, 'strata-q4-lite.exe'), { force: true });
    fs.rmSync(path.join(dir, 'strata-q4-lite'), { force: true });
    const exeName = process.platform === 'win32' ? 'strata.exe' : 'strata';
    const encName = process.platform === 'win32' ? 'strata-vision.exe' : 'strata-vision';
    fs.writeFileSync(path.join(dir, exeName), '');
    fs.writeFileSync(path.join(dir, encName), '');

    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: undefined });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(path.basename(resolved.layout.engineExe ?? '')).toBe(exeName);
    expect(resolved.layout.visionInEngine).toBeUndefined();
    expect(resolved.layout.visionExe).toBe(path.join(dir, encName));
    const config = buildStrataConfig({
      layout: resolved.layout,
      modelPath: ws.modelPath,
      engineExe: path.join(dir, exeName),
      ctx: 32768,
      kv: 'int8',
      drafting: 'off',
    });
    expect(config.vision).toEqual({ exe: path.join(dir, encName), mmproj: projector, model: ws.modelPath });
    expect(config.args as string[]).not.toContain('--vision');
  });

  test('one process, no vision sidecar: server.py owns the encoder', async () => {
    const ws = workspace();
    const steps = await STRATA_RUNTIME.spawnPlan!(
      {
        runId: 'run-1',
        modelPath: ws.modelPath,
        profile: undefined,
        port: 8000,
        host: '127.0.0.1',
        ctx: 4096,
        ngl: -1,
        options: { kvCacheQ8: true, extraArgs: [] },
        backend: 'cuda',
        target: 'cuda13',
        binary: path.join(path.dirname(ws.workspace), 'engine', 'strata.exe'),
      } as never,
      { allocatePort: async () => 8001 } as never
    );
    expect(Array.isArray(steps)).toBe(true);
    if (!Array.isArray(steps)) return;
    expect(steps).toHaveLength(1);
    expect(steps[0].aux).toBe(false);
    expect(steps[0].port).toBe(8000);
    expect(steps[0].cmd).toBe(ws.python);
    expect(steps[0].cwd).toBe(ws.workspace);
    expect(steps[0].args[0]).toBe(ws.entry);
    expect(steps[0].args.slice(1, 4)).toEqual(['--engine', 'strata', '--config']);
    const configPath = steps[0].args[4];
    expect(path.basename(configPath)).toBe('abl-iq2_xs-ctx4096.json');
    // The engine flags live in the generated config — the front-end never sees them.
    expect(steps[0].args).not.toContain('--pack');
    expect(steps[0].args).not.toContain('-ngl');

    // ...and the file it points at is on disk with the engine argv inside.
    const written = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { args: string[]; cwd: string };
    expect(written.cwd).toBe(ws.workspace);
    expect(written.args[0]).toBe('--pack');
    expect(written.args[written.args.indexOf('--max-context') + 1]).toBe('4096');
  });

  test('a dead control is not advertised', () => {
    // ngl/kv all live in the generated config; spec/vision stay offered (the
    // engine's profile owns how "off" is expressed), and `resources` says the
    // console's switch reaches this engine's flags.
    expect(STRATA_RUNTIME.accepts).toEqual({ ngl: false, kv: false, spec: true, vision: true, resources: true });
    expect(STRATA_RUNTIME.placement).toBe('engine');
  });

  test('the declaration carries engine-owned estimates (speed + eager load)', () => {
    const ws = workspace();
    // A sized dense half + index so the eager-load fact is non-zero.
    fs.writeFileSync(path.join(ws.pack, 'dense.bin'), Buffer.alloc(40 * 1024 * 1024, 1));
    fs.writeFileSync(path.join(ws.pack, 'index.txt'), 'x'.repeat(1024 * 1024));
    const decl = STRATA_RUNTIME.profile!.describe(undefined, 4096, true, {
      modelPath: ws.modelPath,
      meta: { ok: true, arch: 'qwen4exp', layers: 48, experts: 512, expertsUsed: 10 } as never,
      sizeBytes: 68e9,
      // Host facts are INJECTED: a verdict that read the test machine would
      // change with whatever else is running on the CI box.
      ramBytes: 64 * 1_073_741_824,
      ramAvailableBytes: 70 * 1_073_741_824,
    } as never);
    // ONE declared line: the spawned front-end command. The engine argv stays
    // inside the generated config — it is derived, never operator input, so the
    // panel never dresses it up as one.
    expect(decl.argv).toHaveLength(1);
    expect(decl.argv[0]).toContain('--engine strata --config');
    expect(decl.argv[0]).toContain('abl-iq2_xs-ctx4096.json');
    expect(decl.argv[0]).not.toContain('--pack');
    expect(decl.firstLoadBytes).toBe(40 * 1024 * 1024 + 1024 * 1024);
    // 68 GB total with ~41 MB eager: the expert stream (10/512 of the expert
    // mass at 50 GB/s) dominates the estimate — a sane two-digit tok/s.
    expect(decl.estTokPerSec).toBeGreaterThan(0);
    expect(decl.estTokPerSec ?? 0).toBeLessThan(100);
  });

  test('the pack declares its arena, and an arena too big for RAM flips the estimate to the drive', () => {
    // The packer's own header is the truth about the resident set: it is what
    // the engine maps, so the verdict is computed from it rather than from
    // "the file minus the dense half" (which also counts the n-gram table).
    const ws = workspace();
    fs.writeFileSync(path.join(ws.pack, 'dense.bin'), Buffer.alloc(16 * 1024 * 1024, 1));
    fs.writeFileSync(
      path.join(ws.pack, 'native_experts.txt'),
      '# strata native experts v3: arch qwen4exp (n_expert 512, total 35454976000; 48 layers)\n',
    );
    const base = {
      modelPath: ws.modelPath,
      meta: { ok: true, arch: 'qwen4exp', layers: 48, experts: 512, expertsUsed: 10 } as never,
      sizeBytes: 68e9,
    };
    // 33 GiB of experts on a host with 24 GiB free: no launch gets them into
    // RAM, so every token pulls experts off the drive at the vendor's assumed
    // 1.5 GB/s — a fraction of the RAM-resident figure, and it has to be
    // visible BEFORE the first prompt.
    const tight = STRATA_RUNTIME.profile!.describe(undefined, 4096, true, {
      ...base,
      ramBytes: 64 * 1_073_741_824,
      ramAvailableBytes: 24 * 1_073_741_824,
    } as never);
    expect(tight.ramResident).toEqual({ bytes: 35454976000, availableBytes: 24 * 1_073_741_824, fits: false });
    // The ARENA chip (`RAM 33.0 GiB`, green/red) — the keep chip carries a
    // minus (`RAM −8 GiB`) and is matched separately.
    const tightChip = tight.features.find((f) => /^RAM [\d.]+ GiB$/.test(f.label));
    expect(tightChip).toEqual({ label: 'RAM 33.0 GiB', on: false });

    // The same pack on a host with room: same arena, different verdict, and a
    // much faster estimate.
    const roomy = STRATA_RUNTIME.profile!.describe(undefined, 4096, true, {
      ...base,
      ramBytes: 128 * 1_073_741_824,
      ramAvailableBytes: 100 * 1_073_741_824,
    } as never);
    expect(roomy.ramResident?.fits).toBe(true);
    expect(roomy.ramResident?.bytes).toBe(35454976000);
    // 100 GiB available, 33 GiB of it claimed, the default 8 GiB kept free.
    expect(roomy.ramResident?.availableBytes).toBe(92 * 1_073_741_824);
    expect(roomy.estTokPerSec ?? 0).toBeGreaterThan(tight.estTokPerSec ?? 0);
  });

  test('an unresolvable layout declares nothing (no pack, no estimate)', () => {
    const ws = workspace({ withPack: false });
    const decl = STRATA_RUNTIME.profile!.describe(undefined, 4096, true, { modelPath: ws.modelPath } as never);
    expect(decl).toEqual({ argv: [], features: [] });
  });

  test('the declaration carries the PLE table size and the host-rule RAM keep', () => {
    const ws = shapeWorkspace();
    fs.writeFileSync(path.join(path.dirname(ws.modelPath), SHAPE_PLE), Buffer.alloc(64 * 1024 * 1024, 1));
    plantPrepared(path.join(strataPackTarget(ws.dataRoot, ws.modelPath), 'tokenizer'));
    setStrataCatalogForTests(shapeCatalog({ tool: 'strata_tokenizer.py', via: 'hf', pre: 'qwen35' }) as never);

    const where = {
      modelPath: ws.modelPath,
      meta: { ok: true, arch: 'qwen4exp_q4_lite', experts: 128, expertsUsed: 4 } as never,
      ramBytes: 64 * 1_073_741_824,
      ramAvailableBytes: 60 * 1_073_741_824,
    };
    const decl = STRATA_RUNTIME.profile!.describe(undefined, 4096, true, { ...where, headroom: true } as never);
    // The PLE file is the table that stays in RAM for the whole run, so the
    // chip states its size instead of the bare name.
    expect(decl.features.find((f) => f.label.startsWith('PLE'))).toEqual({ label: 'PLE 0.1 GiB', on: true });
    // The q4-lite host keeps its Qwen4 family's fifth of the machine — a
    // figure that MOVES between the two modes on a 12 GB card, unlike VRAM.
    expect(decl.features.find((f) => f.label === 'RAM −13 GiB')).toEqual({ label: 'RAM −13 GiB', on: true });
    const perf = STRATA_RUNTIME.profile!.describe(undefined, 4096, true, { ...where, headroom: false } as never);
    expect(perf.features.find((f) => f.label === 'RAM −2 GiB')).toEqual({ label: 'RAM −2 GiB', on: true });
  });
});

describe('generic GGUF is not this engine’s work', () => {
  test('the build path refuses an unpinned file by name, never offering a pack', async () => {
    // The packer and both generic GGUF routes were retired together: there is
    // nothing to build for a file this engine does not serve, and the refusal
    // names the engines that DO run it.
    workspace(); // the front-end exists; the refusal must still be the policy one
    const orphan = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-generic-'));
    extraRoots.push(orphan);
    const modelPath = path.join(orphan, 'Ornith-1.5-35B-A3B-Q4_K_M.gguf');
    fs.writeFileSync(modelPath, '');
    const steps = await STRATA_RUNTIME.build!({ jobId: 'build-1', modelPath, profile: undefined });
    expect(Array.isArray(steps)).toBe(false);
    if (Array.isArray(steps)) return;
    expect(steps.error).toContain('PolyStrata');
    expect(steps.code).toBeUndefined();
  });
});

/**
 * A shape family's argv uses ITS OWN vocabulary (ADR-0045 §6–§7). Each family
 * is a separate compiled engine whose front-end kind module passes `cfg.args`
 * through, so a flag the family did not declare ends its start. The form's side
 * (which controls each family offers) is pinned in `strata-adapters.test.ts`;
 * these pin what the engine is actually told.
 */
describe('a shape family’s launch vocabulary', () => {
  test('is the family’s own spellings, never the pack template', () => {
    const base = {
      kind: 'shape-pack' as const,
      workspace: 'W',
      entry: 'serve/server.py',
      python: 'py',
      dataRoot: 'D',
      pack: 'model.strata',
      libDirs: [] as string[],
      shapeRoles: { pack: 'model.strata', ple: 'ple.gguf' },
    };
    const q4 = strataEngineArgs({
      layout: { ...base, shapeFlags: { model: '--native', ple: '--ple-gguf', ctx: '--max-context', kv: true } },
      modelPath: 'model.strata',
      ctx: 32768,
      kv: 'int8',
    });
    // No --pack / --expert-cache / --prefill: those are the general engine's.
    expect(q4).toEqual(['--native', 'model.strata', '--ple-gguf', 'ple.gguf', '--max-context', '32768', '--kv', 'int8']);

    const ling32 = strataEngineArgs({
      layout: { ...base, shapeFlags: { model: '--model', ctx: '--ctx' } },
      modelPath: 'model.strata',
      ctx: 32768,
      kv: 'int8',
    });
    expect(ling32).toEqual(['--model', 'model.strata', '--ctx', '32768']);

    const hy4 = strataEngineArgs({
      layout: { ...base, shapeFlags: { model: '--native', ple: '--engram', ctx: '--max-context' } },
      modelPath: 'model.strata',
      ctx: 32768,
      kv: 'int8',
    });
    expect(hy4).toEqual(['--native', 'model.strata', '--engram', 'ple.gguf', '--max-context', '32768']);

    // No declared vocabulary (an older extractor): only the one spelling every
    // shape kind reads is used; the context and the K/V word are left out
    // rather than guessed into a flag the engine would refuse.
    const bare = strataEngineArgs({
      layout: base,
      modelPath: 'model.strata',
      ctx: 32768,
      kv: 'int8',
    });
    expect(bare).toEqual(['--native', 'model.strata']);
  });

  test('the VRAM reserve is written only where the engine takes one, in its own spelling', () => {
    const base = {
      kind: 'shape-pack' as const,
      workspace: 'W',
      entry: 'serve/server.py',
      python: 'py',
      dataRoot: 'D',
      pack: 'model.strata',
      libDirs: [] as string[],
      shapeRoles: { pack: 'model.strata' },
    };
    const q4 = strataEngineArgs({
      layout: { ...base, shapeFlags: { model: '--native', ctx: '--max-context', reserve: '--vram-reserve' } },
      modelPath: 'model.strata',
      ctx: 16384,
      kv: 'int8',
      resources: { mode: 'work', reserveMib: 1536, host: 'general' },
    });
    // q4-lite's own spelling; the general engine's `-mib` one never reaches it.
    expect(q4[q4.indexOf('--vram-reserve') + 1]).toBe('1536');
    expect(q4).not.toContain('--vram-reserve-mib');

    // "Full performance": the front-end's own display-card floor stands — the
    // switch writes no number over it.
    const perf = strataEngineArgs({
      layout: { ...base, shapeFlags: { model: '--native', ctx: '--max-context', reserve: '--vram-reserve' } },
      modelPath: 'model.strata',
      ctx: 16384,
      kv: 'int8',
      resources: { mode: 'performance', reserveMib: 1024, host: 'general' },
    });
    expect(perf).not.toContain('--vram-reserve');
    expect(perf).not.toContain('--vram-reserve-mib');

    // A family that declares no reserve flag is never given one — both
    // spellings are an option those engines do not know (they end the start).
    const ling = strataEngineArgs({
      layout: { ...base, shapeFlags: { model: '--model', ctx: '--ctx' } },
      modelPath: 'model.strata',
      ctx: 16384,
      kv: 'int8',
      resources: { mode: 'work', reserveMib: 1536, host: 'general' },
    });
    expect(ling).toEqual(['--model', 'model.strata', '--ctx', '16384']);

    // Flash-Next declares the `-mib` spelling itself.
    const hy4 = strataEngineArgs({
      layout: { ...base, shapeFlags: { model: '--native', ctx: '--max-context', reserve: '--vram-reserve-mib' } },
      modelPath: 'model.strata',
      ctx: 16384,
      kv: 'int8',
      resources: { mode: 'work', reserveMib: 1536, host: 'general' },
    });
    expect(hy4[hy4.indexOf('--vram-reserve-mib') + 1]).toBe('1536');
  });
});

/**
 * A family whose weights ARE the engine's own format (`ready-pack`, NVFP4).
 * The repository is the launch layout: `pack/` is the expert pack and the
 * dense / PLE / embedding GGUFs are separate role files. Modelling this as
 * "only the vendor's installer can place it" refused a family whose pinned
 * files this gateway can fetch; the consequences pinned here are the launch
 * argv (roles, `--native-dense-gguf`), the dense anchor (the anchor's own GGUF
 * is dense BY DESIGN), and the absence of a build.
 */
describe('a ready-made pack (the engine’s own format)', () => {
  const DENSE = 'qwen-nvfp4-gptq-dense.gguf';
  const PLE = 'ple-fp8.gguf';
  const EMBD = 'token-embd-bf16.gguf';
  const files = [
    { path: 'pack/index.txt', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: 'pack/dense.bin', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: 'pack/native_experts.txt', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: 'pack/tokenizer/tokenizer.json', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: DENSE, size: 1, sha256: 'a'.repeat(64), role: 'dense' },
    { path: PLE, size: 1, sha256: 'a'.repeat(64), role: 'ple' },
    { path: EMBD, size: 1, sha256: 'a'.repeat(64), role: 'embd' },
  ];
  const catalog = {
    families: [
      {
        id: 'nvfp4',
        title: 'Qwen3.8-Flash-Next (NVFP4)',
        by: 'sergqwer',
        about: '',
        layout: { kind: 'ready-pack' as const, roles: ['dense', 'embd', 'pack', 'ple'] },
        models: [
          {
            id: 'NVFP4',
            about: '',
            repo: 'Maximilian228/Qwen3.8-Flash-Next-NVFP4-GPTQ-Strata',
            revision: '640a1db97446ddd5e89d2b70ecd0297987192c93',
            files,
            downloadBytes: files.length,
          },
        ],
      },
    ],
  };
  const touch = (file: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  };
  const plant = (ws: StrataFixture, skip?: string[]) => {
    for (const file of files) {
      if (skip?.includes(file.path)) continue;
      touch(path.join(path.dirname(ws.modelPath), ...file.path.split('/')));
    }
  };

  test('the anchor is the dense GGUF and the role files resolve beside it', () => {
    const ws = workspace({ modelDir: 'qwen-nvfp4', fileName: DENSE, withPack: false });
    plant(ws);
    setStrataCatalogForTests(catalog as never);
    const repo = path.dirname(ws.modelPath);
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.layout.pack).toBe(path.join(repo, 'pack'));
    expect(resolved.layout.tokenizer).toBe(path.join(repo, 'pack', 'tokenizer'));
    expect(resolved.layout.ready).toEqual({
      dense: path.join(repo, DENSE),
      ple: path.join(repo, PLE),
      embd: path.join(repo, EMBD),
    });
    // The anchor's header says "dense" (the routed experts live in `pack/`),
    // and the engine still serves it: the role files are the assertion.
    const verdict = STRATA_RUNTIME.serves({
      modelPath: ws.modelPath,
      meta: { ok: true, arch: 'qwen3moe', experts: 0 } as never,
      profile: { drafting: 'off' },
    });
    expect(verdict.serves).toBe(true);
    expect(verdict.family).toBe(true);
  });

  test('the projector is the family’s pinned one, never a nearby guess', () => {
    const ws = workspace({ modelDir: 'qwen-nvfp4', fileName: DENSE, withPack: false });
    plant(ws);
    // A DIFFERENT projector sitting in the gateway's data dir would win a
    // token-scored scan (its name shares "qwen"). The catalog's own pin must
    // beat it, or the install launches with someone else's vision tower.
    touch(path.join(ws.dataRoot, 'models', 'mmproj-Qwen3.8-Flash-Next-BF16.gguf'));
    const MM = 'mmproj-Qwen3.8-Flash-Next-BF16.gguf';
    const withMmproj = structuredClone(catalog) as any;
    withMmproj.families[0].models[0].mmproj = { path: MM, size: 1, sha256: 'a'.repeat(64) };
    touch(path.join(path.dirname(ws.modelPath), MM));
    setStrataCatalogForTests(withMmproj);
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.layout.mmproj).toBe(path.join(path.dirname(ws.modelPath), MM));
    // An operator's typed path — the run form's projector row — overrides the
    // pin: the field exists to be an override, not a decorative input.
    const own = path.join(path.dirname(ws.modelPath), 'my-mmproj.gguf');
    touch(own);
    const typed = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off', mmproj: own } });
    expect(typed.ok).toBe(true);
    if (!typed.ok) return;
    expect(typed.layout.mmproj).toBe(own);
    // The console's vision switch still wins over every pin.
    const off = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off', mmproj: 'off' } });
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    expect(off.layout.mmproj).toBeUndefined();
  });

  test('the launch names each role; the dense GGUF is also the native one', () => {
    const ws = workspace({ modelDir: 'qwen-nvfp4', fileName: DENSE, withPack: false });
    plant(ws);
    setStrataCatalogForTests(catalog as never);
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const repo = path.dirname(ws.modelPath);
    const args = strataEngineArgs({ layout: resolved.layout, modelPath: ws.modelPath, ctx: 32768, kv: 'int8' });
    expect(args.slice(0, 10)).toEqual([
      '--pack', path.join(repo, 'pack'),
      '--native', path.join(repo, DENSE),
      // Without this the engine looks for a second shard beside the dense file.
      '--native-dense-gguf', path.join(repo, DENSE),
      '--ple-gguf', path.join(repo, PLE),
      '--embd-gguf', path.join(repo, EMBD),
    ]);
    expect(args).toContain('--expert-cache');
    // The vendor's argv always names the profile that drives `--expert-cache
    // auto`; a ready pack is no exception (the workspace ships one).
    expect(args[args.indexOf('--expert-profile') + 1]).toBe(ws.expertProfile);
    expect(args[args.indexOf('--max-context') + 1]).toBe('32768');
    // The anchor itself is never passed as the PLE table — that was the old
    // single-template argv, and it fed the dense half as the n-gram table.
    expect(args[args.indexOf('--ple-gguf') + 1]).not.toBe(ws.modelPath);
  });

  test('a missing role is named, and a ready pack builds only its draft layer', async () => {
    const ws = workspace({ modelDir: 'qwen-nvfp4', fileName: DENSE, withPack: false });
    plant(ws, [PLE]);
    setStrataCatalogForTests(catalog as never);
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.missing.join(' ')).toContain('PLE');
    // Not a buildable gap: the files are installed, not packed.
    expect(resolved.buildable).toBeUndefined();
    const verdict = STRATA_RUNTIME.serves({
      modelPath: ws.modelPath,
      meta: { ok: true, arch: 'qwen3moe', experts: 0 } as never,
      profile: { drafting: 'off' },
    });
    expect(verdict.serves).toBe(false);
    expect(verdict.family).toBe(true);
    expect(verdict.buildable).toBeUndefined();
    // With drafting off there is nothing at all to build for this family.
    const built = await STRATA_RUNTIME.build!({ jobId: 'build-5', modelPath: ws.modelPath, profile: { drafting: 'off' } });
    expect(Array.isArray(built)).toBe(false);
    if (Array.isArray(built)) return;
    expect(built.error).toContain('nothing to prepare');
  });

  test('a runnable ready pack reports the draft layer it can still build', async () => {
    const ws = workspace({ modelDir: 'qwen-nvfp4', fileName: DENSE, withPack: false });
    plant(ws);
    setStrataCatalogForTests(catalog as never);
    for (const tool of ['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py']) {
      touch(path.join(ws.workspace, 'tools', tool));
    }
    fs.rmSync(path.join(ws.dataRoot, 'mtp', 'rt', 'experts.bin'), { force: true });
    const meta = { ok: true, arch: 'qwen3moe', experts: 0 } as never;

    const missingLayer = STRATA_RUNTIME.serves({ modelPath: ws.modelPath, meta, profile: undefined });
    expect(missingLayer.serves).toBe(true);
    expect(missingLayer.preparable).toBe(true);

    const steps = await STRATA_RUNTIME.build!({ jobId: 'build-6', modelPath: ws.modelPath, profile: undefined });
    expect(Array.isArray(steps)).toBe(true);
    if (!Array.isArray(steps)) return;
    // No pack step for a ready-made pack: fetch → pack → rt, in that order.
    expect(steps.map((step) => step.name)).toEqual(['mtp-fetch', 'mtp-pack', 'mtp-rt']);
    // Only the fetch dials the hub: it carries the market's egress env into the
    // child, while the two local tools must not (a proxy env on a packer that
    // only touches disk would be noise).
    expect(steps[0].network).toBe(true);
    expect(steps[1].network).toBeUndefined();
    expect(steps[2].network).toBeUndefined();
    expect(steps[0].args.slice(1, 4)).toEqual(['fetch', '--out', path.join(ws.dataRoot, 'mtp')]);
    expect(steps[2].args[steps[2].args.indexOf('--out') + 1]).toBe(path.join(ws.dataRoot, 'mtp', 'rt'));
    // Every step is skippable by the engine's own completion test: a finished
    // layer costs no process and a restart resumes mid-chain.
    expect(steps.every((step) => typeof step.skipIf === 'function')).toBe(true);
    expect(steps[2].skipIf!()).toBe(false);

    // A finished layer is not "work the engine can do" any more.
    touch(path.join(ws.dataRoot, 'mtp', 'rt', 'experts.bin'));
    expect(steps[2].skipIf!()).toBe(true);
    const done = STRATA_RUNTIME.serves({ modelPath: ws.modelPath, meta, profile: undefined });
    expect(done.serves).toBe(true);
    expect(done.preparable).toBeUndefined();
  });
});

describe('ctx resolution', () => {
  const meta = { ok: true as const, arch: 'qwen4exp', maxCtx: 262144, experts: 512 };

  test('the requested ctx is the truth, capped by the trained context', () => {
    expect(STRATA_RUNTIME.resolveCtx!({ requested: 8192, profile: undefined, meta: meta as never })).toBe(8192);
    expect(STRATA_RUNTIME.resolveCtx!({ requested: 0, profile: undefined, meta: meta as never })).toBe(32768);
    // The engine cannot exceed what it was trained for.
    expect(STRATA_RUNTIME.resolveCtx!({ requested: 1_000_000, profile: undefined, meta: meta as never })).toBe(262144);
    // A stored `maxContext` (written by a previous launch or by Tune) answers
    // the `auto` pick; it must never overrule a pick the operator just made —
    // that turned the run page's ladder into a dead control and collapsed every
    // Tune candidate onto one context.
    expect(STRATA_RUNTIME.resolveCtx!({ requested: 8192, profile: { maxContext: 4096 }, meta: meta as never })).toBe(8192);
    expect(STRATA_RUNTIME.resolveCtx!({ requested: 0, profile: { maxContext: 4096 }, meta: meta as never })).toBe(4096);
  });

  test('an AUTO pick halves when the weights do not fit the card; every explicit choice wins', () => {
    const sizeBytes = 22 * 1024 ** 3;
    // A 16 GiB card cannot hold the weights, so the launch is hybrid — the
    // expert arena lives in host RAM while the KV still comes off the card.
    expect(STRATA_RUNTIME.resolveCtx!({ requested: 0, profile: undefined, meta: meta as never, sizeBytes, vramMb: 16 * 1024 })).toBe(16384);
    // A card that holds them keeps the declared default window.
    expect(STRATA_RUNTIME.resolveCtx!({ requested: 0, profile: undefined, meta: meta as never, sizeBytes, vramMb: 48 * 1024 })).toBe(32768);
    // The operator's ladder pick and a stored pin are never the bias's business.
    expect(STRATA_RUNTIME.resolveCtx!({ requested: 24576, profile: undefined, meta: meta as never, sizeBytes, vramMb: 16 * 1024 })).toBe(24576);
    expect(STRATA_RUNTIME.resolveCtx!({ requested: 0, profile: { maxContext: 24576 }, meta: meta as never, sizeBytes, vramMb: 16 * 1024 })).toBe(24576);
    // Absent machine facts are not zero: no reading = the declared default.
    expect(STRATA_RUNTIME.resolveCtx!({ requested: 0, profile: undefined, meta: meta as never, sizeBytes })).toBe(32768);
    // The trained ceiling still bounds the bias itself.
    const ceiling8k = { ok: true as const, arch: 'qwen4exp', maxCtx: 8192, experts: 512 };
    expect(STRATA_RUNTIME.resolveCtx!({ requested: 0, profile: undefined, meta: ceiling8k as never, sizeBytes, vramMb: 16 * 1024 })).toBe(8192);
  });
});

describe('host-RAM plan', () => {
  test('the vendor row when the table pins the file, else the MoE weights themselves', () => {
    setStrataCatalogForTests({
      families: [{
        id: 'ornith',
        title: 'Ornith',
        by: 'ornith-ai',
        about: '',
        layout: { kind: 'ready-pack', roles: ['pack'] },
        models: [{
          id: 'Q4_K_M',
          about: '',
          repo: 'ornith-ai/Ornith-1.5-35B-A3B-GGUF',
          files: [{ path: 'Ornith-1.5-35B-A3B-Q4_K_M.gguf', size: 1, sha256: 'x' }],
          downloadBytes: 1,
          ramGb: 21.7,
        }],
      }],
    } as never);
    const pinned = STRATA_RUNTIME.hostRamPlanMb!({ modelPath: '/models/ornith-ai/Ornith-1.5-35B-A3B-Q4_K_M.gguf', meta: null, sizeBytes: 1 });
    expect(pinned).toBeCloseTo(21.7 * 1024, 5);
    // A renamed copy: the table cannot pin it, but the header still proves a
    // MoE load whose expert arena lives in host RAM — the weights ARE the plan.
    const renamed = STRATA_RUNTIME.hostRamPlanMb!({ modelPath: '/models/x/ornith-copy.gguf', meta: { experts: 128 } as never, sizeBytes: 22 * 1024 ** 3 });
    expect(renamed).toBeCloseTo(22 * 1024, 5);
    // A dense file declares nothing — the gate must not invent a plan for it.
    expect(STRATA_RUNTIME.hostRamPlanMb!({ modelPath: '/models/x/dense.gguf', meta: { experts: 0 } as never, sizeBytes: 1 })).toBeUndefined();
  });
});
