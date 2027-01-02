import React from 'react';
import { Activity, ChevronDown, ChevronRight, Network, Plus, Trash2 } from 'lucide-react';
import { Combobox, type ComboboxOption } from '../../../components/Combobox';
import { SegGroup } from '../../../components/SegGroup';
import { MIHOMO_GROUPS_MAX } from '../../../lib/defaults';
import type {
  MihomoGroupType,
  MihomoLoadBalanceStrategy,
  MihomoManualNode,
  MihomoProxyGroupConfig,
  MihomoSubscription,
  MihomoSubscriptionNodes,
} from '../../../lib/api';
import { useI18n } from '../../../i18n/I18nContext';
import { fieldLabel, sectionTitle } from './shared';
import { useMihomoPanel } from './context';
import { ICON_SIZE } from '../../../lib/icon-size';

const PROXY_MEMBER_VALUE = 'proxy:PROXY';
const DIRECT_MEMBER_VALUE = 'direct:DIRECT';
const REJECT_MEMBER_VALUE = 'reject:REJECT';
const GROUP_MEMBER_PREFIX = 'group:';
const MANUAL_MEMBER_PREFIX = 'manual:';
const SUB_ALL_MEMBER_PREFIX = 'suball:';
const SUBSCRIPTION_MEMBER_PREFIX = 'sub:';

const isAutoType = (type: MihomoGroupType): boolean => type !== 'select';
const groupTypeLabelKey = (type: MihomoGroupType) => ({
  select: 'proxy.groupSelect',
  'url-test': 'proxy.groupUrlTest',
  fallback: 'proxy.groupFallback',
  'load-balance': 'proxy.groupLoadBalance',
} as const)[type];
const canNestGroup = (parentType: MihomoGroupType, childType: MihomoGroupType): boolean =>
  parentType === 'select' || isAutoType(childType);

const groupMemberValue = (name: string): string => `${GROUP_MEMBER_PREFIX}${name}`;
const manualMemberValue = (name: string): string => `${MANUAL_MEMBER_PREFIX}${name}`;
const subAllMemberValue = (subscriptionId: string): string => `${SUB_ALL_MEMBER_PREFIX}${subscriptionId}`;
const subscriptionMemberValue = (subscriptionId: string, name: string): string =>
  `${SUBSCRIPTION_MEMBER_PREFIX}${subscriptionId}:${name}`;

/** Subscription ids carry no colon, so the first colon separates the id from
 *  the verbatim node name (which may contain colons itself). */
function parseSubscriptionMemberValue(value: string): { subscriptionId: string; name: string } | null {
  if (!value.startsWith(SUBSCRIPTION_MEMBER_PREFIX)) return null;
  const rest = value.slice(SUBSCRIPTION_MEMBER_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep === rest.length - 1) return null;
  return { subscriptionId: rest.slice(0, sep), name: rest.slice(sep + 1) };
}

