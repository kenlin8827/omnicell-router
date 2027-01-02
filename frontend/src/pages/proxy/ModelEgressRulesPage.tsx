import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, ListFilter } from 'lucide-react';
import { api, opencodeApi, type OpenCodeModelView } from '../../lib/api';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';
import { ICON_SIZE } from '../../lib/icon-size';
import {
  EgressRulesEditor,
  readEgressRulesPolicy,
  type EgressRuleRow,
  type SavedEgressPolicy,
} from './egress-rules-shared';

export const ModelEgressRulesPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const [policy, setPolicy] = useState<SavedEgressPolicy>();
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [models, setModels] = useState<OpenCodeModelView[]>([]);
  useEffect(() => {
    let active = true;
    readEgressRulesPolicy('modelRules').then(value => { if (active) setPolicy(value); }).catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [attempt]);
  useEffect(() => {
    let active = true;
    opencodeApi.listModels({ connected: true }).then(result => { if (active) setModels(result.models); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const save = async (rules: EgressRuleRow[]) => {
    if (!policy) return;
    await api.saveConfig({ proxy: { modelRules: rules } });
    setPolicy(await readEgressRulesPolicy('modelRules').catch(() => ({ ...policy, rules })));
    toast.success(t('proxy.savedNotice'));
  };
  const providers = new Map<string, string>();
  for (const model of models) if (model.providerId) providers.set(model.providerId, model.providerName || model.providerId);
  const providerOptions = [...providers].sort(([a], [b]) => a.localeCompare(b)).map(([id, name]) => ({
    value: `${id}/*`, label: name, sublabel: name === id ? undefined : id,
  }));
  const blocked = Boolean(policy && policy.rules.some(row => row.egress === 'proxy') && (!policy.enabled || !policy.endpoint));
  const statusLabel = !policy
    ? null
    : !policy.enabled
      ? t('modelEgressRules.disabled')
      : !policy.endpoint
        ? t('modelEgressRules.noEndpoint')
        : t('modelEgressRules.enabled');
  return <div className="model-egress-rules"><div className="card">
    <div className="card-header model-egress-rules__row model-egress-rules__header">
      <h2 className="card-title"><ListFilter size={ICON_SIZE.lg} color="var(--accent)" aria-hidden="true" /> {t('modelEgressRules.title')}</h2>
      <Link to="/proxy/egress" className="btn btn-sm">{t('modelEgressRules.endpointManage')} <ArrowUpRight size={ICON_SIZE.sm} aria-hidden="true" /></Link>
    </div>
    {!policy || !statusLabel ? <div className="model-egress-rules__body">
      {loadError ? <div className="model-egress-rules__actions" role="alert">{t('modelEgressRules.loadFailed')}
        <button type="button" className="btn btn-sm" onClick={() => { setLoadError(false); setAttempt(value => value + 1); }}>{t('common.refresh')}</button>
      </div> : <p className="model-egress-rules__note" role="status">{t('common.loading')}</p>}
    </div> : <EgressRulesEditor key={JSON.stringify(policy.rules)} policy={policy} blocked={blocked} onSave={save} copy={{
      statusLabel,
      blockedHint: t('modelEgressRules.blockedHint'),
      tablePriority: t('modelEgressRules.tablePriority'),
      directTitle: t('modelEgressRules.directTitle'),
      proxyTitle: t('modelEgressRules.proxyTitle'),
      priority: t('modelEgressRules.priority'),
      openProxyGroups: t('modelEgressRules.openProxyGroups'),
      patternColumn: t('modelEgressRules.patternColumn'),
      patternHint: t('modelEgressRules.patternHint'),
      targetColumn: t('modelEgressRules.targetColumn'),
      targetHint: policy.mode === 'mihomo' ? t('modelEgressRules.targetHintMihomo') : t('modelEgressRules.targetHintUrl'),
      actionsColumn: t('modelEgressRules.actionsColumn'),
      directEmpty: t('modelEgressRules.directEmpty'),
      proxyEmpty: t('modelEgressRules.proxyEmpty'),
      moveUp: t('modelEgressRules.moveUp'),
      moveDown: t('modelEgressRules.moveDown'),
      addDirect: t('modelEgressRules.addDirect'),
      addProxy: t('modelEgressRules.addProxy'),
      patternPlaceholder: t('proxy.routePattern'),
      addRule: t('modelEgressRules.addRule'),
      duplicateRule: t('modelEgressRules.duplicateRule'),
      saving: t('modelEgressRules.saving'),
      footerHint: t('modelEgressRules.defaultDirect'),
      quickPick: {
        options: providerOptions,
        placeholder: t('modelEgressRules.chooseProvider'),
        directAriaLabel: t('modelEgressRules.directProvider'),
        proxyAriaLabel: t('modelEgressRules.proxyProvider'),
      },
    }} />}
  </div></div>;
};
