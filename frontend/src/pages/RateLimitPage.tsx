import { progressPercent } from '../lib/progress';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Gauge, ArrowDown, ArrowUp, Search, Inbox, Activity, Eraser, RotateCcw, Loader2, KeyRound, Trash2 } from 'lucide-react';
import {
  api,
  COOLDOWN_ONLY_RULE,
  type RateLimitEvent,
  type RateLimitEventKind,
  type RateLimitNoteCode,
  type RateLimitRule,
  type RateLimitSnapshotEntry,
} from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { fmtDur } from '../lib/format';
import { useConfirm } from '../components/ConfirmProvider';
import { useToast } from '../components/ToastProvider';
import { Combobox } from '../components/Combobox';
import { InfoTip } from '../components/InfoTip';
import { SegGroup } from '../components/SegGroup';
import { ScrollTable, stickyBodyCell } from '../components/ScrollTable';
import { RefreshControl } from '../components/RefreshControl';
import { isThrottleRule, ruleSegments, ruleText } from '../components/RateLimitEditor';
import { credentialDisplayName } from '../lib/credential-name';
import { modelIdentityMark } from '../lib/model-options';

import { FONT_MONO } from '../lib/fonts';
import { ICON_SIZE } from '../lib/icon-size';
/**
 * Rate-limit observability — every TRIGGERED cap from both directions:
 *   inbound  = client API key hit its `apiKeys[].limits` window (429 / grace)
 *   outbound = an credential credential hit its `credentials:` overlay window
 *              (candidate skip / policy force / spread shaping)
 * plus the live window snapshot (headroom per choiceed constraint). The ledger
 * is a bounded ring durably mirrored in traces.db (backend
 * ratelimit/event-log.ts) — it survives restarts via boot replay, while the
 * counting windows themselves stay memory-only.
 */

const REFRESH_MS = 3000;
// Auto-refresh is a persisted preference, so a reader who pauses it keeps it
// paused across reloads (same convention as the failures page and captures tail toggle).
const AUTO_REFRESH_KEY = 'ocr.ratelimit.autoRefresh';

type RateLimitTab = 'events' | 'windows';
// Live windows lead: they are the current budget state (and carry the reset
// escape hatches), while the event ledger is the historical derivative.
const RATE_LIMIT_TABS: RateLimitTab[] = ['windows', 'events'];

const KIND_COLORS: Record<RateLimitEventKind, string> = {
  denied: '#ef4444',
  forced: 'var(--accent-amber)',
  skipped: 'var(--accent-amber)',
  'grace-admitted': 'var(--accent)',
  shaped: 'var(--text-dim)',
};

const MONO: React.CSSProperties = { fontFamily: FONT_MONO, fontSize: 'var(--text-sm)' };

const TD: React.CSSProperties = {
  padding: '6px 10px',
  borderBottom: '1px solid var(--divider)',
  verticalAlign: 'middle',
  whiteSpace: 'nowrap',
};

/** Centered variants for the identity/rule/countdown columns (direction, kind,
 *  subject, rule, retry), so both tables read as a centered grid. */
const CENTER_TD: React.CSSProperties = { ...TD, textAlign: 'center' };

/** Segmented capsule (`1 小时/tokens`) for cell tokens: a rule's window |
 *  dimension, a subject's provider | label | model, and a used | limit pair.
 *  Outline pill (transparent fill, border derived from the text hue — the
 *  house `.badge` outline convention), 22px tall (12px text on a 14px lead
 *  with 4px of air above and below) so every row keeps the same height. Each
 *  part is its own reading unit, divided by a dimmed slash and sharing one
 *  text color; a single part renders one-segment. An optional leading `icon`
 *  sits inside the capsule as its micro-badge. `tone` tints border/text (red
 *  at cap, amber near it); without it neutral. Width is intrinsic (auto):
 *  capsules in narrow
 *  columns may spill into the cell's padding rather than clip their label;
 *  `truncate` opts into ellipsis + `maxWidth: 100%` for tooltipped cells like
 *  the subject column. */
const SegmentPill: React.FC<{ parts: string[]; tone?: string; icon?: React.ReactNode; truncate?: boolean }> = ({ parts, tone, icon, truncate }) => (
  <span
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      maxWidth: truncate ? '100%' : undefined,
      height: 22,
      boxSizing: 'border-box',
      borderRadius: 999,
      border: `1px solid color-mix(in srgb, ${tone ?? 'var(--text-main)'} ${tone ? 45 : 18}%, transparent)`,
      overflow: truncate ? 'hidden' : 'visible',
      fontSize: 'var(--text-xs)',
      lineHeight: 'var(--leading-14)',
      whiteSpace: 'nowrap',
      verticalAlign: 'middle',
    }}
  >
    {icon && (
      <span
        aria-hidden="true"
        style={{ display: 'inline-flex', alignItems: 'center', padding: '0 3px 0 7px', color: tone ?? 'var(--text-dim)', flexShrink: 0 }}
      >
        {icon}
      </span>
    )}
    {parts.map((part, i) => (
      <React.Fragment key={`${i}:${part}`}>
        {i > 0 && (
          <span aria-hidden="true" style={{ color: tone ?? 'var(--text-dim)', opacity: 0.55 }}>/</span>
        )}
        <span
          style={{
            padding: parts.length === 1
              ? `0 8px 0 ${icon ? 2 : 8}px`
              : i === 0 ? `0 2px 0 ${icon ? 2 : 8}px` : i === parts.length - 1 ? '0 8px 0 2px' : '0 2px',
            color: tone ?? 'var(--text-main)',
            overflow: truncate ? 'hidden' : 'visible',
            textOverflow: truncate ? 'ellipsis' : undefined,
          }}
        >
          {part}
        </span>
      </React.Fragment>
    ))}
  </span>
);

