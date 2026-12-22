import type { InputItem } from '../ir/types.js';

export type NativeChainOutcome =
  | 'disabled'
  | 'initialized'
  | 'attached'
  | 'rebased'
  | 'failed';

/**
 * Per-request native-chain observation. Opaque payloads and credentials never
 * appear here — only the outcome, names/counts and stable reason codes.
 */
export interface NativeChainResult {
  outcome: NativeChainOutcome;
  protocol?: string;
  reason?: string;
  restoredItems?: number;
  droppedNativeItems?: number;
  committed?: boolean;
  cleanupScopes?: number;
}

export interface NativeChainScopeFields {
  protocol: string;
  model?: string;
  provider?: string;
  upstreamModel?: string;
  endpointFingerprint?: string;
  credentialFingerprint?: string;
  credentialPrefix?: string;
}

export interface NativeChainScope extends NativeChainScopeFields {
  scopeId: string;
}

/**
 * One immutable upstream-chain node. `native` is the target-protocol canonical
 * chain segment; `visible` is the exact client-visible projection of it.
 * `links[i]` points at the native item that backs visible item `i` (-1 when a
 * visible item has no native overlay). Unlinked native items are opaque state
 * the client never saw and are restored at their native position.
 */
export interface NativeChainNode {
  v: 1;
  seq: number;
  createdAt: number;
  native: InputItem[];
  visible: InputItem[];
  links?: number[];
  opaqueCount: number;
  digest: string;
}

export interface NativeChainNodeDraft {
  createdAt?: number;
  native: InputItem[];
  visible: InputItem[];
  links?: number[];
  opaqueCount?: number;
}

export interface NativeChainSnapshot {
  v: 1;
  scope: NativeChainScope;
  principalHash: string;
  sessionHash: string;
  nodes: NativeChainNode[];
  trimmed: boolean;
  updatedAt: number;
}

export interface NativeChainReadResult {
  snapshot: NativeChainSnapshot | null;
  revision: number;
  incarnation: number;
}
