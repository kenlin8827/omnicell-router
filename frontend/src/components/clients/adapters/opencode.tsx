import React, { useEffect, useSyncExternalStore } from 'react';
import { Sparkles } from 'lucide-react';
import { AgentRowsTable } from '../../AgentRowsTable';
import { useI18n } from '../../../i18n/I18nContext';
import { api, type OpenCodeAgentView } from '../../../lib/api';
import { registerClientUiAdapter } from './registry';
import type {
  ClientDetailExtrasProps,
  ClientRestoreContext,
  ClientRestorePatch,
  ClientActionContext,
  ClientSetupPayloadPatch,
} from './types';
import { ICON_SIZE } from '../../../lib/icon-size';

// ---------------------------------------------------------------------------
// OpenCode agent inventory: lazy, detail-scoped, shared by the table, the
// setup payload builder, smart assign and Reset. `agents === null` means the
// inventory has not loaded (never a stale empty list): the setup payload is
// omitted until it does, so an unloaded inventory can never sweep bindings.
// ---------------------------------------------------------------------------
interface OpencodeAgentsSnapshot {
  agents: OpenCodeAgentView[] | null;
  error: boolean;
  loading: boolean;
}

let snapshot: OpencodeAgentsSnapshot = { agents: null, error: false, loading: false };
let inflight: Promise<void> | null = null;
let generation = 0;
const listeners = new Set<() => void>();

function publish(next: OpencodeAgentsSnapshot): void {
  snapshot = next;
  for (const l of listeners) l();
}
function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
function getSnapshot(): OpencodeAgentsSnapshot {
  return snapshot;
}

function ensureOpencodeAgents(): void {
  if (snapshot.agents !== null || snapshot.error || inflight) return;
  const gen = generation;
  inflight = api.listOpencodeAgents()
    .then((agents) => {
      if (gen !== generation) return;
      inflight = null;
      publish({ agents, error: false, loading: false });
    })
    .catch(() => {
      if (gen !== generation) return;
      inflight = null;
      // `agents` stays null — a failed fetch must never look like "no agents".
      publish({ agents: null, error: true, loading: false });
    });
  publish({ ...snapshot, loading: true });
}

function retryOpencodeAgents(): void {
  if (inflight) return;
  publish({ ...snapshot, error: false });
  ensureOpencodeAgents();
}

function resetOpencodeAgents(): void {
  generation += 1;
  inflight = null;
  publish({ agents: null, error: false, loading: false });
}

const OpencodeAgentsSection: React.FC<ClientDetailExtrasProps> = ({
  gatewayOptions,
  agentDrafts,
  onAgentDraft,
  onAgentDraftsClear,
  onAgentDraftsSeed,
  linksOn,
  onLinksToggle,
  openSmartAssign,
  loading,
}) => {
  const { t } = useI18n();
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (linksOn === false) return;
    ensureOpencodeAgents();
  }, [linksOn, snap.agents, snap.error]);

  useEffect(() => {
    if (!snap.agents) return;
    const drafts: Record<string, string> = {};
    for (const a of snap.agents) drafts[a.name] = a.model || '';
    onAgentDraftsSeed(drafts);
  }, [snap.agents, onAgentDraftsSeed]);

  return (
    <div style={{ borderTop: '1px solid var(--divider)', paddingTop: '12px' }}>
      <AgentRowsTable
        rows={(snap.agents || []).map((a) => ({
          name: a.name,
          mode: a.mode,
          current: a.model || a.effective,
        }))}
        loading={snap.agents === null}
        error={snap.error}
        onRetry={retryOpencodeAgents}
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
        hint={t('clients.rowsHint')}
        label={t('clients.rowsLabel')}
        on={linksOn}
        onToggle={onLinksToggle}
        linkedCount={Object.values(agentDrafts).filter(Boolean).length}
        showSort
      />
    </div>
  );
};

function opencodeSetupPayload(ctx: ClientActionContext): ClientSetupPayloadPatch | undefined {
  // Inventory not loaded (or links switched off): never touch the agent node.
  if (!snapshot.agents || ctx.drafts.linksOn === false) return undefined;
  const manual: Record<string, string> = {};
  for (const [agent, raw] of Object.entries(ctx.drafts.agentDrafts)) {
    const v = (raw || '').trim();
    if (!v || v === 'auto') continue;
    if (!ctx.gatewayModelIds.has(v)) continue;
    manual[agent] = v;
  }
  return { agentModels: manual };
}

function opencodeSmartAssignTargets(ctx: ClientActionContext) {
  return (snapshot.agents || []).map((a) => ({
    key: a.name,
    label: a.name,
    // The agent's own description (frontmatter / live roster) gives the
    // decider context; mode is the fallback. Never synthesized.
    role: a.description || a.mode,
    current: ctx.drafts.agentDrafts[a.name],
  }));
}

function opencodeRestoreDraft(ctx: ClientRestoreContext): ClientRestorePatch {
  const memAgent = ctx.memory?.agentModels || {};
  const drafts: Record<string, string> = {};
  for (const a of snapshot.agents || []) drafts[a.name] = memAgent[a.name] || '';
  return {
    agentDrafts: drafts,
    linksOn: ctx.memory?.linksOn ?? Object.keys(memAgent).length > 0,
  };
}

registerClientUiAdapter({
  id: 'opencode',
  supportsModelList: true,
  agentBindings: true,
  agentInventory: true,
  DetailExtras: OpencodeAgentsSection,
  buildSetupPayload: opencodeSetupPayload,
  smartAssignTargets: opencodeSmartAssignTargets,
  restoreDraft: opencodeRestoreDraft,
  afterAction: () => {
    // Drop the cached inventory + draft after an apply so the lazy load
    // refetches and the link table re-seeds from the committed config.
    resetOpencodeAgents();
  },
});
