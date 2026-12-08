/**
 * llm.asm runtime (ADR-0045): a pure x86-64 NASM + hand-written NVIDIA SASS
 * inference engine installed as SOURCE and compiled at install time by its
 * own Makefile (`llmasm/install.ts`). The launch is the facade binary
 * (`llm-asm serve <gguf> -- --host <h> --port <p>`); the facade dispatches
 * its hand-written kernel binaries by the GGUF's `general.architecture` and
 * binds an OpenAI-compatible HTTP/SSE endpoint on the port the runner hands
 * it. No launch inputs exist: the engine picks its backend and chat template
 * from the file, auto-sizes its own context to VRAM, and takes no flags the
 * gateway would want to own — so the runtime ships NO profile and NO
 * shared-control claims.
 *
 * Three contract facts are special here (ADR-0045 §3, §5):
 *  - Serving is gated PER TARGET: the vendor ships one kernel pack per ISA
 *    (`targets/*.mk`), a build for one ISA refuses to run on another, and the
 *    MoE/hybrid packs exist for SM86 only today. The install ROW's target
 *    decides which arches it serves; the gateway refuses earlier with the
 *    same verdict a live `gpu_init` would give.
 *  - `upstreamModelId`: the facade derives its advertised model id from the
 *    `--model` path it was launched with (there is no `--alias`), so the
 *    gateway's dial rewrites the upstream `model` to the registry path. The
 *    served NAME the console shows is unchanged — this is transport, not
 *    identity.
 *  - The install is required for serving (unlike llama.cpp's system fallback):
 *    a family match with no built engine refuses `front-end-required`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { LOCAL_DEFAULT_CTX } from '../../config/defaults.js';
import { installedEnginesFor } from '../engines.js';
import type { EngineDetectSummary, EngineTargetTable } from '../engines.js';
import type { EngineRuntime, EngineCatalog } from '../engine-runtime.js';
import { llmAsmTargetSpec, LLM_ASM_SERVED_ARCHES, LLM_ASM_VENDOR_TARGETS } from './install.js';

export const LLM_ASM_ENGINE_ID = 'llm-asm';

/**
 * The GPU families each ISA's kernel pack runs on, matched by NAME — the GPU
 * name is the only fact dependency detection has (`nvidia-smi` cannot be
 * asked for a compute capability). The vendor's PCI SKU table lists exactly
 * these; a newer name matching neither regex answers null (present but
 * unsupported), never a recommendation.
 */
const GA10X_NAME_RE = /rtx (20[2-9]0|30[6-9]0( ti)?|a\d{4})|rtx a[456]\d{3}|\ba(10|40)\b|a[456]000/i;
const GB20X_NAME_RE = /\brtx 50\d\d\b/i;

/** The build target this machine's GPU can run, by name. */
export function llmAsmTargetForGpu(gpuName: string): string | null {
  if (GA10X_NAME_RE.test(gpuName)) return 'sm86';
  if (GB20X_NAME_RE.test(gpuName)) return 'sm120';
  return null;
}

/**
 * The vendor's full target table with a per-machine verdict. Order is the
 * VENDOR's (production, bring-up, scaffolds, help-wanted, CPU phase) — the
 * console renders it verbatim, no client-side re-sort. Buildable rows are
 * decided by the machine facts detection already reported; every other row
 * quotes the vendor's own status, because the reason a mainstream card is
 * unsupported is a fact about the VENDOR's kernel packs, not a guess of ours.
 */
export function llmAsmTargetTable(detect: EngineDetectSummary): EngineTargetTable[] {
  const matchedTargets = detect.gpuNames
    .map(llmAsmTargetForGpu)
    .filter((target): target is string => target !== null);
  return LLM_ASM_VENDOR_TARGETS.map((row) => {
    if (!row.buildable) {
      return { id: row.id, label: row.label, state: 'no-kernels' as const, reason: `the vendor has not built this target yet: ${row.vendorStatus}` };
    }
    if (process.platform !== 'linux' || process.arch !== 'x64') {
      return { id: row.id, label: row.label, state: 'unusable' as const, reason: 'llm-asm is a static Linux x86-64 ELF that drives NVIDIA GPUs directly — it does not run on this platform' };
    }
    if (!detect.nvidia) {
      return { id: row.id, label: row.label, state: 'unusable' as const, reason: 'no NVIDIA GPU was detected on this machine — every llm-asm target writes SASS to a specific silicon class' };
    }
    if (!matchedTargets.includes(row.id)) {
      const other = matchedTargets[0];
      return {
        id: row.id,
        label: row.label,
        state: 'unusable' as const,
        reason: other
          ? `this machine's NVIDIA card runs the ${other} kernel pack — the ${row.label} build targets different silicon`
          : 'the NVIDIA card on this machine matches no target\'s SKU table — hand-written SASS cannot run on silicon the vendor did not encode for',
      };
    }
    return { id: row.id, label: row.label, state: 'installable' as const, reason: row.vendorStatus };
  });
}

