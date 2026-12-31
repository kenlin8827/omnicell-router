import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { serve } from 'bun';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootServer, makeConfig as seamMakeConfig } from '../helpers/systemone-seam.js';
import { toCallCredential } from '../../src/providers/boot-direct.js';
import { keyHashPrefix, MACHINE_LOGIN_VALUE } from '../../src/opencode/credentials/types.js';
import { maskSecret } from '../../src/opencode/user-config.js';
// This suite drives the routing judge explicitly —
// pin it once instead of threading the option through every call site.
const makeConfig = (providers: any[], models: any[], systemone?: any): RouterConfig =>
  seamMakeConfig(providers, models, { systemone, disableJudge: true });
import { RouterConfig } from '../../src/config/types.js';
import { RoutingJudge } from '../../src/router/judge.js';
import {
  FAILURE_EVENT_MESSAGE_MAX_CHARS,
  FailureEventLog,
  getFailureEventLog,
  openFailureEventStore,
  setFailureEventLogForTests,
  type FailureEvent,
  type FailureEventStore,
} from '../../src/observability/failure-events.js';
import { ChatCompletionRequest } from '../../src/types/openai.js';
import { evaluateIR, processIR } from '../helpers/ir.js';

// ---------------------------------------------------------------------------
// The failure_events ledger (observability plane): one event per failed
// upstream MODEL CALL, from the serving pool and the routing judge. These
// tests pin the ring/coalescing mechanics, the durable mirror (boot replay),
// BOTH emitters through their real code paths, and the admin read endpoint.
// ---------------------------------------------------------------------------

const originalCwd = process.cwd();
const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-failures-'));
const sandbox = path.join(sandboxRoot, 'plain');
fs.mkdirSync(sandbox);
// Config + state resolve from OCR_HOME (never the cwd) — isolate a throwaway
// home whose bootstrap `default` env holds the placeholder config.
process.env.OCR_HOME = path.join(sandboxRoot, 'home');
process.env.OCR_ENV = 'default';
const ENV_DIR = path.join(process.env.OCR_HOME, 'envs', 'default');
fs.mkdirSync(ENV_DIR, { recursive: true });
fs.writeFileSync(path.join(ENV_DIR, 'config.yaml'), 'port: 3000\nhost: 127.0.0.1\napiKeys: []\nmodels: []\n');
fs.writeFileSync(path.join(ENV_DIR, 'env.json'), JSON.stringify({ name: 'default', type: 'regular', schemaVersion: 1 }));
process.chdir(sandbox);
// Dead-port / localhost upstreams must fail by connection, never through a
// system proxy (HTTP(S)_PROXY would route 127.0.0.1 targets outward).
for (const k of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
  delete process.env[k];
}

