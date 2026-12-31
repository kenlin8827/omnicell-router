import type { ComboConfig, RouterConfig } from '../config/types.js';
import { isModelAllowed } from '../auth/model-access.js';
import { COMBO_REF_PREFIX, isComboRef, MEMBER_TIER_ORDER, resolveTierMembers } from '../providers/member-match.js';
import { isAutoTier } from '../providers/tier-membership-mode.js';
import { globMatch } from '../utils/glob.js';

/**
 * Where a maintained model id (`provider/modelKey`, the registry id) is still
 * named by config. The delete confirmation reads this list — it is ADVISORY,
 * never a write gate: the operator may delete a model to clean up its
 * references too, and an orphan tier pattern already surfaces on the tiers
 * save check.
 *
 * The scanned surfaces are the explicit modelRef carriers of the config tree:
 * manual tier member rules (auto rungs project policy and ignore `members`),
 * combos, API-key model access entries (exact / `*` wildcard entries that
 * match this id — tier aliases name a pool, not a model), the routing judge,
 * the console translation default and the System One default model.
 */
export type ModelReference =
  | { kind: 'tier'; tier: string; pattern: string }
  | { kind: 'combo'; comboId: string }
  | { kind: 'apiKey'; keyId: string; keyName: string; mode: 'allow' | 'deny' }
  | { kind: 'judge' }
  | { kind: 'defaultModel'; field: 'translation' }
  | { kind: 'systemone' };

function comboModelIds(combo: ComboConfig): string[] {
  const ids: string[] = [];
  for (const entry of combo.models || []) {
    const id = typeof entry === 'string' ? entry : entry?.id;
    if (typeof id === 'string' && id) ids.push(id);
  }
  return ids;
}

/** Every config reference to `modelId` (the full `provider/modelKey` id). */
export function findModelReferences(config: RouterConfig, modelId: string): ModelReference[] {
  if (!modelId) return [];
  const refs: ModelReference[] = [];

  const resolved = resolveTierMembers(config.tiers);
  for (const tier of MEMBER_TIER_ORDER) {
    // An auto rung projects tier-auto-policy over the live universe; its disk
    // `members` are dormant and do not reference anything at routing time.
    if (isAutoTier(config.tiers, tier)) continue;
    for (const rule of resolved.tiers[tier]) {
      const pattern = rule.pattern.trim();
      if (!pattern) continue;
      if (isComboRef(pattern)) {
        const comboId = pattern.slice(COMBO_REF_PREFIX.length);
        const combo = (config.combos || []).find((c) => c?.id === comboId);
        if (combo && comboModelIds(combo).includes(modelId)) refs.push({ kind: 'tier', tier, pattern });
      } else if (globMatch(pattern, modelId)) {
        refs.push({ kind: 'tier', tier, pattern });
      }
    }
  }

  for (const combo of config.combos || []) {
    if (combo?.id && comboModelIds(combo).includes(modelId)) refs.push({ kind: 'combo', comboId: combo.id });
  }

  for (const key of config.apiKeys || []) {
    const access = key?.modelAccess;
    if (!access || !Array.isArray(access.models)) continue;
    // One entry at a time keeps the exact / `*` wildcard semantics of the
    // access check and excludes tier-alias entries (no tier is passed).
    if (access.models.some((entry) => isModelAllowed(modelId, { mode: 'allow', models: [entry] }))) {
      refs.push({ kind: 'apiKey', keyId: key.id, keyName: key.name, mode: access.mode });
    }
  }

  if ((config.judge?.model ?? '').trim() === modelId) refs.push({ kind: 'judge' });
  if ((config.defaultModels?.translation ?? '').trim() === modelId) {
    refs.push({ kind: 'defaultModel', field: 'translation' });
  }
  if ((config.systemone?.defaultModel ?? '').trim() === modelId) refs.push({ kind: 'systemone' });

  return refs;
}
