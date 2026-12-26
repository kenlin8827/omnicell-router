import React from 'react';
import { AlertTriangle, CheckCircle2, Crosshair, Loader2, Play, ShieldBan, WifiOff, Clock } from 'lucide-react';
import { Dialog } from '../../../components/Dialog';
import { SPIN, fieldLabel } from './shared';
import { useMihomoPanel } from './context';
import { ICON_SIZE } from '../../../lib/icon-size';

const QUICK_PROBE_TARGETS = ['api.openai.com', 'github.com', 'baidu.com'];

/**
 * Live outbound rule probe dialog. Opens an authenticated HTTP CONNECT tunnel
 * through the running core's mixed port (sending no remote HTTP payload) and
 * displays the authoritative matched rule, outbound chain, and reachability.
 */
export const RuleProbeDialog: React.FC = () => {
  const {
    t,
    coreReady,
    customRulesDirty,
    locateLiveRule,
    ruleProbeError,
    ruleProbeOpen,
    ruleProbeResult,
    ruleProbeRunning,
    ruleProbeTarget,
    closeRuleProbe,
    runRuleProbe,
    setRuleProbeTarget,
  } = useMihomoPanel();

  if (!ruleProbeOpen) return null;

  const result = ruleProbeResult;
  const routingBypassed = result?.routingMode === 'global' || result?.routingMode === 'direct';
  const topTarget = result?.chains[0]?.trim().toUpperCase();
  const chainColor = topTarget === 'REJECT' || topTarget === 'REJECT-DROP'
    ? 'var(--accent-rose)'
    : topTarget === 'DIRECT'
      ? 'var(--text-dim)'
      : 'var(--accent)';

  const renderOutcomeBadge = () => {
    if (!result) return null;
    if (result.outcome === 'connected') {
      return (
        <span className="badge badge-success" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <CheckCircle2 size={ICON_SIZE['xs']} />
          <span>
            {result.ms !== undefined
              ? t('proxy.ruleProbeConnectedMs', { ms: result.ms })
              : t('proxy.ruleProbeConnected')}
          </span>
        </span>
      );
    }
    if (result.outcome === 'rejected') {
      return (
        <span className="badge badge-warning" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <ShieldBan size={ICON_SIZE['xs']} />
          <span>{t('proxy.ruleProbeRejected')}</span>
        </span>
      );
    }
    if (result.outcome === 'timeout') {
      return (
        <span className="badge badge-warning" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <Clock size={ICON_SIZE['xs']} />
          <span>{t('proxy.ruleProbeTimeout')}</span>
        </span>
      );
    }
    return (
      <span className="badge badge-danger" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        <WifiOff size={ICON_SIZE['xs']} />
        <span>
          {result.error
            ? t('proxy.ruleProbeUnreachableErr', { error: result.error })
            : t('proxy.ruleProbeUnreachable')}
        </span>
      </span>
    );
  };

  return (
    <Dialog
      title={t('proxy.ruleProbeTitle')}
      subtitle={<span>{t('proxy.ruleProbeSubtitle')}</span>}
      onClose={closeRuleProbe}
      closeLabel={t('common.close')}
      width={600}
      footerRight={
        <>
          <button className="btn" onClick={closeRuleProbe}>{t('common.close')}</button>
          <button
            className="btn btn-primary"
            disabled={!coreReady || ruleProbeRunning || !ruleProbeTarget.trim()}
            onClick={() => void runRuleProbe()}
          >
            {ruleProbeRunning ? <Loader2 size={ICON_SIZE['sm']} style={SPIN} /> : <Play size={ICON_SIZE['sm']} />}
            <span>{ruleProbeRunning ? t('proxy.ruleProbeRunning') : t('proxy.ruleProbeRun')}</span>
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {customRulesDirty && (
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: '8px',
              padding: '8px 10px',
              borderRadius: '8px',
              border: '1px solid color-mix(in srgb, var(--accent-amber) 35%, transparent)',
              background: 'color-mix(in srgb, var(--accent-amber) 10%, transparent)',
              fontSize: 'var(--text-xs)',
              color: 'var(--accent-amber)',
              lineHeight: 'var(--leading-normal)',
            }}
          >
            <AlertTriangle size={ICON_SIZE['sm']} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{t('proxy.ruleProbeUnsavedHint')}</span>
          </div>
        )}

        <form
          style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
          onSubmit={e => {
            e.preventDefault();
            if (!coreReady || ruleProbeRunning) return;
            void runRuleProbe();
          }}
        >
          <label style={{ ...fieldLabel, marginBottom: 0 }} htmlFor="rule-probe-target">
            {t('proxy.ruleProbeTargetLabel')}
          </label>
          <input
            id="rule-probe-target"
            className="input"
            autoFocus
            spellCheck={false}
            autoComplete="off"
            style={{ width: '100%', fontFamily: 'var(--font-mono)' }}
            value={ruleProbeTarget}
            placeholder={t('proxy.ruleProbeTargetPlaceholder')}
            disabled={ruleProbeRunning}
            onChange={e => setRuleProbeTarget(e.target.value)}
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.ruleProbeQuickTargets')}</span>
            {QUICK_PROBE_TARGETS.map(sample => (
              <button
                key={sample}
                type="button"
                className="btn btn-sm"
                style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)' }}
                disabled={ruleProbeRunning || !coreReady}
                onClick={() => setRuleProbeTarget(sample)}
              >
                {sample}
              </button>
            ))}
          </div>
        </form>

        {ruleProbeError && (
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--accent-rose)', wordBreak: 'break-word' }}>
            {ruleProbeError}
          </div>
        )}

        {result && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
              padding: '12px',
              background: 'var(--well-bg)',
              border: '1px solid var(--card-border)',
              borderRadius: '8px',
            }}
          >
            {routingBypassed && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '8px',
                  padding: '8px 10px',
                  borderRadius: '6px',
                  border: '1px solid color-mix(in srgb, var(--accent-amber) 35%, transparent)',
                  background: 'color-mix(in srgb, var(--accent-amber) 10%, transparent)',
                  fontSize: 'var(--text-xs)',
                  color: 'var(--accent-amber)',
                  lineHeight: 'var(--leading-normal)',
                }}
              >
                <AlertTriangle size={ICON_SIZE['sm']} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  {t('proxy.ruleProbeModeBypass', {
                    mode: t(result.routingMode === 'global' ? 'proxy.routingGlobal' : 'proxy.routingDirect'),
                  })}
                </span>
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)', wordBreak: 'break-all' }}>
                {`${result.host}:${result.port}`}
              </span>
              {result.destinationIP && (
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                  ({result.destinationIP})
                </span>
              )}
              <span style={{ marginLeft: 'auto' }}>{renderOutcomeBadge()}</span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', paddingTop: '8px', borderTop: '1px solid var(--divider)' }}>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.ruleProbeMatchedRule')}</span>
              {result.verdictSource === 'none' || !result.rule ? (
                <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>{t('proxy.ruleProbeNoVerdict')}</span>
              ) : (
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span className="badge" style={{ fontFamily: 'var(--font-mono)' }}>{result.rule}</span>
                  {result.rulePayload && (
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)', wordBreak: 'break-all' }}>
                      {result.rulePayload}
                    </span>
                  )}
                  {result.matchedRule && (
                    <>
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)' }}>
                        #{result.matchedRule.operatorIndex ?? result.matchedRule.index}
                      </span>
                      {result.matchedRule.system && (
                        <span className="badge">{t('proxy.ruleProbeSystemBadge')}</span>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ marginLeft: 'auto' }}
                        onClick={() => locateLiveRule(result.matchedRule!.index)}
                      >
                        <Crosshair size={ICON_SIZE['xs']} />
                        <span>{t('proxy.ruleProbeLocate')}</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', paddingTop: '8px', borderTop: '1px solid var(--divider)' }}>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.ruleProbeChain')}</span>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)', color: chainColor, wordBreak: 'break-all' }}>
                {result.chains.length > 0 ? result.chains.join(' → ') : '—'}
              </span>
            </div>
          </div>
        )}

        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
          {t('proxy.ruleProbeScopeHint')}
        </div>
      </div>
    </Dialog>
  );
};
