import type { InputItem, ProtocolId } from '../ir/types.js';
import { stripForeignOpaqueState } from '../ir/opaque-state.js';
import { canonicalToolArgs } from '../ir/tool-identity.js';
import {
  buildLinks,
  copyInputItems,
  draftFromClientItems,
  isOptionalReasoning,
  normalizeVisibleInput,
  opaqueItemCount,
  projectNativeChainToInbound,
  visibleChainsMatch,
  visibleItemEqual,
  withoutSystemItems,
} from './visible.js';
import { nativeChainCanonicalJson, sha256Hex } from './scope.js';
import type {
  NativeChainNode,
  NativeChainNodeDraft,
  NativeChainSnapshot,
  NativeChainOutcome,
} from './types.js';

const NODE_VERSION = 1 as const;

function nodeDigestOf(node: Pick<NativeChainNode, 'seq' | 'createdAt' | 'native' | 'visible' | 'links' | 'opaqueCount'>): string {
  return sha256Hex(nativeChainCanonicalJson({
    v: NODE_VERSION,
    seq: node.seq,
    createdAt: node.createdAt,
    native: node.native,
    visible: node.visible,
    ...(node.links ? { links: node.links } : {}),
    opaqueCount: node.opaqueCount,
  }));
}

export function materializeNode(draft: NativeChainNodeDraft, seq: number, now: number): NativeChainNode {
  const base = {
    v: NODE_VERSION,
    seq,
    createdAt: draft.createdAt ?? now,
    native: draft.native,
    visible: draft.visible,
    ...(draft.links ? { links: draft.links } : {}),
    opaqueCount: draft.opaqueCount ?? opaqueItemCount(draft.native),
  };
  return { ...base, digest: nodeDigestOf(base) };
}

export function verifyNode(node: NativeChainNode): boolean {
  if (!node || node.v !== NODE_VERSION) return false;
  if (!Array.isArray(node.native) || !Array.isArray(node.visible)) return false;
  if (typeof node.digest !== 'string') return false;
  return nodeDigestOf(node) === node.digest;
}

export interface MatchNodeResult {
  consumed: number;
  /** node.visible index → absolute client index, or -1 when optional reasoning was omitted. */
  clientMap: number[];
}

/**
 * Match one snapshot node's visible projection against the client chain at
 * `start`. Optional reasoning may be absent on either side; a reasoning unit
 * present on both sides with different content is an edit and fails closed.
 */
export function matchVisibleNode(
  nodeVisible: InputItem[],
  client: InputItem[],
  start: number,
): MatchNodeResult | null {
  const clientMap = new Array<number>(nodeVisible.length).fill(-1);
  let i = 0;
  let j = start;
  while (i < nodeVisible.length) {
    const nodeItem = nodeVisible[i]!;
    if (j >= client.length) {
      if (!isOptionalReasoning(nodeItem)) return null;
      i++;
      continue;
    }
    const clientItem = client[j]!;
    if (visibleItemEqual(nodeItem, clientItem)) {
      clientMap[i] = j;
      i++;
      j++;
      continue;
    }
    if (isOptionalReasoning(nodeItem) && !isOptionalReasoning(clientItem)) {
      // The client dropped this visible reasoning unit; keep the native node.
      i++;
      continue;
    }
    if (isOptionalReasoning(clientItem) && !isOptionalReasoning(nodeItem)) {
      // The client re-added visible reasoning the snapshot did not record;
      // tolerate it as long as the surrounding visible chain is unchanged.
      j++;
      continue;
    }
    return null;
  }
  return { consumed: j - start, clientMap };
}

interface RetainedNode {
  node: NativeChainNode;
  clientMap: number[];
}

interface AlignResult {
  retained: RetainedNode[];
  /** Absolute index into the normalized client chain where the snapshot stopped matching. */
  clientCursor: number;
  droppedNativeItems: number;
}

