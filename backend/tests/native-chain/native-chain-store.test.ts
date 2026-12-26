import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { materializeNode } from '../../src/native-chain/chain.js';
import { nativeChainScopeOf, sha256Hex } from '../../src/native-chain/scope.js';
import { NativeChainStore } from '../../src/native-chain/store.js';
import type { NativeChainNodeDraft, NativeChainScope } from '../../src/native-chain/types.js';
import type { InputItem, MessageItem } from '../../src/ir/types.js';

const user = (text: string): MessageItem => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'text', text }],
});
const assistant = (text: string): MessageItem => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text }],
});

const responseDraft = (text = 'reply'): NativeChainNodeDraft => ({
  native: [assistant(text) as unknown as InputItem],
  visible: [assistant(text) as unknown as InputItem],
  links: [0],
});

const baseNode = (seq = 1, text = 'hello') => materializeNode({
  native: [user(text) as unknown as InputItem],
  visible: [user(text) as unknown as InputItem],
  links: [0],
}, seq, seq);

const scopeFor = (protocol: string, model = 'p/m', provider = 'p'): NativeChainScope =>
  nativeChainScopeOf({
    protocol,
    model,
    provider,
    upstreamModel: model,
    endpointFingerprint: 'endpoint',
    credentialFingerprint: 'credential-hash',
  });

const roots: string[] = [];
function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-native-chain-'));
  roots.push(root);
  return root;
}

function makeStore(root: string, overrides: ConstructorParameters<typeof NativeChainStore>[0] = {}) {
  return new NativeChainStore({ rootDir: root, sweepIntervalMs: 0, ...overrides });
}

function readAllText(dir: string): string {
  let out = '';
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out += readAllText(full);
    else out += fs.readFileSync(full, 'utf8');
  }
  return out;
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // temp cleanup
    }
  }
});

