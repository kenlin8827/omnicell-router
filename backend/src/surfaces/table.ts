import { anthropicSurface } from './anthropic.js';
import { chatSurface } from './chat.js';
import { geminiSurface } from './gemini.js';
import { responsesCompactSurface, responsesSurface } from './responses.js';
import { systemoneSurface } from './systemone.js';
import type { ProtocolSurface } from './types.js';

/**
 * The protocol-surface registry. A single table drives BOTH route
 * registration (server.ts shim) and MITM path detection (detectSurface),
 * so a new wire is added by appending an entry — no second switch to keep
 * in sync.
 *
 * Detection is order-independent: the detectSuffix values are mutually
 * non-overlapping, so no path can
 * match two entries.
 */
export const SURFACES: readonly ProtocolSurface[] = [
  chatSurface,
  anthropicSurface,
  responsesSurface,
  responsesCompactSurface,
  geminiSurface,
  systemoneSurface,
];

/**
 * The exact request paths the gateway SERVES for inference traffic — the set
 * the inbound rate limiter meters against (server.ts preHandler). Derived from
 * the same rows as routePath, so appending a table entry joins route
 * registration, MITM detection and metering in one move.
 *
 * MATCHING MODE HERE IS EXACT PATH EQUALITY, not the suffix match
 * detectSurface uses. That is sound while every wire addresses its model in
 * the BODY (routePath is then the whole route). A wire that addresses the
 * model IN THE URL — Gemini `POST /v1beta/models/<model>:generateContent`,
 * Bedrock `/model/<id>/converse` — needs a per-surface path matcher here
 * instead of a set: appended as-is its traffic would route and bill normally
 * but stay UNMETERED, because no concrete URL equals routePath.
 */
export const INFERENCE_ROUTE_PATHS: ReadonlySet<string> = new Set(SURFACES.map((s) => s.routePath));

function surfaceMatchesPath(surface: ProtocolSurface, lowerPath: string): boolean {
  if (surface.exec === 'chat-pipeline' && surface.matchesPath) return surface.matchesPath(lowerPath);
  return lowerPath.endsWith(surface.detectSuffix);
}

/** Whether a request path (query allowed) is served as an inference route. */
export function isInferenceRoutePath(pathAndQuery: string): boolean {
  const p = (pathAndQuery || '').split('?')[0].toLowerCase();
  for (const s of SURFACES) {
    if (s.routePath === p) return true;
    if (s.exec === 'chat-pipeline' && s.matchesPath?.(p)) return true;
    if (s.exec === 'decision-pipeline' && p.endsWith(s.detectSuffix)) return true;
  }
  return false;
}

/** Resolve a concrete path (query allowed) to the surface that would parse it. */
export function surfaceForRequestPath(pathAndQuery: string): ProtocolSurface | null {
  const p = (pathAndQuery || '').split('?')[0].toLowerCase();
  for (const s of SURFACES) {
    if (s.routePath === p) return s;
    if (surfaceMatchesPath(s, p)) return s;
  }
  return null;
}

/**
 * Suffix match against the table. Lowercased, query stripped. detectSuffix
 * is intentionally WIDER than routePath on the decision transport —
 * callers pass path+query from raw transports where the prefix is not
 * guaranteed to be the gateway mount.
 */
export function detectSurface(pathAndQuery: string): ProtocolSurface | null {
  const p = (pathAndQuery || '').split('?')[0].toLowerCase();
  for (const s of SURFACES) if (s.routePath === p) return s;
  for (const s of SURFACES) if (surfaceMatchesPath(s, p)) return s;
  return null;
}
