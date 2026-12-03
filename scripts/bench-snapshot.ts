/**
 * Local, deterministic baseline for the session-snapshot write path.
 *
 * `SessionSnapshotStore.recordTurn` runs on the request-completion path. The
 * expensive work — media base64 decode + sha256, the content-addressed media
 * write, `JSON.stringify` + `Buffer.byteLength` of the whole turn (capped at
 * `maxTurnMB`, 8 MB by default) — is assembled in the write WORKER, so the
 * caller only pays the response clone and one `postMessage`. This script
 * measures the synchronous portion the request path still pays, the wall time
 * to durability (`flush`), and verifies every turn landed.
 *
 *   bun run bench:snapshot
 *   OCR_BENCH_SNAPSHOT_TURNS=30 bun run bench:snapshot
 *
 * Timings are measurements on THIS machine, not portable CI budgets.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { InputItem, OutputItem } from '../backend/src/ir/types.js';
import {
  SessionSnapshotStore,
  type SnapshotTurnInput,
} from '../backend/src/snapshot/store.js';
import { snapshotRequestViewOf } from '../backend/src/snapshot/view.js';

const turns = positiveInt('OCR_BENCH_SNAPSHOT_TURNS', 20);
const mediaBytes = positiveInt('OCR_BENCH_SNAPSHOT_MEDIA_BYTES', 2 * 1024 * 1024);

function positiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer.`);
  return value;
}

function fmt(value: number, digits = 2): string {
  return Number.isFinite(value) ? value.toFixed(digits) : '—';
}

function stats(samples: number[]): { p50: number; p95: number; max: number; total: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
  return {
    p50: at(50),
    p95: at(95),
    max: sorted.length ? sorted[sorted.length - 1] : NaN,
    total: samples.reduce((a, b) => a + b, 0),
  };
}

/** A realistic pre-compression request view of roughly `bytes` of text. */
function textRequest(bytes: number): InputItem[] {
  const messages = 40;
  const perMessage = Math.max(32, Math.floor(bytes / messages));
  const text = 'y'.repeat(perMessage);
  return Array.from({ length: messages }, (_, i) => ({
    type: 'message' as const,
    role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
    content: [{ type: 'text' as const, text }],
  }));
}

function mediaRequest(raw: Buffer): InputItem[] {
  return [
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'text', text: 'describe this screenshot' },
        {
          type: 'image',
          source: { kind: 'base64', mediaType: 'image/png', data: raw.toString('base64') },
        },
      ],
    },
  ];
}

const responseOutput: OutputItem[] = [
  { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'a short answer' }] },
];

function turnInput(sessionId: string, i: number, input: InputItem[]): SnapshotTurnInput {
  return {
    sessionId,
    turnIndex: i + 1,
    requestId: `${sessionId}-req-${i}`,
    ts: Date.now(),
    servedModel: 'bench-model',
    request: {
      model: 'auto',
      instructions: 'Answer precisely.',
      input,
    },
    response: {
      status: 'completed',
      output: responseOutput,
      usage: { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 0 },
    },
  };
}

interface Scenario {
  label: string;
  input: (i: number) => InputItem[];
}

async function runScenario(root: string, scenario: Scenario, n: number): Promise<{ sync: ReturnType<typeof stats>; wall: number }> {
  const dir = path.join(root, scenario.label.replace(/[^a-z0-9]+/gi, '-'));
  const store = new SessionSnapshotStore({ enabled: true, retentionDays: 30, maxTotalMB: 1024, maxTurnMB: 8, dir });
  const samples: number[] = [];
  const start = performance.now();
  for (let i = 0; i < n; i++) {
    // Build OUTSIDE the timed window: the production caller already holds the
    // request, and a 2 MB `toString('base64')` must not be charged to the store.
    const input = turnInput(`bench-${scenario.label}-${i % 4}`, i, scenario.input(i));
    const t0 = performance.now();
    store.recordTurn(input);
    samples.push(performance.now() - t0);
  }
  await store.flush();
  const wall = performance.now() - start;
  let landed = 0;
  for (let i = 0; i < 4; i++) landed += store.read(`bench-${scenario.label}-${i}`)?.turns.length ?? 0;
  if (landed !== n) throw new Error(`${scenario.label}: expected ${n} turns on disk, found ${landed}`);
  return { sync: stats(samples), wall };
}

async function main(): Promise<void> {
  console.log(
    `[bench] bun ${process.versions.bun ?? 'n/a'} ${os.platform()}/${os.arch()} — ` +
      `turns=${turns}, media=${(mediaBytes / 1024 / 1024).toFixed(1)}MB raw`
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-bench-snapshot-'));
  const widths = [26, 11, 9, 9, 9, 10];
  console.log('\n[bench] SessionSnapshotStore.recordTurn — synchronous portion the request path pays (ms)');
  console.log(
    ['scenario', 'sync-total', 'p50', 'p95', 'max', 'wall(ms)']
      .map((c, i) => c.padEnd(widths[i]))
      .join('  ')
  );

  const scenarios: Scenario[] = [
    { label: 'text 256KB', input: () => textRequest(256 * 1024) },
    { label: 'text 1MB', input: () => textRequest(1024 * 1024) },
    { label: 'text 4MB', input: () => textRequest(4 * 1024 * 1024) },
    {
      label: 'media 2MB repeated',
      input: (() => {
        const raw = Buffer.alloc(mediaBytes, 7);
        return () => mediaRequest(raw);
      })(),
    },
    {
      label: 'media 2MB unique',
      // Every turn carries a DIFFERENT payload, so the dedup `existsSync`
      // short-circuit never fires: this is the first-write cost.
      input: (i: number) => mediaRequest(Buffer.alloc(mediaBytes, i + 1)),
    },
  ];

  for (const scenario of scenarios) {
    const { sync, wall } = await runScenario(root, scenario, turns);
    console.log(
      [
        scenario.label,
        fmt(sync.total, 1),
        fmt(sync.p50, 3),
        fmt(sync.p95, 3),
        fmt(sync.max, 3),
        fmt(wall, 1),
      ]
        .map((c, i) => c.padEnd(widths[i]))
        .join('  ')
    );
  }

  // The OTHER synchronous touch on the request path: the pre-compression
  // freeze at §2B' (snapshotRequestViewOf) runs at request INGRESS, before the
  // upstream call, so its cost sits in front of TTFT, not after the response.
  console.log('\n[bench] snapshotRequestViewOf at request ingress — synchronous clone (ms)');
  console.log(['scenario', 'total', 'p50', 'p95', 'max', ''].map((c, i) => c.padEnd(widths[i])).join('  '));
  for (const scenario of scenarios) {
    const samples: number[] = [];
    let input: InputItem[] = [];
    for (let i = 0; i < turns; i++) {
      // Build outside the timed window, exactly like the store scenario.
      input = scenario.input(i);
      const t0 = performance.now();
      snapshotRequestViewOf({ model: 'auto', input });
      samples.push(performance.now() - t0);
    }
    const s = stats(samples);
    console.log(
      [scenario.label, fmt(s.total, 1), fmt(s.p50, 3), fmt(s.p95, 3), fmt(s.max, 3), '']
        .map((c, i) => c.padEnd(widths[i]))
        .join('  ')
    );
  }

  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    console.warn(`[bench] temp dir left behind (locked): ${root}`);
  }
}

await main();
