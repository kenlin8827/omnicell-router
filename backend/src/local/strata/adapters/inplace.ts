/**
 * `gguf-inplace` — a GGUF the engine reads AS IT IS, on its own engine path.
 *
 * The vendor's own-path install runs `strata_tokenizer.py` and writes no
 * weights: the launch names the GGUF itself, the architecture the engine
 * switches its path on, and its `--mtp N` depth. Requiring a pack here would
 * refuse a family the engine runs natively.
 */
import path from 'node:path';
import { controlsFor, profileFields } from '../fields.js';
import {
  findLibDirs,
  findMtp,
  isFile,
  inplaceMtpDrafts,
  resolveMmproj,
  strataPackTarget,
} from '../helpers.js';
import type { StrataArgPlan, StrataBuildStep, StrataLayoutAdapter, StrataLayoutContext, StrataLayoutResult } from '../types.js';

/** The four files one COMPLETE `strata_tokenizer.py` run writes. */
const TOKENIZER_PARTS = ['vocab.json', 'merges.txt', 'token_type.json', 'tokenizer.json'] as const;

function tokenizerComplete(dir: string): boolean {
  return TOKENIZER_PARTS.every((name) => isFile(path.join(dir, name)));
}

function resolve(ctx: StrataLayoutContext): StrataLayoutResult {
  const { workspace, entry, python, dataRoot, modelPath, profile } = ctx;
  const packDir = strataPackTarget(dataRoot, modelPath);
  const tokenizer = path.join(packDir, 'tokenizer');
  // The vendor's tool writes vocab.json FIRST and then the rest, so a run
  // interrupted after the first write leaves a directory its own presence gate
  // would accept while the engine still lacks merges/types. All four are what
  // one complete run produces (chat_template.jinja is conditional, so it is
  // not required), and requiring them is what makes "prepared" mean prepared.
  const absent = TOKENIZER_PARTS.filter((name) => !isFile(path.join(tokenizer, name)));
  if (absent.length > 0) {
    const tokenizerTool = path.join(workspace, 'tools', 'strata_tokenizer.py');
    return {
      ok: false,
      missing: [`the tokenizer prepared from this GGUF (packs/<model>/tokenizer: ${absent.join(', ')})`],
      ...(isFile(tokenizerTool) ? { buildable: true } : {}),
      reason: `This model runs on Strata's own engine path (no pack), and its tokenizer is incomplete in ${tokenizer}: ${absent.join(', ')}.`,
    };
  }
  const mtp = findMtp(dataRoot, profile);
  const mmproj = resolveMmproj({ dataRoot, profile, modelPath, discover: true });
  const engineExe = ctx.binary;
  const visionExe = engineExe
    ? path.join(path.dirname(engineExe), process.platform === 'win32' ? 'strata-vision.exe' : 'strata-vision')
    : undefined;
  return {
    ok: true,
    layout: {
      workspace,
      entry,
      python,
      dataRoot,
      pack: packDir,
      modelName: path.basename(packDir).toLowerCase(),
      libDirs: findLibDirs(workspace),
      tokenizer,
      ...(mtp ? { mtp } : {}),
      ...(mmproj ? { mmproj } : {}),
      ...(engineExe ? { engineExe } : {}),
      ...(visionExe && isFile(visionExe) ? { visionExe } : {}),
    },
  };
}

export const INPLACE_ADAPTER: StrataLayoutAdapter = {
  kind: 'gguf-inplace',
  resolve,
  args: (_layout, _family, opts): StrataArgPlan => ({
    args: ['--native', opts.modelPath, '--prefill', 'auto'],
    // Its own path keeps every expert it can on the card and drafts with the
    // block inside the file; there is no pack to give a `--spec` window to.
    ...(opts.mtpDrafts != null ? { mtpDrafts: opts.mtpDrafts } : {}),
    ctxFlag: '--max-context',
    kv: true,
  }),
  weightsStep: (ctx, jobId, prepared): StrataBuildStep | null => {
    const toolPath = path.join(ctx.workspace, 'tools', 'strata_tokenizer.py');
    if (!isFile(toolPath)) return { error: `cannot prepare this model — the tool is missing: ${toolPath}` };
    return {
      cmd: ctx.python,
      args: [toolPath, '--gguf', ctx.modelPath, '--out', strataPackTarget(ctx.dataRoot, ctx.modelPath)],
      cwd: ctx.workspace,
      key: `${jobId}:tokenizer`,
      aux: false,
      name: 'tokenizer',
      skipIf: prepared,
    };
  },
  prepared: (ctx) => tokenizerComplete(path.join(strataPackTarget(ctx.dataRoot, ctx.modelPath), 'tokenizer')),
  tokenizerStep: () => null,
  drafts: {
    // An own-path family has no separate MTP draft layer: it drafts with the
    // block inside its own file, so fetching the Flash-Next drafter would spend
    // ~5 GB on weights the launch never reads (the vendor's own comment).
    buildable: () => false,
    steps: () => [],
  },
  controls: () => controlsFor({ kv: true, spec: true, vision: true }),
  // Only `off` is this family's: the depth is the catalog's, and the drafter is
  // the block inside the file, not a mode the front-end picks.
  fields: () => profileFields({ drafting: ['off'], kv: true, vision: true }),
  configExtras: (family, drafting) => {
    if (!family || family.layout.kind !== 'gguf-inplace') return {};
    const mtpDrafts = inplaceMtpDrafts(family.layout, drafting);
    return {
      ...(family.layout.arch ? { arch: family.layout.arch } : {}),
      ...(mtpDrafts != null ? { mtpDrafts } : {}),
    };
  },
};
