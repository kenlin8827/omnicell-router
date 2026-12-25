import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config/index.js';
import {
  applyConfig,
  archiveDataset,
  captureDecision,
  datasetHasCapacity,
  datasetStats,
  resetDecisionCaptureConfig,
} from '../../src/capture/decision-capture.js';
import { currentYaml } from '../helpers/current-config.js';

// ---------------------------------------------------------------------------
// Dataset-sink gate (config restructure): the routing judge's decision sink writes
// on the SINGLE key judge.collectEnabled — the old capture-tree
// gates (the audit log's master/sub switches) are gone entirely and the
// capture master no longer involves this sink. Plus: the size cap (the corpus
// bound, NOT the env-archive per-entry cap) and the load-time migration warning for retired keys.
// ---------------------------------------------------------------------------
const originalCwd = process.cwd();
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-decision-capture-'));
// Config resolves from OCR_HOME (never the cwd) — isolate both the config and
// the dataset sink inside a throwaway home, exactly like the isolated runner.
process.env.OCR_HOME = path.join(sandbox, 'home');
// This file owns its home → declare its book-set name too. The isolated
// runner injects a tripwire name (itest) that exists only in the runner's
// sandbox home; inheriting it here would fail resolution under OUR home.
process.env.OCR_ENV = 'default';
const ENV_DIR = path.join(process.env.OCR_HOME, 'envs', 'default');
fs.mkdirSync(ENV_DIR, { recursive: true });
fs.writeFileSync(path.join(ENV_DIR, 'config.yaml'), currentYaml('schemaVersion: 3\nclient:\n  port: 3000\n  host: 127.0.0.1\n  apiKeys: []\n'));
fs.writeFileSync(path.join(ENV_DIR, 'env.json'), JSON.stringify({ name: 'default', type: 'regular', schemaVersion: 1 }));
process.chdir(sandbox);

const DATASET = () => path.join(ENV_DIR, 'data', 'judge-decisions.jsonl');
const flush = () => new Promise((r) => setTimeout(r, 50)); // appendFile is fire-and-forget
const sample = {
  model: 'p/jev',
  provider: 'p',
  upstreamKind: 'converted' as const,
  state: 'user: hi',
  tier: 'plus',
  confidence: 0.5,
  criteriaProfile: 'balanced' as const,
  latencyMs: 1,
};

function clearDataset(): void {
  fs.rmSync(path.join(ENV_DIR, 'data'), { recursive: true, force: true });
}

function writeConfig(yaml: string): void {
  fs.writeFileSync(path.join(ENV_DIR, 'config.yaml'), currentYaml(yaml));
}

/** Run fn with console.warn captured; returns [result, warnings]. */
function withWarnings<T>(fn: () => T): [T, string[]] {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
  try {
    return [fn(), warnings];
  } finally {
    console.warn = originalWarn;
  }
}

afterAll(() => {
  process.chdir(originalCwd);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  resetDecisionCaptureConfig();
  clearDataset();
  writeConfig('schemaVersion: 3\nclient:\n  port: 3000\n  host: 127.0.0.1\n  apiKeys: []\n');
});

describe('dataset gate truth table (single key judge.collectEnabled)', () => {
  const combos: Array<[{ collectEnabled?: boolean } | undefined, boolean]> = [
    [{ collectEnabled: true }, true],
    [{ collectEnabled: false }, false],
    [{} as { collectEnabled?: boolean }, false], // absent = closed (=== true gate)
    [undefined, false], // no config node at all → gate closed
  ];
  for (const [cfg, expected] of combos) {
    test(`collectEnabled=${String(cfg?.collectEnabled)} (cfg=${cfg === undefined ? 'undefined' : 'node'}) → ${expected ? 'writes' : 'silent'}`, async () => {
      applyConfig(cfg);
      captureDecision(sample);
      await flush();
      expect(fs.existsSync(DATASET())).toBe(expected);
      if (expected) {
        const rows = fs.readFileSync(DATASET(), 'utf8').trim().split('\n');
        expect(rows.length).toBe(1);
        const row = JSON.parse(rows[0]);
        expect(row.source).toBe('judge_decision');
        expect(row.tier).toBe('plus');
        // The corpus must say which ladder the row was earned under, or a
        // mixed-variant dataset trains the wrong thing.
        expect(row.criteriaProfile).toBe('balanced');
      }
    });
  }

  test('capture master keys no longer drive the sink (enabled:false + collectEnabled:true still writes; collectEnabled absent never writes)', async () => {
    // The old three-tier inputs are gone from the gate: a requestCapture
    // section OFF (or absent entirely) must NOT suppress the dataset sink.
    writeConfig(
      'schemaVersion: 3\nclient:\n  port: 3000\n  host: 127.0.0.1\n  apiKeys: []\nops:\n  requestCapture:\n    enabled: false\nrouting:\n  judge:\n      collectEnabled: true\n'
    );
    resetDecisionCaptureConfig();
    captureDecision(sample);
    await flush();
    expect(fs.existsSync(DATASET())).toBe(true);
  });
});

