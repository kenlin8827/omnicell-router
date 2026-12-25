import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WarnThrottle } from '../observability/warn-throttle.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import {
  DEFAULT_RESPONSES_CHAIN_MAX_MEMORY_MB,
  DEFAULT_RESPONSES_CHAIN_MAX_PINNED_CHAINS,
  DEFAULT_RESPONSES_CHAIN_MAX_TOTAL_MB,
  DEFAULT_RESPONSES_CHAIN_RETENTION_DAYS,
} from '../config/defaults.js';
import type { ResponsesChainConfig } from '../config/types.js';
import type { CompactionItem, InputItem, OutputItem, ResponsesCompactionOrigin } from '../ir/types.js';
import type { ChatCompletionResponse, ChatMessage } from '../types/openai.js';
import { chatRequestToIR, chatResponseToIR } from '../ir/adapters/openai-chat.js';

/**
 * Gateway-owned Responses conversation tree. Every node stores canonical input
 * and output items, so continuation works across providers without reducing
 * reasoning, multimodal tool output or item ids to Chat Completions messages.
 *
 * Sized for 100–256+ concurrent sessions:
 * - `BOOT_WARM_NODES` keeps cold boot instant by warming only the tail window;
 * - `HOT_NODES` holds unpinned first-turn tails across hundreds of concurrent
 *   conversations until their first continuation pins the chain;
 * - `DEFAULT_RESPONSES_CHAIN_MAX_PINNED_CHAINS` (256) + `maxMemoryBytes` (256 MiB)
 *   keep every active concurrent chain resident in memory with zero cold disk
 *   reads while capping heap growth under oversized tool outputs.
 */
const MAX_NODES = 65_536;
const BOOT_WARM_NODES = 100;
const HOT_NODES = 512;
const PINNED_CHAIN_LIMIT = DEFAULT_RESPONSES_CHAIN_MAX_PINNED_CHAINS;
const PINNED_NODE_BUDGET = 65_536;
const DEFAULT_MAX_MEMORY_BYTES = DEFAULT_RESPONSES_CHAIN_MAX_MEMORY_MB * 1024 * 1024;
const MAX_AGE_MS = DEFAULT_RESPONSES_CHAIN_RETENTION_DAYS * 24 * 60 * 60 * 1000;
/**
 * Warn-only per-node size threshold (ADR-0050 §5). A node above it is still
 * persisted: the node is already in memory, and dropping it from the recovery
 * log would silently break `previous_response_id` chains on restart. Real
 * compaction turns carry ~112KiB blobs plus the expanded history, so the
 * default leaves headroom while still flagging pathological growth.
 */
const DEFAULT_MAX_NODE_BYTES = 1024 * 1024;
/**
 * Disk budget of the recovery log (4 GiB soft, 6 GiB hard), sized for hundreds
 * of concurrent sessions across a 7-day rolling window.
 */
const DEFAULT_MAX_TOTAL_MB = DEFAULT_RESPONSES_CHAIN_MAX_TOTAL_MB;
const COMPACT_EVERY_APPENDS = 1000;
/**
 * A session active within this window is never evicted for budget reasons. The
 * budget is then SOFT up to `HARD_CAP_FACTOR`: live conversations outrank the
 * disk target, and only past the hard cap does the least recently active of
 * them go (loudly).
 */
const ACTIVE_PROTECT_MS = 24 * 60 * 60 * 1000;
const HARD_CAP_FACTOR = 1.5;
/** Chunk size of the boot-time log scan; memory stays bounded however large the log is. */
const LOG_SCAN_CHUNK_BYTES = 8 * 1024 * 1024;
/** Buffered write size when compaction rewrites the log. */
const COMPACT_WRITE_BYTES = 4 * 1024 * 1024;

export interface RespNode {
  v: 3;
  id: string;
  parent: string | null;
  sessionId: string;
  /** Authenticated principal owning this node; absent on older records. */
  owner?: string;
  model: string;
  input: InputItem[];
  output: OutputItem[];
  compactionOrigin?: ResponsesCompactionOrigin;
  /** Fingerprints only, for standalone compact results whose contents we do not retain. */
  compactionKeys?: string[];
  createdAt: number;
}

export interface RespStorePersistenceOptions {
  filePath: string;
  /** Warn threshold, not a persistence cutoff — oversized nodes are still written. */
  maxNodeBytes?: number;
  maxTotalMB?: number;
  /** Idle retention in days, measured from the session's most recent activity (default 7). */
  retentionDays?: number;
  /** Resident node memory budget in MiB (default 256); LRU-unpins cold chains when exceeded. */
  maxMemoryMB?: number;
  /** Concurrent chains kept pinned in memory (default 256). */
  maxPinnedChains?: number;
}

export interface RespStoreReplayStats {
  loaded: number;
  expired: number;
  malformed: number;
  oversized: number;
  /** The log exists but could not be read: this process runs memory-only. */
  recoveryDisabled?: boolean;
}

interface DiskNode {
  offset: number;
  bytes: number;
  createdAt: number;
  sessionId: string;
  owner?: string;
  parent: string | null;
  /** The node carries a compaction barrier: a rebuild never reads past it. */
  barrier: boolean;
}

function diskEntryOf(node: RespNode, offset: number, bytes: number): DiskNode {
  return {
    offset, bytes, createdAt: node.createdAt, sessionId: node.sessionId, owner: node.owner, parent: node.parent,
    barrier: mostRecentBarrierIndex([...node.input, ...node.output]) >= 0,
  };
}

interface PersistState {
  filePath: string;
  maxNodeBytes: number;
  maxTotalBytes: number;
  writeChain: Promise<void>;
  appendsSinceCompact: number;
  fileBytes: number;
  compactPromise: Promise<void> | null;
  compactDirty: boolean;
  /** Lifetime counters surfaced through `stats()` for the operator. */
  evictedSessions: number;
  prunedBehindBarrier: number;
  index: Map<string, DiskNode>;
  pending: Map<string, RespNode>;
}

/**
 * Visit every newline-terminated record of the log (and a trailing unterminated
 * one) without ever holding more than one chunk plus one record in memory.
 * `bytes` includes the terminating newline when there is one.
 */
