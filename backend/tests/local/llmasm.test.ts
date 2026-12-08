/**
 * llm-asm engine (ADR-0045 §3, §5): the contract is pinned here because every
 * fact is a silent production bug when it drifts.
 *
 *  - `serves()` gates on platform (Linux x64 — a static ELF that drives NVIDIA
 *    GPUs directly), the GGUF architecture, and a BUILT install (the repo ships
 *    source, not binaries; `postInstall` compiles it). A family match without
 *    an install must refuse `front-end-required`, never claim readiness.
 *  - `upstreamModelId` rewrites the dial's `model` to the weights PATH: the
 *    facade derives its advertised id from the `--model` argv it was launched
 *    with and there is no `--alias`. The served name stays untouched.
 *  - `recommendTarget` answers by GPU NAME only: GA10x Ampere → `sm86`,
 *    GB20x Blackwell (RTX 50xx) → `sm120` — SASS is silicon-exact, so a card
 *    matching neither table is present-but-unsupported, and recommending it
 *    would install a build that can never serve.
 *  - The catalog is single-file GGUFs only (the facade refuses split shards),
 *    every row verified against the Hub (size + sha256) at the time it was
 *    written, every row `requires: ['nvidia']`.
 */
import '../helpers/sandbox-home.js';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import {
  engineById,
  writeInstalledEngines,
} from '../../src/local/engines.js';
import { LOCAL_DEFAULT_CTX } from '../../src/config/defaults.js';
import {
  buildLlmAsmSource,
  locateSourceTree,
  LLM_ASM_TARGET_SPECS,
} from '../../src/local/llmasm/install.js';
import { LLM_ASM_RUNTIME } from '../../src/local/llmasm/runtime.js';
import type { GgufMeta } from '../../src/local/gguf.js';

const REAL_PLATFORM = process.platform;
const REAL_ARCH = process.arch;

function asLinuxX64(): void {
  (process as { platform: string }).platform = 'linux';
  (process as { arch: string }).arch = 'x64';
}

function restoreHost(): void {
  (process as { platform: string }).platform = REAL_PLATFORM;
  (process as { arch: string }).arch = REAL_ARCH;
}

const meta = (arch?: string, maxCtx?: number): GgufMeta | null =>
  arch ? { ok: true, arch, ...(maxCtx != null ? { maxCtx } : {}) } : { ok: false, reason: 'not-gguf' };

function fakeInstall(binPath: string): void {
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  fs.writeFileSync(binPath, '#!/bin/sh\n');
  writeInstalledEngines({
    'llm-asm:sm86': {
      engine: 'llm-asm',
      version: 'abc1234',
      target: 'sm86',
      installDir: path.dirname(path.dirname(path.dirname(binPath))),
      binaries: [binPath],
      installedAt: Date.now(),
    },
  });
}

