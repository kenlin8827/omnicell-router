import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WarnThrottle } from '../observability/warn-throttle.js';
import type { CompactionItem, InputItem, OutputItem, ResponsesCompactionOrigin } from '../ir/types.js';
import type { ChatCompletionResponse, ChatMessage } from '../types/openai.js';
import { chatRequestToIR, chatResponseToIR } from '../ir/adapters/openai-chat.js';

/**
 * Gateway-owned Responses conversation tree. Every node stores canonical input
 * and output items, so continuation works across providers without reducing
 * reasoning, multimodal tool output or item ids to Chat Completions messages.
 */
const MAX_NODES = 20_000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * Warn-only per-node size threshold (ADR-0050 §5). A node above it is still
 * persisted: the node is already in memory, and dropping it from the recovery
 * log would silently break `previous_response_id` chains on restart. Real
 * compaction turns carry ~112KiB blobs plus the expanded history, so the
 * default leaves headroom while still flagging pathological growth.
 */
const DEFAULT_MAX_NODE_BYTES = 1024 * 1024;
const DEFAULT_MAX_TOTAL_MB = 64;
const COMPACT_EVERY_APPENDS = 1000;

export interface RespNode {
  v: 3;
  id: string;
  parent: string | null;
  sessionId: string;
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
}

export interface RespStoreReplayStats {
  loaded: number;
  expired: number;
  malformed: number;
  oversized: number;
}

interface PersistState {
  filePath: string;
  maxNodeBytes: number;
  maxTotalBytes: number;
  writeChain: Promise<void>;
  appendsSinceCompact: number;
  compactPromise: Promise<void> | null;
  compactDirty: boolean;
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

/**
 * ADR-0050 §3: keep everything from the most recent barrier ONWARDS — a reader
 * truncates AT a compaction item (the barrier itself stays, it carries the
 * summary) and never crosses back before it.
 */
export function truncateAtMostRecentBarrier<T extends InputItem>(input: T[]): T[] {
  let last = -1;
  for (let i = 0; i < input.length; i += 1) {
    if (isCompactionBarrier(input[i]!)) last = i;
  }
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

export class RespStore {
  private nodes = new Map<string, RespNode>();
  private compactionOrigins = new Map<string, { createdAt: number; origin: ResponsesCompactionOrigin }>();
  private persist?: PersistState;
  private readonly warns = new WarnThrottle();

  public append(node: RespNode): void {
    this.nodes.set(node.id, node);
    this.indexCompaction(node);
    this.sweep();
    this.persistAppend(node);
  }

  private indexCompaction(node: RespNode): void {
    if (!node.compactionOrigin) return;
    const keys = node.compactionKeys ?? node.output.flatMap(item => {
      const key = compactionFingerprint(item);
      return key ? [key] : [];
    });
    for (const key of keys) {
      this.compactionOrigins.set(key, { createdAt: node.createdAt, origin: node.compactionOrigin });
      if (this.compactionOrigins.size > MAX_NODES) {
        const oldest = this.compactionOrigins.keys().next().value;
        if (oldest !== undefined) this.compactionOrigins.delete(oldest);
      }
    }
  }

  public compactionOriginOf(input: readonly InputItem[]): ResponsesCompactionOrigin | undefined {
    for (let index = input.length - 1; index >= 0; index--) {
      const key = compactionFingerprint(input[index]);
      if (!key) continue;
      const tracked = this.compactionOrigins.get(key);
      return tracked && Date.now() - tracked.createdAt <= MAX_AGE_MS ? tracked.origin : undefined;
    }
    return undefined;
  }

  public get(id: string): RespNode | undefined {
    return this.nodes.get(id);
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
  public buildInput(parentId: string): { sessionId: string; input: InputItem[]; compactionOrigin?: ResponsesCompactionOrigin } | null {
    const parent = this.nodes.get(parentId);
    if (!parent) return null;
    const segments: InputItem[][] = [];
    const seen = new Set<string>();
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
      const previous = this.nodes.get(cur.parent);
      if (!previous) return null;
      cur = previous;
    }
    return {
      sessionId: parent.sessionId, input: dropCompactionTriggers(segments.reverse().flat()),
      ...(compactionOrigin ? { compactionOrigin } : {}),
    };
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, node] of this.nodes) {
      if (now - node.createdAt > MAX_AGE_MS) this.nodes.delete(id);
    }
    while (this.nodes.size > MAX_NODES) {
      const oldest = this.nodes.keys().next().value;
      if (oldest === undefined) break;
      this.nodes.delete(oldest);
    }
  }

