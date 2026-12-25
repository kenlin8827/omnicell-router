import '../helpers/sandbox-home.js';
import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RespStore, type RespNode } from '../../src/session/resp-store.js';
import {
  __resetResponsesSurfaceForTests, flushResponsesRecoveryLog, hasOtherResponseChainOwner,
  hasResponseChainForSession, purgeResponseChainForSessionOwner, responsesCompactSurface, responsesSurface,
} from '../../src/surfaces/responses.js';
import type { ExecutionResult } from '../../src/types/router.js';

const ctx = (apiKeyId: string) => ({ path: '/v1/responses', query: '', apiKeyId });
const result = {
  sessionId: 'shared', modelUsed: 'model', tierUsed: 'lite', fallbackOccurred: false,
  latencyMs: 1, requestId: 'trace',
  response: { id: 'up', model: 'model', createdAt: 1, status: 'completed', output: [
    { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'private' }] },
  ] },
} as ExecutionResult;
const node = (id: string, owner?: string, parent: string | null = null): RespNode => ({
  v: 3, id, parent, owner, sessionId: 'shared', model: 'model', input: [], output: [], createdAt: Date.now(),
});

describe('Responses ownership', () => {
  test('authenticated HTTP turns reject a foreign parent before execution on both Responses routes', async () => {
    const config = loadConfig();
    config.webAuth = { enabled: false };
    config.apiKeys = ['a', 'b'].map(id => ({
      id, key: 'sk-ocr-test-owner-' + id, name: 'same display name',
      role: 'user' as const, enabled: true, createdAt: new Date().toISOString(),
    }));
    const { app } = createServer(config, true);
    try {
      const post = (key: string, parent?: string, suffix = '') => app.inject({
        method: 'POST', url: '/v1/responses' + suffix,
        headers: { authorization: 'Bearer sk-ocr-test-owner-' + key },
        payload: { model: 'auto', input: 'hello', ...(parent ? { previous_response_id: parent } : {}) },
      });
      const first = await post('a');
      expect(first.statusCode).toBe(200);
      const id = first.json().id;
      expect(id).toBeTruthy();
      for (const suffix of ['', '/compact']) {
        expect((await post('b', id, suffix)).statusCode).toBe(400);
      }
      expect((await post('a', id)).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  test('continuation and compact enforce ownership through restart and scoped deletion', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'responses-owner-'));
    const file = path.join(dir, 'chain.jsonl');
    try {
      __resetResponsesSurfaceForTests(file);
      const first = responsesSurface.parse({ model: 'auto', input: 'secret' }, ctx('A'));
      responsesSurface.afterResult!(result, first.state);
      const id = (first.state as { respId: string }).respId;
      const continuation = { model: 'auto', previous_response_id: id, input: 'next' };
      expect(responsesSurface.parse(continuation, ctx('A')).request?.input.length).toBe(3);
      expect(responsesSurface.parse(continuation, ctx('B')).error).toContain('Unknown previous_response_id');
      expect(responsesCompactSurface.parse(continuation, ctx('B')).error).toContain('Unknown previous_response_id');
      expect(responsesCompactSurface.parse(continuation, ctx('A')).request).toBeDefined();
      expect(responsesSurface.parse({ ...continuation, input: [
        { type: 'compaction', encrypted_content: 'opaque' }, { type: 'message', role: 'user', content: 'next' },
      ] }, ctx('B')).error).toContain('Unknown previous_response_id');
      await flushResponsesRecoveryLog();
      __resetResponsesSurfaceForTests(file);
      expect(responsesSurface.parse(continuation, ctx('A')).request).toBeDefined();
      expect(responsesSurface.parse(continuation, ctx('B')).error).toContain('Unknown previous_response_id');
      expect(hasResponseChainForSession('shared', 'A')).toBe(true);
      expect(hasOtherResponseChainOwner('shared', 'B')).toBe(true);
      expect(purgeResponseChainForSessionOwner('shared', 'B')).toBe(0);
      expect(responsesSurface.parse(continuation, ctx('A')).request).toBeDefined();
      expect(purgeResponseChainForSessionOwner('shared', 'A')).toBe(1);
      await flushResponsesRecoveryLog();
      __resetResponsesSurfaceForTests(file);
      expect(responsesSurface.parse(continuation, ctx('A')).error).toContain('Unknown previous_response_id');
    } finally {
      __resetResponsesSurfaceForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('legacy unowned records answer any principal; cross-owner ancestors still fail closed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'responses-owner-store-'));
    const file = path.join(dir, 'chain.jsonl');
    try {
      const store = new RespStore();
      store.enablePersistence({ filePath: file });
      const origin = { model: 'model', provider: 'provider', upstreamModel: 'deployment', credentialPrefix: 'key' };
      const barrier = { type: 'compaction' as const, encrypted_content: 'opaque', payload: {} };
      const first = { ...node('first', 'key:A'), output: [barrier], compactionOrigin: origin };
      store.append(first);
      store.append(node('unowned'));
      store.append(node('cross', 'key:B', 'first'));
      // Push the owned nodes outside the boot warm window so the checks also use the disk index.
      for (let i = 0; i < 110; i++) store.append({ ...node(`cold-${i}`, 'key:C'), sessionId: `other-${i}` });
      await store.flushPersistence();
      const restarted = new RespStore();
      restarted.enablePersistence({ filePath: file });
      // A node written before ownership existed names nobody: it is
      // unattributable, so it answers (the upgrade must not break an in-flight
      // chain). An ancestor that POSITIVELY names another principal does not.
      expect(restarted.buildInput('unowned', 'key:A')).not.toBeNull();
      expect(restarted.buildInput('unowned', 'key:B')).not.toBeNull();
      expect(restarted.buildInput('cross', 'key:B')).toBeNull();
      expect(restarted.getOwned('cross', 'key:A')).toBeUndefined();
      // Compaction origins stay isolated per principal (no legacy namespace hit).
      expect(restarted.compactionOriginOf([barrier], 'key:A')).toEqual(origin);
      expect(restarted.compactionOriginOf([barrier], 'key:B')).toBeUndefined();
      expect(restarted.hasSessionForOtherOwner('shared', 'key:A')).toBe(true);
      expect(restarted.hasSessionForOwner('shared', 'key:A')).toBe(true);
      // key:B's purge takes its own node AND the unattributable legacy one; it
      // leaves key:A's node alone.
      expect(restarted.deleteBySession('shared', 'key:B')).toBe(2);
      await restarted.flushPersistence();
      const again = new RespStore();
      again.enablePersistence({ filePath: file });
      expect(again.getOwned('first', 'key:A')).toBeDefined();
      expect(again.get('cross')).toBeUndefined();
      expect(again.get('unowned')).toBeUndefined();
      expect(again.hasSessionForOtherOwner('shared', 'key:A')).toBe(false);

      // An unauthenticated ('anonymous') node stays read-isolated from named
      // keys, yet is unattributable on delete (aligned with archive/snapshot/
      // native-chain/trace stores) so it never blocks or orphans a key delete.
      again.append(node('anon-node', 'anonymous'));
      expect(again.getOwned('anon-node', 'key:A')).toBeUndefined();
      expect(again.getOwned('anon-node', 'anonymous')).toBeDefined();
      expect(again.hasSessionForOtherOwner('shared', 'key:A')).toBe(false);
      expect(again.deleteBySession('shared', 'key:A')).toBe(2);
      expect(again.get('anon-node')).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
