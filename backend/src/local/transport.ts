/**
 * The ONE transport the local-model plane dials through (ADR-0022 / ADR-0044).
 *
 * `direct` hands the request to the runtime's own fetch. `proxy` dials the
 * operator's effective outbound endpoint — resolved by the same resolver every
 * other proxied call uses (`utils/proxy.ts`: `proxy.url` in manual mode, the
 * proxy core mixed port in mihomo mode) and dialed through `fetchViaProxy`. There is
 * no third "guess" egress: the model-scoped provider/model split is never
 * consulted, because a market read is console traffic, not a provider call.
 *
 * `proxy` with no usable endpoint REFUSES (`localEgressProxy` throws) rather
 * than falling back to direct — the operator asked to keep this traffic off
 * their real address, and a silent direct dial is the leak that choice was
 * meant to prevent.
 *
 * Every call of this plane goes through here, because a market that reads over
 * the proxy while its downloads dial direct is the same leak with a nicer UI:
 * Hub metadata reads (`hf.ts`), model-file downloads (`model-store.ts`), engine
 * release lookups and asset downloads (`install.ts`), the mirror latency probe
 * and the drafter fetch all take this transport.
 */
import { githubFetch } from '../utils/github.js';
import { egressEndpointUrl, fetchViaProxy } from '../utils/proxy.js';
import { resolveLocalEgress } from './settings.js';

export const LOCAL_EGRESS_REFUSED_MESSAGE =
  'the model market is set to use the outbound proxy, but no usable proxy endpoint is configured — enable `proxy.enabled` with a valid URL (or a mihomo core), or set the model market to direct';

/** The endpoint a `proxy` market read dials; `undefined` when the egress is
 *  `direct`. Throws when the operator picked `proxy` and there is nothing to
 *  dial — a REFUSAL, never a silent direct fallback. */
export function localEgressProxy(): string | undefined {
  if (resolveLocalEgress().egress !== 'proxy') return undefined;
  const endpoint = egressEndpointUrl();
  if (!endpoint) throw new Error(LOCAL_EGRESS_REFUSED_MESSAGE);
  return endpoint;
}

/** True when the operator picked `proxy` and an endpoint exists — what the
 *  console's settings read reports, so the switch can warn before a read fails. */
export function localProxyConfigured(): boolean {
  if (resolveLocalEgress().egress !== 'proxy') return false;
  return egressEndpointUrl() !== undefined;
}

/**
 * The same egress expressed as ENVIRONMENT for a child process — an engine's own
 * tooling (`mtp_fetch.py`) and the DFlash2 drafter fetch dial the hub from a
 * spawned interpreter, so they cannot ride `localTransport`; they read
 * `https_proxy` / `HTTP_PROXY` instead.
 *
 * `{}` on a direct market. On `proxy` with nothing to dial it THROWS the same
 * refusal an in-process read raises — a child left to dial direct would be the
 * same leak, only harder to find. Loopback is excluded from the proxy, so a
 * local call inside the tool never tunnels.
 *
 * Two things this rendering deliberately does NOT do, both by design:
 * - `NO_PROXY` names loopback only. A private/LAN mirror set in `hfEndpoint`
 *   (a 10.x host, `nas.local`, a single-label name) is therefore TUNNELLED like
 *   any public host; the rule is deliberately not "bypass whatever the mirror
 *   is", because the common `hf-mirror.com` setup WANTS that mirror proxied.
 * - `direct` renders `{}` — it does not strip or set anything, so the child
 *   keeps whatever the SYSTEM already says about the network. `direct` means
 *   "do not use the gateway's outbound proxy", NOT "guarantee this machine's own
 *   address": an operator behind a system-wide proxy stays behind it, exactly as
 *   they would for any other console traffic. Picking `proxy` is the only way
 *   this plane overrides that, and picking it is what makes the switch meaningful.
 */
export function localProxyEnv(): Record<string, string> {
  const endpoint = localEgressProxy();
  if (!endpoint) return {};
  return {
    http_proxy: endpoint,
    https_proxy: endpoint,
    HTTP_PROXY: endpoint,
    HTTPS_PROXY: endpoint,
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
  };
}

/** The market's fetch, bound to the current egress at call time (so a console
 *  change applies to the next request without a gateway restart). */
export function localTransport(): typeof fetch {
  const endpoint = localEgressProxy();
  if (!endpoint) return fetch;
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return fetchViaProxy(url, init ?? {}, endpoint);
  }) as typeof fetch;
}

/** Health-cache key for the market's current egress. */
export function localEgressKey(): string {
  if (resolveLocalEgress().egress !== 'proxy') return 'direct';
  return `proxy:${egressEndpointUrl() ?? 'refused'}`;
}

/** The market transport with anonymous GitHub mirror failover (ADR-0048). */
export function localGitHubTransport(): typeof fetch {
  return githubFetch(localTransport(), localEgressKey());
}