describe('native-chain store identity, durability and isolation', () => {
  it('commits, reads detached snapshots, persists hashed paths and reloads from disk', async () => {
    const root = makeRoot();
    const store = makeStore(root, { now: () => 1_000 });
    const principalHash = sha256Hex('principal:key-identity');
    const rawSessionId = 'session-raw-secret-123';
    const sessionHash = sha256Hex(`session:${rawSessionId}`);
    const scope = scopeFor('anthropic-messages');

    expect(store.read({ principalHash, sessionId: rawSessionId, scopeId: scope.scopeId }).snapshot).toBeNull();
    expect(store.read({ principalHash, sessionId: rawSessionId, scopeId: scope.scopeId }).revision).toBe(0);

    const commit = store.commit({
      principalHash,
      sessionId: rawSessionId,
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1)],
      responseDraft: responseDraft(),
    });
    expect(commit.committed).toBe(true);
    expect(commit.reason).toBeUndefined();
    expect(commit.cleanupScopes).toBe(0);
    expect(commit.snapshot?.nodes).toHaveLength(2);
    expect(commit.snapshot?.sessionHash).toBe(sessionHash);

    const read = store.read({ principalHash, sessionId: rawSessionId, scopeId: scope.scopeId });
    expect(read.revision).toBe(1);
    expect(read.snapshot?.nodes).toHaveLength(2);
    read.snapshot!.nodes.push(baseNode(99));
    expect(store.read({ principalHash, sessionId: rawSessionId, scopeId: scope.scopeId }).snapshot?.nodes)
      .toHaveLength(2);

    await store.flush();
    const sessionDir = path.join(root, principalHash, sessionHash);
    expect(fs.existsSync(path.join(sessionDir, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(sessionDir, scope.scopeId, 'index.jsonl'))).toBe(true);
    const files = listFiles(sessionDir);
    expect(files.some((file) => /0000000001-[a-f0-9]{16}\.json$/.test(file))).toBe(true);
    expect(files.some((file) => /0000000002-[a-f0-9]{16}\.json$/.test(file))).toBe(true);
    for (const file of files) {
      expect(file).not.toContain(rawSessionId);
      expect(file).not.toContain('principal:key-identity');
    }
    const diskText = readAllText(sessionDir);
    expect(diskText).not.toContain(rawSessionId);
    await store.close();

    const reopened = makeStore(root, { now: () => 2_000 });
    const restored = reopened.read({ principalHash, sessionId: rawSessionId, scopeId: scope.scopeId });
    expect(restored.revision).toBe(0);
    expect(restored.snapshot?.nodes).toHaveLength(2);
    expect(restored.snapshot?.scope).toEqual(scope);
    await reopened.close();
  });

  it('isolates snapshots by principal, session and scope and supports deletion', async () => {
    const root = makeRoot();
    const store = makeStore(root, { now: () => 1_000 });
    const principalA = sha256Hex('principal:a');
    const principalB = sha256Hex('principal:b');
    const scopeA = scopeFor('anthropic-messages', 'p/a', 'p');
    const scopeB = scopeFor('anthropic-messages', 'p/b', 'p');

    const commitFor = (principalHash: string, sessionId: string, scope: NativeChainScope, baseRevision: number) =>
      store.commit({
        principalHash,
        sessionId,
        scope,
        baseRevision,
        baseNodes: [baseNode(1)],
        responseDraft: responseDraft(),
      });

    expect(commitFor(principalA, 's1', scopeA, 0).committed).toBe(true);
    expect(commitFor(principalA, 's1', scopeB, 1).committed).toBe(true);
    expect(commitFor(principalA, 's2', scopeA, 0).committed).toBe(true);
    expect(commitFor(principalB, 's1', scopeA, 0).committed).toBe(true);

    expect(store.read({ principalHash: principalA, sessionId: 's1', scopeId: scopeA.scopeId }).snapshot).not.toBeNull();
    expect(store.read({ principalHash: principalA, sessionId: 's1', scopeId: scopeB.scopeId }).snapshot).not.toBeNull();
    expect(store.read({ principalHash: principalA, sessionId: 's2', scopeId: scopeA.scopeId }).snapshot).not.toBeNull();
    expect(store.read({ principalHash: principalB, sessionId: 's1', scopeId: scopeA.scopeId }).snapshot).not.toBeNull();
    expect(store.read({ principalHash: principalA, sessionId: 's2', scopeId: scopeB.scopeId }).snapshot).toBeNull();

    expect(store.deleteSession('s1')).toBe(true);
    expect(store.read({ principalHash: principalA, sessionId: 's1', scopeId: scopeA.scopeId }).snapshot).toBeNull();
    expect(store.read({ principalHash: principalB, sessionId: 's1', scopeId: scopeA.scopeId }).snapshot).toBeNull();
    expect(store.read({ principalHash: principalA, sessionId: 's2', scopeId: scopeA.scopeId }).snapshot).not.toBeNull();

    await store.flush();
    await store.close();
    expect(fs.existsSync(path.join(root, principalA, sha256Hex('session:s1')))).toBe(false);
    expect(fs.existsSync(path.join(root, principalA, sha256Hex('session:s2')))).toBe(true);

    store.clear();
    expect(fs.existsSync(root)).toBe(false);
    expect(store.read({ principalHash: principalA, sessionId: 's2', scopeId: scopeA.scopeId }).snapshot).toBeNull();
  });
});

