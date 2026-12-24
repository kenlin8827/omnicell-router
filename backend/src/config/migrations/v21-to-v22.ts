/**
 * Migration v21 → v22 — per-tier `routing.tiers.<tier>.membershipMode` (ADR-0003).
 *
 * v21 had no membership mode: every install was manual, and a brand-new
 * config.yaml started with four empty pools so `auto` could not route until
 * the operator curated members. v22 adds `membershipMode: auto | manual` on
 * EACH rung so an operator can keep one tier curated while another stays auto.
 *
 * The step MOVES NOTHING. It only materialises the mode the upgrade policy
 * already decided:
 *   - any rung with a non-empty `members` list → every omitted rung becomes
 *     `manual` (curated installs keep their pools byte-for-byte; empty
 *     siblings do not silently become auto)
 *   - four empty rungs / missing `members` keys → every omitted rung becomes
 *     `auto`
 *   - explicit `routing.tiers: {}` → stays `{}` (operator asked for no pools;
 *     load still treats that as manual)
 *
 * An EXISTING per-tier `membershipMode` is never overwritten. A leftover
 * global `membershipMode` (local draft only) is copied onto rungs that lack
 * their own mode, then dropped. Nested keys ride the existing `routing.tiers`
 * layout row, so the layout is unchanged.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V22` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v23 ships.
 */
import { SECTION_MOVES_V21, type DiskConfigV21 } from './v20-to-v21.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v22 layout: unchanged from v21 — the mode rides inside `routing.tiers`. */
export const SECTION_MOVES_V22: ReadonlyArray<SectionMove> = SECTION_MOVES_V21;

/** Disk format of schemaVersion 22: v21 with per-tier `membershipMode`. */
export type DiskConfigV22 = DiskConfigV21;

const TIER_KEYS = ['lite', 'plus', 'pro', 'ultra'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMode(value: unknown): value is 'auto' | 'manual' {
  return value === 'auto' || value === 'manual';
}

function hasCommittedMembers(tiers: Record<string, unknown>): boolean {
  for (const tier of TIER_KEYS) {
    const policy = tiers[tier];
    if (!isPlainObject(policy)) continue;
    const members = policy.members;
    if (Array.isArray(members) && members.length > 0) return true;
  }
  return false;
}

function fallbackMode(tiers: Record<string, unknown>): 'auto' | 'manual' {
  if (isMode(tiers.membershipMode)) return tiers.membershipMode;
  if (Object.keys(tiers).length === 0) return 'manual';
  if (hasCommittedMembers(tiers)) return 'manual';
  return 'auto';
}

function materialiseTierModes(tiers: Record<string, unknown>): Record<string, unknown> {
  const fallback = fallbackMode(tiers);
  const next: Record<string, unknown> = { ...tiers };
  delete next.membershipMode;
  for (const tier of TIER_KEYS) {
    const raw = next[tier];
    const policy = isPlainObject(raw) ? { ...raw } : {};
    if (!isMode(policy.membershipMode)) policy.membershipMode = fallback;
    next[tier] = policy;
  }
  return next;
}

export const migrationV21ToV22: Migration = {
  from: 21,
  to: 22,
  warn: [
    'schemaVersion 22 adds routing.tiers.<tier>.membershipMode (auto | manual; ADR-0003): curated member lists stay manual on every rung, empty-pool installs become auto so `auto` can route after a provider is connected; an explicit routing.tiers: {} stays a manual empty-pool choice',
  ],
  migrate: (raw) => {
    const disk = { ...raw };
    const routingRaw = disk.routing;
    if (routingRaw !== undefined && !isPlainObject(routingRaw)) return disk;
    const routing = { ...(routingRaw ?? {}) };
    const tiersRaw = routing.tiers;
    if (tiersRaw === undefined) {
      routing.tiers = {
        lite: { membershipMode: 'auto' },
        plus: { membershipMode: 'auto' },
        pro: { membershipMode: 'auto' },
        ultra: { membershipMode: 'auto' },
      };
      disk.routing = routing;
      return disk;
    }
    if (!isPlainObject(tiersRaw)) return disk;
    if (Object.keys(tiersRaw).length === 0) {
      disk.routing = routing;
      return disk;
    }
    routing.tiers = materialiseTierModes(tiersRaw);
    disk.routing = routing;
    return disk;
  },
};
