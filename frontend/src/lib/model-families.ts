/**
 * Model-family identity for every console model mark (installed rows, catalog cards).
 *
 * DISPLAY-ONLY derivation: every input already rides on the registry row
 * (`name`, `meta.name`, `filename`, `repo`, `meta.arch`), so the backend has
 * no `family` field and no scan-version bump. This file is the ONE matcher
 * table: `scripts/fetch-model-logos.ts` vendors one SVG per LobeHub-mapped
 * family and `model-families.test.ts` asserts every declared family has its
 * asset (vendored artwork included).
 *
 * Family means BLOODLINE, not brand. A fine-tune whose architecture is
 * `qwen35` shows the Qwen mark even when its own name says nothing (Ornith) —
 * the icon answers "what family of weights is this", which is what predicts
 * run behaviour. Keyword rules run first (the name a human reads), the GGUF
 * architecture is the fallback, and no match renders a monogram on the page.
 */

/** Artwork scale for a LobeHub glyph; vendored illustrations default to 1. */
export const DEFAULT_GLYPH_ART_SCALE = 0.78;

export interface ModelFamily {
  /** Family id — also the bundled asset stem (`<id>.svg`). */
  readonly id: string;
  /**
   * Upstream LobeHub icon stem the fetch script downloads. Absent for a family
   * whose artwork is vendored instead (checked in under the family id) because
   * the icon pack has no glyph for it.
   */
  readonly icon?: string;
  /** Vendor artwork that is illustrative (wider than tall); ModelFamilyLogo
   *  crops it to the square plate instead of letterboxing it. */
  readonly vendored?: boolean;
  /** Optional artwork scale inside the fixed plate. Defaults to 1 for a
   *  vendored illustration and `DEFAULT_GLYPH_ART_SCALE` for a LobeHub glyph.
   *  Inkling's full-bleed hero is denser than the other vendored marks, so it
   *  takes the glyph scale instead of filling the plate. */
  readonly artScale?: number;
  /** Keyword rule over `name / meta.name / filename / repo` (case-insensitive). */
  readonly pattern: RegExp;
  /** `meta.arch` prefixes that identify the family. */
  readonly arch: readonly string[];
}

