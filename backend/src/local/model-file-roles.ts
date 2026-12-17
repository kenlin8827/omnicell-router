/**
 * Model-file roles for the server-side file picker.
 *
 * One model directory holds more than undifferentiated files: anchor weights,
 * continuation shards, PLE tables, projectors, drafters, adapters and the
 * gateway's own `.sha256` / `.part` download sidecars. The picker annotates a
 * file with its role and a profile field can narrow the listing to the role it
 * reads (`EngineFieldSpec.pickerRole`), so a PLE picker never offers weights or
 * checksum files.
 */
import { draftKindOf, isControlVectorName, isLoraName, isProjectorName } from './draft-kind.js';
import { layoutComponentFor } from './engines.js';
import { SHARD_RE } from './hf.js';

/** Suffixes model-store writes beside a weight file; never a selectable model. */
const INTERNAL_SIDECAR_SUFFIXES = ['.sha256', '.part', '.part.json', '.parallel', '.parallel.json'] as const;

export function isInternalSidecarName(name: string): boolean {
  const lower = name.toLowerCase();
  return INTERNAL_SIDECAR_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/** Directories a field's `pickerRole` and a catalog role may name differently. */
const ROLE_ALIASES: readonly (readonly string[])[] = [
  ['projector', 'mmproj', 'vision'],
  ['drafter', 'mtp'],
];

function normalizeRole(role: string): string {
  const lower = role.trim().toLowerCase();
  for (const group of ROLE_ALIASES) {
    if (group.includes(lower)) return group[0];
  }
  return lower;
}

/** Whether a classified file role satisfies the role a picker field asks for. */
export function modelFileRoleMatches(role: string | null | undefined, wanted: string): boolean {
  if (!role || !wanted) return false;
  return normalizeRole(role) === normalizeRole(wanted);
}

function baseName(filePath: string): string {
  const at = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return at >= 0 ? filePath.slice(at + 1) : filePath;
}

const PLE_TOKEN_RE = /(^|[^a-z0-9])ple([^a-z0-9]|$)/i;

/**
 * The role a model file plays, or `null` when it is not recognizable as one.
 * A catalog-declared component role wins over filename hints; a catalog is the
 * engine's own layout truth, a name is only a hint.
 */
export function classifyModelFileRole(filePath: string): string | null {
  const name = baseName(filePath);
  if (!name || isInternalSidecarName(name)) return null;

  const declared = layoutComponentFor(filePath);
  if (declared) return normalizeRole(declared.role);

  if (isProjectorName(name)) return 'projector';
  if (isControlVectorName(name)) return 'control';
  if (isLoraName(name)) return 'lora';
  if (draftKindOf(name)) return 'drafter';
  if (PLE_TOKEN_RE.test(name.replace(/\.gguf$/i, ''))) return 'ple';

  const shard = SHARD_RE.exec(name);
  if (shard) return Number(shard[2]) === 1 ? 'model' : 'shard';
  if (/\.(gguf|safetensors)$/i.test(name)) return 'model';
  return null;
}
