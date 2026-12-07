/**
 * Capability badges for a HuggingFace search result.
 *
 * The recommended tab's categories are EDITORIAL (`CuratedRepo.cats` — a human
 * said what the model is for). A search row is any repo the Hub returns, so the
 * same four badges have to be derived from facts the card itself carries:
 * `pipelineTag` (the Hub's declared task), the model card's `tags`, and the repo
 * NAME. Each source alone is known to lie:
 *
 *  - the Hub serves real VL repos with NO vision tag (`ggml-org/Qwen2.5-VL-…`),
 *    so the name marker is required;
 *  - uploader tags are freeform (`bartowski/Phi-3.5-mini-instruct` carries
 *    `code`), so a tag is never evidence on its own — only for vision/reasoning,
 *    where the words are unambiguous;
 *  - `pipeline_tag` is simply ABSENT on many quant repos, including author
 *    ones, so an unset field cannot mean "not a chat model".
 *
 * What the rule therefore does, in order:
 *
 *  1. A pipeline that is not a text-chat task (retrieval, ranking,
 *     classification, audio, image generation) is a HARD NEGATIVE — the row
 *     wears no badge, whatever its tags say. A reranker's base model still
 *     carries `conversational`; an image generator named `…-Omni-…` is not a
 *     model that reads pictures.
 *  2. With the pipeline absent, a retrieval-style NAME (embed / rerank /
 *     whisper / asr / tts / clip / …) is the same hard negative.
 *  3. `chat` then follows the pipeline, and an absent pipeline counts as chat.
 *  4. `code` / `vision` / `reasoning` each need positive evidence: an implying
 *     pipeline, an unambiguous tag, or a name marker.
 *
 * Only these four categories are emitted, and the console's copy for each is
 * `localModels.catChat/catCode/catVision/catReasoning`.
 */

export type CatKey = 'chat' | 'code' | 'vision' | 'reasoning';

/** Render order of the badges. */
export const HF_CAT_ORDER: CatKey[] = ['chat', 'code', 'vision', 'reasoning'];

/** The subset of `LocalHfModelSummary` this rule reads (structurally compatible). */
export interface HfModelCard {
  id: string;
  tags?: string[];
  pipelineTag?: string;
}

/** Pipelines that produce chat-shaped text, possibly from images. */
const GENERATIVE_PIPELINES = new Set([
  'text-generation',
  'text2text-generation',
  'image-text-to-text',
  'any-to-any',
  'visual-question-answering',
]);

/**
 * Pipelines that are NOT a chat model: retrieval, ranking, classification,
 * audio and image GENERATION. A row carrying one of these is filtered out of
 * the derivation entirely (rule 1 above).
 */
const NON_GENERATIVE_PIPELINES = new Set([
  'automatic-speech-recognition',
  'audio-classification',
  'audio-to-audio',
  'audio-text-to-text',
  'text-to-speech',
  'text-to-audio',
  'feature-extraction',
  'sentence-similarity',
  'text-ranking',
  'text-classification',
  'token-classification',
  'fill-mask',
  'image-classification',
  'image-segmentation',
  'object-detection',
  'zero-shot-image-classification',
  'zero-shot-object-detection',
  'zero-shot-classification',
  'depth-estimation',
  'mask-generation',
  'table-question-answering',
  'text-to-image',
  'image-to-image',
  'image-to-video',
  'text-to-video',
  'unconditional-image-generation',
]);

/**
 * Name markers for the same artefacts, used ONLY when the pipeline is absent
 * (rule 2). The stems match as PREFIXES — `embeddinggemma`, `reranker` and
 * `clip-vit` are one word each — while the leading boundary keeps `qwen3-coder`
 * from matching `code`.
 */
const NON_GENERATIVE_ID =
  /(^|[/._-])(embed|rerank|whisper|asr|tts|clip|siglip|bge)[a-z0-9]*([/._-]|$)/;

/** Pipelines that imply vision on their own (`image-to-text` is captioning). */
const VISION_PIPELINES = ['image-text-to-text', 'any-to-any', 'visual-question-answering', 'image-to-text'];

/** Tags specific enough to be evidence on their own. */
const VISION_TAGS = ['image-text-to-text', 'image-to-text', 'vision', 'multimodal', 'visual-question-answering'];
const REASONING_TAGS = ['reasoning', 'chain-of-thought', 'thinking'];

/**
 * Name markers, token-bounded so `Qwen2.5-VL` / `DeepSeek-R1` / `Qwen3-Coder`
 * match without a substring hit inside an unrelated word. `/` and `.` count as
 * boundaries because the marker usually opens the repo name and version tags
 * are dot-separated; a trailing version suffix (`internvl3_5`, `idefics3`,
 * `minicpm-v-4.7`, `glm-4.6v`) is part of the token.
 */
const CODE_ID = /(^|[/._-])(coder|codestral|devstral|starcoder|codegen|codellama|codeqwen|code)([/._-]|$)/;
const VISION_ID =
  /(^|[/._-])(vl\d*|vlm\d*|smolvlm\d*|vision|llava|pixtral|internvl\d*|minicpm-?v\d*|moondream|idefics\d*|glm-4\.?\d*v|omni)([/._-]|$)/;
const REASONING_ID = /(^|[/._-])(r1|reasoner|reasoning|thinking|qwq|gpt-oss|magistral)([/._-]|$)/;

/**
 * The capability badges one search result wears, in render order.
 *
 * `chat` follows the pipeline (an absent pipeline counts as chat); `code` /
 * `vision` / `reasoning` each need positive evidence (an implying pipeline, an
 * unambiguous tag, or a name marker). A non-chat pipeline yields no badges.
 */
export function hfModelCats(model: HfModelCard): CatKey[] {
  const pipeline = (model.pipelineTag ?? '').trim().toLowerCase();
  const id = model.id.toLowerCase();
  const tags = new Set((model.tags ?? []).map((tag) => tag.toLowerCase()));

  if (pipeline && NON_GENERATIVE_PIPELINES.has(pipeline)) return [];
  if (!pipeline && NON_GENERATIVE_ID.test(id)) return [];

  return HF_CAT_ORDER.filter((key) => {
    if (key === 'chat') return pipeline === '' || GENERATIVE_PIPELINES.has(pipeline);
    if (key === 'code') return CODE_ID.test(id);
    if (key === 'vision') {
      return VISION_PIPELINES.includes(pipeline)
        || VISION_TAGS.some((tag) => tags.has(tag))
        || VISION_ID.test(id);
    }
    return REASONING_TAGS.some((tag) => tags.has(tag)) || REASONING_ID.test(id);
  });
}
