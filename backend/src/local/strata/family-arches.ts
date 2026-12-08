/**
 * Architectures Strata's engine serves (its curated MoE families' GGUF arch
 * strings). Strata is family-locked — it does not serve arbitrary GGUF files —
 * so the family gate lives in the engine's own runtime, never in the header
 * parser or the runner.
 */
export const STRATA_FAMILY_ARCHES: ReadonlySet<string> = new Set([
  // `qwen4exp` is what "Qwen3.8-Flash-Next" MoE checkpoints report in their
  // GGUF header (48 layers / 512 experts in the field), and Strata runs them —
  // the list is evidence-driven, not derived from a family name.
  'qwen3moe',
  'qwen3next',
  'qwen4exp',
  // Qwen3.6-35B-A3B (and Ornith-1.5-35B-A3B, the same architecture): the engine
  // reads these GGUFs on its own path, so the arch is served here as well.
  'qwen35moe',
  'deepseek2',
  'glm4moe',
  'gpt-oss',
]);

/**
 * Map a HF repo's `config.json` `model_type` to the GGUF arch string llama.cpp's
 * converter writes into the header. Evidence-driven pairs only — each entry is
 * either a catalog family's own repo (the converter output this gateway has
 * scanned in the field) or a convert-table identity. A `model_type` with no
 * entry maps to undefined: the compat badge answers "unknown", never a guess.
 */
const MODEL_TYPE_TO_ARCH: Readonly<Record<string, string>> = {
  // Qwen3.8-Flash-Next (linear attention + MoE): the base repo behind the
  // catalog's GSQ quant repos publishes no config.json, so this pair is
  // convert-table-derived, not field-verified; the tier it feeds is
  // "possible" and the download probe closes it.
  qwen3_next: 'qwen4exp',
  // Qwen3.6-35B-A3B / Ornith-1.5-35B-A3B MoE: HF spells the model_type
  // `qwen3_moe`, which is AMBIGUOUS — a Qwen3-30B-A3B (plain `qwen3moe` GGUF
  // arch, no engine compile) declares the same model_type. The tier this
  // feeds is "possible", not "supported": the serve-time gate reads the
  // GGUF header's own arch, and that is the decider, not this map.
  // Field check: unsloth/Qwen3-30B-A3B-GGUF config.json says qwen3_moe.
  qwen3_moe: 'qwen35moe',
  qwen3moe_router: 'qwen35moe',
};

export function familyArchForModelType(modelType: unknown): string | undefined {
  if (typeof modelType !== 'string') return undefined;
  const arch = MODEL_TYPE_TO_ARCH[modelType];
  if (!arch) return undefined;
  return STRATA_FAMILY_ARCHES.has(arch) ? arch : undefined;
}
