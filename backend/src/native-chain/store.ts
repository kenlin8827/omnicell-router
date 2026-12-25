import fs from 'node:fs';
import path from 'node:path';
import { getEnvPaths } from '../config/env.js';
import {
  DEFAULT_NATIVE_CHAIN_MAX_DISK_SESSIONS,
  DEFAULT_NATIVE_CHAIN_MAX_MEMORY_MB,
  DEFAULT_NATIVE_CHAIN_MAX_NODE_MB,
  DEFAULT_NATIVE_CHAIN_MAX_SCOPE_MB,
  DEFAULT_NATIVE_CHAIN_MAX_SCOPE_NODES,
  DEFAULT_NATIVE_CHAIN_MAX_SESSION_MB,
  DEFAULT_NATIVE_CHAIN_MAX_TOTAL_MB,
  DEFAULT_NATIVE_CHAIN_MEMORY_SESSIONS,
  DEFAULT_NATIVE_CHAIN_TTL_DAYS,
} from '../config/defaults.js';
import type { NativeChainConfig } from '../config/types.js';
import { writeFileAtomic } from '../utils/atomic-write.js';
import {
  materializeNode,
  verifyNode,
} from './chain.js';
import { canonicalProtocol } from '../providers/protocol.js';
import { sha256Hex } from './scope.js';
import type {
  NativeChainNode,
  NativeChainNodeDraft,
  NativeChainReadResult,
  NativeChainScope,
  NativeChainSnapshot,
} from './types.js';

const MANIFEST_VERSION = 1 as const;
const INDEX_VERSION = 1 as const;
/** Yield to the event loop every N sessions during background persistence bursts. */
const PERSIST_BATCH_SESSIONS = 8;
/** Minimum interval before a read-only hit rewrites `manifest.json` on disk. */
const READ_TOUCH_PERSIST_MS = 60 * 60 * 1000;

export const NATIVE_CHAIN_DEFAULTS = {
  ttlMs: DEFAULT_NATIVE_CHAIN_TTL_DAYS * 24 * 60 * 60 * 1000,
  maxTotalBytes: DEFAULT_NATIVE_CHAIN_MAX_TOTAL_MB * 1024 * 1024,
  maxMemoryBytes: DEFAULT_NATIVE_CHAIN_MAX_MEMORY_MB * 1024 * 1024,
  maxDiskSessions: DEFAULT_NATIVE_CHAIN_MAX_DISK_SESSIONS,
  // Sized for 100–256+ concurrent sessions (plus subagent trees): session headers
  // stay resident while cold scope node payloads unload once `maxMemoryBytes` is
  // exceeded, avoiding both hot-path cache thrashing and heap blow-ups.
  memorySessions: DEFAULT_NATIVE_CHAIN_MEMORY_SESSIONS,
  maxSessionBytes: DEFAULT_NATIVE_CHAIN_MAX_SESSION_MB * 1024 * 1024,
  maxScopeBytes: DEFAULT_NATIVE_CHAIN_MAX_SCOPE_MB * 1024 * 1024,
  maxNodeBytes: DEFAULT_NATIVE_CHAIN_MAX_NODE_MB * 1024 * 1024,
  maxScopeNodes: DEFAULT_NATIVE_CHAIN_MAX_SCOPE_NODES,
} as const;

export interface NativeChainStoreOptions {
  rootDir?: string;
  now?: () => number;
  ttlMs?: number;
  maxTotalBytes?: number;
  maxMemoryBytes?: number;
  maxDiskSessions?: number;
  memorySessions?: number;
  maxSessionBytes?: number;
  maxScopeBytes?: number;
  maxNodeBytes?: number;
  maxScopeNodes?: number;
  sweepIntervalMs?: number;
}

export interface NativeChainCommitInput {
  principalHash: string;
  sessionId: string;
  scope: NativeChainScope;
  baseRevision: number;
  baseIncarnation?: number;
  baseNodes: NativeChainNode[];
  responseDraft: NativeChainNodeDraft;
  now?: number;
}

export interface NativeChainCommitResult {
  committed: boolean;
  reason?: string;
  cleanupScopes: number;
  snapshot?: NativeChainSnapshot;
}

interface ManifestScope {
  scope: NativeChainScope;
  bytes: number;
  trimmed: boolean;
  updatedAt: number;
  nodeCount: number;
}

interface ManifestFile {
  v: typeof MANIFEST_VERSION;
  principalHash: string;
  sessionHash: string;
  updatedAt: number;
  scopes: ManifestScope[];
}

interface IndexLine {
  v: typeof INDEX_VERSION;
  seq: number;
  digest: string;
  bytes: number;
  createdAt: number;
}

interface ScopeState {
  scope: NativeChainScope;
  nodes?: NativeChainNode[];
  bytes: number;
  trimmed: boolean;
  updatedAt: number;
  nodeCount: number;
  loaded: boolean;
  /** Verified on-disk node filenames (`<seq>-<digest16>.json`) for O(1) commits. */
  persistedFiles?: Set<string>;
  /** Verified newline-terminated `index.jsonl` lines for O(1) tail appends. */
  persistedIndex?: IndexLine[];
}

