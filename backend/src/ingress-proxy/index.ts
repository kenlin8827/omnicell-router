import path from 'node:path';
import { CA_CERT_FILENAME, resolveCaDir } from './ca.js';
import type { PipelineOrchestrator } from '../pipeline/orchestrator.js';
import type { IngressProxyConfig } from '../config/types.js';
import {
  DEFAULT_INGRESS_PROXY_MAX_CONNECTIONS,
  DEFAULT_INGRESS_PROXY_PORT,
  DEFAULT_INGRESS_PROXY_HOST,
  DEFAULT_INGRESS_PROXY_INTERCEPT,
  DEFAULT_PROXY_ACCESS_LOG_PERSIST_DAYS,
} from '../config/defaults.js';
import { getRuntimeConfigRef, loadConfig } from '../config/index.js';
import { createIngressProxyServer, openOriginCallCount, type IngressProxyHandle } from './server.js';
import { createSocks5Server } from './socks.js';
import { resolveIngressSocksPort } from './ports.js';
import { createProxyInterceptor } from './interceptor.js';
import { setIngressProxyLiveCounters } from './status.js';
import { setGatewayChatServices, buildGatewayChatServices } from '../surfaces/gateway-chat.js';
import { detectSurface } from '../surfaces/table.js';
import { setProxyAccessLogSettingsReader, setProxyAccessLogPersistDir, initProxyAccessLogPersistence } from './access-log.js';
import { listGatewayHosts, WILDCARD_HOST_CLAIM } from '../plugins/gateways.js';
import { setUpstreamTlsReader } from './upstream-tls.js';
import { migrateIngressProxyDataDir } from './data-dir.js';
import { ingressUdpProxyEndpoint } from '../utils/proxy.js';

