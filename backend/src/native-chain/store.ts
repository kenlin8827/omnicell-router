import fs from 'node:fs';
import path from 'node:path';
import { getEnvPaths } from '../config/env.js';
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

const NATIVE_CHAIN_DEFAULTS = {
  ttlMs: 7 * 24 * 60 * 60 * 1000,
  maxDiskSessions: 2000,
  // Gateway-scale defaults. A trimmed snapshot is discarded and rebased from the
  // client chain (chain.ts alignSnapshot), so the caps decide how many turns of
  // opaque state a long agent session keeps before that rebase: 2048 nodes /
  // 32 MB per scope fits a multi-thousand-call tool loop, and the per-session
  // cap bounds the several deployment scopes of one conversation.
  memorySessions: 128,
  maxSessionBytes: 64 * 1024 * 1024,
  maxScopeBytes: 32 * 1024 * 1024,
  maxNodeBytes: 4 * 1024 * 1024,
  maxScopeNodes: 2048,
} as const;

export interface NativeChainStoreOptions {
  rootDir?: string;
  now?: () => number;
  ttlMs?: number;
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
}

interface SessionState {
  key: string;
  principalHash: string;
  sessionHash: string;
  incarnation: number;
  revision: number;
  scopes: Map<string, ScopeState>;
  updatedAt: number;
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
  private readonly ttlMs: number;
  private readonly maxDiskSessions: number;
  private readonly memorySessions: number;
  private readonly maxSessionBytes: number;
  private readonly maxScopeBytes: number;
  private readonly maxNodeBytes: number;
  private readonly maxScopeNodes: number;
  private readonly sessions = new Map<string, SessionState>();
  private readonly dirtyStates = new Set<SessionState>();
  private nextIncarnation = 1;
  private persistPromise?: Promise<void>;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private closed = false;
  private readonly counters = { commits: 0, trimmedCommits: 0, protocolSwitchCleanups: 0, sizeEvictedScopes: 0 };

  /** Process-lifetime counters and live sizes for the operator (admin chain-state view). */
  public stats(): {
    sessionsInMemory: number;
    commits: number;
    trimmedCommits: number;
    protocolSwitchCleanups: number;
    sizeEvictedScopes: number;
    limits: { maxScopeNodes: number; maxScopeBytes: number; maxSessionBytes: number; maxDiskSessions: number; ttlMs: number };
  } {
    return {
      sessionsInMemory: this.sessions.size,
      ...this.counters,
      limits: {
        maxScopeNodes: this.maxScopeNodes,
        maxScopeBytes: this.maxScopeBytes,
        maxSessionBytes: this.maxSessionBytes,
        maxDiskSessions: this.maxDiskSessions,
        ttlMs: this.ttlMs,
      },
    };
  }
  constructor(options: NativeChainStoreOptions = {}) {
    this.rootDir = options.rootDir ?? path.join(getEnvPaths().dataDir, 'native-chain');
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? NATIVE_CHAIN_DEFAULTS.ttlMs;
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
      state.scopes.set(input.scope.scopeId, {
        scope: { ...input.scope },
        nodes,
        bytes,
        trimmed,
        updatedAt: now,
        nodeCount: nodes.length,
        loaded: true,
      });
      state.revision += 1;
      state.updatedAt = now;
      this.touchSession(state);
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
      if (state.dirty) {
        // A persist failure must not abort the whole sweep (starving sweepDisk's
        // TTL/capacity cleanup); fail-open like the rmSync below.
        try {
          this.persistSessionState(state);
        } catch (error) {
          this.warn('sweep-persist', error);
        }
      }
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
    const entries: { dir: string; updatedAt: number }[] = [];
    for (const principal of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!principal.isDirectory()) continue;
      if (!isSafeHashSegment(principal.name)) continue;
      const principalPath = path.join(this.rootDir, principal.name);
      for (const session of fs.readdirSync(principalPath, { withFileTypes: true })) {
        if (!session.isDirectory() || !isSafeHashSegment(session.name)) continue;
        const dir = path.join(principalPath, session.name);
        let updatedAt = 0;
        try {
          const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Partial<ManifestFile>;
          updatedAt = typeof manifest.updatedAt === 'number' ? manifest.updatedAt : fs.statSync(dir).mtimeMs;
        } catch {
          try {
            updatedAt = fs.statSync(dir).mtimeMs;
          } catch {
            updatedAt = 0;
          }
        }
        if (updatedAt < cutoff) {
          try {
            fs.rmSync(dir, { recursive: true, force: true });
          } catch {
            // fail-open
          }
          continue;
        }
        entries.push({ dir, updatedAt });
      }
    }
    if (entries.length <= this.maxDiskSessions) return;
    entries.sort((a, b) => a.updatedAt - b.updatedAt || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
    const excess = entries.length - this.maxDiskSessions;
    for (let i = 0; i < excess; i++) {
      try {
        fs.rmSync(entries[i]!.dir, { recursive: true, force: true });
      } catch {
        // fail-open
      }
    }
  }