export const MODEL_FAMILIES = [
  { id: 'qwen', icon: 'qwen-color', pattern: /qwen/i, arch: ['qwen'] },
  { id: 'deepseek', icon: 'deepseek-color', pattern: /deepseek/i, arch: ['deepseek'] },
  // LLaVA is a wrapper family over different bases (llama, mistral, vicuna);
  // the BASE token in the name is the bloodline, so `llava` itself is not
  // mapped here — a bare `llava` row stays unrecognized instead of guessing.
  { id: 'llama', icon: 'meta-color', pattern: /llama/i, arch: ['llama'] },
  { id: 'gemma', icon: 'gemma-color', pattern: /gemma/i, arch: ['gemma'] },
  {
    id: 'mistral',
    icon: 'mistral-color',
    pattern: /\b(?:mistral|mixtral|codestral|devstral|magistral|ministral|pixtral)/i,
    arch: ['mistral'],
  },
  // `phi` is short enough to hide inside other words (phind, graphite):
  // require a word start and refuse a following letter, while `phi-4`/`phi3`
  // still match.
  { id: 'phi', icon: 'microsoft-color', pattern: /\bphi(?![a-z])/i, arch: ['phi'] },
  { id: 'glm', icon: 'zai', pattern: /\b(?:glm|chatglm|zhipu|zai)(?![a-z])/i, arch: ['glm', 'chatglm'] },
  { id: 'kimi', icon: 'kimi-color', pattern: /\b(?:kimi|moonshot)(?![a-z])/i, arch: ['kimi', 'moonshot'] },
  { id: 'minimax', icon: 'minimax-color', pattern: /\bminimax(?![a-z])/i, arch: ['minimax'] },
  {
    id: 'gpt-oss',
    icon: 'openai',
    pattern: /\bgpt[-_. ]?oss(?![a-z])/i,
    arch: ['gpt-oss', 'gptoss', 'gpt_oss'],
  },
  { id: 'nemotron', icon: 'nvidia-color', pattern: /\bnemotron(?![a-z])/i, arch: ['nemotron'] },
  { id: 'granite', icon: 'ibm', pattern: /\bgranite(?![a-z])/i, arch: ['granite'] },
  {
    id: 'liquid',
    icon: 'liquid',
    // `liquid` matches LiquidAI (a repo owner) too; `lfm` covers the model id.
    pattern: /liquid|\blfm(?![a-z])/i,
    arch: ['lfm'],
  },

  // The rest of the open-weight mainstream. Each rule names the token a file
  // or repo actually carries; `hy4` is Hunyuan 4's shipped abbreviation, and
  // SmolLM borrows HuggingFace's mark because the lab IS the family.
  { id: 'hunyuan', icon: 'hunyuan-color', pattern: /\b(?:hunyuan|hy\d)/i, arch: ['hunyuan'] },
  { id: 'ling', icon: 'ling-color', pattern: /\bling(?![a-z])/i, arch: ['ling'] },
  { id: 'smollm', icon: 'huggingface-color', pattern: /\bsmol(?:lm|vlm)(?![a-z])/i, arch: ['smollm'] },
  { id: 'yi', icon: 'yi-color', pattern: /\byi(?![a-z])/i, arch: ['yi'] },
  { id: 'internlm', icon: 'internlm-color', pattern: /\bintern(?:lm|vl)(?![a-z])/i, arch: ['internlm'] },
  { id: 'baichuan', icon: 'baichuan-color', pattern: /\bbaichuan/i, arch: ['baichuan'] },
  { id: 'ernie', icon: 'baidu-color', pattern: /\bernie(?![a-z])/i, arch: ['ernie'] },
  { id: 'olmo', icon: 'ai2-color', pattern: /\bolmo/i, arch: ['olmo'] },
  { id: 'falcon', icon: 'tii-color', pattern: /\bfalcon/i, arch: ['falcon'] },
  {
    id: 'cohere',
    icon: 'cohere-color',
    // Cohere's two open families: Command R/A and Aya.
    pattern: /\b(?:cohere|command[-_ ]?[ar]|aya)(?![a-z])/i,
    arch: ['command', 'cohere', 'aya'],
  },
  { id: 'dbrx', icon: 'dbrx-color', pattern: /\bdbrx/i, arch: ['dbrx'] },
  { id: 'jamba', icon: 'ai21', pattern: /\bjamba/i, arch: ['jamba'] },
  { id: 'exaone', icon: 'lg-color', pattern: /\bexaone/i, arch: ['exaone'] },
  { id: 'solar', icon: 'upstage-color', pattern: /\bsolar(?![a-z])/i, arch: ['solar'] },
  { id: 'stepfun', icon: 'stepfun-color', pattern: /\bstep(?:fun|[-_ ]?\d)/i, arch: ['step'] },
  { id: 'seed', icon: 'bytedance-color', pattern: /\bseed[-_ ]?oss(?![a-z])/i, arch: ['seed_oss'] },
  { id: 'stablelm', icon: 'stability-color', pattern: /\bstablelm/i, arch: ['stablelm'] },
  { id: 'rwkv', icon: 'rwkv-color', pattern: /\brwkv/i, arch: ['rwkv'] },
  { id: 'arctic', icon: 'snowflake-color', pattern: /\barctic\b/i, arch: ['arctic'] },
  { id: 'megrez', icon: 'infinigence-color', pattern: /\bmegrez/i, arch: ['megrez'] },
  // Labs whose open line is their own pretraining, so the lab mark IS the
  // family mark. Fine-tune brands (OpenChat, Dolphin, …) stay unmapped: their
  // bloodline is the base model, and that is the icon the row must show.
  { id: 'grok', icon: 'grok', pattern: /\bgrok(?![a-z])/i, arch: ['grok'] },
  // Closed frontier lines: no open weights, but the serving provider is often
  // not the lab (OpenRouter, Bedrock, a reseller), so the MODEL must carry the
  // lab mark — a claude row must not show the host's logo. Patterns are
  // ordered so `gpt-oss` above keeps its own family and `gemini` never
  // swallows `gemma`.
  { id: 'claude', icon: 'claude-color', pattern: /\b(?:claude|anthropic)(?![a-z])/i, arch: ['claude'] },
  { id: 'gemini', icon: 'gemini-color', pattern: /\bgemini(?![a-z])/i, arch: ['gemini'] },
  // ByteDance ships two lines under different names: open-weight Seed-OSS
  // keeps its own family below, the hosted Doubao line takes the Doubao mark.
  { id: 'doubao', icon: 'doubao-color', pattern: /\bdoubao\b/i, arch: ['doubao'] },
  { id: 'sakana', icon: 'sakana-color', pattern: /\bsakana\b|\bfugu(?![a-z])/i, arch: ['sakana'] },
  { id: 'perplexity', icon: 'perplexity-color', pattern: /\bperplexity\b|\bsonar(?![a-z])/i, arch: [] },
  { id: 'reka', icon: 'reka', pattern: /\breka(?![a-z])/i, arch: ['reka'] },
  { id: 'arcee', icon: 'arcee', pattern: /\b(?:arcee|afm[-_ ]?\d)/i, arch: ['arcee'] },
  { id: 'rnj', icon: 'essentialai', pattern: /\b(?:rnj|essential[-_ ]?ai|essentialai)(?![a-z])/i, arch: ['rnj'] },
  { id: 'cerebras', icon: 'cerebras', pattern: /\bcerebras/i, arch: ['cerebras'] },
  { id: 'pangu', icon: 'huawei', pattern: /\b(?:pangu|openpangu)/i, arch: ['pangu'] },
  { id: 'mimo', icon: 'xiaomimimo', pattern: /\b(?:xiaomi[-_ ]?mimo|mimo)(?![a-z])/i, arch: ['mimo'] },
  { id: 'longcat', icon: 'longcat', pattern: /\blongcat/i, arch: ['longcat'] },
  { id: 'dots', icon: 'dotsstudio', pattern: /\bdots[.-]?llm/i, arch: ['dots'] },
  { id: 'skywork', icon: 'skywork', pattern: /\bskywork/i, arch: ['skywork'] },
  { id: 'codegeex', icon: 'codegeex', pattern: /\bcodegeex/i, arch: ['codegeex'] },
  { id: 'redpajama', icon: 'together', pattern: /\bredpajama/i, arch: ['redpajama'] },
  { id: 'molmo', icon: 'ai2-color', pattern: /\bmolmo(?![a-z])/i, arch: ['molmo'] },
  { id: 'opt', icon: 'meta-color', pattern: /\bopt[-_ ]?\d/i, arch: ['opt'] },
  // Families whose artwork the LobeHub set does not carry; the marks below
  // are vendored from each project's own published asset (NOTICE.txt).
  // MiniCPM's mark is exported tight to the glyph (its 39x40 viewBox has no
  // padding), so it takes the glyph scale instead of filling the plate.
  {
    id: 'minicpm',
    vendored: true,
    pattern: /\bminicpm(?![a-z])/i,
    arch: ['minicpm'],
    artScale: DEFAULT_GLYPH_ART_SCALE,
  },
  { id: 'starcoder', vendored: true, pattern: /\bstarcoder/i, arch: ['starcoder', 'starcoder2'] },
  { id: 'pythia', vendored: true, pattern: /\bpythia(?![a-z])/i, arch: ['pythia'] },
  {
    id: 'gptneox',
    vendored: true,
    pattern: /\b(?:gpt[-_. ]?neox|neox)(?![a-z])/i,
    arch: ['gptneox', 'gpt_neox'],
  },
  { id: 'bloom', vendored: true, pattern: /\bbloom(?![a-z])/i, arch: ['bloom'] },
  { id: 'mpt', vendored: true, pattern: /\b(?:mpt[-_ ]?\d|mosaicml)/i, arch: ['mpt'] },
  { id: 'openelm', icon: 'apple', pattern: /\bopenelm(?![a-z])/i, arch: ['openelm'] },
  { id: 'index', icon: 'bilibiliindex', pattern: /\b(?:bilibili[-_ ]?index|index[-_ ]?1\.9b)/i, arch: ['index'] },
  { id: 'gpt2', icon: 'openai', pattern: /\bgpt[-_. ]?2\b/i, arch: ['gpt2'] },
  { id: 'gptj', vendored: true, pattern: /\bgpt[-_. ]?j\b/i, arch: ['gptj'] },
  // Placed after the GPT-2/J/NeoX lines: equal-index keyword hits keep table
  // order, and those families must keep their own marks. The lookahead keeps
  // `gpt-oss` on its own family above.
  {
    id: 'gpt',
    icon: 'openai',
    pattern: /\bgpt(?![-_. ]?oss)(?![a-z])|chatgpt|\bcodex(?![a-z])|\bo[1-4](?![a-z0-9])/i,
    arch: ['gpt'],
  },
  // Thinking Machines' Inkling family has no glyph in the LobeHub pack; its
  // official family artwork (shapes only, no wordmark) is checked in as
  // inkling.svg — see NOTICE.txt for the source.
  {
    id: 'inkling',
    vendored: true,
    pattern: /\binkling(?![a-z])/i,
    arch: ['inkling'],
    artScale: DEFAULT_GLYPH_ART_SCALE,
  },
] as const satisfies readonly ModelFamily[];

