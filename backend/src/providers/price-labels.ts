/**
 * Price labels for the AUTO tier policy (ADR-0003 §2).
 *
 * A label is a visible, operator-editable price range (USD per 1M tokens).
 * Every registered model gets exactly one label from its declared rates:
 * - `free`    — input AND output rates both declared as 0
 * - `unknown` — no complete, valid price (a missing rate is never read as 0)
 * - otherwise the FIRST range label whose bounds hold for both rates; the
 *   last range label is the open top range, so every priced model lands.
 *
 * Each auto rung then admits an ordered subset of label ids
 * (`tiers.<tier>.autoPriceLabels`). Labels never look at model names.
 */
import {
  DEFAULT_PRICE_LABELS,
  DEFAULT_TIER_PRICE_LABELS,
  PRICE_LABEL_FREE,
  PRICE_LABEL_UNKNOWN,
} from '../config/defaults.js';
import type { PriceLabel, TiersConfig } from '../config/types.js';
import type { TierLevel } from '../types/router.js';
import { MEMBER_TIER_ORDER } from './member-match.js';
import { priceOrInf } from './price-order.js';

const FIXED_LABEL_IDS = new Set([PRICE_LABEL_FREE, PRICE_LABEL_UNKNOWN]);
const LABEL_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_LABEL_NAME = 40;
const MAX_RANGE_LABELS = 12;

function boundOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Normalize an operator-supplied range-label list. Drops malformed rows,
 * fixed ids and duplicates; the last kept row loses its bounds (it is the
 * open top range). Returns undefined when nothing valid remains, so callers
 * fall back to the factory table instead of admitting nothing.
 */
export function sanitizePriceLabels(input: unknown): PriceLabel[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const seen = new Set<string>();
  const out: PriceLabel[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id.trim().toLowerCase() : '';
    if (!LABEL_ID_RE.test(id) || FIXED_LABEL_IDS.has(id) || seen.has(id)) continue;
    seen.add(id);
    const label: PriceLabel = { id };
    const name = typeof row.name === 'string' ? row.name.trim().slice(0, MAX_LABEL_NAME) : '';
    if (name) label.name = name;
    const maxInput = boundOf(row.maxInput);
    const maxOutput = boundOf(row.maxOutput);
    if (maxInput !== undefined) label.maxInput = maxInput;
    if (maxOutput !== undefined) label.maxOutput = maxOutput;
    out.push(label);
    if (out.length >= MAX_RANGE_LABELS) break;
  }
  if (out.length === 0) return undefined;
  const top = out[out.length - 1]!;
  delete top.maxInput;
  delete top.maxOutput;
  return out;
}

/** The effective range labels: the configured list, else the factory table. */
export function resolvePriceLabels(tiers: TiersConfig | undefined): PriceLabel[] {
  return sanitizePriceLabels(tiers?.priceLabels) ?? DEFAULT_PRICE_LABELS.map((l) => ({ ...l }));
}

/**
 * Ordering guard for the range table: bounds must relax row by row (an omitted
 * bound counts as unbounded). Without it a wider earlier row masks a narrower
 * later one under first-match-wins and models silently land in the wrong
 * label. Returns a readable error naming the offending row, or null. Checked
 * on the sanitized table at both save boundaries; load stays permissive so an
 * already-written table still resolves deterministically.
 */
export function priceLabelOrderError(labels: readonly PriceLabel[] | undefined): string | null {
  if (!labels) return null;
  const bound = (v: number | undefined): number => (v === undefined ? Infinity : v);
  for (let i = 1; i < labels.length; i++) {
    const prev = labels[i - 1]!;
    const cur = labels[i]!;
    if (bound(cur.maxInput) < bound(prev.maxInput)) {
      return `tiers.priceLabels[${i}] (${cur.id}) maxInput ${cur.maxInput ?? '∞'} must be >= ${prev.maxInput} (${prev.id})`;
    }
    if (bound(cur.maxOutput) < bound(prev.maxOutput)) {
      return `tiers.priceLabels[${i}] (${cur.id}) maxOutput ${cur.maxOutput ?? '∞'} must be >= ${prev.maxOutput} (${prev.id})`;
    }
  }
  return null;
}

/** Every label id a rung may reference under `labels`. */
export function knownPriceLabelIds(labels: PriceLabel[]): Set<string> {
  return new Set([PRICE_LABEL_FREE, PRICE_LABEL_UNKNOWN, ...labels.map((l) => l.id)]);
}

/**
 * Normalize a rung's label list against the known ids: unknown ids and
 * duplicates drop, order is kept. An explicit empty list is a legal "admit
 * none"; a non-empty list that resolves to nothing (every id unknown) collapses
 * to absent so the factory preset applies instead of silently admitting none.
 */
export function sanitizeAutoPriceLabels(input: unknown, known: Set<string>): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim().toLowerCase();
    if (known.has(id) && !out.includes(id)) out.push(id);
  }
  if (out.length === 0 && input.length > 0) return undefined;
  return out;
}

/** One rung's effective, ordered label admission list. */
export function resolveTierPriceLabels(
  tiers: TiersConfig | undefined,
  tier: TierLevel,
  labels: PriceLabel[] = resolvePriceLabels(tiers),
): string[] {
  const known = knownPriceLabelIds(labels);
  const configured = sanitizeAutoPriceLabels(tiers?.[tier]?.autoPriceLabels, known);
  if (configured) return configured;
  return DEFAULT_TIER_PRICE_LABELS[tier].filter((id) => known.has(id));
}

/** The slice of a model a price label reads: its declared rates. A
 *  registration and a catalog cost block both satisfy it. */
export interface PriceCarrier {
  pricing?: { input?: number; output?: number };
}

/** True when the model carries a complete, valid input + output price. */
export function hasKnownPrice(model: PriceCarrier): boolean {
  return Number.isFinite(priceOrInf(model.pricing?.input)) && Number.isFinite(priceOrInf(model.pricing?.output));
}

/** The one label a model's declared rates map to. */
export function priceLabelOf(model: PriceCarrier, labels: PriceLabel[]): string {
  const input = priceOrInf(model.pricing?.input);
  const output = priceOrInf(model.pricing?.output);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return PRICE_LABEL_UNKNOWN;
  if (input === 0 && output === 0) return PRICE_LABEL_FREE;
  for (let i = 0; i < labels.length - 1; i++) {
    const label = labels[i]!;
    if (label.maxInput !== undefined && input > label.maxInput) continue;
    if (label.maxOutput !== undefined && output > label.maxOutput) continue;
    return label.id;
  }
  return labels[labels.length - 1]?.id ?? PRICE_LABEL_UNKNOWN;
}

/**
 * Write-boundary normalization for the two label fields of a tiers object
 * (load and save). Invalid lists collapse to absent (= factory table).
 */
export function sanitizeTiersPriceLabels(tiers: TiersConfig): TiersConfig {
  const next: TiersConfig = { ...tiers };
  const labels = sanitizePriceLabels(next.priceLabels);
  if (labels) next.priceLabels = labels;
  else delete next.priceLabels;
  const known = knownPriceLabelIds(labels ?? [...DEFAULT_PRICE_LABELS]);
  for (const tier of MEMBER_TIER_ORDER) {
    const policy = next[tier];
    if (!policy || policy.autoPriceLabels === undefined) continue;
    const list = sanitizeAutoPriceLabels(policy.autoPriceLabels, known);
    const rung = { ...policy };
    if (list) rung.autoPriceLabels = list;
    else delete rung.autoPriceLabels;
    next[tier] = rung;
  }
  return next;
}