/**
 * The install row that can serve `arch`: a build for one ISA refuses to run
 * on another — `gpu_init` attaches only its build's compute class — so the
 * ROW's target decides which arches it serves, not the engine as a whole. A
 * row whose binaries left the disk is not a build.
 */
export function llmAsmServingRow(arch: string): { target: string; binaries: string[] } | null {
  for (const row of installedEnginesFor(LLM_ASM_ENGINE_ID)) {
    const spec = llmAsmTargetSpec(row.target);
    if (!spec || !spec.servedArches[arch]) continue;
    for (const binary of row.binaries) {
      if (path.basename(binary).toLowerCase() === 'llm-asm') {
        if (fs.existsSync(binary)) return { target: row.target, binaries: row.binaries };
        break;
      }
    }
  }
  return null;
}

/**
 * The Qwen4 flagship's PLE N-gram table rides the download as the split's
 * SECOND file (unsloth ships `*-00001-of-00002` = weights and
 * `*-00002-of-00002` = the PLE GGUF — the same bytes behind every quant), and
 * the kernel must be TOLD its path (`--ple-gguf`): the vendor's loader does no
 * sibling discovery of its own. Matched beside the launch anchor by unsloth's
 * split naming, then by a literal `ple` in the name; absent = launch without
 * the table, which is the vendor's own `.no_ple` path (the kernel continues,
 * the PLE features degrade). One `readdir` per spawn plan — a local directory,
 * never a scan.
 */
function llmAsmPlePath(modelPath: string): string | null {
  try {
    const dir = path.dirname(modelPath);
    const anchor = path.basename(modelPath);
    const anchorStem = anchor.replace(/-00001-of-\d+\.gguf$/i, '');
    const siblings = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.gguf') && f !== anchor);
    const split = anchorStem !== anchor
      ? siblings.find((f) => f.toLowerCase().startsWith(anchorStem.toLowerCase()) && /-00002-of-\d+\.gguf$/i.test(f))
      : undefined;
    const ple = split ?? siblings.find((f) => /ple/i.test(f));
    return ple ? path.join(dir, ple) : null;
  } catch {
    return null;
  }
}

export const LLM_ASM_RUNTIME: EngineRuntime = {
  placement: 'engine',
  accepts: {
    ngl: false,
    threads: false,
    flashAttn: false,
    kv: false,
    reasoning: false,
    spec: false,
    vision: false,
  },
  serves({ meta }) {
    if (process.platform !== 'linux' || process.arch !== 'x64') {
      return {
        serves: false,
        family: false,
        reason: 'llm-asm is a static Linux x86-64 ELF that drives NVIDIA GPUs directly — it does not run on this platform',
      };
    }
    const arch = meta?.arch;
    if (!arch) {
      return {
        serves: false,
        family: false,
        reason: 'the file has no readable GGUF architecture header — llm-asm dispatches its kernels by general.architecture',
      };
    }
    if (!LLM_ASM_SERVED_ARCHES[arch]) {
      return {
        serves: false,
        family: false,
        reason: `the '${arch}' architecture has no llm-asm kernel set (served: ${Object.keys(LLM_ASM_SERVED_ARCHES).join(', ')})`,
      };
    }
    if (!llmAsmServingRow(arch)) {
      return {
        serves: false,
        family: true,
        code: 'front-end-required',
        reason: `no built llm-asm target serves '${arch}' — install a target whose kernel pack covers it (SM86/Ampere carries the full set) on the engines page (source build, needs nasm + binutils)`,
      };
    }
    return { serves: true, family: true };
  },
  resolveCtx({ requested, meta }) {
    const cap = meta?.maxCtx;
    if (requested > 0 && cap) return Math.min(requested, cap);
    if (requested > 0) return requested;
    return cap ?? LOCAL_DEFAULT_CTX;
  },
  async spawnPlan(facts) {
    // ONE process: the facade resolves its kernel binaries by its own
    // location and /proc/self/exe sibling lookup, dispatches by the GGUF
    // architecture, and binds the endpoint the runner polls. Nothing derives:
    // no profile, no generated config, no sidecars.
    const args = ['serve', facts.modelPath, '--', '--host', facts.host, '--port', String(facts.port)];
    // The Qwen4 flagship's PLE N-gram table must be handed to the kernel BY
    // PATH (`--ple-gguf`, a backend arg after `--`): the vendor's loader does
    // no sibling discovery of its own.
    const ple = llmAsmPlePath(facts.modelPath);
    if (ple) args.push('--ple-gguf', ple);
    return [{
      key: facts.runId,
      cmd: facts.binary,
      args,
      cwd: path.dirname(facts.binary),
      aux: false,
      port: facts.port,
    }];
  },
  upstreamModelId({ modelPath }) {
    return modelPath;
  },
  catalog: () => LLM_ASM_CATALOG,
};

