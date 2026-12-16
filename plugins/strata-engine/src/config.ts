/**
 * The generated run config — the file the vendor front-end reads, which IS the
 * engine command line (ADR-0045 §2, §8). The gateway writes it; the operator
 * supplies nothing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { strataHomeDir } from './host.js';
import { resourceEnv, type ResourcePlan } from './resources.js';
import { strataDraftBackend } from './helpers.js';
import { strataEngineArgs } from './registry.js';
import type { StrataKv, StrataLayout } from './types.js';

/** Where the generated configs live — our home, never inside the vendor tree. */
export function strataConfigDir(): string {
  return path.join(strataHomeDir(), 'configs');
}

/** The config path for one (model, ctx) pair — stable, so a re-launch reuses it. */
export function strataConfigPath(layout: StrataLayout, ctx: number): string {
  return path.join(strataConfigDir(), `${layout.modelName}-ctx${ctx}.json`);
}

/**
 * Build the vendor config object. Everything the old console asked for is
 * derived here. `exe` is the engine binary this gateway installed.
 */
export function buildStrataConfig(input: {
  layout: StrataLayout;
  modelPath: string;
  /** The engine binary this gateway installed. */
  engineExe: string;
  ctx: number;
  kv: StrataKv;
  /** The config's `parallel` (2-8); absent = one request at a time. */
  parallel?: number;
  /** The operator-chosen served name (ADR-0044 §7); absent = the pack's name. */
  servedName?: string;
  /** `auto` lets the front-end pick. `mtp` / `dflash2` name that drafter.
   *  `off` is the operator's spec switch. */
  drafting?: 'auto' | 'mtp' | 'dflash2' | 'off';
  /** Planner backend of the installed build (`cuda` / `rocm` / `sycl`). */
  engineBackend?: string;
  /** The console's resource switch, as the numbers it writes (resources.ts). */
  resources?: ResourcePlan | null;
  /** `arch` — the shape engine's own dispatch key, written by the shape
   *  adapter's `configExtras` (`qwen4exp_q4_lite`, …). A ready-made pack needs
   *  none: its argv names every role file directly. */
  arch?: string;
  extraArgs?: string[];
}): Record<string, unknown> {
  const { layout, modelPath } = input;
  const servedName = input.servedName ?? layout.modelName;
  const drafting = input.drafting ?? 'auto';
  const family = input.engineBackend ? strataDraftBackend(input.engineBackend) : undefined;
  const config: Record<string, unknown> = {
    exe: layout.engineExe ?? input.engineExe,
    args: strataEngineArgs({
      layout,
      modelPath,
      ctx: input.ctx,
      kv: input.kv,
      resources: input.resources ?? null,
      extraArgs: input.extraArgs,
    }),
    cwd: layout.workspace,
    model_name: servedName,
    // The front-end reads this at every start and rewrites the drafter flags
    // for this GPU, this file and the drafter packs that exist. Absent, it
    // still defaults to auto; writing it keeps the operator's "off" from
    // being ignored.
    drafting,
    // The vendor dispatches a shape family's start by `arch` (and by the
    // program's name); naming it here keeps the config the engine's own.
    ...(input.arch ? { arch: input.arch } : {}),
    // Which engine this build is. On a machine with two vendors' cards, the
    // front-end otherwise scores the idle card and picks the drafter for it.
    ...(family ? { backend: family } : {}),
    log: path.join(strataConfigDir(), `${layout.modelName}.log`),
    lib_dirs: layout.libDirs,
  };
  if (drafting === 'off') config.mtp = false;
  // The GENERAL engine reads `env` from its run config (server.py merges it
  // into the engine's environment), so its RAM-keep figure needs no second
  // file. The q4-lite host never reads this name — its figure rides the args
  // as `--ram-reserve-mib` (registry.ts), and `resourceEnv` leaves it out.
  const env = resourceEnv(input.resources ?? null);
  if (Object.keys(env).length > 0) config.env = env;
  // `parallel` is a SERVER-level key: server.py translates it into the
  // engine's `--batch N` itself (and says when the engine clamps it). Writing
  // --batch into args directly would bypass the server's own bookkeeping
  // (#465, parallel_args()).
  if (input.parallel !== undefined) config.parallel = input.parallel;
  if (layout.tokenizer) config.tokenizer = layout.tokenizer;
  // The encoder is `server.py`'s child; without a projector there is no vision
  // block at all, so a text-only model never pays for the encoder. This block
  // exists for the general `strata` program only: a shape engine reads its
  // projector itself (`--vision <file>` in the args above) and ships no
  // `strata-vision` to point a child at.
  if (layout.visionExe && layout.mmproj) {
    config.vision = { exe: layout.visionExe, mmproj: layout.mmproj, model: modelPath };
  }
  return config;
}

/** Write the config and return its path. Errors surface as the launch error. */
export function writeStrataConfig(input: {
  layout: StrataLayout;
  modelPath: string;
  engineExe: string;
  ctx: number;
  kv: StrataKv;
  parallel?: number;
  /** The operator-chosen served name (ADR-0044 §7); absent = the pack's name. */
  servedName?: string;
  drafting?: 'auto' | 'mtp' | 'dflash2' | 'off';
  engineBackend?: string;
  /** The console's resource switch, as the numbers it writes (resources.ts). */
  resources?: ResourcePlan | null;
  /** `arch` — the shape engine's own dispatch key (see `buildStrataConfig`). */
  arch?: string;
  extraArgs?: string[];
}): { ok: true; path: string } | { ok: false; error: string } {
  const target = strataConfigPath(input.layout, input.ctx);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(buildStrataConfig(input), null, 1), 'utf8');
  } catch (err) {
    return { ok: false, error: `cannot write the generated Strata config at ${target}: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true, path: target };
}
