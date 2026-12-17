import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RespStore, type RespNode } from '../../src/session/resp-store.js';

describe('Responses recovery through a cold ancestor', () => {
  it('recovers the complete chain even when the first turns were not warmed at boot', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-response-cold-'));
    const filePath = path.join(directory, 'responses-chain.jsonl');
    const count = 110;
    const node = (id: number): RespNode => ({
      v: 3, id: 'turn-' + id, parent: id > 0 ? 'turn-' + (id - 1) : null,
      sessionId: 'cold-replay', model: 'mock-model', createdAt: Date.now() + id,
      input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'prompt-' + id }] }],
      output: [],
    });
    try {
      const writer = new RespStore();
      writer.enablePersistence({ filePath });
      for (let i = 0; i < count; i++) writer.append(node(i));
      await writer.flushPersistence();

      const restarted = new RespStore();
      assert.equal(restarted.enablePersistence({ filePath }).loaded, count);
      assert.ok(restarted.size < count, 'the oldest records must be cold at boot');
      const result = restarted.buildInput('turn-' + (count - 1));
      assert.equal(result?.sessionId, 'cold-replay');
      assert.deepEqual(result?.input, Array.from({ length: count }, (_, i) => node(i).input[0]));
      assert.equal(restarted.deleteBySession('cold-replay'), count);
      await restarted.flushPersistence();

      const afterPurge = new RespStore();
      assert.equal(afterPurge.enablePersistence({ filePath }).loaded, 0);
      assert.equal(afterPurge.buildInput('turn-109'), null);
    } finally {
      fs.rmSync(directory, { force: true, recursive: true });
    }
  });
});
