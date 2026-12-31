
/**
 * Client-id vocabulary a plugin cannot claim — the RESERVED half of the Client
 * Hub registry (ADR-0027 / ADR-0029).
 *
 * Deliberately a LEAF module: it imports nothing but a type, so the plugin
 * registry (`plugin-adapters.ts`) can ask "is this id reserved?" without
 * pulling the adapter classes themselves. Those classes import the config
 * loader, user-config and the credential store, and the plugin host sits under
 * `providers/executors/dispatch.ts` — registering a package must not drag the whole
 * Client Hub into every caller that merely resolves a provider.
 *
 * The keys are the SINGLE source: `CORE_ADAPTERS` is typed
 * `Record<CoreClientId, ClientAdapter>`, so a missing or extra map entry is a
 * compile error rather than a runtime mismatch between "ids a plugin may not
 * claim" and "hooks this build ships".
 */

/** Every hook this build ships. */
export const CORE_ADAPTER_IDS = {
  opencode: true,
  claude: true,
  codex: true,
  pi: true,
  dsh: true,
  hermes: true,
  omp: true,
  grok: true,
  kimi: true,
  zcode: true,
  openclaw: true,
  workbuddy: true,
  cline: true,
  vscode: true,
  browserkitten: true,
  'kilo-code': true,
  mimocode: true,
  crush: true,
  goose: true,
  'free-code': true,
  zed: true,
  factory: true,
  'qwen-code': true,
  'gemini-cli': true,
  'minimax-code': true,
  antigravity: true,
} as const satisfies Record<string, true>;

/** The ids of the hooks that ship IN CORE (as opposed to package hooks). */
export type CoreClientId = keyof typeof CORE_ADAPTER_IDS;

/** Ids a plugin may never claim. */
export function isCoreClientId(name: string): name is CoreClientId {
  return Object.hasOwn(CORE_ADAPTER_IDS, name);
}

/**
 * Client ids that LEFT this build and now live in a package under a new id.
 *
 * A retired id is not "unknown": an operator whose machine still has the old
 * package installed would otherwise get a second Client Hub row that writes the
 * same client's settings as its replacement — two hooks, one sidecar each, and
 * whichever ran last wins. Refusing the id with the replacement's name turns
 * that silent conflict into a console error the operator can act on.
 */
export const RETIRED_CLIENT_IDS: Readonly<Record<string, string>> = {
  // ADR-0028: the ingress half merged into its gateway package.
  'opencode-proxy': 'opencode-gateway',
  // ChatGPT Desktop shares ~/.codex with the Codex card (one unified hook).
  chatgpt: 'codex',
};

/** Human-readable hint for a retired id, or undefined when the id is not one. */
export function retiredClientHint(name: string): string | undefined {
  const replacement = Object.hasOwn(RETIRED_CLIENT_IDS, name) ? RETIRED_CLIENT_IDS[name] : undefined;
  if (!replacement) return undefined;
  return `client '${name}' was renamed to '${replacement}' — uninstall the old package (its row is superseded) and use '${replacement}'`;
}

/** `CoreClientId` is the ENTIRE core client vocabulary — there is no second
 *  union for package ids: those register as runtime strings (ADR-0027). */
