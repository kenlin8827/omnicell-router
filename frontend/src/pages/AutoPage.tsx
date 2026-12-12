import React, { useState, useEffect } from 'react';
import { BrainCircuit, Save, Check, Scale, Network, TriangleAlert, TableProperties, Gavel, ShieldCheck, ChevronRight } from 'lucide-react';
import { api } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { Switch } from '../components/Switch';
import { Combobox, type ComboboxOption } from '../components/Combobox';
import { sortModelOptions, modelOption } from '../lib/model-options';
import { formatBytes } from '../lib/playground-protocols';
import { DEFAULT_JUDGE_TIMEOUT_MS, DEFAULT_ROUTING_COST_ESCALATION, DEFAULT_ROUTING_EFFORT_FALLBACK } from '../lib/defaults';

/**
 * /auto — Auto virtual-model routing (routing judge).
 * Aggregates: routing.mode, routing judge + decision cache.
 */
export const AutoPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const [config, setConfig] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [savedNotice, setSavedNotice] = useState(false);
  const [modelOptions, setModelOptions] = useState<ComboboxOption[]>([]);
  const [decisionOutcome, setDecisionOutcome] = useState<{ ts: number; modelId: string; ok: boolean; error?: string } | null>(null);
  const [datasetStats, setDatasetStats] = useState<{ enabled: boolean; path: string; sizeBytes: number; capBytes: number; paused: boolean } | null>(null);

  useEffect(() => {
    api.getConfig().then(data => {
      setConfig(data);
      setLoading(false);
    }).catch(console.error);
    // Registered physical models only (kind 'model') — the routing judge resolves ids
    // through registry.getModel, so virtual aliases/combos/variants would
    // leave it permanently inert.
    api.listGatewayModels().then(ms =>
      setModelOptions(sortModelOptions(ms.filter(m => m.kind === 'model').map(m => modelOption(m.id, m.name))))
    ).catch(() => {});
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

  const handleSave = async () => {
    try {
      await api.saveConfig(config);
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
  const rowStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 'var(--text-md)', cursor: 'pointer' };
  const labelStyle: React.CSSProperties = { fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' };
  // The three decision producers on the auto path, in evaluation order. The
  // judge cell is muted while judge.enabled is off (its answer never applies).
  const decisionPath = [
    { label: t('auto.flowRoute'), hint: t('auto.flowRouteHint'), icon: TableProperties, color: 'var(--accent)', dim: false },
    { label: t('auto.flowJudge'), hint: t('auto.flowJudgeHint'), icon: Gavel, color: 'var(--accent-violet)', dim: judge.enabled !== true },
    { label: t('auto.flowFallback'), hint: t('auto.flowFallbackHint'), icon: ShieldCheck, color: 'var(--accent-emerald)', dim: false },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div className="card">
        <div className="card-header">
          <div className="card-title">
            <BrainCircuit size={18} color="var(--accent)" />
            <span>{t('auto.title')}</span>
          </div>
          <button className="btn btn-primary" onClick={handleSave}>
            <Save size={14} />
            <span>{t('settings.saveBtn')}</span>
          </button>
        </div>

        {savedNotice && (
          <div style={{ padding: '10px 14px', borderRadius: '8px', background: 'color-mix(in srgb, var(--accent-emerald) 15%, transparent)', border: '1px solid color-mix(in srgb, var(--accent-emerald) 30%, transparent)', color: 'var(--accent-emerald)', fontSize: 'var(--text-md)', display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
            <Check size={16} />
            <span>{t('settings.savedNotice')}</span>
          </div>
        )}

        {/* Decision path: route table -> judge adoption -> plus fallback. */}
        <div
          style={{
            display: 'flex',
            alignItems: 'stretch',
            marginBottom: '20px',
            border: '1px solid var(--card-border)',
            borderRadius: '12px',
            background: 'linear-gradient(180deg, color-mix(in srgb, var(--accent) 4%, transparent), transparent)',
            overflow: 'hidden',
          }}
        >
          {decisionPath.map((step, i) => (
            <React.Fragment key={step.label}>
              {i > 0 && (
                <div aria-hidden="true" style={{ alignSelf: 'center', color: 'var(--text-dim)', opacity: 0.6 }}>
                  <ChevronRight size={15} />
                </div>
              )}
              <div
                style={{
                  flex: '1 1 0',
                  minWidth: 0,
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '10px',
                  padding: '13px 14px',
                  opacity: step.dim ? 0.5 : 1,
                  transition: 'opacity 150ms ease',
                }}
              >
                <div
                  style={{
                    flexShrink: 0,
                    width: 30,
                    height: 30,
                    borderRadius: 9,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: `color-mix(in srgb, ${step.color} 13%, transparent)`,
                    border: `1px solid color-mix(in srgb, ${step.color} 28%, transparent)`,
                    color: step.color,
                  }}
                >
                  <step.icon size={15} />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
                    <span style={{ fontSize: 'var(--text-2xs)', fontWeight: 'var(--font-bold)', fontVariantNumeric: 'tabular-nums', color: step.color }}>
                      {String(i + 1).padStart(2, '0')}
                    </span>
                    <span style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--font-bold)' }}>{step.label}</span>
                  </div>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>{step.hint}</div>
                </div>
              </div>
            </React.Fragment>
          ))}
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '20px' }}>
          {/* Card A: Routing mode */}
          <div className="sub-card" style={cardStyle}>
            <div style={{ fontWeight: 'var(--font-bold)', fontSize: 'var(--text-md)', color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Network size={14} />
              {t('auto.modeTitle')}
            </div>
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
            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('auto.modeHint')}</div>
            {/* Capability matching when a model lacks the requested thinking
                level (ADR-0011). `down` keeps the ask a ceiling; `up` takes the
                nearest declared rung above it; `nearest` takes the closest. */}
            <div style={{ marginTop: '4px' }}>
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', marginBottom: '4px' }}>{t('auto.effortFallbackLabel')}</div>
              <div style={{ display: 'flex', gap: '8px' }}>
                {(['down', 'up', 'nearest'] as const).map(v => (
                  <button
                    key={v}
                    type="button"
                    className={(config.routing?.effortFallback ?? DEFAULT_ROUTING_EFFORT_FALLBACK) === v ? 'btn btn-primary' : 'btn'}
                    style={{ fontSize: 'var(--text-sm)', flex: 1 }}
                    onClick={() => setConfig({ ...config, routing: { ...(config.routing || {}), effortFallback: v } })}
                  >
                    {t(v === 'down' ? 'auto.effortFallbackDown' : v === 'up' ? 'auto.effortFallbackUp' : 'auto.effortFallbackNearest')}
                  </button>
                ))}
              </div>
              <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('auto.effortFallbackHint')}</div>
            </div>
            {/* Cost-mode failure policy (ADR-0001 §2): only meaningful under the
                cost pin, so it renders only then. The soft default lets a
                failing Lite answer rise to Plus after the failure — capped at
                Plus, never preemptively; 'never' is a hard Lite pin. Hot knob. */}
            {(config.routing?.mode ?? 'smart') === 'cost' && (
              <div style={{ marginTop: '4px' }}>
                <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', marginBottom: '4px' }}>{t('auto.costEscalationLabel')}</div>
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
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('auto.costEscalationHint')}</div>
              </div>
            )}
          </div>

          {/* Card B: Routing judge + decision cache */}
          <div className="sub-card" style={cardStyle}>
            <div style={{ fontWeight: 'var(--font-bold)', fontSize: 'var(--text-md)', color: 'var(--accent-violet)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Scale size={14} />
              {t('auto.judgeTitle')}
            </div>
            <label style={rowStyle}>
              <span>{t('auto.judgeEnable')}</span>
              <Switch
                checked={judge.enabled ?? false}
                onChange={v => setJudge({ enabled: v })}
              />
            </label>
            {/* Decision-model resolution (ADR-0001 judge cascade): a routing judge that
                names nothing can never answer — judge.model wins,
                else systemone.defaultModel (configured on the Settings page —
                it is the /v1/systemone surface default, not a routing knob),
                else inert with a one-time warn. Surfacing the resolution here
                is the console-side fix for "enabled but silently dead". */}
            <div>
              <label style={labelStyle}>{t('auto.judgeModelLabel')}</label>
              <Combobox
                value={judge.model ?? ''}
                onChange={(v: string) => setJudge({ model: v || undefined })}
                options={modelOptions}
                clearable
                placeholder={t('auto.judgeModelFollow')}
              />
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', marginTop: '4px' }}>
                {t('auto.judgeModelHint')}
              </div>
            </div>
            <div>
              <label style={labelStyle}>{t('auto.judgeTimeoutLabel')}</label>
              <input
                type="number"
                min={500}
                step={500}
                value={judge.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS}
                onChange={e => setJudge({ timeoutMs: parseInt(e.target.value, 10) || undefined })}
                className="input"
                style={{ width: 140 }}
              />
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', marginTop: '4px' }}>
                {t('auto.judgeTimeoutHint')}
              </div>
            </div>
            <div>
              <label style={rowStyle}>
                <span>{t('auto.judgeEffortDecision')}</span>
                <Switch
                  checked={judge.effortDecision ?? false}
                  onChange={v => setJudge({ effortDecision: v })}
                />
              </label>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', marginTop: '6px' }}>
                {t('auto.judgeEffortDecisionHint')}
              </div>
            </div>
            {(judge.enabled ?? false) && effectiveDecisionModel && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <Check size={13} />
                <span>{t('auto.judgeModelEffective', { model: effectiveDecisionModel })}</span>
              </div>
            )}
            {(judge.enabled ?? false) && !effectiveDecisionModel && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', display: 'flex', alignItems: 'center', gap: '6px', lineHeight: 'var(--leading-normal)' }}>
                <TriangleAlert size={13} style={{ flexShrink: 0 }} />
                <span>{t('auto.judgeModelUnset')}</span>
              </div>
            )}
            {(judge.enabled ?? false) && decisionOutcome && !decisionOutcome.ok && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)', display: 'flex', alignItems: 'flex-start', gap: '6px', lineHeight: 'var(--leading-normal)', padding: '6px 8px', borderRadius: 6, border: '1px solid color-mix(in srgb, var(--accent-rose) 30%, transparent)', background: 'color-mix(in srgb, var(--accent-rose) 8%, transparent)' }}>
                <TriangleAlert size={13} style={{ flexShrink: 0, marginTop: 1 }} />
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
            {/* Distillation dataset — NOT the request-capture audit log (that
                lives under the single requestCapture.enabled master on the
                Settings page). Opt-in: the recorded state carries user
                conversation content. setJudge spreads the full judge node,
                so model / timeoutMs / decisionCache survive this write (save
                shallow-merges nodes). */}
            <div>
              <label style={rowStyle}>
                <span>{t('auto.judgeCollectEnable')}</span>
                <Switch
                  checked={judge.collectEnabled ?? false}
                  onChange={v => setJudge({ collectEnabled: v })}
                />
              </label>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', marginTop: '6px' }}>
                {t('auto.judgeCollectHint')}
              </div>
              {datasetStats && (datasetStats.sizeBytes > 0 || (judge.collectEnabled ?? false)) && (
                <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginTop: '6px', fontSize: 'var(--text-xs)', color: datasetStats.paused ? 'var(--accent-amber)' : 'var(--text-dim)' }}>
                  <span>{t('auto.judgeCollectSize', { size: formatBytes(datasetStats.sizeBytes), cap: formatBytes(datasetStats.capBytes) })}</span>
                  {datasetStats.paused && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                      <TriangleAlert size={12} />
                      {t('auto.judgeCollectPaused')}
                    </span>
                  )}
                  {datasetStats.sizeBytes > 0 && (
                    <button className="btn" style={{ padding: '2px 8px', fontSize: 'var(--text-xs)' }} onClick={archiveDataset}>
                      {t('auto.judgeCollectArchive')}
                    </button>
                  )}
                </div>
              )}
            </div>
            <div style={{ borderTop: '1px solid var(--divider)', paddingTop: '10px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <label style={rowStyle}>
                <span>{t('auto.cacheEnable')}</span>
                <Switch
                  checked={decisionCache.enabled ?? true}
                  onChange={v => setDecisionCache({ enabled: v })}
                />
              </label>
              {(decisionCache.enabled ?? true) && (<>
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
              </>)}
            </div>
          </div>

        </div>
      </div>
    </div>
  );
};
