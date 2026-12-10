/**
 * Combo auto-create — full AI regrouping.
 *
 * The deterministic console grouping already folds case/separator variants.
 * This module lets a decider model propose a COMPLETE new partition of the
 * catalog in one pass: which models belong together, and what each family is
 * called. The answer is a preview input only — the console still validates
 * ids, and nothing is persisted until the operator creates the combos.
 *
 * The prompt treats a combo as a failover chain, so the model is told to keep
 * version/size/context/quantization variants apart. The parser enforces the
 * hard contract (a total partition of the supplied ids); semantic quality is
 * the model's job and a bad grouping costs a review, never a routing change.
 */

export interface RegroupModel {
  id: string;
  name?: string;
  provider?: string;
}

export interface RegroupGroup {
  label: string;
  members: string[];
}

export interface RegroupPrompt {
  system: string;
  user: string;
}

export type RegroupModelsResult =
  | { ok: true; models: RegroupModel[] }
  | { ok: false; error: string };

export type RegroupParseResult =
  | { ok: true; groups: RegroupGroup[] }
  | { ok: false; reason: string };

/** Prompt-size guard: the whole catalog goes into one request. */
export const MAX_REGROUP_MODELS = 200;
export const MAX_REGROUP_GROUPS = 80;
export const MAX_REGROUP_ID_CHARS = 300;
export const MAX_REGROUP_LABEL_CHARS = 80;
export const MAX_REGROUP_PROMPT_CHARS = 120_000;

const isPlainObject = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const cleanText = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

const previewIds = (ids: readonly string[]): string => {
  const shown = ids.slice(0, 6).join(', ');
  return ids.length > 6 ? `${shown}, … (+${ids.length - 6})` : shown;
};

/** Validate and trim the console's catalog payload before prompting. */
export function sanitizeRegroupModels(raw: unknown): RegroupModelsResult {
  if (!Array.isArray(raw)) return { ok: false, error: 'models must be an array' };
  if (raw.length === 0) return { ok: false, error: 'at least one model is required' };
  if (raw.length > MAX_REGROUP_MODELS) {
    return { ok: false, error: `at most ${MAX_REGROUP_MODELS} models can be regrouped at once` };
  }
  const models: RegroupModel[] = [];
  const seen = new Set<string>();
  let chars = 0;
  for (const [index, entry] of raw.entries()) {
    if (!isPlainObject(entry)) return { ok: false, error: `models[${index}] must be an object` };
    if (typeof entry.id !== 'string') return { ok: false, error: `models[${index}].id must be a string` };
    const id = entry.id.trim();
    if (!id) return { ok: false, error: `models[${index}].id must not be empty` };
    if (id.length > MAX_REGROUP_ID_CHARS) {
      return { ok: false, error: `models[${index}].id exceeds ${MAX_REGROUP_ID_CHARS} characters` };
    }
    if (seen.has(id)) return { ok: false, error: `duplicate model id '${id}'` };
    seen.add(id);
    const name = cleanText(entry.name, 200) || undefined;
    const provider = cleanText(entry.provider, 100) || undefined;
    chars += id.length + (name?.length ?? 0) + (provider?.length ?? 0);
    models.push({ id, ...(name ? { name } : {}), ...(provider ? { provider } : {}) });
  }
  if (chars > MAX_REGROUP_PROMPT_CHARS) {
    return { ok: false, error: 'the model catalog is too large for one regrouping request' };
  }
  return { ok: true, models };
}

/**
 * The model sees every physical id exactly once and must return a total
 * partition. Labels are display names; the console derives the combo id.
 */