  private ensureSession(principalHash: string, sessionId: string): SessionState {
    const safePrincipal = isSafeHashSegment(principalHash) ? principalHash : sha256Hex(`principal:${principalHash}`);
    const sessionHash = sha256Hex(`session:${sessionId}`);
    const key = `${safePrincipal}/${sessionHash}`;
    const existing = this.sessions.get(key);
    if (existing) {
      this.touchSession(existing);
      this.enforceMemoryLimit();
      return existing;
    }
    const state: SessionState = {
      key,
      principalHash: safePrincipal,
      sessionHash,
      incarnation: this.nextIncarnation++,
      revision: 0,
      scopes: new Map(),
      updatedAt: this.now(),
      dirty: false,
    };
    this.loadManifest(state);
    this.sessions.set(key, state);
    this.enforceMemoryLimit();
    return state;
  }

  private touchSession(state: SessionState): void {
    this.sessions.delete(state.key);
    this.sessions.set(state.key, state);
  }

  private enforceMemoryLimit(): void {
    while (this.sessions.size > this.memorySessions) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey === undefined) break;
      const state = this.sessions.get(oldestKey);
      if (state?.dirty) {
        try {
          this.persistSessionState(state);
          state.dirty = false;
          this.dirtyStates.delete(state);
        } catch {
          // keep dirty in memory rather than dropping it
          break;
        }
      }
      this.sessions.delete(oldestKey);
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
      for (const entry of manifest.scopes) {
        if (!entry || typeof entry !== 'object') continue;
        const scope = entry.scope as NativeChainScope | undefined;
        if (!scope || typeof scope.scopeId !== 'string' || !isSafeHashSegment(scope.scopeId)) continue;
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
      const nodeFile = path.join(dir, this.nodeFileName(descriptor.seq, descriptor.digest));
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
      validLines.push(JSON.stringify(indexLineOf(node)));
    }
    if (truncated) {
      try {
        writeFileAtomic(indexFile, validLines.length ? `${validLines.join('\n')}\n` : '');
      } catch (error) {
        this.warn('truncateIndex', error);
      }
    }
    scopeState.nodes = nodes;
    scopeState.nodeCount = nodes.length;
    scopeState.bytes = validBytes;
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
    this.persistPromise = Promise.resolve()
      .then(() => {
        this.drainDirty();
      })
      .finally(() => {
        this.persistPromise = undefined;
        if (this.dirtyStates.size > 0 && !this.closed) this.schedulePersist();
      });
  }

  private drainDirty(): void {
    for (const state of [...this.dirtyStates]) {
      this.dirtyStates.delete(state);
      state.dirty = false;
      if (this.sessions.get(state.key) !== state) continue;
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
      let existingText: string | null = null;
      try {
        existingText = fs.readFileSync(indexFile, 'utf8');
      } catch {
        existingText = null;
      }
      let existingLines: IndexLine[] | null = null;
      if (existingText !== null) {
        try {
          existingLines = existingText
            .split(/\r?\n/)
            .filter((line) => line.trim())
            .map((line) => JSON.parse(line) as IndexLine);
        } catch {
          existingLines = null;
        }
      }
      const desiredLines = nodes.map(indexLineOf);
      const existingEndsWithNewline = existingText !== null
        && (existingText.length === 0 || existingText.endsWith('\n'));
      const usableLines = existingLines !== null && existingEndsWithNewline
        ? existingLines
        : null;
      const existingPrefixMatches =
        usableLines !== null &&
        usableLines.length <= desiredLines.length &&
        usableLines.every((line, index) =>
          line.v === INDEX_VERSION &&
          line.seq === desiredLines[index]?.seq &&
          line.digest === desiredLines[index]?.digest);
      for (const node of nodes) {
        const nodeFile = path.join(dir, this.nodeFileName(node.seq, node.digest));
        if (!fs.existsSync(nodeFile)) {
          writeFileAtomic(nodeFile, JSON.stringify(node));
        }
      }
      const serialized = desiredLines.map((line) => `${JSON.stringify(line)}\n`).join('');
      if (existingPrefixMatches && usableLines!.length === desiredLines.length) {
        // index is already exact
      } else if (existingPrefixMatches && usableLines) {
        const appended = desiredLines.slice(usableLines.length)
          .map((line) => `${JSON.stringify(line)}\n`).join('');
        fs.appendFileSync(indexFile, appended, 'utf8');
      } else {
        writeFileAtomic(indexFile, serialized);
      }
      // Remove node files that are no longer part of this scope (trim/rebind).
      const keepFiles = new Set(nodes.map((node) => this.nodeFileName(node.seq, node.digest)));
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
      manifestScopes.push({
        scope: { ...scopeState.scope },
        bytes: scopeState.bytes,
        trimmed: scopeState.trimmed,
        updatedAt: scopeState.updatedAt,
        nodeCount: nodes.length,
      });
    }
    // Remove scope directories deleted from the manifest (protocol switch or cap).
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
    const manifest: ManifestFile = {
      v: MANIFEST_VERSION,
      principalHash: state.principalHash,
      sessionHash: state.sessionHash,
      updatedAt: state.updatedAt,
      scopes: manifestScopes,
    };
    writeFileAtomic(this.manifestPath(state.principalHash, state.sessionHash), JSON.stringify(manifest));
  }

  private warn(operation: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[native-chain] ${operation} failed (fail-open): ${message}`);
  }
}