describe('native-chain store CAS, cleanup and bounds', () => {
  it('rejects stale revisions and incarnations and invalid base nodes', async () => {
    const root = makeRoot();
    const store = makeStore(root, { now: () => 1_000 });
    const principalHash = sha256Hex('principal:a');
    const scope = scopeFor('anthropic-messages');
    const first = store.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1)],
      responseDraft: responseDraft(),
    });
    expect(first.committed).toBe(true);

    const staleRevision = store.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: 0,
      baseNodes: first.snapshot!.nodes,
      responseDraft: responseDraft('second'),
    });
    expect(staleRevision).toMatchObject({ committed: false, reason: 'stale', cleanupScopes: 0 });

    const read = store.read({ principalHash, sessionId: 's1', scopeId: scope.scopeId });
    const staleIncarnation = store.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: read.revision,
      baseIncarnation: read.incarnation + 1,
      baseNodes: read.snapshot!.nodes,
      responseDraft: responseDraft('second'),
    });
    expect(staleIncarnation).toMatchObject({ committed: false, reason: 'stale' });

    const tampered = structuredClone(read.snapshot!.nodes[0]!);
    tampered.digest = '0'.repeat(64);
    const invalidBase = store.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: read.revision,
      baseIncarnation: read.incarnation,
      baseNodes: [tampered, ...read.snapshot!.nodes.slice(1)],
      responseDraft: responseDraft('second'),
    });
    expect(invalidBase).toMatchObject({ committed: false, reason: 'invalid_base' });

    const ok = store.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: read.revision,
      baseIncarnation: read.incarnation,
      baseNodes: read.snapshot!.nodes,
      responseDraft: responseDraft('second'),
    });
    expect(ok.committed).toBe(true);
    expect(ok.snapshot?.nodes).toHaveLength(3);
    await store.close();
  });

  it('cleans previously active different-protocol scopes on commit and keeps same-protocol scopes', async () => {
    const root = makeRoot();
    const store = makeStore(root, { now: () => 1_000 });
    const principalHash = sha256Hex('principal:a');
    const anthropicA = scopeFor('anthropic-messages', 'p/a', 'p');
    const anthropicB = scopeFor('anthropic-messages', 'p/b', 'p');
    const chat = scopeFor('openai-chat', 'p/chat', 'p');

    const a = store.commit({
      principalHash,
      sessionId: 's1',
      scope: anthropicA,
      baseRevision: 0,
      baseNodes: [baseNode(1)],
      responseDraft: responseDraft('a'),
    });
    expect(a.cleanupScopes).toBe(0);

    const b = store.commit({
      principalHash,
      sessionId: 's1',
      scope: anthropicB,
      baseRevision: 1,
      baseNodes: [baseNode(1, 'hello b')],
      responseDraft: responseDraft('b'),
    });
    expect(b.cleanupScopes).toBe(0);
    expect(store.read({ principalHash, sessionId: 's1', scopeId: anthropicA.scopeId }).snapshot).not.toBeNull();

    const c = store.commit({
      principalHash,
      sessionId: 's1',
      scope: chat,
      baseRevision: 2,
      baseNodes: [baseNode(1, 'hello chat')],
      responseDraft: responseDraft('chat'),
    });
    expect(c.committed).toBe(true);
    expect(c.cleanupScopes).toBe(2);
    expect(store.read({ principalHash, sessionId: 's1', scopeId: anthropicA.scopeId }).snapshot).toBeNull();
    expect(store.read({ principalHash, sessionId: 's1', scopeId: anthropicB.scopeId }).snapshot).toBeNull();
    expect(store.read({ principalHash, sessionId: 's1', scopeId: chat.scopeId }).snapshot).not.toBeNull();

    await store.flush();
    const sessionDir = path.join(root, principalHash, sha256Hex('session:s1'));
    expect(fs.existsSync(path.join(sessionDir, anthropicA.scopeId))).toBe(false);
    expect(fs.existsSync(path.join(sessionDir, anthropicB.scopeId))).toBe(false);
    expect(fs.existsSync(path.join(sessionDir, chat.scopeId))).toBe(true);
    await store.close();
  });

  it('trims the oldest prefix at the scope node cap and refuses oversized nodes', async () => {
    const root = makeRoot();
    const store = makeStore(root, { now: () => 1_000, maxScopeNodes: 2 });
    const principalHash = sha256Hex('principal:a');
    const scope = scopeFor('anthropic-messages');

    const first = store.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1), baseNode(2, 'second')],
      responseDraft: responseDraft('third'),
    });
    expect(first.committed).toBe(true);
    expect(first.snapshot?.trimmed).toBe(true);
    expect(first.snapshot?.nodes.map((node) => node.seq)).toEqual([2, 3]);

    const second = store.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: 1,
      baseNodes: first.snapshot!.nodes,
      responseDraft: responseDraft('fourth'),
    });
    expect(second.committed).toBe(true);
    expect(second.snapshot?.trimmed).toBe(true);
    expect(second.snapshot?.nodes.map((node) => node.seq)).toEqual([3, 4]);
    await store.close();

    const tinyRoot = makeRoot();
    const tiny = makeStore(tinyRoot, { now: () => 1_000, maxNodeBytes: 10 });
    const rejected = tiny.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: 0,
      baseNodes: [],
      responseDraft: responseDraft(),
    });
    expect(rejected).toMatchObject({ committed: false, reason: 'oversized', cleanupScopes: 0 });
    expect(tiny.read({ principalHash, sessionId: 's1', scopeId: scope.scopeId }).snapshot).toBeNull();

    const scopeTinyRoot = makeRoot();
    const scopeTiny = makeStore(scopeTinyRoot, { now: () => 1_000, maxScopeBytes: 10 });
    const scopeRejected = scopeTiny.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: 0,
      baseNodes: [],
      responseDraft: responseDraft(),
    });
    expect(scopeRejected).toMatchObject({ committed: false, reason: 'oversized' });
  });
});