function alignSnapshot(
  snapshot: NativeChainSnapshot | null,
  normalizedClient: InputItem[],
): AlignResult {
  if (!snapshot || snapshot.trimmed) {
    return {
      retained: [],
      clientCursor: 0,
      droppedNativeItems: snapshot
        ? snapshot.nodes.reduce((sum, node) => sum + node.native.length, 0)
        : 0,
    };
  }
  const retained: RetainedNode[] = [];
  let cursor = 0;
  let stopped = false;
  for (const node of snapshot.nodes) {
    if (stopped) break;
    const match = matchVisibleNode(node.visible, normalizedClient, cursor);
    if (!match) {
      stopped = true;
      break;
    }
    // A non-reasoning node is never allowed to consume zero visible units
    // unless it is legitimately empty.
    if (match.consumed === 0 && node.visible.some((item) => !isOptionalReasoning(item))) {
      stopped = true;
      break;
    }
    retained.push({ node, clientMap: match.clientMap });
    cursor += match.consumed;
  }
  const matchedIds = new Set(retained.map((entry) => entry.node.seq));
  const droppedNativeItems = snapshot.nodes
    .filter((node) => !matchedIds.has(node.seq))
    .reduce((sum, node) => sum + node.native.length, 0);
  return { retained, clientCursor: cursor, droppedNativeItems };
}

interface ExpectedUnit {
  visible: InputItem;
  overlay?: InputItem;
  pre: InputItem[];
  nativeOnly?: boolean;
}

function sameToolInvocation(
  candidate: Extract<InputItem, { type: 'tool_call' }>,
  visible: Extract<InputItem, { type: 'tool_call' }>,
): boolean {
  return candidate.name === visible.name
    && canonicalToolArgs(candidate.arguments) === canonicalToolArgs(visible.arguments);
}

function reasoningVisibleKey(item: Extract<InputItem, { type: 'reasoning' }>): string {
  // Wires without structured summaries render summary[] folded into text, so
  // compare the prompt-bearing text both representations project to.
  const text = [item.text, ...(item.summary ?? [])]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n');
  return nativeChainCanonicalJson({ text });
}

function structuralExpectedMatch(candidate: InputItem, visible: InputItem): boolean {
  if (candidate.type !== visible.type) return false;
  if (candidate.type === 'tool_result' && visible.type === 'tool_result') {
    return candidate.callId === visible.callId;
  }
  if (candidate.type === 'tool_call' && visible.type === 'tool_call') {
    return sameToolInvocation(candidate, visible);
  }
  if (candidate.type === 'message' && visible.type === 'message') {
    return candidate.role === visible.role;
  }
  if (candidate.type === 'reasoning' && visible.type === 'reasoning') return true;
  if (candidate.type === 'extension' && visible.type === 'extension') {
    return candidate.protocol === visible.protocol;
  }
  if (candidate.type === 'compaction' && visible.type === 'compaction') {
    return candidate.id === visible.id;
  }
  return candidate.type === visible.type;
}

function restoreCollapsedTextContent(
  nativeContent: Extract<InputItem, { type: 'message' }>['content'],
  candidateContent: Extract<InputItem, { type: 'message' }>['content'],
): Extract<InputItem, { type: 'message' }>['content'] | null {
  if (candidateContent.length !== 1) return null;
  const candidatePart = candidateContent[0]!;
  if (candidatePart.type !== 'text') return null;
  if (candidatePart.annotations?.length || candidatePart.logprobs?.length) return null;
  if (!nativeContent.every((part) => part.type === 'text')) return null;
  const joined = nativeContent
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('\n\n');
  if (joined !== candidatePart.text) return null;
  const restored = nativeContent.map((part) => ({ ...part })) as typeof nativeContent;
  if (candidatePart.cache) {
    const lastIndex = restored.length - 1;
    const last = restored[lastIndex]!;
    if (last.type === 'text') {
      restored[lastIndex] = { ...last, cache: candidatePart.cache };
    }
  }
  return restored;
}

