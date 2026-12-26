import React from 'react';
import { Sparkles } from 'lucide-react';
import { AgentRowsTable } from '../../AgentRowsTable';
import { useI18n } from '../../../i18n/I18nContext';
import { registerClientUiAdapter } from './registry';
import type {
  ClientActionContext,
  ClientDetailExtrasProps,
  ClientRestoreContext,
  ClientSetupPayloadPatch,
  ClientRestorePatch,
} from './types';
import { ICON_SIZE } from '../../../lib/icon-size';

function makeRoleTableExtras(rowHintKey: string, metaHintKey: string): React.FC<ClientDetailExtrasProps> {
  return ({
    slots,
    gatewayOptions,
    agentDrafts,
    onAgentDraft,
    onAgentDraftsClear,
    linksOn,
    onLinksToggle,
    openSmartAssign,
    loading,
  }) => {
    const { t } = useI18n();
    return (
      <>
        <AgentRowsTable
          rows={slots.filter((s) => s.key !== 'main').map((s) => ({ name: s.key, current: s.value }))}
          emptyText={t('clients.rowsEmpty')}
          headerAction={
            <button
              type="button"
              className="btn btn-xs"
              style={{ flexShrink: 0 }}
              onClick={openSmartAssign}
              disabled={loading}
              title={t('clients.smartBtn')}
            >
              <Sparkles size={ICON_SIZE['xs']} />
              <span>{t('clients.smartBtn')}</span>
            </button>
          }
          gatewayOptions={gatewayOptions}
          drafts={agentDrafts}
          onDraft={onAgentDraft}
          onClear={onAgentDraftsClear}
          hint={t(rowHintKey)}
          label={t('clients.rowsLabel')}
          on={linksOn}
          onToggle={onLinksToggle}
          linkedCount={Object.values(agentDrafts).filter(Boolean).length}
        />
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', marginTop: '8px' }}>
          {t(metaHintKey)}
        </div>
      </>
    );
  };
}

/** pi/omp payload: main stays a plain model pick; the role-link table's drafts
 *  become manual refs (agentModels). Native pins echoed verbatim are never
 *  re-sent. Switch OFF omits the role payload (existing overrides survive). */
function roleTableSetupPayload(ctx: ClientActionContext): ClientSetupPayloadPatch {
  const models = { main: ctx.drafts.models.main || 'auto' };
  if (ctx.drafts.linksOn === false) return { models };
  const manual: Record<string, string> = {};
  for (const [role, raw] of Object.entries(ctx.drafts.agentDrafts)) {
    const v = (raw || '').trim();
    if (!v || v === 'auto') continue;
    if (!ctx.gatewayModelIds.has(v)) continue;
    manual[role] = v;
  }
  return { models, agentModels: manual };
}

/** Restore the role drafts + table toggle from the last committed memory. */
function roleTableRestore(ctx: ClientRestoreContext): ClientRestorePatch {
  const memAgent = ctx.memory?.agentModels || {};
  const drafts: Record<string, string> = {};
  for (const s of ctx.slots) {
    if (s.key === 'main') continue;
    drafts[s.key] = memAgent[s.key] || '';
  }
  return {
    agentDrafts: drafts,
    linksOn: ctx.memory?.linksOn ?? Object.keys(memAgent).length > 0,
  };
}

export function registerRoleTableClient(id: string, rowHintKey: string, metaHintKey: string): void {
  registerClientUiAdapter({
    id,
    supportsModelList: true,
    roleTable: true,
    agentBindings: true,
    modelListHintKey: metaHintKey,
    DetailExtras: makeRoleTableExtras(rowHintKey, metaHintKey),
    buildSetupPayload: roleTableSetupPayload,
    restoreDraft: roleTableRestore,
  });
}
