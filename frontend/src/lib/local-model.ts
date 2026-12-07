/**
 * Display identity of one installed local model (ADR-0044 §7) — the SINGLE
 * place the console answers "what do we call this row". The record's `name` is
 * assigned automatically at install/import and backfilled at boot, so it IS
 * the display name AND the registered gateway id tail (`local/<name>`): one
 * token, three planes, no drift. The filename stem remains only as the
 * defensive fallback for a registry file written before that backfill ran.
 */
import type { LocalInstalledModel } from './api';

/** The file stem (`Qwen3-32B-Q4_K_M`), the fallback display identity. */
export function localModelStem(model: Pick<LocalInstalledModel, 'filename'>): string {
  return model.filename.replace(/\.gguf$/i, '');
}

/** Display name: the record's name, else the file stem (pre-backfill only). */
export function localModelDisplayName(model: Pick<LocalInstalledModel, 'filename' | 'name'>): string {
  const name = model.name?.trim();
  return name || localModelStem(model);
}

/** The gateway-visible registration id (`local/<name>`) — the SAME token the
 *  page shows as the row title; what a client puts in `model:` and what tier
 *  rules / combos pin. The `<installedId>` spelling is the legacy fallback of a
 *  registry record that predates automatic naming. */
export function localModelGatewayId(model: Pick<LocalInstalledModel, 'id' | 'name'>): string {
  const name = model.name?.trim();
  return `local/${name || model.id}`;
}