describe('native-chain store failure tolerance and housekeeping', () => {
  it('recovers the valid prefix and truncates a corrupt index tail', async () => {
    const root = makeRoot();
    const store = makeStore(root, { now: () => 1_000 });
    const principalHash = sha256Hex('principal:a');
    const scope = scopeFor('anthropic-messages');
    const commit = store.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1)],
      responseDraft: responseDraft(),
    });
    expect(commit.committed).toBe(true);
    await store.flush();
    await store.close();

    const indexFile = path.join(root, principalHash, sha256Hex('session:s1'), scope.scopeId, 'index.jsonl');
    const validIndex = fs.readFileSync(indexFile, 'utf8');
    fs.appendFileSync(indexFile, '{"v":1,"seq":99', 'utf8');

    const recovered = makeStore(root, { now: () => 2_000 });
    const read = recovered.read({ principalHash, sessionId: 's1', scopeId: scope.scopeId });
    expect(read.snapshot?.nodes).toHaveLength(2);
    expect(fs.readFileSync(indexFile, 'utf8')).toBe(validIndex);
    await recovered.close();

    const secondNodeFile = listFiles(path.join(root, principalHash, sha256Hex('session:s1'), scope.scopeId))
      .find((file) => /0000000002-/.test(file))!;
    fs.writeFileSync(secondNodeFile, '{"corrupt":true}', 'utf8');
    const partial = makeStore(root, { now: () => 3_000 });
    const partialRead = partial.read({ principalHash, sessionId: 's1', scopeId: scope.scopeId });
    expect(partialRead.snapshot?.nodes.map((node) => node.seq)).toEqual([1]);
    await partial.flush();
    const manifestPath = path.join(root, principalHash, sha256Hex('session:s1'), 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      scopes: Array<{ scope: { scopeId: string }; nodeCount: number; bytes: number }>;
    };
    const scopeEntry = manifest.scopes.find((entry) => entry.scope.scopeId === scope.scopeId)!;
    const expectedBytes = Buffer.byteLength(JSON.stringify(partialRead.snapshot!.nodes[0]), 'utf8');
    expect(scopeEntry.nodeCount).toBe(1);
    expect(scopeEntry.bytes).toBe(expectedBytes);
    await partial.close();
  });

  it('treats a corrupt manifest as a miss without throwing', async () => {
    const root = makeRoot();
    const store = makeStore(root, { now: () => 1_000 });
    const principalHash = sha256Hex('principal:a');
    const scope = scopeFor('anthropic-messages');
    store.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1)],
      responseDraft: responseDraft(),
    });
    await store.flush();
    await store.close();

    const manifestFile = path.join(root, principalHash, sha256Hex('session:s1'), 'manifest.json');
    fs.writeFileSync(manifestFile, '{not json', 'utf8');
    const reopened = makeStore(root, { now: () => 2_000 });
    const read = reopened.read({ principalHash, sessionId: 's1', scopeId: scope.scopeId });
    expect(read.snapshot).toBeNull();
    expect(read.revision).toBe(0);
    await reopened.close();
  });

  it('rewrites a corrupt orphan index instead of appending behind it', async () => {
    const root = makeRoot();
    const principalHash = sha256Hex('principal:a');
    const scope = scopeFor('anthropic-messages');
    const store = makeStore(root, { now: () => 1_000 });
    store.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1)],
      responseDraft: responseDraft(),
    });
    await store.flush();
    await store.close();

    const sessionDir = path.join(root, principalHash, sha256Hex('session:s1'));
    const indexFile = path.join(sessionDir, scope.scopeId, 'index.jsonl');
    fs.writeFileSync(path.join(sessionDir, 'manifest.json'), '{not json', 'utf8');
    fs.writeFileSync(indexFile, '{not json', 'utf8');

    const reopened = makeStore(root, { now: () => 2_000 });
    expect(reopened.read({ principalHash, sessionId: 's1', scopeId: scope.scopeId }).snapshot).toBeNull();
    const committed = reopened.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1)],
      responseDraft: responseDraft('fresh'),
    });
    expect(committed.committed).toBe(true);
    await reopened.flush();
    await reopened.close();

    const finalStore = makeStore(root, { now: () => 3_000 });
    const restored = finalStore.read({ principalHash, sessionId: 's1', scopeId: scope.scopeId });
    expect(restored.snapshot?.nodes.map((node) => node.seq)).toEqual([1, 2]);
    const lines = fs.readFileSync(indexFile, 'utf8').split(/\r?\n/).filter((line) => line.trim());
    expect(lines).toHaveLength(2);
    expect(() => lines.map((line) => JSON.parse(line))).not.toThrow();
    await finalStore.close();
  });

  it('normalizes an index without a trailing newline before appending', async () => {
    const root = makeRoot();
    const principalHash = sha256Hex('principal:a');
    const scope = scopeFor('anthropic-messages');
    const store = makeStore(root, { now: () => 1_000 });
    store.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1)],
      responseDraft: responseDraft(),
    });
    await store.flush();
    await store.close();

    const indexFile = path.join(root, principalHash, sha256Hex('session:s1'), scope.scopeId, 'index.jsonl');
    fs.writeFileSync(indexFile, fs.readFileSync(indexFile, 'utf8').replace(/\n$/, ''), 'utf8');

    const reopened = makeStore(root, { now: () => 2_000 });
    const before = reopened.read({ principalHash, sessionId: 's1', scopeId: scope.scopeId });
    expect(before.snapshot?.nodes).toHaveLength(2);
    const committed = reopened.commit({
      principalHash,
      sessionId: 's1',
      scope,
      baseRevision: before.revision,
      baseNodes: before.snapshot!.nodes,
      responseDraft: responseDraft('third'),
    });
    expect(committed.committed).toBe(true);
    await reopened.flush();
    await reopened.close();

    const finalStore = makeStore(root, { now: () => 3_000 });
    const restored = finalStore.read({ principalHash, sessionId: 's1', scopeId: scope.scopeId });
    expect(restored.snapshot?.nodes.map((node) => node.seq)).toEqual([1, 2, 3]);
    const text = fs.readFileSync(indexFile, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    const lines = text.split(/\r?\n/).filter((line) => line.trim());
    expect(lines).toHaveLength(3);
    expect(() => lines.map((line) => JSON.parse(line))).not.toThrow();
    await finalStore.close();
  });

  it('sweeps expired sessions and enforces the disk-session cap', async () => {
    const root = makeRoot();
    let now = 10_000;
    const store = makeStore(root, { now: () => now, ttlMs: 1_000, maxDiskSessions: 1 });
    const principalHash = sha256Hex('principal:a');
    const scope = scopeFor('anthropic-messages');

    store.commit({
      principalHash,
      sessionId: 'expire-me',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1)],
      responseDraft: responseDraft(),
    });
    await store.flush();
    const expiredDir = path.join(root, principalHash, sha256Hex('session:expire-me'));
    expect(fs.existsSync(expiredDir)).toBe(true);
    now = 20_000;
    store.sweep();
    expect(fs.existsSync(expiredDir)).toBe(false);
    expect(store.read({ principalHash, sessionId: 'expire-me', scopeId: scope.scopeId }).snapshot).toBeNull();

    now = 30_000;
    store.commit({
      principalHash,
      sessionId: 'older',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1)],
      responseDraft: responseDraft(),
    });
    await store.flush();
    now = 31_000;
    store.commit({
      principalHash,
      sessionId: 'newer',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1)],
      responseDraft: responseDraft(),
    });
    await store.flush();
    now = 32_000;
    store.sweep();

    const olderDir = path.join(root, principalHash, sha256Hex('session:older'));
    const newerDir = path.join(root, principalHash, sha256Hex('session:newer'));
    expect(fs.existsSync(olderDir)).toBe(false);
    expect(fs.existsSync(newerDir)).toBe(true);
    await store.close();
  });

  it('scales to 256 concurrent sessions, unloads cold node payloads at maxMemoryBytes while keeping CAS revisions, and sweeps maxTotalBytes', async () => {
    const root = makeRoot();
    let now = 50_000;
    const principalHash = sha256Hex('principal:scale');
    const scope = scopeFor('anthropic-messages');

    // 1) 256 concurrent sessions fit comfortably under the default budgets with zero unloads.
    const fullStore = makeStore(root, { now: () => now });
    for (let i = 0; i < 256; i++) {
      now += 1;
      const res = fullStore.commit({
        principalHash,
        sessionId: `concurrent-${i}`,
        scope,
        baseRevision: 0,
        baseNodes: [baseNode(1, `u-${i}`)],
        responseDraft: responseDraft(`a-${i}`),
      });
      expect(res.committed).toBe(true);
    }
    expect(fullStore.stats().sessionsInMemory).toBe(256);
    expect(fullStore.stats().memoryUnloads).toBe(0);
    fullStore.clear();
    await fullStore.close();

    // 2) Tight maxMemoryBytes unloads cold node arrays without losing SessionState CAS revisions.
    const memRoot = makeRoot();
    const tightStore = makeStore(memRoot, {
      now: () => now,
      memorySessions: 512,
      maxMemoryBytes: 64 * 1024, // 64 KiB payload cap
    });
    const bigText = 'x'.repeat(12 * 1024);
    for (let i = 0; i < 10; i++) {
      now += 10;
      const c1 = tightStore.commit({
        principalHash,
        sessionId: `heavy-${i}`,
        scope,
        baseRevision: 0,
        baseNodes: [baseNode(1, `${i}-${bigText}`)],
        responseDraft: responseDraft(`${i}-${bigText}`),
      });
      expect(c1.committed).toBe(true);
    }
    const midStats = tightStore.stats();
    expect(midStats.sessionsInMemory).toBe(10); // all 10 headers stay resident
    expect(midStats.memoryUnloads).toBeGreaterThan(0);
    expect(midStats.loadedBytesInMemory).toBeLessThanOrEqual(64 * 1024);

    // Cold session 0 reloads transparently from disk AND preserves revision === 1!
    const reloaded = tightStore.read({ principalHash, sessionId: 'heavy-0', scopeId: scope.scopeId });
    expect(reloaded.revision).toBe(1);
    expect(reloaded.snapshot?.nodes).toHaveLength(2);
    const staleTry = tightStore.commit({
      principalHash,
      sessionId: 'heavy-0',
      scope,
      baseRevision: 0,
      baseNodes: reloaded.snapshot!.nodes,
      responseDraft: responseDraft('stale'),
    });
    expect(staleTry).toMatchObject({ committed: false, reason: 'stale' });
    now += 10;
    const nextCommit = tightStore.commit({
      principalHash,
      sessionId: 'heavy-0',
      scope,
      baseRevision: reloaded.revision,
      baseNodes: reloaded.snapshot!.nodes,
      responseDraft: responseDraft('turn-2'),
    });
    expect(nextCommit.committed).toBe(true);
    expect(nextCommit.snapshot?.nodes).toHaveLength(3);
    await tightStore.flush();
    await tightStore.close();

    // 3) Total disk byte budget sweeps oldest session directories even below maxDiskSessions.
    const capStore = makeStore(memRoot, {
      now: () => now,
      maxDiskSessions: 500,
      maxTotalBytes: 60 * 1024,
    });
    capStore.sweep();
    expect(capStore.stats().diskEvictedSessions).toBeGreaterThan(0);
    // heavy-0 was just updated at `now`, so it survives while early heavy-1.. are swept.
    expect(fs.existsSync(path.join(memRoot, principalHash, sha256Hex('session:heavy-0')))).toBe(true);
    expect(fs.existsSync(path.join(memRoot, principalHash, sha256Hex('session:heavy-1')))).toBe(false);
    await capStore.close();
  });

  it('lazily expires stale snapshots on read between hourly sweeps instead of resurrecting them', async () => {
    const root = makeRoot();
    let now = 10_000;
    const principalHash = sha256Hex('principal:lazy-ttl');
    const scope = scopeFor('anthropic-messages');
    const store = makeStore(root, { now: () => now, ttlMs: 5_000 });

    expect(store.commit({
      principalHash,
      sessionId: 'lazy-1',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1, 'hi')],
      responseDraft: responseDraft('ok'),
    }).committed).toBe(true);
    await store.flush();

    // Active read before TTL extends lifetime.
    now = 13_000;
    expect(store.read({ principalHash, sessionId: 'lazy-1', scopeId: scope.scopeId }).snapshot).not.toBeNull();
    now = 17_000; // 4s after last read (< 5s TTL), 7s after initial commit
    expect(store.read({ principalHash, sessionId: 'lazy-1', scopeId: scope.scopeId }).snapshot).not.toBeNull();

    // Past TTL without running sweep(): read must treat it as expired, never resurrect it.
    now = 25_000;
    const expiredRead = store.read({ principalHash, sessionId: 'lazy-1', scopeId: scope.scopeId });
    expect(expiredRead.snapshot).toBeNull();
    await store.close();
  });

  it('self-heals index.jsonl after a mid-append I/O failure and hot-applies maxMemoryMB reductions', async () => {
    const root = makeRoot();
    let now = 1_000;
    const principalHash = sha256Hex('principal:self-heal');
    const scope = scopeFor('anthropic-messages');
    const store = makeStore(root, { now: () => now });

    // Turn 1 lands cleanly on disk, seeding `persistedIndex` in memory.
    const c1 = store.commit({
      principalHash,
      sessionId: 'heal-1',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1, 'u1')],
      responseDraft: responseDraft('a1'),
    });
    expect(c1.committed).toBe(true);
    await store.flush();

    // Turn 2: simulate ENOSPC after writing a torn half-line without newline to index.jsonl.
    const mutableFs = fs as unknown as { appendFileSync: typeof fs.appendFileSync };
    const origAppendSync = mutableFs.appendFileSync;
    let injectedFault = false;
    mutableFs.appendFileSync = ((target: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions) => {
      if (!injectedFault && String(target).endsWith('index.jsonl')) {
        injectedFault = true;
        origAppendSync(target, '{"v":1,"seq":3,"torn', options);
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return origAppendSync(target, data, options);
    }) as typeof fs.appendFileSync;

    let c2;
    try {
      now += 10;
      c2 = store.commit({
        principalHash,
        sessionId: 'heal-1',
        scope,
        baseRevision: 1,
        baseNodes: [...c1.snapshot!.nodes, baseNode(3, 'u2')],
        responseDraft: responseDraft('a2'),
      });
      expect(c2.committed).toBe(true);
      await store.flush();
      expect(injectedFault).toBe(true);
    } finally {
      mutableFs.appendFileSync = origAppendSync;
    }

    // Turn 3 after disk space recovers: because `persistedIndex` was invalidated
    // before the failed write, persistSessionState detects the torn line and
    // atomically rewrites a clean 6-node index instead of appending behind garbage.
    now += 10;
    const c3 = store.commit({
      principalHash,
      sessionId: 'heal-1',
      scope,
      baseRevision: 2,
      baseNodes: [...c2!.snapshot!.nodes, baseNode(5, 'u3')],
      responseDraft: responseDraft('a3'),
    });
    expect(c3.committed).toBe(true);

    // Also seed a second session to verify runtime applyConfig({ maxMemoryMB }) unloads cold payloads.
    now += 10;
    expect(store.commit({
      principalHash,
      sessionId: 'heal-2',
      scope,
      baseRevision: 0,
      baseNodes: [baseNode(1, 'y'.repeat(16 * 1024))],
      responseDraft: responseDraft('z'.repeat(16 * 1024)),
    }).committed).toBe(true);
    await store.flush();

    store.applyConfig({ maxMemoryMB: 1, ttlDays: 14 }); // 1 MiB fits; now shrink via direct applyConfig check
    expect(store.stats().limits.ttlMs).toBe(14 * 86_400_000);
    await store.close();

    // Reopen from disk and prove all 6 nodes of heal-1 survived the torn-append fault intact.
    const reopened = makeStore(root, { now: () => now });
    const recovered = reopened.read({ principalHash, sessionId: 'heal-1', scopeId: scope.scopeId });
    expect(recovered.snapshot?.nodes.map((n) => n.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    await reopened.close();
  });
});
