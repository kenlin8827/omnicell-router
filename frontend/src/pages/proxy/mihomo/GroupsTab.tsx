import React from 'react';
import { Network, Plus, Trash2 } from 'lucide-react';
import { Combobox, type ComboboxOption } from '../../../components/Combobox';
import { SegGroup } from '../../../components/SegGroup';
import { MIHOMO_GROUPS_MAX } from '../../../lib/defaults';
import type { MihomoGroupType, MihomoManualNode, MihomoProxyGroupConfig, MihomoSubscription, MihomoSubscriptionNodes } from '../../../lib/api';
import { useI18n } from '../../../i18n/I18nContext';
import { fieldLabel, sectionTitle } from './shared';
import { useMihomoPanel } from './context';

const DIRECT_MEMBER_VALUE = 'direct:DIRECT';
const MANUAL_MEMBER_PREFIX = 'manual:';
const SUBSCRIPTION_MEMBER_PREFIX = 'sub:';

const manualMemberValue = (name: string): string => `${MANUAL_MEMBER_PREFIX}${name}`;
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
  subscriptions: MihomoSubscription[];
  manualNodes: MihomoManualNode[];
  subscriptionNodes: MihomoSubscriptionNodes[];
  validateName: (name: string, index: number) => 'invalid' | 'reserved' | null;
  onUpdate: (index: number, patch: Partial<MihomoProxyGroupConfig>) => void;
  onRemove: (index: number) => void;
}> = ({ group, index, subscriptions, manualNodes, subscriptionNodes, validateName, onUpdate, onRemove }) => {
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
  const nodesBySubscription = new Map(subscriptionNodes.map((entry) => [entry.id, entry.nodes]));
  const memberOptions: ComboboxOption[] = [];
  const addMemberOption = (option: ComboboxOption) => {
    if (memberOptions.some((item) => item.value === option.value)) return;
    memberOptions.push(option);
  };
  if (group.type === 'select') {
    addMemberOption({ value: DIRECT_MEMBER_VALUE, label: t('proxy.routingDirect') });
  }
  for (const node of manualNodes) {
    addMemberOption({ value: manualMemberValue(node.name), label: node.name, meta: node.type });
  }
  // Disabled subscriptions stay listed: their picked nodes stay members in the
  // stored config (the generated config omits the provider while disabled), and
  // the option names both the subscription and its disabled state.
  for (const sub of subscriptions) {
    const name = sub.name || sub.id;
    const meta = sub.enabled === false ? `${name} · ${t('proxy.subDisabled')}` : name;
    for (const node of nodesBySubscription.get(sub.id) ?? []) {
      addMemberOption({ value: subscriptionMemberValue(sub.id, node.name), label: node.name, meta });
    }
  }
  const selectedMembers = [
    ...(group.proxies ?? []).map((name) => (
      name.toUpperCase() === 'DIRECT' ? DIRECT_MEMBER_VALUE : manualMemberValue(name)
    )),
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
    } else if (value === DIRECT_MEMBER_VALUE) {
      memberOptions.push({ value, label: t('proxy.routingDirect') });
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
    const picksBySubscription = new Map<string, string[]>();
    for (const value of values) {
      if (value === DIRECT_MEMBER_VALUE) {
        proxies.push('DIRECT');
        continue;
      }
      if (value.startsWith(MANUAL_MEMBER_PREFIX)) {
        proxies.push(value.slice(MANUAL_MEMBER_PREFIX.length));
        continue;
      }
      const parsed = parseSubscriptionMemberValue(value);
      if (!parsed) continue;
      const names = picksBySubscription.get(parsed.subscriptionId) ?? [];
      names.push(parsed.name);
      picksBySubscription.set(parsed.subscriptionId, names);
    }
    onUpdate(index, { proxies, subscriptionNodes: Object.fromEntries(picksBySubscription) });
  };
  return (
    <div style={{ border: '1px solid var(--card-border)', borderRadius: 8, padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
      {/* One grid for labels and controls: the name field, the type switch and
          the remove button share a control row, so the type SegGroup stays
          level with the name input instead of hanging off its taller field. */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr) auto', alignItems: 'center', columnGap: 8, rowGap: 4 }}>
        <label style={{ ...fieldLabel, marginBottom: 0 }}>{t('proxy.proxyGroupName')}</label>
        <label style={{ ...fieldLabel, marginBottom: 0 }}>{t('proxy.groupTypeLabel')}</label>
        <span aria-hidden />
        <input
          className={`input${nameError ? ' is-invalid' : ''}`}
          value={nameDraft}
          spellCheck={false}
          onChange={e => { setNameDraft(e.target.value); if (nameError) setNameError(null); }}
          onBlur={commitName}
          onKeyDown={e => { if (e.key === 'Enter') commitName(); }}
        />
        <SegGroup
          value={group.type}
          onChange={v => onUpdate(index, { type: v as MihomoGroupType })}
          options={[
            { value: 'select', label: t('proxy.groupSelect') },
            { value: 'url-test', label: t('proxy.groupUrlTest') },
            { value: 'fallback', label: t('proxy.groupFallback') },
          ]}
        />
        <button
          className="btn btn-sm"
          onClick={() => onRemove(index)}
          aria-label={t('common.delete')}
          title={t('common.delete')}
        >
          <Trash2 size={13} />
        </button>
        {nameError && (
          <div style={{ gridColumn: '1 / -1', fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>{nameError}</div>
        )}
      </div>
      <div>
        <label style={fieldLabel}>{t('proxy.proxyGroupMembers')}</label>
        <Combobox
          multiple
          value={selectedMembers}
          onChange={applyMembers}
          options={memberOptions}
          placeholder={t('proxy.proxyGroupMembersPlaceholder')}
        />
      </div>
    </div>
  );
};

export const GroupsTab: React.FC = () => {
  const {
    t, mihomo, subscriptionNodes, patchMihomo, saveBar,
    addProxyGroup, updateProxyGroup, removeProxyGroup, proxyGroupNameError,
  } = useMihomoPanel();
  const groupLimitReached = (mihomo.groups ?? []).length >= MIHOMO_GROUPS_MAX;

  return (
    <>
      <div className="pane-section">
        <div className="pane-section-scroll">
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {/* The main group owns the final MATCH route and the symbolic PROXY
                target. Its type is applied by the generated config on the next
                core start; the shared probe URL and timing live in General. */}
            <div className="sub-card mihomo-settings-card">
              <div style={sectionTitle}>
                <Network size={14} />
                <span>{t('proxy.mainGroupTitle')}</span>
              </div>
              <div className="mihomo-setting-hint">{t('proxy.mainGroupHint')}</div>
              <div className="mihomo-setting-block">
                <label style={fieldLabel}>{t('proxy.groupTypeLabel')}</label>
                <SegGroup
                  value={mihomo.groupType ?? 'select'}
                  onChange={v => patchMihomo({ groupType: v as MihomoGroupType })}
                  options={[
                    { value: 'select', label: t('proxy.groupSelect') },
                    { value: 'url-test', label: t('proxy.groupUrlTest') },
                    { value: 'fallback', label: t('proxy.groupFallback') },
                  ]}
                />
                <div className="mihomo-setting-hint">{t('proxy.groupHint')}</div>
              </div>
            </div>

            {/* Custom proxy groups: each picks individual manual and
                subscription nodes; outbound rules may target any of them. */}
            <div className="sub-card mihomo-settings-card" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                <div style={sectionTitle}>
                  <Network size={14} />
                  <span>{t('proxy.proxyGroupsTitle')}</span>
                </div>
                <button className="btn btn-sm" onClick={addProxyGroup} disabled={groupLimitReached}>
                  <Plus size={13} />
                  <span>{t('proxy.proxyGroupAdd')}</span>
                </button>
              </div>
              <div className="mihomo-setting-hint">{t('proxy.proxyGroupsHint')}</div>
              {groupLimitReached && (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>{t('proxy.proxyGroupLimit', { max: MIHOMO_GROUPS_MAX })}</div>
              )}
              {(mihomo.groups ?? []).length === 0 ? (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.proxyGroupEmpty')}</div>
              ) : (
                (mihomo.groups ?? []).map((group, index) => (
                  <ProxyGroupCard
                    key={index}
                    group={group}
                    index={index}
                    subscriptions={mihomo.subscriptions ?? []}
                    manualNodes={mihomo.manualNodes ?? []}
                    subscriptionNodes={subscriptionNodes}
                    validateName={proxyGroupNameError}
                    onUpdate={updateProxyGroup}
                    onRemove={removeProxyGroup}
                  />
                ))
              )}
            </div>
          </div>
        </div>
        {saveBar('proxy.saveHintCore')}
      </div>
    </>
  );
};