export function buildRegroupPrompt(models: readonly RegroupModel[]): RegroupPrompt {
  const system = [
    'You regroup the model catalog of an LLM gateway into priority combo families.',
    'A combo is a failover chain, so every member of a group must be a SAFE substitute for the others.',
    '',
    'Rules:',
    '- Propose a complete new partition of ALL supplied models in one pass. Do not only merge near-duplicate pairs.',
    '- Put model ids that are the SAME underlying model exposed by different providers into one group; provider prefixes and naming/spelling differences do not matter.',
    '- Keep different versions, parameter sizes, context/output windows, quantization levels, modalities, and reasoning/speed variants in SEPARATE groups. When unsure, keep them apart.',
    '- Every supplied model id must appear in exactly one group. Never invent an id. Singleton groups are allowed.',
    '- Give each group a short, human-readable FAMILY label (prefer an existing model name). Use the name the whole group shares, not one member\'s full variant name: strip a trailing region/date/number/context tag that only some members carry. The label is a display name, never a model id.',
    '- Do not use auto, lite, plus, pro or ultra as a label.',
    '- Reply with ONLY one JSON object, no prose and no markdown fences:',
    '{"groups":[{"label":"...","members":["provider/model-id", "..."]}]}',
  ].join('\n');
  const user = `Model catalog (JSON):\n${JSON.stringify({ models })}`;
  return { system, user };
}

/** Same tolerant extraction as the System One synthesizer: fences or prose. */
function extractJsonObject(text: string): unknown {
  const trimmed = (text || '').trim();
  if (!trimmed) return null;
  const candidates: string[] = [];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  candidates.push(trimmed);
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/**
 * Validate the decider's answer against the supplied catalog. A group label
 * may repeat (the console suffixes duplicates); a model id may not — the
 * partition must be exact, because a missing id would silently drop a model
 * from the preview and an unknown id would create a broken member.
 */
export function parseRegroupResponse(
  text: string,
  models: readonly RegroupModel[],
): RegroupParseResult {
  const inputIds = new Set(models.map((m) => m.id));
  const parsed = extractJsonObject(text);
  if (!isPlainObject(parsed)) return { ok: false, reason: 'not a single valid JSON object' };
  const rawGroups = parsed.groups;
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    return { ok: false, reason: 'the answer has no non-empty "groups" array' };
  }
  if (rawGroups.length > MAX_REGROUP_GROUPS) {
    return { ok: false, reason: `at most ${MAX_REGROUP_GROUPS} groups are allowed` };
  }
  const groups: RegroupGroup[] = [];
  const seen = new Set<string>();
  const unknown: string[] = [];
  const duplicates: string[] = [];
  for (const [index, entry] of rawGroups.entries()) {
    if (!isPlainObject(entry)) return { ok: false, reason: `groups[${index}] must be an object` };
    const label = typeof entry.label === 'string' ? entry.label.replace(/\s+/g, ' ').trim() : '';
    if (!label) return { ok: false, reason: `groups[${index}].label must be a non-empty string` };
    if (label.length > MAX_REGROUP_LABEL_CHARS) {
      return { ok: false, reason: `groups[${index}].label exceeds ${MAX_REGROUP_LABEL_CHARS} characters` };
    }
    if (!Array.isArray(entry.members) || entry.members.length === 0) {
      return { ok: false, reason: `groups[${index}].members must be a non-empty array` };
    }
    const members: string[] = [];
    for (const value of entry.members) {
      if (typeof value !== 'string') return { ok: false, reason: `groups[${index}] has a non-string member` };
      const id = value.trim();
      if (!id) return { ok: false, reason: `groups[${index}] has an empty member id` };
      if (!inputIds.has(id)) unknown.push(id);
      if (seen.has(id)) duplicates.push(id);
      seen.add(id);
      members.push(id);
    }
    groups.push({ label, members });
  }
  if (unknown.length > 0) {
    return { ok: false, reason: `unknown model ids: ${previewIds([...new Set(unknown)])}` };
  }
  if (duplicates.length > 0) {
    return { ok: false, reason: `duplicate model ids: ${previewIds([...new Set(duplicates)])}` };
  }
  const missing = models.filter((m) => !seen.has(m.id)).map((m) => m.id);
  if (missing.length > 0) {
    return { ok: false, reason: `missing model ids: ${previewIds(missing)}` };
  }
  if (seen.size !== models.length) {
    return { ok: false, reason: 'the groups do not cover every model exactly once' };
  }
  return { ok: true, groups };
}
