import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  appendPluginActivity,
  prunePluginActivity,
  readPluginActivity,
  readAllPluginActivity,
  clearPluginActivity,
  clearAllPluginActivity,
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

  it('paginates by offset over the newest-first order', () => {
    const dir = pluginActivityDir('workbuddy-models', home);
    mkdirSync(dir, { recursive: true });
    const row = (ts: string, message: string) =>
      `${JSON.stringify({ ts, kind: 'checkin.sweep', level: 'info', message })}\n`;
    writeFileSync(
      join(dir, '2026-12-01.jsonl'),
      `${row('2026-12-01T10:00:00.000Z', 'first')}${row('2026-12-01T11:00:00.000Z', 'second')}${row('2026-12-01T12:00:00.000Z', 'third')}`
    );
    const page1 = readPluginActivity('workbuddy-models', { home, limit: 2 });
    const page2 = readPluginActivity('workbuddy-models', { home, limit: 2, offset: 2 });
    assert.deepEqual(page1.map((r) => r.message), ['third', 'second']);
    assert.deepEqual(page2.map((r) => r.message), ['first']);
    assert.equal(page2[0]!.pluginId, 'workbuddy-models');
  });

  it('merges every plugin ledger newest first with pluginId attached', () => {
    const dirA = pluginActivityDir('a-models', home);
    const dirB = pluginActivityDir('b-models', home);
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    writeFileSync(
      join(dirA, '2026-12-01.jsonl'),
      `${JSON.stringify({ ts: '2026-12-01T10:00:00.000Z', kind: 'job', level: 'info', message: 'a1' })}\n`
    );
    writeFileSync(
      join(dirB, '2026-12-02.jsonl'),
      `${JSON.stringify({ ts: '2026-12-02T10:00:00.000Z', kind: 'job', level: 'info', message: 'b2' })}\n${JSON.stringify({ ts: '2026-12-02T09:00:00.000Z', kind: 'job', level: 'info', message: 'b1' })}\n`
    );
    const rows = readAllPluginActivity({ home, limit: 10 });
    assert.deepEqual(rows.map((r) => `${r.pluginId}:${r.message}`), ['b-models:b2', 'b-models:b1', 'a-models:a1']);
    const page2 = readAllPluginActivity({ home, limit: 2, offset: 2 });
    assert.deepEqual(page2.map((r) => r.message), ['a1']);
  });

  it('filters by local calendar day at the day-file level', () => {
    const dir = pluginActivityDir('demo', home);
    mkdirSync(dir, { recursive: true });
    const row = (ts: string, message: string) =>
      `${JSON.stringify({ ts, kind: 'job', level: 'info', message })}\n`;
    writeFileSync(join(dir, '2026-12-01.jsonl'), row('2026-12-01T09:00:00.000Z', 'd1'));
    writeFileSync(join(dir, '2026-12-02.jsonl'), row('2026-12-02T09:00:00.000Z', 'd2'));
    writeFileSync(join(dir, '2026-12-03.jsonl'), row('2026-12-03T09:00:00.000Z', 'd3'));
    assert.deepEqual(readPluginActivity('demo', { home, from: '2026-12-02' }).map((r) => r.message), ['d3', 'd2']);
    assert.deepEqual(readPluginActivity('demo', { home, to: '2026-12-01' }).map((r) => r.message), ['d1']);
    assert.deepEqual(
      readPluginActivity('demo', { home, from: '2026-12-01', to: '2026-12-02' }).map((r) => r.message),
      ['d2', 'd1']
    );
    // Malformed bounds are ignored (fail-open), not a silent empty result.
    assert.equal(readPluginActivity('demo', { home, from: 'nonsense' }).length, 3);
  });

  it('clears one ledger and all ledgers (operator sweep)', () => {
    const dirA = pluginActivityDir('a-models', home);
    const dirB = pluginActivityDir('b-models', home);
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    appendPluginActivity('a-models', { kind: 'job', message: 'x' }, home);
    appendPluginActivity('b-models', { kind: 'job', message: 'y' }, home);
    assert.equal(clearPluginActivity('a-models', { home }), true);
    assert.equal(existsSync(dirA), false);
    assert.equal(readPluginActivity('a-models', { home }).length, 0);
    assert.equal(clearPluginActivity('a-models', { home }), false);
    assert.deepEqual(clearAllPluginActivity({ home }), ['b-models']);
    assert.equal(readdirSync(join(home, 'plugins', 'activity')).length, 0);
  });

  it('ranged sweep deletes only day files inside the range; malformed bounds delete nothing', () => {
    const dir = pluginActivityDir('demo', home);
    mkdirSync(dir, { recursive: true });
    const row = (ts: string, message: string) =>
      `${JSON.stringify({ ts, kind: 'job', level: 'info', message })}\n`;
    writeFileSync(join(dir, '2026-12-01.jsonl'), row('2026-12-01T09:00:00.000Z', 'd1'));
    writeFileSync(join(dir, '2026-12-02.jsonl'), row('2026-12-02T09:00:00.000Z', 'd2'));
    writeFileSync(join(dir, '2026-12-03.jsonl'), row('2026-12-03T09:00:00.000Z', 'd3'));
    // A malformed bound is fail-closed: nothing goes.
    assert.equal(clearPluginActivity('demo', { home, from: 'bad' }), false);
    assert.equal(readPluginActivity('demo', { home }).length, 3);
    assert.equal(clearPluginActivity('demo', { home, from: '2026-12-02' }), true);
    assert.deepEqual(readPluginActivity('demo', { home }).map((r) => r.message), ['d1']);
  });
});
