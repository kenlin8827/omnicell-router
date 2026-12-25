import type { TraceRecord } from '../../../lib/api';
import { formatReason, type Translate } from '../../../lib/reason';

export type SwitchKind = 'first' | 'ratchet' | 'reset' | 'fallback' | 'switch';
export type TraceDecisionMode = 'manual' | 'auto';

export interface SwitchEvent {
  at: number;
  from: string | null;
  to: string;
  kind: SwitchKind;
  /** Manual vs automatic decision for the trace that produced this event.
   *  Absent on continuations (`session_pinned` / non-primary) and legacy rows. */
  decisionMode?: TraceDecisionMode;
  detail?: string;
  /** When the reason template carries a `{tier}` slot: the localized text
   *  around it, plus the raw tier id for badge lookup (TIER_BADGE/TIER_LABEL).
   *  The trail row renders pre + tier badge + post; `detail` stays the clean
   *  plain string for the tooltip. `model` (judge decision codes only) joins the
   *  tooltip as a suffix line — never inline. */
  tieredDetail?: { tier: string; pre: string; post: string; model?: string };
}

const MANUAL_DECISION_SOURCES = new Set(['forced', 'combo', 'mode']);
const AUTO_DECISION_SOURCES = new Set(['route_entry', 'judge_prior', 'default']);
const MANUAL_REASON_CODES = new Set(['forced', 'combo', 'mode', 'explicit.model']);
const AUTO_REASON_CODES = new Set([
  'entry.hit',
  'auto.default',
  'default',
  'judge.adopted',
  'judge.system_one',
  'judge.system_one_uncalibrated',
  'l2.system_one',
  'l2.system_one_uncalibrated',
]);

/**
 * Mirror of the backend `traceDecisionMode` (session-row.ts): one trace's
 * manual/auto authority. Continuations reuse a prior primary decision and stay
 * unlabelled; directive-bearing turns are manual client overrides.
 */
export const traceDecisionModeOf = (
  routing: TraceRecord['routing'] | undefined
): TraceDecisionMode | null => {
  if (!routing) return null;
  const code = routing.reasonCode;
  if (code?.startsWith('directive.')) return 'manual';
  const source = routing.decisionSource;
  if (routing.isPrimary === false || source === 'session_pinned') return null;
  if (source) {
    if (MANUAL_DECISION_SOURCES.has(source)) return 'manual';
    if (AUTO_DECISION_SOURCES.has(source)) return 'auto';
  }
  if (!code || code === 'session.continuation') return null;
  if (MANUAL_REASON_CODES.has(code)) return 'manual';
  if (AUTO_REASON_CODES.has(code) || code.startsWith('judge.') || code.startsWith('l2.')) return 'auto';
  return null;
};

export const SWITCH_BADGE: Record<SwitchKind, string> = {
  first: 'badge-info',
  ratchet: 'badge-warning',
  reset: 'badge-success',
  fallback: 'badge-danger',
  switch: '',
};

export const SWITCH_LABEL: Record<SwitchKind, string> = {
  first: 'sessions.switchFirst',
  ratchet: 'sessions.switchRatchet',
  reset: 'sessions.switchReset',
  fallback: 'sessions.switchFallback',
  switch: 'sessions.switchPlain',
};

/** Spine-dot color per switch kind — mirrors the SWITCH_BADGE hues. */
export const SWITCH_DOT: Record<SwitchKind, string> = {
  first: 'var(--accent)',
  ratchet: 'var(--accent-amber)',
  reset: 'var(--accent-emerald)',
  fallback: 'var(--accent-rose)',
  switch: 'var(--text-dim)',
};

/**
 * Provider namespace shared by EVERY ref in the list, when all carry the
 * same `provider/` prefix. The modal prints the prefix once as a header
 * chip and keeps rows short (`glm-5.3-flash` instead of repeating a
 * 30-char ref per row); the rows' own tooltips carry the full refs.
 * Mixed or prefix-less models return null and rows fall back to full refs.
 */
export const commonProviderOf = (models: ReadonlyArray<string | null | undefined>): string | null => {
  let ns: string | null = null;
  for (const m of models) {
    if (!m) continue;
    const slash = m.indexOf('/');
    const p = slash < 0 ? '' : m.slice(0, slash);
    if (ns === null) ns = p;
    else if (ns !== p) return null;
  }
  return ns ? ns : null;
};

/**
 * Split a tier-bearing reason text around its `{tier}` slot: rebuilds the
 * localized string with a sentinel in the slot, then cuts. The trail row
 * renders pre + tier badge + post, borrowing the sessions-table badge hues
 * (TIER_BADGE/TIER_LABEL) so a tier judgment pops out of the gray detail
 * line. Undefined when the code carries no `tier` param or the sentinel
 * did not survive the rebuild (unknown code -> raw-reason fallback) — the
 * guard is structural, no code allowlist needed.
 *
 * The routing judge's model id never renders inline (it reads like the tier was
 * inferred FROM the model — it is not; the routing judge is a dedicated decision
 * pair): it rides back as `model` for a tooltip suffix line instead.
 */
