/**
 * Pins the installed-models icon matcher (model-families.ts): the family a row
 * resolves to, the arch fallback that makes a brand-less fine-tune (Ornith,
 * arch qwen35) show its bloodline, the earliest-token tiebreak that keeps a
 * distillation named after its teacher, and the negative cases that would
 * otherwise silently mislabel a row. The last block pins the OTHER half of the
 * contract: every declared family has its bundled asset on disk.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchesModelFamily, MODEL_FAMILIES, modelFamily, UNKNOWN_FAMILY_FILTER, type ModelIconFacts } from './model-families';

// Vitest's root is the frontend package, so cwd IS the asset root. import.meta.url
// cannot be used here: the configured jsdom environment reports an http URL.
const LOGOS_DIR = path.resolve(process.cwd(), 'public/model-logos');

const CASES: Array<[string, ModelIconFacts, string | null]> = [
  ['qwen by name', { filename: 'Qwen3.5-9B-Q4_K_M.gguf' }, 'qwen'],
  ['qwen is case-insensitive', { filename: 'QWEN3-32B.gguf' }, 'qwen'],
  ['deepseek by name', { filename: 'DeepSeek-R1-Q4_K_M.gguf' }, 'deepseek'],
  ['llama by meta name', { meta: { name: 'Meta-Llama-3.1-8B-Instruct' } }, 'llama'],
  ['tinyllama matches the llama substring', { filename: 'TinyLlama-1.1B-Chat.gguf' }, 'llama'],
  ['llava names its base family', { filename: 'llava-v1.6-mistral-7b.gguf' }, 'mistral'],
  ['gemma by filename', { filename: 'gemma-3-27b-it-Q4_K_M.gguf' }, 'gemma'],
  ['mistral by filename', { filename: 'Mistral-7B-Instruct-v0.3.Q4_K_M.gguf' }, 'mistral'],
  ['mixtral is mistral', { filename: 'Mixtral-8x7B-v0.1.Q4_K_M.gguf' }, 'mistral'],
  ['codestral is mistral', { filename: 'Codestral-22B-v0.1.Q4_K_M.gguf' }, 'mistral'],
  ['phi by filename', { filename: 'Phi-4-mini-instruct-Q4_K_M.gguf' }, 'phi'],
  ['glm by filename', { filename: 'glm-4-9b-chat-Q4_K_M.gguf' }, 'glm'],
  ['chatglm is glm', { filename: 'chatglm3-6b-Q4_K_M.gguf' }, 'glm'],
  ['kimi by filename', { filename: 'Kimi-K2-Instruct-Q4_K_M.gguf' }, 'kimi'],
  ['moonshot is kimi', { filename: 'Moonshot-v1-8k.gguf' }, 'kimi'],
  ['minimax by filename', { filename: 'MiniMax-M2-Q4_K_M.gguf' }, 'minimax'],
  ['gpt-oss by filename', { filename: 'gpt-oss-20b-MXFP4.gguf' }, 'gpt-oss'],
  ['nemotron by filename', { filename: 'Nemotron-4-340B-Q4_K_M.gguf' }, 'nemotron'],
  ['granite by filename', { filename: 'granite-3.3-8b-instruct-Q4_K_M.gguf' }, 'granite'],
  ['lfm is liquid', { filename: 'LFM2-24B-A2B-Q4_K_M.gguf' }, 'liquid'],
  ['repo owner match', { repo: 'LiquidAI/LFM2-24B-A2B-GGUF', filename: 'LFM2-24B-A2B-Q4_K_M.gguf' }, 'liquid'],
  ['hunyuan by abbreviation', { filename: 'Hy4-Flash-Strata' }, 'hunyuan'],
  ['hunyuan by name', { filename: 'Hunyuan-7B-Q4_K_M.gguf' }, 'hunyuan'],
  ['ling by filename', { filename: 'Ling-3.2-Air-Q4_K_M.gguf' }, 'ling'],
  ['smollm by filename', { filename: 'SmolLM3-3B-Q4_K_M.gguf' }, 'smollm'],
  ['yi by filename', { filename: 'Yi-34B-Chat-Q4_K_M.gguf' }, 'yi'],
  ['internlm by filename', { filename: 'InternLM2.5-7B-Chat-Q4_K_M.gguf' }, 'internlm'],
  ['baichuan by filename', { filename: 'Baichuan2-13B-Chat-Q4_K_M.gguf' }, 'baichuan'],
  ['ernie by filename', { filename: 'ERNIE-4.5-21B-A3B-Q4_K_M.gguf' }, 'ernie'],
  ['olmo by filename', { filename: 'OLMoE-1B-7B-0924-Q4_K_M.gguf' }, 'olmo'],
  ['falcon by filename', { filename: 'Falcon3-10B-Instruct-Q4_K_M.gguf' }, 'falcon'],
  ['command is cohere', { filename: 'c4ai-command-r-plus-Q4_K_M.gguf' }, 'cohere'],
  ['aya is cohere', { filename: 'aya-23-8B-Q4_K_M.gguf' }, 'cohere'],
  ['dbrx by filename', { filename: 'dbrx-instruct-Q4_K_M.gguf' }, 'dbrx'],
  ['jamba by filename', { filename: 'Jamba-v0.1-Q4_K_M.gguf' }, 'jamba'],
  ['exaone by filename', { filename: 'EXAONE-3.5-7.8B-Instruct-Q4_K_M.gguf' }, 'exaone'],
  ['solar by filename', { filename: 'SOLAR-10.7B-Instruct-Q4_K_M.gguf' }, 'solar'],
  ['stepfun by filename', { filename: 'Step-3.5-Flash-Q4_K_M.gguf' }, 'stepfun'],
  ['seed oss by filename', { filename: 'Seed-OSS-36B-Instruct-Q4_K_M.gguf' }, 'seed'],
  ['stablelm by filename', { filename: 'stablelm-2-12b-chat-Q4_K_M.gguf' }, 'stablelm'],
  ['rwkv by filename', { filename: 'RWKV-7-World-3B-Q4_K_M.gguf' }, 'rwkv'],
  ['arctic by filename', { filename: 'Arctic-2-14B-Instruct-Q4_K_M.gguf' }, 'arctic'],
  ['megrez by filename', { filename: 'Megrez-3B-Instruct-Q4_K_M.gguf' }, 'megrez'],
  ['grok by filename', { filename: 'Grok-1-Q4_K_M.gguf' }, 'grok'],
  ['reka by filename', { filename: 'Reka-Flash-3-Q4_K_M.gguf' }, 'reka'],
  ['arcee afm by filename', { filename: 'AFM-4.5B-Q4_K_M.gguf' }, 'arcee'],
  ['arcee by repo', { repo: 'arcee-ai/AFM-4.5B-GGUF', filename: 'AFM-4.5B-Q4_K_M.gguf' }, 'arcee'],
  ['rnj by filename', { filename: 'Rnj-1-8B-Instruct-Q4_K_M.gguf' }, 'rnj'],
  ['cerebras by filename', { filename: 'Cerebras-GPT-6.7B-Q4_K_M.gguf' }, 'cerebras'],
  ['pangu by filename', { filename: 'openPangu-Embedded-7B-Q4_K_M.gguf' }, 'pangu'],
  ['mimo by filename', { filename: 'MiMo-7B-RL-Q4_K_M.gguf' }, 'mimo'],
  ['longcat by filename', { filename: 'LongCat-Flash-Chat-Q4_K_M.gguf' }, 'longcat'],
  ['dots by filename', { filename: 'dots.llm1-Q4_K_M.gguf' }, 'dots'],
  ['skywork by filename', { filename: 'Skywork-13B-Q4_K_M.gguf' }, 'skywork'],
  ['codegeex by filename', { filename: 'CodeGeeX4-9B-Q4_K_M.gguf' }, 'codegeex'],
  ['redpajama by filename', { filename: 'RedPajama-INCITE-7B-Q4_K_M.gguf' }, 'redpajama'],
  ['molmo by filename', { filename: 'Molmo-7B-D-0924-Q4_K_M.gguf' }, 'molmo'],
  ['opt by filename', { filename: 'OPT-13B-Q4_K_M.gguf' }, 'opt'],
  ['minicpm by filename', { filename: 'MiniCPM-V-2_6-Q4_K_M.gguf' }, 'minicpm'],
  ['starcoder2 by filename', { filename: 'StarCoder2-15B-Q4_K_M.gguf' }, 'starcoder'],
  ['pythia by filename', { filename: 'pythia-6.9b-Q4_K_M.gguf' }, 'pythia'],
  ['gptneox by filename', { filename: 'GPT-NeoX-20B-Q4_K_M.gguf' }, 'gptneox'],
  ['bloom by filename', { filename: 'bloom-7b1-Q4_K_M.gguf' }, 'bloom'],
  ['mpt by filename', { filename: 'MPT-7B-Instruct-Q4_K_M.gguf' }, 'mpt'],
  ['openelm by filename', { filename: 'OpenELM-3B-Instruct-Q4_K_M.gguf' }, 'openelm'],
  ['bilibili index by filename', { filename: 'Index-1.9B-Chat-Q4_K_M.gguf' }, 'index'],
  ['gpt2 by filename', { filename: 'gpt2-124M-Q4_K_M.gguf' }, 'gpt2'],
  ['gptj by filename', { filename: 'GPT-J-6B-Q4_K_M.gguf' }, 'gptj'],

  // Closed frontier lines carry the lab mark even on a reseller's catalog.
  ['claude by name', { name: 'Claude Sonnet 4.5' }, 'claude'],
  ['anthropic is claude', { filename: 'anthropic-claude-haiku-4.5.gguf' }, 'claude'],
  ['gemini by name', { name: 'Gemini 2.5 Pro' }, 'gemini'],
  ['doubao by name', { name: 'Doubao-Seed-1.6' }, 'doubao'],
  ['fugu is sakana', { name: 'Fugu-Ultra' }, 'sakana'],
  ['sonar is perplexity', { name: 'sonar-pro' }, 'perplexity'],
  ['gpt by name', { name: 'GPT-5' }, 'gpt'],
  ['chatgpt is gpt', { name: 'ChatGPT-4o' }, 'gpt'],
  ['o-series is gpt', { name: 'o3-mini' }, 'gpt'],
  ['openai gpt-oss keeps its own family', { name: 'openai/gpt-oss-120b' }, 'gpt-oss'],

  // Architecture fallback: the row name says nothing, the weights do.
  ['arch fallback qwen', { name: 'Ornith-1.0-9B', meta: { arch: 'qwen35' } }, 'qwen'],
  ['arch fallback moe qwen', { name: 'Ornith-1.5-35B', meta: { arch: 'qwen35moe' } }, 'qwen'],
  ['arch fallback lfm', { name: 'd1-2B', meta: { arch: 'lfm3' } }, 'liquid'],
  ['bare llava arch is not guessed', { filename: 'unknown.gguf', meta: { arch: 'llava' } }, null],
  ['arch fallback gemma', { filename: 'unknown.gguf', meta: { arch: 'gemma3' } }, 'gemma'],
  ['arch fallback inkling', { filename: 'unknown.gguf', meta: { arch: 'inkling2' } }, 'inkling'],

  // Keyword wins over arch, and the EARLIEST token names the artifact.
  ['keyword wins over arch', { name: 'DeepSeek-R1-Distill-Qwen-7B', meta: { arch: 'qwen2' } }, 'deepseek'],
  ['leading token wins', { filename: 'Qwen3-DeepSeek-Distill-7B.gguf' }, 'qwen'],

  // No meta at all (Strata packs): the filename still carries the family.
  ['strata pack by filename', { filename: 'Qwen4-35B-A3B-Compact.strata' }, 'qwen'],
  ['inkling family by filename', { filename: 'Inkling-2-Mini-SQv2-20.strata' }, 'inkling'],

  // Unrecognized rows must stay unrecognized (monogram on the page).
  ['unknown arch', { filename: 'mystery-7b.gguf', meta: { arch: 'mystery' } }, null],
  ['no family token', { name: 'ornith-1.0-9b', filename: 'ornith-1.0-9b-Q4_K_M.gguf' }, null],
  ['seed is not a family', { filename: 'seedance-1.0.gguf' }, null],
  ['command is not a family', { filename: 'commandcode-7b.gguf' }, null],
  ['ling inside starling', { filename: 'starling-7b.gguf' }, null],
  ['phi inside graphite', { filename: 'graphite-3b.gguf' }, null],
  ['yi is not matched loosely', { filename: 'tiny-1b.gguf' }, null],
  ['llm inside a word is not llama', { filename: 'allm-7b.gguf' }, null],
  ['mimo inside a word', { filename: 'mimosa-7b.gguf' }, null],
  ['opt inside a word', { filename: 'optimize-7b.gguf' }, null],
];

describe('modelFamily', () => {
  it.each(CASES)('%s', (_label, model, expected) => {
    expect(modelFamily(model)?.id ?? null).toBe(expected);
  });
});

describe('matchesModelFamily', () => {
  const known: ModelIconFacts = { name: 'Qwen3-8B' };
  const unknown: ModelIconFacts = { name: 'acme-7b-instruct' };

  it('accepts all, a known id, the other bucket, and nothing else', () => {
    expect(matchesModelFamily(known, '')).toBe(true);
    expect(matchesModelFamily(known, 'qwen')).toBe(true);
    expect(matchesModelFamily(known, 'llama')).toBe(false);
    expect(matchesModelFamily(known, UNKNOWN_FAMILY_FILTER)).toBe(false);
    expect(matchesModelFamily(unknown, UNKNOWN_FAMILY_FILTER)).toBe(true);
    expect(matchesModelFamily(unknown, 'qwen')).toBe(false);
  });
});

describe('bundled model logos', () => {
  it.each(MODEL_FAMILIES.map((family) => family.id))('ships %s.svg', (id) => {
    expect(fs.existsSync(path.join(LOGOS_DIR, `${id}.svg`))).toBe(true);
  });

  it('ships the licence notice', () => {
    expect(fs.existsSync(path.join(LOGOS_DIR, 'NOTICE.txt'))).toBe(true);
  });
});