function forEachLogRecord(
  fd: number,
  size: number,
  visit: (line: Buffer, offset: number, bytes: number) => void,
): void {
  const chunk = Buffer.allocUnsafe(LOG_SCAN_CHUNK_BYTES);
  let carry: Buffer[] = [];
  let carryBytes = 0;
  let lineStart = 0;
  let pos = 0;
  while (pos < size) {
    const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
    if (n <= 0) break;
    const view = chunk.subarray(0, n);
    let from = 0;
    for (;;) {
      const nl = view.indexOf(10, from);
      if (nl === -1) break;
      const tail = view.subarray(from, nl + 1);
      const bytes = carryBytes + tail.length;
      const line = carry.length > 0 ? Buffer.concat([...carry, tail], bytes) : tail;
      visit(line, lineStart, bytes);
      lineStart += bytes;
      carry = [];
      carryBytes = 0;
      from = nl + 1;
    }
    if (from < n) {
      // The chunk is reused: copy the partial record out of it.
      carry.push(Buffer.from(view.subarray(from, n)));
      carryBytes += n - from;
    }
    pos += n;
  }
  if (carryBytes > 0) visit(Buffer.concat(carry, carryBytes), lineStart, carryBytes);
}

export function newResponseId(): string {
  return 'resp_' + crypto.randomBytes(12).toString('hex');
}

function extensionPayloadType(item: InputItem | OutputItem): string | undefined {
  if (item.type !== 'extension' || item.protocol !== 'openai-responses' || item.wireExact) return undefined;
  const p = item.payload;
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return undefined;
  const t = (p as Record<string, unknown>).type;
  return typeof t === 'string' ? t : undefined;
}

/** True for a compaction barrier in either representation: the first-class
 * item, or a legacy extension catch-all slot (ADR-0050 §3 read-time). */
export function compactionFingerprint(item: unknown): string | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const wire = item as Record<string, unknown>;
  const payload = wire.type === 'extension' && wire.protocol === 'openai-responses' ? wire.payload : wire;
  if (!payload || typeof payload !== 'object') return undefined;
  const flat = payload as Record<string, unknown>;
  const blob = flat.type === 'compaction' && typeof flat.encrypted_content === 'string' ? flat.encrypted_content : undefined;
  return blob ? crypto.createHash('sha256').update(blob).digest('hex') : undefined;
}

export function isCompactionBarrier(item: InputItem | OutputItem): boolean {
  return item.type === 'compaction' || extensionPayloadType(item) === 'compaction';
}

/** True for the trailing `compaction_trigger` directive (native v2). */
export function isCompactionTrigger(item: InputItem | OutputItem): boolean {
  return item.type !== 'compaction' && extensionPayloadType(item) === 'compaction_trigger';
}

/** Index of the most recent compaction barrier, or -1 when none is present. */
export function mostRecentBarrierIndex<T extends InputItem | OutputItem>(input: readonly T[]): number {
  let last = -1;
  for (let i = 0; i < input.length; i += 1) {
    if (isCompactionBarrier(input[i]!)) last = i;
  }
  return last;
}

/**
 * ADR-0050 §3: keep everything from the most recent barrier ONWARDS — a reader
 * truncates AT a compaction item (the barrier itself stays, it carries the
 * summary) and never crosses back before it.
 */
export function truncateAtMostRecentBarrier<T extends InputItem>(input: T[]): T[] {
  const last = mostRecentBarrierIndex(input);
  return last >= 0 ? input.slice(last) : input;
}

/** Drop stored `compaction_trigger` directives on REPLAY only (ADR-0050:114):
 * replaying a directive re-triggers compaction every turn. */
function dropCompactionTriggers(input: InputItem[]): InputItem[] {
  return input.filter((item) => !isCompactionTrigger(item));
}

/** Promote a legacy extension-slot compaction item to first-class (idempotent). */
function promoteCompaction<T extends InputItem | OutputItem>(item: T): T | CompactionItem {
  if (item.type !== 'extension' || item.protocol !== 'openai-responses' || item.wireExact) return item;
  const p = item.payload;
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return item;
  const rec = p as Record<string, unknown>;
  if (rec.type !== 'compaction') return item;
  const { id, encrypted_content, internal_chat_message_metadata_passthrough } = rec;
  const payload: Record<string, unknown> = { ...rec };
  delete payload.type;
  delete payload.id;
  delete payload.encrypted_content;
  delete payload.internal_chat_message_metadata_passthrough;
  return {
    type: 'compaction',
    ...(typeof id === 'string' ? { id } : {}),
    ...(typeof encrypted_content === 'string' ? { encrypted_content } : {}),
    ...(internal_chat_message_metadata_passthrough !== undefined
      ? { internal_chat_message_metadata_passthrough }
      : {}),
    payload,
  };
}

/**
 * ADR-0050 §3: PERMANENT read-time normalizer. Nodes persisted before
 * compaction became first-class stored the blob in the extension catch-all;
 * promote those items on every load. It is not a migration step to delete
 * later — the raw payload fields survive verbatim, only the carrier slot
 * changes, and the promotion is idempotent for already-normalized nodes.
 */
function normalizeNode(node: RespNode): RespNode {
  return {
    ...node,
    v: 3,
    input: node.input.map(promoteCompaction),
    output: node.output.map(promoteCompaction),
  };
}

