import React, { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDown, ArrowUpRight, ListFilter, Pencil, Plus, Save } from 'lucide-react';
import { api, opencodeApi, type OpenCodeModelView } from '../../lib/api';
import { DEFAULT_MIHOMO_CONTROLLER_PORT, DEFAULT_MIHOMO_MIXED_PORT } from '../../lib/defaults';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';
import { Combobox } from '../../components/Combobox';
import { Dialog } from '../../components/Dialog';
import { PatternListEditor } from '../../components/PatternListEditor';
import './egress-patterns.css';
import { ICON_SIZE } from '../../lib/icon-size';

// This page owns only the model-side rules. Endpoint controls live on Outbound Proxy.
const GROUPS = ['excludes', 'includes'] as const;
type RuleGroup = typeof GROUPS[number];
type Rules = Record<RuleGroup, string[]>;

type ProxySection = Partial<Rules> & {
  enabled?: boolean;
  mode?: 'manual' | 'mihomo';
  url?: string;
  mihomo?: { mixedPort?: number; controllerPort?: number };
};

type SavedPolicy = {
  enabled: boolean;
  endpoint?: string;
  rules: Rules;
};

type EditorTarget = { group: RuleGroup; intent: 'add' | 'edit' };

const GROUP_TEXT = {
  excludes: { title: 'proxyPatterns.directTitle', add: 'proxyPatterns.addDirect', empty: 'proxyPatterns.directEmpty' },
  includes: { title: 'proxyPatterns.proxyTitle', add: 'proxyPatterns.addProxy', empty: 'proxyPatterns.proxyEmpty' },
} as const;
const PREVIEW_SIZE = 6;