const LLM_ASM_CATALOG: EngineCatalog = {
  // Version pinned to the commits the catalogue rows were verified against
  // (vendor README @ main; unsloth GGUF repos at each row's pinned revision).
  version: '2026-12.1',
  families: [
    {
      id: 'qwen4-35b-moe',
      title: 'Qwen4-35B-A3B',
      by: 'Qwen; GGUFs by Unsloth',
      about: 'The vendor\'s flagship (150 tok/s bare-metal, 64K ctx in 22 GB on an RTX 3090 — the same qwen35 hybrid kernel pack dispatches `qwen4exp`). The download is unsloth\'s two-file split: the second file IS the 11 GiB PLE N-gram table (`per_layer_token_embd.weight`, identical sha across every quant), and the runtime hands it to the kernel with `--ple-gguf` on launch.',
      license: 'Apache-2.0',
      tags: ['chat', 'reasoning'],
      layout: { kind: 'gguf-inplace', arch: 'qwen4exp' },
      models: [
        {
          id: 'UD-IQ4_XS',
          about: 'The quantization the vendor\'s published Qwen4 benchmarks used (weights + PLE table; 64K ctx fits a 24 GB card).',
          repo: 'unsloth/Qwen4-35B-A3B-GGUF',
          revision: '252c8a4e6592fd0e6e9a603f0230eb55eddcbe5c',
          files: [
            { path: 'UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf', size: 20516282464, sha256: '9ac1d6d207656af457571f7acd06896f0af1a71c40cd14ea1c99d2c1d2bd1832' },
            { path: 'UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf', size: 11520258240, sha256: '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4' },
          ],
          downloadBytes: 32036540704,
          requires: ['nvidia'],
        },
      ],
    },
    {
      id: 'qwen35-moe',
      title: 'Qwen3.5-35B-A3B',
      by: 'Qwen; GGUFs by Unsloth',
      about: 'The hybrid Gated DeltaNet MoE llm-asm is fastest on — the engine\'s own benchmarks ran this family on a 24 GB Ampere card. MoE/hybrid kernel packs exist for the SM86 (Ampere) target only. Single-file GGUFs; the facade selects the qwen3 chat template.',
      license: 'Apache-2.0',
      tags: ['chat', 'reasoning'],
      layout: { kind: 'gguf-inplace', arch: 'qwen35moe' },
      models: [
        {
          id: 'UD-IQ4_XS',
          about: 'Unsloth dynamic 4-bit — the smallest file that fits a 12 GB card.',
          repo: 'unsloth/Qwen3.5-35B-A3B-GGUF',
          revision: 'bc014a17be43adabd7066b7a86075ff935c6a4e2',
          files: [{ path: 'Qwen3.5-35B-A3B-UD-IQ4_XS.gguf', size: 17486174848, sha256: '745def087c9ec34d12a94eb9b31eb52dba958b36def510b7e8f6f2e6bf1be123' }],
          downloadBytes: 17486174848,
          requires: ['nvidia'],
        },
        {
          id: 'Q4_K_M',
          about: 'The quantization llm-asm\'s published benchmarks used (20.5 GiB, 64K ctx on an RTX 3090).',
          repo: 'unsloth/Qwen3.5-35B-A3B-GGUF',
          revision: 'bc014a17be43adabd7066b7a86075ff935c6a4e2',
          files: [{ path: 'Qwen3.5-35B-A3B-Q4_K_M.gguf', size: 22016023168, sha256: '3b46d1066bc91cc2d613e3bc22ce691dd77e6f0d33c9060690d24ce6de494375' }],
          downloadBytes: 22016023168,
          requires: ['nvidia'],
        },
        {
          id: 'Q8_0',
          about: 'Near-lossless 8-bit — needs a 40 GB card.',
          repo: 'unsloth/Qwen3.5-35B-A3B-GGUF',
          revision: 'bc014a17be43adabd7066b7a86075ff935c6a4e2',
          files: [{ path: 'Qwen3.5-35B-A3B-Q8_0.gguf', size: 36903139968, sha256: '3808866c016ab02b4adb26b873f7008a2cdd2c0704a39704050119ab0631db46' }],
          downloadBytes: 36903139968,
          requires: ['nvidia'],
        },
      ],
    },
    {
      id: 'qwen3-30b-moe',
      title: 'Qwen3-30B-A3B',
      by: 'Qwen; GGUFs by Unsloth',
      about: 'The classic Qwen3 MoE, served through llm-asm\'s multi-arch backend (SM86/Ampere target only). Single-file GGUFs only — the facade refuses split archives.',
      license: 'Apache-2.0',
      tags: ['chat', 'reasoning'],
      layout: { kind: 'gguf-inplace', arch: 'qwen3moe' },
      models: [
        {
          id: 'Q4_K_M',
          about: 'Fits a 24 GB card with room for context.',
          repo: 'unsloth/Qwen3-30B-A3B-GGUF',
          revision: 'd5b1d57bd0b504ac62ae6c725904e96ef228dc74',
          files: [{ path: 'Qwen3-30B-A3B-Q4_K_M.gguf', size: 18556686912, sha256: '9f1a24700a339b09c06009b729b5c809e0b64c213b8af5b711b3dbdfd0c5ba48' }],
          downloadBytes: 18556686912,
          requires: ['nvidia'],
        },
        {
          id: 'Q8_0',
          about: 'Near-lossless; needs a 40 GB card.',
          repo: 'unsloth/Qwen3-30B-A3B-GGUF',
          revision: 'd5b1d57bd0b504ac62ae6c725904e96ef228dc74',
          files: [{ path: 'Qwen3-30B-A3B-Q8_0.gguf', size: 32483932736, sha256: 'a68fe7343b0c64567bde18e9292f05e9dc47f6cc4afb2225acbe74c220ff022a' }],
          downloadBytes: 32483932736,
          requires: ['nvidia'],
        },
      ],
    },
    {
      id: 'qwen3-dense',
      title: 'Qwen3 (dense)',
      by: 'Qwen',
      about: 'Dense Qwen3 sizes for smaller cards — served by the dense kernel pack on both the SM86 (Ampere) and SM120 (Blackwell) targets.',
      license: 'Apache-2.0',
      tags: ['chat', 'reasoning'],
      layout: { kind: 'gguf-inplace', arch: 'qwen3' },
      models: [
        {
          id: '0.6B Q8_0',
          about: 'Tiny; the engine\'s own CPU-vs-GPU comparisons ran this size.',
          repo: 'Qwen/Qwen3-0.6B-GGUF',
          revision: '23749fefcc72300e3a2ad315e1317431b06b590a',
          files: [{ path: 'Qwen3-0.6B-Q8_0.gguf', size: 639446688, sha256: '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031' }],
          downloadBytes: 639446688,
          requires: ['nvidia'],
        },
        {
          id: '4B Q4_K_M',
          about: 'Fits a 4 GB card.',
          repo: 'Qwen/Qwen3-4B-GGUF',
          revision: 'bc640142c66e1fdd12af0bd68f40445458f3869b',
          files: [{ path: 'Qwen3-4B-Q4_K_M.gguf', size: 2497280256, sha256: '7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5' }],
          downloadBytes: 2497280256,
          requires: ['nvidia'],
        },
        {
          id: '4B Q8_0',
          about: 'Near-lossless; needs an 8 GB card.',
          repo: 'Qwen/Qwen3-4B-GGUF',
          revision: 'bc640142c66e1fdd12af0bd68f40445458f3869b',
          files: [{ path: 'Qwen3-4B-Q8_0.gguf', size: 4280404704, sha256: '8c2f07f26af9747e41988551106f149b03eb9b5cb6df636027b6bf6278473300' }],
          downloadBytes: 4280404704,
          requires: ['nvidia'],
        },
        {
          id: '8B Q4_K_M',
          about: 'Fits an 8 GB card.',
          repo: 'Qwen/Qwen3-8B-GGUF',
          revision: '7c41481f57cb95916b40956ab2f0b139b296d974',
          files: [{ path: 'Qwen3-8B-Q4_K_M.gguf', size: 5027783488, sha256: 'd98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785' }],
          downloadBytes: 5027783488,
          requires: ['nvidia'],
        },
      ],
    },
    {
      id: 'llama3',
      title: 'Llama 3 8B Instruct',
      by: 'Meta; GGUFs by NousResearch',
      about: 'The dense llama3 reference — proves the dense kernel pack with a non-Qwen tokenizer and chat template (SM86 and SM120 targets).',
      license: 'llama3',
      tags: ['chat'],
      layout: { kind: 'gguf-inplace', arch: 'llama' },
      models: [
        {
          id: 'Q4_K_M',
          about: 'Fits an 8 GB card.',
          repo: 'NousResearch/Meta-Llama-3-8B-Instruct-GGUF',
          revision: '422a28c8cd64f06b20c13687e1ac39c503adc6ca',
          files: [{ path: 'Meta-Llama-3-8B-Instruct-Q4_K_M.gguf', size: 4921246944, sha256: '57b26bac2df51111affec600077708de06133b8f49e697723672657c7cbe3b9c' }],
          downloadBytes: 4921246944,
          requires: ['nvidia'],
        },
      ],
    },
  ],
};
