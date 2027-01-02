import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Waypoints } from 'lucide-react';
import { api } from '../../lib/api';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';
import { ICON_SIZE } from '../../lib/icon-size';
import {
  EgressRulesEditor,
  readEgressRulesPolicy,
  type EgressRuleRow,
  type SavedEgressPolicy,
} from './egress-rules-shared';

export const HostEgressRulesPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const [policy, setPolicy] = useState<SavedEgressPolicy>();
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    readEgressRulesPolicy('hostRules').then(value => { if (active) setPolicy(value); }).catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [attempt]);
  const save = async (rules: EgressRuleRow[]) => {
    if (!policy) return;
    await api.saveConfig({ proxy: { hostRules: rules } });
    setPolicy(await readEgressRulesPolicy('hostRules').catch(() => ({ ...policy, rules })));
    toast.success(t('proxy.savedNotice'));
  };
  const blocked = Boolean(policy && policy.rules.some(row => row.egress === 'proxy') && (!policy.enabled || !policy.endpoint));
  const statusLabel = !policy
    ? null
    : !policy.enabled
      ? t('hostEgressRules.disabled')
      : !policy.endpoint
        ? t('hostEgressRules.noEndpoint')
        : t('hostEgressRules.enabled');
  return <div className="model-egress-rules"><div className="card">
    <div className="card-header model-egress-rules__row model-egress-rules__header">
      <h2 className="card-title"><Waypoints size={ICON_SIZE.lg} color="var(--accent)" aria-hidden="true" /> {t('hostEgressRules.title')}</h2>
      <Link to="/proxy/egress" className="btn btn-sm">{t('hostEgressRules.endpointManage')} <ArrowUpRight size={ICON_SIZE.sm} aria-hidden="true" /></Link>
    </div>
    {!policy || !statusLabel ? <div className="model-egress-rules__body">
      {loadError ? <div className="model-egress-rules__actions" role="alert">{t('hostEgressRules.loadFailed')}
        <button type="button" className="btn btn-sm" onClick={() => { setLoadError(false); setAttempt(value => value + 1); }}>{t('common.refresh')}</button>
      </div> : <p className="model-egress-rules__note" role="status">{t('common.loading')}</p>}
    </div> : <EgressRulesEditor key={JSON.stringify(policy.rules)} policy={policy} blocked={blocked} onSave={save} copy={{
      statusLabel,
      blockedHint: t('hostEgressRules.blockedHint'),
      tablePriority: t('hostEgressRules.tablePriority'),
      directTitle: t('hostEgressRules.directTitle'),
      proxyTitle: t('hostEgressRules.proxyTitle'),
      priority: t('hostEgressRules.priority'),
      openProxyGroups: t('hostEgressRules.openProxyGroups'),
      patternColumn: t('hostEgressRules.patternColumn'),
      patternHint: t('hostEgressRules.patternHint'),
      targetColumn: t('hostEgressRules.targetColumn'),
      targetHint: policy.mode === 'mihomo' ? t('hostEgressRules.targetHintMihomo') : t('hostEgressRules.targetHintUrl'),
      actionsColumn: t('hostEgressRules.actionsColumn'),
      directEmpty: t('hostEgressRules.directEmpty'),
      proxyEmpty: t('hostEgressRules.proxyEmpty'),
      moveUp: t('hostEgressRules.moveUp'),
      moveDown: t('hostEgressRules.moveDown'),
      addDirect: t('hostEgressRules.addDirect'),
      addProxy: t('hostEgressRules.addProxy'),
      patternPlaceholder: t('hostEgressRules.patternPlaceholder'),
      addRule: t('hostEgressRules.addRule'),
      duplicateRule: t('hostEgressRules.duplicateRule'),
      saving: t('hostEgressRules.saving'),
      scopeBanner: policy.mode === 'mihomo' ? t('hostEgressRules.scopeHintMihomo') : t('hostEgressRules.scopeHint'),
    }} />}
  </div></div>;
};