const ProxyGroupCard: React.FC<{
  group: MihomoProxyGroupConfig;
  index: number;
  mainGroup: string;
  mainGroupGroups: string[];
  allGroups: MihomoProxyGroupConfig[];
  subscriptions: MihomoSubscription[];
  manualNodes: MihomoManualNode[];
  subscriptionNodes: MihomoSubscriptionNodes[];
  isEmpty: boolean;
  hasMixedSub: boolean;
  isInactiveRuntime: boolean;
  expanded: boolean;
  onToggle: () => void;
  reaches: (fromKey: string, targetKey: string, mainGroup: string, mainGroupGroups: readonly string[], groups: readonly MihomoProxyGroupConfig[]) => boolean;
  validateName: (name: string, index: number) => 'invalid' | 'reserved' | null;
  onUpdate: (index: number, patch: Partial<MihomoProxyGroupConfig>) => void;
  onRemove: (index: number) => void;
  /** Opens the shared endpoint-test dialog scoped to THIS group. */
  onProbe: () => void;
}> = ({
  group,
  index,
  mainGroup,
  mainGroupGroups,
  allGroups,
  subscriptions,
  manualNodes,
  subscriptionNodes,
  isEmpty,
  hasMixedSub,
  isInactiveRuntime,
  expanded,
  onToggle,
  reaches,
  validateName,
  onUpdate,
  onRemove,
  onProbe,
}) => {
  const { t } = useI18n();
  const [nameDraft, setNameDraft] = React.useState(group.name);
  const [nameError, setNameError] = React.useState<string | null>(null);
  React.useEffect(() => { setNameDraft(group.name); setNameError(null); }, [group.name]);
  const commitName = () => {
    const value = nameDraft.trim();
    if (!value || value === group.name) {
      setNameDraft(group.name);
      setNameError(null);
      return;
    }
    const error = validateName(value, index);
    if (error) {
      setNameError(t(error === 'invalid' ? 'proxy.proxyGroupNameInvalid' : 'proxy.proxyGroupNameReserved'));
      return;
    }
    setNameError(null);
    onUpdate(index, { name: value });
  };

  const selfKey = group.name.toLowerCase();
  const mainKey = mainGroup.toLowerCase();
  const groupByKey = new Map(allGroups.map((item) => [item.name.toLowerCase(), item]));
  const usedSubIds = new Set(group.use ?? []);
  const hasWholeSub = usedSubIds.size > 0;
  const nodesBySubscription = new Map(subscriptionNodes.map((entry) => [entry.id, entry.nodes]));

  const memberOptions: ComboboxOption[] = [];
  const addMemberOption = (option: ComboboxOption) => {
    if (memberOptions.some((item) => item.value === option.value)) return;
    memberOptions.push(option);
  };

  if (group.type === 'select') {
    const wouldCycleMain = reaches(mainKey, selfKey, mainGroup, mainGroupGroups, allGroups);
    addMemberOption({
      value: PROXY_MEMBER_VALUE,
      label: t('proxy.mainGroupTitle'),
      meta: wouldCycleMain ? `PROXY · ${t('proxy.proxyGroupCycleOption')}` : 'PROXY',
      disabled: wouldCycleMain,
    });
    addMemberOption({ value: DIRECT_MEMBER_VALUE, label: t('proxy.routingDirect') });
    addMemberOption({ value: REJECT_MEMBER_VALUE, label: t('proxy.proxyGroupMemberReject') });
  }

  for (const other of allGroups) {
    const otherKey = other.name.toLowerCase();
    if (otherKey === selfKey) continue;
    const compatible = canNestGroup(group.type, other.type);
    const wouldCycle = reaches(otherKey, selfKey, mainGroup, mainGroupGroups, allGroups);
    const reason = !compatible
      ? t('proxy.proxyGroupAutoSelectOnly')
      : wouldCycle
        ? t('proxy.proxyGroupCycleOption')
        : '';
    addMemberOption({
      value: groupMemberValue(other.name),
      label: other.name,
      meta: reason ? `${t('proxy.proxyGroupMemberGroup')} · ${reason}` : `${t('proxy.proxyGroupMemberGroup')} · ${other.type}`,
      disabled: !compatible || wouldCycle,
    });
  }

  for (const sub of subscriptions) {
    const name = sub.name || sub.id;
    const baseMeta = sub.enabled === false
      ? `${t('proxy.proxyGroupSubAll')} · ${t('proxy.subDisabled')}`
      : t('proxy.proxyGroupSubAll');
    addMemberOption({ value: subAllMemberValue(sub.id), label: name, meta: baseMeta });
  }

  for (const node of manualNodes) {
    addMemberOption({ value: manualMemberValue(node.name), label: node.name, meta: node.type });
  }

  // Disabled subscriptions stay listed: their picked nodes stay members in the
  // stored config (the generated config omits the provider while disabled), and
  // the option names both the subscription and its disabled state.
  for (const sub of subscriptions) {
    if (usedSubIds.has(sub.id)) continue;
    const name = sub.name || sub.id;
    const metaBase = sub.enabled === false ? `${name} · ${t('proxy.subDisabled')}` : name;
    for (const node of nodesBySubscription.get(sub.id) ?? []) {
      addMemberOption({
        value: subscriptionMemberValue(sub.id, node.name),
        label: node.name,
        meta: hasWholeSub ? `${metaBase} · ${t('proxy.proxyGroupMixedSubError')}` : metaBase,
        disabled: hasWholeSub,
      });
    }
  }

  const selectedMembers = [
    ...(group.proxies ?? []).map((name) => {
      const upper = name.toUpperCase();
      if (upper === 'PROXY') return PROXY_MEMBER_VALUE;
      if (upper === 'DIRECT') return DIRECT_MEMBER_VALUE;
      if (upper === 'REJECT') return REJECT_MEMBER_VALUE;
      if (groupByKey.has(name.toLowerCase())) return groupMemberValue(groupByKey.get(name.toLowerCase())!.name);
      return manualMemberValue(name);
    }),
    ...(group.use ?? []).map((id) => subAllMemberValue(id)),
    ...Object.entries(group.subscriptionNodes ?? {}).flatMap(([subscriptionId, names]) => (
      names.map((name) => subscriptionMemberValue(subscriptionId, name))
    )),
  ];

  // A stored pick whose catalogue row is absent (node renamed/removed, or the
  // subscription not downloaded into the core cache yet) still gets its own
  // row, so the chip never falls back to the raw encoded key.
  for (const value of selectedMembers) {
    if (memberOptions.some((item) => item.value === value)) continue;
    const parsed = parseSubscriptionMemberValue(value);
    if (parsed) {
      const sub = subscriptions.find((item) => item.id === parsed.subscriptionId);
      memberOptions.push({
        value,
        label: parsed.name,
        meta: `${sub?.name || parsed.subscriptionId} · ${t('proxy.proxyGroupNodeUnavailable')}`,
      });
    } else if (value === PROXY_MEMBER_VALUE) {
      memberOptions.push({ value, label: t('proxy.mainGroupTitle'), meta: 'PROXY' });
    } else if (value === DIRECT_MEMBER_VALUE) {
      memberOptions.push({ value, label: t('proxy.routingDirect') });
    } else if (value === REJECT_MEMBER_VALUE) {
      memberOptions.push({ value, label: t('proxy.proxyGroupMemberReject') });
    } else if (value.startsWith(GROUP_MEMBER_PREFIX)) {
      memberOptions.push({
        value,
        label: value.slice(GROUP_MEMBER_PREFIX.length),
        meta: `${t('proxy.proxyGroupMemberGroup')} · ${t('proxy.proxyGroupNodeUnavailable')}`,
      });
    } else if (value.startsWith(SUB_ALL_MEMBER_PREFIX)) {
      memberOptions.push({
        value,
        label: value.slice(SUB_ALL_MEMBER_PREFIX.length),
        meta: t('proxy.proxyGroupNodeUnavailable'),
      });
    } else if (value.startsWith(MANUAL_MEMBER_PREFIX)) {
      memberOptions.push({
        value,
        label: value.slice(MANUAL_MEMBER_PREFIX.length),
        meta: t('proxy.proxyGroupNodeUnavailable'),
      });
    }
  }

  const applyMembers = (values: string[]) => {
    const proxies: string[] = [];
    const use: string[] = [];
    const seenUse = new Set<string>();
    const picksBySubscription = new Map<string, string[]>();
    for (const value of values) {
      if (value === PROXY_MEMBER_VALUE) {
        proxies.push('PROXY');
        continue;
      }
      if (value === DIRECT_MEMBER_VALUE) {
        proxies.push('DIRECT');
        continue;
      }
      if (value === REJECT_MEMBER_VALUE) {
        proxies.push('REJECT');
        continue;
      }
      if (value.startsWith(GROUP_MEMBER_PREFIX)) {
        proxies.push(value.slice(GROUP_MEMBER_PREFIX.length));
        continue;
      }
      if (value.startsWith(MANUAL_MEMBER_PREFIX)) {
        proxies.push(value.slice(MANUAL_MEMBER_PREFIX.length));
        continue;
      }
      if (value.startsWith(SUB_ALL_MEMBER_PREFIX)) {
        const id = value.slice(SUB_ALL_MEMBER_PREFIX.length);
        if (!seenUse.has(id)) {
          seenUse.add(id);
          use.push(id);
        }
        continue;
      }
      const parsed = parseSubscriptionMemberValue(value);
      if (!parsed) continue;
      const names = picksBySubscription.get(parsed.subscriptionId) ?? [];
      names.push(parsed.name);
      picksBySubscription.set(parsed.subscriptionId, names);
    }
    // Switching a subscription to whole-subscription `use` supersedes its
    // individual node picks so the two never conflict.
    for (const id of use) picksBySubscription.delete(id);
    const nextPatch: Partial<MihomoProxyGroupConfig> = {
      proxies,
      use: use.length > 0 ? use : undefined,
      subscriptionNodes: Object.fromEntries(picksBySubscription),
    };
    if (use.length === 0) {
      nextPatch.filter = undefined;
      nextPatch.excludeFilter = undefined;
    }
    onUpdate(index, nextPatch);
  };

  return (
    <div className="mihomo-group-card">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <button
          type="button"
          id={`mihomo-group-summary-${index}`}
          className="mihomo-group-summary"
          style={{ flex: '1 1 auto', width: 'auto', minWidth: 0 }}
          aria-expanded={expanded}
          aria-controls={`mihomo-group-content-${index}`}
          onClick={onToggle}
        >
          {expanded ? <ChevronDown size={ICON_SIZE['sm']} /> : <ChevronRight size={ICON_SIZE['sm']} />}
          <span className="mihomo-group-number">#{index + 1}</span>
          <strong className="mihomo-group-summary-name">{group.name}</strong>
          <span className="mihomo-group-summary-meta">{t(groupTypeLabelKey(group.type))} · {t('proxy.proxyGroupMembers')} {selectedMembers.length}</span>
          {!expanded && (isEmpty || hasMixedSub || isInactiveRuntime) && <span className="mihomo-group-summary-warning" style={{ color: isEmpty || hasMixedSub ? 'var(--accent-rose)' : 'var(--accent-amber)' }}>{isEmpty ? t('proxy.proxyGroupEmptyError') : hasMixedSub ? t('proxy.proxyGroupMixedSubError') : t('proxy.proxyGroupDisabledOnlyWarn')}</span>}
        </button>
        {/* One probe button per group, all opening the same endpoint dialog
            scoped to their own group: probing is a read-only check, so it
            stays reachable while the card is collapsed. */}
        <button
          type="button"
          className="btn btn-sm"
          style={{ flexShrink: 0 }}
          title={t('proxy.endpointTestTitle')}
          onClick={onProbe}
        >
          <Activity size={ICON_SIZE['xs']} />
          <span>{t('proxy.endpointTestBtn')}</span>
        </button>
      </div>
      <div id={`mihomo-group-content-${index}`} className="mihomo-group-content" hidden={!expanded}>
      <div className="mihomo-group-card-fields">
        <div className="mihomo-group-name">
          <label style={fieldLabel} htmlFor={`mihomo-group-name-${index}`}>{t('proxy.proxyGroupName')}</label>
          <input
            id={`mihomo-group-name-${index}`}
            className={`input${nameError ? ' is-invalid' : ''}`}
            value={nameDraft}
            spellCheck={false}
            onChange={e => { setNameDraft(e.target.value); if (nameError) setNameError(null); }}
            onBlur={commitName}
            onKeyDown={e => { if (e.key === 'Enter') commitName(); }}
          />
          {nameError && (
            <div className="mihomo-group-error">{nameError}</div>
          )}
        </div>
        <div className="mihomo-group-field">
          <label style={fieldLabel}>{t('proxy.groupTypeLabel')}</label>
          <SegGroup
            wrap
            value={group.type}
            onChange={v => onUpdate(index, { type: v as MihomoGroupType })}
            options={[
              { value: 'select', label: t('proxy.groupSelect') },
              { value: 'url-test', label: t('proxy.groupUrlTest') },
              { value: 'fallback', label: t('proxy.groupFallback') },
              { value: 'load-balance', label: t('proxy.groupLoadBalance') },
            ]}
          />
        </div>
        <button
          className="btn btn-sm mihomo-group-delete"
          onClick={() => onRemove(index)}
          aria-label={t('common.delete')}
          title={t('common.delete')}
        >
          <Trash2 size={ICON_SIZE['sm']} />
        </button>
      </div>
      {group.type === 'load-balance' && (
        <div>
          <label style={fieldLabel}>{t('proxy.groupStrategyLabel')}</label>
          <SegGroup
            size="sm"
            value={group.strategy ?? 'consistent-hashing'}
            onChange={v => onUpdate(index, { strategy: v as MihomoLoadBalanceStrategy })}
            options={[
              { value: 'consistent-hashing', label: t('proxy.groupStrategyHash') },
              { value: 'round-robin', label: t('proxy.groupStrategyRoundRobin') },
            ]}
          />
        </div>
      )}
      <div>
        <label style={fieldLabel}>{t('proxy.proxyGroupMembers')}</label>
        <Combobox
          multiple
          ariaLabel={t('proxy.proxyGroupMembers')}
          value={selectedMembers}
          onChange={applyMembers}
          options={memberOptions}
          invalid={isEmpty || hasMixedSub}
          placeholder={t('proxy.proxyGroupMembersPlaceholder')}
        />
        {isEmpty && (
          <div style={{ marginTop: 4, fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>
            {t('proxy.proxyGroupEmptyError')}
          </div>
        )}
        {!isEmpty && hasMixedSub && (
          <div style={{ marginTop: 4, fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>
            {t('proxy.proxyGroupMixedSubError')}
          </div>
        )}
        {!isEmpty && !hasMixedSub && isInactiveRuntime && (
          <div style={{ marginTop: 4, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
            {t('proxy.proxyGroupDisabledOnlyWarn')}
          </div>
        )}
      </div>
      {hasWholeSub && (
        <div className="mihomo-group-filters">
          <div>
            <label style={fieldLabel}>{t('proxy.proxyGroupFilterLabel')}</label>
            <input
              className="input"
              spellCheck={false}
              value={group.filter ?? ''}
              placeholder="HK|Hong Kong"
              onChange={e => onUpdate(index, { filter: e.target.value || undefined })}
            />
          </div>
          <div>
            <label style={fieldLabel}>{t('proxy.proxyGroupExcludeFilterLabel')}</label>
            <input
              className="input"
              spellCheck={false}
              value={group.excludeFilter ?? ''}
              placeholder="Expire|Traffic"
              onChange={e => onUpdate(index, { excludeFilter: e.target.value || undefined })}
            />
          </div>
        </div>
      )}
      </div>
    </div>
  );
};

export const GroupsTab: React.FC = () => {
  const [mainExpanded, setMainExpanded] = React.useState(true);
  const [collapsedGroups, setCollapsedGroups] = React.useState<Set<string>>(() => new Set());
  const [currentGroup, setCurrentGroup] = React.useState<string | null>(null);
  const {
    t, mihomo, mainGroup, groupValidation, changeMainGroupType, clientGroupReaches,
    subscriptionNodes, patchMihomo, saveBar,
    addProxyGroup, updateProxyGroup, removeProxyGroup, proxyGroupNameError,
    openEndpointTest,
  } = useMihomoPanel();
  const allGroups = mihomo.groups ?? [];
  const pendingGroupIndex = React.useRef<number | null>(null);
  React.useEffect(() => {
    const index = pendingGroupIndex.current;
    if (index === null || index >= allGroups.length) return;
    pendingGroupIndex.current = null;
    setCurrentGroup(allGroups[index].name);
    const input = document.getElementById(`mihomo-group-name-${index}`);
    input?.closest('.mihomo-group-card')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    input?.focus({ preventScroll: true });
  }, [allGroups.length]);
  const mainGroupType: MihomoGroupType = mihomo.groupType ?? 'select';
  const mainGroupGroups = mihomo.mainGroupGroups ?? [];
  const groupLimitReached = allGroups.length >= MIHOMO_GROUPS_MAX;
  const updateCurrentGroup = (container: HTMLDivElement) => {
    if (allGroups.length > 0 && container.scrollHeight > container.clientHeight && container.scrollHeight - container.clientHeight - container.scrollTop <= 2) {
      setCurrentGroup(allGroups[allGroups.length - 1].name);
      return;
    }
    const boundary = container.getBoundingClientRect().top + 24;
    let current: string | null = null;
    for (let index = 0; index < allGroups.length; index++) {
      const summary = document.getElementById(`mihomo-group-summary-${index}`);
      if (summary && summary.getBoundingClientRect().top <= boundary) current = allGroups[index].name;
    }
    setCurrentGroup(current);
  };
  const showGroup = (index: number | null) => {
    setCurrentGroup(index === null ? null : allGroups[index].name);
    if (index === null) setMainExpanded(true);
    else setCollapsedGroups(current => {
      const next = new Set(current);
      next.delete(allGroups[index].name);
      return next;
    });
    requestAnimationFrame(() => {
      const target = document.getElementById(index === null ? 'mihomo-main-group-summary' : `mihomo-group-summary-${index}`);
      target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      target?.focus({ preventScroll: true });
    });
  };

  const mainGroupGroupOptions: ComboboxOption[] = allGroups.map((item) => {
    const compatible = canNestGroup(mainGroupType, item.type);
    const wouldCycle = clientGroupReaches(
      item.name.toLowerCase(),
      mainGroup.toLowerCase(),
      mainGroup,
      mainGroupGroups,
      allGroups,
    );
    const reason = !compatible
      ? t('proxy.proxyGroupAutoSelectOnly')
      : wouldCycle
        ? t('proxy.proxyGroupCycleOption')
        : '';
    return {
      value: item.name,
      label: item.name,
      meta: reason ? `${item.type} · ${reason}` : item.type,
      disabled: !compatible || wouldCycle,
    };
  });

  const saveWarning = groupValidation.cyclePath
    ? t('proxy.proxyGroupCycleError', { path: groupValidation.cyclePath.join(' → ') })
    : groupValidation.emptyGroupNames.size > 0
      ? t('proxy.proxyGroupEmptyError')
      : groupValidation.mixedSubGroupNames.size > 0
        ? t('proxy.proxyGroupMixedSubError')
        : undefined;

  return (
    <>
      <div className="pane-section mihomo-groups-pane">
        <nav className="mihomo-group-nav" aria-label={t('proxy.proxyGroupsTitle')}>
          <div className="mihomo-group-links">
            <button type="button" className="btn btn-sm" aria-current={currentGroup === null ? 'location' : undefined} onClick={() => showGroup(null)}>{t('proxy.mainGroupTitle')}</button>
            {allGroups.map((group, index) => (
              <button type="button" className="btn btn-sm" key={group.name} aria-current={currentGroup === group.name ? 'location' : undefined} onClick={() => showGroup(index)}>{group.name}</button>
            ))}
          </div>
          <div className="mihomo-group-add">
            <button type="button" className="btn btn-sm" onClick={() => { pendingGroupIndex.current = allGroups.length; addProxyGroup(); }} disabled={groupLimitReached}>
              <Plus size={ICON_SIZE['sm']} />
              <span>{t('proxy.proxyGroupAdd')}</span>
            </button>
          </div>
        </nav>
        <div className="pane-section-scroll" onScroll={event => updateCurrentGroup(event.currentTarget)}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {/* The main group owns the final MATCH route (by default) and the
                symbolic PROXY target. Its type and nested groups apply on the
                next core start; the shared probe URL and timing live in General. */}
            <div className="sub-card mihomo-settings-card mihomo-main-group">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                <button id="mihomo-main-group-summary" type="button" className="mihomo-group-summary" style={{ ...sectionTitle, flex: '1 1 auto', width: 'auto', minWidth: 0 }} aria-expanded={mainExpanded} aria-controls="mihomo-main-group-content" onClick={() => setMainExpanded(value => !value)}>
                  {mainExpanded ? <ChevronDown size={ICON_SIZE['sm']} /> : <ChevronRight size={ICON_SIZE['sm']} />}
                  <Network size={ICON_SIZE['sm']} />
                  <span>{t('proxy.mainGroupTitle')}</span>
                  <span className="mihomo-group-summary-meta">{t(groupTypeLabelKey(mainGroupType))}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ flexShrink: 0 }}
                  title={t('proxy.endpointTestTitle')}
                  onClick={() => openEndpointTest(mainGroup)}
                >
                  <Activity size={ICON_SIZE['xs']} />
                  <span>{t('proxy.endpointTestBtn')}</span>
                </button>
              </div>
              <div id="mihomo-main-group-content" className="mihomo-group-content" hidden={!mainExpanded}>
              <div className="mihomo-setting-hint">{t('proxy.mainGroupHint')}</div>
              <div className="mihomo-setting-block">
                <label style={fieldLabel}>{t('proxy.groupTypeLabel')}</label>
                <SegGroup
                  wrap
                  value={mainGroupType}
                  onChange={v => changeMainGroupType(v as MihomoGroupType)}
                  options={[
                    { value: 'select', label: t('proxy.groupSelect') },
                    { value: 'url-test', label: t('proxy.groupUrlTest') },
                    { value: 'fallback', label: t('proxy.groupFallback') },
                    { value: 'load-balance', label: t('proxy.groupLoadBalance') },
                  ]}
                />
                <div className="mihomo-setting-hint">{t('proxy.groupHint')}</div>
              </div>
              {mainGroupType === 'load-balance' && (
                <div className="mihomo-setting-block">
                  <label style={fieldLabel}>{t('proxy.groupStrategyLabel')}</label>
                  <SegGroup
                    size="sm"
                    value={mihomo.groupStrategy ?? 'consistent-hashing'}
                    onChange={v => patchMihomo({ groupStrategy: v as MihomoLoadBalanceStrategy })}
                    options={[
                      { value: 'consistent-hashing', label: t('proxy.groupStrategyHash') },
                      { value: 'round-robin', label: t('proxy.groupStrategyRoundRobin') },
                    ]}
                  />
                </div>
              )}
              {allGroups.length > 0 && (
                <div className="mihomo-setting-block">
                  <label style={fieldLabel}>{t('proxy.mainGroupGroupsLabel')}</label>
                  <Combobox
                    multiple
                    ariaLabel={t('proxy.mainGroupGroupsLabel')}
                    value={mainGroupGroups}
                    onChange={values => patchMihomo({ mainGroupGroups: values })}
                    options={mainGroupGroupOptions}
                    placeholder={t('proxy.mainGroupGroupsPlaceholder')}
                  />
                  <div className="mihomo-setting-hint">{t('proxy.mainGroupGroupsHint')}</div>
                </div>
              )}
              </div>
            </div>

            {/* Custom proxy groups: each picks built-ins, nested groups, whole
                subscriptions (with optional regex filters), manual nodes, and
                individual subscription nodes; rules and MATCH may target any. */}
            <div className="sub-card mihomo-settings-card" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                <div style={sectionTitle}>
                  <Network size={ICON_SIZE['sm']} />
                  <span>{t('proxy.proxyGroupsTitle')}</span>
                </div>
              </div>
              <div className="mihomo-setting-hint">{t('proxy.proxyGroupsHint')}</div>
              {groupValidation.cyclePath && (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>
                  {t('proxy.proxyGroupCycleError', { path: groupValidation.cyclePath.join(' → ') })}
                </div>
              )}
              {groupLimitReached && (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>{t('proxy.proxyGroupLimit', { max: MIHOMO_GROUPS_MAX })}</div>
              )}
              {allGroups.length === 0 ? (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.proxyGroupEmpty')}</div>
              ) : (
                allGroups.map((group, index) => (
                  <ProxyGroupCard
                    key={group.name}
                    group={group}
                    index={index}
                    mainGroup={mainGroup}
                    mainGroupGroups={mainGroupGroups}
                    allGroups={allGroups}
                    subscriptions={mihomo.subscriptions ?? []}
                    manualNodes={mihomo.manualNodes ?? []}
                    subscriptionNodes={subscriptionNodes}
                    isEmpty={groupValidation.emptyGroupNames.has(group.name)}
                    hasMixedSub={groupValidation.mixedSubGroupNames.has(group.name)}
                    isInactiveRuntime={groupValidation.inactiveRuntimeGroupNames.has(group.name)}
                    expanded={!collapsedGroups.has(group.name)}
                    onToggle={() => setCollapsedGroups(current => {
                      const next = new Set(current);
                      if (next.has(group.name)) next.delete(group.name);
                      else next.add(group.name);
                      return next;
                    })}
                    reaches={clientGroupReaches}
                    validateName={proxyGroupNameError}
                    onUpdate={(updatedIndex, patch) => {
                      if (patch.name && currentGroup === group.name) setCurrentGroup(patch.name);
                      updateProxyGroup(updatedIndex, patch);
                    }}
                    onRemove={removedIndex => {
                      if (currentGroup === group.name) setCurrentGroup(null);
                      setCollapsedGroups(current => {
                        const next = new Set(current);
                        next.delete(group.name);
                        return next;
                      });
                      removeProxyGroup(removedIndex);
                    }}
                    onProbe={() => openEndpointTest(group.name)}
                  />
                ))
              )}
            </div>
          </div>
        </div>
        {saveBar('proxy.saveHintCore', {
          disableSave: groupValidation.hasBlockingGroupErrors,
          warningText: saveWarning,
        })}
      </div>
    </>
  );
};