interface SessionState {
  key: string;
  principalHash: string;
  sessionHash: string;
  incarnation: number;
  revision: number;
  scopes: Map<string, ScopeState>;
  updatedAt: number;
  persistedUpdatedAt: number;
  /** Known scope subdirectories on disk so ordinary commits skip `readdirSync`. */
  persistedScopeIds?: Set<string>;
  dirty: boolean;
}

function nodeBytesOf(node: NativeChainNode): number {
  return Buffer.byteLength(JSON.stringify(node), 'utf8');
}

function indexLineOf(node: NativeChainNode): IndexLine {
  return {
    v: INDEX_VERSION,
    seq: node.seq,
    digest: node.digest,
    bytes: nodeBytesOf(node),
    createdAt: node.createdAt,
  };
}

function isSafeHashSegment(value: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

/**
 * Protocol-native upstream-chain snapshot store (ADR-0062).
 *
 * Layout: <root>/<principalHash>/<sessionHash>/<scopeId>/
 *   - immutable node files `<seq>-<digest16>.json`
 *   - append-only `index.jsonl` (newline descriptors)
 * plus per-session `manifest.json`. Memory is the synchronous commit point;
 * disk persistence is ordered off the request path. A crash can lose the
 * latest turn but never exposes a half chain because index lines are only
 * appended after their immutable node file and loading truncates at the last
 * valid descriptor.
 */
export class NativeChainStore {
  private readonly rootDir: string;
  private readonly now: () => number;
  private ttlMs: number;
  private maxTotalBytes: number;
  private maxMemoryBytes: number;
  private maxDiskSessions: number;
  private memorySessions: number;
  private maxSessionBytes: number;
  private maxScopeBytes: number;
  private readonly maxNodeBytes: number;
  private maxScopeNodes: number;
  private readonly sessions = new Map<string, SessionState>();
  private readonly dirtyStates = new Set<SessionState>();
  private nextIncarnation = 1;
  private persistPromise?: Promise<void>;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private closed = false;
  private readonly counters = {
    commits: 0,
    trimmedCommits: 0,
    protocolSwitchCleanups: 0,
    sizeEvictedScopes: 0,
    memoryUnloads: 0,
    diskEvictedSessions: 0,
  };

  private memoryUsage(): { loadedScopes: number; loadedBytes: number } {
    let loadedScopes = 0;
    let loadedBytes = 0;
    for (const state of this.sessions.values()) {
      for (const scope of state.scopes.values()) {
        if (scope.loaded && scope.nodes !== undefined) {
          loadedScopes += 1;
          loadedBytes += scope.bytes;
        }
      }
    }
    return { loadedScopes, loadedBytes };
  }

  /** Process-lifetime counters and live sizes for the operator (admin chain-state view). */
  public stats(): {
    sessionsInMemory: number;
    loadedScopesInMemory: number;
    loadedBytesInMemory: number;
    commits: number;
    trimmedCommits: number;
    protocolSwitchCleanups: number;
    sizeEvictedScopes: number;
    memoryUnloads: number;
    diskEvictedSessions: number;
    limits: {
      maxScopeNodes: number;
      maxScopeBytes: number;
      maxSessionBytes: number;
      maxMemoryBytes: number;
      memorySessions: number;
      maxDiskSessions: number;
      maxTotalBytes: number;
      ttlMs: number;
    };
  } {
    const mem = this.memoryUsage();
    return {
      sessionsInMemory: this.sessions.size,
      loadedScopesInMemory: mem.loadedScopes,
      loadedBytesInMemory: mem.loadedBytes,
      ...this.counters,
      limits: {
        maxScopeNodes: this.maxScopeNodes,
        maxScopeBytes: this.maxScopeBytes,
        maxSessionBytes: this.maxSessionBytes,
        maxMemoryBytes: this.maxMemoryBytes,
        memorySessions: this.memorySessions,
        maxDiskSessions: this.maxDiskSessions,
        maxTotalBytes: this.maxTotalBytes,
        ttlMs: this.ttlMs,
      },
    };
  }
  constructor(options: NativeChainStoreOptions = {}) {
    this.rootDir = options.rootDir ?? path.join(getEnvPaths().dataDir, 'native-chain');
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? NATIVE_CHAIN_DEFAULTS.ttlMs;
    this.maxTotalBytes = options.maxTotalBytes ?? NATIVE_CHAIN_DEFAULTS.maxTotalBytes;
    this.maxMemoryBytes = options.maxMemoryBytes ?? NATIVE_CHAIN_DEFAULTS.maxMemoryBytes;
    this.maxDiskSessions = options.maxDiskSessions ?? NATIVE_CHAIN_DEFAULTS.maxDiskSessions;
    this.memorySessions = options.memorySessions ?? NATIVE_CHAIN_DEFAULTS.memorySessions;
    this.maxSessionBytes = options.maxSessionBytes ?? NATIVE_CHAIN_DEFAULTS.maxSessionBytes;
    this.maxScopeBytes = options.maxScopeBytes ?? NATIVE_CHAIN_DEFAULTS.maxScopeBytes;
    this.maxNodeBytes = options.maxNodeBytes ?? NATIVE_CHAIN_DEFAULTS.maxNodeBytes;
    this.maxScopeNodes = options.maxScopeNodes ?? NATIVE_CHAIN_DEFAULTS.maxScopeNodes;
    try {
      this.sweep();
    } catch (error) {
      this.warn('sweep', error);
    }
    const interval = options.sweepIntervalMs ?? 60 * 60 * 1000;
    if (interval > 0) {
      this.sweepTimer = setInterval(() => {
        try {
          this.sweep();
        } catch (error) {
          this.warn('sweep', error);
        }
      }, interval);
      this.sweepTimer.unref?.();
    }
  }

  /** Hot-apply updated `ops.nativeChain` budgets without restarting. */
  public applyConfig(cfg?: NativeChainConfig): void {
    if (!cfg) return;
    const pos = (v: number | undefined): number | undefined =>
      v !== undefined && Number.isFinite(v) ? Math.max(1, Math.round(v)) : undefined;
    const ttlDays = pos(cfg.ttlDays);
    if (ttlDays !== undefined) this.ttlMs = ttlDays * 24 * 60 * 60 * 1000;
    const maxTotalMB = pos(cfg.maxTotalMB);
    if (maxTotalMB !== undefined) this.maxTotalBytes = maxTotalMB * 1024 * 1024;
    const maxMemoryMB = pos(cfg.maxMemoryMB);
    if (maxMemoryMB !== undefined) this.maxMemoryBytes = maxMemoryMB * 1024 * 1024;
    const memorySessions = pos(cfg.memorySessions);
    if (memorySessions !== undefined) this.memorySessions = memorySessions;
    const maxDiskSessions = pos(cfg.maxDiskSessions);
    if (maxDiskSessions !== undefined) this.maxDiskSessions = maxDiskSessions;
    const maxSessionMB = pos(cfg.maxSessionMB);
    if (maxSessionMB !== undefined) this.maxSessionBytes = maxSessionMB * 1024 * 1024;
    const maxScopeMB = pos(cfg.maxScopeMB);
    if (maxScopeMB !== undefined) this.maxScopeBytes = maxScopeMB * 1024 * 1024;
    const maxScopeNodes = pos(cfg.maxScopeNodes);
    if (maxScopeNodes !== undefined) this.maxScopeNodes = maxScopeNodes;
    this.enforceMemoryLimit();
  }

  /**
   * Read the current chain for one scope. Missing/corrupt state is a miss,
   * never a hot-path crash. The returned snapshot is detached from the store's
   * live arrays so a later commit cannot mutate the caller's view.
   */
  public read(input: {
    principalHash: string;
    sessionId: string;
    scopeId: string;
  }): NativeChainReadResult {
    try {
      const state = this.ensureSession(input.principalHash, input.sessionId);
      const scopeState = this.ensureScopeLoaded(state, input.scopeId);
      if (!scopeState) {
        return { snapshot: null, revision: state.revision, incarnation: state.incarnation };
      }
      const nodes = scopeState.nodes ?? [];
      if (nodes.length === 0 && !scopeState.trimmed) {
        return { snapshot: null, revision: state.revision, incarnation: state.incarnation };
      }
      const now = this.now();
      if (now > state.updatedAt) {
        state.updatedAt = now;
        if (state.persistedUpdatedAt > 0 && now - state.persistedUpdatedAt >= READ_TOUCH_PERSIST_MS) {
          this.markDirty(state);
        }
      }
      this.enforceMemoryLimit(state.key);
      return {
        snapshot: {
          v: 1,
          scope: { ...scopeState.scope },
          principalHash: state.principalHash,
          sessionHash: state.sessionHash,
          nodes: [...nodes],
          trimmed: scopeState.trimmed,
          updatedAt: scopeState.updatedAt,
        },
        revision: state.revision,
        incarnation: state.incarnation,
      };
    } catch (error) {
      this.warn('read', error);
      return { snapshot: null, revision: 0, incarnation: 0 };
    }
  }

  /**
   * Compare-and-swap memory commit for one served turn. Rejects stale turns,
   * oversized nodes, and chains that cannot fit their scope budget. On an
   * accepted commit, snapshots of previously active DIFFERENT protocols are
   * removed; the same-protocol scopes stay addressable.
   */
  public commit(input: NativeChainCommitInput): NativeChainCommitResult {
    try {
      const state = this.ensureSession(input.principalHash, input.sessionId);
      if (input.baseIncarnation !== undefined && input.baseIncarnation !== state.incarnation) {
        return { committed: false, reason: 'stale', cleanupScopes: 0 };
      }
      if (input.baseRevision !== state.revision) {
        return { committed: false, reason: 'stale', cleanupScopes: 0 };
      }
      const now = input.now ?? this.now();
      for (const node of input.baseNodes) {
        if (!verifyNode(node)) return { committed: false, reason: 'invalid_base', cleanupScopes: 0 };
      }
      const previousForScope = state.scopes.get(input.scope.scopeId);
      const existingNodes = previousForScope
        ? this.ensureScopeLoaded(state, input.scope.scopeId)?.nodes ?? []
        : [];
      // A rebased base may legitimately restart at a lower seq; otherwise seq
      // must continue monotonically beyond the current snapshot tail.
      const maxBaseSeq = input.baseNodes.reduce((max, node) => Math.max(max, node.seq), 0);
      const maxExistingSeq = existingNodes.reduce((max, node) => Math.max(max, node.seq), 0);
      const nextSeq = Math.max(maxBaseSeq, maxExistingSeq) + 1;
      const responseNode = materializeNode(input.responseDraft, nextSeq, now);
      if (!verifyNode(responseNode)) {
        return { committed: false, reason: 'invalid_response', cleanupScopes: 0 };
      }
      const responseBytes = nodeBytesOf(responseNode);
      if (responseBytes > this.maxNodeBytes || responseBytes > this.maxScopeBytes) {
        return { committed: false, reason: 'oversized', cleanupScopes: 0 };
      }
      for (const node of input.baseNodes) {
        if (nodeBytesOf(node) > this.maxNodeBytes) {
          return { committed: false, reason: 'oversized', cleanupScopes: 0 };
        }
      }

      let nodes = [...input.baseNodes, responseNode];
      let trimmed = false;
      let bytes = nodes.reduce((sum, node) => sum + nodeBytesOf(node), 0);
      while (nodes.length > this.maxScopeNodes || bytes > this.maxScopeBytes) {
        if (nodes.length <= 1) {
          return { committed: false, reason: 'oversized', cleanupScopes: 0 };
        }
        const dropped = nodes.shift()!;
        bytes -= nodeBytesOf(dropped);
        trimmed = true;
      }

      const currentProtocol = canonicalProtocol(input.scope.protocol);
      const removedScopeIds = new Set<string>();
      for (const [scopeId, scopeState] of state.scopes) {
        if (scopeId === input.scope.scopeId) continue;
        if (canonicalProtocol(scopeState.scope.protocol) !== currentProtocol) {
          removedScopeIds.add(scopeId);
        }
      }

      // Per-session cap: drop older other-protocol and stale scopes first, then
      // trim the current scope prefix if the configuration makes it necessary.
      const switchCleanups = removedScopeIds.size;
      const remainingScopes = [...state.scopes.entries()]
        .filter(([scopeId]) => scopeId !== input.scope.scopeId && !removedScopeIds.has(scopeId))
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      let sessionBytes = bytes + remainingScopes.reduce((sum, [, scopeState]) => sum + scopeState.bytes, 0);
      while (sessionBytes > this.maxSessionBytes && remainingScopes.length > 0) {
        const [scopeId, scopeState] = remainingScopes.shift()!;
        sessionBytes -= scopeState.bytes;
        removedScopeIds.add(scopeId);
      }
      while (sessionBytes > this.maxSessionBytes && nodes.length > 1) {
        const dropped = nodes.shift()!;
        const droppedBytes = nodeBytesOf(dropped);
        bytes -= droppedBytes;
        sessionBytes -= droppedBytes;
        trimmed = true;
      }
      if (sessionBytes > this.maxSessionBytes) {
        return { committed: false, reason: 'oversized', cleanupScopes: 0 };
      }

      for (const scopeId of removedScopeIds) state.scopes.delete(scopeId);
      this.counters.commits += 1;
      if (trimmed) this.counters.trimmedCommits += 1;
      this.counters.protocolSwitchCleanups += switchCleanups;
      this.counters.sizeEvictedScopes += removedScopeIds.size - switchCleanups;
      const prevScope = state.scopes.get(input.scope.scopeId);
      state.scopes.set(input.scope.scopeId, {
        scope: { ...input.scope },
        nodes,
        bytes,
        trimmed,
        updatedAt: now,
        nodeCount: nodes.length,
        loaded: true,
        persistedFiles: prevScope?.persistedFiles,
        persistedIndex: prevScope?.persistedIndex,
      });
      state.revision += 1;
      state.updatedAt = now;
      this.touchSession(state);
      this.enforceMemoryLimit(state.key);
      this.markDirty(state);
      return {
        committed: true,
        cleanupScopes: removedScopeIds.size,
        snapshot: {
          v: 1,
          scope: { ...input.scope },
          principalHash: state.principalHash,
          sessionHash: state.sessionHash,
          nodes: [...nodes],
          trimmed,
          updatedAt: now,
        },
      };
    } catch (error) {
      this.warn('commit', error);
      return { committed: false, reason: 'store_error', cleanupScopes: 0 };
    }
  }

  public async flush(): Promise<void> {
    while (this.persistPromise) await this.persistPromise;
    if (this.dirtyStates.size > 0) this.drainDirty();
  }

  public flushSync(): void {
    try {
      for (const state of [...this.dirtyStates]) {
        this.dirtyStates.delete(state);
        state.dirty = false;
        if (this.sessions.get(state.key) !== state) continue;
        this.persistSessionState(state);
      }
    } catch (error) {
      this.warn('flushSync', error);
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    await this.flush();
  }

  /**
   * Only a snapshot that POSITIVELY names another principal blocks a session
   * delete. The `anonymous` principal bucket names nobody (an unauthenticated
   * transport, or a row written before ownership existed), so it is
   * unattributable and never blocks. Fails CLOSED on an unreadable store.
   */
  public hasOtherOwner(sessionId: string, keyId: string): boolean {
    const session = sha256Hex(`session:${sessionId}`);
    const owner = sha256Hex(`principal:${keyId || 'anonymous'}`);
    const anonymous = sha256Hex('principal:anonymous');
    const other = (principal: string) => principal !== owner && principal !== anonymous;
    try {
      for (const state of this.sessions.values()) {
        if (state.sessionHash === session && other(state.principalHash)) return true;
      }
      return fs.existsSync(this.rootDir) && fs.readdirSync(this.rootDir, { withFileTypes: true })
        .some(entry => entry.isDirectory() && other(entry.name) && fs.existsSync(path.join(this.rootDir, entry.name, session)));
    } catch {
      return true;
    }
  }

  /** Distinct non-anonymous principal hashes holding snapshots for this session (throws on read error). */
  public distinctPrincipalHashes(sessionId: string): Set<string> {
    const session = sha256Hex(`session:${sessionId}`);
    const anonymous = sha256Hex('principal:anonymous');
    const hashes = new Set<string>();
    for (const state of this.sessions.values()) {
      if (state.sessionHash === session && state.principalHash !== anonymous) hashes.add(state.principalHash);
    }
    if (fs.existsSync(this.rootDir)) {
      for (const entry of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === anonymous) continue;
        if (fs.existsSync(path.join(this.rootDir, entry.name, session))) hashes.add(entry.name);
      }
    }
    return hashes;
  }

  /** Whether any principal (including anonymous) holds a snapshot for this session. */
  public hasSession(sessionId: string): boolean {
    const session = sha256Hex(`session:${sessionId}`);
    for (const state of this.sessions.values()) {
      if (state.sessionHash === session) return true;
    }
    try {
      return fs.existsSync(this.rootDir) && fs.readdirSync(this.rootDir, { withFileTypes: true })
        .some(entry => entry.isDirectory() && fs.existsSync(path.join(this.rootDir, entry.name, session)));
    } catch {
      return true;
    }
  }

  public deleteSession(sessionId: string): boolean {
    const sessionHash = sha256Hex(`session:${sessionId}`);
    let removed = false;
    for (const [key, state] of [...this.sessions]) {
      if (state.sessionHash !== sessionHash) continue;
      this.sessions.delete(key);
      this.dirtyStates.delete(state);
      state.dirty = false;
      removed = true;
    }
    try {
      if (fs.existsSync(this.rootDir)) {
        for (const principalDir of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
          if (!principalDir.isDirectory()) continue;
          const dir = path.join(this.rootDir, principalDir.name, sessionHash);
          if (fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
            removed = true;
          }
        }
      }
    } catch (error) {
      this.warn('deleteSession', error);
    }
    return removed;
  }

  public clear(): void {
    this.sessions.clear();
    for (const state of this.dirtyStates) state.dirty = false;
    this.dirtyStates.clear();
    try {
      fs.rmSync(this.rootDir, { recursive: true, force: true });
    } catch (error) {
      this.warn('clear', error);
    }
  }

  public sweep(): void {
    const now = this.now();
    const cutoff = now - this.ttlMs;
    for (const [key, state] of [...this.sessions]) {
      if (state.updatedAt >= cutoff) continue;
      this.sessions.delete(key);
      this.dirtyStates.delete(state);
      state.dirty = false;
      try {
        fs.rmSync(this.sessionDir(state.principalHash, state.sessionHash), { recursive: true, force: true });
      } catch {
        // fail-open: sweep is housekeeping
      }
    }
    this.sweepDisk(cutoff);
  }

  private sweepDisk(cutoff: number): void {
    if (!fs.existsSync(this.rootDir)) return;
    const entries: { key: string; dir: string; updatedAt: number; bytes: number }[] = [];
    let totalBytes = 0;
    for (const principal of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!principal.isDirectory()) continue;
      if (!isSafeHashSegment(principal.name)) continue;
      const principalPath = path.join(this.rootDir, principal.name);
      for (const session of fs.readdirSync(principalPath, { withFileTypes: true })) {
        if (!session.isDirectory() || !isSafeHashSegment(session.name)) continue;
        const dir = path.join(principalPath, session.name);
        const key = `${principal.name}/${session.name}`;
        let updatedAt = 0;
        let bytes = 0;
        try {
          const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Partial<ManifestFile>;
          updatedAt = typeof manifest.updatedAt === 'number' ? manifest.updatedAt : fs.statSync(dir).mtimeMs;
          if (Array.isArray(manifest.scopes)) {
            for (const s of manifest.scopes) {
              if (s && typeof s.bytes === 'number' && s.bytes > 0) bytes += s.bytes;
            }
          }
        } catch {
          try {
            updatedAt = fs.statSync(dir).mtimeMs;
          } catch {
            updatedAt = 0;
          }
        }
        const live = this.sessions.get(key);
        if (live && live.updatedAt > updatedAt) updatedAt = live.updatedAt;
        if (updatedAt < cutoff) {
          try {
            fs.rmSync(dir, { recursive: true, force: true });
          } catch {
            // fail-open
          }
          continue;
        }
        totalBytes += bytes;
        entries.push({ key, dir, updatedAt, bytes });
      }
    }
    if (entries.length <= this.maxDiskSessions && totalBytes <= this.maxTotalBytes) return;
    entries.sort((a, b) => a.updatedAt - b.updatedAt || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
    let remaining = entries.length;
    for (const entry of entries) {
      if (remaining <= this.maxDiskSessions && (totalBytes <= this.maxTotalBytes || remaining <= 1)) break;
      const live = this.sessions.get(entry.key);
      if (live) {
        this.sessions.delete(entry.key);
        this.dirtyStates.delete(live);
        live.dirty = false;
      }
      try {
        fs.rmSync(entry.dir, { recursive: true, force: true });
        this.counters.diskEvictedSessions += 1;
      } catch {
        // fail-open
      }
      totalBytes = Math.max(0, totalBytes - entry.bytes);
      remaining -= 1;
    }
  }

  private expireSessionState(state: SessionState, now: number, bumpRevision: boolean): void {
    state.scopes.clear();
    state.persistedScopeIds = undefined;
    state.persistedUpdatedAt = 0;
    state.dirty = false;
    this.dirtyStates.delete(state);
    state.updatedAt = now;
    if (bumpRevision) state.revision += 1;
    try {
      fs.rmSync(this.sessionDir(state.principalHash, state.sessionHash), { recursive: true, force: true });
    } catch {
      // fail-open: sweep will clean leftovers
    }
  }

  private ensureSession(principalHash: string, sessionId: string): SessionState {
    const safePrincipal = isSafeHashSegment(principalHash) ? principalHash : sha256Hex(`principal:${principalHash}`);
    const sessionHash = sha256Hex(`session:${sessionId}`);
    const key = `${safePrincipal}/${sessionHash}`;
    const now = this.now();
    const cutoff = now - this.ttlMs;
    const existing = this.sessions.get(key);
    if (existing) {
      if (existing.updatedAt < cutoff && (existing.scopes.size > 0 || existing.persistedUpdatedAt > 0)) {
        // Lazy TTL expiry between hourly sweeps: never resurrect stale snapshots on read.
        this.expireSessionState(existing, now, true);
      }
      this.touchSession(existing);
      this.enforceMemoryLimit(key);
      return existing;
    }
    const state: SessionState = {
      key,
      principalHash: safePrincipal,
      sessionHash,
      incarnation: this.nextIncarnation++,
      revision: 0,
      scopes: new Map(),
      updatedAt: now,
      persistedUpdatedAt: 0,
      dirty: false,
    };
    this.loadManifest(state);
    if (state.updatedAt < cutoff && (state.scopes.size > 0 || state.persistedUpdatedAt > 0)) {
      this.expireSessionState(state, now, false);
    }
    this.sessions.set(key, state);
    this.enforceMemoryLimit(key);
    return state;
  }

  private touchSession(state: SessionState): void {
    this.sessions.delete(state.key);
    this.sessions.set(state.key, state);
  }

  private enforceMemoryLimit(protectedKey?: string): void {
    for (const oldestKey of [...this.sessions.keys()]) {
      if (this.sessions.size <= this.memorySessions) break;
      if (oldestKey === protectedKey) continue;
      const state = this.sessions.get(oldestKey);
      if (state?.dirty) {
        try {
          this.persistSessionState(state);
          state.dirty = false;
          this.dirtyStates.delete(state);
        } catch {
          // keep dirty in memory rather than dropping it
          continue;
        }
      }
      this.sessions.delete(oldestKey);
    }

    let { loadedBytes } = this.memoryUsage();
    if (loadedBytes <= this.maxMemoryBytes) return;
    // Unload cold scope node payloads while keeping lightweight SessionState
    // headers (`revision`, `incarnation`, manifest summary) resident so CAS
    // ordering across 256+ concurrent sessions is preserved without heap bloat.
    for (const [key, state] of this.sessions) {
      if (loadedBytes <= this.maxMemoryBytes) break;
      if (key === protectedKey) continue;
      let hasLoaded = false;
      for (const scope of state.scopes.values()) {
        if (scope.loaded && scope.nodes !== undefined) {
          hasLoaded = true;
          break;
        }
      }
      if (!hasLoaded) continue;
      if (state.dirty) {
        try {
          this.persistSessionState(state);
          state.dirty = false;
          this.dirtyStates.delete(state);
        } catch {
          continue;
        }
      }
      for (const scope of state.scopes.values()) {
        if (!scope.loaded || scope.nodes === undefined) continue;
        loadedBytes = Math.max(0, loadedBytes - scope.bytes);
        scope.nodes = undefined;
        scope.loaded = false;
        scope.persistedFiles = undefined;
        scope.persistedIndex = undefined;
        this.counters.memoryUnloads += 1;
      }
    }
  }

  private sessionDir(principalHash: string, sessionHash: string): string {
    return path.join(this.rootDir, principalHash, sessionHash);
  }

  private scopeDir(principalHash: string, sessionHash: string, scopeId: string): string {
    return path.join(this.sessionDir(principalHash, sessionHash), scopeId);
  }

  private manifestPath(principalHash: string, sessionHash: string): string {
    return path.join(this.sessionDir(principalHash, sessionHash), 'manifest.json');
  }

  private loadManifest(state: SessionState): void {
    const file = this.manifestPath(state.principalHash, state.sessionHash);
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      return;
    }
    try {
      const manifest = JSON.parse(raw) as Partial<ManifestFile>;
      if (
        manifest.v !== MANIFEST_VERSION ||
        manifest.principalHash !== state.principalHash ||
        manifest.sessionHash !== state.sessionHash ||
        !Array.isArray(manifest.scopes)
      ) {
        return;
      }
      state.updatedAt = typeof manifest.updatedAt === 'number' ? manifest.updatedAt : state.updatedAt;
      state.persistedUpdatedAt = state.updatedAt;
      const persistedScopes = new Set<string>();
      for (const entry of manifest.scopes) {
        if (!entry || typeof entry !== 'object') continue;
        const scope = entry.scope as NativeChainScope | undefined;
        if (!scope || typeof scope.scopeId !== 'string' || !isSafeHashSegment(scope.scopeId)) continue;
        persistedScopes.add(scope.scopeId);
        state.scopes.set(scope.scopeId, {
          scope: { ...scope },
          nodes: undefined,
          bytes: typeof entry.bytes === 'number' ? entry.bytes : 0,
          trimmed: entry.trimmed === true,
          updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : state.updatedAt,
          nodeCount: typeof entry.nodeCount === 'number' ? entry.nodeCount : 0,
          loaded: false,
        });
      }
      state.persistedScopeIds = persistedScopes;
    } catch {
      // corrupt manifest = miss; sweep will eventually age it out
    }
  }

  private ensureScopeLoaded(state: SessionState, scopeId: string): ScopeState | undefined {
    if (!isSafeHashSegment(scopeId)) return undefined;
    const scopeState = state.scopes.get(scopeId);
    if (!scopeState) return undefined;
    if (scopeState.loaded) return scopeState;
    scopeState.loaded = true;
    const dir = this.scopeDir(state.principalHash, state.sessionHash, scopeId);
    const indexFile = path.join(dir, 'index.jsonl');
    let text: string;
    try {
      text = fs.readFileSync(indexFile, 'utf8');
    } catch {
      scopeState.nodes = [];
      scopeState.nodeCount = 0;
      scopeState.bytes = 0;
      return scopeState;
    }
    const nodes: NativeChainNode[] = [];
    let validBytes = 0;
    const validLines: string[] = [];
    const verifiedIndex: IndexLine[] = [];
    const verifiedFiles = new Set<string>();
    let truncated = false;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let descriptor: Partial<IndexLine>;
      try {
        descriptor = JSON.parse(line) as Partial<IndexLine>;
      } catch {
        truncated = true;
        break;
      }
      if (
        descriptor.v !== INDEX_VERSION ||
        typeof descriptor.seq !== 'number' ||
        typeof descriptor.digest !== 'string' ||
        !isSafeHashSegment(descriptor.digest)
      ) {
        truncated = true;
        break;
      }
      const fileName = this.nodeFileName(descriptor.seq, descriptor.digest);
      const nodeFile = path.join(dir, fileName);
      let node: NativeChainNode;
      try {
        node = JSON.parse(fs.readFileSync(nodeFile, 'utf8')) as NativeChainNode;
      } catch {
        truncated = true;
        break;
      }
      if (
        !verifyNode(node) ||
        node.seq !== descriptor.seq ||
        node.digest !== descriptor.digest ||
        nodes.some((entry) => entry.seq >= node.seq)
      ) {
        truncated = true;
        break;
      }
      nodes.push(node);
      validBytes += nodeBytesOf(node);
      const idxLine = indexLineOf(node);
      validLines.push(JSON.stringify(idxLine));
      verifiedIndex.push(idxLine);
      verifiedFiles.add(fileName);
    }
    let cleanNewlineTerminated = text.length === 0 || text.endsWith('\n');
    if (truncated) {
      try {
        writeFileAtomic(indexFile, validLines.length ? `${validLines.join('\n')}\n` : '');
        cleanNewlineTerminated = true;
      } catch (error) {
        this.warn('truncateIndex', error);
        cleanNewlineTerminated = false;
      }
    }
    scopeState.nodes = nodes;
    scopeState.nodeCount = nodes.length;
    scopeState.bytes = validBytes;
    if (!truncated) {
      scopeState.persistedFiles = verifiedFiles;
    }
    scopeState.persistedIndex = cleanNewlineTerminated ? verifiedIndex : undefined;
    return scopeState;
  }

  private nodeFileName(seq: number, digest: string): string {
    return `${String(seq).padStart(10, '0')}-${digest.slice(0, 16)}.json`;
  }

  private markDirty(state: SessionState): void {
    state.dirty = true;
    this.dirtyStates.add(state);
    this.schedulePersist();
  }

  private schedulePersist(): void {
    if (this.closed || this.persistPromise) return;
    this.persistPromise = (async () => {
      while (this.dirtyStates.size > 0 && !this.closed) {
        this.drainDirty(PERSIST_BATCH_SESSIONS);
        if (this.dirtyStates.size > 0 && !this.closed) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    })().finally(() => {
      this.persistPromise = undefined;
      if (this.dirtyStates.size > 0 && !this.closed) this.schedulePersist();
    });
  }

  private drainDirty(limit = Infinity): void {
    let processed = 0;
    for (const state of [...this.dirtyStates]) {
      if (processed >= limit) break;
      this.dirtyStates.delete(state);
      state.dirty = false;
      if (this.sessions.get(state.key) !== state) continue;
      processed += 1;
      try {
        this.persistSessionState(state);
      } catch (error) {
        this.warn('persist', error);
      }
    }
  }

  private persistSessionState(state: SessionState): void {
    const sessionDir = this.sessionDir(state.principalHash, state.sessionHash);
    fs.mkdirSync(sessionDir, { recursive: true });
    const manifestScopes: ManifestScope[] = [];
    const keepScopeIds = new Set<string>();
    for (const [scopeId, scopeState] of state.scopes) {
      keepScopeIds.add(scopeId);
      const dir = path.join(sessionDir, scopeId);
      if (!scopeState.loaded) {
        manifestScopes.push({
          scope: { ...scopeState.scope },
          bytes: scopeState.bytes,
          trimmed: scopeState.trimmed,
          updatedAt: scopeState.updatedAt,
          nodeCount: scopeState.nodeCount,
        });
        continue;
      }
      const nodes = scopeState.nodes ?? [];
      fs.mkdirSync(dir, { recursive: true });
      const indexFile = path.join(dir, 'index.jsonl');
      const desiredLines = nodes.map(indexLineOf);

      // Fast O(1) path when the on-disk index view is already verified in memory;
      // fall back to probing disk on the first write of an unverified directory
      // (e.g. recovering over an orphan directory whose manifest was corrupt).
      let usableLines: IndexLine[] | null = scopeState.persistedIndex ?? null;
      if (usableLines === null) {
        let existingText: string | null = null;
        try {
          existingText = fs.readFileSync(indexFile, 'utf8');
        } catch {
          existingText = null;
        }
        if (existingText !== null && (existingText.length === 0 || existingText.endsWith('\n'))) {
          try {
            usableLines = existingText
              .split(/\r?\n/)
              .filter((line) => line.trim())
              .map((line) => JSON.parse(line) as IndexLine);
          } catch {
            usableLines = null;
          }
        }
      }
      const existingPrefixMatches =
        usableLines !== null &&
        usableLines.length <= desiredLines.length &&
        usableLines.every((line, index) =>
          line.v === INDEX_VERSION &&
          line.seq === desiredLines[index]?.seq &&
          line.digest === desiredLines[index]?.digest);

      const knownFiles = scopeState.persistedFiles;
      // Invalidate the cached on-disk mirror BEFORE mutating disk: if an I/O
      // error (e.g. ENOSPC mid-append) interrupts the write, the next turn must
      // re-probe and atomically rewrite `index.jsonl` instead of appending
      // behind a partial line.
      scopeState.persistedFiles = undefined;
      scopeState.persistedIndex = undefined;
      const keepFiles = new Set<string>();
      for (const node of nodes) {
        const fileName = this.nodeFileName(node.seq, node.digest);
        keepFiles.add(fileName);
        if (knownFiles?.has(fileName)) continue;
        const nodeFile = path.join(dir, fileName);
        if (!knownFiles && fs.existsSync(nodeFile)) continue;
        writeFileAtomic(nodeFile, JSON.stringify(node));
      }

      if (existingPrefixMatches && usableLines!.length === desiredLines.length) {
        // index is already exact
      } else if (existingPrefixMatches && usableLines) {
        const appended = desiredLines.slice(usableLines.length)
          .map((line) => `${JSON.stringify(line)}\n`).join('');
        fs.appendFileSync(indexFile, appended, 'utf8');
      } else {
        const serialized = desiredLines.map((line) => `${JSON.stringify(line)}\n`).join('');
        writeFileAtomic(indexFile, serialized);
      }

      // Remove node files that are no longer part of this scope (trim/rebase).
      // When `knownFiles` is tracked, unlink dropped files directly in O(dropped)
      // instead of scanning thousands of files with `readdirSync` every turn.
      if (knownFiles) {
        for (const oldFile of knownFiles) {
          if (keepFiles.has(oldFile)) continue;
          try {
            fs.unlinkSync(path.join(dir, oldFile));
          } catch {
            // best-effort GC
          }
        }
      } else {
        try {
          for (const entry of fs.readdirSync(dir)) {
            if (entry === 'index.jsonl' || keepFiles.has(entry)) continue;
            if (!entry.endsWith('.json')) continue;
            try {
              fs.unlinkSync(path.join(dir, entry));
            } catch {
              // best-effort GC
            }
          }
        } catch {
          // best-effort GC
        }
      }
      scopeState.persistedFiles = keepFiles;
      scopeState.persistedIndex = desiredLines;

      manifestScopes.push({
        scope: { ...scopeState.scope },
        bytes: scopeState.bytes,
        trimmed: scopeState.trimmed,
        updatedAt: scopeState.updatedAt,
        nodeCount: nodes.length,
      });
    }
    // Remove scope directories deleted from the manifest (protocol switch or cap).
    const knownScopes = state.persistedScopeIds;
    state.persistedScopeIds = undefined;
    if (knownScopes) {
      for (const oldScopeId of knownScopes) {
        if (keepScopeIds.has(oldScopeId)) continue;
        try {
          fs.rmSync(path.join(sessionDir, oldScopeId), { recursive: true, force: true });
        } catch {
          // best-effort cleanup
        }
      }
    } else {
      try {
        for (const entry of fs.readdirSync(sessionDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (keepScopeIds.has(entry.name)) continue;
          try {
            fs.rmSync(path.join(sessionDir, entry.name), { recursive: true, force: true });
          } catch {
            // best-effort cleanup
          }
        }
      } catch {
        // fail-open
      }
    }
    state.persistedScopeIds = keepScopeIds;
    const manifest: ManifestFile = {
      v: MANIFEST_VERSION,
      principalHash: state.principalHash,
      sessionHash: state.sessionHash,
      updatedAt: state.updatedAt,
      scopes: manifestScopes,
    };
    writeFileAtomic(this.manifestPath(state.principalHash, state.sessionHash), JSON.stringify(manifest));
    state.persistedUpdatedAt = state.updatedAt;
  }

  private warn(operation: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[native-chain] ${operation} failed (fail-open): ${message}`);
  }
}
