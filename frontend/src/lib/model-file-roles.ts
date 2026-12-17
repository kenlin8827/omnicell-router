/** Role vocabulary for the server-side file picker (mirrors backend
 *  `local/model-file-roles.ts` matching + labels; classification is backend). */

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

/** Whether a listed file's role satisfies the role a picker field asks for. */
export function modelFileRoleMatches(role: string | null | undefined, wanted: string): boolean {
  if (!role || !wanted) return false;
  return normalizeRole(role) === normalizeRole(wanted);
}

const ROLE_LABEL_KEYS: Record<string, string> = {
  model: 'localModels.pickerRoleModel',
  pack: 'localModels.pickerRoleModel',
  shard: 'localModels.pickerRoleShard',
  ple: 'localModels.catalogPleBadge',
  projector: 'localModels.companionProjector',
  drafter: 'localModels.companionDrafter',
  lora: 'localModels.companionLora',
  control: 'localModels.companionControl',
  dense: 'localModels.catalogRoleDense',
  embd: 'localModels.catalogRoleEmbd',
  tokenizer: 'localModels.catalogRoleTokenizer',
  template: 'localModels.catalogRoleTemplate',
};

/** i18n key naming a file's role, or `null` when the vocabulary has no copy. */
export function modelFileRoleLabelKey(role: string | null | undefined): string | null {
  if (!role) return null;
  return ROLE_LABEL_KEYS[normalizeRole(role)] ?? null;
}