/** Explicit v1 recovery-log migration; the live store is IR-only. */
function nodeFromJson(raw: unknown): RespNode | null {
  const n = raw as Omit<Partial<RespNode>, 'v'> & {
    /** On disk this is a version NUMBER; v2 lines predate the v3 literal type. */
    v?: number;
    assistant?: { role: 'assistant'; content: string; tool_calls?: unknown[]; reasoning_content?: string; refusal?: string };
  };
  if (!n || typeof n.id !== 'string' || (n.parent !== null && typeof n.parent !== 'string') ||
    typeof n.sessionId !== 'string' || typeof n.model !== 'string' || typeof n.createdAt !== 'number' ||
    !Array.isArray(n.input)) return null;
  if (n.v === 2 || n.v === 3) {
    if (!Array.isArray(n.output)) return null;
    return normalizeNode({ ...n, v: 3 } as RespNode);
  }
  if (!n.assistant || n.assistant.role !== 'assistant' || typeof n.assistant.content !== 'string') return null;
  try {
    const input = chatRequestToIR({
      model: n.model, stream: false, messages: n.input as unknown as ChatMessage[],
    }).input;
    const legacy: ChatCompletionResponse = {
      id: n.id, object: 'chat.completion', created: Math.floor(n.createdAt / 1000), model: n.model,
      choices: [{
        index: 0, finish_reason: 'stop',
        message: {
          role: 'assistant', content: n.assistant.content,
          ...(n.assistant.tool_calls ? { tool_calls: n.assistant.tool_calls as ChatCompletionResponse['choices'][number]['message']['tool_calls'] } : {}),
          ...(n.assistant.reasoning_content ? { reasoning_content: n.assistant.reasoning_content } : {}),
          ...(n.assistant.refusal ? { refusal: n.assistant.refusal } : {}),
        },
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    return normalizeNode({
      v: 3, id: n.id, parent: n.parent, sessionId: n.sessionId, model: n.model,
      input, output: chatResponseToIR(legacy).output, createdAt: n.createdAt,
    });
  } catch {
    return null;
  }
}

function estimateItemBytes(item: InputItem | OutputItem): number {
  let bytes = 96;
  if (item.type === 'message' || item.type === 'tool_result') {
    for (const part of item.content) {
      if ('text' in part && typeof part.text === 'string') bytes += Buffer.byteLength(part.text);
      else if ('data' in part && typeof part.data === 'string') bytes += part.data.length;
      else if ('url' in part && typeof part.url === 'string') bytes += part.url.length;
      else bytes += 64;
    }
    return bytes;
  }
  if (item.type === 'reasoning') {
    if (item.text) bytes += Buffer.byteLength(item.text);
    if (item.signature) bytes += item.signature.length;
    if (item.encrypted) bytes += item.encrypted.length;
    if (item.summary) for (const s of item.summary) bytes += Buffer.byteLength(s);
    return bytes;
  }
  if (item.type === 'tool_call') {
    bytes += item.name.length + Buffer.byteLength(item.arguments);
    if (item.signature) bytes += item.signature.length;
    return bytes;
  }
  if (item.type === 'compaction' && item.encrypted_content) {
    return bytes + item.encrypted_content.length;
  }
  return bytes + 128;
}

function estimateNodeBytes(node: RespNode): number {
  let bytes = 160 + node.id.length + node.sessionId.length + node.model.length;
  for (const item of node.input) bytes += estimateItemBytes(item);
  for (const item of node.output) bytes += estimateItemBytes(item);
  return bytes;
}

export class RespStore {
  private nodes = new Map<string, RespNode>();
  private nodeBytes = new Map<string, number>();
  private residentBytes = 0;
  private compactionOrigins = new Map<string, { id: string; createdAt: number; origin: ResponsesCompactionOrigin }>();
  private pinnedChains = new Map<string, { ids: string[]; sessionId: string }>();
  private pinnedRefs = new Map<string, number>();
  private pinnedTotal = 0;
  private maxPinnedChains = PINNED_CHAIN_LIMIT;
  private maxMemoryBytes = DEFAULT_MAX_MEMORY_BYTES;
  private holdEviction = false;
  private persist?: PersistState;
  private readonly warns = new WarnThrottle();
  private retentionMs = MAX_AGE_MS;
  /**
   * Most recent activity time per session. Retention and eviction order are
   * measured from here, not from each node's own `createdAt`: a chain is only
   * usable while EVERY ancestor resolves, so a live conversation must never
   * lose its early nodes to a per-node clock while it is still active.
   */
  private sessionActive = new Map<string, number>();

  private putResidentNode(node: RespNode, knownBytes?: number): void {
    const prevBytes = this.nodeBytes.get(node.id);
    if (prevBytes !== undefined) {
      this.residentBytes -= prevBytes;
      this.nodes.delete(node.id);
    }
    const bytes = knownBytes ?? estimateNodeBytes(node);
    this.nodes.set(node.id, node);
    this.nodeBytes.set(node.id, bytes);
    this.residentBytes += bytes;
  }

  private updateResidentNodeBytes(id: string, exactBytes: number): void {
    const prev = this.nodeBytes.get(id);
    if (prev === undefined) return;
    this.residentBytes += exactBytes - prev;
    this.nodeBytes.set(id, exactBytes);
  }

  private deleteResidentNode(id: string): boolean {
    if (!this.nodes.delete(id)) return false;
    const bytes = this.nodeBytes.get(id) ?? 0;
    this.nodeBytes.delete(id);
    this.residentBytes = Math.max(0, this.residentBytes - bytes);
    return true;
  }

  private clearResidentNodes(): void {
    this.nodes.clear();
    this.nodeBytes.clear();
    this.residentBytes = 0;
  }

  private noteActivity(sessionId: string, ts: number): void {
    if (!sessionId) return;
    if (ts > (this.sessionActive.get(sessionId) ?? 0)) this.sessionActive.set(sessionId, ts);
  }

  private isExpired(sessionId: string, createdAt: number, now = Date.now()): boolean {
    const active = sessionId ? Math.max(this.sessionActive.get(sessionId) ?? 0, createdAt) : createdAt;
    return now - active > this.retentionMs;
  }

  public append(node: RespNode): void {
    this.noteActivity(node.sessionId, node.createdAt);
    this.putResidentNode(node);
    this.indexCompaction(node);
    // Advance an already-pinned live chain in place so 256 concurrent appends
    // cannot evict a peer conversation's freshly minted tail before its next turn.
    if (this.persist && node.parent) {
      const parentPin = this.pinnedChains.get(node.parent);
      if (parentPin && parentPin.sessionId === node.sessionId) {
        this.pinChain(node.id, [...parentPin.ids, node.id], node.sessionId);
      }
    }
    this.persistAppend(node);
    this.sweep(node.id);
  }

  private indexCompaction(node: RespNode): void {
    if (!node.compactionOrigin) return;
    const keys = node.compactionKeys ?? node.output.flatMap(item => {
      const key = compactionFingerprint(item);
      return key ? [key] : [];
    });
    for (const key of keys) {
      this.compactionOrigins.set(`${node.owner ?? ''}\0${key}`, { id: node.id, createdAt: node.createdAt, origin: node.compactionOrigin });
      if (this.compactionOrigins.size > MAX_NODES) {
        const oldest = this.compactionOrigins.keys().next().value;
        if (oldest !== undefined) this.compactionOrigins.delete(oldest);
      }
    }
  }

  public compactionOriginOf(input: readonly InputItem[], owner = ''): ResponsesCompactionOrigin | undefined {
    for (let index = input.length - 1; index >= 0; index--) {
      const key = compactionFingerprint(input[index]);
      if (!key) continue;
      // An origin indexed before ownership existed carries the empty-owner
      // namespace; it is unattributable, so it still answers (legacy row).
      const tracked = this.compactionOrigins.get(`${owner}\0${key}`) ?? this.compactionOrigins.get(`\0${key}`);
      return tracked && Date.now() - tracked.createdAt <= this.retentionMs
        && (this.nodes.has(tracked.id) || this.persist?.index.has(tracked.id) || this.persist?.pending.has(tracked.id))
        ? tracked.origin : undefined;
    }
    return undefined;
  }

  public get(id: string): RespNode | undefined {
    return this.readNode(id);
  }

  /**
   * Read isolation: ownership is EVIDENCE, never a requirement. A node that
   * positively names another principal is refused; `undefined` is a
   * pre-ownership legacy row and answers any principal so an upgrade never
   * breaks an in-flight `previous_response_id` chain. `'anonymous'` represents
   * an unauthenticated transport and stays isolated from named keys on read.
   */
  private static ownedBy(recorded: string | undefined, owner: string | undefined): boolean {
    return recorded === undefined || owner === undefined || recorded === owner;
  }

  /**
   * Delete attribution: aligned with `archive-ownership.ts`, `snapshot/store.ts`,
   * `native-chain/store.ts`, and `trace/persist.ts`. Both pre-ownership
   * (`undefined`) and unauthenticated (`'anonymous'`) nodes are unattributable:
   * they never block a named principal's deletion and are purged with it.
   */
  private static deletableBy(recorded: string | undefined, owner: string | undefined): boolean {
    return recorded === undefined || recorded === 'anonymous' || owner === undefined || recorded === owner;
  }

  /** Return a node unless it positively names a principal other than `owner`. */
  public getOwned(id: string, owner: string): RespNode | undefined {
    const node = this.readNode(id);
    return node && RespStore.ownedBy(node.owner, owner) ? node : undefined;
  }

  /** Whether a session has any retained node belonging to this principal. */
  public hasSessionForOwner(sessionId: string, owner: string): boolean {
    for (const node of this.nodes.values()) if (node.sessionId === sessionId && node.owner === owner) return true;
    for (const node of this.persist?.pending.values() ?? []) if (node.sessionId === sessionId && node.owner === owner) return true;
    for (const node of this.persist?.index.values() ?? []) if (node.sessionId === sessionId && node.owner === owner) return true;
    return false;
  }

  /** Whether a session has any retained node under any owner (including anonymous/legacy). */
  public hasSessionForAnyOwner(sessionId: string): boolean {
    for (const node of this.nodes.values()) if (node.sessionId === sessionId) return true;
    for (const node of this.persist?.pending.values() ?? []) if (node.sessionId === sessionId) return true;
    for (const entry of this.persist?.index.values() ?? []) if (entry.sessionId === sessionId) return true;
    return false;
  }

  /** Distinct attributed owners (excluding legacy `undefined` and `'anonymous'`) for a session. */
  public sessionOwners(sessionId: string): Set<string> {
    const owners = new Set<string>();
    const add = (recorded: string | undefined) => {
      if (recorded && recorded !== 'anonymous') owners.add(recorded);
    };
    for (const node of this.nodes.values()) if (node.sessionId === sessionId) add(node.owner);
    for (const node of this.persist?.pending.values() ?? []) if (node.sessionId === sessionId) add(node.owner);
    for (const entry of this.persist?.index.values() ?? []) if (entry.sessionId === sessionId) add(entry.owner);
    return owners;
  }

  /** Only a node that positively names ANOTHER named principal blocks a deletion. */
  public hasSessionForOtherOwner(sessionId: string, owner: string): boolean {
    const blocks = (recorded: string | undefined) => !RespStore.deletableBy(recorded, owner);
    for (const node of this.nodes.values()) if (node.sessionId === sessionId && blocks(node.owner)) return true;
    for (const node of this.persist?.pending.values() ?? []) if (node.sessionId === sessionId && blocks(node.owner)) return true;
    for (const entry of this.persist?.index.values() ?? []) if (entry.sessionId === sessionId && blocks(entry.owner)) return true;
    return false;
  }

  private readNode(id: string, sharedFd?: { fd: number | undefined }): RespNode | undefined {
    const node = this.nodes.get(id);
    const p = this.persist;
    const hot = node ?? p?.pending.get(id);
    const now = Date.now();
    if (hot) {
      if (this.isExpired(hot.sessionId, hot.createdAt, now)) return undefined;
      this.noteActivity(hot.sessionId, now);
      if (node) {
        // Hit order is the eviction order: a node that keeps being read must
        // not be evicted while newer idle nodes stay put.
        const bytes = this.nodeBytes.get(id);
        this.nodes.delete(id);
        this.nodes.set(id, node);
        if (bytes !== undefined) {
          this.nodeBytes.delete(id);
          this.nodeBytes.set(id, bytes);
        }
      } else {
        // Re-admit a pending node into the resident map so a subsequent pinChain
        // accounts for its byte weight.
        this.putResidentNode(hot);
      }
      return hot;
    }
    const entry = p?.index.get(id);
    if (!p || !entry || this.isExpired(entry.sessionId, entry.createdAt, now)) return undefined;
    let ownFd: number | undefined;
    try {
      let fd = sharedFd?.fd;
      if (fd === undefined) {
        fd = fs.openSync(p.filePath, 'r');
        if (sharedFd) sharedFd.fd = fd;
        else ownFd = fd;
      }
      const data = Buffer.allocUnsafe(entry.bytes);
      if (fs.readSync(fd, data, 0, data.length, entry.offset) !== data.length) {
        this.warns.warn('resp-store-short-read',
          `[resp-store] recovery log ended inside node ${id}'s record — treating it as missing.`);
        return undefined;
      }
      const restored = nodeFromJson(JSON.parse(data.toString('utf8')));
      if (restored?.id !== id) return undefined;
      this.noteActivity(restored.sessionId, now);
      this.putResidentNode(restored, entry.bytes);
      this.sweep(id);
      return restored;
    } catch (err) {
      this.warns.warn('resp-store-read-failed', `[resp-store] cannot read a recovery node: ${(err as Error).message}`);
      return undefined;
    } finally {
      if (ownFd !== undefined) fs.closeSync(ownFd);
    }
  }

  public get size(): number {
    return this.nodes.size;
  }

  /**
   * Rebuild canonical history through the parent, preserving item boundaries.
   * ADR-0050 §3: the rebuild truncates AT the most recent compaction barrier —
   * a reader never crosses one — and drops replayed `compaction_trigger`
   * directives (:114), which would re-trigger compaction on every turn.
   */
  public buildInput(parentId: string, owner?: string): { sessionId: string; input: InputItem[]; compactionOrigin?: ResponsesCompactionOrigin } | null {
    const seen = new Set<string>();
    let sessionId: string | undefined;
    const sharedFd: { fd: number | undefined } = { fd: undefined };
    this.holdEviction = true;
    try {
      const parent = this.readNode(parentId, sharedFd);
      if (!parent || !RespStore.ownedBy(parent.owner, owner)) return null;
      sessionId = parent.sessionId;
      const segments: InputItem[][] = [];
      let cur = parent;
      let compactionOrigin: ResponsesCompactionOrigin | undefined;
      while (true) {
        if (seen.has(cur.id)) return null;
        seen.add(cur.id);
        const items = [...cur.input, ...cur.output];
        const segment = truncateAtMostRecentBarrier(items);
        segments.push(segment);
        if (segment !== items) {
          compactionOrigin = cur.compactionOrigin;
          break;
        }
        if (!cur.parent) break;
        const previous = this.readNode(cur.parent, sharedFd);
        if (!previous || !RespStore.ownedBy(previous.owner, owner)) return null;
        cur = previous;
      }
      return {
        sessionId: parent.sessionId, input: dropCompactionTriggers(segments.reverse().flat()),
        ...(compactionOrigin ? { compactionOrigin } : {}),
      };
    } finally {
      if (sharedFd.fd !== undefined) {
        try {
          fs.closeSync(sharedFd.fd);
        } catch {
          // ignore close errors on a read-only handle
        }
      }
      this.holdEviction = false;
      if (this.persist && sessionId !== undefined) this.pinChain(parentId, [...seen], sessionId);
      this.sweep();
    }
  }

  /**
   * The newest resolved chain always stays resident; older chains are dropped
   * LRU once the pinned count, node budget or resident byte budget passes its
   * limits. Extending an already-pinned chain supersedes the ancestor tail in
   * place so one session never occupies O(turns) slots; sibling branches from
   * an earlier fork stay independently pinned.
   */
  private pinChain(tailId: string, ids: string[], sessionId: string): void {
    this.unpinChain(tailId);
    const idSet = new Set(ids);
    for (const [existingTail, entry] of [...this.pinnedChains]) {
      if (existingTail !== tailId && entry.sessionId === sessionId && idSet.has(existingTail)) {
        this.unpinChain(existingTail);
      }
    }
    for (const id of ids) this.pinnedRefs.set(id, (this.pinnedRefs.get(id) ?? 0) + 1);
    this.pinnedTotal += ids.length;
    this.pinnedChains.set(tailId, { ids, sessionId });
    for (const key of [...this.pinnedChains.keys()]) {
      if (key === tailId) break;
      if (
        this.pinnedChains.size <= this.maxPinnedChains &&
        this.pinnedTotal <= PINNED_NODE_BUDGET &&
        this.residentBytes <= this.maxMemoryBytes
      ) {
        break;
      }
      this.unpinChain(key);
      this.evictUnpinned();
    }
  }

  private unpinChain(tailId: string): void {
    const entry = this.pinnedChains.get(tailId);
    if (!entry) return;
    this.pinnedChains.delete(tailId);
    for (const id of entry.ids) {
      const refs = (this.pinnedRefs.get(id) ?? 1) - 1;
      if (refs > 0) this.pinnedRefs.set(id, refs);
      else this.pinnedRefs.delete(id);
    }
    this.pinnedTotal = Math.max(0, this.pinnedTotal - entry.ids.length);
  }

  private unpinSession(sessionId: string): void {
    for (const [tailId, entry] of [...this.pinnedChains]) {
      if (entry.sessionId === sessionId) this.unpinChain(tailId);
    }
  }

  /**
   * Reconcile in-memory resident nodes, pinned chains and session activity after
   * expiry or log compaction drops records: evicted sessions release their pin
   * slots, and unreachable pre-barrier ancestors are trimmed from pinned chains
   * so long-lived compacted sessions do not accumulate dead ancestors in RAM.
   */
  private pruneDroppedNodes(droppedIds: ReadonlySet<string>): void {
    if (droppedIds.size === 0) return;
    for (const id of droppedIds) this.deleteResidentNode(id);
    for (const [tailId, entry] of [...this.pinnedChains]) {
      if (droppedIds.has(tailId)) {
        this.unpinChain(tailId);
        continue;
      }
      let removedCount = 0;
      const surviving: string[] = [];
      for (const id of entry.ids) {
        if (droppedIds.has(id)) {
          removedCount += 1;
          const refs = (this.pinnedRefs.get(id) ?? 1) - 1;
          if (refs > 0) this.pinnedRefs.set(id, refs);
          else this.pinnedRefs.delete(id);
        } else {
          surviving.push(id);
        }
      }
      if (removedCount > 0) {
        this.pinnedTotal = Math.max(0, this.pinnedTotal - removedCount);
        if (surviving.length === 0) this.pinnedChains.delete(tailId);
        else entry.ids = surviving;
      }
    }
    if (this.sessionActive.size > 0) {
      const liveSessions = new Set<string>();
      for (const node of this.nodes.values()) if (node.sessionId) liveSessions.add(node.sessionId);
      if (this.persist) {
        for (const entry of this.persist.index.values()) if (entry.sessionId) liveSessions.add(entry.sessionId);
        for (const node of this.persist.pending.values()) if (node.sessionId) liveSessions.add(node.sessionId);
      }
      for (const sid of [...this.sessionActive.keys()]) {
        if (!liveSessions.has(sid)) this.sessionActive.delete(sid);
      }
    }
  }

  public purgeExpired(): void {
    const now = Date.now();
    const dropped = new Set<string>();
    for (const [id, node] of [...this.nodes]) {
      if (this.isExpired(node.sessionId, node.createdAt, now)) {
        dropped.add(id);
      }
    }
    for (const [key, source] of this.compactionOrigins) {
      if (now - source.createdAt > this.retentionMs) this.compactionOrigins.delete(key);
    }
    if (this.persist) {
      for (const [id, entry] of [...this.persist.index]) {
        if (!this.isExpired(entry.sessionId, entry.createdAt, now)) continue;
        this.persist.index.delete(id);
        dropped.add(id);
      }
      if (dropped.size > 0) void this.compact();
    }
    this.pruneDroppedNodes(dropped);
    for (const [sessionId, active] of [...this.sessionActive]) {
      if (now - active > this.retentionMs) {
        this.unpinSession(sessionId);
        this.sessionActive.delete(sessionId);
      }
    }
  }

  private sweep(protectId?: string): void {
    if (this.holdEviction) return;
    this.evictUnpinned(protectId);
  }

  private evictUnpinned(protectId?: string): void {
    const p = this.persist;
    const cap = p ? HOT_NODES : MAX_NODES;
    if (this.nodes.size <= cap && this.residentBytes <= this.maxMemoryBytes) return;
    // In persistent mode, only unload a node from RAM once its record is backed
    // by `p.index` on disk (unless pure-memory runaway exceeds `MAX_NODES`), so
    // an in-flight or failed disk write never loses its only live copy.
    const canUnload = (id: string): boolean =>
      !p || p.index.has(id) || this.nodes.size > MAX_NODES;
    for (const id of [...this.nodes.keys()]) {
      if (this.nodes.size <= cap && this.residentBytes <= this.maxMemoryBytes) break;
      if (id === protectId || this.pinnedRefs.has(id) || !canUnload(id)) continue;
      this.deleteResidentNode(id);
    }
    // If unpinned eviction alone could not bring resident memory under budget,
    // LRU-unpin the oldest disk-backed chains (keeping at least one chain resident).
    if (this.residentBytes > this.maxMemoryBytes && this.pinnedChains.size > 1) {
      for (const oldestTail of [...this.pinnedChains.keys()]) {
        if (this.residentBytes <= this.maxMemoryBytes || this.pinnedChains.size <= 1) break;
        const entry = this.pinnedChains.get(oldestTail);
        if (!entry || entry.ids.some((id) => !canUnload(id))) continue;
        this.unpinChain(oldestTail);
        for (const id of entry.ids) {
          if (id === protectId || this.pinnedRefs.has(id) || !canUnload(id)) continue;
          this.deleteResidentNode(id);
        }
      }
    }
  }

  public clear(): void {
    this.clearResidentNodes();
    this.compactionOrigins.clear();
    this.sessionActive.clear();
    this.pinnedChains.clear();
    this.pinnedRefs.clear();
    this.pinnedTotal = 0;
    if (this.persist) {
      this.persist.index.clear();
      this.persist.pending.clear();
      void this.compact();
    }
  }

  /**
   * Purge every node of ONE session (console session delete). Chain nodes are
   * session-scoped by construction: a continuation inherits the parent's
   * `sessionId`, so a whole chain disappears together. Mirrors `clear()`'s
   * disk discipline — with persistence on, the recovery log is rewritten so
   * the purged conversation cannot be replayed on the next boot.
   *
   * Deleting the nodes is what makes the session delete durable: a surviving
   * node would rebuild its input and rebind `routerOptions.sessionId` on the
   * client's next `previous_response_id` turn, re-minting the session the
   * operator just deleted.
   *
   * With an `owner` the purge takes this principal's nodes AND any
   * unattributable nodes (pre-ownership `undefined` or unauthenticated
   * `'anonymous'`) — a node that positively names another principal is left
   * alone.
   */
  public deleteBySession(sessionId: string, owner?: string): number {
    const removed = new Set<string>();
    for (const [id, node] of this.nodes) {
      if (node.sessionId !== sessionId || !RespStore.deletableBy(node.owner, owner)) continue;
      this.deleteResidentNode(id);
      removed.add(id);
    }
    if (this.persist) {
      for (const records of [this.persist.index, this.persist.pending]) {
        for (const [id, entry] of records) {
          if (entry.sessionId !== sessionId || !RespStore.deletableBy(entry.owner, owner)) continue;
          records.delete(id);
          removed.add(id);
        }
      }
      if (removed.size > 0) void this.compact();
    }
    this.pruneDroppedNodes(removed);
    return removed.size;
  }

  public enablePersistence(opts: RespStorePersistenceOptions): RespStoreReplayStats {
    if (this.persist) throw new Error('[resp-store] persistence already enabled');
    const stats: RespStoreReplayStats = { loaded: 0, expired: 0, malformed: 0, oversized: 0 };
    this.persist = {
      filePath: opts.filePath,
      maxNodeBytes: opts.maxNodeBytes ?? DEFAULT_MAX_NODE_BYTES,
      maxTotalBytes: (opts.maxTotalMB ?? DEFAULT_MAX_TOTAL_MB) * 1024 * 1024,
      writeChain: Promise.resolve(),
      appendsSinceCompact: 0,
      fileBytes: 0,
      compactPromise: null,
      compactDirty: false,
      evictedSessions: 0,
      prunedBehindBarrier: 0,
      index: new Map(),
      pending: new Map(),
    };
    try {
      fs.mkdirSync(path.dirname(opts.filePath), { recursive: true });
    } catch (err) {
      this.warns.warn('resp-store-mkdir', `[resp-store] cannot create log directory: ${(err as Error).message}`);
    }
    const p = this.persist;
    if (opts.retentionDays !== undefined) this.retentionMs = Math.max(1, opts.retentionDays) * 24 * 60 * 60 * 1000;
    if (opts.maxMemoryMB !== undefined) this.maxMemoryBytes = Math.max(1, opts.maxMemoryMB) * 1024 * 1024;
    if (opts.maxPinnedChains !== undefined) this.maxPinnedChains = Math.max(1, Math.round(opts.maxPinnedChains));
    let fd: number;
    let size: number;
    try {
      fd = fs.openSync(opts.filePath, 'r');
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        // readFileSync used to surface this as EISDIR; a positional read on a
        // directory handle can just return nothing, which would look like an
        // empty log and let appends land behind a blind index.
        fs.closeSync(fd);
        throw Object.assign(new Error('recovery log path is not a regular file'), { code: 'EISDIR' });
      }
      size = stat.size;
      p.fileBytes = size;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        // Offsets are derived from the log we just failed to read; appending
        // behind that blind spot would index the wrong bytes. Stay memory-only
        // for this process and leave the existing log untouched.
        this.persist = undefined;
        stats.recoveryDisabled = true;
        this.warns.warn('resp-store-log-unreadable',
          `[resp-store] recovery log unreadable (${code ?? (err as Error).message}) — this process runs memory-only; the existing log is left untouched.`);
      }
      return stats;
    }
    let unterminatedTail = false;
    const hot: { node: RespNode; bytes: number }[] = [];
    try {
      // Streamed scan: boot memory is one chunk plus one record, so a multi-GB
      // log indexes without ever being resident.
      forEachLogRecord(fd, size, (record, entryOffset, bytes) => {
        unterminatedTail = record[record.length - 1] !== 10;
        const line = record.toString('utf8');
        if (!line.trim()) return;
        // Oversized is a STAT, not a filter: the line is loaded anyway — a
        // skipped node would silently break its chain on restart (ADR-0050 §5).
        if (bytes > p.maxNodeBytes) stats.oversized++;
        let node: RespNode | null = null;
        try {
          node = nodeFromJson(JSON.parse(line));
        } catch {
          stats.malformed++;
          return;
        }
        if (!node) {
          stats.malformed++;
          return;
        }
        p.index.set(node.id, diskEntryOf(node, entryOffset, bytes));
        this.noteActivity(node.sessionId, node.createdAt);
        this.indexCompaction(node);
      });
      // Retention is measured per session, so it can only be judged once the
      // whole log has been seen.
      const now = Date.now();
      for (const [id, entry] of p.index) {
        if (!this.isExpired(entry.sessionId, entry.createdAt, now)) continue;
        p.index.delete(id);
        stats.expired++;
      }
      const recent = [...p.index.entries()].sort(([, a], [, b]) => a.createdAt - b.createdAt).slice(-BOOT_WARM_NODES);
      for (const [, entry] of recent) {
        const buf = Buffer.allocUnsafe(entry.bytes);
        if (fs.readSync(fd, buf, 0, buf.length, entry.offset) !== buf.length) continue;
        const node = nodeFromJson(JSON.parse(buf.toString('utf8')));
        if (node) hot.push({ node, bytes: entry.bytes });
      }
    } catch (err) {
      // A read failing mid-scan leaves the index blind to the rest of the log,
      // the same hazard as an unreadable log: stay memory-only, log untouched.
      this.persist = undefined;
      this.sessionActive.clear();
      stats.recoveryDisabled = true;
      this.warns.warn('resp-store-log-unreadable',
        `[resp-store] recovery log unreadable (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}) — this process runs memory-only; the existing log is left untouched.`);
      return stats;
    } finally {
      fs.closeSync(fd);
    }
    for (const { node, bytes } of hot) this.putResidentNode(node, bytes);
    stats.loaded = p.index.size;
    this.sweep();
    if (stats.expired || stats.malformed || unterminatedTail
      || (p.fileBytes > p.maxTotalBytes && p.index.size > 1)) void this.compact();
    return stats;
  }

  private persistAppend(node: RespNode): void {
    const p = this.persist;
    if (!p) return;
    let line: string;
    try {
      line = JSON.stringify(node) + '\n';
    } catch (err) {
      this.warns.warn('resp-store-serialize', `[resp-store] cannot serialize node for the recovery log: ${(err as Error).message}`);
      return;
    }
    const bytes = Buffer.byteLength(line);
    this.updateResidentNodeBytes(node.id, bytes);
    p.pending.set(node.id, node);
    if (bytes > p.maxNodeBytes) {
      // Warn-only: the node is chain-critical (ADR-0050 §5). Persisting it
      // keeps `previous_response_id` chains intact across restarts.
      this.warns.warn('resp-store-oversized',
        `[resp-store] node ${node.id} (${bytes}B) exceeds the per-node warn threshold — persisted anyway, skipping it would break its chain on restart.`);
    }
    p.appendsSinceCompact++;
    p.writeChain = p.writeChain
      .then(async () => {
        if (p.pending.get(node.id) !== node) return;
        const offset = p.fileBytes;
        await fs.promises.appendFile(p.filePath, line, { mode: 0o600 });
        p.fileBytes += bytes;
        if (p.pending.get(node.id) === node) {
          p.index.set(node.id, diskEntryOf(node, offset, bytes));
        }
        if (p.fileBytes > p.maxTotalBytes && p.index.size > 1 && !p.compactPromise) void this.compact();
      })
      .catch((err) => {
        this.warns.warn('resp-store-write-failed',
          `[resp-store] recovery log write failed (${(err as Error).message}) — persistence degraded to memory-only until the next successful write.`);
        // A failed append can leave a partial line. Restore the last published
        // boundary so later offsets and the next boot's replay stay aligned; if
        // the cut itself fails, adopt the real size so new offsets are honest.
        try {
          fs.truncateSync(p.filePath, p.fileBytes);
        } catch {
          try {
            p.fileBytes = fs.statSync(p.filePath).size;
          } catch {
            // Keep the accounting we have; the next append retries the write.
          }
        }
      })
      .finally(() => {
        if (p.pending.get(node.id) === node) p.pending.delete(node.id);
        if (p.index.has(node.id)) this.sweep();
      });
    if (p.appendsSinceCompact >= COMPACT_EVERY_APPENDS && !p.compactPromise) {
      p.appendsSinceCompact = 0;
      void this.compact();
    }
  }

  public async compact(): Promise<void> {
    const p = this.persist;
    if (!p) return;
    p.compactDirty = true;
    if (p.compactPromise) {
      await p.compactPromise;
      return;
    }
    const run = (async () => {
      try {
        while (p.compactDirty) {
          p.compactDirty = false;
          // Serialize compaction onto `writeChain` so concurrent `appendFile`
          // calls queue after `rename` instead of being overwritten, and re-run
          // if a delete/clear arrives while a compaction step is in flight.
          const step = p.writeChain
            .then(async () => {
              const now = Date.now();
              // Eviction unit is the SESSION: a chain is only usable while every
              // ancestor resolves, so dropping the oldest nodes of a live chain
              // (the old per-node trim) turned a budget overrun into a broken
              // `previous_response_id`. Least recently active sessions go first.
              const groups = new Map<string, { entries: [string, DiskNode][]; active: number; bytes: number }>();
              const live = [...p.index].filter(([, entry]) => !this.isExpired(entry.sessionId, entry.createdAt, now));
              // Nodes behind the most recent compaction barrier of every chain are
              // unreachable: `buildInput` stops AT the barrier and never reads past
              // it. They are the only part of a live chain that is safe to drop.
              const hasChild = new Set<string>();
              for (const [, entry] of live) if (entry.parent) hasChild.add(entry.parent);
              const reachable = new Set<string>();
              for (const [id, entry] of live) {
                if (hasChild.has(id)) continue;
                let curId: string | null = id;
                let cur: DiskNode | undefined = entry;
                while (curId && cur && !reachable.has(curId)) {
                  reachable.add(curId);
                  if (cur.barrier || !cur.parent) break;
                  curId = cur.parent;
                  cur = p.index.get(curId);
                }
              }
              p.prunedBehindBarrier += live.length - reachable.size;
              for (const item of live) {
                const [id, entry] = item;
                if (!reachable.has(id)) continue;
                const key = entry.sessionId || `node:${id}`;
                let group = groups.get(key);
                if (!group) groups.set(key, group = { entries: [], active: 0, bytes: 0 });
                group.entries.push(item);
                const sessionTouch = entry.sessionId ? (this.sessionActive.get(entry.sessionId) ?? 0) : 0;
                group.active = Math.max(group.active, entry.createdAt, sessionTouch);
                group.bytes += entry.bytes;
              }
              const hardBytes = Math.floor(p.maxTotalBytes * HARD_CAP_FACTOR);
              const kept: [string, DiskNode][] = [];
              let keptGroups = 0;
              let used = 0;
              let evicted = 0;
              for (const group of [...groups.values()].sort((a, b) => b.active - a.active)) {
                const protectedGroup = now - group.active <= ACTIVE_PROTECT_MS;
                const limit = protectedGroup ? hardBytes : p.maxTotalBytes;
                // A single session larger than the whole budget still wins over an
                // empty log (ADR-0050 §5): chain integrity beats the trim.
                if (used + group.bytes > limit && keptGroups > 0) {
                  evicted = groups.size - keptGroups;
                  if (protectedGroup) {
                    this.warns.warn('resp-store-active-evicted',
                      `[resp-store] recovery log exceeds its hard cap (${Math.round(hardBytes / 1048576)} MB) with live sessions only — raise responsesChain.maxTotalMB; the least recently active session was evicted.`);
                  }
                  break;
                }
                used += group.bytes;
                kept.push(...group.entries);
                keptGroups++;
              }
              p.evictedSessions += evicted;
              if (used > p.maxTotalBytes) {
                this.warns.warn('resp-store-over-budget',
                  `[resp-store] recovery log is ${Math.round(used / 1048576)} MB, over its ${Math.round(p.maxTotalBytes / 1048576)} MB budget: every remaining session was active within 24 h and is protected from eviction.`);
              }
              // Original file order keeps parents ahead of children.
              kept.sort(([, a], [, b]) => a.offset - b.offset);
              const tmp = `${p.filePath}.tmp`;
              const source = p.fileBytes > 0 ? await fs.promises.open(p.filePath, 'r') : undefined;
              const sink = await fs.promises.open(tmp, 'w', 0o600);
              const index = new Map<string, DiskNode>();
              let written = 0;
              try {
                // Streamed rewrite: memory is one write buffer, not the whole log.
                let batch: Buffer[] = [];
                let batchBytes = 0;
                const flush = async (): Promise<void> => {
                  if (batchBytes === 0) return;
                  await sink.write(Buffer.concat(batch, batchBytes));
                  batch = [];
                  batchBytes = 0;
                };
                for (const [id, entry] of kept) {
                  const record = Buffer.allocUnsafe(entry.bytes);
                  const read = source ? (await source.read(record, 0, record.length, entry.offset)).bytesRead : 0;
                  if (read !== entry.bytes) throw new Error('Recovery log ended inside an indexed record');
                  const line = record[record.length - 1] === 10 ? record : Buffer.concat([record, Buffer.from('\n')]);
                  if (p.index.get(id) === entry) index.set(id, { ...entry, offset: written, bytes: line.length });
                  batch.push(line);
                  batchBytes += line.length;
                  written += line.length;
                  if (batchBytes >= COMPACT_WRITE_BYTES) await flush();
                }
                await flush();
              } finally {
                await source?.close();
                await sink.close();
              }
              // Publish bytes and offsets together in one synchronous turn using
              // the house Windows retry policy so concurrent readers never see
              // new file bytes paired with old offsets.
              const oldIndex = p.index;
              renameWithRetry(tmp, p.filePath);
              p.index = index;
              p.fileBytes = written;
              p.appendsSinceCompact = 0;
              const dropped = new Set<string>();
              for (const oldId of oldIndex.keys()) {
                if (!index.has(oldId) && !p.pending.has(oldId)) dropped.add(oldId);
              }
              this.pruneDroppedNodes(dropped);
            })
            .catch((err) => {
              try {
                fs.unlinkSync(`${p.filePath}.tmp`);
              } catch {
                // tmp may not exist or may already have been renamed
              }
              this.warns.warn('resp-store-compaction-failed',
                `[resp-store] recovery log compaction failed (${(err as Error).message}) — the old log file stays in effect.`);
            });
          p.writeChain = step;
          await step;
        }
      } finally {
        p.compactPromise = null;
      }
    })();
    p.compactPromise = run;
    await run;
  }

  /** Hot-apply updated `ops.responsesChain` budgets without restarting. */
  public applyConfig(cfg?: ResponsesChainConfig): void {
    if (!cfg) return;
    if (cfg.retentionDays !== undefined && Number.isFinite(cfg.retentionDays)) {
      this.retentionMs = Math.max(1, Math.round(cfg.retentionDays)) * 24 * 60 * 60 * 1000;
    }
    if (cfg.maxMemoryMB !== undefined && Number.isFinite(cfg.maxMemoryMB)) {
      this.maxMemoryBytes = Math.max(1, Math.round(cfg.maxMemoryMB)) * 1024 * 1024;
    }
    if (cfg.maxPinnedChains !== undefined && Number.isFinite(cfg.maxPinnedChains)) {
      this.maxPinnedChains = Math.max(1, Math.round(cfg.maxPinnedChains));
    }
    while (this.pinnedChains.size > this.maxPinnedChains && this.pinnedChains.size > 1) {
      const oldestTail = this.pinnedChains.keys().next().value;
      if (oldestTail === undefined) break;
      this.unpinChain(oldestTail);
    }
    this.sweep();
    const p = this.persist;
    if (p && cfg.maxTotalMB !== undefined && Number.isFinite(cfg.maxTotalMB)) {
      p.maxTotalBytes = Math.max(1, Math.round(cfg.maxTotalMB)) * 1024 * 1024;
      if (p.fileBytes > p.maxTotalBytes && p.index.size > 1 && !p.compactPromise) {
        void this.compact();
      }
    }
  }

  /** Operator-facing view of the recovery log; undefined when running memory-only. */
  public persistenceStats(): {
    indexedNodes: number;
    residentNodes: number;
    residentBytes: number;
    maxMemoryBytes: number;
    pinnedChains: number;
    maxPinnedChains: number;
    fileBytes: number;
    maxTotalBytes: number;
    evictedSessions: number;
    prunedBehindBarrier: number;
  } | undefined {
    const p = this.persist;
    if (!p) return undefined;
    return {
      indexedNodes: p.index.size,
      residentNodes: this.nodes.size,
      residentBytes: this.residentBytes,
      maxMemoryBytes: this.maxMemoryBytes,
      pinnedChains: this.pinnedChains.size,
      maxPinnedChains: this.maxPinnedChains,
      fileBytes: p.fileBytes,
      maxTotalBytes: p.maxTotalBytes,
      evictedSessions: p.evictedSessions,
      prunedBehindBarrier: p.prunedBehindBarrier,
    };
  }

  public async flushPersistence(): Promise<void> {
    const p = this.persist;
    if (!p) return;
    while (true) {
      const target = p.compactPromise ?? p.writeChain;
      await target;
      if (!p.compactPromise && p.writeChain === target) return;
    }
  }
}
