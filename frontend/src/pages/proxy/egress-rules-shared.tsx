import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDown, ArrowUp, ArrowUpRight, Plus, Save, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { DEFAULT_MIHOMO_CONTROLLER_PORT, DEFAULT_MIHOMO_GROUP, DEFAULT_MIHOMO_MIXED_PORT } from '../../lib/defaults';
import { useI18n } from '../../i18n/I18nContext';
import { Combobox } from '../../components/Combobox';
import { InfoTip } from '../../components/InfoTip';
import { ICON_SIZE } from '../../lib/icon-size';
import { coreErrorText } from './mihomo/shared';
import './model-egress-rules.css';

export type EgressRuleRow = { pattern: string; egress: 'direct' | 'proxy'; endpoint?: string };
export type EgressProxyMode = 'url' | 'mihomo';
export type EgressProxySection = {
  enabled?: boolean;
  mode?: EgressProxyMode;
  url?: string;
  modelRules?: EgressRuleRow[];
  hostRules?: EgressRuleRow[];
  endpoints?: { name?: string; url?: string; primary?: boolean }[];
  mihomo?: { mixedPort?: number; controllerPort?: number; selectedGroup?: string; groups?: { name?: string }[] };
};
export type SavedEgressPolicy = {
  enabled: boolean;
  endpoint?: string;
  rules: EgressRuleRow[];
  mode: EgressProxyMode;
  targets: string[];
};

export interface EgressRulesCopy {
  statusLabel: string;
  blockedHint: string;
  tablePriority: string;
  directTitle: string;
  proxyTitle: string;
  priority: string;
  openProxyGroups: string;
  patternColumn: string;
  patternHint: string;
  targetColumn: string;
  targetHint: string;
  actionsColumn: string;
  directEmpty: string;
  proxyEmpty: string;
  moveUp: string;
  moveDown: string;
  addDirect: string;
  addProxy: string;
  patternPlaceholder: string;
  addRule: string;
  duplicateRule: string;
  saving: string;
  scopeBanner?: string;
  footerHint?: string;
  quickPick?: {
    options: { value: string; label: string; sublabel?: string }[];
    placeholder: string;
    directAriaLabel: string;
    proxyAriaLabel: string;
  };
}

// The reserved values are UI-only except for the explicit primary target.
const PRIMARY = '@ocr,primary';

