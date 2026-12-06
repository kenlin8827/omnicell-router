import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  appendPluginActivity,
  prunePluginActivity,
  readPluginActivity,
  pluginActivityDir,
} from '../../src/plugins/activity-log.js';

describe('plugin activity log', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ocr-activity-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('appends a day JSONL row and reads newest first', () => {
    appendPluginActivity('workbuddy-models', { kind: 'checkin.sweep', message: 'first' }, home);
    appendPluginActivity('workbuddy-models', { kind: 'checkin.sweep', message: 'second' }, home);
    const events = readPluginActivity('workbuddy-models', { home, limit: 10 });
    assert.equal(events.length, 2);
    assert.equal(events[0]!.message, 'second');
    assert.equal(events[1]!.message, 'first');
    assert.equal(events[0]!.kind, 'checkin.sweep');
  });

  it('prunes day files older than the retention window', () => {
    const dir = pluginActivityDir('demo', home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '2020-01-01.jsonl'),
      `${JSON.stringify({ ts: '2020-01-01T00:00:00.000Z', kind: 'x', level: 'info', message: 'old' })}\n`
    );
    writeFileSync(
      join(dir, '2099-01-01.jsonl'),
      `${JSON.stringify({ ts: '2099-01-01T00:00:00.000Z', kind: 'x', level: 'info', message: 'keep' })}\n`
    );
    const removed = prunePluginActivity('demo', { home, retentionDays: 14, now: new Date(2026, 11, 6) });
    assert.ok(removed >= 1);
    assert.equal(existsSync(join(dir, '2020-01-01.jsonl')), false);
    assert.equal(existsSync(join(dir, '2099-01-01.jsonl')), true);
  });

  it('write path auto-prunes and refuses to keep foreign junk forever', () => {
    const dir = pluginActivityDir('demo', home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'not-a-day.txt'), 'nope');
    appendPluginActivity('demo', { kind: 'job', message: 'ok' }, home);
    assert.equal(existsSync(join(dir, 'not-a-day.txt')), false);
    assert.ok(readdirSync(dir).some((n) => n.endsWith('.jsonl')));
  });
});