function endpointLabel(section: ProxySection): string | undefined {
  if (section.mode === 'mihomo') {
    const mixed = section.mihomo?.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT;
    const controller = section.mihomo?.controllerPort ?? DEFAULT_MIHOMO_CONTROLLER_PORT;
    return Number.isInteger(mixed) && mixed > 0 && mixed <= 65535 && mixed !== controller
      ? `http://127.0.0.1:${mixed}` : undefined;
  }
  try {
    const url = new URL(section.url?.trim() ?? '');
    // Never display userinfo, path, or query. URL.origin is null for SOCKS.
    if (url.host && ['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol)) return `${url.protocol}//${url.host}`;
  } catch { /* Missing or invalid endpoint. */ }
  return undefined;
}

const normalizeRules = ({ excludes, includes }: Rules): Rules => ({
  excludes: excludes.map(value => value.trim()).filter(Boolean),
  includes: includes.map(value => value.trim()).filter(Boolean),
});

async function readPolicy(): Promise<SavedPolicy> {
  const config = await api.getConfig();
  const proxy: ProxySection = config.proxy ?? {};
  return {
    enabled: proxy.enabled === true,
    endpoint: endpointLabel(proxy),
    rules: normalizeRules({ excludes: proxy.excludes ?? [], includes: proxy.includes ?? [] }),
  };
}

function RuleOverview({ group, patterns, onOpen }: {
  group: RuleGroup;
  patterns: string[];
  onOpen: (intent: EditorTarget['intent'], trigger: HTMLButtonElement) => void;
}) {
  const { t } = useI18n();
  const headingId = useId();
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const text = GROUP_TEXT[group];
  const more = patterns.length > PREVIEW_SIZE;
  const shown = expanded ? patterns : patterns.slice(0, PREVIEW_SIZE);
  return (
    <section className="egress-patterns__step" aria-labelledby={headingId}>
      <div className="egress-patterns__row">
        <div className="egress-patterns__heading">
          <span className="egress-patterns__index" aria-hidden="true">{group === 'excludes' ? 1 : 2}</span>
          <h3 id={headingId}>{t(text.title)}</h3>
          {group === 'excludes' && <span className="badge badge-info">{t('proxyPatterns.priority')}</span>}
          <span className="badge egress-patterns__count">{t('proxyPatterns.ruleCount', { n: patterns.length })}</span>
        </div>
        <div className="egress-patterns__actions">
          <button type="button" className={`btn btn-sm${group === 'includes' ? ' btn-primary' : ''}`}
            onClick={event => onOpen('add', event.currentTarget)}>
            <Plus size={ICON_SIZE['sm']} aria-hidden="true" /> {t(text.add)}
          </button>
          {patterns.length > 0 && (
            <button type="button" className="btn btn-sm" aria-label={`${t('common.edit')}: ${t(text.title)}`}
              onClick={event => onOpen('edit', event.currentTarget)}>
              <Pencil size={ICON_SIZE['sm']} aria-hidden="true" /> {t('common.edit')}
            </button>
          )}
        </div>
      </div>
      {shown.length ? (
        <div className="egress-patterns__actions">
          <ul id={listId} className="egress-patterns__rules">
            {shown.map((pattern, index) => <li key={`${index}:${pattern}`}><code>{pattern}</code></li>)}
          </ul>
          {more && <button type="button" className="btn btn-sm" aria-expanded={expanded} aria-controls={listId}
            onClick={() => setExpanded(value => !value)}>
            {t(expanded ? 'proxyPatterns.showLess' : 'proxyPatterns.showAll')}
          </button>}
        </div>
      ) : <p className="egress-patterns__note">{t(text.empty)}</p>}
    </section>
  );
}

function RulesDialog({ target, rules, models, onSave, onClose }: {
  target: EditorTarget;
  rules: Rules;
  models: OpenCodeModelView[];
  onSave: (rules: Rules) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [group, setGroup] = useState(target.group);
  const [draft, setDraft] = useState(rules);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const providerTrigger = useRef<HTMLButtonElement | null>(null);
  const savingRef = useRef(false);
  const current = draft[group];
  const normalized = normalizeRules(draft);
  const dirty = JSON.stringify(normalized) !== JSON.stringify(rules);
  // Even an extra empty input is a draft worth protecting from stray clicks.
  const rawDirty = JSON.stringify(draft) !== JSON.stringify(rules);
  const text = GROUP_TEXT[group];
  const providers = new Map<string, string>();
  for (const model of models) {
    if (model.providerId) providers.set(model.providerId, model.providerName || model.providerId);
  }
  const providerOptions = [...providers].sort(([a], [b]) => a.localeCompare(b)).map(([id, name]) => ({
    value: `${id}/*`, label: name, sublabel: name === id ? undefined : id,
    disabled: current.some(value => value.trim().toLowerCase() === `${id.toLowerCase()}/*`),
  }));
  const canQuickAdd = providerOptions.some(option => !option.disabled);

  useEffect(() => {
    if (target.intent === 'add' && !providerTrigger.current?.disabled) providerTrigger.current?.focus();
  }, [target.intent]);

  const replaceGroup = (patterns: string[]) => setDraft(value => ({ ...value, [group]: patterns }));
  const submit = async () => {
    if (!dirty || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(undefined);
    try {
      await onSave(normalized);
    } catch (error) {
      savingRef.current = false;
      setSaving(false);
      setSaveError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <Dialog title={t('proxyPatterns.editTitle')} subtitle={t('proxyPatterns.saveHint')}
      onClose={onClose} closeLabel={t('common.close')} closeDisabled={saving} backdropClose={!rawDirty}
      footerLeft={dirty ? <span className="badge badge-warning">{t('proxy.unsaved')}</span> : undefined}
      footerRight={<>
        <button type="button" className="btn btn-sm" disabled={saving} onClick={onClose}>{t('common.cancel')}</button>
        <button type="button" className="btn btn-primary btn-sm" disabled={saving || !dirty} onClick={() => void submit()}>
          <Save size={ICON_SIZE['sm']} aria-hidden="true" /> {t(saving ? 'proxyPatterns.saving' : 'common.save')}
        </button>
      </>}>
      <div className="egress-patterns__actions">
        {GROUPS.map(key => <button key={key} type="button"
          className={`btn btn-sm${key === group ? ' btn-primary' : ''}`} aria-pressed={key === group}
          disabled={saving} onClick={() => setGroup(key)}>
          {t(GROUP_TEXT[key].title)} · {normalized[key].length}
        </button>)}
      </div>
      {providerOptions.length > 0 && <div className="egress-patterns__field">
        <Combobox value="" options={providerOptions} placeholder={t('proxyPatterns.chooseProvider')}
          ariaLabel={t('proxyPatterns.chooseProvider')} triggerRef={element => { providerTrigger.current = element; }} disabled={saving || !canQuickAdd}
          onChange={value => {
            if (value) setDraft(latest => latest[group].some(rule => rule.trim().toLowerCase() === value.toLowerCase())
              ? latest : { ...latest, [group]: [...latest[group], value] });
          }} />
        <p className="egress-patterns__note">{t('proxyPatterns.providerHint')}</p>
      </div>}
      <div className="egress-patterns__field">
        <p className="egress-patterns__note">{t('proxyPatterns.patternHint')}</p>
        <PatternListEditor key={group} label={t(text.title)} patterns={current} onChange={replaceGroup} disabled={saving}
          initialFocus={group === target.group && (target.intent === 'edit' || !canQuickAdd)} />
      </div>
      {saveError !== undefined && <p className="egress-patterns__note egress-patterns__warning" role="alert">
        {t('common.saveFailed')}{saveError}
      </p>}
    </Dialog>
  );
}

export const EgressPatternsPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const [policy, setPolicy] = useState<SavedPolicy>();
  const [loadError, setLoadError] = useState(false);
  const [configAttempt, setConfigAttempt] = useState(0);
  const [models, setModels] = useState<OpenCodeModelView[]>([]);
  const [editor, setEditor] = useState<EditorTarget>();
  const opener = useRef<HTMLButtonElement | null>(null);
  const overviewHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let active = true;
    readPolicy().then(value => { if (active) setPolicy(value); })
      .catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [configAttempt]);

  useEffect(() => {
    let active = true;
    opencodeApi.listModels({ connected: true })
      .then(result => { if (active) setModels(result.models); })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const closeEditor = () => {
    setEditor(undefined);
    requestAnimationFrame(() => {
      const target = opener.current?.isConnected ? opener.current : overviewHeading.current;
      target?.focus({ preventScroll: true });
    });
  };

  const save = async (rules: Rules) => {
    if (!policy) return;
    // The server merges this patch; no URL, switch, or core settings are replayed.
    await api.saveConfig({ proxy: rules });
    const latest = await readPolicy().catch(() => ({ ...policy, rules }));
    setPolicy(latest);
    closeEditor();
    toast.success(t('proxy.savedNotice'));
  };

  const status = !policy ? null : !policy.enabled ? 'proxyPatterns.disabled'
    : !policy.endpoint ? 'proxyPatterns.noEndpoint' : 'proxyPatterns.enabled';
  const blocked = policy && policy.rules.includes.length > 0 && (!policy.enabled || !policy.endpoint);
  return (
    <div className="egress-patterns">
      <div className="card">
        <div className="card-header egress-patterns__row">
          <h2 className="card-title" ref={overviewHeading} tabIndex={-1}>
            <ListFilter size={ICON_SIZE['lg']} color="var(--accent)" aria-hidden="true" /> {t('proxyPatterns.title')}
          </h2>
          <Link to="/proxy/egress" className="btn btn-sm">
            {t('proxyPatterns.endpointManage')} <ArrowUpRight size={ICON_SIZE['sm']} aria-hidden="true" />
          </Link>
        </div>
        {!policy || !status ? (
          loadError ? <div className="egress-patterns__actions" role="alert">
            {t('proxyPatterns.loadFailed')}
            <button type="button" className="btn btn-sm" onClick={() => {
              setLoadError(false);
              setConfigAttempt(attempt => attempt + 1);
            }}>{t('common.refresh')}</button>
          </div> : <p className="egress-patterns__note" role="status">{t('common.loading')}</p>
        ) : <div className="egress-patterns__stack">
          <div className="egress-patterns__status">
            <div className="egress-patterns__actions">
              <span className={`badge ${blocked ? 'badge-warning' : policy.enabled && policy.endpoint ? 'badge-info' : ''}`}>
                {t(status)}
              </span>
              {policy.endpoint && <code>{policy.endpoint}</code>}
              <span className="egress-patterns__note">{t('proxyPatterns.savedRules')}</span>
            </div>
            {blocked && <p className="egress-patterns__note egress-patterns__warning">{t('proxyPatterns.blockedHint')}</p>}
          </div>
          {GROUPS.map(group => <RuleOverview key={group} group={group} patterns={policy.rules[group]}
            onOpen={(intent, trigger) => {
              opener.current = trigger;
              setEditor({ group, intent });
            }} />)}
          <p className="egress-patterns__note egress-patterns__fallback">
            <ArrowDown size={ICON_SIZE['sm']} aria-hidden="true" /> {t('proxyPatterns.defaultDirect')}
          </p>
        </div>}
      </div>
      {editor && policy && <RulesDialog target={editor} rules={policy.rules}
        models={models} onSave={save} onClose={closeEditor} />}
    </div>
  );
};