/** Literal loopback bind/listen address — 0.0.0.0/:: count as exposed. */
function isLiteralLoopbackHost(host: string): boolean {
  const h = (host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return !h || h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}
/**
 * Refuse any bind that is not a literal loopback address.
 *
 * The inbound proxy authenticates NOBODY (ADR-0008 §3) and decrypts + records
 * whatever its clients send, so a listener reachable from another machine would
 * be an unauthenticated full-capture MITM proxy on the LAN. There is exactly one
 * admissible bind, and refusing loudly is the honest failure: silently folding
 * the address to 127.0.0.1 would leave the operator's remote client failing to
 * connect with no explanation anywhere.
 *
 * A remote client is served with a tunnel (SSH port-forward / socat), never a
 * wide bind.
 */
export function assertIngressProxyBindSafety(host: string): void {
  // Deliberately NOT `isLoopbackHost`: that helper counts 0.0.0.0 as "loopback"
  // for MITM cycle-safety (an unspecified target is never decrypted), which is
  // the exact opposite of what a BIND gate needs — 0.0.0.0 means every
  // interface.
  const loopback = isLiteralLoopbackHost(host);
  if (loopback) return;
  throw new Error(
    `ingressProxy.host is "${host}" (not loopback). The inbound proxy carries no credential, so it may only listen on ` +
      '127.0.0.1 / ::1 / localhost. Reach a remote client through a tunnel (SSH port-forward or socat) instead of a wide bind.'
  );
}

/**
 * Start the inbound ingress proxy (HTTP_PROXY / HTTPS_PROXY server).
 * Enabled via config.yaml `ingressProxy.enabled`; defaults: port 4555,
 * loopback-only. The MITM CA lives in the machine-wide shared dir (see
 * `resolveCaDir`); the access log stays under this book-set's home.
 */
export async function startIngressProxy(
  cfg: IngressProxyConfig,
  orchestrator: PipelineOrchestrator
): Promise<IngressProxyHandle> {
  const host = cfg.host?.trim() || DEFAULT_INGRESS_PROXY_HOST;
  // Bind gate BEFORE anything listens: the inbound proxy has no credential
  // (ADR-0008 §3), so only a literal loopback address is admissible.
  assertIngressProxyBindSafety(host);
  // Move the pre-rename state directory before ANY reader touches it. A failed
  // move keeps the legacy path serving (see data-dir.ts), so this is safe to
  // call unconditionally on every boot.
  const dataDir = migrateIngressProxyDataDir();
  const caDir = resolveCaDir(cfg.caDir);
  const intercept = createProxyInterceptor(orchestrator);
  // Gateway-plugin chat seam (ADR-0017): the services ride the same
  // orchestrator the interceptor uses, so plugins dispatch through the
  // identical routing pipeline as the native transports.
  // Key binding: resolve the plugin's `accountKeyId` against the LIVE config
  // snapshot so console edits apply without a restart. This is the ONLY
  // identity a proxy-borne completion has — admission carries none.
  const liveKey = (id: string) => (getRuntimeConfigRef() ?? loadConfig()).apiKeys?.find((k) => k.id === id);
  setGatewayChatServices(buildGatewayChatServices(orchestrator, liveKey));
  // Hot-apply seam: the access-log flags re-read the live runtime ref per
  // request, so console saves need no restart.
  setProxyAccessLogPersistDir(path.join(dataDir.dir, 'access-log'));
  initProxyAccessLogPersistence();
  setProxyAccessLogSettingsReader(() => {
    const fp = getRuntimeConfigRef()?.ingressProxy;
    return {
      enabled: fp?.accessLog?.enabled !== false,
      bodyBytes: fp?.accessLog?.bodyBytes,
      persist: fp?.accessLog?.persist !== false,
      persistDays: fp?.accessLog?.persistDays ?? DEFAULT_PROXY_ACCESS_LOG_PERSIST_DAYS,
    };
  });
  // Upstream TLS trust (ADR-0019): resolved per origin connection off the live config,
  // so a console save hot-applies. A `caFile` is re-stat'ed on a short TTL, so a
  // rotated bundle is picked up too.
  setUpstreamTlsReader(() => getRuntimeConfigRef()?.ingressProxy?.upstreamTls);
  if (cfg.upstreamTls?.insecure === true) {
    console.warn(
      '[IngressProxy] ingressProxy.upstreamTls.insecure is TRUE — upstream certificates are NOT verified. ' +
        'Any origin (including a MITM on the path) is accepted; use it only to get past a broken chain, never as a resting state.'
    );
  }
  // Interception posture (ADR-0018 Revision 4): the default decrypts only
  // plugin-claimed hosts and explicit `ingress: intercept` rows. `all` is the
  // audit posture — a standing machine-wide decryption the operator must be
  // told about in the log, not just in a YAML value.
  if (cfg.intercept === 'all') {
    console.warn(
      '[IngressProxy] ingressProxy.intercept is "all" — EVERY host proxied here is decrypted (machine-wide TLS interception, audit mode). ' +
        'Every client trust store must carry this CA; set `intercept: claims` to decrypt only plugin-claimed hosts.'
    );
  }
  const handle = await createIngressProxyServer({
    port: cfg.port ?? DEFAULT_INGRESS_PROXY_PORT,
    host,
    caDir,
    maxConnections: cfg.maxConnections,
    rules: cfg.rules,
    interceptPosture: cfg.intercept,
    forward: cfg.forward,
    // Hot-apply seam: rules / intercept re-read the runtime ref per
    // request, so console saves need no restart.
    liveIngressProxy: () => getRuntimeConfigRef()?.ingressProxy,
    // The MITM Expect: 100-continue guard answers in the served surface's own
    // envelope, so it needs the registry — passed in, not imported by server.ts
    // (that import closes a load-time cycle; see IngressProxyDeps.detectSurface).
    detectSurface,
    intercept,
    log: (m) => console.log(`[IngressProxy] ${m}`),
  });
  // SOCKS5 inlet: raw TCP CONNECT + UDP ASSOCIATE over the SAME rule/egress
  // resolvers as the HTTP listener (system-proxy mode points the OS SOCKS
  // setting here; TUN hands captured UDP here). Loopback-only, no credential.
  const socksPort = resolveIngressSocksPort(cfg.socksPort, cfg.port);
  let socksHandle;
  try {
    socksHandle = await createSocks5Server({
      host,
      port: socksPort,
      liveIngressProxy: () => getRuntimeConfigRef()?.ingressProxy,
      log: (m) => console.log(`[IngressProxy] ${m}`),
    });
  } catch (err) {
    await handle.close().catch(() => {});
    throw new Error(
      `SOCKS5 listener failed on ${host}:${socksPort}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const combined: IngressProxyHandle = {
    port: handle.port,
    socksPort: socksHandle.port,
    caCertPem: handle.caCertPem,
    activeConnections: () => handle.activeConnections() + socksHandle.activeConnections(),
    close: async () => {
      await socksHandle.close();
      await handle.close();
    },
  };
  setIngressProxyLiveCounters(() => ({
    connections: handle.activeConnections(),
    originCalls: openOriginCallCount(),
    maxConnections: loadConfig().ingressProxy?.maxConnections ?? DEFAULT_INGRESS_PROXY_MAX_CONNECTIONS,
  }));
  console.log(
    `[IngressProxy] ready on http://${host}:${handle.port} (SOCKS5 ${host}:${socksHandle.port}) — MITM CA: ${path.join(caDir, CA_CERT_FILENAME)}`
  );
  // One line that answers "who gets decrypted on this machine?" — the posture
  // and the claim count are the whole answer under the default (ADR-0018
  // Revision 4), so they belong in the boot log next to the table summary.
  const rules = cfg.rules || [];
  const posture = cfg.intercept ?? DEFAULT_INGRESS_PROXY_INTERCEPT;
  // A wildcard gateway claims every host through `match()`; it is reported as a
  // posture of its own rather than counted as one host name.
  const claimedHosts = listGatewayHosts();
  const wildcard = claimedHosts.has(WILDCARD_HOST_CLAIM);
  const claimedCount = wildcard ? claimedHosts.size - 1 : claimedHosts.size;
  const catchAll = rules.find((r) => r.match === '*');
  console.log(
    `[IngressProxy] rules: ${rules.length} rule(s) (${rules.filter((r) => r.ingress === 'passthrough').length} blind-tunnel), ` +
      `${catchAll ? 'catch-all present' : 'NO catch-all → unmatched hosts go DIRECT'}, ` +
      `intercept: ${posture} (${
        posture === 'all'
          ? 'EVERY host decrypted'
          : `${claimedCount} claimed host(s)${wildcard ? ' + a wildcard gateway' : ''} + explicit intercept rows decrypted`
      })`
  );
  if (catchAll?.ingress === 'intercept' && posture !== 'all') {
    console.warn(
      '[IngressProxy] the catch-all row says `ingress: intercept` but intercept is "claims" — it only decrypts hosts a gateway plugin claims. ' +
        'Write `intercept: all` for machine-wide decryption, or `ingress: passthrough` on the catch-all to say what actually happens.'
    );
  }
  if (rules.some((r) => r.egress === 'proxy') && getRuntimeConfigRef()?.proxy?.enabled !== true) {
    console.warn(
      '[IngressProxy] the rule table has "proxy" rules but proxy.enabled is not true — requests for those hosts are REFUSED (502) until an outbound proxy is configured.'
    );
  }
  if (cfg.forward?.udp === 'proxy' && !ingressUdpProxyEndpoint()) {
    console.warn(
      '[IngressProxy] ingressProxy.forward.udp=proxy but no UDP-capable outbound proxy is configured — SOCKS5 UDP ASSOCIATE is REFUSED until proxy.mode=mihomo or a socks5:// proxy.url is set.'
    );
  }
  return combined;
}