function mergeNativeOverlay(native: InputItem, candidate: InputItem): InputItem {
  const merged = { ...(native as object), ...(candidate as object) } as InputItem;
  if (native.type === 'reasoning' && candidate.type === 'reasoning') {
    if (reasoningVisibleKey(native) !== reasoningVisibleKey(candidate)) {
      return candidate;
    }
    // The native item is the replay representation for the target wire; keep
    // its text/summary split and opaque state instead of merging the inbound's
    // folded text on top (which would duplicate summary content on replay).
    // Return a detached copy so downstream wire adapters cannot mutate the
    // snapshot store's in-memory node objects.
    return copyInputItems([native])[0]!;
  }
  if (native.type === 'tool_call' && candidate.type === 'tool_call') {
    if (!sameToolInvocation(candidate, native)) {
      const { signature: _signature, issuer: _issuer, ...nativeVisible } = native;
      return { ...nativeVisible, ...candidate } as InputItem;
    }
    // Reminted correlation ids stay on the candidate so paired results still
    // match; native signature/issuer survive because the invocation is the same.
    return merged;
  }
  if (native.type !== 'message' || candidate.type !== 'message') return merged;
  if (native.content.length !== candidate.content.length) {
    const restored = restoreCollapsedTextContent(native.content, candidate.content);
    if (restored) return { ...merged, content: restored } as InputItem;
    return merged;
  }
  let restored = false;
  const content = candidate.content.map((part, index) => {
    const nativePart = native.content[index]!;
    if (part.type !== nativePart.type) return part;
    const candidateSignature = 'signature' in part ? part.signature : undefined;
    const nativeSignature = 'signature' in nativePart ? nativePart.signature : undefined;
    if (candidateSignature || !nativeSignature) return part;
    const withoutSignature = (value: typeof part): unknown => {
      const { signature: _signature, ...rest } = value as typeof part & { signature?: string };
      return rest;
    };
    if (nativeChainCanonicalJson(withoutSignature(nativePart)) !== nativeChainCanonicalJson(withoutSignature(part))) {
      return part;
    }
    restored = true;
    return { ...part, signature: nativeSignature } as typeof part;
  });
  return restored ? { ...merged, content } as InputItem : merged;
}

function nodeLinks(node: NativeChainNode): number[] {
  if (Array.isArray(node.links) && node.links.length === node.visible.length) return node.links;
  return buildLinks(node.native, node.visible);
}

function buildExpectedUnits(
  retained: RetainedNode[],
  normalizedTail: InputItem[],
): ExpectedUnit[] {
  const expected: ExpectedUnit[] = [];
  let pendingNative: InputItem[] = [];

  for (const { node } of retained) {
    const links = nodeLinks(node);
    const linkedNative = new Set<number>();
    for (const link of links) if (link >= 0) linkedNative.add(link);
    let nativeCursor = 0;
    for (let vi = 0; vi < node.visible.length; vi++) {
      const link = links[vi] ?? -1;
      const pre: InputItem[] = [];
      if (pendingNative.length) {
        pre.push(...pendingNative);
        pendingNative = [];
      }
      if (link >= 0) {
        for (let ni = nativeCursor; ni < link; ni++) {
          if (!linkedNative.has(ni)) pre.push(node.native[ni]!);
        }
        if (link >= nativeCursor) nativeCursor = link + 1;
        expected.push({
          visible: node.visible[vi]!,
          overlay: node.native[link],
          pre,
        });
      } else {
        expected.push({ visible: node.visible[vi]!, pre });
      }
    }
    for (let ni = nativeCursor; ni < node.native.length; ni++) {
      if (!linkedNative.has(ni)) pendingNative.push(node.native[ni]!);
    }
    // Do not leak pending items past this node's final visible unit: they must
    // be emitted before the next node's first unit (or appended at the end).
  }
  for (const tail of normalizedTail) {
    const pre = pendingNative.length ? pendingNative : [];
    pendingNative = [];
    expected.push({ visible: tail, pre });
  }
  if (pendingNative.length) {
    // Native-only tail (for example an opaque reasoning item with no visible
    // counterpart) has to reach the upstream chain after the last visible unit.
    expected.push({
      visible: { type: 'extension', protocol: '__native_only__', payload: null },
      pre: pendingNative,
      overlay: undefined,
      nativeOnly: true,
    } as ExpectedUnit);
  }
  return expected;
}