/** `used` / `limit` halves in the countable's own unit — the ONE spelling for
 *  the trigger ledger and the live-window table (same format the backend logs
 *  for a verdict, formatLimitState); rendered as a two-segment capsule. */
function usedLimitParts(used: number, limit: number, countable: RateLimitEvent['limitedBy']): [string, string] {
  return countable === 'costUsd'
    ? [`$${used.toFixed(4)}`, `$${limit.toFixed(2)}`]
    : [String(Math.round(used)), String(Math.round(limit))];
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  // The ledger now survives restarts — entries can age past midnight, so a
  // non-today row carries its date.
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? time : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${time}`;
}

/** Event time-window presets (client-side: the ring is capped at 500 rows). */
const TIME_RANGES: Record<string, number> = {
  '5m': 5 * 60_000,
  '1h': 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
};

/** Raw display for subjects that are not credential identities: inbound
 *  `apikey:<id>` strips its prefix; anything unrecognized stays verbatim. */
function rawSubjectLabel(subject: string): string {
  if (subject.startsWith('apikey:')) return subject.slice('apikey:'.length);
  return subject;
}

/** Decompose an outbound rate-limit subject (`credential:<provider>:<prefix>`
 *  or `credential:<provider>:<prefix>#<modelId>` — the grammar owned by
 *  backend/src/ratelimit/rate-limiter.ts). Returns undefined for inbound
 *  `apikey:` subjects and any other spelling. */
function parseCredentialSubject(
  subject: string
): { provider: string; keyHashPrefix: string; modelId?: string } | undefined {
  if (!subject.startsWith('credential:')) return undefined;
  const rest = subject.slice('credential:'.length);
  const colon = rest.indexOf(':');
  if (colon <= 0) return undefined;
  const provider = rest.slice(0, colon);
  const tail = rest.slice(colon + 1);
  const hash = tail.indexOf('#');
  const keyHashPrefix = hash < 0 ? tail : tail.slice(0, hash);
  if (!keyHashPrefix) return undefined;
  return { provider, keyHashPrefix, ...(hash >= 0 ? { modelId: tail.slice(hash + 1) } : {}) };
}

type RuleCountable = RateLimitSnapshotEntry['countable'];
const RULE_COUNTABLES: RuleCountable[] = ['requests', 'tokens', 'costUsd'];

/** Split a compiled snapshot rule label ("1m/requests") back into the window
 *  spelling and countable dimension of the config entry that produced it.
 *  Undefined for runtime throttle/cooldown labels and unexpected spellings. */
function parseRuleLabel(rule: string): { window: string; countable: RuleCountable } | undefined {
  if (isThrottleRule(rule)) return undefined;
  const cut = rule.lastIndexOf('/');
  if (cut <= 0) return undefined;
  const dim = rule.slice(cut + 1);
  if (dim !== 'requests' && dim !== 'tokens' && dim !== 'costUsd') return undefined;
  return { window: rule.slice(0, cut), countable: dim };
}

/** Which saved config owns a live-window row. Undefined for runtime-only rows
 *  (cooldown/throttle) and subjects with no editable config (foreign
 *  spellings, credential × model rows). */
function ruleDeleteTarget(
  w: Pick<RateLimitSnapshotEntry, 'subject' | 'rule'>
): { kind: 'inbound'; keyId: string } | { kind: 'outbound'; provider: string; keyHashPrefix: string } | undefined {
  if (!parseRuleLabel(w.rule)) return undefined;
  if (w.subject.startsWith('apikey:')) {
    const keyId = w.subject.slice('apikey:'.length);
    return keyId ? { kind: 'inbound', keyId } : undefined;
  }
  const parsed = parseCredentialSubject(w.subject);
  if (!parsed || parsed.modelId) return undefined;
  return { kind: 'outbound', provider: parsed.provider, keyHashPrefix: parsed.keyHashPrefix };
}

/** Rebuild the subject's saved rule entries from its snapshot rows, dropping
 *  the ONE `<window>/<countable>` constraint being deleted. A multi-countable
 *  entry (`{window:'1m', requests:10, tokens:500}`) surfaces as two rows;
 *  deleting one keeps the sibling dimension. `undefined` = nothing safe to
 *  write; `null` = no rule left. */
function limitsAfterDeletingRule(
  windows: RateLimitSnapshotEntry[],
  subject: string,
  targetRule: string
): RateLimitRule[] | null | undefined {
  const target = parseRuleLabel(targetRule);
  if (!target) return undefined;
  const byWindow = new Map<string, RateLimitRule>();
  for (const row of windows) {
    if (row.subject !== subject) continue;
    const parsed = parseRuleLabel(row.rule);
    if (!parsed) continue;
    const entry = byWindow.get(parsed.window) ?? { window: parsed.window };
    entry[parsed.countable] = row.limit;
    byWindow.set(parsed.window, entry);
  }
  const remaining: RateLimitRule[] = [];
  for (const rule of byWindow.values()) {
    if (rule.window !== target.window) {
      remaining.push(rule);
      continue;
    }
    const kept: RateLimitRule = { window: rule.window };
    for (const dim of RULE_COUNTABLES) {
      if (dim !== target.countable && rule[dim] !== undefined) kept[dim] = rule[dim];
    }
    if (RULE_COUNTABLES.some((dim) => kept[dim] !== undefined)) remaining.push(kept);
  }
  return remaining.length > 0 ? remaining : null;
}

/** The fields events and live windows share for naming their subject. */
type SubjectDisplayRow = Pick<
  RateLimitEvent,
  'subject' | 'apiKeyName' | 'credentialLabel' | 'credentialMaskedKey' | 'credentialMachineLogin'
>;