afterAll(() => {
  process.chdir(originalCwd);
  try {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

let originalLog: FailureEventLog | undefined;

beforeEach(() => {
  // Fresh memory-only ring per test; the durable store is attached by boot
  // (index.ts) only — server instances in tests stay memory-only by design.
  originalLog = setFailureEventLogForTests(new FailureEventLog());
  RoutingJudge.clearDecisionCache();
});

afterEach(() => {
  RoutingJudge.clearDecisionCache();
});

afterAll(() => {
  setFailureEventLogForTests(originalLog);
});

describe('FailureEventLog — ring, coalescing, filters', () => {
  test('repeats of the same model+provider+keyHashPrefix+errorClass+role fold into one row', () => {
    const log = new FailureEventLog();
    const base = { model: 'm1', provider: 'p', errorClass: 'RATE_LIMITED' as const, status: 429, message: 'rate', role: 'serving' as const };
    log.record({ ...base, sessionId: 's1' }, 1000);
    log.record({ ...base, sessionId: 's2', message: 'rate latest', status: 429 }, 2000); // repeat — coalesces, refreshes detail
    log.record({ ...base, errorClass: 'QUOTA_EXHAUSTED', status: 402, message: 'quota', sessionId: 's3' }, 3000);
    log.record({ ...base, role: 'judge' }, 3500); // different role — own row
    log.record({ ...base }, 11_500); // outside the 10s window — own row

    const rows = log.list(); // newest first
    expect(rows.length).toBe(4);
    const serving = rows.filter((r) => r.role === 'serving' && r.errorClass === 'RATE_LIMITED');
    expect(serving.length).toBe(2);
    const coalesced = serving.find((r) => r.count === 2)!;
    expect(coalesced.ts).toBe(1000); // first occurrence owns ts
    expect(coalesced.lastTs).toBe(2000); // repeat moved lastTs
    expect(coalesced.sessionId).toBe('s1'); // first occurrence owns the attribute
    expect(coalesced.count).toBe(2);
    expect(coalesced.message).toBe('rate latest'); // latest detail, not the first
    expect(coalesced.status).toBe(429);
  });

  test('the brake verdict (tripScope/tripBasis) is preserved when omitted and latest-wins when supplied', () => {
    const log = new FailureEventLog();
    const base = { model: 'm1', provider: 'p', keyHashPrefix: 'aaaa', errorClass: 'RATE_LIMITED' as const, status: 429, message: 'rate', role: 'serving' as const };
    log.record({ ...base, tripScope: 'model_credential', tripBasis: 'classifier' }, 1000);
    // A later repeat without a breaker verdict must not erase the prior one.
    log.record({ ...base, status: undefined, tripScope: undefined, tripBasis: undefined }, 2000);
    expect(log.list()[0].status).toBe(429);
    expect(log.list()[0].tripScope).toBe('model_credential');
    expect(log.list()[0].tripBasis).toBe('classifier');
    // A provided verdict still lands on the same coalesced row.
    log.record({ ...base, tripScope: 'provider_credential', tripBasis: 'escalation' }, 3000);
    expect(log.list().length).toBe(1);
    expect(log.list()[0].tripScope).toBe('provider_credential');
    expect(log.list()[0].tripBasis).toBe('escalation');
  });

  test('the credential axis splits rows: two keys of one model never fold together', () => {
    const log = new FailureEventLog();
    const base = { model: 'm1', provider: 'p', errorClass: 'AUTHENTICATION_ERROR' as const, status: 401, message: 'bad key', role: 'serving' as const };
    // Coalescing is consecutive-only (it compares against the ring head), so
    // runs are interleaved per key the way a round-robin pool would emit them.
    log.record({ ...base, keyHashPrefix: 'aaaa' }, 1000);
    log.record({ ...base, keyHashPrefix: 'aaaa' }, 2000);
    log.record({ ...base, keyHashPrefix: 'bbbb' }, 3000); // other key — own model-credential row
    log.record({ ...base, keyHashPrefix: 'bbbb' }, 4000);

    const rows = log.list();
    expect(rows.length).toBe(2);
    const bbbb = rows.find((r) => r.keyHashPrefix === 'bbbb')!; // newest first
    const aaaa = rows.find((r) => r.keyHashPrefix === 'aaaa')!;
    expect(aaaa.count).toBe(2);
    expect(bbbb.count).toBe(2);
    expect(aaaa.lastTs).toBe(2000);
    expect(bbbb.lastTs).toBe(4000);
    expect(log.list({ keyHashPrefix: 'bbbb' }).map((r) => r.keyHashPrefix)).toEqual(['bbbb']);
  });

  test('an unattributed failure (no credential) is its own model-scope row', () => {
    const log = new FailureEventLog();
    const base = { model: 'm1', provider: 'p', errorClass: 'TIMEOUT' as const, message: 'deadline', role: 'judge' as const };
    log.record(base, 1000);
    log.record({ ...base, keyHashPrefix: 'aaaa' }, 2000); // attributed — never folds into the bare row
    expect(log.list().length).toBe(2);
    expect(log.list({ limit: 1 })[0].keyHashPrefix).toBe('aaaa');
  });

  test('list() narrows by model / provider / errorClass / role and caps by limit', () => {
    const log = new FailureEventLog();
    log.record({ model: 'm1', provider: 'p1', errorClass: 'RATE_LIMITED', status: 429, message: 'a', role: 'serving' }, 1000);
    log.record({ model: 'm2', provider: 'p1', errorClass: 'TIMEOUT', message: 'b', role: 'judge' }, 2000);
    log.record({ model: 'm1', provider: 'p2', errorClass: 'TIMEOUT', message: 'c', role: 'judge' }, 3000);

    expect(log.list().length).toBe(3);
    expect(log.list({ model: 'm1' }).length).toBe(2);
    expect(log.list({ role: 'judge' }).length).toBe(2);
    expect(log.list({ errorClass: 'TIMEOUT' }).map((r) => r.model)).toEqual(['m1', 'm2']); // newest first
    expect(log.list({ model: 'm1', role: 'judge', limit: 1 }).map((r) => r.model)).toEqual(['m1']);
  });

  test('a complete upstream error survives the ledger bound; only oversize text is cut', () => {
    const log = new FailureEventLog();
    // A realistic upstream error payload well past the old 600/400-char caps
    // must be recorded whole for troubleshooting.
    const complete = `Upstream p [chat] returned status 400: data: ${'{"error":{"message":"bad param"}}'.repeat(40)}`;
    log.record({ model: 'm', provider: 'p', errorClass: 'CLIENT_ERROR', message: complete, role: 'serving' }, 1000);
    expect(log.list()[0].message).toBe(complete);

    log.record({ model: 'm', provider: 'p', errorClass: 'UNKNOWN', message: 'x'.repeat(50_000), role: 'serving' }, 2000);
    const row = log.list()[0];
    expect(row.message.length).toBe(FAILURE_EVENT_MESSAGE_MAX_CHARS + 1); // cap + ellipsis
    expect(row.message.endsWith('…')).toBe(true);
  });

  test('the ring holds at most 500 rows (oldest evicted)', () => {
    const log = new FailureEventLog();
    for (let i = 0; i < 505; i++) {
      log.record({ model: `m${i}`, provider: 'p', errorClass: 'UNKNOWN', message: 'x', role: 'serving' }, 1000 + i);
    }
    expect(log.list().length).toBe(500);
    expect(log.list()[0].model).toBe('m504'); // newest survives
    expect(log.list({ limit: 3 }).length).toBe(3);
  });

  test('clear() empties the ring', () => {
    const log = new FailureEventLog();
    log.record({ model: 'm', provider: 'p', errorClass: 'UNKNOWN', message: 'x', role: 'serving' });
    log.clear();
    expect(log.list()).toEqual([]);
  });

  test('remove() deletes ONE row; unknown ids report false', () => {
    const log = new FailureEventLog();
    log.record({ model: 'm1', provider: 'p', errorClass: 'RATE_LIMITED', status: 429, message: 'a', role: 'serving' }, 1000);
    log.record({ model: 'm2', provider: 'p', errorClass: 'TIMEOUT', message: 'b', role: 'judge' }, 2000);
    const rows = log.list(); // newest first
    const victim = rows[0];
    expect(log.remove(victim.id)).toBe(true);
    const after = log.list();
    expect(after.length).toBe(1);
    expect(after[0].model).toBe('m1');
    expect(log.remove('no-such-id')).toBe(false);
  });
});

describe('FailureEventLog durable mirror (traces.db, independent handle)', () => {
  test('rows survive a fresh attach over the same directory (boot replay)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-failstore-'));
    let store: FailureEventStore | null = null;
    let store2: FailureEventStore | null = null;
    let store3: FailureEventStore | null = null;
    try {
      store = await openFailureEventStore(dir);
      expect(store).not.toBeNull();
      const log = new FailureEventLog();
      log.attachStore(store!);
      log.record({ model: 'm1', provider: 'p', keyHashPrefix: 'kp1', errorClass: 'RATE_LIMITED', status: 429, message: 'a', role: 'serving' }, 1000);
      log.record({ model: 'm1', provider: 'p', keyHashPrefix: 'kp1', errorClass: 'RATE_LIMITED', status: 429, message: 'a', role: 'serving', tripScope: 'model_credential', tripBasis: 'classifier' }, 2000); // coalesces to ×2
      log.record({ model: 'm2', provider: 'p', errorClass: 'TIMEOUT', message: 'b', role: 'judge' }, 3000);

      // A fresh log + fresh handle over the SAME dir — the boot-replay shape.
      store2 = await openFailureEventStore(dir);
      const log2 = new FailureEventLog();
      const replayed = log2.attachStore(store2!);
      expect(replayed).toBe(2);
      const rows = log2.list();
      expect(rows.map((r) => r.model)).toEqual(['m2', 'm1']); // newest first
      const m1 = rows.find((r) => r.model === 'm1')!;
      expect(m1.count).toBe(2); // the coalesced count survives the round-trip
      expect(m1.status).toBe(429);
      expect(m1.keyHashPrefix).toBe('kp1'); // the model-credential axis survives too
      expect(m1.tripScope).toBe('model_credential'); // the brake verdict survives the round-trip
      expect(m1.tripBasis).toBe('classifier');

      // clear() wipes ring AND mirror.
      log2.clear();
      store3 = await openFailureEventStore(dir);
      const log3 = new FailureEventLog();
      expect(log3.attachStore(store3!)).toBe(0);

      // remove() takes the mirror row with the ring row.
      const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-failstore-rm-'));
      try {
        const rmStore1 = await openFailureEventStore(dir2);
        const rmLog1 = new FailureEventLog();
        rmLog1.attachStore(rmStore1!);
        rmLog1.record({ model: 'k1', provider: 'p', errorClass: 'UNKNOWN', message: 'x', role: 'serving' }, 1000);
        rmLog1.record({ model: 'k2', provider: 'p', errorClass: 'UNKNOWN', message: 'y', role: 'serving' }, 2000);
        const victim = rmLog1.list()[0];
        expect(rmLog1.remove(victim.id)).toBe(true);

        const rmStore2 = await openFailureEventStore(dir2);
        const rmLog2 = new FailureEventLog();
        expect(rmLog2.attachStore(rmStore2!)).toBe(1);
        expect(rmLog2.list()[0].model).toBe('k1'); // only the survivor replays
        rmStore2?.close();
      } finally {
        // covered by the shared rm retry below (dir2 handled inline)
        for (let i = 0; i < 5; i++) {
          try {
            fs.rmSync(dir2, { recursive: true, force: true });
            break;
          } catch {
            await new Promise((r) => setTimeout(r, 100));
          }
        }
      }
    } finally {
      store?.close();
      store2?.close();
      store3?.close();
      // Windows can hold the WAL files briefly after close — retry the rm.
      for (let i = 0; i < 5; i++) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    }
  });

  test('normalizes a persisted legacy tripScope pair on fresh attach replay', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-failstore-legacy-pair-'));
    let store: FailureEventStore | null = null;
    let store2: FailureEventStore | null = null;
    try {
      store = await openFailureEventStore(dir);
      expect(store).not.toBeNull();
      store!.upsert({
        id: 'legacy-pair-row',
        ts: 1000,
        lastTs: 2000,
        count: 1,
        model: 'm1',
        provider: 'p',
        keyHashPrefix: 'kp1',
        errorClass: 'RATE_LIMITED',
        status: 429,
        message: 'legacy row',
        role: 'serving',
        tripScope: 'pair',
        tripBasis: 'classifier',
      } as unknown as FailureEvent);

      store2 = await openFailureEventStore(dir);
      const log = new FailureEventLog();
      expect(log.attachStore(store2!)).toBe(1);
      const [row] = log.list();
      expect(row.tripScope).toBe('model_credential');
      expect(row.tripBasis).toBe('classifier');
      expect(row.keyHashPrefix).toBe('kp1');
    } finally {
      store?.close();
      store2?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('normalizes a persisted legacy tripScope credential on fresh attach replay', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-failstore-legacy-credential-'));
    let store: FailureEventStore | null = null;
    let store2: FailureEventStore | null = null;
    try {
      store = await openFailureEventStore(dir);
      expect(store).not.toBeNull();
      store!.upsert({
        id: 'legacy-credential-row',
        ts: 1000,
        lastTs: 2000,
        count: 1,
        model: 'm1',
        provider: 'p',
        keyHashPrefix: 'kp1',
        errorClass: 'RATE_LIMITED',
        status: 429,
        message: 'legacy row',
        role: 'serving',
        tripScope: 'credential',
        tripBasis: 'escalation',
      } as unknown as FailureEvent);

      store2 = await openFailureEventStore(dir);
      const log = new FailureEventLog();
      expect(log.attachStore(store2!)).toBe(1);
      const [row] = log.list();
      expect(row.tripScope).toBe('provider_credential');
      expect(row.tripBasis).toBe('escalation');
      expect(row.keyHashPrefix).toBe('kp1');
    } finally {
      store?.close();
      store2?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('Serving emitter — a real candidate-pool failure lands in the ledger', () => {
  test('upstream 429 on every attempt → one coalesced role=serving row', async () => {
    const upstream = serve({
      port: 0,
      async fetch() {
        // Short Retry-After (≤ the in-place wait budget) makes the 429
        // burst-class retriable. The chain holds ONE candidate, so it is the
        // last hope and spends the whole in-place ladder
        // (`DEFAULT_INPLACE_LAST_CANDIDATE_ATTEMPTS`, 3 attempts, each paying
        // the stated 1 s) — every attempt coalesces into the same ledger row.
        return new Response('rate limited', { status: 429, headers: { 'Retry-After': '1' } });
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'rl', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [{ id: 'rl/m1', provider: 'rl', upstreamModel: 'm1', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
      );
      const { orchestrator, registry } = bootServer(config);
      // The seam registers providers WITHOUT a credential chain, but the stamp
      // is what is under test — seed the same chain boot would build for a
      // single inline key (toCallCredential hashes it into the prefix).
      registry.refreshCredentialChain('rl', [toCallCredential('sk-test')]);
      const expectedPrefix = keyHashPrefix('sk-test');
      const req: ChatCompletionRequest = { model: 'rl/m1', messages: [{ role: 'user', content: 'hello' }] };
      // The chain has exactly one candidate: each rung of the last-candidate
      // in-place ladder fails, then the pool exhausts and process() throws.
      await expect(processIR(orchestrator, req)).rejects.toBeTruthy();

      const rows = getFailureEventLog().list();
      expect(rows.length).toBe(1);
      const row = rows[0];
      expect(row.role).toBe('serving');
      expect(row.model).toBe('rl/m1');
      expect(row.provider).toBe('rl');
      expect(row.errorClass).toBe('RATE_LIMITED');
      expect(row.status).toBe(429);
      expect(row.count).toBe(3); // the 3-rung in-place ladder coalesced into one row
      // Model-credential attribution: the provider's single key is stamped on the row, so
      // the console can name the credential that actually failed.
      expect(row.keyHashPrefix).toBe(expectedPrefix);
      // The blast radius the brake applied rides on the row: a plain 429 cools
      // this model × credential only, decided by the classifier's diagnosis (no
      // rule override, no multi-model escalation).
      expect(row.tripScope).toBe('model_credential');
      expect(row.tripBasis).toBe('classifier');
    } finally {
      upstream.stop(true);
    }
  });

  test('explicit-model 400 keeps the complete upstream error in the client error and ledger', async () => {
    // End-to-end reproduction of the truncated-error report: an upstream 400
    // whose JSON body runs well past the old 600/400-char caps, wrapped in an
    // SSE `data:` prefix, must arrive whole in BOTH the client-facing error
    // message and the failure_events row.
    const tail = 'END_OF_UPSTREAM_ERROR';
    const body = JSON.stringify({
      error: { code: 'invalid_parameter_error', param: null, message: `${'x'.repeat(1200)}${tail}` },
    });
    const upstream = serve({
      port: 0,
      async fetch() {
        return new Response(`data: ${body}`, { status: 400, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'rq', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [{ id: 'rq/m1', provider: 'rq', upstreamModel: 'm1', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
      );
      const { orchestrator } = bootServer(config);
      const req: ChatCompletionRequest = { model: 'rq/m1', messages: [{ role: 'user', content: 'hello' }] };

      let thrown: Error | undefined;
      try {
        await processIR(orchestrator, req);
      } catch (err) {
        thrown = err instanceof Error ? err : new Error(String(err));
      }
      expect(thrown).toBeDefined();
      expect(thrown!.message).toContain(`Explicit model 'rq/m1' did not serve`);
      expect(thrown!.message).toContain(tail);
      expect(thrown!.message.length).toBeGreaterThan(1200);

      const rows = getFailureEventLog().list().filter((r) => r.model === 'rq/m1');
      expect(rows.length).toBe(1);
      expect(rows[0].status).toBe(400);
      expect(rows[0].message).toContain(tail);
      expect(rows[0].tripScope).toBeUndefined();
      expect(rows[0].tripBasis).toBeUndefined();
    } finally {
      upstream.stop(true);
    }
  });

  test('rule-disabled 5xx and circuitBreaker.enabled: false record undefined tripScope and tripBasis', async () => {
    const upstream = serve({
      port: 0,
      async fetch() {
        return new Response('server error', { status: 500 });
      },
    });
    try {
      const baseProviders = [{ name: 'nd', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }];
      const baseModels = [{ id: 'nd/m1', provider: 'nd', upstreamModel: 'm1', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }];

      // Case 1: counting.serverErrors disabled via rule.
      const cfgRuleOff = makeConfig(baseProviders, baseModels);
      cfgRuleOff.circuitBreaker = {
        enabled: true,
        rules: {
          counting: {
            serverErrors: { enabled: false },
          },
        },
      };
      const boot1 = bootServer(cfgRuleOff);
      boot1.registry.refreshCredentialChain('nd', [toCallCredential('sk-test')]);
      await expect(processIR(boot1.orchestrator, { model: 'nd/m1', messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeTruthy();
      const rows1 = getFailureEventLog().list().filter((r) => r.model === 'nd/m1');
      expect(rows1.length).toBe(1);
      expect(rows1[0].status).toBe(500);
      expect(rows1[0].tripScope).toBeUndefined();
      expect(rows1[0].tripBasis).toBeUndefined();

      // Case 2: circuitBreaker globally disabled.
      setFailureEventLogForTests(new FailureEventLog());
      const cfgOff = makeConfig(baseProviders, baseModels);
      cfgOff.circuitBreaker = { enabled: false };
      const boot2 = bootServer(cfgOff);
      boot2.registry.refreshCredentialChain('nd', [toCallCredential('sk-test')]);
      await expect(processIR(boot2.orchestrator, { model: 'nd/m1', messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeTruthy();
      const rows2 = getFailureEventLog().list().filter((r) => r.model === 'nd/m1');
      expect(rows2.length).toBe(1);
      expect(rows2[0].status).toBe(500);
      expect(rows2[0].tripScope).toBeUndefined();
      expect(rows2[0].tripBasis).toBeUndefined();
    } finally {
      upstream.stop(true);
    }
  });
});

describe('Decision emitter — wire failure and deadline land as role=judge rows', () => {
  test('upstream 500 → classified routing judge row carrying the triggering session', async () => {
    const upstream = serve({
      port: 0,
      async fetch() {
        return new Response('boom', { status: 500 });
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-fail', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [{ id: 'judge-fail/jev', provider: 'judge-fail', upstreamModel: 'jev', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
      );
      const { registry } = bootServer(config);
      registry.refreshCredentialChain('judge-fail', [toCallCredential('sk-test')]);
      const result = await evaluateIR(
        { model: 'auto', messages: [{ role: 'user', content: 'Prove Fermat.' }] },
        { enabled: true, model: 'judge-fail/jev', timeoutMs: 5000 },
        registry,
        undefined,
        undefined,
        'sess-judge-1'
      );
      expect(result).toBeNull();

      const rows = getFailureEventLog().list();
      expect(rows.length).toBe(1);
      const row = rows[0];
      expect(row.role).toBe('judge');
      expect(row.model).toBe('judge-fail/jev');
      expect(row.provider).toBe('judge-fail');
      expect(row.errorClass).toBe('SERVICE_UNAVAILABLE');
      expect(row.status).toBe(500);
      expect(row.sessionId).toBe('sess-judge-1');
      expect(row.message).toContain('500');
      // The decision wire call runs through the real registry, so the error
      // carries the credential stamp — the row is model-credential-attributed.
      expect(row.keyHashPrefix).toBe(keyHashPrefix('sk-test'));
    } finally {
      upstream.stop(true);
    }
  });

  test('deadline owns the observation: TIMEOUT row, and the late rejection never double-records', async () => {
    const upstream = serve({
      port: 0,
      async fetch() {
        // Valid answer, but slower than the routing judge deadline — the race fires
        // TIMEOUT first and the abandoned call rejects later.
        await new Promise((r) => setTimeout(r, 400));
        return Response.json({ answers: { tier: { type: 'choice', choice: 'ultra', confidence: 0.99 } } });
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-slow', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test', timeoutMs: 60_000 }],
        [{ id: 'judge-slow/jev', provider: 'judge-slow', upstreamModel: 'jev', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
      );
      const { registry } = bootServer(config);
      const result = await evaluateIR(
        { model: 'auto', messages: [{ role: 'user', content: 'Prove Fermat.' }] },
        { enabled: true, model: 'judge-slow/jev', timeoutMs: 150 },
        registry,
        undefined,
        undefined,
        'sess-judge-2'
      );
      expect(result).toBeNull();

      // Let the late rejection land (the upstream answers at ~400ms).
      await new Promise((r) => setTimeout(r, 800));

      const rows = getFailureEventLog().list();
      expect(rows.length).toBe(1); // exactly one observation for one abandoned call
      const row = rows[0];
      expect(row.role).toBe('judge');
      expect(row.errorClass).toBe('TIMEOUT');
      expect(row.status).toBeUndefined(); // no HTTP response ever arrived
      expect(row.keyHashPrefix).toBeUndefined(); // abandoned call — no credential stamp to attribute
      expect(row.sessionId).toBe('sess-judge-2');
      expect(row.message).toContain('timeout');
    } finally {
      upstream.stop(true);
    }
  });
});

describe('GET /api/admin/failure-events — equality filters, newest first', () => {
  test('the endpoint narrows server-side and reflects the live ring', async () => {
    const upstream = serve({
      port: 0,
      async fetch() {
        return new Response('boom', { status: 500 });
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-ep', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [{ id: 'judge-ep/jev', provider: 'judge-ep', upstreamModel: 'jev', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
      );
      const { app, registry } = bootServer(config);

      const log = getFailureEventLog();
      log.record({ model: 'a/m1', provider: 'a', keyHashPrefix: 'ka', errorClass: 'RATE_LIMITED', status: 429, message: 'x', role: 'serving' }, 1000);
      log.record({ model: 'b/m2', provider: 'b', keyHashPrefix: 'kb', errorClass: 'TIMEOUT', message: 'y', role: 'judge' }, 2000);
      log.record({ model: 'c/m3', provider: 'c', errorClass: 'TIMEOUT', message: 'z', role: 'judge' }, 3000);

      const all = await app.inject({ method: 'GET', url: '/api/admin/failure-events' });
      expect(all.statusCode).toBe(200);
      expect(all.json().events.length).toBe(3);
      expect(all.json().events[0].model).toBe('c/m3'); // newest first

      const filtered = await app.inject({ method: 'GET', url: '/api/admin/failure-events?role=judge&errorClass=TIMEOUT&limit=1' });
      expect(filtered.statusCode).toBe(200);
      const events = filtered.json().events;
      expect(events.length).toBe(1);
      expect(events[0].model).toBe('c/m3');

      // The model-credential axis narrows server-side too.
      const byCredential = await app.inject({ method: 'GET', url: '/api/admin/failure-events?keyHashPrefix=kb' });
      expect(byCredential.statusCode).toBe(200);
      expect(byCredential.json().events.map((e: FailureEvent) => e.model)).toEqual(['b/m2']);

      // Sanity: the routing judge path feeds the same ring (real emission, not seeding).
      await evaluateIR(
        { model: 'auto', messages: [{ role: 'user', content: 'Prove Fermat.' }] },
        { enabled: true, model: 'judge-ep/jev', timeoutMs: 5000 },
        registry
      );
      const after = await app.inject({ method: 'GET', url: '/api/admin/failure-events?provider=judge-ep' });
      expect(after.json().events.length).toBe(1);
      expect(after.json().events[0].role).toBe('judge');
      expect(after.json().events[0].errorClass).toBe('SERVICE_UNAVAILABLE');

      // Single-event DELETE: the seeded row disappears; unknown ids report
      // removed:false (route-entries delete contract).
      const seeded = all.json().events.find((e: FailureEvent) => e.model === 'b/m2')!;
      const del = await app.inject({ method: 'DELETE', url: `/api/admin/failure-events/${encodeURIComponent(seeded.id)}` });
      expect(del.statusCode).toBe(200);
      expect(del.json().removed).toBe(true);
      const afterDel = await app.inject({ method: 'GET', url: '/api/admin/failure-events' });
      expect(afterDel.json().events.some((e: FailureEvent) => e.id === seeded.id)).toBe(false);
      const delUnknown = await app.inject({ method: 'DELETE', url: '/api/admin/failure-events/no-such-id' });
      expect(delUnknown.json().removed).toBe(false);
    } finally {
      upstream.stop(true);
    }
  });

  test('joins credentialLabel / credentialMachineLogin from the provider live chain at read time', async () => {
    const config = makeConfig(
      [{ name: 'labeled-ep', type: 'openai-chat', baseUrl: 'http://localhost:1', apiKey: 'sk-inline' }],
      [{ id: 'labeled-ep/m', provider: 'labeled-ep', upstreamModel: 'm', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
    );
    const { app, registry } = bootServer(config);
    const key = 'sk-labeled-secret-key';
    const prefix = keyHashPrefix(key);
    const unnamedKey = 'sk-unlabeled-secret';
    const unnamedPrefix = keyHashPrefix(unnamedKey);
    registry.refreshCredentialChain('labeled-ep', [
      toCallCredential(key, 'Work account'),
      toCallCredential(unnamedKey),
      toCallCredential(MACHINE_LOGIN_VALUE),
    ]);

    const log = getFailureEventLog();
    log.record({ model: 'labeled-ep/m', provider: 'labeled-ep', keyHashPrefix: prefix, errorClass: 'RATE_LIMITED', message: 'labeled', role: 'serving' }, 1000);
    log.record({ model: 'labeled-ep/m', provider: 'labeled-ep', keyHashPrefix: unnamedPrefix, errorClass: 'RATE_LIMITED', message: 'unnamed', role: 'serving' }, 1500);
    log.record({ model: 'labeled-ep/m', provider: 'labeled-ep', keyHashPrefix: keyHashPrefix(MACHINE_LOGIN_VALUE), errorClass: 'RATE_LIMITED', message: 'machine', role: 'serving' }, 2000);
    log.record({ model: 'labeled-ep/m', provider: 'labeled-ep', keyHashPrefix: 'gone-from-chain', errorClass: 'RATE_LIMITED', message: 'gone', role: 'serving' }, 3000);

    type Row = { message: string; keyHashPrefix?: string; credentialLabel?: string; credentialMaskedKey?: string; credentialMachineLogin?: boolean };
    const read = async (): Promise<Row[]> => (await app.inject({ method: 'GET', url: '/api/admin/failure-events' })).json().events;

    const rows = await read();
    const labeled = rows.find((e) => e.message === 'labeled')!;
    expect(labeled.credentialLabel).toBe('Work account');
    expect(labeled.credentialMaskedKey).toBe(maskSecret(key));
    expect(labeled.credentialMachineLogin).toBeUndefined();
    expect(labeled.keyHashPrefix).toBe(prefix); // ledger identity is untouched

    const unnamed = rows.find((e) => e.message === 'unnamed')!;
    expect(unnamed.credentialLabel).toBeUndefined();
    expect(unnamed.credentialMaskedKey).toBe(maskSecret(unnamedKey));

    const machine = rows.find((e) => e.message === 'machine')!;
    expect(machine.credentialMachineLogin).toBe(true);
    expect(machine.credentialLabel).toBeUndefined();

    const gone = rows.find((e) => e.message === 'gone')!;
    expect(gone.credentialLabel).toBeUndefined();
    expect(gone.credentialMaskedKey).toBeUndefined();
    expect(gone.credentialMachineLogin).toBeUndefined();

    // The join is LIVE: an operator rename lands on the next read without touching ledger rows.
    registry.refreshCredentialChain('labeled-ep', [toCallCredential(key, 'Renamed')]);
    const renamed = (await read()).find((e) => e.message === 'labeled')!;
    expect(renamed.credentialLabel).toBe('Renamed');
  });
});
