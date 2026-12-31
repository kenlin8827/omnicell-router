import React, { useState, useEffect } from 'react';
import { BrainCircuit, Save, Check, Network, TriangleAlert, TableProperties, Gavel, ShieldCheck, ChevronRight, Database, History, Archive } from 'lucide-react';
import { api, WORK_PROFILES, type DeciderCandidate, type WorkProfile } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { Switch } from '../components/Switch';
import { InfoTip } from '../components/InfoTip';
import { ModelPicker } from '../components/ModelPicker';
import { formatBytes } from '../lib/playground-protocols';
import { DEFAULT_JUDGE_TIMEOUT_MS, DEFAULT_ROUTING_COST_ESCALATION, DEFAULT_ROUTING_WORK_PROFILE } from '../lib/defaults';
import { ICON_SIZE } from '../lib/icon-size';

/**
 * /auto — Auto virtual-model routing (routing judge).
 * Aggregates: routing.mode, routing judge + decision cache.
 *
 * Layout mirrors the decision-chain evaluation order (ADR-0001): ONE column,
 * numbered sections — 01 mode, 02 judge, 03 distillation dataset, 04 decision
 * cache. 03/04 are low-frequency side concerns rendered as collapsible
 * details.sub-card; 03 stays expanded while collecting or holding data (the
 * capacity warning must stay visible, and surfaces in the summary even when
 * collapsed). Section 02 separates editable controls from a read-only status
 * strip (effective model / last failure) so "what can I change" never mixes
 * with "what is happening now".
 */
/** Numbered section header — the number matches the decision-chain legend
 * under the card header, so "the section I'm editing" maps 1:1 to "the
 * chain link I'm tuning". The hairline under the header comes from
 * .auto-cards > .sub-card > :first-child (index.css). `trailing` sits at the
 * row's right edge (status badges on collapsed summaries). `tip` carries the
 * section's explanation (house rule: hints ride InfoTips beside what they
 * explain, never as gray text lines under controls — EngineProfileFields). */
const SectionTitle: React.FC<{
  num: string;
  icon: React.ElementType;
  color: string;
  summary?: boolean;
  trailing?: React.ReactNode;
  tip?: string;
  children: React.ReactNode;
}> = ({ num, icon: Icon, color, summary, trailing, tip, children }) => {
  const inner = (
    <>
      {summary && <ChevronRight size={ICON_SIZE['sm']} className="auto-chev" style={{ flexShrink: 0, color: 'var(--text-dim)' }} />}
      <span style={{ fontSize: 'var(--text-2xs)', fontWeight: 'var(--font-bold)', fontVariantNumeric: 'tabular-nums', color }}>{num}</span>
      <Icon size={ICON_SIZE['sm']} style={{ flexShrink: 0 }} />
      <span>{children}</span>
      {tip && <InfoTip text={tip} />}
      {trailing}
    </>
  );
  const style: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    fontWeight: 'var(--font-bold)',
    fontSize: 'var(--text-md)',
    color,
    ...(summary ? { cursor: 'pointer', userSelect: 'none' } : {}),
  };
  return summary
    ? <summary style={style}>{inner}</summary>
    : <div style={style}>{inner}</div>;
};

/** How many chain nodes the status strip names before collapsing to a count: a
 *  tier alias can stand for forty-odd pool members, and a wall of ids says less
 *  than a head plus a number. The backend chain is never truncated. */
const CHAIN_PREVIEW_LIMIT = 6;

