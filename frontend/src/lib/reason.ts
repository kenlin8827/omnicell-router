import type { ReasonParams } from './api';

/** Shape of `t` from useI18n, so this helper can live outside components. */
export type Translate = (path: string, params?: Record<string, string | number>) => string;

/**
 * Gateway reason vocabulary -> locale key. Codes not listed here, and rows
 * written before the gateway emitted codes at all, fall back to the raw English
 * `reason` so old traces never render blank.
 * `session.sticky` and `combo` are emitted by the gateway too (backend
 * session-manager / orchestrator) even though the original spec listed only the
 * codes above it — kept so those paths are not left in English.
 */
const REASON_KEY: Record<string, string> = {
  forced: 'routing.reason.forced',
  default: 'routing.reason.default',
  'auto.default': 'routing.reason.default',
  'entry.hit': 'routing.reason.entryHit',
  'directive.tier_up': 'routing.reason.directiveTierUp',
  'directive.tier_down': 'routing.reason.directiveTierDown',
  'directive.effort_up': 'routing.reason.directiveEffortUp',
  'directive.effort_down': 'routing.reason.directiveEffortDown',
  'directive.tier_set': 'routing.reason.directiveTierSet',
  'directive.effort_set': 'routing.reason.directiveEffortSet',
  'judge.system_one': 'routing.reason.judgeSystemOne',
  'judge.system_one_uncalibrated': 'routing.reason.judgeSystemOneUncalibrated',
  // Legacy wire codes from persisted traces (pre-rename spelling).
  'l2.system_one': 'routing.reason.judgeSystemOne',
  'l2.system_one_uncalibrated': 'routing.reason.judgeSystemOneUncalibrated',
  'explicit.model': 'routing.reason.explicitModel',
  'session.escalated': 'routing.reason.sessionEscalated',
  'session.ratchet': 'routing.reason.sessionRatchet',
  'session.ratchet_reset': 'routing.reason.sessionRatchetReset',
  'session.preserved': 'routing.reason.sessionPreserved',
  'session.continuation': 'routing.reason.sessionContinuation',
  'session.sticky': 'routing.reason.sessionSticky',
  combo: 'routing.reason.combo',
  // Circuit-breaker trip reasons (backend BreakerReasonCode): cause codes render
  // alone on a hard trip; trigger codes wrap a cause whose code rides along as
  // params.cause_code with its params flattened into the same map.
  'breaker.quota': 'guardrails.reasonQuota',
  'breaker.auth': 'guardrails.reasonAuth',
  'breaker.rate_limit': 'guardrails.reasonRateLimit',
  'breaker.network': 'guardrails.reasonNetwork',
  'breaker.unknown': 'guardrails.reasonUnknown',
  'breaker.canary': 'guardrails.reasonCanary',
  'breaker.consecutive': 'guardrails.reasonConsecutive',
  'breaker.rate_window': 'guardrails.reasonRateWindow',
  'breaker.manual': 'guardrails.reasonManual',
};

/**
 * Render one routing decision for an operator: the localized template for
 * `code` with `{key}` slots filled from `params` (confidence/threshold arrive
 * already on a 0-100 scale, so the locale strings carry the `%`), or the
 * verbatim `rawReason` when the code is unknown/absent.
 * `params.cached === true` marks a reused decision and prefixes a short label.
 */
export const formatReason = (
  code: string | undefined,
  params: ReasonParams | undefined,
  rawReason: string | undefined,
  t: Translate,
): string => {
  // Manual trip without an operator note: the console default is a label, not free text.
  if (code === 'breaker.manual' && !String(params?.detail ?? '')) return t('guardrails.reasonManualConsole');

  const key = code ? REASON_KEY[code] : undefined;
  let base = '';
  if (key) {
    const vars: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(params ?? {})) vars[k] = String(v);

    // `breaker.rate_limit` templates render the upstream status. Rows persisted
    // before the status rode the diagnosis carry no `status`, so they read as the
    // 429 they were — otherwise the slot would survive literally into the console.
    if ((code === 'breaker.rate_limit' || vars.cause_code === 'breaker.rate_limit') && vars.status === undefined) {
      vars.status = '429';
    }

    // Trigger templates render the wrapped cause into {detail} from the same flat
    // vars; an unknown cause_code keeps the raw English detail the backend sent.
    if (vars.cause_code) {
      const innerKey = REASON_KEY[vars.cause_code];
      if (innerKey) vars.detail = t(innerKey, vars);
    }

    const text = t(key, vars);
    // t() returns the key itself when no locale carries it — keep the gateway wording.
    base = text === key ? (rawReason ?? '') : params?.cached === true ? t('routing.reason.cachedPrefix') + text : text;
  } else {
    base = rawReason ?? '';
  }

  // Pin-switch attribution (Session-Pin Eviction, orchestrator 4B): the repin
  // trio rides in reasonParams beside whatever session.* code the turn already
  // carries, so it is appended as an explicit tail — the base templates never
  // reference {repin*} slots and would otherwise render the switch blind.
  if (params?.repin === undefined) return base;
  const cause =
    params.repin === 'health'
      ? t('routing.reason.repinHealth')
      : params.repin === 'capability'
        ? t('routing.reason.repinCapability', { missing: String(params.repinMissing ?? '') })
        : t('routing.reason.repinConfig');
  return `${base}${t('routing.reason.repinSuffix', {
    repinFrom: String(params.repinFrom ?? '?'),
    repinTo: String(params.repinTo ?? '?'),
    cause,
  })}`;
};