describe('llm-asm engine contract', () => {
  let binPath: string;

  beforeAll(() => {
    binPath = path.join(getOcrHomeDir(), 'engines', 'llm-asm', 'abc1234-sm86', '00-engine', 'bin', 'llm-asm');
  });

  afterAll(() => {
    restoreHost();
    writeInstalledEngines({});
  });

  test('registration carries the source-build facts', () => {
    const engine = engineById('llm-asm');
    expect(engine).not.toBeNull();
    expect(engine!.binaryNames).toEqual(['llm-asm']);
    expect(engine!.descriptionKey).toBe('localModels.descLlmAsm');
    // ONE declared asset: the source archive; the binaries exist only after
    // the postInstall build.
    const matched = engine!.matchAssets({ platform: 'linux', arch: 'x64', targetId: 'sm86', tag: 'abc1234', assets: [`llm-asm-abc1234-source.tar.gz`] });
    expect(matched).toEqual({ assets: ['llm-asm-abc1234-source.tar.gz'], version: 'abc1234' });
    // The target exists ONLY on Linux x64 — a Windows or arm64 host gets no
    // install chip at all, not an install that refuses at launch.
    expect(engine!.targets('win32', 'x64')).toEqual([]);
    expect(engine!.targets('linux', 'arm64')).toEqual([]);
    expect(engine!.targets('linux', 'x64').map((t) => t.id)).toEqual(Object.keys(LLM_ASM_TARGET_SPECS));
    expect(typeof engine!.postInstall).toBe('function');
  });

  test('recommendTarget answers by GPU name: Ampere to sm86, RTX 50xx to sm120, unlisted cards to null', () => {
    const engine = engineById('llm-asm')!;
    asLinuxX64();
    expect(engine.recommendTarget!({ platform: 'linux', arch: 'x64', nvidia: true, cudaMajor: 12, amdRocm: false, vulkan: false, gpuNames: ['NVIDIA GeForce RTX 3090'] })).toBe('sm86');
    expect(engine.recommendTarget!({ platform: 'linux', arch: 'x64', nvidia: true, cudaMajor: 12, amdRocm: false, vulkan: false, gpuNames: ['NVIDIA GeForce RTX 3060 Ti'] })).toBe('sm86');
    // A newer NVIDIA card is present but the SM86 SASS cannot run on it:
    // nothing is recommended, rather than an install that can never serve.
    expect(engine.recommendTarget!({ platform: 'linux', arch: 'x64', nvidia: true, cudaMajor: 13, amdRocm: false, vulkan: false, gpuNames: ['NVIDIA GeForce RTX 4090'] })).toBeNull();
    // The GB20x Blackwell build exists (dense only, verified on an RTX 5090)
    // and is recommended by name.
    expect(engine.recommendTarget!({ platform: 'linux', arch: 'x64', nvidia: true, cudaMajor: 13, amdRocm: false, vulkan: false, gpuNames: ['NVIDIA GeForce RTX 5090'] })).toBe('sm120');
    expect(engine.recommendTarget!({ platform: 'linux', arch: 'x64', nvidia: true, cudaMajor: 13, amdRocm: false, vulkan: false, gpuNames: ['NVIDIA GeForce RTX 5080'] })).toBe('sm120');
    // An unlisted NVIDIA card (Hopper, Blackwell datacenter) is present but
    // runs no target: nothing is recommended.
    expect(engine.recommendTarget!({ platform: 'linux', arch: 'x64', nvidia: true, cudaMajor: 12, amdRocm: false, vulkan: false, gpuNames: ['NVIDIA H100'] })).toBeNull();
    // No NVIDIA stack, or not a Linux x64 host at all.
    expect(engine.recommendTarget!({ platform: 'linux', arch: 'x64', nvidia: false, cudaMajor: 0, amdRocm: true, vulkan: true, gpuNames: [] })).toBeNull();
    expect(engine.recommendTarget!({ platform: 'win32', arch: 'x64', nvidia: true, cudaMajor: 12, amdRocm: false, vulkan: false, gpuNames: ['NVIDIA GeForce RTX 3090'] })).toBeNull();
    expect(engine.recommendTarget!({ platform: 'darwin', arch: 'arm64', nvidia: false, cudaMajor: 0, amdRocm: false, vulkan: false, gpuNames: [] })).toBeNull();
  });

  test('targetTable declares the vendor\'s FULL list with a per-machine verdict, in vendor order', () => {
    const engine = engineById('llm-asm')!;
    asLinuxX64();
    // An RTX 3090: SM86 installable, SM120 present-but-wrong-silicon, the
    // vendor's scaffolds and the CPU phase named, never hidden.
    const rows = engine.targetTable!({ platform: 'linux', arch: 'x64', nvidia: true, cudaMajor: 12, amdRocm: false, vulkan: false, gpuNames: ['NVIDIA GeForce RTX 3090'] });
    expect(rows.map((row) => row.id)).toEqual(['sm86', 'sm120', 'sm89', 'rdna3', 'xe', 'cpu']);
    expect(rows[0]).toMatchObject({ state: 'installable' });
    expect(rows[1].state).toBe('unusable');
    expect(rows[1].reason).toContain('sm86');
    for (const row of rows.slice(2)) expect(row.state).toBe('no-kernels');
    expect(rows[5].reason).toContain('Qwen3-0.6B');
    // An RTX 5090 flips the verdict: the dense-only build is the installable one.
    const blackwell = engine.targetTable!({ platform: 'linux', arch: 'x64', nvidia: true, cudaMajor: 13, amdRocm: false, vulkan: false, gpuNames: ['NVIDIA GeForce RTX 5090'] });
    expect(blackwell[0].state).toBe('unusable');
    expect(blackwell[1]).toMatchObject({ id: 'sm120', state: 'installable' });
    // No NVIDIA stack at all: every buildable row is unusable by name.
    const noGpu = engine.targetTable!({ platform: 'linux', arch: 'x64', nvidia: false, cudaMajor: 0, amdRocm: false, vulkan: true, gpuNames: [] });
    expect(noGpu.filter((row) => row.state === 'unusable').map((row) => row.id)).toEqual(['sm86', 'sm120']);
    // An NVIDIA card the SKU tables do not know: present, but nothing runs it.
    const unknownCard = engine.targetTable!({ platform: 'linux', arch: 'x64', nvidia: true, cudaMajor: 12, amdRocm: false, vulkan: false, gpuNames: ['NVIDIA H100'] });
    expect(unknownCard.filter((row) => row.state === 'unusable').map((row) => row.id)).toEqual(['sm86', 'sm120']);
    expect(unknownCard[0].reason).toContain('SKU');
    restoreHost();
  });

  test('serves() refuses a non-Linux-x64 host by name', () => {
    (process as { platform: string }).platform = 'win32';
    const verdict = LLM_ASM_RUNTIME.serves({ modelPath: '/m/Qwen3-30B-A3B-Q4_K_M.gguf', meta: meta('qwen3moe') });
    expect(verdict.serves).toBe(false);
    expect(verdict.family).toBe(false);
    expect(verdict.reason).toContain('Linux x86-64');
    restoreHost();
  });

  test('serves() gates on the GGUF architecture the kernels were written for', () => {
    asLinuxX64();
    const refused = LLM_ASM_RUNTIME.serves({ modelPath: '/m/Llama-4-Scout-Q4_K_M.gguf', meta: meta('llama4') });
    expect(refused.serves).toBe(false);
    expect(refused.family).toBe(false);
    expect(refused.reason).toContain('llama4');
    // Not a readable GGUF at all.
    const unreadable = LLM_ASM_RUNTIME.serves({ modelPath: '/m/weights.bin', meta: meta() });
    expect(unreadable.serves).toBe(false);
    expect(unreadable.family).toBe(false);
    restoreHost();
  });

  test('a family match with no built install refuses front-end-required', () => {
    asLinuxX64();
    writeInstalledEngines({});
    const verdict = LLM_ASM_RUNTIME.serves({ modelPath: '/m/Qwen3-30B-A3B-Q4_K_M.gguf', meta: meta('qwen3moe') });
    expect(verdict.serves).toBe(false);
    expect(verdict.family).toBe(true);
    expect(verdict.code).toBe('front-end-required');
    expect(verdict.reason).toContain('no built llm-asm target');
    restoreHost();
  });

  test('a built install serves every architecture the facade dispatches', () => {
    asLinuxX64();
    fakeInstall(binPath);
    for (const arch of ['qwen2', 'qwen3', 'qwen3moe', 'llama', 'qwen35', 'qwen35moe']) {
      const verdict = LLM_ASM_RUNTIME.serves({ modelPath: `/m/model-${arch}.gguf`, meta: meta(arch) });
      expect(`${arch}:${verdict.serves}`).toBe(`${arch}:true`);
      expect(verdict.family).toBe(true);
    }
    // A recorded binary that left the disk is NOT a build: the row is ignored
    // and the refusal names the fix, never claims readiness.
    fs.unlinkSync(binPath);
    const gone = LLM_ASM_RUNTIME.serves({ modelPath: '/m/Qwen3-30B-A3B-Q4_K_M.gguf', meta: meta('qwen3moe') });
    expect(gone.serves).toBe(false);
    expect(gone.code).toBe('front-end-required');
    fakeInstall(binPath);
    restoreHost();
  });

  test('an install row serves only the arches ITS target re-encodes', () => {
    asLinuxX64();
    // An sm120 build: dense only — qwen35/multi-arch are the vendor's
    // UNPORTED_BINS, so the row cannot serve them.
    const sm120Bin = path.join(getOcrHomeDir(), 'engines', 'llm-asm', 'abc1234-sm120', '00-engine', 'bin', 'llm-asm');
    fs.mkdirSync(path.dirname(sm120Bin), { recursive: true });
    fs.writeFileSync(sm120Bin, '#!/bin/sh\n');
    writeInstalledEngines({
      'llm-asm:sm120': {
        engine: 'llm-asm',
        version: 'abc1234',
        target: 'sm120',
        installDir: path.dirname(path.dirname(path.dirname(sm120Bin))),
        binaries: [sm120Bin],
        installedAt: Date.now(),
      },
    });
    expect(LLM_ASM_RUNTIME.serves({ modelPath: '/m/Qwen3-8B-Q8_0.gguf', meta: meta('qwen3') }).serves).toBe(true);
    const moe = LLM_ASM_RUNTIME.serves({ modelPath: '/m/Qwen3-30B-A3B-Q4_K_M.gguf', meta: meta('qwen3moe') });
    expect(moe.serves).toBe(false);
    expect(moe.family).toBe(true);
    expect(moe.code).toBe('front-end-required');
    writeInstalledEngines({});
    restoreHost();
  });

  test('the same two arches serve again once the SM86 row exists (target decides, not the machine)', () => {
    asLinuxX64();
    fakeInstall(binPath);
    expect(LLM_ASM_RUNTIME.serves({ modelPath: '/m/Qwen3.5-35B-A3B-Q4_K_M.gguf', meta: meta('qwen35moe') }).serves).toBe(true);
    restoreHost();
  });

  test('engine-owned placement: ctx clamps to the trained ceiling, the engine auto-sizes below it', () => {
    expect(LLM_ASM_RUNTIME.placement).toBe('engine');
    expect(LLM_ASM_RUNTIME.resolveCtx!({ requested: 0, profile: null, meta: meta('qwen3moe', 65536) })).toBe(65536);
    expect(LLM_ASM_RUNTIME.resolveCtx!({ requested: 8192, profile: null, meta: meta('qwen3moe', 65536) })).toBe(8192);
    expect(LLM_ASM_RUNTIME.resolveCtx!({ requested: 131072, profile: null, meta: meta('qwen3moe', 65536) })).toBe(65536);
    // No readable header: the configured default, never 0.
    expect(LLM_ASM_RUNTIME.resolveCtx!({ requested: 0, profile: null, meta: meta() })).toBe(LOCAL_DEFAULT_CTX);
  });

  test('the spawn plan is ONE facade process carrying the endpoint the runner polls', async () => {
    const [spec] = await LLM_ASM_RUNTIME.spawnPlan!({
      runId: 'r1',
      modelPath: '/m/Qwen3-30B-A3B-Q4_K_M.gguf',
      profile: null,
      servedName: 'Qwen3-30B-A3B-Q4-K-M',
      port: 4599,
      host: '127.0.0.1',
      ctx: 65536,
      ngl: -1,
      options: { flashAttn: false, kvCacheQ8: false, reasoning: false, threads: 4, headroom: true, extraArgs: [] },
      backend: 'cuda',
      target: 'sm86',
      binary: '/opt/engines/llm-asm/abc1234-sm86/00-engine/bin/llm-asm',
    });
    // `--` separates the facade's own arguments from the forwarded server
    // options: host and port are SERVER options, passed through.
    expect(spec.args).toEqual(['serve', '/m/Qwen3-30B-A3B-Q4_K_M.gguf', '--', '--host', '127.0.0.1', '--port', '4599']);
    expect(spec.cmd).toBe('/opt/engines/llm-asm/abc1234-sm86/00-engine/bin/llm-asm');
    expect(spec.cwd).toBe(path.dirname('/opt/engines/llm-asm/abc1234-sm86/00-engine/bin/llm-asm'));
    expect(spec.aux).toBe(false);
    expect(spec.port).toBe(4599);
    expect(spec.skipIf).toBeUndefined();
    expect(spec.derived).toBeUndefined();
  });

  test('upstreamModelId rewrites the dial to the weights path (no --alias exists)', () => {
    expect(LLM_ASM_RUNTIME.upstreamModelId!({ modelPath: '/m/Qwen3.5-35B-A3B-Q4_K_M.gguf', name: 'Qwen3.5-35B-A3B' })).toBe('/m/Qwen3.5-35B-A3B-Q4_K_M.gguf');
  });

  test('no operator inputs exist: accepts are all false and there is no profile', () => {
    for (const value of Object.values(LLM_ASM_RUNTIME.accepts)) expect(value).toBe(false);
    expect(LLM_ASM_RUNTIME.profile).toBeUndefined();
    expect(LLM_ASM_RUNTIME.acceptsFor).toBeUndefined();
  });

  test('the catalog is GGUF installs, nvidia-gated, sha256-verified', () => {
    const catalog = LLM_ASM_RUNTIME.catalog!();
    expect(catalog.families.length).toBe(5);
    const ids: string[] = [];
    for (const family of catalog.families) {
      expect(family.layout.kind).toBe('gguf-inplace');
      expect(family.models.length).toBeGreaterThan(0);
      for (const model of family.models) {
        ids.push(`${family.id}/${model.id}`);
        // The facade refuses multi-shard GGUFs ("cannot read shards"): every
        // row's WEIGHTS are one file. The one exception is the Qwen4 flagship's
        // second file — not a tensor shard but the PLE N-gram GGUF the kernel
        // takes by path (`--ple-gguf`), downloaded alongside so the launch
        // finds it beside the anchor.
        expect([1, 2]).toContain(model.files.length);
        expect(model.anchor).toBeUndefined();
        expect(model.mmproj).toBeUndefined();
        expect(model.downloadBytes).toBe(model.files.reduce((sum, f) => sum + f.size, 0));
        expect(model.requires).toContain('nvidia');
        for (const file of model.files) {
          expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
        }
        expect(model.repo).toMatch(/^[\w.-]+\/[\w.-]+$/);
        expect(model.revision).toMatch(/^[0-9a-f]{40}$/);
      }
    }
    expect(new Set(ids).size).toBe(ids.length);
    // Every family's arch is one the facade actually dispatches (checked via
    // serves(): an arch with no kernel set would install forever and never run).
    asLinuxX64();
    fakeInstall(binPath);
    for (const family of catalog.families) {
      const verdict = LLM_ASM_RUNTIME.serves({ modelPath: `/m/${family.models[0].files[0].path}`, meta: meta(family.layout.arch) });
      expect(`${family.id}:${verdict.serves}:${verdict.family}`).toBe(`${family.id}:true:true`);
    }
    restoreHost();
  });

  test('spawnPlan hands the Qwen4 PLE table to the kernel by path and launches without one absent', async () => {
    asLinuxX64();
    fakeInstall(binPath);
    const base = {
      runId: 'r1', profile: undefined, servedName: 'q', port: 8080, host: '127.0.0.1',
      ctx: 8192, ngl: -1, options: {}, backend: '', target: '', binary: '/bin/llm-asm',
    } as never;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmasm-ple-'));
    try {
      // unsloth's split: shard 2 beside the anchor IS the PLE table.
      fs.writeFileSync(path.join(dir, 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf'), 'w');
      fs.writeFileSync(path.join(dir, 'Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf'), 'p');
      const withPle = await LLM_ASM_RUNTIME.spawnPlan({
        ...base, modelPath: path.join(dir, 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf'),
      }, { allocatePort: async () => 1 });
      const spec = (Array.isArray(withPle) ? withPle : [withPle as { error: string }])[0] as unknown as { args: string[] };
      const ple = spec.args[spec.args.indexOf('--ple-gguf') + 1];
      expect(ple).toBe(path.join(dir, 'Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf'));
      // No sibling: the vendor's own .no_ple path — launch without the flag.
      // A SEPARATE directory: the first case's shard 2 is still on disk beside
      // the same anchor and would be found.
      const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'llmasm-nople-'));
      try {
        fs.writeFileSync(path.join(bare, 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf'), 'w');
        const alone = await LLM_ASM_RUNTIME.spawnPlan({
          ...base, modelPath: path.join(bare, 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf'),
        }, { allocatePort: async () => 1 });
        const aloneSpec = (Array.isArray(alone) ? alone : [alone as unknown as { error: string }])[0] as unknown as { args: string[] };
        expect(aloneSpec.args).not.toContain('--ple-gguf');
      } finally {
        fs.rmSync(bare, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    restoreHost();
  });

  test('locateSourceTree survives both unpack shapes (hoisted root and archive dir)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llmasm-tree-'));
    try {
      // Hoisted: the installer flattened the archive's single root.
      fs.mkdirSync(path.join(root, 'direct', '00-engine'), { recursive: true });
      fs.writeFileSync(path.join(root, 'direct', '00-engine', 'Makefile'), 'all:\n');
      expect(locateSourceTree(path.join(root, 'direct'))).toBe(path.join(root, 'direct', '00-engine'));
      // NOT hoisted: llm.asm-<sha>/ sits one level down.
      fs.mkdirSync(path.join(root, 'flat', 'llm.asm-abc1234', '00-engine'), { recursive: true });
      fs.writeFileSync(path.join(root, 'flat', 'llm.asm-abc1234', '00-engine', 'Makefile'), 'all:\n');
      expect(locateSourceTree(path.join(root, 'flat'))).toBe(path.join(root, 'flat', 'llm.asm-abc1234', '00-engine'));
      // Nothing unpacked: null, and the build refusal names it.
      fs.mkdirSync(path.join(root, 'empty'), { recursive: true });
      expect(locateSourceTree(path.join(root, 'empty'))).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('buildLlmAsmSource refuses with the engine-facing code when nothing can build', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llmasm-build-'));
    try {
      const events: unknown[] = [];
      // A tree with no 00-engine Makefile refuses BEFORE any process runs —
      // the toolchain probe may pass or fail first (host-dependent), but the
      // refusal is one of the two declared codes either way.
      const result = await buildLlmAsmSource({ installDir: root, target: 'sm86', emit: (event) => events.push(event) });
      expect(result.ok).toBe(false);
      if (result.ok !== false) throw new Error('expected a refusal');
      expect(['build-toolchain-missing', 'source-tree-missing']).toContain(result.code);
      // And the wiring emits no build stage log lines for a refusal that
      // never reached `make`.
      const buildLines = events.filter((event) => typeof event === 'object' && event !== null && 'type' in event && event.type === 'build-log');
      expect(buildLines).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
