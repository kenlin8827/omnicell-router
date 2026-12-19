/**
 * ONE rendering rule for the inbound-proxy start failure and the apply-pending
 * state (ADR-0060 revision 2026-12-19). The Ingress page's status chip and the
 * Global Proxy page's gate hint both describe the same runtime status, so they
 * must not grow two wordings: the failure class comes from the backend
 * (`errorCode`), the known classes render localized, anything else falls back
 * to the raw English `error` line — never invented prose.
 */
import type { IngressListenerId, IngressProxyRuntimeStatus } from './api';
import { DEFAULT_INGRESS_PROXY_PORT, DEFAULT_INGRESS_PROXY_SOCKS_PORT } from './defaults';

type Translate = (path: string, params?: Record<string, string | number>) => string;

const listenerLabel = (t: Translate, listener: IngressListenerId): string =>
  listener === 'socks5' ? t('ingressProxy.listenerSocks5') : t('ingressProxy.listenerHttp');

/**
 * Human sentence for a failed start. Known classes are localized with their
 * facts (which listener, which port, who holds it); an unknown class renders
 * the backend's English line verbatim.
 */
export function ingressStartFailureText(status: IngressProxyRuntimeStatus | null | undefined, t: Translate): string {
  const detail = status?.errorDetail;
  const listener = detail?.listener ? listenerLabel(t, detail.listener) : t('ingressProxy.listenerHttp');
  const host = detail?.host ?? status?.host ?? '127.0.0.1';
  const port = detail?.port ?? status?.port ?? DEFAULT_INGRESS_PROXY_PORT;
  let base: string;
  switch (status?.errorCode) {
    case 'port_in_use':
      base = detail?.holderPid
        ? t('ingressProxy.failPortInUseHolder', {
            listener,
            host,
            port,
            pid: detail.holderPid,
            name: detail.holderName ?? '?',
          })
        : t('ingressProxy.failPortInUse', { listener, host, port });
      break;
    case 'bind_refused':
      base = t('ingressProxy.failBindRefused', { listener, host, port, cause: detail?.cause ?? '?' });
      break;
    case 'start_failed':
      base = detail
        ? t('ingressProxy.failGeneric', { listener, host, port, error: status.error ?? '' })
        : (status.error ?? t('ingressProxy.statusError', { error: '' }));
      break;
    default:
      // No class (older gateway, or a shape this renderer does not know):
      // the raw line is the honest fallback.
      return status?.error ? t('ingressProxy.statusError', { error: status.error }) : '';
  }
  // The HTTP listener that DID bind goes down with a SOCKS failure (one start,
  // one decision) — the report must say the whole ingress is down, not only
  // the port that refused.
  let text = base;
  if (detail?.closedListener) {
    text += t('ingressProxy.failSiblingClosedSuffix', {
      listener: listenerLabel(t, detail.closedListener),
      port: detail.closedPort ?? '?',
    });
  }
  if (status.nextRetryAt !== undefined) {
    text += t('ingressProxy.failRetryingSuffix');
  }
  return text;
}

export interface IngressSavedPorts {
  port?: number;
  socksPort?: number;
  host?: string;
}

/**
 * The hidden pending state: the listener IS running, but on ports a previous
 * config chose — the saved config points somewhere else. Rendered green
 * "Running" today, which contradicts what the page just saved. Returns the
 * two display strings (`bound`, `saved`) for `statusApplyPending`, or `null`
 * when the runtime matches the saved config.
 */
export function ingressApplyPending(
  status: IngressProxyRuntimeStatus | null | undefined,
  saved: IngressSavedPorts | null | undefined
): { bound: string; saved: string } | null {
  if (!status?.running) return null;
  const savedPort = saved?.port ?? DEFAULT_INGRESS_PROXY_PORT;
  const savedSocks = saved?.socksPort ?? DEFAULT_INGRESS_PROXY_SOCKS_PORT;
  const boundPort = status.port;
  const boundSocks = status.socksPort;
  if (boundPort === undefined && boundSocks === undefined) return null;
  const portDiffers = boundPort !== undefined && boundPort !== savedPort;
  const socksDiffers = boundSocks !== undefined && boundSocks !== savedSocks;
  if (!portDiffers && !socksDiffers) return null;
  const bound =
    boundPort === undefined
      ? `${boundSocks}`
      : boundSocks === undefined || boundSocks === savedSocks
        ? `${boundPort}`
        : `${boundPort} / ${boundSocks}`;
  return { bound, saved: `${savedPort} / ${savedSocks}` };
}
