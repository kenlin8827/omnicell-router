import type { HarnessHostId } from '../types.js';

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

export const HOSTS: HostDef[] = [
  { id: 'universal', label: 'Universal' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'pi', label: 'Pi' },
  { id: 'dsh', label: 'DeepSeek Harness' },
  { id: 'omp', label: 'Oh My Pi' },
  // Id keeps the pre-rebrand spelling; the label follows the product rename.
  { id: 'cursor', label: 'Grok Build (Cursor)' },
  { id: 'gemini-cli', label: 'Gemini CLI' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'factory', label: 'Factory Droid' },
  { id: 'kimi', label: 'Kimi Code' },
  { id: 'cline', label: 'Cline' },
  { id: 'amp', label: 'Amp' },
  { id: 'windsurf', label: 'Windsurf' },
  { id: 'zed', label: 'Zed' },
  { id: 'grok', label: 'Grok Build CLI' },
  { id: 'openclaw', label: 'OpenClaw' },
];