export const RateLimitPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const [events, setEvents] = useState<RateLimitEvent[]>([]);
  const [windows, setWindows] = useState<RateLimitSnapshotEntry[]>([]);
  const [activeTab, setActiveTab] = useState<RateLimitTab>('windows');
  const [resettingFiltered, setResettingFiltered] = useState(false);
  const [deletingRuleKey, setDeletingRuleKey] = useState<string | null>(null);
  const [direction, setDirection] = useState('');
  const [kind, setKind] = useState('');
  const [timeRange, setTimeRange] = useState('');
  const [winState, setWinState] = useState('');
  const [winRule, setWinRule] = useState('');
  const [q, setQ] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(() => {
    try {
      return localStorage.getItem(AUTO_REFRESH_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const [tabVisible, setTabVisible] = useState(() => !document.hidden);
  const [loading, setLoading] = useState(false);
  // First-fetch gate: the page shows a page-level loader until the initial
  // snapshot/ledger pair settles (later refreshes keep the tables and only
  // spin the RefreshControl).
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(0);
  const requestSeq = useRef(0);

  // A background poll is silent: it never spins the refresh button and never
  // stacks onto a read already in flight. Manual refreshes own the busy state.
  const loadData = useCallback(async (silent = false) => {
    if (silent && inFlightRef.current) return;
    inFlightRef.current++;
    const seq = ++requestSeq.current;
    if (!silent) setLoading(true);
    try {
      const [ev, win] = await Promise.all([api.getRateLimitEvents(), api.getRateLimitWindows()]);
      if (seq === requestSeq.current) {
        setEvents(ev.events);
        setWindows(win.windows);
        setError(null);
        setLoaded(true);
      }
    } catch (err: any) {
      if (seq === requestSeq.current) {
        setError(err?.message || String(err));
        setLoaded(true);
      }
    } finally {
      inFlightRef.current--;
      if (!silent && seq === requestSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(AUTO_REFRESH_KEY, autoRefresh ? '1' : '0');
    } catch {
      /* storage unavailable — the switch just won't persist */
    }
  }, [autoRefresh]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Polling stops while the tab is hidden and catches up as soon as it is
  // visible again, so a background tab neither wastes requests nor shows a
  // stale ledger on return.
  useEffect(() => {
    const onVisibility = () => {
      const visible = !document.hidden;
      setTabVisible(visible);
      if (visible && autoRefresh) void loadData(true);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [autoRefresh, loadData]);

  useEffect(() => {
    if (!autoRefresh || !tabVisible) return;
    const timer = setInterval(() => {
      void loadData(true);
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [autoRefresh, tabVisible, loadData]);

  const handleClear = useCallback(async () => {
    const ok = await confirmDialog({
      title: t('rateLimitPage.clearConfirmTitle'),
      description: t('rateLimitPage.clearConfirmDesc'),
      danger: true,
      confirmLabel: t('rateLimitPage.clear'),
    });
    if (!ok) return;
    try {
      await api.clearRateLimitEvents();
      toast.success(t('rateLimitPage.clearDone'));
      loadData();
    } catch (err: any) {
      toast.error(t('rateLimitPage.clearFailed') + ' ' + (err?.message || err));
    }
  }, [confirmDialog, toast, t, loadData]);

  // Credential subjects render the operator-set label through the ONE
  // credential resolver (machine login → label → unnamed placeholder), the
  // same way failures, guardrails and quota name them; a credential × model
  // subject keeps its model suffix so the row stays self-describing. Inbound
  // apikey subjects show the client key's name (projected by the read route),
  // falling back to the raw key id when the name is unknown. The masked key and
  // `#prefix` ride the cell tooltip so a row stays compact.
  const subjectParts = useCallback(
    (row: SubjectDisplayRow): string[] => {
      const parsed = parseCredentialSubject(row.subject);
      if (!parsed) {
        const raw = rawSubjectLabel(row.subject);
        return [row.subject.startsWith('apikey:') ? row.apiKeyName || raw : raw];
      }
      // Unlabeled credentials read as `provider/unnamed`; the masked key and
      // `#prefix` stay in the hover identity instead of posing as a label.
      const name = credentialDisplayName(
        { label: row.credentialLabel, machineLogin: row.credentialMachineLogin },
        { unnamed: t('op.credentialUnnamed'), machineLogin: t('op.credentialMachineLogin') },
      );
      // Credential subjects lead with the provider so two credentials sharing
      // a label across providers stay distinguishable in the row itself, not
      // only in the tooltip; the model-scope suffix stays its own segment.
      return parsed.modelId ? [parsed.provider, name, parsed.modelId] : [parsed.provider, name];
    },
    [t]
  );

  const subjectText = useCallback(
    (row: SubjectDisplayRow): string => subjectParts(row).join(' · '),
    [subjectParts]
  );

  // Table cell: every subject is a capsule (provider | label | model for
  // credentials, the bare name for inbound keys), one segment when a single
  // part is all there is. The leading micro-badge names the scope: a model
  // logo on credential × model rows, a key on credential-level and inbound
  // API-key rows.
  const subjectCell = (row: SubjectDisplayRow) => {
    const parsed = parseCredentialSubject(row.subject);
    const icon = parsed
      ? parsed.modelId
        ? modelIdentityMark(parsed.modelId, parsed.provider, 14)
        : <KeyRound size={ICON_SIZE['sm']} />
      : row.subject.startsWith('apikey:')
        ? <KeyRound size={ICON_SIZE['sm']} />
        : undefined;
    return <SegmentPill parts={subjectParts(row)} icon={icon} truncate />;
  };

  // Hover identity mirrors the failures table (label / machine login when set,
  // masked key, `#prefix`), prefixed with the provider so two credentials
  // sharing a label stay distinguishable; inbound rows carry the key name plus
  // its raw id. The unnamed placeholder is omitted — the masked key and prefix
  // answer "which credential" on their own.
  const subjectTitle = useCallback(
    (row: SubjectDisplayRow): string | undefined => {
      const parsed = parseCredentialSubject(row.subject);
      if (!parsed) {
        if (row.subject.startsWith('apikey:')) {
          const id = rawSubjectLabel(row.subject);
          return row.apiKeyName && row.apiKeyName !== id ? `${row.apiKeyName} · ${id}` : undefined;
        }
        return undefined;
      }
      const parts: string[] = [parsed.provider];
      const name = credentialDisplayName(
        { label: row.credentialLabel, machineLogin: row.credentialMachineLogin },
        { unnamed: t('op.credentialUnnamed'), machineLogin: t('op.credentialMachineLogin') },
      );
      if (name !== t('op.credentialUnnamed')) parts.push(name);
      if (row.credentialMaskedKey && !row.credentialMachineLogin) parts.push(row.credentialMaskedKey);
      parts.push(`#${parsed.keyHashPrefix}`);
      if (parsed.modelId) parts.push(parsed.modelId);
      return parts.join(' · ');
    },
    [t]
  );

  const handleResetWindow = useCallback(
    async (w: RateLimitSnapshotEntry) => {
      const ok = await confirmDialog({
        title: t('rateLimitPage.resetConfirmTitle'),
        description: t('rateLimitPage.resetConfirmDesc', { subject: subjectText(w), rule: ruleText(w.rule, t) }),
        danger: true,
        confirmLabel: t('rateLimitPage.resetWindow'),
      });
      if (!ok) return;
      try {
        await api.resetRateLimitWindows(w.subject, w.rule);
        toast.success(t('rateLimitPage.resetDone'));
        loadData();
      } catch (err: any) {
        toast.error(t('rateLimitPage.resetFailed') + ' ' + (err?.message || err));
      }
    },
    [confirmDialog, toast, t, loadData, subjectText]
  );

  // Guarded config write: delete ONE compiled constraint from the row's owning
  // source (inbound apiKeys[].limits or outbound credentials[].limits). Runtime
  // cooldown/throttle rows have no saved rule and expose no delete action.
  const handleDeleteRule = useCallback(
    async (w: RateLimitSnapshotEntry) => {
      const target = ruleDeleteTarget(w);
      if (!target) return;
      const rowKey = `${w.subject}\u0000${w.rule}`;
      const ok = await confirmDialog({
        title: t('rateLimitPage.deleteRuleConfirmTitle'),
        description: t('rateLimitPage.deleteRuleConfirmDesc', { subject: subjectText(w), rule: ruleText(w.rule, t) }),
        danger: true,
        confirmLabel: t('common.delete'),
      });
      if (!ok) return;
      const remaining = limitsAfterDeletingRule(windows, w.subject, w.rule);
      if (remaining === undefined) return;
      setDeletingRuleKey(rowKey);
      try {
        if (target.kind === 'inbound') {
          const res = await api.updateApiKey(target.keyId, { limits: remaining });
          if (!res.success) {
            toast.error(t('rateLimitPage.deleteRuleFailed') + ' ' + (res.error || t('common.saveFailed')));
            return;
          }
        } else {
          const res = await api.setCredentialLimits({
            provider: target.provider,
            keyHashPrefix: target.keyHashPrefix,
            limits: remaining,
          });
          if (!res.success) {
            toast.error(t('rateLimitPage.deleteRuleFailed') + ' ' + (res.error || t('common.saveFailed')));
            return;
          }
        }
        toast.success(t('rateLimitPage.deleteRuleDone'));
        await loadData();
      } catch (err: unknown) {
        toast.error(t('rateLimitPage.deleteRuleFailed') + ' ' + (err instanceof Error ? err.message : String(err)));
      } finally {
        setDeletingRuleKey(null);
      }
    },
    [confirmDialog, toast, t, loadData, subjectText, windows]
  );

  // Shared direction + free-text filters over both tabs; kind/time-range belong
  // to the event ledger (windows carry no timestamps), window level and rule to
  // the live windows. Rule/state filters match the rendered columns, so a
  // visible row always explains why it matched.
  const evMatches = useCallback(
    (e: RateLimitEvent): boolean => {
      if (direction && e.direction !== direction) return false;
      if (kind && e.kind !== kind) return false;
      if (timeRange) {
        const span = TIME_RANGES[timeRange];
        if (span && Date.now() - e.lastTs > span) return false;
      }
      if (q) {
        const hay = `${e.subject} ${subjectText(e)} ${e.rule} ${ruleText(e.rule, t)} ${e.apiKeyName ?? ''} ${e.provider ?? ''} ${e.model ?? ''} ${e.keyHashPrefix ?? ''} ${e.note ?? ''}`.toLowerCase();
        if (!hay.includes(q.toLowerCase())) return false;
      }
      return true;
    },
    [direction, kind, timeRange, q, subjectText, t]
  );

  const filteredEvents = useMemo(() => events.filter(evMatches), [events, evMatches]);

  const winMatches = useCallback(
    (w: RateLimitSnapshotEntry): boolean => {
      const dir = w.subject.startsWith('apikey:') ? 'inbound' : 'outbound';
      if (direction && dir !== direction) return false;
      if (winRule && w.rule !== winRule) return false;
      if (winState) {
        if (!(w.limit > 0)) return false;
        if (winState === 'atcap' && w.used < w.limit) return false;
        if (winState === 'near' && !(w.used < w.limit && w.used / w.limit >= 0.8)) return false;
        if (winState === 'idle' && w.used > 0) return false;
      }
      if (q) {
        const hay = `${w.subject} ${subjectText(w)} ${w.rule} ${ruleText(w.rule, t)}`.toLowerCase();
        if (!hay.includes(q.toLowerCase())) return false;
      }
      return true;
    },
    [direction, winRule, winState, q, subjectText, t]
  );

  const filteredWindows = useMemo(() => windows.filter(winMatches), [windows, winMatches]);

  // Rule choices come from the live rows (sorted by window length, cooldown
  // last) so the filter never lists a rule that cannot match anything.
  const winRuleOptions = useMemo(() => {
    const seen = new Map<string, number>();
    for (const w of windows) {
      if (seen.has(w.rule)) continue;
      seen.set(w.rule, w.rule === COOLDOWN_ONLY_RULE ? Number.MAX_SAFE_INTEGER : (w.windowMs ?? 0));
    }
    return [...seen.entries()]
      .sort((a, b) => a[1] - b[1])
      .map(([rule]) => ({ value: rule, label: ruleText(rule, t) }));
  }, [windows, t]);
  const atCapCount = useMemo(
    () => filteredWindows.filter((w) => w.rule !== COOLDOWN_ONLY_RULE && w.limit > 0 && w.used >= w.limit).length,
    [filteredWindows]
  );

  // Bulk escape hatch scoped to the rows the operator can SEE: every window in
  // the current filter is reset; rows filtered out stay untouched. The confirm
  // dialog names the count and warns that inbound key budgets reopen too.
  const handleResetFiltered = useCallback(async () => {
    const targets = new Map<string, RateLimitSnapshotEntry>();
    for (const w of filteredWindows) targets.set(`${w.subject}\u0000${w.rule}`, w);
    if (targets.size === 0) return;
    const n = targets.size;
    const ok = await confirmDialog({
      title: t('rateLimitPage.resetFilteredConfirmTitle', { n }),
      description: t('rateLimitPage.resetFilteredConfirmDesc', { n }),
      danger: true,
      confirmLabel: t('rateLimitPage.resetWindow'),
    });
    if (!ok) return;
    setResettingFiltered(true);
    let done = 0;
    let failed = 0;
    try {
      for (const w of targets.values()) {
        try {
          await api.resetRateLimitWindows(w.subject, w.rule);
          done++;
        } catch {
          failed++;
        }
      }
    } finally {
      setResettingFiltered(false);
    }
    if (failed === 0) {
      toast.success(t('rateLimitPage.resetFilteredDone', { n: done }));
    } else {
      toast.error(t('rateLimitPage.resetFilteredPartial', { done, failed }));
    }
    loadData();
  }, [filteredWindows, confirmDialog, t, toast, loadData]);

  // Configured rules draw as the two-segment capsule; throttle/unknown rules
  // fall back to the plain localized label.
  const ruleCell = (rule: string) => {
    const seg = ruleSegments(rule, t);
    return seg ? <SegmentPill parts={[seg.window, seg.countable]} /> : ruleText(rule, t);
  };

  // `used/limit` as a tinted capsule; tone follows the same thresholds as the
  // 水位 bar (red at cap, amber above 80%).
  const usedLimitPill = (used: number, limit: number, countable: RateLimitEvent['limitedBy'], tone?: string) => {
    const [usedText, limitText] = usedLimitParts(used, limit, countable);
    return <SegmentPill parts={[usedText, limitText]} tone={tone} />;
  };

  const kindLabel = (k: RateLimitEventKind): string =>
    k === 'denied'
      ? t('rateLimitPage.kindDenied')
      : k === 'grace-admitted'
        ? t('rateLimitPage.kindGrace')
        : k === 'skipped'
          ? t('rateLimitPage.kindSkipped')
          : k === 'forced'
            ? t('rateLimitPage.kindForced')
            : t('rateLimitPage.kindShaped');

  /** Backend emits machine-readable `noteCode` + params; map the code to an
   *  i18n key, never regex-match the English text. Raw `note` is the fallback
   *  for legacy ledger rows replayed from disk before noteCode existed. */
  const noteLabel = (n?: string, code?: RateLimitNoteCode, params?: { ms?: number }): string | null => {
    // The raw wait arrives as ms; its unit comes from the duration.* table
    // ("30s" / "30 秒"), same as every other countdown on this page.
    const wait = params?.ms != null && Number.isFinite(params.ms) ? fmtDur(params.ms, t) : '—';
    switch (code) {
      case 'grace-exhausted':
        return t('rateLimitPage.noteGraceExhausted', { n: wait });
      case 'grace-wait':
        return t('rateLimitPage.noteGraceWait', { n: wait });
      case 'keep-bound':
        return t('rateLimitPage.noteKeepBound');
      case 'last-candidate':
        return t('rateLimitPage.noteLastCandidate');
      case 'spread':
        return t('rateLimitPage.noteSpread');
      case 'failover':
        return t('rateLimitPage.noteFailover');
      default:
        return n ?? null;
    }
  };

  // Direction and kind use the same capsule system as the other cells (20px
  // outline pill, 12px regular) instead of the smaller uppercase `.badge`, so
  // one table row speaks one visual language.
  const dirBadge = (dir: 'inbound' | 'outbound') => {
    const Icon = dir === 'inbound' ? ArrowDown : ArrowUp;
    return (
      <SegmentPill
        parts={[dir === 'inbound' ? t('rateLimitPage.inbound') : t('rateLimitPage.outbound')]}
        tone={dir === 'inbound' ? 'var(--accent)' : 'var(--accent-amber)'}
        icon={<Icon size={ICON_SIZE['xs']} />}
      />
    );
  };

  const directionFilter = (
    <SegGroup
      value={direction}
      onChange={setDirection}
      options={[
        { value: '', label: t('rateLimitPage.dirAll') },
        { value: 'inbound', label: t('rateLimitPage.inbound') },
        { value: 'outbound', label: t('rateLimitPage.outbound') },
      ]}
    />
  );
  const searchBox = (
    <div style={{ position: 'relative', flex: 1, minWidth: '180px', maxWidth: '320px' }}>
      <Search size={ICON_SIZE['sm']} style={{ position: 'absolute', left: '8px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)' }} />
      <input
        className="input"
        style={{ paddingLeft: '26px', width: '100%', fontSize: 'var(--text-sm)', padding: '5px 10px 5px 26px' }}
        aria-label={t('rateLimitPage.searchPlaceholder')}
        placeholder={t('rateLimitPage.searchPlaceholder')}
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
    </div>
  );

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '12px', height: '100%', minHeight: 0 }}>
      <div style={{ flexShrink: 0 }}>
        <div className="card-header" style={{ flexWrap: 'wrap', gap: '8px', marginBottom: 0 }}>
          <div className="card-title">
            <Gauge size={ICON_SIZE['lg']} color="var(--accent)" />
            <span>{t('nav.rateLimit')}</span>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <button className="btn btn-sm btn-danger" onClick={handleClear} disabled={events.length === 0}>
              <Eraser size={ICON_SIZE['xs']} />
              <span>{t('rateLimitPage.clear')}</span>
            </button>
            <RefreshControl
              autoRefresh={autoRefresh}
              onAutoRefreshChange={setAutoRefresh}
              autoLabel={t('rateLimitPage.autoRefresh')}
              autoHint={t('rateLimitPage.autoHint')}
              refreshLabel={t('rateLimitPage.refresh')}
              onRefresh={() => { void loadData(); }}
              loading={loading}
            />
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, flexShrink: 0 }}>
        <div
          role="tablist"
          aria-label={t('nav.rateLimit')}
          style={{ display: 'inline-flex', gap: 4, padding: 4, borderRadius: 12, background: 'var(--chip-bg)', border: '1px solid var(--card-border)' }}
          onKeyDown={(e) => {
            const idx = RATE_LIMIT_TABS.indexOf(activeTab);
            let nextIndex: number | null = null;
            if (e.key === 'Home') nextIndex = 0;
            else if (e.key === 'End') nextIndex = RATE_LIMIT_TABS.length - 1;
            else if (e.key === 'ArrowLeft') nextIndex = (idx - 1 + RATE_LIMIT_TABS.length) % RATE_LIMIT_TABS.length;
            else if (e.key === 'ArrowRight') nextIndex = (idx + 1) % RATE_LIMIT_TABS.length;
            if (nextIndex === null) return;
            e.preventDefault();
            const nextTab = RATE_LIMIT_TABS[nextIndex];
            setActiveTab(nextTab);
            e.currentTarget.querySelector<HTMLButtonElement>(`#ratelimit-tab-${nextTab}`)?.focus();
          }}
        >
          {RATE_LIMIT_TABS.map((tab) => (
            <button
              key={tab}
              id={`ratelimit-tab-${tab}`}
              type="button"
              role="tab"
              aria-selected={activeTab === tab}
              aria-controls={`ratelimit-panel-${tab}`}
              tabIndex={activeTab === tab ? 0 : -1}
              className="page-tab"
              onClick={() => setActiveTab(tab)}
            >
              {tab === 'events'
                ? <Gauge size={ICON_SIZE['sm']} aria-hidden="true" />
                : <Activity size={ICON_SIZE['sm']} aria-hidden="true" />}
              <span>{t(tab === 'events' ? 'rateLimitPage.eventsTitle' : 'rateLimitPage.windowsTitle')}</span>
            </button>
          ))}
        </div>
        <span style={{ marginLeft: 'auto', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
          {activeTab === 'events'
            ? t('rateLimitPage.shownOf', { shown: filteredEvents.length, total: events.length })
            : t('rateLimitPage.shownOf', { shown: filteredWindows.length, total: windows.length })}
        </span>
      </div>

      <div style={{ flexShrink: 0 }}>
        {activeTab === 'events' ? (
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            {directionFilter}
            <Combobox
              value={kind}
              onChange={setKind}
              options={[
                { value: '', label: t('rateLimitPage.kindAll') },
                { value: 'denied', label: kindLabel('denied') },
                { value: 'grace-admitted', label: kindLabel('grace-admitted') },
                { value: 'skipped', label: kindLabel('skipped') },
                { value: 'forced', label: kindLabel('forced') },
                { value: 'shaped', label: kindLabel('shaped') },
              ]}
              style={{ fontSize: 'var(--text-sm)', padding: '5px 10px', width: '150px' }}
            />
            {searchBox}
            <InfoTip text={t('rateLimitPage.ledgerHint')} />
            {/* Time-range owns the right edge — the conventional slot for a
                scope filter, visually paired with the auto-refresh control. */}
            <Combobox
              value={timeRange}
              onChange={setTimeRange}
              options={[
                { value: '', label: t('rateLimitPage.timeAll') },
                { value: '5m', label: t('rateLimitPage.time5m') },
                { value: '1h', label: t('rateLimitPage.time1h') },
                { value: '24h', label: t('rateLimitPage.time24h') },
                { value: '7d', label: t('rateLimitPage.time7d') },
              ]}
              style={{ fontSize: 'var(--text-sm)', padding: '5px 10px', width: '130px', marginLeft: 'auto' }}
            />
          </div>
        ) : (
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            {directionFilter}
            <Combobox
              value={winState}
              onChange={setWinState}
              options={[
                { value: '', label: t('rateLimitPage.winStateAll') },
                { value: 'atcap', label: t('rateLimitPage.winStateAtCap') },
                { value: 'near', label: t('rateLimitPage.winStateNear') },
                { value: 'idle', label: t('rateLimitPage.winStateIdle') },
              ]}
              style={{ fontSize: 'var(--text-sm)', padding: '5px 10px', width: '150px' }}
            />
            <Combobox
              value={winRule}
              onChange={setWinRule}
              options={[{ value: '', label: t('rateLimitPage.winRuleAll') }, ...winRuleOptions]}
              style={{ fontSize: 'var(--text-sm)', padding: '5px 10px', width: '180px' }}
            />
            {searchBox}
            <div style={{ display: 'inline-flex', gap: '8px', alignItems: 'center', marginLeft: 'auto' }}>
              {atCapCount > 0 && (
                <span className="badge" style={{ color: '#ef4444', border: '1px solid color-mix(in srgb, #ef4444 45%, transparent)' }}>
                  {t('rateLimitPage.atCap', { n: atCapCount })}
                </span>
              )}
              {filteredWindows.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={() => { void handleResetFiltered(); }}
                  disabled={resettingFiltered}
                  title={t('rateLimitPage.resetFilteredConfirmTitle', { n: filteredWindows.length })}
                >
                  <RotateCcw size={ICON_SIZE['sm']} aria-hidden="true" />
                  <span>{t('rateLimitPage.resetFiltered', { n: filteredWindows.length })}</span>
                </button>
              )}
            </div>
          </div>
        )}
        {error && (
          <div role="alert" style={{ marginTop: '8px', color: '#ef4444', fontSize: 'var(--text-sm)' }}>{error}</div>
        )}
      </div>

      {!loaded ? (
        <div
          role="status"
          aria-live="polite"
          style={{ flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '10px', color: 'var(--text-dim)', fontSize: 'var(--text-md)' }}
        >
          <Loader2 size={ICON_SIZE['2xl']} aria-hidden="true" style={{ animation: 'ocr-spin 0.8s linear infinite' }} />
          <span>{t('common.loading')}</span>
        </div>
      ) : (
        <>
      <div
        id="ratelimit-panel-events"
        role="tabpanel"
        aria-labelledby="ratelimit-tab-events"
        hidden={activeTab !== 'events'}
        tabIndex={0}
        style={{ flex: '1 1 0', minHeight: 0, display: activeTab === 'events' ? 'flex' : 'none', flexDirection: 'column' }}
      >
        {activeTab === 'events' && (
          <ScrollTable
            fill
            minWidth={1080}
            columns={[
              { key: 'time', label: t('rateLimitPage.colTime'), width: 134 },
              { key: 'direction', label: t('rateLimitPage.colDirection'), width: 84, align: 'center' },
              { key: 'kind', label: t('rateLimitPage.colKind'), width: 104, align: 'center' },
              { key: 'subject', label: t('rateLimitPage.colSubject'), width: 200, align: 'center' },
              { key: 'rule', label: t('rateLimitPage.colRule'), width: 140, align: 'center' },
              { key: 'used', label: t('rateLimitPage.colUsed'), width: 172, align: 'center' },
              { key: 'retry', label: t('rateLimitPage.colRetry'), width: 84, align: 'center' },
              { key: 'detail', label: t('rateLimitPage.colDetail') },
            ]}
            empty={
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: '8px', color: 'var(--text-dim)', fontSize: 'var(--text-md)', padding: '24px' }}>
                <Inbox size={ICON_SIZE['3xl']} />
                <span>{events.length === 0 ? t('rateLimitPage.eventsEmpty') : t('rateLimitPage.filterEmpty')}</span>
              </div>
            }
          >
            {filteredEvents.map((e) => {
                  const note = noteLabel(e.note, e.noteCode, e.noteParams);
                  return (
                    <tr key={e.id}>
                      <td style={{ ...TD, ...MONO, whiteSpace: 'normal' }}>
                        <span style={{ whiteSpace: 'nowrap' }}>{fmtTime(e.lastTs)}</span>
                        {e.count > 1 && (
                          <span style={{ marginLeft: 6, color: 'var(--accent-amber)', display: 'inline-block' }}>×{e.count}</span>
                        )}
                      </td>
                      <td style={CENTER_TD}>{dirBadge(e.direction)}</td>
                      <td style={CENTER_TD}>
                        <SegmentPill parts={[kindLabel(e.kind)]} tone={KIND_COLORS[e.kind]} />
                      </td>
                      <td style={{ ...CENTER_TD, overflow: 'hidden', textOverflow: 'ellipsis' }} title={subjectTitle(e)}>{subjectCell(e)}</td>
                      <td style={{ ...CENTER_TD }}>
                        {ruleCell(e.rule)}
                      </td>
                      <td style={CENTER_TD}>
                        {!isThrottleRule(e.rule) && typeof e.limit === 'number' && typeof e.used === 'number'
                          ? usedLimitPill(e.used, e.limit, e.limitedBy, KIND_COLORS[e.kind])
                          : '—'}
                      </td>
                      <td style={{ ...CENTER_TD, ...MONO }}>{e.retryAfterMs > 0 ? fmtDur(e.retryAfterMs, t) : '—'}</td>
                      <td style={{ ...TD, whiteSpace: 'normal', color: 'var(--text-dim)' }}>
                        {[
                          e.apiKeyName ? t('rateLimitPage.fmtKey', { name: e.apiKeyName }) : null,
                          e.model ?? e.provider ?? null,
                          note,
                        ]
                          .filter(Boolean)
                          .join(' · ') || '—'}
                      </td>
                    </tr>
                  );
            })}
          </ScrollTable>
        )}
      </div>

      <div
        id="ratelimit-panel-windows"
        role="tabpanel"
        aria-labelledby="ratelimit-tab-windows"
        hidden={activeTab !== 'windows'}
        tabIndex={0}
        style={{ flex: '1 1 0', minHeight: 0, display: activeTab === 'windows' ? 'flex' : 'none', flexDirection: 'column' }}
      >
        {activeTab === 'windows' && (
          <ScrollTable
            fill
            minWidth={1080}
            columns={[
              { key: 'direction', label: t('rateLimitPage.colDirection'), width: 84, align: 'center' },
              { key: 'subject', label: t('rateLimitPage.colSubject'), width: 200, align: 'center' },
              { key: 'rule', label: t('rateLimitPage.colRule'), width: 148, align: 'center' },
              { key: 'used', label: t('rateLimitPage.colUsed'), width: 172, align: 'center' },
              { key: 'fill', label: t('rateLimitPage.colFill'), width: 168 },
              { key: 'retry', label: t('rateLimitPage.colRetry'), width: 84, align: 'center' },
              { key: 'note', label: t('rateLimitPage.colNote') },
              { key: 'action', label: '', width: 84, align: 'center', sticky: 'right' },
            ]}
            empty={
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: '8px', color: 'var(--text-dim)', fontSize: 'var(--text-md)', padding: '24px' }}>
                <Inbox size={ICON_SIZE['3xl']} />
                <span>{windows.length === 0 ? t('rateLimitPage.windowsEmpty') : t('rateLimitPage.windowsFilterEmpty')}</span>
              </div>
            }
          >
            {filteredWindows.map((w, i) => {
                  const inbound = w.subject.startsWith('apikey:');
                  const coolingOnly = w.rule === COOLDOWN_ONLY_RULE;
                  const ratio = coolingOnly ? 0 : (w.limit > 0 ? Math.min(1, w.used / w.limit) : 1);
                  const full = !coolingOnly && w.limit > 0 && w.used >= w.limit;
                  const hasCooldown = !!w.cooldownMs && w.cooldownMs > 0;
                  const fillPct = coolingOnly ? 0 : (progressPercent(Math.round(ratio * 100)) ?? 0);
                  const barColor = full ? '#ef4444' : ratio > 0.8 ? 'var(--accent-amber)' : 'var(--accent)';
                  const noteKey = coolingOnly
                    ? 'rateLimitPage.windowNoteCooldown'
                    : inbound
                      ? 'rateLimitPage.windowNoteInbound'
                      : w.subject.includes('#')
                        ? 'rateLimitPage.windowNoteModel'
                        : 'rateLimitPage.windowNoteOutbound';
                  return (
                    <tr key={`${w.subject}-${w.rule}-${i}`}>
                      <td style={CENTER_TD}>{dirBadge(inbound ? 'inbound' : 'outbound')}</td>
                      <td style={{ ...CENTER_TD, overflow: 'hidden', textOverflow: 'ellipsis' }} title={subjectTitle(w)}>{subjectCell(w)}</td>
                      <td style={{ ...CENTER_TD }}>
                        {ruleCell(w.rule)}
                        {hasCooldown && (
                          <span
                            title={t('rateLimitPage.upstreamThrottleCooldown', { time: fmtDur(w.cooldownMs!, t) })}
                            style={{
                              marginLeft: 6, fontSize: 'var(--text-2xs)', padding: '1px 6px', borderRadius: 999,
                              border: '1px solid color-mix(in srgb, var(--accent-amber) 45%, transparent)',
                              color: 'var(--accent-amber)', fontWeight: 'var(--font-semibold)', whiteSpace: 'nowrap',
                            }}
                          >
                            {t('rateLimitPage.throttleBadge')} · {fmtDur(w.cooldownMs!, t)}
                          </span>
                        )}
                      </td>
                      <td style={CENTER_TD}>
                        {coolingOnly
                          ? '—'
                          : usedLimitPill(w.used, w.limit, w.countable, full ? '#ef4444' : ratio > 0.8 ? 'var(--accent-amber)' : undefined)}
                      </td>
                      <td style={TD}>
                        {coolingOnly ? (
                          <span style={{ ...MONO, color: 'var(--text-dim)' }}>—</span>
                        ) : (
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <div
                              role="progressbar"
                              aria-label={ruleText(w.rule, t)}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={fillPct}
                              style={{
                                flex: 1,
                                minWidth: 0,
                                height: '8px',
                                borderRadius: '4px',
                                background: 'color-mix(in srgb, var(--text-main) 16%, transparent)',
                                boxShadow: 'inset 0 0 0 1px var(--divider)',
                                overflow: 'hidden',
                              }}
                            >
                              <div
                                style={{
                                  height: '100%',
                                  width: `${fillPct}%`,
                                  minWidth: fillPct > 0 ? '4px' : undefined,
                                  borderRadius: '4px',
                                  background: barColor,
                                }}
                              />
                            </div>
                            <span style={{ ...MONO, fontSize: 'var(--text-2xs)', color: full ? '#ef4444' : ratio > 0.8 ? 'var(--accent-amber)' : 'var(--text-dim)', flexShrink: 0 }}>
                              {fillPct}%
                            </span>
                          </div>
                        )}
                      </td>
                      <td style={{ ...CENTER_TD, ...MONO, color: full || hasCooldown ? 'var(--accent-amber)' : 'var(--text-dim)' }}>
                        {hasCooldown
                          ? fmtDur(w.cooldownMs!, t)
                          : full && w.retryAfterMs > 0
                            ? fmtDur(w.retryAfterMs, t)
                            : '—'}
                      </td>
                      <td style={{ ...TD, color: 'var(--text-dim)', whiteSpace: 'normal', fontSize: 'var(--text-sm)' }}>
                        {t(noteKey)}
                      </td>
                      <td style={{ ...TD, ...stickyBodyCell }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '4px' }}>
                          <button
                            className="btn btn-xs btn-icon"
                            onClick={() => handleResetWindow(w)}
                            title={t('rateLimitPage.resetWindow')}
                          >
                            <RotateCcw size={ICON_SIZE['xs']} />
                          </button>
                          {ruleDeleteTarget(w) && (
                            <button
                              className="btn btn-xs btn-icon"
                              onClick={() => { void handleDeleteRule(w); }}
                              disabled={deletingRuleKey === `${w.subject}\u0000${w.rule}`}
                              title={t('rateLimitPage.deleteRule')}
                              aria-label={t('rateLimitPage.deleteRule')}
                              style={{ color: 'var(--text-dim)' }}
                            >
                              <Trash2 size={ICON_SIZE['xs']} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
          </ScrollTable>
        )}
      </div>
        </>
      )}
    </div>
  );
};