describe('hot-apply parity (applyConfig twice, no restart)', () => {
  test('ON → OFF → ON flips take effect immediately', async () => {
    applyConfig({ collectEnabled: true });
    captureDecision(sample);
    await flush();
    expect(fs.readFileSync(DATASET(), 'utf8').trim().split('\n').length).toBe(1);

    // Console save flips collectEnabled off: next decision must not land.
    applyConfig({ collectEnabled: false });
    captureDecision(sample);
    await flush();
    expect(fs.readFileSync(DATASET(), 'utf8').trim().split('\n').length).toBe(1);

    // And back on — writes resume, still without a restart.
    applyConfig({ collectEnabled: true });
    captureDecision(sample);
    await flush();
    expect(fs.readFileSync(DATASET(), 'utf8').trim().split('\n').length).toBe(2);
  });
});

describe('dataset cap (the corpus bound — the dataset is not an archive payload)', () => {
  test('datasetHasCapacity: absent file has capacity; over fake cap does not', () => {
    const missing = path.join(sandbox, 'nope.jsonl');
    expect(datasetHasCapacity(missing, 0)).toBe(true);
    const small = path.join(sandbox, 'small.jsonl');
    fs.writeFileSync(small, 'x'.repeat(300));
    try {
      expect(datasetHasCapacity(small, 0)).toBe(true); // under the REAL 512MB ceiling
      expect(datasetHasCapacity(small, 0, 256)).toBe(false); // fake ceiling — the testable seam
      // The incoming record's own bytes count: 256 + 0 fits, 256 + 1 does not.
      fs.writeFileSync(small, 'y'.repeat(256));
      expect(datasetHasCapacity(small, 0, 256)).toBe(true);
      expect(datasetHasCapacity(small, 1, 256)).toBe(false);
    } finally {
      fs.rmSync(small, { force: true });
    }
  });

  test('cap warning fires ONCE per process and re-triggers only on reset', () => {
    const over = path.join(sandbox, 'over.jsonl');
    fs.writeFileSync(over, 'z'.repeat(1000));
    try {
      const [, w1] = withWarnings(() => {
        expect(datasetHasCapacity(over, 0, 512)).toBe(false);
        expect(datasetHasCapacity(over, 0, 512)).toBe(false);
        expect(datasetHasCapacity(over, 0, 512)).toBe(false);
      });
      const capWarns = w1.filter((w) => w.includes('[judge-decisions]'));
      expect(capWarns.length).toBe(1);
      expect(capWarns[0]).toContain('dataset cap reached, sampling paused');
      // Test seam: reset re-triggers the once-per-process warn.
      resetDecisionCaptureConfig();
      const [, w2] = withWarnings(() => {
        expect(datasetHasCapacity(over, 0, 512)).toBe(false);
      });
      expect(w2.filter((w) => w.includes('[judge-decisions]')).length).toBe(1);
    } finally {
      fs.rmSync(over, { force: true });
    }
  });

  test('stats report size/cap/paused, and archiving (never truncating) resumes the sink', async () => {
    applyConfig({ collectEnabled: true });
    captureDecision(sample);
    await flush();
    const written = fs.statSync(DATASET()).size;
    const stats = datasetStats();
    expect(stats.enabled).toBe(true);
    expect(stats.path).toBe('data/judge-decisions.jsonl');
    expect(stats.sizeBytes).toBe(written);
    expect(stats.capBytes).toBeGreaterThan(written);
    expect(stats.capBytes).toBe(512 * 1024 * 1024); // corpus bound — not the archive entry cap
    expect(stats.paused).toBe(false);

    const archived = archiveDataset();
    expect(archived.ok).toBe(true);
    expect(fs.existsSync(DATASET())).toBe(false);
    const dir = path.dirname(DATASET());
    const kept = fs.readdirSync(dir).filter((f) => f.startsWith('judge-decisions.jsonl.archived.'));
    expect(kept.length).toBe(1);
    // Nothing dropped: the archived copy is byte-identical to what was written.
    expect(fs.statSync(path.join(dir, kept[0])).size).toBe(written);
    expect(datasetStats().paused).toBe(false);

    captureDecision(sample);
    await flush();
    expect(fs.existsSync(DATASET())).toBe(true);
  });
});

describe('removed config keys are stripped, never round-tripped', () => {
  test('a stray legacy `capture:` section is ignored, the real section keeps its values', () => {
    writeConfig([
      'schemaVersion: 3',
      'client:',
      '  port: 3000',
      '  host: 127.0.0.1',
      '  apiKeys: []',
      'capture:', // retired junk key: stripped at load, never round-tripped
      '  enabled: true',
      'ops:',
      '  requestCapture:',
      '    enabled: false',
      '',
    ].join('\n'));
    const cfg = loadConfig();
    expect(cfg.requestCapture?.enabled).toBe(false); // the REAL section wins, defaults untouched
    expect(cfg).not.toHaveProperty('capture'); // junk keys never re-persist on save
  });
});

