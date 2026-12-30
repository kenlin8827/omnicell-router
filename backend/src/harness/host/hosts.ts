import type { HarnessHostId } from '../types.js';
import { RUNTIME_METADATA } from '../../runtime/metadata.js';

/**
 * Harness host identity table — the catalog ORDER plus the console label for each runtime.
 *
 * Paths are NOT here any more: every landing a host owns (skills dirs, MCP config, plugin
 * `plugin[]` / package store) is declared in that host's adapter under `harness/host/adapters/` — one file
 * per host, each path spelled exactly once (ADR-0015 §D3 R3). The split is deliberate:
 *
 *   · this file answers "which hosts exist, in which order, called what";
 *   · `adapters/<host>.ts` answers "what does this runtime read, and how is it written".
 *
 * A host absent from `HOSTS` has no adapter, and vice versa — a test asserts the parity.
 */

export interface HostDef {
  id: HarnessHostId;
  label: string;
}

/** Catalog order (universal pinned first); labels come from the global runtime metadata table. */
const HOST_ORDER = [
  'universal',
  'opencode',
  'claude',
  'codex',
  'pi',
  'dsh',
  'omp',
  // Id keeps the pre-rebrand spelling; the label follows the product rename.
  'cursor',
  'gemini-cli',
  'antigravity',
  'factory',
  'kimi',
  'cline',
  'zed',
  'grok',
  'openclaw',
] as const satisfies readonly HarnessHostId[];

export const HOSTS: HostDef[] = HOST_ORDER.map((id) => ({ id, label: RUNTIME_METADATA[id].label }));
