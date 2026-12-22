import crypto from 'node:crypto';
import { canonicalProtocol } from '../providers/protocol.js';
import type { NativeChainScope, NativeChainScopeFields } from './types.js';

export const NATIVE_CHAIN_WIRES = [
  'openai-chat',
  'anthropic-messages',
  'openai-responses',
  'google-gemini',
] as const;

export type NativeChainWire = (typeof NATIVE_CHAIN_WIRES)[number];

const NATIVE_CHAIN_WIRE_SET = new Set<string>(NATIVE_CHAIN_WIRES);

export function isNativeChainWire(wire: string): wire is NativeChainWire {
  return NATIVE_CHAIN_WIRE_SET.has(wire);
}

export function nativeChainCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => nativeChainCanonicalJson(entry)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${nativeChainCanonicalJson(record[key])}`).join(',')}}`;
}

export function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function nativeChainScopeOf(source: NativeChainScopeFields): NativeChainScope {
  const fields: Omit<NativeChainScope, 'scopeId'> = {
    protocol: source.protocol,
    ...(source.model ? { model: source.model } : {}),
    ...(source.provider ? { provider: source.provider } : {}),
    ...(source.upstreamModel ? { upstreamModel: source.upstreamModel } : {}),
    ...(source.endpointFingerprint ? { endpointFingerprint: source.endpointFingerprint } : {}),
    ...(source.credentialFingerprint ? { credentialFingerprint: source.credentialFingerprint } : {}),
    ...(source.credentialPrefix ? { credentialPrefix: source.credentialPrefix } : {}),
  };
  return {
    ...fields,
    scopeId: sha256Hex(nativeChainCanonicalJson(fields)).slice(0, 32),
  };
}

/**
 * Snapshot only at a lossy cross-protocol boundary. Same-protocol traffic can
 * carry opaque state on the wire itself; intercepting it would unexpectedly
 * resurrect state the client deliberately omitted.
 */
export function nativeChainEnabled(inboundProtocol: string | undefined, targetProtocol: string | undefined): boolean {
  if (!inboundProtocol || !targetProtocol) return false;
  const inbound = canonicalProtocol(inboundProtocol);
  const target = canonicalProtocol(targetProtocol);
  return isNativeChainWire(inbound) && isNativeChainWire(target) && inbound !== target;
}