  public clear(): void {
    this.nodes.clear();
    this.compactionOrigins.clear();
    if (this.persist) void this.compact();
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
   */
  public deleteBySession(sessionId: string): number {
    let removed = 0;
    for (const [id, node] of this.nodes) {
      if (node.sessionId !== sessionId) continue;
      this.nodes.delete(id);
      removed++;
    }
    if (removed > 0 && this.persist) void this.compact();
    return removed;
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
      compactPromise: null,
      compactDirty: false,
    };
    try {
      fs.mkdirSync(path.dirname(opts.filePath), { recursive: true });
    } catch (err) {
      this.warns.warn('resp-store-mkdir', `[resp-store] cannot create log directory: ${(err as Error).message}`);
    }
    let raw = '';
    try {
      raw = fs.readFileSync(opts.filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        this.warns.warn('resp-store-log-unreadable',
          `[resp-store] recovery log unreadable (${code ?? (err as Error).message}) — booting memory-only; new turns will rewrite the log.`);
      }
      return stats;
    }
    const now = Date.now();
    const replay: RespNode[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      // Oversized is a STAT, not a filter: the line is loaded anyway — a
      // skipped node would silently break its chain on restart (ADR-0050 §5).
      if (Buffer.byteLength(line) > this.persist.maxNodeBytes) stats.oversized++;
      let node: RespNode | null = null;
      try {
        node = nodeFromJson(JSON.parse(line));
      } catch {
        stats.malformed++;
        continue;
      }
      if (!node) {
        stats.malformed++;
        continue;
      }
      if (now - node.createdAt > MAX_AGE_MS) {
        stats.expired++;
        continue;
      }
      replay.push(node);
    }
    replay.sort((a, b) => a.createdAt - b.createdAt);
    for (const node of replay) {
      if (!this.nodes.has(node.id)) {
        this.nodes.set(node.id, node);
        this.indexCompaction(node);
      }
    }
    stats.loaded = replay.length;
    this.sweep();
    if (stats.expired || stats.malformed) void this.compact();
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
    if (bytes > p.maxNodeBytes) {
      // Warn-only: the node is chain-critical (ADR-0050 §5). Persisting it
      // keeps `previous_response_id` chains intact across restarts.
      this.warns.warn('resp-store-oversized',
        `[resp-store] node ${node.id} (${bytes}B) exceeds the per-node warn threshold — persisted anyway, skipping it would break its chain on restart.`);
    }
    p.appendsSinceCompact++;
    p.writeChain = p.writeChain
      .then(() => fs.promises.appendFile(p.filePath, line, { mode: 0o600 }))
      .catch((err) => {
        this.warns.warn('resp-store-write-failed',
          `[resp-store] recovery log write failed (${(err as Error).message}) — persistence degraded to memory-only until the next successful write.`);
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
              const live = [...this.nodes.values()]
                .filter((n) => now - n.createdAt <= MAX_AGE_MS)
                .sort((a, b) => a.createdAt - b.createdAt);
              let budget = p.maxTotalBytes;
              const kept: string[] = [];
              for (let i = live.length - 1; i >= 0; i--) {
                const line = JSON.stringify(live[i]) + '\n';
                const bytes = Buffer.byteLength(line);
                if (bytes > budget && kept.length > 0) break;
                // A single node larger than the whole budget still wins over an
                // empty log (ADR-0050 §5): chain integrity beats the trim.
                if (bytes > budget) budget = 0;
                else budget -= bytes;
                kept.unshift(line);
              }
              const tmp = `${p.filePath}.tmp`;
              await fs.promises.writeFile(tmp, kept.join(''), { mode: 0o600 });
              await fs.promises.rename(tmp, p.filePath);
              p.appendsSinceCompact = 0;
            })
            .catch((err) => {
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
