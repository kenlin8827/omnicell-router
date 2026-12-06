/**
 * The Strata runtime's launch contract (ADR-0045 §7–§8).
 *
 * Two field facts this file pins:
 *
 *  1. `strata.exe` is a stdin worker that exits 2 on any unknown flag (`--port`
 *     included), so the leg is the vendor front-end (`serve/server.py`).
 *  2. The front-end reads a run config whose contents ARE the engine command
 *     line. That config is GENERATED here. The front-end and the data
 *     directory live under the gateway home (`<ocrHome>/strata/runtime` and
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
  inplaceMtpDrafts,
  matchPack,
  normalizeStrataProfile,
  resolveStrataLayout,
  setStrataCatalogForTests,
  strataConfigPath,
  strataEngineArgs,
  strataPackTarget,
  strataRuntimeDir,
} from '../../src/local/strata.js';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import { buildGguf } from '../helpers/gguf-builder.js';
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
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.OCR_HOME;
  else process.env.OCR_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function workspace(options?: { slug?: string; modelDir?: string; fileName?: string; withPack?: boolean }): StrataFixture {
  const fixture = makeStrataWorkspace(options);
  fixtures.push(fixture);
  return fixture;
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

  test('a workspace that is not on disk is reported by artefact, not by asking for a directory', () => {
    const orphan = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-orphan-'));
    extraRoots.push(orphan);
    const modelPath = path.join(orphan, 'loose-model.gguf');
    fs.writeFileSync(modelPath, '');
    const resolved = resolveStrataLayout({ modelPath });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.missing.join(' ')).toContain(strataRuntimeDir());
    expect(resolved.reason).toContain('generated here');
  });

  test('a pack is matched by the model folder name, and a tie is reported not broken', () => {
    const ws = workspace();
    const packs = path.join(ws.dataRoot, 'packs');
    expect(matchPack(packs, ws.modelPath).pack).toBe(ws.pack);

    // Two packs sharing every token: the guess would run the wrong weights.
    const rival = path.join(packs, 'swift-iq2_xs');
    fs.mkdirSync(rival, { recursive: true });
    fs.writeFileSync(path.join(rival, 'dense.bin'), '');
    fs.writeFileSync(path.join(rival, 'native_experts.txt'), '');
    const tied = matchPack(packs, path.join(ws.dataRoot, 'models', 'merged', 'iq2_xs-unnamed-00001-of-00002.gguf'));
    expect(tied.pack).toBeUndefined();
    expect(tied.ambiguous?.length).toBe(2);
  });

  test('a pack without the completion marker is not a pack (ADR-0045 §9)', () => {
    // iq_pack.py publishes native_experts.txt LAST; a directory with weights
    // but no marker is a half-written pack (an interrupted build) and must
    // never match — the engine would load a truncated weight set.
    const ws = workspace();
    fs.rmSync(path.join(ws.pack, 'native_experts.txt'));
    expect(matchPack(path.join(ws.dataRoot, 'packs'), ws.modelPath).pack).toBeUndefined();
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    // Everything else resolved, so the missing pack is the buildable case.
    expect(resolved.buildable).toBe(true);
  });

  test('a model file anywhere uses the gateway runtime (ADR-0045 §13)', () => {
    const ws = workspace();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-outside-'));
    extraRoots.push(outside);
    const outsideModel = path.join(outside, 'moe-model', 'moe.gguf');
    fs.mkdirSync(path.dirname(outsideModel), { recursive: true });
    fs.writeFileSync(outsideModel, '');
    const resolved = resolveStrataLayout({ modelPath: outsideModel });
    // The front-end resolved. Only the pack is missing: this folder name
    // matches nothing under the gateway data dir, which is the buildable case.
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.missing.join(' ')).not.toContain('serve/server.py');
    expect(resolved.buildable).toBe(true);
    expect(ws.workspace).toBe(strataRuntimeDir());
  });

  test('a setup pin to a real front-end overrides the gateway runtime', async () => {
    workspace();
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
      const modelPath = path.join(getOcrHomeDir(), 'strata', 'data', 'models', 'abl-IQ2_XS', 'x.gguf');
      const legs = await STRATA_RUNTIME.legs!(
        {
          runId: 'pin-1',
          modelPath,
          profile: undefined,
          port: 8000,
          host: '127.0.0.1',
          ctx: 4096,
          ngl: -1,
          options: { flashAttn: false, kvCacheQ8: true, reasoning: false, threads: 0, extraArgs: [] },
          backend: 'cuda',
          target: 'cuda13',
          binary: 'strata.exe',
        } as never,
        { allocatePort: async () => 8001 } as never,
      );
      expect(Array.isArray(legs)).toBe(true);
      if (!Array.isArray(legs)) return;
      expect(legs[0].cwd).toBe(pinWs);
      expect(legs[0].cmd).toBe(python);
    } finally {
      fs.rmSync(settingsFile, { force: true });
    }
  });
});

describe('setup card paths (ADR-0045 §13)', () => {
  test('shows the gateway directories even when the files are not there yet', () => {
    fs.rmSync(path.join(getOcrHomeDir(), 'strata', 'runtime'), { recursive: true, force: true });
    const resolved = STRATA_RUNTIME.setup?.resolve?.({});
    const workspaceDir = strataRuntimeDir();
    expect(resolved?.workspace).toBe(workspaceDir);
    expect(resolved?.dataRoot).toBe(path.join(getOcrHomeDir(), 'strata', 'data'));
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
  test('carries the engine command line: pack, shard, PLE, expert profile, draft, ctx, kv', () => {
    const ws = workspace();
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    if (!resolved.ok) throw new Error(resolved.reason);
    const args = strataEngineArgs({ layout: resolved.layout, modelPath: ws.modelPath, ctx: 32768, kv: 'int8' });
    expect(args.slice(0, 6)).toEqual(['--pack', ws.pack, '--native', ws.modelPath, '--ple-gguf', ws.modelPath]);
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
      resources: { mode: 'work', reserveMib: 1536, ramKeepGib: 7 },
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
      resources: { mode: 'performance', reserveMib: 1024 },
    });
    expect((perf.args as string[])[(perf.args as string[]).indexOf('--vram-reserve-mib') + 1]).toBe('1024');
    expect(perf.env).toBeUndefined();

    // The switch is unknown: the engine's own defaults stand, no flag invented.
    const none = buildStrataConfig({ layout: resolved.layout, modelPath: ws.modelPath, engineExe: 'strata.exe', ctx: 4096, kv: 'int8' });
    expect(none.args as string[]).not.toContain('--vram-reserve-mib');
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
  const moeMeta = { ok: true as const, arch: 'qwen4exp', layers: 48, experts: 512 };

  test('serves a MoE whose workspace resolves, with NO profile at all', () => {
    // The complaint this rule answers: a supported model must not be shown as
    // "needs setup" because the operator declined to type a directory.
    const orphan = STRATA_RUNTIME.serves({ modelPath: 'loose/moe.gguf', meta: moeMeta as never, profile: undefined });
    expect(orphan.serves).toBe(false);
    expect(orphan.family).toBe(true);
    expect(orphan.needsSetup).toBeUndefined();
    expect(orphan.reason).toContain('serve/server.py');

    const ws = workspace();
    const ready = STRATA_RUNTIME.serves({ modelPath: ws.modelPath, meta: moeMeta as never, profile: undefined });
    expect(ready.serves).toBe(true);
    expect(ready.family).toBe(true);
  });

  test('still refuses a dense checkpoint by name', () => {
    const ws = workspace();
    const verdict = STRATA_RUNTIME.serves({ modelPath: ws.modelPath, meta: { ok: true, arch: 'llama', experts: 0 } as never, profile: undefined });
    expect(verdict.serves).toBe(false);
    expect(verdict.reason).toContain('dense');
  });

  test('an UNREADABLE header is reported as such, never as "dense"', () => {
    // The wrong shard (shard 2, a truncated download) or a foreign file used to
    // come back as "declares no routed experts", sending the operator hunting for
    // a different MODEL when the real cause was the FILE. The two verdicts ask
    // for different fixes, so they are separate answers.
    const ws = workspace();
    const unreadable = STRATA_RUNTIME.serves({ modelPath: ws.modelPath, meta: { ok: false, reason: 'truncated' } as never, profile: undefined });
    expect(unreadable.serves).toBe(false);
    expect(unreadable.reason).toContain('header could not be read');
    expect(unreadable.reason).toContain('truncated');
    expect(unreadable.reason).not.toContain('dense');

    const missing = STRATA_RUNTIME.serves({ modelPath: ws.modelPath, meta: null, profile: undefined });
    expect(missing.serves).toBe(false);
    expect(missing.reason).toContain('header could not be read');
    expect(missing.reason).not.toContain('dense');
  });

  test('one leg, no vision sidecar: server.py owns the encoder', async () => {
    const ws = workspace();
    const legs = await STRATA_RUNTIME.legs!(
      {
        runId: 'run-1',
        modelPath: ws.modelPath,
        profile: undefined,
        port: 8000,
        host: '127.0.0.1',
        ctx: 4096,
        ngl: -1,
        options: { flashAttn: false, kvCacheQ8: true, reasoning: false, threads: 0, extraArgs: [] },
        backend: 'cuda',
        target: 'cuda13',
        binary: path.join(path.dirname(ws.workspace), 'engine', 'strata.exe'),
      } as never,
      { allocatePort: async () => 8001 } as never
    );
    expect(Array.isArray(legs)).toBe(true);
    if (!Array.isArray(legs)) return;
    expect(legs).toHaveLength(1);
    expect(legs[0].aux).toBe(false);
    expect(legs[0].port).toBe(8000);
    expect(legs[0].cmd).toBe(ws.python);
    expect(legs[0].cwd).toBe(ws.workspace);
    expect(legs[0].args[0]).toBe(ws.entry);
    expect(legs[0].args.slice(1, 4)).toEqual(['--engine', 'strata', '--config']);
    const configPath = legs[0].args[4];
    expect(path.basename(configPath)).toBe('abl-iq2_xs-ctx4096.json');
    // The engine flags live in the generated config — the front-end never sees them.
    expect(legs[0].args).not.toContain('--pack');
    expect(legs[0].args).not.toContain('-ngl');

    // ...and the file it points at is on disk with the engine argv inside.
    const written = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { args: string[]; cwd: string };
    expect(written.cwd).toBe(ws.workspace);
    expect(written.args[0]).toBe('--pack');
    expect(written.args[written.args.indexOf('--max-context') + 1]).toBe('4096');
  });

  test('a dead control is not advertised', () => {
    // ngl/threads/flashAttn/kv all live in the generated config; spec/vision
    // stay offered (the engine's profile owns how "off" is expressed), and
    // `resources` says the console's switch reaches this engine's flags.
    expect(STRATA_RUNTIME.accepts).toEqual({ ngl: false, threads: false, flashAttn: false, kv: false, reasoning: false, spec: true, vision: true, resources: true });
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

  test('an unresolvable layout declares nothing (no pack, no estimate)', () => {
    const ws = workspace({ withPack: false });
    const decl = STRATA_RUNTIME.profile!.describe(undefined, 4096, true, { modelPath: ws.modelPath } as never);
    expect(decl).toEqual({ argv: [], features: [] });
  });
});

describe('pack building (ADR-0045 §9)', () => {
  const moeMeta = { ok: true as const, arch: 'qwen4exp', layers: 48, experts: 512 };

  test('a workspace whose only gap is the pack is buildable, and the verdict carries the offer', () => {
    const ws = workspace({ withPack: false });
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.buildable).toBe(true);
    expect(resolved.missing.join(' ')).toContain('built pack');

    const verdict = STRATA_RUNTIME.serves({ modelPath: ws.modelPath, meta: moeMeta as never, profile: undefined });
    expect(verdict.serves).toBe(false);
    expect(verdict.family).toBe(true);
    expect(verdict.buildable).toBe(true);
  });

  test('no packer on disk, no build offer', () => {
    const ws = workspace({ withPack: false });
    fs.rmSync(path.join(ws.workspace, 'tools', 'iq_pack.py'));
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.buildable).toBeUndefined();
  });

  test('a pack tie is an operator decision, never a build trigger', () => {
    // Building publishes under the exact-match name, which would silently pick
    // a winner between two equally-matching packs — so a tie is refused, not
    // built over.
    const ws = workspace({ withPack: false });
    const packs = path.join(ws.dataRoot, 'packs');
    for (const name of ['swift-iq2_xs', 'abl-merged-iq2_xs']) {
      const dir = path.join(packs, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'dense.bin'), '');
      fs.writeFileSync(path.join(dir, 'native_experts.txt'), '');
    }
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.buildable).toBeUndefined();
  });

  test('the build leg is the workspace packer writing the exact-match pack dir', async () => {
    const ws = workspace({ withPack: false });
    const legs = await STRATA_RUNTIME.build!({ jobId: 'build-1', modelPath: ws.modelPath, profile: undefined });
    expect(Array.isArray(legs)).toBe(true);
    if (!Array.isArray(legs)) return;
    // One REQUIRED leg (the pack). A draft-layer chain follows only when the
    // workspace ships those vendor tools — the fixture does not.
    expect(legs).toHaveLength(1);
    expect(legs[0].cmd).toBe(ws.python);
    expect(legs[0].cwd).toBe(ws.workspace);
    expect(legs[0].args).toEqual([
      path.join(ws.workspace, 'tools', 'iq_pack.py'),
      '--gguf', ws.modelPath,
      '--out', ws.pack,
    ]);
    // A build serves nothing: no port.
    expect(legs[0].port).toBeUndefined();
  });

  test('the draft layer rides AFTER the pack when its tools are present', async () => {
    const ws = workspace({ withPack: false });
    fs.rmSync(path.join(ws.dataRoot, 'mtp', 'rt', 'experts.bin'), { force: true });
    for (const tool of ['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py']) {
      fs.writeFileSync(path.join(ws.workspace, 'tools', tool), '');
    }
    const legs = await STRATA_RUNTIME.build!({ jobId: 'build-1b', modelPath: ws.modelPath, profile: undefined });
    expect(Array.isArray(legs)).toBe(true);
    if (!Array.isArray(legs)) return;
    // The pack is what the model needs; the draft layer only makes it faster,
    // so it never precedes (nor replaces) the required step.
    expect(legs.map((leg) => leg.name)).toEqual(['pack', 'mtp-fetch', 'mtp-pack', 'mtp-rt']);
    expect(legs.every((leg) => typeof leg.skipIf === 'function')).toBe(true);
  });

  test('an unresolvable workspace refuses the build by naming what is missing', async () => {
    const orphan = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-orphan-'));
    extraRoots.push(orphan);
    const modelPath = path.join(orphan, 'loose-model.gguf');
    fs.writeFileSync(modelPath, '');
    const legs = await STRATA_RUNTIME.build!({ jobId: 'build-2', modelPath, profile: undefined });
    expect(Array.isArray(legs)).toBe(false);
    if (Array.isArray(legs)) return;
    expect(legs.error).toContain('serve/server.py');
  });
});

/**
 * A family the engine reads IN PLACE (its own-path layout). The vendor's
 * own-path install packs no weights at all: it writes the tokenizer and starts
 * the engine on the GGUF with the architecture named. Modelling that as "not
 * installable" refused a family Strata runs natively, so this pins the three
 * consequences: no pack requirement, a tokenizer-only build, and an argv with
 * no `--pack`.
 */
