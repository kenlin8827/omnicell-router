import { DEFAULT_INGRESS_PROXY_PORT, DEFAULT_INGRESS_PROXY_SOCKS_PORT } from '../config/defaults.js';
import { getIngressProxyStatus } from './status.js';

export function validPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * The SOCKS5 inlet port in force for one ingress config. Invalid values and a
 * collision with the HTTP `port` fall back to the default (or the nearest
 * neighbour when the operator moved `port` onto it): two listeners in the same
 * process can never share a port, and the OS system proxy needs a stable port
 * to point at.
 */
export function resolveIngressSocksPort(raw: unknown, httpPort?: unknown): number {
  const http = validPort(httpPort) ? httpPort : DEFAULT_INGRESS_PROXY_PORT;
  if (validPort(raw) && raw !== http) return raw;
  if (DEFAULT_INGRESS_PROXY_SOCKS_PORT !== http) return DEFAULT_INGRESS_PROXY_SOCKS_PORT;
  return http < 65535 ? http + 1 : http - 1;
}

/**
 * Ports a capture mode must target. While the ingress listeners are running,
 * a save can change `port` / `socksPort` without moving the bind until Apply
 * now — pointing the OS proxy or TUN at the saved values would black-hole
 * traffic. Fall back to the saved config only when nothing is listening.
 */
export function liveIngressListenPorts(
  fp?: { port?: number; socksPort?: number } | null,
): { port: number; socksPort: number } {
  const savedPort = validPort(fp?.port) ? fp.port : DEFAULT_INGRESS_PROXY_PORT;
  const savedSocks = resolveIngressSocksPort(fp?.socksPort, savedPort);
  const status = getIngressProxyStatus();
  if (!status.running) return { port: savedPort, socksPort: savedSocks };
  return {
    port: validPort(status.port) ? status.port : savedPort,
    socksPort: validPort(status.socksPort) ? status.socksPort : savedSocks,
  };
}
