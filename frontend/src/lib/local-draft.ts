/**
 * Run-page helpers for the speculative-draft select (ADR-0045).
 *
 * Mirrors backend `pickLlamaAutoDraft` / priority so the console can show
 * "Auto → DFlash2" without a round-trip. Keep in sync with
 * `backend/src/local/llamacpp.ts` `LLAMA_AUTO_PRIORITY`.
 */
import type { LocalInstalledModel } from './api';

/** Same order as backend `LLAMA_AUTO_PRIORITY`. */
export const LLAMA_AUTO_PRIORITY: readonly string[] = [
  'draft-dflash2',
  'draft-eagle3',
  'draft-dflash',
  'draft-dspark',
  'draft-lilicorr',
  'draft-simple',
  'draft-mtp',
];

export function pickLlamaAutoDraft(
  match: LocalInstalledModel['draftMatch'] | undefined | null,
): { specType: string; draftModel?: string } | null {
  if (!match) return null;
  const choices = new Set(match.choices.llamacpp ?? []);
  for (const kind of LLAMA_AUTO_PRIORITY) {
    if (!choices.has(kind)) continue;
    const file = match.files[kind];
    if (kind === 'draft-mtp') return { specType: kind };
    if (!file) continue;
    return { specType: kind, draftModel: file };
  }
  return null;
}

/** Basename for a paired draft path, or empty. */
export function draftFileLabel(filePath: string | undefined | null): string {
  if (!filePath) return '';
  const norm = filePath.replace(/\\/g, '/');
  const slash = norm.lastIndexOf('/');
  return slash >= 0 ? norm.slice(slash + 1) : norm;
}

/**
 * Which select values the run page should offer for one engine.
 * When `draftMatch` is missing, returns null (= show the engine's full list).
 * With a match: usable non-ngram choices, plus a single `ngram-simple` when
 * any n-gram is listed, plus the currently selected value so a hand-typed
 * path or rare n-gram variant never disappears.
 */
export function offeredDraftValues(
  engineId: string,
  match: LocalInstalledModel['draftMatch'] | undefined | null,
  current: string,
): Set<string> | null {
  if (!match) return null;
  const raw = match.choices[engineId] ?? [];
  const out = new Set<string>();
  let anyNgram = false;
  for (const value of raw) {
    if (value.startsWith('ngram-')) {
      anyNgram = true;
      continue;
    }
    out.add(value);
  }
  if (anyNgram) out.add('ngram-simple');
  out.add('off');
  if (current) out.add(current);
  return out;
}
