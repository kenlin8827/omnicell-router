/**
 * `hfModelCats` — the HuggingFace search tab's badge rule.
 *
 * Every case below is a REAL card the Hub returned while the rule was being
 * calibrated (probed 2026-12 against hf-mirror). The three failure modes the
 * market cannot afford to paint:
 *
 *  - an artefact wearing a chat badge (an embedding / reranker / ASR GGUF is
 *    not something the operator chats with, and its base model's tags lie);
 *  - a VL repo with no vision tag in the metadata (the Hub really serves these);
 *  - a well-known chat model with NO `pipeline_tag` losing every badge.
 */
import { describe, expect, it } from 'vitest';
import { hfModelCats } from './hf-model-cats';

describe('hfModelCats', () => {
  it('badges a plain instruct GGUF as chat', () => {
    expect(hfModelCats({
      id: 'bartowski/Llama-3.2-3B-Instruct-GGUF',
      pipelineTag: 'text-generation',
      tags: ['gguf', 'conversational'],
    })).toEqual(['chat']);
  });

  it('badges a multimodal pipeline as chat + vision', () => {
    expect(hfModelCats({
      id: 'unsloth/gemma-4-12b-it-GGUF',
      pipelineTag: 'image-text-to-text',
      tags: ['gguf', 'multimodal', 'conversational'],
    })).toEqual(['chat', 'vision']);
  });

  it('finds the picture reader in the NAME when the card carries no vision tag', () => {
    // The Hub serves this VL repo with `conversational` and no vision tag at all.
    expect(hfModelCats({
      id: 'ggml-org/Qwen2.5-VL-3B-Instruct-GGUF',
      tags: ['gguf', 'conversational'],
    })).toEqual(['chat', 'vision']);
    // Versioned and glued spellings of the same family marker.
    expect(hfModelCats({ id: 'deepseek-ai/deepseek-vjudge-small', tags: ['gguf'] }))
      .toEqual(['chat', 'vision']);
    expect(hfModelCats({ id: 'HuggingFaceTB/SmolVLM-Instruct-GGUF', tags: ['gguf'] }))
      .toEqual(['chat', 'vision']);
    // …including the versioned SmolVLM2 whose card ships no pipeline tag.
    expect(hfModelCats({ id: 'ggml-org/SmolVLM2-2.2B-Instruct-GGUF', tags: ['gguf'] }))
      .toEqual(['chat', 'vision']);
  });

  it('keeps chat on an author repo that ships no pipeline_tag', () => {
    // No pipeline, no conversational tag — but it is plainly a chat model.
    expect(hfModelCats({ id: 'mistralai/Magistral-Small-2509-GGUF', tags: ['gguf'] }))
      .toEqual(['chat', 'reasoning']);
    expect(hfModelCats({ id: 'antirez/deepseek-v4.1-flash-gguf', tags: ['gguf'] }))
      .toEqual(['chat']);
  });

  it('does not read an uploader\'s freeform `code` tag as a coder', () => {
    // bartowski's Phi-3.5 upload carries `code` in its tag list; the model is
    // a general instruct LLM, so a tag-driven badge would be wrong.
    expect(hfModelCats({
      id: 'bartowski/Phi-3.5-mini-instruct-GGUF',
      pipelineTag: 'text-generation',
      tags: ['gguf', 'code', 'text-generation', 'multilingual', 'conversational'],
    })).toEqual(['chat']);
  });

  it('wears no badge on an image generator whose name contains `Omni`', () => {
    expect(hfModelCats({
      id: 'chatrlabs/Qwen-Image-2.1-Uncensored-Omni-Quantized',
      pipelineTag: 'text-to-image',
      tags: ['gguf'],
    })).toEqual([]);
    // An audio-chat artefact has no badge in this market either (no category).
    expect(hfModelCats({
      id: 'LiquidAI/d1-Omni-2B-GGUF',
      pipelineTag: 'audio-text-to-text',
      tags: ['gguf'],
    })).toEqual([]);
  });

  it('badges a coding family by name', () => {
    expect(hfModelCats({
      id: 'unsloth/Devstral-Small-2-24B-Instruct-2512-GGUF',
      pipelineTag: 'text-generation',
      tags: ['gguf'],
    })).toEqual(['chat', 'code']);
    expect(hfModelCats({
      id: 'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF',
      pipelineTag: 'text-generation',
      tags: ['gguf'],
    })).toEqual(['chat', 'code']);
  });

  it('badges reasoning families by name or tag', () => {
    expect(hfModelCats({
      id: 'unsloth/gpt-oss-20b-GGUF',
      pipelineTag: 'text-generation',
      tags: ['gguf'],
    })).toEqual(['chat', 'reasoning']);
    expect(hfModelCats({
      id: 'unsloth/Qwen3-Next-80B-A3B-Thinking-GGUF',
      pipelineTag: 'text-generation',
      tags: ['gguf'],
    })).toEqual(['chat', 'reasoning']);
  });

  it('wears no badge on retrieval and audio artefacts, however they are tagged', () => {
    // A Qwen3 reranker still carries the base model's `conversational` tag.
    expect(hfModelCats({
      id: 'ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF',
      pipelineTag: 'text-ranking',
      tags: ['gguf', 'conversational'],
    })).toEqual([]);
    // Same artefact with the pipeline field unset: the name is the guard.
    expect(hfModelCats({
      id: 'mradermacher/Qwen3-VL-Reranker-8B-GGUF',
      tags: ['gguf', 'conversational'],
    })).toEqual([]);
    expect(hfModelCats({
      id: 'nomic-ai/nomic-embed-text-v1.5-GGUF',
      pipelineTag: 'sentence-similarity',
      tags: ['gguf'],
    })).toEqual([]);
    // `embeddinggemma` is one word, so the stem has to match as a prefix.
    expect(hfModelCats({
      id: 'ggml-org/embeddinggemma-300M-GGUF',
      tags: ['gguf'],
    })).toEqual([]);
    expect(hfModelCats({
      id: 'handy-computer/Qwen3-ASR-1.7B-gguf',
      pipelineTag: 'automatic-speech-recognition',
      tags: ['gguf', 'conversational'],
    })).toEqual([]);
  });

  it('trusts a declared generative pipeline over a name marker', () => {
    // A VLM whose repo name happens to contain an encoder word stays a VLM.
    expect(hfModelCats({
      id: 'acme/llava-clip-vl-7b-GGUF',
      pipelineTag: 'image-text-to-text',
      tags: ['gguf'],
    })).toEqual(['chat', 'vision']);
  });

  it('badges captioning-only pipelines as vision, not chat', () => {
    expect(hfModelCats({
      id: 'acme/florence-2-gguf',
      pipelineTag: 'image-to-text',
      tags: ['gguf'],
    })).toEqual(['vision']);
  });

  it('emits every category a card proves, in render order', () => {
    expect(hfModelCats({
      id: 'DavidAU/Qwen3.8-27B-NEO-CODER-MAX-MTP-GGUF',
      pipelineTag: 'image-text-to-text',
      tags: ['gguf', 'reasoning'],
    })).toEqual(['chat', 'code', 'vision', 'reasoning']);
  });
});
