/**
 * Client ack handler registry.
 *
 * TWO sources, one lookup (core first, plugin second):
 *   - core: handlers shipped by this build from `core-ack-handlers.ts`;
 *   - plugin: handlers contributed by `client-adapter` plugins that implement
 *     `ClientAdapter.handleClientAck`. The plugin host owns the write side and
 *     rebuilds them TRANSACTIONALLY (staging map → commit swap), mirroring the
 *     client-adapter registry so a failed scan keeps the previous handler set
 *     live. A package can never shadow a core handler, and two packages cannot
 *     fight over one client id — both throw at load time.
 */
import type { ClientAckHandler } from './ack-types.js';
import { CORE_ACK_HANDLERS } from './core-ack-handlers.js';

const coreHandlers = new Map<string, ClientAckHandler>();

interface PluginAckEntry {
  pluginId: string;
  handler: ClientAckHandler;
}
const pluginHandlers = new Map<string, PluginAckEntry>();
/** Staging target while a plugin rebuild is open; undefined = write live. */
let stagedPluginHandlers: Map<string, PluginAckEntry> | undefined;

function normalizeClientId(client: string): string {
  return String(client || '')
    .trim()
    .toLowerCase();
}

for (const [client, handler] of Object.entries(CORE_ACK_HANDLERS)) {
  if (handler) coreHandlers.set(normalizeClientId(client), handler);
}

// ---------------------------------------------------------------------------
// Plugin-contributed handlers (host-owned transactional rebuild)
// ---------------------------------------------------------------------------

/** Open a rebuild: plugin registrations land in a staging map until the commit. */
export function beginPluginAckHandlerRebuild(): void {
  stagedPluginHandlers = new Map();
}

/** Swap the staged plugin set in — the one point where a rebuild becomes visible. */
export function commitPluginAckHandlerRebuild(): void {
  if (!stagedPluginHandlers) return;
  pluginHandlers.clear();
  for (const [key, entry] of stagedPluginHandlers) pluginHandlers.set(key, entry);
  stagedPluginHandlers = undefined;
}

/** Drop every plugin handler (live AND staged) — the test reset path. */
export function clearPluginAckHandlers(): void {
  pluginHandlers.clear();
  stagedPluginHandlers = undefined;
}

/**
 * Register one plugin-contributed handler. Throws when the client id belongs to
 * a core handler or was already claimed by another package, so the failure lands
 * on the plugin's own console row instead of silently overriding a built-in.
 */
export function registerPluginAckHandler(
  pluginId: string,
  client: string,
  handler: ClientAckHandler
): void {
  const key = normalizeClientId(client);
  if (!key) throw new Error('client-adapter plugin returned an ack handler with no client id');
  if (coreHandlers.has(key)) {
    throw new Error(`client '${key}' is provided by this build — a plugin cannot replace a built-in ack handler`);
  }
  const target = stagedPluginHandlers ?? pluginHandlers;
  const existing = target.get(key);
  if (existing && existing.pluginId !== pluginId) {
    throw new Error(`ack handler for client '${key}' is already provided by plugin '${existing.pluginId}'`);
  }
  target.set(key, { pluginId, handler });
}

export function getClientAckHandler(client: string): ClientAckHandler | null {
  const key = normalizeClientId(client);
  if (!key) return null;
  return coreHandlers.get(key) ?? pluginHandlers.get(key)?.handler ?? null;
}

export function listClientAckHandlers(): string[] {
  return Array.from(new Set([...coreHandlers.keys(), ...pluginHandlers.keys()])).sort();
}