export const AutoPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const [config, setConfig] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [savedNotice, setSavedNotice] = useState(false);
  /** JSON snapshot of the last persisted config — drives the dirty dot on the
   * Save button (the column is long; the operator must always see at the top
   * whether a scrolled-down edit is still unsaved). */
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  const [decisionOutcome, setDecisionOutcome] = useState<{ ts: number; modelId: string; ok: boolean; error?: string } | null>(null);
  /** The chain the judge would walk for the SAVED decider pick (backend
   *  cascade, resolved without spending anything): a combo or a tier alias is a
   *  LIST, so the operator never has to guess who answers. */
  const [deciderChain, setDeciderChain] = useState<DeciderCandidate[]>([]);
  const [datasetStats, setDatasetStats] = useState<{ enabled: boolean; path: string; sizeBytes: number; capBytes: number; paused: boolean } | null>(null);
  /** details open state is user-controlled after the first toggle (null =
   * derive from runtime state), so the 30s polls / re-renders never re-open a
   * section the operator just collapsed. */
  const [collectOpenOverride, setCollectOpenOverride] = useState<boolean | null>(null);
  const [cacheOpenOverride, setCacheOpenOverride] = useState<boolean | null>(null);

  useEffect(() => {
    api.getConfig().then(data => {
      setConfig(data);
      setSavedSnapshot(JSON.stringify(data));
      setLoading(false);
    }).catch(console.error);
    // Last decision wire attempt — a failure stays visible until a real attempt
    // succeeds (cache hits never clear it). Light poll so the warning tracks
    // reality (e.g. a rate-limit reset makes it disappear on its own).
    const poll = () => api.getDecisionOutcome().then(setDecisionOutcome).catch(() => {});
    const pollDataset = () => api.getDecisionDataset().then(setDatasetStats).catch(() => {});
    poll();
    pollDataset();
    const t = setInterval(() => { poll(); pollDataset(); }, 30_000);
    return () => clearInterval(t);
  }, []);

  // Resolve the decider pick whenever it changes (unsaved drafts included, so the
  // chain shown describes the value being edited, not the last save).
  const deciderPick = ((config?.judge?.model as string | undefined) || '').trim();
  useEffect(() => {
    if (!deciderPick) {
      setDeciderChain([]);
      return;
    }
    let alive = true;
    api.resolveDecider(deciderPick)
      .then(res => { if (alive) setDeciderChain(res?.candidates ?? []); })
      .catch(() => { if (alive) setDeciderChain([]); });
    return () => { alive = false; };
  }, [deciderPick]);

  const handleSave = async () => {
    try {
      await api.saveConfig(config);
      setSavedSnapshot(JSON.stringify(config));
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 5000);
    } catch (err: any) {
      toast.error(t('common.failed') + err.message);
    }
  };

  if (loading || !config) {
    return <div style={{ color: 'var(--text-dim)' }}>Loading...</div>;
  }

  const judge = config.judge || {};
  const setJudge = (patch: any) =>
    setConfig({ ...config, judge: { ...judge, ...patch } });
  const decisionCache = judge.decisionCache || {};
  const setDecisionCache = (patch: any) => setJudge({ decisionCache: { ...decisionCache, ...patch } });
  // What the routing judge would actually call: its own model wins, else the System
  // One surface default (systemone.defaultModel, edited on the Settings page
  // — read-only here). Both unset = the routing judge never answers (warns once,
  // every auto request serves the default plus tier).
  const effectiveDecisionModel: string = (judge.model || config.systemone?.defaultModel || '').trim();
  /** `routing.auto.workProfile` (ADR-0001 §4a) — WHICH criteria variant the
   *  judge reads. Inert unless the judge actually answers, so it renders dimmed
   *  under any other mode / a disabled judge; the value is still writable so an
   *  operator can pre-configure it. */
  const workProfile: WorkProfile = config.routing?.auto?.workProfile ?? DEFAULT_ROUTING_WORK_PROFILE;
  const workProfileApplies = judge.enabled === true && (config.routing?.mode ?? 'smart') === 'smart';
  const setWorkProfile = (v: WorkProfile) =>
    setConfig({
      ...config,
      routing: { ...(config.routing || {}), auto: { ...(config.routing?.auto || {}), workProfile: v } },
    });
  const workProfileLabel: Record<WorkProfile, string> = {
    auto: t('auto.workProfileAuto'),
    coding: t('auto.workProfileCoding'),
    general: t('auto.workProfileGeneral'),
  };
  const dirty = savedSnapshot !== null && JSON.stringify(config) !== savedSnapshot;
  // Dataset section auto-opens while collecting or holding data — the capacity
  // pause warning must never hide behind a collapsed section.
  const collectActive = (judge.collectEnabled ?? false) || (datasetStats?.sizeBytes ?? 0) > 0;
  const collectOpen = collectOpenOverride ?? collectActive;
  const cacheOpen = cacheOpenOverride ?? true;
  const archiveDataset = async () => {
    if (!window.confirm(t('auto.judgeCollectArchiveConfirm'))) return;
    try {
      const res = await api.archiveDecisionDataset();
      if (!res.ok) throw new Error(res.error || 'archive failed');
      setDatasetStats(await api.getDecisionDataset());
      toast.success(t('auto.judgeCollectArchived', { file: res.archivedAs || '—' }));
    } catch (err: unknown) {
      toast.error(t('common.failed') + (err instanceof Error ? err.message : String(err)));
    }
  };

  // Surface = global .sub-card; only the flex layout stays local.
  const cardStyle: React.CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
  };
  const sectionBodyStyle: React.CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    marginTop: '12px',
  };
  const rowStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 'var(--text-md)', cursor: 'pointer' };
  const labelStyle: React.CSSProperties = { fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div className="card">
        <div className="card-header">
          <div className="card-title">
            <BrainCircuit size={ICON_SIZE['lg']} color="var(--accent)" />
            <span>{t('auto.title')}</span>
          </div>
          <button className="btn btn-primary" onClick={handleSave}>
            <Save size={ICON_SIZE['sm']} />
            <span>{t('settings.saveBtn')}</span>
            {dirty && (
              <>
                <span
                  aria-hidden="true"
                  title={t('auto.saveDirty')}
                  style={{ width: 6, height: 6, borderRadius: 3, background: 'var(--accent-amber)', flexShrink: 0 }}
                />
                {/* The dot is sighted-only; the button's accessible name must say it too. */}
                {' '}
                <span className="sr-only">{t('auto.saveDirty')}</span>
              </>
            )}
          </button>
        </div>

        {savedNotice && (
          <div style={{ padding: '10px 14px', borderRadius: '8px', background: 'color-mix(in srgb, var(--accent-emerald) 15%, transparent)', border: '1px solid color-mix(in srgb, var(--accent-emerald) 30%, transparent)', color: 'var(--accent-emerald)', fontSize: 'var(--text-md)', display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
            <Check size={ICON_SIZE['md']} />
            <span>{t('settings.savedNotice')}</span>
          </div>
        )}

        {/* Decision-chain strip — the page's one diagram, sized to read as a
            header element (not a caption): pill per stop, 14px icons, dimmed
            only for inert stops. Section numbers below mirror the stop
            order. Each stop carries its full hint as a native tooltip. */}
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', fontSize: 'var(--text-sm)', color: 'var(--text-dim)', marginBottom: '16px' }}>
          {([
            { label: t('auto.flowRoute'), hint: t('auto.flowRouteHint'), icon: TableProperties },
            { label: t('auto.flowJudge'), hint: t('auto.flowJudgeHint'), icon: Gavel },
            { label: t('auto.flowFallback'), hint: t('auto.flowFallbackHint'), icon: ShieldCheck },
          ] as const).map((stop, i) => {
            const dim = i === 1 && judge.enabled !== true;
            return (
              <React.Fragment key={stop.label}>
                {i > 0 && <ChevronRight size={ICON_SIZE['sm']} style={{ opacity: 0.6 }} />}
                <span
                  title={stop.hint}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '5px 12px',
                    borderRadius: 999,
                    border: '1px solid var(--card-border)',
                    background: 'var(--bg-elev)',
                    opacity: dim ? 0.5 : 1,
                    transition: 'opacity 150ms ease',
                  }}
                >
                  <stop.icon size={ICON_SIZE['sm']} />
                  {stop.label}
                </span>
              </React.Fragment>
            );
          })}
        </div>

        {/* Two-pane layout on wide screens (ingress-layout doctrine): a left
            rail of the three short sections (01 mode / 03 dataset / 04 cache)
            beside the tall 02 judge card spanning the rail's height. One
            column under the pane's own width — no viewport breakpoint, so the
            reflow answers the card, not the window (the nav rail also eats
            width). DOM order stays 01→02→03→04 for keyboard/tab reading. */}
        <div className="auto-cards-viewport">
        <div className="auto-cards">
          {/* 01 — Routing mode (decision-chain link: mode pins the whole
              cascade). */}
          <div className="sub-card auto-sec-mode" style={cardStyle}>
            <SectionTitle num="01" icon={Network} color="var(--accent)" tip={t('auto.modeHint')}>{t('auto.modeTitle')}</SectionTitle>
            <div style={{ display: 'flex', gap: '8px' }}>
              {(['smart', 'cost', 'quality'] as const).map(m => (
                <button
                  key={m}
                  type="button"
                  className={(config.routing?.mode ?? 'smart') === m ? 'btn btn-primary' : 'btn'}
                  style={{ fontSize: 'var(--text-sm)', flex: 1 }}
                  onClick={() => setConfig({ ...config, routing: { ...(config.routing || {}), mode: m } })}
                >
                  {t(m === 'smart' ? 'auto.modeSmart' : m === 'cost' ? 'auto.modeCost' : 'auto.modeQuality')}
                </button>
              ))}
            </div>
            {/* Cost-mode failure policy (ADR-0001 §2): only meaningful under the
                cost pin, so it renders only then. The soft default lets a
                failing Lite answer rise to Plus after the failure — capped at
                Plus, never preemptively; 'never' is a hard Lite pin. Hot knob. */}
            {(config.routing?.mode ?? 'smart') === 'cost' && (
              <div style={{ marginTop: '4px' }}>
                <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', marginBottom: '4px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                  {t('auto.costEscalationLabel')}
                  <InfoTip text={t('auto.costEscalationHint')} />
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
                  {(['to_fallback_tier', 'never'] as const).map(v => (
                    <button
                      key={v}
                      type="button"
                      className={(config.routing?.costEscalation ?? DEFAULT_ROUTING_COST_ESCALATION) === v ? 'btn btn-primary' : 'btn'}
                      style={{ fontSize: 'var(--text-sm)', flex: 1 }}
                      onClick={() => setConfig({ ...config, routing: { ...(config.routing || {}), costEscalation: v } })}
                    >
                      {t(v === 'never' ? 'auto.costEscalationNever' : 'auto.costEscalationFallback')}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 02 — Routing judge (decision-chain link #2). Controls above, the
              read-only status strip below — never interleaved. */}
          <div className="sub-card auto-sec-judge" style={cardStyle}>
            <SectionTitle num="02" icon={Gavel} color="var(--accent-violet)">{t('auto.judgeTitle')}</SectionTitle>
            <label style={rowStyle}>
              <span>{t('auto.judgeEnable')}</span>
              <Switch
                checked={judge.enabled ?? false}
                onChange={v => setJudge({ enabled: v })}
              />
            </label>
            {/* Field grid (.judge-fields, index.css): stacked on a narrow
                card; on a wide card the fields flow into auto columns, so the
                right column's width is filled with real form content instead
                of a full-span card framing one capped 640px column (a giant
                mostly-empty frame). */}
            <div className="judge-fields">
            {/* Criteria profile (ADR-0001 §4a): which ladder the judge reads.
                Dimmed while the judge cannot answer, so the knob never reads as
                live routing policy when nothing consumes it. */}
            <div style={{ opacity: workProfileApplies ? 1 : 0.5, transition: 'opacity 150ms ease' }}>
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', marginBottom: '4px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                {t('auto.workProfileLabel')}
                <InfoTip text={t('auto.workProfileHint')} />
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                {WORK_PROFILES.map(p => (
                  <button
                    key={p}
                    type="button"
                    className={workProfile === p ? 'btn btn-primary' : 'btn'}
                    style={{ fontSize: 'var(--text-sm)', flex: 1 }}
                    onClick={() => setWorkProfile(p)}
                  >
                    {workProfileLabel[p]}
                  </button>
                ))}
              </div>
            </div>
            {/* Decision-model resolution (ADR-0001 judge cascade): a routing judge that
                names nothing can never answer — judge.model wins,
                else systemone.defaultModel (configured on the Settings page —
                it is the /v1/systemone surface default, not a routing knob),
                else inert with a one-time warn. Surfacing the resolution here
                is the console-side fix for "enabled but silently dead". */}
            <div>
              <label style={labelStyle}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                  {t('auto.judgeModelLabel')}
                  <InfoTip text={t('auto.judgeModelHint')} />
                </span>
              </label>
              {/* The decision-plane cascade (`providers/decider-candidates.ts`):
                  a physical model answers alone, a combo contributes its members in
                  config order and a tier alias contributes that rung's pool — all
                  tried inside one timeout, so one dead decision model no longer
                  silences automatic routing. Variants stay out: a decider answers a
                  criteria question, never a thinking level of its own. */}
              <ModelPicker
                kinds={['model', 'combo', 'tier']}
                value={judge.model ?? ''}
                onChange={(v: string) => setJudge({ model: v || undefined })}
                clearable
                placeholder={t('auto.judgeModelFollow')}
              />
            </div>
            <div>
              <label style={labelStyle}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                  {t('auto.judgeTimeoutLabel')}
                  <InfoTip text={t('auto.judgeTimeoutHint')} />
                </span>
              </label>
              <input
                type="number"
                min={500}
                step={500}
                value={judge.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS}
                onChange={e => setJudge({ timeoutMs: parseInt(e.target.value, 10) || undefined })}
                className="input"
                style={{ width: 140 }}
              />
            </div>
            <div>
              <label style={rowStyle}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                  {t('auto.judgeEffortDecision')}
                  <InfoTip text={t('auto.judgeEffortDecisionHint')} />
                </span>
                <Switch
                  checked={judge.effortDecision ?? false}
                  onChange={v => setJudge({ effortDecision: v })}
                />
              </label>
            </div>
            {/* Read-only status strip: what the judge is actually doing right
                now. Separated by a hairline so it never reads as an editable
                control. */}
            {/* Rendered whenever the judge is ON: with no decision model and no
                outcome yet, "enabled but silently dead" is exactly the state the
                strip exists to surface. */}
            {(judge.enabled ?? false) && (
              <div className="judge-status" style={{ borderTop: '1px solid var(--divider)', paddingTop: '10px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {effectiveDecisionModel && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <Check size={ICON_SIZE['sm']} />
                    <span>{t('auto.judgeModelEffective', { model: effectiveDecisionModel })}</span>
                  </div>
                )}
                {deciderChain.length > 1 && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', display: 'flex', alignItems: 'flex-start', gap: '6px', lineHeight: 'var(--leading-normal)' }}>
                    <Network size={ICON_SIZE['sm']} style={{ flexShrink: 0, marginTop: 2 }} />
                    <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                      {t('auto.judgeChain', {
                        chain: deciderChain
                          .slice(0, CHAIN_PREVIEW_LIMIT)
                          .map(c => (c.available ? c.id : t('auto.judgeChainDown', { model: c.id })))
                          .join(' → ') +
                          (deciderChain.length > CHAIN_PREVIEW_LIMIT
                            ? t('auto.judgeChainMore', { count: deciderChain.length - CHAIN_PREVIEW_LIMIT })
                            : ''),
                      })}
                    </span>
                  </div>
                )}
                {!effectiveDecisionModel && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', display: 'flex', alignItems: 'center', gap: '6px', lineHeight: 'var(--leading-normal)'}}>
                    <TriangleAlert size={ICON_SIZE['sm']} style={{ flexShrink: 0 }} />
                    <span>{t('auto.judgeModelUnset')}</span>
                  </div>
                )}
                {decisionOutcome && !decisionOutcome.ok && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)', display: 'flex', alignItems: 'flex-start', gap: '6px', lineHeight: 'var(--leading-normal)', padding: '6px 8px', borderRadius: 6, border: '1px solid color-mix(in srgb, var(--accent-rose) 30%, transparent)', background: 'color-mix(in srgb, var(--accent-rose) 8%, transparent)' }}>
                    <TriangleAlert size={ICON_SIZE['sm']} style={{ flexShrink: 0, marginTop: 1 }} />
                    {/* Upstream error bodies are unbroken JSON (request ids, tokens):
                        break anywhere and drop the flex min-width so they wrap. */}
                    <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                      {t('auto.decisionLastFail', {
                        error: decisionOutcome.error || 'unknown',
                        time: new Date(decisionOutcome.ts).toLocaleTimeString(),
                      })}
                    </span>
                  </div>
                 )}
               </div>
             )}
            </div>
           </div>

           {/* 03 — Distillation dataset. A side concern (data, not routing
              policy) and privacy-relevant, so it folds — but the paused
              warning shows in the summary so it stays visible collapsed.
              NOT the request-capture audit log (that lives under the single
              requestCapture.enabled master on the Settings page).
              setJudge spreads the full judge node, so model / timeoutMs /
              decisionCache survive this write (save shallow-merges nodes). */}
          <details
            className="sub-card auto-sec-collect"
            open={collectOpen}
            onToggle={e => {
              const next = e.currentTarget.open;
              if (next !== collectOpen) setCollectOpenOverride(next);
            }}
          >
            <SectionTitle
              num="03"
              icon={Database}
              color="var(--accent-emerald)"
              summary
              trailing={datasetStats?.paused ? (
                <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: 'var(--text-xs)', fontWeight: 'var(--font-regular)', color: 'var(--accent-amber)' }}>
                  <TriangleAlert size={ICON_SIZE['xs']} />
                  {t('auto.judgeCollectPaused')}
                </span>
              ) : undefined}
            >
              {t('auto.collectTitle')}
            </SectionTitle>
            <div style={sectionBodyStyle}>
              <div>
                <label style={rowStyle}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    {t('auto.judgeCollectEnable')}
                    <InfoTip text={t('auto.judgeCollectHint')} />
                  </span>
                  <Switch
                    checked={judge.collectEnabled ?? false}
                    onChange={v => setJudge({ collectEnabled: v })}
                  />
                </label>
                {datasetStats && (datasetStats.sizeBytes > 0 || (judge.collectEnabled ?? false)) && (
                  <div style={{ marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--divider)', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', fontSize: 'var(--text-sm)', color: datasetStats.paused ? 'var(--accent-amber)' : 'var(--text-dim)' }}>
                      <span>{t('auto.judgeCollectSize', { size: formatBytes(datasetStats.sizeBytes), cap: formatBytes(datasetStats.capBytes) })}</span>
                      {datasetStats.paused && (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                          <TriangleAlert size={ICON_SIZE['sm']} />
                          {t('auto.judgeCollectPaused')}
                        </span>
                      )}
                    </div>
                    {datasetStats.sizeBytes > 0 && (
                      <button className="btn" style={{ alignSelf: 'flex-start' }} onClick={archiveDataset}>
                        <Archive size={ICON_SIZE['sm']} />
                        <span>{t('auto.judgeCollectArchive')}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          </details>

          {/* 04 — Decision cache. Low-frequency, folds to one line. */}
          <details
            className="sub-card auto-sec-cache"
            open={cacheOpen}
            onToggle={e => {
              const next = e.currentTarget.open;
              if (next !== cacheOpen) setCacheOpenOverride(next);
            }}
          >
            <SectionTitle num="04" icon={History} color="var(--accent)" summary>
              {t('auto.cacheTitle')}
            </SectionTitle>
            <div style={sectionBodyStyle}>
              <label style={rowStyle}>
                <span>{t('auto.cacheEnable')}</span>
                <Switch
                  checked={decisionCache.enabled ?? true}
                  onChange={v => setDecisionCache({ enabled: v })}
                />
              </label>
              {(decisionCache.enabled ?? true) && (
                <div style={{ display: 'flex', gap: '12px' }}>
                  <div style={{ flex: 1 }}>
                    <label style={labelStyle}>{t('auto.cacheTtl')}</label>
                    <input
                      type="number"
                      value={decisionCache.ttlSeconds ?? 1800}
                      onChange={e => setDecisionCache({ ttlSeconds: parseInt(e.target.value, 10) || 1800 })}
                      className="input"
                    />
                  </div>
                  <div style={{ flex: 1 }}>
                    <label style={labelStyle}>{t('auto.cacheMax')}</label>
                    <input
                      type="number"
                      value={decisionCache.maxEntries ?? 500}
                      onChange={e => setDecisionCache({ maxEntries: parseInt(e.target.value, 10) || 500 })}
                      className="input"
                    />
                  </div>
                </div>
              )}
            </div>
          </details>

        </div>
        </div>
      </div>
    </div>
  );
};
