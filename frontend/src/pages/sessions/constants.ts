import { GitFork, Package, Scissors } from 'lucide-react';
import type { SessionRecord } from '../../lib/api';

export const PAGE_SIZES = [10, 20, 25, 50, 100, 200];

/** Inline chronology-rail width bounds (px), shared by the rail, its splitter,
 *  and its persisted preference. */
export const RAIL_DEFAULT_WIDTH = 264;
export const RAIL_MIN_WIDTH = 200;
export const RAIL_MAX_WIDTH = 480;

/** Indent step (px) per nesting depth of a subagent branch (table + card views). */
export const BRANCH_INDENT = 20;
/** Left offset (px) of the depth-0 guide rail inside the session cell: cell
 *  padding (14) + half the 12px branch icon − half the 2px rail, so each rail
 *  drops straight from its parent's caret / branch icon centre. */
export const BRANCH_RAIL_BASE = 14 + 6 - 1;

/**
 * Placeholder for a figure nothing measured: a BLANK line, not `—`.
 *
 * A dash is a glyph, so it reads as a VALUE — and, next to real numbers, as
 * broken data — where the honest answer is "nothing here". An empty line says
 * exactly that and stops competing with the figures around it. The
 * non-breaking space keeps the line's height, so a row/card with nothing
 * measured keeps the same height as one full of numbers (a table row must
 * never collapse, and a blank cell must not look like a layout accident).
 *
 * Both views use it now. Tooltips are untouched: a tooltip is prose, and
 * `—` inside a title still reads correctly there.
 */
export const NO_VALUE = '\u00A0';

/** Tier display: show the tier's own name (Lite / Plus / Pro / Ultra), not opaque numbers. */
export const TIER_LABEL: Record<SessionRecord['maxTier'], string> = {
  lite: 'sessions.tierNameLite',
  plus: 'sessions.tierNamePlus',
  pro: 'sessions.tierNamePro',
  ultra: 'sessions.tierNameUltra',
};
export const TIER_BADGE: Record<SessionRecord['maxTier'], string> = {
  lite: 'badge-success',
  plus: 'badge-info',
  pro: 'badge-warning',
  ultra: 'badge-amber',
};
// Hover tooltip restores the descriptor dropped from the compact badge
// (reuses the tier-policy page's own vocabulary — one source per tier name).
export const TIER_FULL_LABEL: Record<SessionRecord['maxTier'], string> = {
  lite: 'tierPolicy.tierLite',
  plus: 'tierPolicy.tierPlus',
  pro: 'tierPolicy.tierPro',
  ultra: 'tierPolicy.tierUltra',
};

/** Handoff modes as menu rows (ADR-0039 §8): the migrate button carries its own
 *  mode dropdown — the mode verb is the button label, the hint explains it in
 *  the menu — instead of a separate segmented control. */
export const HANDOFF_MODE_ROWS = [
  { value: 'fork', labelKey: 'sessions.handoffRunFork', hintKey: 'sessions.handoffModeForkHint', icon: GitFork },
  { value: 'compact', labelKey: 'sessions.handoffRunCompact', hintKey: 'sessions.handoffModeCompactHint', icon: Package },
  { value: 'trim', labelKey: 'sessions.handoffRunTrim', hintKey: 'sessions.handoffModeTrimHint', icon: Scissors },
] as const;

/**
 * Share of the decode window spent in felt pauses that reads as choppy. A
 * tenth means one dead second in every ten of streaming — the point where
 * users describe the stream as "stuck". Display threshold only — it colours
 * the figure, never hides or rewrites it.
 */
export const STALL_RATIO_WARN = 0.1;

export const DETAIL_PROTOCOL_WIDTH = 244;

// Column widths in PX, plus the horizontal floor derived from them. PX (not
// percentages) is the point: a percentage layout shrinks every column with
// the window until 13 columns are 20px wide and every value renders as an
// ellipsis. With a px floor the cells keep their honest widths and the body
// scrolls sideways below it (ScrollTable mirrors scrollLeft onto the head).
//   session  id + client-ref chips + first-prompt line (the widest cell)
//   apps     app-key / client badges, two lines deep when several appear
//   model    model id over provider + tier badge on the provider line — the
//            former standalone tier column merged here (a Combo badge or an
//            explicit-mode dash is unreadable without the model context)
//   tokens   the 1×4 volume stack (In / Cached / Out / Hit): one metric
//            per line — a 2×2 half-column proved too narrow for label +
//            value, so the full width belongs to each row now
//   speed    TTFT P50 / TTFT P95 / output tok/s / stall ratio — 1×4 stack,
//            same shape as tokens
//   cost     sub-dollar `$0.078535` is the widest honest figure (9 glyphs at
//            11px mono + 28px cell padding = 93px, hence 96); dollar-and-up
//            values render 2 decimals (`$267.47`) and the exact number rides
//            the cell tooltip.
//   actions  ONE pinned column (sticky right): detail eye + usage chart +
//            delete + capture jump — the row's whole click surface. With 12
//            data columns the body scrolls sideways on narrow windows, and
//            the actions would otherwise be the FIRST thing scrolled out of
//            view; pinning keeps them reachable without scrolling. The
//            former `detail` / `capture` columns are folded in here.
//
// Widths are MEASURED against real session data, not guessed. `cost` was 68
// and overflowed by 26px on EVERY row — cost text carries no ellipsis, so it
// bled into the Active column and made both look cramped — while `tokens`
// carried ~30px of dead space per half. The rebalance moves that slack to
// cost and leaves the table's total width (i.e. how much it scrolls
// sideways) unchanged.
export const COL_W = {
  session: 156,
  apps: 88,
  // Model + tier in one cell (badge rides the provider line): the former
  // standalone tier column's 82px moved here.
  model: 186,
  // Decision-mode icon sits inline before the switch count; 68 covers the
  // 12px icon + gap + GitBranch icon + ×N on one line.
  switches: 68,
  turns: 54,
  requests: 58,
  tokens: 150,
  speed: 140,
  cost: 96,
  // 84 (was 68): a non-today row stacks its date above the clock, and the
  // widest honest date line (a cross-year `11/21/2026` in text-2xs mono) must
  // fit whole rather than ellipsize — the date is the message there.
  active: 84,
  actions: 128,
} as const;
export const colMinWidth =
  COL_W.session + COL_W.apps + COL_W.model + COL_W.switches + COL_W.turns +
  COL_W.requests + COL_W.tokens + COL_W.speed + COL_W.cost + COL_W.active + COL_W.actions;
