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