export interface AttachNativeChainOptions {
  inboundWire: string;
  targetProtocol?: ProtocolId;
  clientInput: InputItem[];
  snapshot?: NativeChainSnapshot | null;
  candidateInput: InputItem[];
  now?: number;
}

export interface AttachNativeChainResult {
  input: InputItem[];
  baseNodes: NativeChainNode[];
  restoredItems: number;
  droppedNativeItems: number;
  outcome: NativeChainOutcome;
  reason?: string;
  committedCandidates: boolean;
}

/**
 * Project the frozen client-visible chain onto the candidate's compressed
 * input and overlay target-native opaque state where the visible prefix still
 * matches. Fail-closed: any projection/alignment/loopback mismatch drops the
 * snapshot and rebases on the client chain, leaving the candidate untouched.
 */
export function attachNativeChain(options: AttachNativeChainOptions): AttachNativeChainResult {
  const { inboundWire, clientInput, candidateInput } = options;
  const now = options.now ?? Date.now();
  const snapshot = options.snapshot ?? null;
  const normalizedClient = normalizeVisibleInput(clientInput, inboundWire);
  if (!normalizedClient) {
    return {
      input: candidateInput,
      baseNodes: [],
      restoredItems: 0,
      droppedNativeItems: snapshot ? snapshot.nodes.reduce((sum, node) => sum + node.native.length, 0) : 0,
      outcome: 'failed',
      reason: 'projection_failed',
      committedCandidates: false,
    };
  }
  const filteredClient = withoutSystemItems(clientInput);
  const nativeClientInput = options.targetProtocol
    ? stripForeignOpaqueState(filteredClient, options.targetProtocol)
    : filteredClient;
  if (filteredClient.length !== normalizedClient.length) {
    const base = draftFromClientItems(nativeClientInput, normalizedClient);
    return {
      input: candidateInput,
      baseNodes: base.map((draft, index) => materializeNode(draft, index + 1, now)),
      restoredItems: 0,
      droppedNativeItems: snapshot ? snapshot.nodes.reduce((sum, node) => sum + node.native.length, 0) : 0,
      outcome: snapshot ? 'rebased' : 'initialized',
      reason: 'projection_item_count',
      committedCandidates: true,
    };
  }

  const aligned = alignSnapshot(snapshot, normalizedClient);
  const tailOriginal = filteredClient.slice(aligned.clientCursor);
  const tailNormalized = normalizedClient.slice(aligned.clientCursor);
  const nativeTailOriginal = options.targetProtocol
    ? stripForeignOpaqueState(tailOriginal, options.targetProtocol)
    : tailOriginal;
  const tailDrafts = draftFromClientItems(nativeTailOriginal, tailNormalized);
  let nextSeq = Math.max(0, ...aligned.retained.map((entry) => entry.node.seq));
  const tailMaterialized = tailDrafts.map((draft) => materializeNode(draft, ++nextSeq, now));
  const retainedNodes = aligned.retained.map((entry) => entry.node);
  const baseNodes = [...retainedNodes, ...tailMaterialized];
  const droppedNativeItems = aligned.droppedNativeItems;

  if (!snapshot) {
    return {
      input: candidateInput,
      baseNodes,
      restoredItems: 0,
      droppedNativeItems,
      outcome: 'initialized',
      committedCandidates: true,
    };
  }

  if (!aligned.retained.length) {
    return {
      input: candidateInput,
      baseNodes,
      restoredItems: 0,
      droppedNativeItems,
      outcome: 'rebased',
      reason: snapshot.trimmed ? 'trimmed' : 'prefix_mismatch',
      committedCandidates: true,
    };
  }

  // Loopback proof: render the native chain through the inbound surface's own
  // output projection and require it to equal what the client re-sent.
  const nativeAll = baseNodes.flatMap((node) => node.native);
  const loopback = projectNativeChainToInbound(nativeAll, inboundWire);
  if (!loopback || !visibleChainsMatch(loopback, normalizedClient, { ignoreOpaque: true })) {
    const fresh = draftFromClientItems(nativeClientInput, normalizedClient).map((draft, index) =>
      materializeNode(draft, index + 1, now));
    return {
      input: candidateInput,
      baseNodes: fresh,
      restoredItems: 0,
      droppedNativeItems: snapshot.nodes.reduce((sum, node) => sum + node.native.length, 0),
      outcome: 'rebased',
      reason: 'loopback_mismatch',
      committedCandidates: true,
    };
  }

  const expected = buildExpectedUnits(aligned.retained, tailNormalized);
  const transformed = new Map<number, InputItem[]>();
  const candidateFlatIndices: number[] = [];
  for (let index = 0; index < candidateInput.length; index++) {
    const item = candidateInput[index]!;
    if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) continue;
    candidateFlatIndices.push(index);
  }
  let expectedIndex = 0;
  let restoredItems = 0;
  const emitStandalone = (items: InputItem[], bucket: InputItem[]): void => {
    for (const item of items) {
      bucket.push(item);
      if (opaqueItemCount([item]) > 0) restoredItems++;
    }
  };
  for (const originalIndex of candidateFlatIndices) {
    const candidate = candidateInput[originalIndex]!;
    const emitted: InputItem[] = [];
    while (expectedIndex < expected.length) {
      const unit = expected[expectedIndex]!;
      const nativeOnly = unit.nativeOnly === true;
      if (nativeOnly) {
        emitStandalone(unit.pre, emitted);
        expectedIndex++;
        continue;
      }
      if (structuralExpectedMatch(candidate, unit.visible)) {
        emitStandalone(unit.pre, emitted);
        if (unit.overlay) {
          const merged = mergeNativeOverlay(unit.overlay, candidate);
          emitted.push(merged);
          if (opaqueItemCount([merged]) > 0) restoredItems++;
        } else {
          emitted.push(candidate);
        }
        expectedIndex++;
        break;
      }
      if (isOptionalReasoning(unit.visible)) {
        emitStandalone(unit.pre, emitted);
        if (unit.overlay) emitStandalone([unit.overlay], emitted);
        expectedIndex++;
        continue;
      }
      // A synthetic/extra candidate item (tool-pairing, repair) is preserved
      // untouched; expected matching continues with the next client unit.
      emitted.push(candidate);
      break;
    }
    if (!emitted.length) emitted.push(candidate);
    transformed.set(originalIndex, emitted);
  }
  // Remaining expected units: optional reasoning native state is restored;
  // repaired-away visible units are not re-injected.
  const trailing: InputItem[] = [];
  while (expectedIndex < expected.length) {
    const unit = expected[expectedIndex]!;
    const nativeOnly = unit.nativeOnly === true;
    emitStandalone(unit.pre, trailing);
    if (nativeOnly) {
      expectedIndex++;
      continue;
    }
    if (isOptionalReasoning(unit.visible) && unit.overlay) {
      emitStandalone([unit.overlay], trailing);
    }
    expectedIndex++;
  }

  const output: InputItem[] = [];
  for (let index = 0; index < candidateInput.length; index++) {
    const mapped = transformed.get(index);
    if (mapped) output.push(...mapped);
    else output.push(candidateInput[index]!);
  }
  output.push(...trailing);

  return {
    input: output,
    baseNodes,
    restoredItems,
    droppedNativeItems,
    outcome: 'attached',
    committedCandidates: true,
  };
}
