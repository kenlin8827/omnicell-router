/**
 * Run-page helpers for the speculative-draft select (ADR-0045).
 *
 * The backend scan is the authority: it returns every option it can prove on
 * this machine (built-in MTP heads, engine-owned n-gram modes, downloaded or
 * scanned GGUF files) with availability. The console renders that list; it no
 * longer presets a static type table.
 */
import type { LocalDraftCandidate, LocalInstalledModel } from './api';

/** Fallback order for records written before `candidates` existed. Mirrors
 *  backend `LLAMA_AUTO_PRIORITY`; new records arrive already ordered. */
const LEGACY_AUTO_PRIORITY: readonly string[] = [
  'draft-dflash2',
  'draft-eagle3',
  'draft-dflash',
  'draft-dspark',
  'draft-lilicorr',
  'draft-mtp',
];

/** Every option the scan found for ONE engine. `candidates` is keyed by
 *  engine id, so the caller passes the engine its select belongs to.
 *
 *  Old records carry only `choices`/`files`; they are synthesized into the
 *  same shape so an upgrade does not empty the picker before the first Detect. */
export function draftCandidatesFor(
  engineId: string,
  match: LocalInstalledModel['draftMatch'] | undefined | null,
): LocalDraftCandidate[] {
  if (!match) return [];
  const rich = match.candidates?.[engineId];
  if (rich) return rich;
  const kinds = match.choices[engineId] ?? [];
  const legacy = kinds.map((kind): LocalDraftCandidate => {
    const filePath = match.files[kind];
    const needsFile = kind !== 'draft-mtp' && !kind.startsWith('ngram-');
    return {
      id: `legacy:${kind}`,
      source: kind === 'draft-mtp' ? 'builtin' : needsFile ? 'artifact' : 'engine',
      kind,
      ...(filePath ? { filePath, filename: draftFileLabel(filePath) } : {}),
      needsFile,
      auto: LEGACY_AUTO_PRIORITY.includes(kind),
      // A file-backed kind listed without a paired file cannot launch (the
      // old picker skipped it too): Auto must not settle on it.
      available: !needsFile || Boolean(filePath),
    };
  });
  return legacy.sort((a, b) => {
    const ai = LEGACY_AUTO_PRIORITY.indexOf(a.kind);
    const bi = LEGACY_AUTO_PRIORITY.indexOf(b.kind);
    return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
  });
}

/** The candidate Auto will launch, in backend priority order. */
export function pickAutoDraft(
  engineId: string,
  match: LocalInstalledModel['draftMatch'] | undefined | null,
): LocalDraftCandidate | null {
  return draftCandidatesFor(engineId, match).find((candidate) => candidate.available && candidate.auto) ?? null;
}

/** Whether a launch can use a drafter at all (the estimate card's note and the
 *  Tune draft axis both read it). Auto with no usable candidate drafts nothing,
 *  while a stored custom file or llama.cpp's extra spec types still draft even
 *  when the scan offered no primary candidate. */
export function drafterPossibleFor(input: {
  acceptsSpec: boolean;
  effectiveSpec: string;
  scanDriven: boolean;
  hasCandidate: boolean;
  storedDraftModel: string;
  extraSpecTypes: readonly string[];
  /** llama.cpp's `resolveLlamaDraft` ignores a stray `draftModel` when neither
   *  `specType` nor an extra spec type selects drafting. */
  llamaSpec: boolean;
}): boolean {
  if (!input.acceptsSpec || input.effectiveSpec === 'off') return false;
  if (!input.scanDriven) return true;
  if (input.effectiveSpec !== '' || input.hasCandidate || input.extraSpecTypes.length > 0) return true;
  return !input.llamaSpec && input.storedDraftModel !== '';
}

/** Basename for a paired draft path, or empty. */
export function draftFileLabel(filePath: string | undefined | null): string {
  if (!filePath) return '';
  const norm = filePath.replace(/\\/g, '/');
  const slash = norm.lastIndexOf('/');
  return slash >= 0 ? norm.slice(slash + 1) : norm;
}

/** The engine scans' projector naming convention (backend `isProjectorName`):
 *  a GGUF whose name carries the `mmproj` / `projector` token. The picker only
 *  OFFERS such files — a weights checkpoint is also a GGUF, and naming it a
 *  projector would hand the vision loader an entire model. */
export const PROJECTOR_FILE_NAME = /(^|[^a-z0-9])(mmproj|projector)([^a-z0-9]|$)/i;

export function isProjectorFile(filePath: string): boolean {
  const name = draftFileLabel(filePath);
  return /\.gguf$/i.test(name) && PROJECTOR_FILE_NAME.test(name);
}