export type ModelFamilyId = (typeof MODEL_FAMILIES)[number]['id'];

/**
 * Display label per family, kept separate from the matcher rows so the table
 * stays about matching. The `Record` is keyed by `ModelFamilyId`, so adding a
 * family without a label is a type error rather than a filter row showing an
 * internal id.
 */
export const MODEL_FAMILY_LABELS: Record<ModelFamilyId, string> = {
  qwen: 'Qwen',
  deepseek: 'DeepSeek',
  claude: 'Claude',
  gemini: 'Gemini',
  doubao: 'Doubao',
  sakana: 'Sakana AI',
  perplexity: 'Perplexity',
  gpt: 'GPT',
  llama: 'Llama',
  gemma: 'Gemma',
  mistral: 'Mistral',
  phi: 'Phi',
  glm: 'GLM',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  'gpt-oss': 'GPT-OSS',
  nemotron: 'Nemotron',
  granite: 'Granite',
  liquid: 'Liquid AI',
  hunyuan: 'Hunyuan',
  ling: 'Ling',
  smollm: 'SmolLM',
  yi: 'Yi',
  internlm: 'InternLM',
  baichuan: 'Baichuan',
  ernie: 'ERNIE',
  olmo: 'OLMo',
  falcon: 'Falcon',
  cohere: 'Cohere',
  dbrx: 'DBRX',
  jamba: 'Jamba',
  exaone: 'EXAONE',
  solar: 'Solar',
  stepfun: 'StepFun',
  seed: 'Seed',
  stablelm: 'StableLM',
  rwkv: 'RWKV',
  arctic: 'Arctic',
  megrez: 'Megrez',
  grok: 'Grok',
  reka: 'Reka',
  arcee: 'Arcee',
  rnj: 'Essential AI',
  cerebras: 'Cerebras',
  pangu: 'Pangu',
  mimo: 'MiMo',
  longcat: 'LongCat',
  dots: 'dots.llm',
  skywork: 'Skywork',
  codegeex: 'CodeGeeX',
  redpajama: 'RedPajama',
  molmo: 'Molmo',
  opt: 'OPT',
  minicpm: 'MiniCPM',
  starcoder: 'StarCoder',
  pythia: 'Pythia',
  gptneox: 'GPT-NeoX',
  bloom: 'BLOOM',
  mpt: 'MPT',
  openelm: 'OpenELM',
  index: 'Index',
  gpt2: 'GPT-2',
  gptj: 'GPT-J',
  inkling: 'Inkling',
};

