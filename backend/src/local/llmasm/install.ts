/**
 * llm.asm (alesha-pro/llm.asm) — the source-build half of the engine.
 *
 * The vendor publishes NO release binaries: the repository is the
 * distribution, and `make -C 00-engine` compiles the static ELF binaries
 * (`llm-asm`, `asm-llm-server`, `asm-llm-gpu`, `qwen35`, `multi-arch`) with
 * nothing but `nasm` + GNU `ld` — no C toolchain, no CUDA toolkit. The
 * gateway therefore installs the source archive and runs the engine's own
 * build as the installer's declared `postInstall` step (ADR-0045 §5); every
 * toolchain fact is probed here, never assumed.
 *
 * The produced binaries drive NVIDIA GPUs directly through `/dev/nvidia*`
 * NVRM ioctls — a Linux-only, x86-64-only surface, one BUILD per ISA (the
 * SM86 pack is re-encoded for SM120 at build time; see the target table
 * below). Nothing here softens that: a non-matching host or ISA is refused
 * by name.
 */
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { InstallEvent } from '../install.js';
/**
 * The build targets the vendor's Makefile can produce TODAY — one row per
 * `targets/*.mk` manifest in the repository. This table is the ADAPTATION
 * point: a vendor port (SM89 Ada is scaffolded, RDNA3/Xe are help-wanted)
 * lands here as data, never as a new branch. What the gateway will NOT do is
 * declare a target the kernels cannot run: hand-written SASS is silicon-exact,
 * and an install that can never serve is the failure ADR-0045 refuses.
 */
export interface LlmAsmTargetSpec {
  /** Gateway target id (the install record's `target`). */
  id: string;
  /** The vendor Makefile's TARGET= spelling. */
  makeTarget: string;
  /** Binaries a COMPLETE build of this target leaves in `bin/`. The vendor's
   *  per-target `UNPORTED_BINS` never appear here (`qwen35` / `multi-arch` are
   *  left out of LINUX_BINS on gb20x), and the build is only DONE when every
   *  one of these exists. */
  requiredBinaries: readonly string[];
  /** The `general.architecture` values this ISA's kernel pack dispatches. The
   *  facade refuses any other arch at gpu_init — the gateway refuses earlier,
   *  with the same verdict a live gpu_init would give. */
  servedArches: Readonly<Record<string, true>>;
}

export const LLM_ASM_TARGET_SPECS: Readonly<Record<string, LlmAsmTargetSpec>> = {
  // NVIDIA Ampere GA10x — PRODUCTION per the vendor: full kernel set (dense,
  // multi-arch MoE, qwen35 hybrid), bare-metal verified.
  sm86: {
    id: 'sm86',
    makeTarget: 'nvidia-ga10x',
    requiredBinaries: ['llm-asm', 'asm-llm-server', 'asm-llm-gpu', 'qwen35', 'multi-arch'],
    servedArches: { qwen2: true, qwen3: true, qwen3moe: true, llama: true, qwen35: true, qwen35moe: true, qwen4exp: true },
  },
  // NVIDIA Blackwell GB20x — LINUX-STATIC bring-up, validated on an RTX 5090
  // (PORTING_SM120.md): the SM86 pack is re-encoded at build time via
  // -DSASS_SM120. Dense only — qwen35/multi-arch are UNPORTED_BINS.
  sm120: {
    id: 'sm120',
    makeTarget: 'nvidia-gb20x',
    requiredBinaries: ['llm-asm', 'asm-llm-server', 'asm-llm-gpu'],
    servedArches: { qwen2: true, qwen3: true, llama: true },
  },
};

export function llmAsmTargetSpec(target: string): LlmAsmTargetSpec | null {
  return LLM_ASM_TARGET_SPECS[target] ?? null;
}

/** Every arch ANY declared target dispatches (the family badge's ceiling). */
export const LLM_ASM_SERVED_ARCHES: Readonly<Record<string, true>> = Object.fromEntries(
  Object.values(LLM_ASM_TARGET_SPECS).flatMap((spec) => Object.keys(spec.servedArches).map((arch) => [arch, true as const]))
);

/**
 * The vendor's FULL target table, ordered as their own README presents it —
 * including the ISAs whose kernel pack is NOT written yet and the CPU phase.
 * Declared, never hidden: the console says WHY a mainstream card or a CPU-only
 * box is unsupported instead of showing nothing. `buildable` mirrors
 * `TARGET_SPECS`; everything else is the vendor's own status, quoted.
 */
export interface LlmAsmVendorTarget {
  id: string;
  label: string;
  buildable: boolean;
  vendorStatus: string;
}

export const LLM_ASM_VENDOR_TARGETS: readonly LlmAsmVendorTarget[] = [
  { id: 'sm86', label: 'NVIDIA Ampere (SM86)', buildable: true, vendorStatus: 'the vendor\'s production target — full kernel set (dense, MoE, hybrid), bare-metal verified' },
  { id: 'sm120', label: 'NVIDIA Blackwell (SM120)', buildable: true, vendorStatus: 'Linux-static bring-up — dense kernels only, validated on an RTX 5090' },
  { id: 'sm89', label: 'NVIDIA Ada (SM89)', buildable: false, vendorStatus: 'scaffold only — the kernel pack is not written (the vendor asks for a PR)' },
  { id: 'rdna3', label: 'AMD RDNA3', buildable: false, vendorStatus: 'help wanted — no kernel pack' },
  { id: 'xe', label: 'Intel Arc (Xe-HPG)', buildable: false, vendorStatus: 'help wanted — no kernel pack' },
  { id: 'cpu', label: 'CPU', buildable: false, vendorStatus: 'the vendor\'s CPU phase runs Qwen3-0.6B as a standalone demo binary — it is not wired into the serve facade the gateway launches' },
];



