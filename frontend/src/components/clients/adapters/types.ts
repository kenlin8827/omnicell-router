import type React from 'react';
import type { ClientStatus, ClientProfileMemoryEntry } from '../../../lib/api';
import type { ComboboxOption } from '../../Combobox';
import type { SmartAssignTarget } from '../../SmartAssignDialog';

export type ClientTranslateFn = (key: string, params?: Record<string, string | number>) => string;
export type ClientActionName = 'setup' | 'teardown';
export type ClientSlotView = ClientStatus['modelSlots'][number];

/** Live form drafts a toggle action is built from. */
export interface ClientActionDrafts {
  models: Record<string, string>;
  agentDrafts: Record<string, string>;
  linksOn: boolean | undefined;
  extras: string[];
  virtuals: string[] | undefined;
  mode: 'default' | 'custom' | 'follow';
  contextWindow: string | undefined;
  apiKeyId: string | undefined;
}

export interface ClientActionContext {
  client: ClientStatus;
  action: ClientActionName;
  product?: string;
  resync?: boolean;
  drafts: ClientActionDrafts;
  slots: ClientSlotView[];
  gatewayModelIds: ReadonlySet<string>;
  t: ClientTranslateFn;
  lang: string;
}

/** Client-specific setup payload fields. Undefined fields fall back to the
 *  generic payload assembled by the page. */
export interface ClientSetupPayloadPatch {
  models?: Record<string, string>;
  agentModels?: Record<string, string>;
}

export interface ClientRestoreContext {
  client: ClientStatus;
  slots: ClientSlotView[];
  memory?: ClientProfileMemoryEntry;
  t: ClientTranslateFn;
}

export interface ClientRestorePatch {
  agentDrafts?: Record<string, string>;
  linksOn?: boolean;
}

export interface ClientAdapterHostApi {
  openModal(node: React.ReactNode): void;
  closeModal(): void;
  watchRoster(
    match: (row: ClientStatus) => boolean,
    opts?: { intervalMs?: number; timeoutMs?: number },
  ): void;
}

export interface ClientAfterActionContext {
  host: ClientAdapterHostApi;
  client: ClientStatus;
  action: ClientActionName;
  product?: string;
  result: { message?: string; secretStoragePending?: boolean };
  resolvedApiKey?: string;
  drafts: ClientActionDrafts;
  t: ClientTranslateFn;
  lang: string;
}

export interface ClientAfterActionResult {
  notice?: string;
  ttlMs?: number;
  /** Optional clipboard affordance rendered beside the notice (e.g. a
   *  chrome:// URL the browser never lets a page navigate to). */
  copy?: { label: string; text: string };
}

/** Props the detail form passes to an adapter-owned extra section (role table,
 *  agent inventory table). */
export interface ClientDetailExtrasProps {
  client: ClientStatus;
  slots: ClientSlotView[];
  gatewayOptions: ComboboxOption[];
  agentDrafts: Record<string, string>;
  onAgentDraft(name: string, value: string): void;
  onAgentDraftsClear(): void;
  onAgentDraftsSeed(drafts: Record<string, string>): void;
  linksOn: boolean | undefined;
  onLinksToggle(on: boolean): void;
  openSmartAssign(): void;
  loading: boolean;
}

/** Props the detail form passes to an adapter-owned slots layout (hermes). */
export interface ClientSlotsSectionProps {
  client: ClientStatus;
  slots: ClientSlotView[];
  slotLabel(slot: ClientSlotView): string;
  renderSlotPicker(slot: ClientSlotView): React.ReactNode;
  openSmartAssign(): void;
  loading: boolean;
}

/**
 * Client Hub UI adapter: the console-side counterpart of a `ClientAdapter`
 * hook. Every client-specific capability and behaviour (model-list editor,
 * role/agent table, hermes matrix layout, post-action reload watch, secret
 * modal, vendor hints) is registered HERE by its owning client module — the
 * Clients page itself carries no client ids or vendor mechanisms.
 */
export interface ClientUiAdapter {
  /** Client id (`ClientStatus.name`) this adapter extends. */
  id: string;
  /** The hook honors `extraModels`/`virtualModels` (shared model-list editor). */
  supportsModelList?: boolean;
  /** Adapter default virtual tier block when a custom-mode setup omits `virtualModels`. */
  virtualModelsDefault?: readonly string[];
  /** Slots beyond `main` are role rows configured through the role-link table. */
  roleTable?: boolean;
  /** Agent/role bindings live in the agent draft (bindSel) and are remembered as `agentModels`. */
  agentBindings?: boolean;
  /** Agent table is backed by the lazy OpenCode agent inventory. */
  agentInventory?: boolean;
  /** Show the context-window picker in the detail form. */
  contextWindow?: boolean;
  /** Show the one-click "auto setup" button that fills slots with their adapter defaults. */
  autoFillSlots?: boolean;
  /** Header above the slot pickers (i18n keys). */
  slotsHeader?: { titleKey: string; tipKey: string };
  /** Note shown under the config panel (i18n key). */
  configNoteKey?: string;
  /** Per-client meta hint under the model-list editor (i18n key). */
  modelListHintKey?: string;
  /** Copy for adapter-specific action failure reasonCodes (code → i18n key). */
  reasonText?: Record<string, string>;
  /** Custom slot label (return undefined to fall back to the core label map). */
  slotLabel?: (slot: ClientSlotView, t: ClientTranslateFn) => string | undefined;
  /** Layout override for the slots section. */
  SlotsSection?: React.ComponentType<ClientSlotsSectionProps>;
  /** Extra detail-form section owned by the adapter. */
  DetailExtras?: React.ComponentType<ClientDetailExtrasProps>;
  /** Setup payload additions/overrides. */
  buildSetupPayload?: (ctx: ClientActionContext) => ClientSetupPayloadPatch | undefined;
  /** Smart-assign targets when the default slot mapping is not right. */
  smartAssignTargets?: (ctx: ClientActionContext) => SmartAssignTarget[] | undefined;
  /** Draft values restored by the form's Reset button. */
  restoreDraft?: (ctx: ClientRestoreContext) => ClientRestorePatch | undefined;
  /** Post-action side effect / notice override. */
  afterAction?: (ctx: ClientAfterActionContext) => ClientAfterActionResult | void;
}