export const modelFamilyLabel = (family: ModelFamily): string =>
  MODEL_FAMILY_LABELS[family.id as ModelFamilyId] ?? family.id;

export const modelFamilyLabelById = (id: string): string => {
  const family = MODEL_FAMILIES.find((entry) => entry.id === id);
  return family ? modelFamilyLabel(family) : id;
};

/** The row facts the matcher reads. A structural subset of `LocalInstalledModel`. */
export interface ModelIconFacts {
  name?: string;
  filename?: string;
  repo?: string;
  meta?: { arch?: string; name?: string } | null;
}

const normalize = (value: string): string =>
  value
    .toLowerCase()
    .normalize('NFKC')
    // Unicode dash variants would split `Llama‑3` / `MiniMax—M2` tokens.
    .replace(/[\u2010-\u2015\u2212]/g, '-');

/** Longest prefix first: no family prefix may shadow a longer sibling. */
const ARCH_PREFIXES = MODEL_FAMILIES.flatMap((family) =>
  family.arch.map((prefix) => ({ family, prefix }))
).sort((a, b) => b.prefix.length - a.prefix.length);

/**
 * The family a row belongs to, or null when nothing matches.
 *
 * Keyword before architecture, and among keyword hits the EARLIEST occurrence
 * wins: `DeepSeek-R1-Distill-Qwen-7B` is a DeepSeek distillation of Qwen, and
 * the leading token is the one naming the artifact. A tie keeps table order.
 */
export function modelFamily(model: ModelIconFacts): ModelFamily | null {
  const haystack = normalize(
    [model.name, model.meta?.name, model.filename, model.repo].filter(Boolean).join(' ')
  );
  let best: { family: ModelFamily; index: number } | null = null;
  if (haystack.trim()) {
    for (const family of MODEL_FAMILIES) {
      const match = family.pattern.exec(haystack);
      if (match && (best === null || match.index < best.index)) best = { family, index: match.index };
    }
  }
  if (best) return best.family;

  const arch = normalize(model.meta?.arch ?? '').trim();
  if (!arch) return null;
  for (const entry of ARCH_PREFIXES) {
    if (arch.startsWith(entry.prefix)) return entry.family;
  }
  return null;
}

/** Filter value for rows no family rule recognizes. NOT a family id. */
export const UNKNOWN_FAMILY_FILTER = '__unknown__';

/**
 * The one family-axis predicate every filter shares: `''` accepts all, the
 * unknown sentinel selects the fallback-monogram rows, and a family id selects
 * that bloodline. Keeping this here means the installed list, every market tab
 * and any future consumer can never disagree about what "Other" means.
 */
export const matchesModelFamily = (model: ModelIconFacts, filter: string): boolean => {
  if (!filter) return true;
  const family = modelFamily(model);
  return filter === UNKNOWN_FAMILY_FILTER ? family === null : family?.id === filter;
};