describe('a family read in place (no pack)', () => {
  const MODEL = 'Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf';
  const catalog = {
    families: [
      {
        id: 'qwen36',
        title: 'Qwen3.6-35B-A3B',
        by: 'Qwen',
        about: '',
        layout: { kind: 'gguf-inplace' as const, arch: 'qwen35moe', mtp: 2 },
        models: [
          {
            id: 'UD-Q4_K_XL',
            about: '',
            repo: 'unsloth/Qwen3.6-35B-A3B-MTP-GGUF',
            files: [{ path: MODEL, size: 22_853_663_008, sha256: 'c'.repeat(64) }],
            downloadBytes: 22_853_663_008,
          },
        ],
      },
    ],
  };

  test('the spec switch turns the in-place draft depth off too', () => {
    // `--mtp N` on an own-path family is the draft depth INSIDE the file, and
    // the spec switch answers the same question — `off` must not leave the
    // engine drafting anyway.
    const inplace = { kind: 'gguf-inplace' as const, arch: 'qwen35moe', mtp: 2 };
    expect(inplaceMtpDrafts(inplace, 'auto')).toBe(2);
    expect(inplaceMtpDrafts(inplace, 'mtp')).toBe(2);
    expect(inplaceMtpDrafts(inplace, 'off')).toBeUndefined();
    // A family that declares no depth has none, and only this layout has one.
    expect(inplaceMtpDrafts({ kind: 'gguf-inplace' as const }, 'auto')).toBeUndefined();
    expect(inplaceMtpDrafts({ kind: 'gguf-pack' as const }, 'auto')).toBeUndefined();
    expect(inplaceMtpDrafts({ kind: 'ready-pack' as const, roles: ['pack'] }, 'auto')).toBeUndefined();
  });

  test('the launch needs the tokenizer, not a pack, and offers the build', () => {
    const ws = workspace({ modelDir: 'qwen36-UD-Q4_K_XL', fileName: MODEL, withPack: false });
    // The prepared directory is the model's own folder (the vendor's convention),
    // not the fixture's default pack name.
    const prepared = strataPackTarget(ws.dataRoot, ws.modelPath);
    // The build offer is the tokenizer TOOL being there: without it the gateway
    // cannot prepare the family and must not promise a build.
    fs.writeFileSync(path.join(ws.workspace, 'tools', 'strata_tokenizer.py'), '');
    setStrataCatalogForTests(catalog as never);
    const resolved = resolveStrataLayout({ modelPath: ws.modelPath });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    // The missing artefact is the PREPARED TOKENIZER, and the engine can build it.
    expect(resolved.missing.join(' ')).toContain('tokenizer');
    expect(resolved.buildable).toBe(true);

    // A HALF-written tokenizer is not prepared: the vendor's tool writes
    // vocab.json first, so a crash right after it leaves a directory its own
    // presence check would accept. All four files one complete run writes are
    // required, and the refusal names the missing ones.
    fs.mkdirSync(path.join(prepared, 'tokenizer'), { recursive: true });
    fs.writeFileSync(path.join(prepared, 'tokenizer', 'vocab.json'), '{}');
    const partial = resolveStrataLayout({ modelPath: ws.modelPath });
    expect(partial.ok).toBe(false);
    if (partial.ok) return;
    expect(partial.missing.join(' ')).toContain('merges.txt');
    expect(partial.buildable).toBe(true);

    for (const name of ['merges.txt', 'token_type.json', 'tokenizer.json']) {
      fs.writeFileSync(path.join(prepared, 'tokenizer', name), '');
    }
    const ready = resolveStrataLayout({ modelPath: ws.modelPath });
    expect(ready.ok).toBe(true);
    if (!ready.ok) return;
    const args = strataEngineArgs({
      layout: ready.layout,
      modelPath: ws.modelPath,
      ctx: 32768,
      kv: 'int8',
      kind: 'gguf-inplace',
      mtpDrafts: 2,
    });
    expect(args.slice(0, 2)).toEqual(['--native', ws.modelPath]);
    expect(args).not.toContain('--pack');
    expect(args).not.toContain('--ple-gguf');
    expect(args[args.indexOf('--mtp') + 1]).toBe('2');
    expect(args[args.indexOf('--max-context') + 1]).toBe('32768');

    // The config names the architecture: without it the engine reads a
    // qwen35moe file as Flash-Next and refuses it.
    const config = buildStrataConfig({
      layout: ready.layout,
      modelPath: ws.modelPath,
      engineExe: 'strata.exe',
      ctx: 32768,
      kv: 'int8',
      layoutKind: 'gguf-inplace',
      arch: 'qwen35moe',
      mtpDrafts: 2,
    });
    expect(config.arch).toBe('qwen35moe');
    expect(config.args as string[]).not.toContain('--pack');
  });

  test('the build is the workspace tokenizer tool, not the packer', async () => {
    const ws = workspace({ modelDir: 'qwen36-UD-Q4_K_XL', fileName: MODEL, withPack: false });
    fs.writeFileSync(path.join(ws.workspace, 'tools', 'strata_tokenizer.py'), '');
    setStrataCatalogForTests(catalog as never);
    const legs = await STRATA_RUNTIME.build!({ jobId: 'build-3', modelPath: ws.modelPath, profile: undefined });
    expect(Array.isArray(legs)).toBe(true);
    if (!Array.isArray(legs)) return;
    expect(legs).toHaveLength(1);
    expect(legs[0].args).toEqual([
      path.join(ws.workspace, 'tools', 'strata_tokenizer.py'),
      '--gguf', ws.modelPath,
      '--out', strataPackTarget(ws.dataRoot, ws.modelPath),
    ]);
    expect(legs[0].name).toBe('tokenizer');
    expect(legs[0].port).toBeUndefined();
  });

  test('a RENAMED file is still that family: the architecture decides', async () => {
    // The vendor switches to its own path from the file's ARCHITECTURE, so a
    // renamed or self-imported copy must not fall back to `gguf-pack` and get
    // packed by a tool that family has no use for.
    const ws = workspace({ modelDir: 'my-copy', fileName: 'renamed-model.gguf', withPack: false });
    fs.writeFileSync(
      ws.modelPath,
      buildGguf([
        { key: 'general.architecture', type: 'string', value: 'qwen35moe' },
        { key: 'qwen35moe.block_count', type: 'uint32', value: 40 },
        { key: 'qwen35moe.expert_count', type: 'uint32', value: 256 },
      ])
    );
    fs.writeFileSync(path.join(ws.workspace, 'tools', 'strata_tokenizer.py'), '');
    setStrataCatalogForTests(catalog as never);
    const legs = await STRATA_RUNTIME.build!({ jobId: 'build-4', modelPath: ws.modelPath, profile: undefined });
    expect(Array.isArray(legs)).toBe(true);
    if (!Array.isArray(legs)) return;
    expect(path.basename(legs[0].args[0])).toBe('strata_tokenizer.py');
  });

  test('an own-path family never fetches the Flash-Next draft layer', async () => {
    // The vendor's own note: this family has "no separate MTP draft layer …
    // drafts with the file's own MTP block". Building one anyway would spend
    // ~5 GB on a drafter the launch never reads.
    const ws = workspace({ modelDir: 'qwen36-UD-Q4_K_XL', fileName: MODEL, withPack: false });
    fs.writeFileSync(path.join(ws.workspace, 'tools', 'strata_tokenizer.py'), '');
    for (const tool of ['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py']) {
      fs.writeFileSync(path.join(ws.workspace, 'tools', tool), '');
    }
    fs.rmSync(path.join(ws.dataRoot, 'mtp', 'rt', 'experts.bin'), { force: true });
    setStrataCatalogForTests(catalog as never);
    const legs = await STRATA_RUNTIME.build!({ jobId: 'build-5', modelPath: ws.modelPath, profile: undefined });
    expect(Array.isArray(legs)).toBe(true);
    if (!Array.isArray(legs)) return;
    expect(legs.map((leg) => leg.name)).toEqual(['tokenizer']);

    // And the verdict never advertises it as available work.
    const prepared = strataPackTarget(ws.dataRoot, ws.modelPath);
    for (const name of ['vocab.json', 'merges.txt', 'token_type.json', 'tokenizer.json']) {
      fs.mkdirSync(path.join(prepared, 'tokenizer'), { recursive: true });
      fs.writeFileSync(path.join(prepared, 'tokenizer', name), '');
    }
    const verdict = STRATA_RUNTIME.serves({
      modelPath: ws.modelPath,
      meta: { ok: true, arch: 'qwen35moe', experts: 256 } as never,
      profile: undefined,
    });
    expect(verdict.serves).toBe(true);
    expect(verdict.preparable).toBeUndefined();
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
    const args = strataEngineArgs({ layout: resolved.layout, modelPath: ws.modelPath, ctx: 32768, kv: 'int8', kind: 'ready-pack' });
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

    const legs = await STRATA_RUNTIME.build!({ jobId: 'build-6', modelPath: ws.modelPath, profile: undefined });
    expect(Array.isArray(legs)).toBe(true);
    if (!Array.isArray(legs)) return;
    // No pack step for a ready-made pack: fetch → pack → rt, in that order.
    expect(legs.map((leg) => leg.name)).toEqual(['mtp-fetch', 'mtp-pack', 'mtp-rt']);
    // Only the fetch dials the hub: it carries the market's egress env into the
    // child, while the two local tools must not (a proxy env on a packer that
    // only touches disk would be noise).
    expect(legs[0].network).toBe(true);
    expect(legs[1].network).toBeUndefined();
    expect(legs[2].network).toBeUndefined();
    expect(legs[0].args.slice(1, 4)).toEqual(['fetch', '--out', path.join(ws.dataRoot, 'mtp')]);
    expect(legs[2].args[legs[2].args.indexOf('--out') + 1]).toBe(path.join(ws.dataRoot, 'mtp', 'rt'));
    // Every step is skippable by the engine's own completion test: a finished
    // layer costs no process and a restart resumes mid-chain.
    expect(legs.every((leg) => typeof leg.skipIf === 'function')).toBe(true);
    expect(legs[2].skipIf!()).toBe(false);

    // A finished layer is not "work the engine can do" any more.
    touch(path.join(ws.dataRoot, 'mtp', 'rt', 'experts.bin'));
    expect(legs[2].skipIf!()).toBe(true);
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
    expect(STRATA_RUNTIME.resolveCtx!({ requested: 8192, profile: { maxContext: 4096 }, meta: meta as never })).toBe(4096);
  });
});
