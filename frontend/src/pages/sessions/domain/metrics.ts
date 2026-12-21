import type { DroppedToolDef, SessionRecord } from '../../../lib/api';
import type { Translate } from '../../../lib/reason';
import { NO_VALUE } from '../constants';

/**
 * Bytes per token used to estimate a prompt's token cost from measured BYTES.
 *
 * The gateway never sees the model's tokenizer, so this is an estimate and the
 * UI says so (`≈`). 3.6 is the ratio measured on the production traffic this
 * note was written from — `docs/design/prefix-overhead.md` states the figure and
 * its derivation; change it there first, then here.
 */
const PREFIX_BYTES_PER_TOKEN = 3.6;

/**
 * Share of a session's prompt that its FIXED prefix consumes before the
 * advisory is worth a row. Below this the prefix is not where the money or the
 * context window goes, and a permanent extra line would cost every row height
 * to say nothing.
 */
const PREFIX_ADVISORY_SHARE = 0.25;

export interface FixedPrefixAdvisory {
  /** Estimated share of the session's average prompt, as an integer percent. */
  pct: number;
  /** Average prefix KB per request — the size the operator would act on. */
  kb: number;
}

/**
 * The overhead advisory's arithmetic, or `null` when this row cannot state it.
 *
 * Use only traces with measured prefixes for both sides of the ratio.
 * Older gateways and sessions without measurements have no advisory.
 */
export function fixedPrefixAdvisory(s: SessionRecord): FixedPrefixAdvisory | null {
  if (!(s.fixedPrefixTurns > 0 && s.fixedPrefixInputTokens > 0)) return null;
  const share = s.fixedPrefixBytes / PREFIX_BYTES_PER_TOKEN / s.fixedPrefixInputTokens;
  if (share < PREFIX_ADVISORY_SHARE) return null;
  return {
    pct: Math.round(share * 100),
    kb: Math.round(s.fixedPrefixBytes / s.fixedPrefixTurns / 1024),
  };
}

/**
 * Compact token display for the fixed-layout table: a 7-digit count (~65px
 * in mono 12px) overflows its half and would ellipsize (table-layout:fixed
 * plus the grid's minmax(0,1fr) halves), so ≥100K collapses to a
 * 38.9K/4.3M-style number; the exact value stays in the row tooltip.
 */
const COMPACT_FMT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
export const tokenDisplay = (v: number): string => (v >= 100_000 ? COMPACT_FMT.format(v) : v.toLocaleString());

/** Human-readable list of dropped tool definitions, e.g. `apply_patch (custom) · web_search (builtin) ×2`. */
export const formatDroppedTools = (
  tools: ReadonlyArray<DroppedToolDef & { count?: number }> | undefined,
): string =>
  (tools ?? [])
    .map((tool) => `${tool.name} (${tool.type})${tool.count && tool.count > 1 ? ` ×${tool.count}` : ''}`)
    .join(' · ');

/** Session-level tooltip: count + the exact tools that were dropped. */
export const droppedToolsTip = (s: SessionRecord, t: Translate): string => {
  const lines = [t('sessions.droppedToolsTip', { count: s.droppedToolTurns, defs: s.droppedToolDefs })];
  const names = formatDroppedTools(s.droppedTools);
  if (names) lines.push(names);
  return lines.join('\n');
};

/** Per-request tooltip: count + the exact tools this request lost. */
export const droppedToolsTraceTip = (
  count: number,
  tools: DroppedToolDef[] | undefined,
  t: Translate,
): string => {
  const lines = [t('sessions.droppedToolsTraceTip', { defs: count })];
  const names = formatDroppedTools(tools);
  if (names) lines.push(names);
  return lines.join('\n');
};

/**
 * Compact percent for the stall-ratio cell: a BLANK line when no gap was
 * measurable, '0%' for a measured smooth stream, '<1%' so a small but real
 * share is never rounded down into "0%", and whole percents above that.
 */
export const fmtStallRatio = (share: number | undefined): string => {
  if (share === undefined) return NO_VALUE;
  if (share <= 0) return '0%';
  if (share < 0.01) return '<1%';
  return `${Math.round(share * 100)}%`;
};

/**
 * ONE-string model reference in the canonical `namespace/id` order — the same
 * spelling the request-detail table prints and the same namespace the wire id
 * uses (ADR-0003 `modelRef`). Used where a cell has the width for a single
 * line (the session-detail summary card): the two stacked lines of
 * `ModelRefCell` exist only because the narrow LIST column cannot fit one.
 *
 * Reuses ModelRefCell's rule for the namespace: the serving provider wins, and
 * the id's own prefix is stripped only when it IS that provider — an id that
 * merely contains a slash keeps its full spelling rather than losing a segment.
 */
export const modelFullRef = (model: string | null, provider?: string | null): string => {
  if (model === null) return '—';
  const slash = model.indexOf('/');
  const inlineNs = slash < 0 ? null : model.slice(0, slash);
  const ns = provider && provider.length > 0 ? provider : inlineNs;
  if (ns === null) return model;
  return ns === inlineNs ? model : `${ns}/${model}`;
};

// Legacy wire values from persisted traces map onto their current
// equivalents ('l2-decision' was renamed to 'judge'); unknown values fall
// through to the default label so a stale disk row can never crash the cell.
const EFFORT_SOURCE_KEY: Record<string, string> = {
  client: 'sessions.thinkSrcClient',
  judge: 'sessions.thinkSrcJudge',
  'l2-decision': 'sessions.thinkSrcJudge',
  entry: 'sessions.thinkSrcEntry',
  directive: 'sessions.thinkSrcDirective',
  // Legacy wire value: pre-directive traces recorded 'escalation'.
  escalation: 'sessions.thinkSrcDirective',
  default: 'sessions.thinkSrcDefault',
};
export const effortSourceKey = (src: string): string => EFFORT_SOURCE_KEY[src] ?? 'sessions.thinkSrcDefault';

/**
 * Tier-cell tooltip suffix: the LATEST turn's thinking-effort sample, lifted
 * from the session aggregates (`last*Effort*` fields). Effort floats per
 * turn and is never ratcheted (ADR-0012), so the line is explicitly worded
 * "last turn" — it must never read as a session lock next to the tier
 * ceiling. '' when the last trace predates the effort fields. Mirrors
 * EffortCell's rendering rules (gateway mark — icon in the cell, text
 * `auto·` prefix here since tooltips are plain text; degraded `req→act`).
 */
export const lastEffortTip = (s: SessionRecord, t: Translate): string => {
  const req = s.lastRequestedEffort;
  const act = s.lastActualEffort;
  if (!req && !act) return '';
  const src = s.lastEffortSource;
  const degraded = s.lastReasoningDegraded === true;
  const gatewayDecided = src !== undefined && src !== 'client';
  const level = degraded && req && act && req !== act ? `${req}→${act}` : act ?? req;
  const marked = `${gatewayDecided ? t('sessions.thinkAutoMark') : ''}${level}`;
  return (
    `\n${t('sessions.thinkLast', { effort: marked })}` +
    (src ? `\n${t('sessions.thinkSource', { source: t(effortSourceKey(src)) })}` : '')
  );
};
