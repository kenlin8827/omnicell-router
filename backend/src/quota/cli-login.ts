import { getModelServicePlugin, pluginDeclinesCredentials, pluginRunsCredentialless, providerRunsCredentialless } from '../plugins/host.js';
import { wireFor } from '../providers/wire.js';
import { primaryProtocol, normalizeProtocols } from '../providers/protocols-field.js';
import { getProviderNodeById } from '../opencode/user-config.js';

/**
 * One quota identity for a provider whose plugin owns login (`authTypes` containing
 * `none`). There is no OCR key to hash, so the credential identity is this fixed prefix —
 * the console renders it as the machine CLI login. The row activates only when the
 * operator CLAIMED the login (the machine-login row the connect door writes into
 * the bound store) — a loaded plugin alone is a capability, not a credential
 * (ADR-0009 amendment 2026-12-09). The same account is emitted only once: a stored
 * machine-login row (`MACHINE_LOGIN_VALUE`) is filtered out of the credential list
 * before building quota targets rather than becoming a second row.
 */
export const CLI_LOGIN_QUOTA_PREFIX = 'cli-login';

/**
 * True when the provider's model-service plugin REFUSES an OCR credential (it
 * declares only `none`). The broader sibling is
 * `providerMayUseLocalLogin` (wire-first) / `plugins/host.ts#providerRunsCredentialless`
 * (preset-scoped) — "may also run with no key" — which is the predicate a plugin
 * with two doors satisfies; this one stays the "a stored key means nothing here"
 * question.
 */
export function providerUsesCliLogin(providerId: string): boolean {
  const def = getProviderNodeById(providerId);
  const protocols = normalizeProtocols(def?.protocols ?? def?.package ?? def?.npm);
  const npm = protocols.length > 0 ? primaryProtocol(protocols) : undefined;
  const options = def?.options as { baseURL?: unknown } | undefined;
  const settings = def?.settings as { baseURL?: unknown } | undefined;
  const base = typeof options?.baseURL === 'string' ? options.baseURL : typeof settings?.baseURL === 'string' ? settings.baseURL : undefined;
  return pluginDeclinesCredentials(getModelServicePlugin(wireFor(npm, base)));
}

/**
 * `none` is among the declared methods of whichever plugin serves this provider
 * — the WIRE-FIRST form of `pluginRunsCredentialless`.
 *
 * The preset-only lookup in `plugins/host.ts` cannot see a hand-authored def
 * that names a plugin wire without being one of that plugin's presets, and the
 * two answers only differ there (a console-created provider is a preset, so both
 * resolve to the same plugin). The quota layer and the console's credential rows use
 * this one: a two-door provider's machine login is a real account that no stored
 * key accounts for, so dropping it would hide the row the operator is spending.
 */
export function providerMayUseLocalLogin(providerId: string): boolean {
  const def = getProviderNodeById(providerId);
  const protocols = normalizeProtocols(def?.protocols ?? def?.package ?? def?.npm);
  const npm = protocols.length > 0 ? primaryProtocol(protocols) : undefined;
  const options = def?.options as { baseURL?: unknown } | undefined;
  const settings = def?.settings as { baseURL?: unknown } | undefined;
  const base = typeof options?.baseURL === 'string' ? options.baseURL : typeof settings?.baseURL === 'string' ? settings.baseURL : undefined;
  const plugin = getModelServicePlugin(wireFor(npm, base));
  return plugin ? pluginRunsCredentialless(plugin) : providerRunsCredentialless(providerId);
}
