/**
 * Pure filename facts about speculative-decoding artefacts (ADR-0045).
 *
 * Kept apart from `draft-match.ts` so the Hugging Face tree can classify its
 * own files without importing the pairing engine (and the engine registry it
 * pulls in). Nothing here reads a file: a name is a hint, never proof.
 */

/** llama.cpp `--spec-type` value a draft file's name announces, if any. */
export function draftKindOf(text: string): string | null {
  const name = text.toLowerCase();
  if (name.includes('eagle3') || name.includes('eagle-3')) return 'draft-eagle3';
  if (name.includes('lilicorr')) return 'draft-lilicorr';
  if (name.includes('dspark')) return 'draft-dspark';
  if (name.includes('dflash2') || name.includes('dflash-2')) return 'draft-dflash2';
  if (name.includes('dflash')) return 'draft-dflash';
  // A separately exported MTP head (`…-mtp.gguf`, `…-MTP-head.gguf`). The
  // token is delimited so a model whose NAME merely contains "mtp"-like text
  // (`Next`) does not match; the delimiters also keep `nextn` out.
  if (/(^|[^a-z0-9])mtp([^a-z0-9]|$)/.test(name)) return 'draft-mtp';
  // A plain small draft model. Only an explicit token counts: every other
  // quant of the target shares its name and would otherwise look like one.
  if (/(^|[^a-z0-9])(draft|speculator)([^a-z0-9]|$)/.test(name)) return 'draft-simple';
  return null;
}

/** Filenames that can plausibly BE a drafter. A models folder can hold dozens
 *  of GGUFs; reading every header to find one draft head is I/O the run page
 *  would pay for on every install and every Detect. */
export const DRAFT_HINT = /eagle|dflash|dspark|lilicorr|mtp|draft|speculator|head/i;

/** A multimodal projector, never a target or a drafter. */
export function isProjectorName(text: string): boolean {
  return /(^|[^a-z0-9])(mmproj|projector)([^a-z0-9]|$)/i.test(text);
}

/** A LoRA / LoRA-family adapter: a PATCH over the weights, not weights. The
 *  delimiter keeps a model whose name merely contains the letters
 *  (`Delora-8B`) out; llama.cpp loads these with `--lora`, which is why the
 *  market treats one as a companion instead of hiding it. */
export function isLoraName(text: string): boolean {
  const base = text.slice(text.lastIndexOf('/') + 1);
  return /(^|[^a-z0-9])(lora|lycoris|adapter)([^a-z0-9]|$)/i.test(base);
}

/** A control vector: activation steering data (`--control-vector`), not weights.
 *  The GGUF header settles it (`general.architecture = controlvector`), but the
 *  market sees a filename before it sees a header, and these two spellings cover
 *  the community convention (`…_cvec.gguf`, `control-vector.gguf`). A bare
 *  `direction.gguf` is deliberately NOT matched — it reads as weights. */
export function isControlVectorName(text: string): boolean {
  const base = text.slice(text.lastIndexOf('/') + 1);
  return /(^|[^a-z0-9])(cvec|cvecs|control[-_ ]?vector|steering[-_ ]?vector|controlvector)([^a-z0-9]|$)/i.test(base);
}