const TIER_SENTINEL = '\u0000';
export const tieredDetailOf = (
  tr: TraceRecord,
  t: Translate
): { tier: string; pre: string; post: string; model?: string } | undefined => {
  const params = tr.routing?.reasonParams;
  const tier = params?.tier;
  if (!params || typeof tier !== 'string') return undefined;
  const withSentinel = formatReason(
    tr.routing?.reasonCode,
    {
      ...params,
      tier: TIER_SENTINEL,
      // Decision confidence as a 0-100 integer for the judge templates — the
      // number is the routing judge's own (self-reported on the converted path,
      // which is exactly what the "uncalibrated" caveat marks). Other
      // {tier} templates have no {confidence} slot and ignore it.
      confidence: Math.round((tr.routing?.confidence ?? 0) * 100),
    },
    tr.routing?.reason,
    t
  );
  const cut = withSentinel.indexOf(TIER_SENTINEL);
  if (cut < 0) return undefined;
  const code = tr.routing?.reasonCode;
  return {
    tier,
    pre: withSentinel.slice(0, cut),
    post: withSentinel.slice(cut + TIER_SENTINEL.length),
    model:
      (code === 'judge.system_one' || code === 'judge.system_one_uncalibrated' ||
        code === 'l2.system_one' || code === 'l2.system_one_uncalibrated') &&
      typeof params.model === 'string'
        ? params.model
        : undefined,
  };
};

/**
 * Derive the model-switch timeline from a session's chronological traces:
 * a switch happens wherever the executed model differs from the previous
 * request. Failure-driven changes (fallback/failover) are tagged separately
 * from ratchet escalations. Reasons are localized when the trace carries a
 * known `reasonCode`; anything older shows the gateway's own wording.
 */
export const buildSwitchTimeline = (traces: TraceRecord[], t: Translate): SwitchEvent[] => {
  const events: SwitchEvent[] = [];
  let prev: string | null = null;
  for (const tr of traces) {
    // Helper calls (compaction, titles, Claude Code's blocking guard) attach to
    // the session but carry no turn. Counting their model as a switch turns
    // every helper/main pair into a fabricated conversation model change.
    if (tr.turnIndex === null) continue;
    const model = tr.execution.modelUsed;
    const decisionMode = traceDecisionModeOf(tr.routing) ?? undefined;
    // Merge decision confidence (0-100) into the params so the judge templates'
    // {confidence} slot renders on this path too — the backend reasonParams
    // carry only {model, tier} (+{effort}). Other templates have no
    // {confidence} slot and ignore it, so this is safe for every code.
    const routingDetail = formatReason(
      tr.routing?.reasonCode,
      { ...tr.routing?.reasonParams, confidence: Math.round((tr.routing?.confidence ?? 0) * 100) },
      tr.routing?.reason,
      t
    );
    if (prev === null) {
      events.push({
        at: tr.timestamp,
        from: null,
        to: model,
        kind: 'first',
        decisionMode,
        detail: routingDetail,
        tieredDetail: tieredDetailOf(tr, t),
      });
    } else if (model !== prev) {
      const code = tr.routing?.reasonCode;
      // Structured code is authoritative; sessionRatchetApplied covers rows written before codes existed.
      const reset = code === 'session.ratchet_reset';
      const ratcheted =
        code === 'session.escalated' || code === 'session.ratchet' || tr.routing?.sessionRatchetApplied === true;
      const kind: SwitchKind =
        tr.execution.fallbackOccurred || tr.execution.failoverOccurred
          ? 'fallback'
          : reset
            ? 'reset'
            : ratcheted
              ? 'ratchet'
              : 'switch';
      // Failover narrative only when it tells a story: the pool pushes its
      // first candidate into failoverPath unconditionally (orchestrator
      // failoverAttempts), so a clean turn still carries a single-entry path —
      // preferring it would clobber the real routing reason with the bare
      // model ref.
      const fp = tr.execution.failoverPath;
      const failoverStory =
        tr.execution.failoverOccurred && fp && fp.length > 1 ? fp.join(' → ') : undefined;
      const detail = tr.execution.fallbackReason || failoverStory || routingDetail;
      events.push({
        at: tr.timestamp,
        from: prev,
        to: model,
        kind,
        decisionMode,
        detail,
        // A badge only matches when the displayed text IS the reason template
        // — a fallbackReason / failover story has no {tier} slot to cut into.
        tieredDetail: detail === routingDetail ? tieredDetailOf(tr, t) : undefined,
      });
    }
    prev = model;
  }
  return events;
};
