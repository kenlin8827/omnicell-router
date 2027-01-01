import { proxiedFetch } from '../utils/proxy.js';

/** Quota has a provider identity, but no model to infer a model-specific rule from. */
export function quotaFetchFor(providerId: string): typeof fetch {
  return async (input, init) => {
    if (!(input instanceof Request)) {
      return proxiedFetch(String(input), init, { provider: providerId });
    }
    // Preserve Request data and fetch overrides before crossing the URL/init seam.
    const request = new Request(input.clone(), init);
    const body = request.body ? await request.arrayBuffer() : undefined;
    const outbound = {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
      redirect: request.redirect,
      credentials: request.credentials,
      cache: request.cache,
      mode: request.mode,
      referrer: request.referrer,
      referrerPolicy: request.referrerPolicy,
      integrity: request.integrity,
      keepalive: request.keepalive,
      ...(body !== undefined ? { body } : {}),
    };
    return proxiedFetch(request.url, outbound, { provider: providerId });
  };
}
