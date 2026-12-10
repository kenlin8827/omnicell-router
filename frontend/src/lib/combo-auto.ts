/**
 * Deterministic auto-create grouping for the combos console.
 *
 * Membership follows the operator's established rule — exact normalized
 * display name, then the id tail — extended by ONE catalog preference: models
 * that resolve to the same opencode-go catalog FAMILY (canonical id, else
 * entry id) merge under the family's representative display name. Everything
 * else falls back to name/id grouping.
 */

export type ComboHintMatch = 'canonical' | 'id' | 'name';

export interface ComboHint {
  id: string;
  label: string;
  /** Canonical family key; models sharing it merge into one group. */
  family: string;
  match: ComboHintMatch;
}

/** Physical model row as `/api/admin/gateway-models` reports it — only the
 *  fields auto-create grouping needs. */
export interface AutoComboSource {
  id: string;
  name?: string;
  owned_by?: string;
  kind?: string;
  comboHint?: ComboHint;
}

export interface AutoComboMember {
  id: string;
  connected: boolean;
  /** Owning provider id; absent in hand-built group previews falls back to
   *  the id prefix. Used only for the console's creation-time ordering. */
  provider?: string;
}

export interface AutoComboCandidate {
  /** Derived client-visible combo id (unique within the candidate list). */
  id: string;
  /** Display name the id was derived from. */
  label: string;
  members: AutoComboMember[];
  /** i18n key of the blocking reason; unset = creatable. */
  conflict?: string;
  /** True when this row came from the AI's one-pass regrouping. */
  aiGrouped?: boolean;
  /** True when the candidate would update an existing combo in place. */
  updatesExisting?: boolean;
}

/** The pre-id grouping shape — finalization (id + conflict assignment) is a
 *  separate step so the AI can replace the groups and re-run it. */
export interface AutoComboGroup {
  label: string;
  /** The label came from a real def name (not an id tail); the deterministic
   *  builder prefers a name spelling when several models share one key. */
  named: boolean;
  members: AutoComboMember[];
  /** Representative catalog name behind the membership, if any. */
  catalogLabel?: string;
  aiGrouped?: boolean;
}

export const lastIdSegment = (id: string): string => id.split('/').pop() || id;

/** Effective group label for one model: the def's display name, else the
 *  model id's last segment. A name equal to the FULL id says nothing, so the
 *  tail wins there. */
export const autoGroupLabel = (m: AutoComboSource): string => {
  const name = (m.name || '').trim().replace(/\s+/g, ' ');
  const tail = lastIdSegment(m.id);
  return name && name.toLowerCase() !== m.id.toLowerCase() ? name : tail;
};

/** Merge key for a group label: case and every separator/punctuation run are
 *  ignored, so "Kimi K3", "Kimi-K3" and "kimi_k3" are ONE model. Digits stay,
 *  so "K3-256K" can never merge into "K3". A punctuation-only label keeps its
 *  own (blocked) group instead of collapsing every unusable name together. */
export const autoMergeKey = (label: string): string => {
  const normalized = label.normalize('NFKC').toLowerCase();
  return normalized.replace(/[^\p{L}\p{N}]+/gu, '') || normalized;
};

/** Group label → client-visible combo id: lower-case, punctuation runs → '-',
 *  Unicode letters/digits kept (model names may be non-Latin). */
export const autoComboId = (label: string): string =>
  label
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '');

/** Provider id of a registered model id (`provider/model`); no slash means
 *  no provider segment, so the member sorts with the unlisted tail. */
export const modelProvider = (id: string): string => {
  const cut = id.indexOf('/');
  return cut > 0 ? id.slice(0, cut).toLowerCase() : '';
};

const memberProvider = (member: AutoComboMember): string =>
  (member.provider || modelProvider(member.id)).trim().toLowerCase();

/** Auto-create order: an explicitly declared provider priority first (earlier
 *  index wins), then every unlisted provider, each group by registered id.
 *  Connectivity is never an ordering key — a transient outage must not be
 *  frozen into saved routing config. */