const BUILD_TIMEOUT_MS = 30 * 60_000;
const BUILD_LOG_TAIL = 40;

/** Where the unpacked source tree's `00-engine` lives: the installer may hoist
 *  the archive's single root (`llm.asm-<sha>/`) onto the install directory. */
export function locateSourceTree(installDir: string): string | null {
  const direct = path.join(installDir, '00-engine');
  if (fs.existsSync(path.join(direct, 'Makefile'))) return direct;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(installDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const nested = path.join(installDir, entry.name, '00-engine');
    if (fs.existsSync(path.join(nested, 'Makefile'))) return nested;
  }
  return null;
}

/** The first build tool the source build needs and this host lacks, or null. */
export async function missingBuildTool(): Promise<string | null> {
  for (const [tool, args, apt] of [
    ['nasm', ['-v'], 'nasm'],
    ['ld', ['--version'], 'binutils'],
  ] as const) {
    if (!await toolAnswers(tool, args)) return apt;
  }
  return null;
}

function toolAnswers(tool: string, args: readonly string[]): Promise<boolean> {
  // ES2022 lib (backend tsconfig): Promise.withResolvers is unavailable — executor form.
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(tool, [...args], { stdio: 'ignore', windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      resolve(ok && child.exitCode === 0);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      done(false);
    }, 10_000);
    child.once('error', () => done(false));
    child.once('exit', (code) => done(code === 0));
  });
}

/**
 * Compile the unpacked source with the engine's own Makefile. Output streams
 * to the install stream as `build-log` events; a failure carries the log tail
 * so the operator sees the compiler's own words, not a bare "build failed".
 */
export async function buildLlmAsmSource(ctx: {
  installDir: string;
  /** The install's gateway target id — the Makefile TARGET comes from its
   *  spec, never from a constant: one build per ISA, re-encoded at build time. */
  target: string;
  emit: (event: InstallEvent) => void;
  signal?: AbortSignal;
}): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
  const spec = llmAsmTargetSpec(ctx.target);
  if (!spec) {
    return { ok: false, code: 'build-failed', error: `'${ctx.target}' is not a llm-asm build target this gateway declares` };
  }
  const tool = await missingBuildTool();
  if (tool) {
    return {
      ok: false,
      code: 'build-toolchain-missing',
      error: `the llm.asm source build needs '${tool}' on PATH — install it (e.g. apt install ${tool}) and retry the install`,
    };
  }
  const tree = locateSourceTree(ctx.installDir);
  if (!tree) {
    return { ok: false, code: 'source-tree-missing', error: `no 00-engine Makefile under ${ctx.installDir} — the source archive did not unpack as expected` };
  }

  const log: string[] = [];
  const push = (line: string): void => {
    log.push(line);
    if (log.length > 400) log.splice(0, log.length - 400);
    ctx.emit({ type: 'build-log', line });
  };
  const exit = await runMake({ tree, makeTarget: spec.makeTarget, emit: push, ...(ctx.signal ? { signal: ctx.signal } : {}) });

  if (exit.timedOut) {
    return { ok: false, code: 'build-failed', error: `the llm.asm build did not finish within ${Math.round(BUILD_TIMEOUT_MS / 60_000)} minutes and was stopped` };
  }
  if (ctx.signal?.aborted) return { ok: false, code: 'download-aborted', error: 'install cancelled' };
  if (exit.code !== 0) {
    const tail = log.slice(-BUILD_LOG_TAIL).join('\n');
    return { ok: false, code: 'build-failed', error: `make exited ${exit.code ?? 'abnormally'}\n${tail}` };
  }
  // The build is only DONE when the binaries actually exist — a make that
  // "succeeds" without producing them would leave an install whose every
  // launch answers binary-missing.
  const binDir = path.join(tree, 'bin');
  const missing = spec.requiredBinaries.filter((name) => {
    try { return !fs.statSync(path.join(binDir, name)).isFile(); } catch { return true; }
  });
  if (missing.length > 0) {
    return { ok: false, code: 'build-failed', error: `the build finished but bin/ is missing ${missing.join(', ')}` };
  }
  return { ok: true };
}

function runMake(ctx: {
  tree: string;
  makeTarget: string;
  emit: (line: string) => void;
  signal?: AbortSignal;
}): Promise<{ code: number | null; timedOut: boolean }> {
  // ES2022 lib (backend tsconfig): Promise.withResolvers is unavailable — executor form.
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn('make', ['-C', ctx.tree, `TARGET=${ctx.makeTarget}`], {
        cwd: ctx.tree,
        windowsHide: true,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    } catch (err) {
      ctx.emit(`spawn make failed: ${err instanceof Error ? err.message : String(err)}`);
      resolve({ code: -1, timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      resolve({ code: null, timedOut: true });
    }, BUILD_TIMEOUT_MS);
    ctx.signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      resolve({ code: null, timedOut: false });
    }, { once: true });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    // One partial-line buffer per stream; whatever a stream left unterminated
    // when make exits is flushed below.
    const partials = new Map<NodeJS.ReadableStream, string>();
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      stream.setEncoding('utf8');
      partials.set(stream, '');
      stream.on('data', (chunk: string) => {
        let partial = partials.get(stream) ?? '';
        partial += chunk;
        const lines = partial.split('\n');
        partial = lines.pop() ?? '';
        partials.set(stream, partial);
        for (const line of lines) if (line.trim()) ctx.emit(line);
      });
    }
    child.once('error', (err) => {
      clearTimeout(timer);
      ctx.emit(`make failed: ${err.message}`);
      resolve({ code: -1, timedOut: false });
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      for (const partial of partials.values()) {
        if (partial.trim()) ctx.emit(partial);
      }
      resolve({ code, timedOut: false });
    });
  });
}