function endpointLabel(section: EgressProxySection): string | undefined {
  if (section.mode === 'mihomo') {
    const mixed = section.mihomo?.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT;
    const controller = section.mihomo?.controllerPort ?? DEFAULT_MIHOMO_CONTROLLER_PORT;
    return Number.isInteger(mixed) && mixed > 0 && mixed <= 65535 && mixed !== controller
      ? `http://127.0.0.1:${mixed}` : undefined;
  }
  try {
    const primary = section.endpoints?.find(endpoint => endpoint.primary) ?? section.endpoints?.[0];
    const url = new URL((primary ? primary.url : section.url)?.trim() ?? '');
    if (url.host && ['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol)) return `${url.protocol}//${url.host}`;
  } catch { /* Missing or invalid endpoint. */ }
  return undefined;
}

export function normalizeEgressRules(rules: EgressRuleRow[]): EgressRuleRow[] {
  return rules.map(row => ({
    pattern: row.pattern.trim(),
    egress: row.egress,
    ...(row.egress === 'proxy' && row.endpoint?.trim() ? { endpoint: row.endpoint.trim() } : {}),
  })).filter(row => row.pattern);
}

export async function readEgressRulesPolicy(field: 'modelRules' | 'hostRules'): Promise<SavedEgressPolicy> {
  const config = await api.getConfig();
  const proxy: EgressProxySection = config.proxy ?? {};
  const mode: EgressProxyMode = proxy.mode === 'mihomo' ? 'mihomo' : 'url';
  // The main group is offered once as the explicit primary target: its core name
  // (`PROXY` or the selected main group's name) resolves to the same group.
  const mainGroup = (proxy.mihomo?.selectedGroup?.trim() || DEFAULT_MIHOMO_GROUP).toLowerCase();
  const isMainGroupName = (name: string | undefined) => {
    const lower = name?.trim().toLowerCase();
    return lower === 'proxy' || lower === mainGroup;
  };
  const targets = mode === 'mihomo'
    ? (proxy.mihomo?.groups ?? []).map(group => group.name?.trim() ?? '').filter(name => !isMainGroupName(name))
    : (proxy.endpoints ?? []).map(endpoint => endpoint.name?.trim() ?? '');
  // Every proxy row names a destination explicitly: a stored row without one
  // (e.g. v27 `includes` migration) or naming the main group becomes the primary target.
  const rules = normalizeEgressRules(proxy[field] ?? []).map(row =>
    row.egress === 'proxy' && (!row.endpoint || (mode === 'mihomo' && isMainGroupName(row.endpoint)))
      ? { ...row, endpoint: PRIMARY } : row);
  return {
    enabled: proxy.enabled === true,
    endpoint: endpointLabel(proxy),
    mode,
    targets: [...new Set(targets.filter(Boolean))],
    rules,
  };
}

export function EgressRulesEditor({ policy, blocked, copy, onSave }: {
  policy: SavedEgressPolicy;
  blocked: boolean;
  copy: EgressRulesCopy;
  onSave: (rules: EgressRuleRow[]) => Promise<void>;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<EgressRuleRow[]>(policy.rules);
  const [newDirect, setNewDirect] = useState('');
  const [newProxy, setNewProxy] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [duplicateIn, setDuplicateIn] = useState<EgressRuleRow['egress'][]>([]);
  const savingRef = useRef(false);
  const clearDuplicate = (egress?: EgressRuleRow['egress']) =>
    setDuplicateIn(current => {
      if (current.length === 0) return current;
      if (!egress) return [];
      return current.includes(egress) ? current.filter(item => item !== egress) : current;
    });
  const normalized = normalizeEgressRules(draft);
  const dirty = JSON.stringify(normalized) !== JSON.stringify(policy.rules) || !!newDirect.trim() || !!newProxy.trim();
  const quickOptions = copy.quickPick?.options ?? [];
  const update = (index: number, row: EgressRuleRow) => {
    setDraft(current => current.map((item, i) => i === index ? row : item));
    clearDuplicate(row.egress);
  };
  const add = (egress: EgressRuleRow['egress'], pattern: string) => {
    const trimmed = pattern.trim();
    if (!trimmed) return;
    if (draft.some(row => row.egress === egress && row.pattern.trim().toLowerCase() === trimmed.toLowerCase())) {
      setDuplicateIn([egress]);
      return;
    }
    clearDuplicate();
    setDraft(current => [...current, { pattern: trimmed, egress, ...(egress === 'proxy' ? { endpoint: PRIMARY } : {}) }]);
    if (egress === 'direct') setNewDirect(''); else setNewProxy('');
  };
  const move = (index: number, delta: number) => setDraft(current => {
    const indices = current.map((row, i) => row.egress === 'proxy' ? i : -1).filter(i => i >= 0);
    const other = indices[indices.indexOf(index) + delta];
    if (other === undefined) return current;
    const result = [...current];
    [result[index], result[other]] = [result[other], result[index]];
    return result;
  });
  const submit = async () => {
    if (!dirty || savingRef.current) return;
    const pending: EgressRuleRow[] = [
      ...(newDirect.trim() ? [{ pattern: newDirect.trim(), egress: 'direct' as const }] : []),
      ...(newProxy.trim() ? [{ pattern: newProxy.trim(), egress: 'proxy' as const, endpoint: PRIMARY }] : []),
    ];
    const duplicates = pending
      .filter(row => normalized.some(existing => existing.egress === row.egress && existing.pattern.toLowerCase() === row.pattern.toLowerCase()))
      .map(row => row.egress);
    if (duplicates.length > 0) {
      setDuplicateIn(duplicates);
      return;
    }
    savingRef.current = true; setSaving(true); setError(undefined);
    try { await onSave([...normalized, ...pending]); setNewDirect(''); setNewProxy(''); clearDuplicate(); }
    catch (err) { setError(coreErrorText(err as any, t) ?? (err instanceof Error ? err.message : String(err))); }
    finally { savingRef.current = false; setSaving(false); }
  };
  const sections = ['direct', 'proxy'] as const;
  return <>
    <div className="model-egress-rules__body">
      <div className="model-egress-rules__stack">
        <div className="model-egress-rules__status"><div className="model-egress-rules__actions">
          <span className={`badge ${blocked ? 'badge-warning' : policy.enabled && policy.endpoint ? 'badge-info' : ''}`}>{copy.statusLabel}</span>
          {policy.endpoint && <code>{policy.endpoint}</code>}
        </div>{blocked && <p className="model-egress-rules__note model-egress-rules__warning">{copy.blockedHint}</p>}</div>
        {copy.scopeBanner && <p className="model-egress-rules__note">{copy.scopeBanner}</p>}
        <p className="model-egress-rules__note">{copy.tablePriority}</p>
        {sections.map(egress => {
          const rows = draft.map((row, index) => ({ row, index })).filter(item => item.row.egress === egress);
          const isDirect = egress === 'direct';
          const newPattern = isDirect ? newDirect : newProxy;
          const columnCount = isDirect ? 2 : 3;
          return <section className="model-egress-rules__step" key={egress}>
            <div className="model-egress-rules__heading">
              <h3>{isDirect ? copy.directTitle : copy.proxyTitle}</h3>
              {isDirect && <span className="badge badge-info">{copy.priority}</span>}
              {!isDirect && policy.mode === 'mihomo' && <Link to="/proxy/egress/mihomo/groups" className="link-quiet model-egress-rules__heading-link">
                {copy.openProxyGroups} <ArrowUpRight size={ICON_SIZE.sm} aria-hidden="true" /></Link>}
            </div>
            <div className="model-egress-rules__table-wrap">
              <table className={`model-egress-rules__table${isDirect ? ' model-egress-rules__table--direct' : ''}`}>
                <colgroup>
                  <col />
                  {!isDirect && <col className="model-egress-rules__target-col" />}
                  <col className="model-egress-rules__actions-col" />
                </colgroup>
                <thead>
                  <tr>
                    <th scope="col">
                      <span className="model-egress-rules__col-label">
                        {copy.patternColumn}
                        <InfoTip text={copy.patternHint} />
                      </span>
                    </th>
                    {!isDirect && <th scope="col">
                      <span className="model-egress-rules__col-label">
                        {copy.targetColumn}
                        <InfoTip text={copy.targetHint} />
                      </span>
                    </th>}
                    <th scope="col">{copy.actionsColumn}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && <tr>
                    <td colSpan={columnCount} className="model-egress-rules__empty">{isDirect ? copy.directEmpty : copy.proxyEmpty}</td>
                  </tr>}
                  {rows.map(({ row, index }, position) => {
                    const target = row.endpoint ?? '';
                    const missing = target !== PRIMARY && target !== '' && !policy.targets.some(name => name.toLowerCase() === target.toLowerCase());
                    return <tr key={index}>
                      <td>
                        <input className="input model-egress-rules__pattern" aria-label={`${copy.patternColumn} ${index + 1}`}
                          value={row.pattern} disabled={saving} onChange={event => update(index, { ...row, pattern: event.target.value })} />
                      </td>
                      {!isDirect && <td>
                        <Combobox ariaLabel={`${copy.targetColumn} ${index + 1}`} value={target} disabled={saving}
                          options={[
                            { value: PRIMARY, label: t('proxy.routePrimaryTarget') },
                            ...policy.targets.map(name => ({ value: name, label: name })),
                            ...(missing ? [{ value: target, label: `${target} (${t('proxy.routeEndpointMissing')})` }] : []),
                          ]}
                          onChange={value => update(index, { pattern: row.pattern, egress: 'proxy', ...(value ? { endpoint: value } : {}) })} />
                      </td>}
                      <td>
                        <div className="model-egress-rules__row-actions">
                          {!isDirect && <>
                            <button type="button" className="btn btn-xs btn-icon" aria-label={`${copy.moveUp} ${index + 1}`} disabled={saving || position === 0} onClick={() => move(index, -1)}>
                              <ArrowUp size={ICON_SIZE.sm} aria-hidden="true" />
                            </button>
                            <button type="button" className="btn btn-xs btn-icon" aria-label={`${copy.moveDown} ${index + 1}`} disabled={saving || position === rows.length - 1} onClick={() => move(index, 1)}>
                              <ArrowDown size={ICON_SIZE.sm} aria-hidden="true" />
                            </button>
                          </>}
                          <button type="button" className="btn btn-xs btn-icon" aria-label={`${t('proxy.routeRemove')} ${index + 1}`} disabled={saving}
                            onClick={() => { setDraft(current => current.filter((_, i) => i !== index)); clearDuplicate(egress); }}>
                            <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                          </button>
                        </div>
                      </td>
                    </tr>;
                  })}
                </tbody>
              </table>
            </div>
            <div className={`model-egress-rules__add${quickOptions.length > 0 ? ' model-egress-rules__add--provider' : ''}`}>
              <input className="input model-egress-rules__pattern" aria-label={isDirect ? copy.addDirect : copy.addProxy}
                placeholder={copy.patternPlaceholder} value={newPattern} disabled={saving}
                onChange={event => { if (isDirect) setNewDirect(event.target.value); else setNewProxy(event.target.value); clearDuplicate(egress); }}
                onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add(egress, newPattern); } }} />
              <button type="button" className="btn btn-sm" disabled={saving || !newPattern.trim()} onClick={() => add(egress, newPattern)}>
                <Plus size={ICON_SIZE.sm} aria-hidden="true" /> {copy.addRule}
              </button>
              {copy.quickPick && quickOptions.length > 0 && <Combobox value="" options={quickOptions} placeholder={copy.quickPick.placeholder}
                ariaLabel={isDirect ? copy.quickPick.directAriaLabel : copy.quickPick.proxyAriaLabel} disabled={saving}
                onChange={value => add(egress, value)} />}
            </div>
            {duplicateIn.includes(egress) && <p className="model-egress-rules__note model-egress-rules__warning" role="alert">{copy.duplicateRule}</p>}
          </section>;
        })}
      </div>
    </div>
    <div className="model-egress-rules__footer">
      <div className="model-egress-rules__actions">
        <button type="button" className="btn btn-primary" disabled={saving || !dirty} onClick={() => void submit()}>
          <Save size={ICON_SIZE.sm} aria-hidden="true" /> {saving ? copy.saving : t('common.save')}
        </button>
        {dirty && <button type="button" className="btn" disabled={saving} onClick={() => { setDraft(policy.rules); setNewDirect(''); setNewProxy(''); clearDuplicate(); setError(undefined); }}>{t('proxy.discardChanges')}</button>}
        {dirty && <span className="badge badge-warning">{t('proxy.unsaved')}</span>}
        {copy.footerHint && <InfoTip text={copy.footerHint} />}
      </div>
      {error !== undefined && <p className="model-egress-rules__note model-egress-rules__warning" role="alert">{t('common.saveFailed')}{error}</p>}
    </div>
  </>;
}
