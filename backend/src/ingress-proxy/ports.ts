import { DEFAULT_INGRESS_PROXY_PORT, DEFAULT_INGRESS_PROXY_SOCKS_PORT } from '../config/defaults.js';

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