export const sortAutoMembers = (
  members: readonly AutoComboMember[],
  providerPriority: readonly string[] = [],
): AutoComboMember[] => {
  const rank = new Map<string, number>();
  for (const provider of providerPriority) {
    const key = provider.trim().toLowerCase();
    if (key && !rank.has(key)) rank.set(key, rank.size);
  }
  const unlisted = rank.size;
  return members.slice().sort((a, b) => {
    const ar = rank.get(memberProvider(a)) ?? unlisted;
    const br = rank.get(memberProvider(b)) ?? unlisted;
    if (ar !== br) return ar - br;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
};

/** A label can copy one member's full display name (`DeepSeek V4.1 Flash
 *  1017`). Strip the trailing words that not every member id carries, so a
 *  family id never inherits a suffix that belongs to one provider variant. */
export const cleanAutoGroupLabel = (label: string, members: readonly AutoComboMember[]): string => {
  if (members.length < 2) return label;
  const memberKeys = members.map((m) => autoMergeKey(lastIdSegment(m.id)));
  const words = label.trim().split(/\s+/).filter(Boolean);
  while (words.length > 1) {
    const key = autoMergeKey(words[words.length - 1]);
    if (key && memberKeys.every((member) => member.includes(key))) break;
    words.pop();
  }
  return words.join(' ');
};

/**
 * Turn groups into candidate rows: assign each derived id, mark conflicts
 * against the combo/model/reserved universes, and suffix same-label slug
 * collisions so the list stays deterministic. Shared by the deterministic
 * builder and the AI-regroup preview — one id/conflict policy.
 */
export const finalizeAutoGroups = (
  groups: readonly AutoComboGroup[],
  existingCombos: ReadonlyMap<string, string>,
  reservedIds: ReadonlySet<string>,
  takenModelIds: ReadonlySet<string>,
  providerPriority: readonly string[] = [],
): AutoComboCandidate[] => {
  const used = new Set<string>();
  const claimedExisting = new Set<string>();
  const reserved = new Set([...reservedIds].map((id) => id.toLowerCase()));
  const taken = new Set([...takenModelIds].map((id) => id.toLowerCase()));

  // ONE combo per visible slug, always. Two catalog families may carry the
  // same display name (free/paid SKUs, an exact alias and its canonical
  // family); suffixing the id (`...-2`) would scatter one family across two
  // combos. Union the members instead and keep the first label spelling.
  const byBase = new Map<string, AutoComboGroup>();
  const unkeyed: AutoComboGroup[] = [];
  for (const group of groups) {
    const base = autoComboId(group.label);
    if (!base) {
      unkeyed.push(group);
      continue;
    }
    const prev = byBase.get(base);
    if (!prev) {
      byBase.set(base, { ...group, members: [...group.members] });
      continue;
    }
    const memberById = new Map(prev.members.map((m) => [m.id, m]));
    for (const member of group.members) {
      const seen = memberById.get(member.id);
      if (seen) memberById.set(member.id, { ...seen, connected: seen.connected || member.connected });
      else memberById.set(member.id, member);
    }
    prev.members = [...memberById.values()];
    prev.named = prev.named || group.named;
    prev.aiGrouped = prev.aiGrouped || group.aiGrouped;
  }

  const candidates = [...byBase.values(), ...unkeyed]
    .sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
    .map((group): AutoComboCandidate => {
      const members = sortAutoMembers(group.members, providerPriority);
      const base = autoComboId(group.label);
      // A reserved virtual name is OUR namespace, so its concrete spelling is
      // `<base>-model` before any existing-combo lookup happens.
      const stem = base && reserved.has(base) ? `${base}-model` : base;
      let conflict: string | undefined;
      if (!base) conflict = 'combos.autoConflictEmpty';
      else if (taken.has(stem)) conflict = 'combos.warnShadowModel';
      let id = base;
      let updatesExisting = false;
      if (!conflict) {
        // Reuse an existing combo's id and operator settings; a prior run may
        // already own the derived id.
        for (let n = 1; ; n++) {
          const candidate = n === 1 ? stem : `${stem}-${n}`;
          const key = candidate.toLowerCase();
          const existingId = existingCombos.get(key);
          if (existingId && !claimedExisting.has(key)) {
            id = existingId;
            updatesExisting = true;
            claimedExisting.add(key);
            used.add(key);
            break;
          }
          if (!existingId && !used.has(key) && !taken.has(key)) {
            id = candidate;
            used.add(key);
            break;
          }
        }
      }
      return {
        id,
        label: group.label,
        members,
        ...(group.aiGrouped ? { aiGrouped: true } : {}),
        ...(updatesExisting ? { updatesExisting: true } : {}),
        ...(conflict ? { conflict } : {}),
      };
    });

  return candidates;
};

/**
 * Group the registered physical models into candidates.
 *
 * Catalog-resolved models merge by canonical family and take the family's
 * representative catalog name. Everything else keeps the existing exact
 * display-name → id-tail rule. VIRTUAL addressable ids (`kind` auto / tier /
 * combo) and variant exposures are skipped — only `kind === 'model'` rows are
 * groupable.
 */
export const buildAutoComboCandidates = (
  models: readonly AutoComboSource[],
  connected: ReadonlySet<string>,
  existingCombos: ReadonlyMap<string, string>,
  reservedIds: ReadonlySet<string>,
  takenModelIds: ReadonlySet<string>,
  providerPriority: readonly string[] = [],
): AutoComboCandidate[] => {
  const groups = new Map<string, AutoComboGroup>();
  const physical = models
    .filter((m) => m.kind === 'model' && m.id)
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const m of physical) {
    const tail = lastIdSegment(m.id);
    const label = autoGroupLabel(m);
    const named = label !== tail;
    const hint = m.comboHint;
    const key = hint ? `catalog:${hint.family || hint.id}` : `name:${autoMergeKey(label)}`;
    const member = {
      id: m.id,
      provider: m.owned_by || modelProvider(m.id),
      // `local` is core-owned (ADR-0044) and never appears in providers.json:
      // absent from the provider list must not read as "offline".
      connected: m.owned_by === 'local' || Boolean(m.owned_by && connected.has(m.owned_by)),
    };
    const group = groups.get(key);
    if (!group) {
      groups.set(key, {
        label,
        named,
        members: [member],
        ...(hint ? { catalogLabel: hint.label } : {}),
      });
      continue;
    }
    if (hint && !group.catalogLabel) group.catalogLabel = hint.label;
    // A real def name beats a tail spelling for a fallback group's label.
    if (!group.catalogLabel && named && !group.named) {
      group.label = label;
      group.named = true;
    }
    group.members.push(member);
  }

  for (const group of groups.values()) {
    if (group.catalogLabel) {
      // The catalog name is the family base, but a trailing variant word that
      // NO member id carries (`... 1017`) must not become part of the combo id.
      group.label = cleanAutoGroupLabel(group.catalogLabel, group.members) || group.catalogLabel;
      group.named = true;
    } else {
      group.label = cleanAutoGroupLabel(group.label, group.members) || group.label;
    }
  }
  return finalizeAutoGroups([...groups.values()], existingCombos, reservedIds, takenModelIds, providerPriority);
};
