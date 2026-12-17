import { VIRTUAL_MODEL_IDS } from '../helpers';
import type { ClientUiAdapter } from './types';

const adapters = new Map<string, ClientUiAdapter>();

/** Register one client's UI adapter. Duplicate ids throw so a copy-paste bug
 *  never silently shadows another client's hooks. */
export function registerClientUiAdapter(adapter: ClientUiAdapter): void {
  const id = String(adapter.id ?? '').trim().toLowerCase();
  if (!id) throw new Error('client UI adapter registration requires an id');
  if (adapters.has(id)) throw new Error(`client UI adapter '${id}' already registered`);
  adapters.set(id, { ...adapter, id });
}

export function getClientUiAdapter(clientId: string): ClientUiAdapter | undefined {
  return adapters.get(String(clientId ?? '').trim().toLowerCase());
}

/** Whether the client's adapter honors `extraModels`/`virtualModels`. */
export const supportsExtraModels = (clientId: string): boolean =>
  !!getClientUiAdapter(clientId)?.supportsModelList;

/** Adapter default virtual block when a custom-mode setup omits `virtualModels`. */
export const virtualDefaultFor = (clientId: string): string[] => {
  const declared = getClientUiAdapter(clientId)?.virtualModelsDefault;
  return declared ? [...declared] : [...VIRTUAL_MODEL_IDS];
};
