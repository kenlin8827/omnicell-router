import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildConfigEntry,
  buildEffectivePlan,
  clampTtl,
  failureCause,
  probeCredential,
  runDslProbe,
  sanitizeProbePath,
} from '../../src/quota/engine.js';
import { MINIMAX_ADAPTER } from '../../src/quota/adapters/minimax.js';
import { CLI_LOGIN_QUOTA_PREFIX } from '../../src/quota/cli-login.js';
import { MACHINE_LOGIN_VALUE } from '../../src/opencode/credentials/types.js';
import { QuotaProber, setQuotaProber, type QuotaRegistryView } from '../../src/quota/prober.js';
import {
  ProviderTakedownStore,
  setProviderTakedownStoreForTests,
} from '../../src/providers/provider-takedown.js';
import { noteQuotaCoverageInputsChanged } from '../../src/quota/coverage-generation.js';
import { QuotaSnapshotStore, setQuotaStoreForTests } from '../../src/quota/store.js';
import { QuotaEventLog, setQuotaEventLogForTests } from '../../src/quota/events.js';
import { CircuitBreakerManager } from '../../src/resilience/circuit-breaker-manager.js';
import { CredentialStateStore } from '../../src/resilience/credential-state.js';
import { ErrorClassifier } from '../../src/resilience/error-classifier.js';
import { TraceTracker } from '../../src/trace/tracker.js';
import type { RouterConfig } from '../../src/config/types.js';
import type { CredentialPaths } from '../../src/opencode/credentials/paths.js';
import type { QuotaProbeConfigEntry } from '../../src/quota/types.js';
import { DEFAULT_QUOTA_CACHE_TTL_MS } from '../../src/config/defaults.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

function sandboxPaths(tag: string): CredentialPaths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ocr-${tag}-`));
  return {
    configDir: path.join(dir, 'config', 'opencode'),
    dataDir: path.join(dir, 'data', 'opencode'),
    authJsonPath: path.join(dir, 'data', 'opencode', 'auth.json'),
    opencodeDbPath: path.join(dir, 'data', 'opencode', 'opencode.db'),
    installedVersionPath: path.join(dir, 'config', 'opencode', 'installed.version'),
    ocrHome: path.join(dir, 'ocr-home'),
    serviceJsonCandidates: [path.join(dir, 'config', 'opencode', 'service.json')],
  } as CredentialPaths;
}

const fetchStub = (handler: (url: string, init: any) => { status: number; body?: unknown; headers?: Record<string, string> }): typeof fetch =>
  (async (url: any, init: any) => {
    const res = handler(String(url), init);
    return new Response(res.body === undefined ? '' : JSON.stringify(res.body), {
      status: res.status,
      headers: res.headers,
    });
  }) as typeof fetch;

const baseCfg = (over: Partial<RouterConfig> = {}): RouterConfig => ({ quota: {}, ...over } as unknown as RouterConfig);

// ─── Iron rules (L-d only) ──────────────────────────────────────────────────

describe('quota iron rules (config layer)', () => {
  const origin = 'https://gateway.example.com/v1';

  it('sanitizeProbePath: containment + rejects', () => {
    assert.equal(sanitizeProbePath('/billing/credits', origin), 'https://gateway.example.com/billing/credits');
    assert.equal(sanitizeProbePath('../etc', origin), null);
    assert.equal(sanitizeProbePath('//evil.com/x', origin), null);
    assert.equal(sanitizeProbePath('/a@b', origin), null);
    assert.equal(sanitizeProbePath('https://other.com/x', origin), null);
    // Resolution is origin-pinned by construction (relUrl path-joined onto the
    // provider base); an escape attempt that survives the string checks is
    // caught by the post-resolution origin comparison.
    assert.equal(sanitizeProbePath('/x', 'https://api.example.com/v1'), 'https://api.example.com/x');
    assert.equal(sanitizeProbePath('/x', undefined), null); // no origin anchor
  });

  it('covered provider REQUIRES the explicit override field (rule 4d)', () => {
    const raw: QuotaProbeConfigEntry = { url: '/x', windows: { form: 'static', windows: [{ name: 'W', used: { path: 'u' } }] } };
    const silent = buildConfigEntry('deepseek', 0, raw, 'https://api.deepseek.com', ['deepseek']);
    assert.match(silent.error ?? '', /override/);
    const named = buildConfigEntry('deepseek', 0, { ...raw, override: 'deepseek' }, 'https://api.deepseek.com', ['deepseek']);
    assert.ok(named.entry);
    assert.equal(named.entry!.auth, 'bearer'); // inference reuse forced (rule 4b)
    assert.equal(named.entry!.builtin, false);
    assert.match(named.entry!.id, /^override:deepseek$/);
    assert.equal(named.entry!.forkedFrom, 'builtin:deepseek'); // lineage default
  });

  it('override must name a real built-in; unknown keys / method / absolute auth rejected', () => {
    const raw: QuotaProbeConfigEntry = { url: '/x', windows: { form: 'static', windows: [{ name: 'W', used: { path: 'u' } }] } };
    assert.match(buildConfigEntry('deepseek', 0, { ...raw, override: 'nope' }, 'https://api.deepseek.com', ['deepseek']).error ?? '', /matches no built-in/);
    assert.match(buildConfigEntry('mygw', 0, { ...raw, method: 'POST' } as any, origin, []).error ?? '', /unknown key/);
  });

  it('cacheTtl clamps to [60s, 24h]', () => {
    assert.equal(clampTtl(1), QUOTA_TTL_FLOOR);
    assert.equal(clampTtl(999 * 3_600_000), QUOTA_TTL_CEIL);
    assert.equal(clampTtl(undefined), DEFAULT_QUOTA_CACHE_TTL_MS);
  });
});
const QUOTA_TTL_FLOOR = 60_000;
const QUOTA_TTL_CEIL = 24 * 3_600_000;

// ─── Effective plan merge ───────────────────────────────────────────────────

describe('quota effective plan', () => {
  it('release coverage lists every built-in entry (and only built-ins pass validation)', () => {
    const plan = buildEffectivePlan(undefined, () => undefined);
    const ids = new Set(plan.byProvider.keys());
    assert.ok(ids.has('deepseek'), 'deepseek covered');
    assert.ok(ids.has('kimi-code-plan-cn'), 'kimi code plan cn covered');
    assert.ok(!ids.has('maisuitx'), 'long-tail providers are NOT covered out of the box');
    assert.ok(!ids.has('qoder'), 'qoder is not in the OCR catalog — must never be covered');
    assert.equal(plan.rejected.length, 0, 'the built-in table must validate clean');
  });

  it('adapters own their ids absolutely; DSL table covers the rest', () => {
    const plan = buildEffectivePlan(undefined, () => undefined);
    assert.equal(plan.byProvider.get('minimax')?.kind, 'adapter');
    assert.equal(plan.byProvider.get('minimax-cn-coding-plan')?.kind, 'adapter');
    assert.equal(plan.byProvider.get('deepseek')?.kind, 'dsl');
    assert.ok(plan.byProvider.size >= 9, `release coverage present (got ${plan.byProvider.size})`);
  });

  it('config cannot override an adapter-covered provider (v1); it replaces DSL entries only via override', () => {
    const plan = buildEffectivePlan(
      {
        minimax: [{ url: '/x', windows: { form: 'static', windows: [{ name: 'W', used: { path: 'u' } }] } }],
        openrouter: [{ url: '/credits', override: 'openrouter', windows: { form: 'static', windows: [{ name: 'W', used: { path: 'u' } }] } }],
      } as Record<string, QuotaProbeConfigEntry[]>,
      (pid) => (pid === 'openrouter' ? 'https://openrouter.ai/api/v1' : undefined)
    );
    assert.equal(plan.byProvider.get('minimax')?.kind, 'adapter', 'config entry dropped, adapter stays');
    assert.ok(plan.rejected.some((r) => r.id === 'minimax'));
    const or = plan.byProvider.get('openrouter');
    assert.equal(or?.kind, 'dsl');
    assert.equal(or?.kind === 'dsl' ? or.entry.id : '', 'override:openrouter');
    assert.equal(or?.kind === 'dsl' ? or.entry.url : '', 'https://openrouter.ai/credits');
  });

  it('a long-tail provider gets a config entry with no built-in at all', () => {
    const plan = buildEffectivePlan(
      { 'maisuitx': [{ url: '/api/usage', windows: { form: 'static', windows: [{ name: 'Credits', remaining: { path: 'left' }, total: { path: 'cap' } }] } }] } as Record<string, QuotaProbeConfigEntry[]>,
      () => 'http://192.168.18.10:20180/v1'
    );
    const t = plan.byProvider.get('maisuitx');
    assert.equal(t?.kind, 'dsl');
    assert.equal(t?.kind === 'dsl' ? t.entry.url : '', 'http://192.168.18.10:20180/api/usage');
  });
  it('L-e plugin layer fills ONLY providers no higher layer covers', () => {
    const adapter = { id: 'plugin:qoder', providerIds: ['qoder-cn'], probe: async () => ({ ok: true, windows: [] }) };
    const layer = {
      candidateIds: () => ['qoder-cn', 'deepseek', 'minimax'],
      adapterFor: (pid: string) => (pid === 'qoder-cn' ? adapter : undefined),
    };
    const plan = buildEffectivePlan(undefined, () => undefined, layer);
    assert.equal(plan.byProvider.get('qoder-cn')?.kind, 'adapter', 'uncovered provider adopted from the plugin');
    assert.equal((plan.byProvider.get('qoder-cn') as any).adapter.id, 'plugin:qoder');
    assert.equal(plan.byProvider.get('deepseek')?.kind, 'dsl', 'built-in DSL beats the plugin layer');
    assert.equal(plan.byProvider.get('minimax')?.kind, 'adapter', 'built-in adapter beats the plugin layer');
    assert.equal((plan.byProvider.get('minimax') as any).adapter.id, 'minimax', 'the BUILT-IN adapter stays');
  });

  it('L-e operator config beats the plugin layer; a plugin-less provider stays uncovered', () => {
    const adapter = { id: 'plugin:qoder', providerIds: ['qoder-cn'], probe: async () => ({ ok: true, windows: [] }) };
    const plan = buildEffectivePlan(
      { 'qoder-cn': [{ url: '/usage', windows: { form: 'static', windows: [{ name: 'W', used: { path: 'u' } }] } }] } as Record<string, QuotaProbeConfigEntry[]>,
      () => 'https://openapi.qoder.sh/v1',
      { candidateIds: () => ['qoder-cn', 'lonely'], adapterFor: (pid) => (pid === 'qoder-cn' ? adapter : undefined) }
    );
    assert.equal(plan.byProvider.get('qoder-cn')?.kind, 'dsl', 'operator entry (L-d) wins');
    assert.equal(plan.byProvider.has('lonely'), false, 'no capable plugin = no coverage');
  });

  it('a capability that lands AFTER boot still covers its provider (plan rebuilt lazily)', () => {
    // Coverage inputs keep changing after boot: a plugin installed / reloaded /
    // enabled inside the running process, and any provider-def mutation. Their
    // commit points bump the generation stamp, and the plan must be re-derived
    // on the next read — a plan frozen at construction is how a CONNECTED
    // provider ended up with no quota row at all (production, 2026-12-01).
    let capable = false;
    const adapter = {
      id: 'plugin:qoder-models',
      providerIds: ['qoder-cn'],
      probe: async () => ({ ok: true as const, windows: [] }),
    };
    const prober = new QuotaProber({
      registry: fakeRegistry({ 'qoder-cn': [{ keyHashPrefix: 'KQ', key: 'sk-q' }] }),
      pluginLayer: {
        candidateIds: () => ['qoder-cn'],
        adapterFor: (pid) => (capable && pid === 'qoder-cn' ? adapter : undefined),
      },
      config: () => baseCfg(),
    });
    assert.equal(prober.getPlan().byProvider.has('qoder-cn'), false, 'boot universe: no capable plugin yet');
    assert.deepEqual(prober.planProbes(1000), [], 'nothing is due while the provider is uncovered');

    capable = true;
    noteQuotaCoverageInputsChanged();

    assert.equal(prober.getPlan().byProvider.has('qoder-cn'), true, 'the post-boot plugin load is picked up');
    assert.deepEqual(
      prober.planProbes(1000).map((p) => `${p.providerId}#${p.keyHashPrefix}`),
      ['qoder-cn#KQ'],
      'the scheduler probes the newly covered credential without a restart'
    );
  });

  it('probeCredential runs a plugin adapter unchanged (same adapter contract)', async () => {
    const tmp = sandboxPaths('quota-plugin-adapter');
    const store = new QuotaSnapshotStore({ paths: tmp, now: () => 1000 });
    setQuotaStoreForTests(store);
    try {
      let seenKey = '';
      const adapter = {
        id: 'plugin:qoder',
        providerIds: ['qoder-cn'],
        probe: async (ctx: { key: string }) => {
          seenKey = ctx.key;
          return { ok: true as const, windows: [{ name: 'Credits', used: 1, total: 10, remainingPct: 90 }] };
        },
      };
      const res = await probeCredential({ kind: 'adapter', adapter }, {
        providerId: 'qoder-cn',
        key: 'sk-test',
        prefix: 'KQ',
      });
      assert.equal(seenKey, 'sk-test', 'raw key reaches the plugin in-process only');
      assert.ok(res.outcome.ok);
      assert.equal(store.get('qoder-cn', 'KQ')?.entryId, 'adapter:plugin:qoder');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('probeCredential reads a negative cap as no stated ceiling, never as a number', async () => {
    // Vendor sentinel (`cap: -1`) passed straight through rendered as a
    // `0 / -1 · 0%` row — an empty pool the account does not have. The store
    // AND the returned outcome are one accounting plane, so both must say
    // 'no ceiling' rather than disagree.
    const tmp = sandboxPaths('quota-negative-cap');
    const store = new QuotaSnapshotStore({ paths: tmp, now: () => 1000 });
    setQuotaStoreForTests(store);
    try {
      const adapter = {
        id: 'plugin:qoder',
        providerIds: ['qoder-cn'],
        probe: async () => ({
          ok: true as const,
          windows: [{ name: 'Org pool', nameCode: 'orgPool', used: 0, total: -1, remainingPct: 0, unlimited: false }],
        }),
      };
      const res = await probeCredential({ kind: 'adapter', adapter }, { providerId: 'qoder-cn', key: 'dt-x', prefix: 'KN' });
      assert.ok(res.outcome.ok);
      const stored = store.get('qoder-cn', 'KN')?.windows[0];
      const returned = res.outcome.ok ? res.outcome.windows[0] : undefined;
      for (const w of [stored, returned]) {
        assert.equal(w?.total, null, 'the sentinel never survives as a credit count');
        assert.equal(w?.unlimited, true);
        assert.equal(w?.remainingPct, null, 'a percent computed against a fake cap is dropped too');
        assert.equal(w?.used, 0);
      }
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });
});

// ─── Probe execution ────────────────────────────────────────────────────────

describe('quota probe execution', () => {
  it('runDslProbe: bearer auth, successIf, windows, header + 429 split', async () => {
    const plan = buildEffectivePlan(undefined, () => undefined);
    const entry = (plan.byProvider.get('openrouter') as any).entry;
    let seenAuth = '';
    const f = (async (url: any, init: any) => {
      seenAuth = init.headers.Authorization;
      return new Response(JSON.stringify({ usage: 3, limit: 10, limit_remaining: 7 }), { status: 200 });
    }) as typeof fetch;
    const r = await runDslProbe(entry, { key: 'sk-or-test', providerId: 'openrouter', prefix: 'p', fetchImpl: f });
    assert.equal(seenAuth, 'Bearer sk-or-test');
    assert.equal(r.outcome.ok, true);
    assert.equal(r.rateLimited, false);

    const f429 = fetchStub(() => ({ status: 429 }));
    const r429 = await runDslProbe(entry, { key: 'k', providerId: 'openrouter', prefix: 'p', fetchImpl: f429 });
    assert.equal(r429.rateLimited, true);
    assert.equal(r429.outcome.ok, false);

    const f401 = fetchStub(() => ({ status: 401 }));
    const r401 = await runDslProbe(entry, { key: 'k', providerId: 'openrouter', prefix: 'p', fetchImpl: f401 });
    assert.equal(r401.outcome.ok, false);
    assert.equal(r401.outcome.ok ? '' : r401.outcome.reason, 'auth');
  });

  it('uses the Go inference key for the documented allowance endpoint', async () => {
    const target = buildEffectivePlan(undefined, () => undefined).byProvider.get('opencode-go');
    assert.ok(target?.kind === 'dsl');
    const fetchImpl = (async (url, init) => {
      assert.equal(String(url), 'https://opencode.ai/inference/go/v1/usage');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer go-fixture');
      return Response.json({ usage: {
        rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00Z' },
        weekly: { status: 'rate-limited', percent: 100 },
        monthly: { status: 'ok', percent: 50 },
      } });
    }) as typeof fetch;
    const result = await runDslProbe(target.entry, { providerId: 'opencode-go', key: 'go-fixture', prefix: 'go', fetchImpl });
    assert.ok(result.outcome.ok);
    assert.deepEqual(result.outcome.windows.map((w) => w.remainingPct), [70, 0, 50]);
  });

  it('probeCredential lands a snapshot on success and marks staleness (keeps values) on failure', async () => {
    const tmp = sandboxPaths('quota-engine');
    const store = new QuotaSnapshotStore({ paths: tmp, now: () => 1000 });
    setQuotaStoreForTests(store);
    try {
      const plan = buildEffectivePlan(undefined, () => undefined);
      const target = plan.byProvider.get('deepseek')!;
      const ok = await probeCredential(target, {
        providerId: 'deepseek',
        key: 'sk-test',
        prefix: 'K1',
        fetchImpl: fetchStub(() => ({ status: 200, body: { balance_infos: [{ currency: 'CNY', total_balance: '5' }] } })),
      });
      assert.equal(ok.outcome.ok, true);
      assert.equal(store.get('deepseek', 'K1')?.windows[0].name, 'Balance (CNY)');

      const bad = await probeCredential(target, {
        providerId: 'deepseek',
        key: 'sk-test',
        prefix: 'K1',
        fetchImpl: fetchStub(() => ({ status: 500 })),
      });
      assert.equal(bad.outcome.ok, false);
      const snap = store.get('deepseek', 'K1')!;
      assert.equal(snap.windows.length, 1, 'failure keeps the old snapshot');
      assert.ok(snap.lastFailureAt !== undefined, 'failure stamps staleness');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('probeCredential records the raw http exchange on success and on every failure class (memory-only)', async () => {
    const tmp = sandboxPaths('quota-http');
    const store = new QuotaSnapshotStore({ paths: tmp, now: () => 1000 });
    setQuotaStoreForTests(store);
    try {
      const target = buildEffectivePlan(undefined, () => undefined).byProvider.get('deepseek')!;
      const balanceBody = { balance_infos: [{ currency: 'CNY', total_balance: '5' }] };

      const ok = await probeCredential(target, {
        providerId: 'deepseek',
        key: 'sk-test',
        prefix: 'KH',
        fetchImpl: fetchStub(() => ({ status: 200, body: balanceBody })),
      });
      assert.equal(ok.outcome.ok, true);
      const http = store.getLastHttp('deepseek#KH')!;
      assert.ok(http, 'success records the raw exchange');
      assert.equal(http.ok, true);
      assert.equal(http.status, 200);
      assert.match(http.url, /\/user\/balance$/);
      assert.deepEqual(http.body, balanceBody);
      assert.ok(typeof http.durationMs === 'number' && http.durationMs >= 0, 'exchange carries a duration');

      await probeCredential(target, { providerId: 'deepseek', key: 'sk-test', prefix: 'KH', fetchImpl: fetchStub(() => ({ status: 500 })) });
      const bad = store.getLastHttp('deepseek#KH')!;
      assert.equal(bad.ok, false, 'a failing attempt replaces the capture');
      assert.equal(bad.status, 500);
      assert.equal(bad.error, undefined, 'an HTTP 500 IS a response — not a transport failure');

      await probeCredential(target, {
        providerId: 'deepseek',
        key: 'sk-test',
        prefix: 'KH',
        fetchImpl: (async () => {
          throw new Error('connection reset');
        }) as typeof fetch,
      });
      const net = store.getLastHttp('deepseek#KH')!;
      assert.equal(net.ok, false);
      assert.equal(net.error, 'network');
      assert.equal(net.status, undefined, 'no response existed at all');
      // ADR-0009 never-silent: the throw text survives into the capture AND the
      // failure verdict, so the badge says what broke instead of "network".
      assert.match(net.detail ?? '', /Error: connection reset/, 'a transport failure keeps its cause');
      assert.match(store.getFailure('deepseek', 'KH')?.message ?? '', /connection reset/, 'the verdict carries the cause');

      // Capture churn never touches the snapshot: the first success survives.
      assert.equal(store.get('deepseek', 'KH')?.windows[0].name, 'Balance (CNY)');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('a rejected key keeps the upstream sentence (the commonest quota failure)', async () => {
    // Every declaration-table provider answers a dead key with 401 plus a body
    // that says why. Reading the body only on the success path left the badge
    // with a reason word ("credential rejected") and the last-probe dialog
    // empty — the silence this plane exists to remove.
    const plan = buildEffectivePlan(undefined, () => undefined);
    const target = plan.byProvider.get('deepseek')!;
    if (target.kind !== 'dsl') throw new Error('deepseek resolves to a DSL entry in the built-in table');
    const rejection = { error: { message: 'Authentication Fails, Your api key: ****invalid is invalid' } };
    const run = await runDslProbe(target.entry, {
      providerId: 'deepseek',
      key: 'sk-dead',
      prefix: 'KD',
      fetchImpl: fetchStub(() => ({ status: 401, body: rejection })),
    });
    assert.equal(run.outcome.ok, false);
    assert.equal(run.outcome.ok ? '' : run.outcome.reason, 'auth');
    assert.equal(run.http?.status, 401);
    assert.deepEqual(run.http?.body, rejection, 'the rejection body is the evidence — it must be captured');

    const tmp = sandboxPaths('quota-reject-words');
    const store = new QuotaSnapshotStore({ paths: tmp, now: () => 1000 });
    setQuotaStoreForTests(store);
    try {
      await probeCredential(target, { providerId: 'deepseek', key: 'sk-dead', prefix: 'KD', fetchImpl: fetchStub(() => ({ status: 401, body: rejection })) });
      const failure = store.getFailure('deepseek', 'KD');
      assert.ok(failure);
      assert.equal(failure!.reason, 'auth');
      assert.match(failure!.message ?? '', /Authentication Fails/, 'the badge quotes the upstream, not just its own word');
      assert.equal(failure!.statusCode, 401);
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('an adapter that THROWS still lands a verdict and a capture', async () => {
    // An adapter is third-party code: it may reject instead of returning the
    // failure object its contract asks for. Letting that escape killed the
    // whole credential — no failure, no capture, other credentials unprobed — which reads
    // to the operator as a probe that never ran.
    const tmp = sandboxPaths('quota-adapter-throw');
    const store = new QuotaSnapshotStore({ paths: tmp, now: () => 1000 });
    setQuotaStoreForTests(store);
    try {
      const adapter = {
        id: 'plugin:broken',
        providerIds: ['qoder-cn'],
        probe: async () => {
          throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND openapi.qoder.com.cn'), { code: 'ENOTFOUND' }) });
        },
      };
      const res = await probeCredential({ kind: 'adapter', adapter }, { providerId: 'qoder-cn', key: 'dt-x', prefix: 'KB' });
      assert.equal(res.outcome.ok, false);
      assert.equal(res.outcome.ok ? '' : res.outcome.reason, 'network');
      const failure = store.getFailure('qoder-cn', 'KB');
      assert.ok(failure, 'a throwing adapter still produces a verdict');
      assert.match(failure!.message ?? '', /ENOTFOUND/, 'the cause survives into the badge');
      const http = store.getLastHttp('qoder-cn#KB');
      assert.ok(http, 'the last-probe dialog is never empty for a crash');
      assert.match(http!.detail ?? '', /adapter threw: TypeError: fetch failed: ENOTFOUND/);
      assert.equal(http!.url, 'adapter:plugin:broken', 'the adapter id stands in for a URL core never saw');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('failureCause names the class, the message and the transport code (never a bare "network")', () => {
    const enotfound = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND gateway.qoder.com.cn'), { code: 'ENOTFOUND' }),
    });
    assert.equal(failureCause(enotfound), 'TypeError: fetch failed: ENOTFOUND');

    const aborted = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    assert.equal(failureCause(aborted), 'AbortError: This operation was aborted');

    // A non-Error throw still reads, and the line stays display-bounded.
    assert.equal(failureCause('socket hang up'), 'Error: socket hang up');
    assert.ok(failureCause(new Error('x'.repeat(400))).length <= 160, 'bounded by FAILURE_MESSAGE_MAX_CHARS');
  });

  it('a probe that TIMES OUT is a transport verdict, never an auth failure', async () => {
    // The real incident: the gateway hung, the probe's own `AbortSignal.timeout`
    // fired, and Node reports it with `err.name === 'AbortError'` — the name the
    // credential-rejection branch also matches. A slow gateway must not read as
    // "key rejected": a false `auth` verdict makes the operator re-auth a
    // working credential.
    const plan = buildEffectivePlan(undefined, () => undefined);
    const entry = (plan.byProvider.get('openrouter') as any).entry;
    const probe = (err: unknown) =>
      runDslProbe(entry, { key: 'k', providerId: 'openrouter', prefix: 'p', fetchImpl: (async () => { throw err; }) as typeof fetch });

    const undici = Object.assign(new Error('Request timed out'), { name: 'AbortError', timedOut: true });
    const undiciRun = await probe(undici);
    assert.equal(undiciRun.outcome.ok ? '' : undiciRun.outcome.reason, 'timeout', 'undici\'s timedOut AbortError');

    for (const err of [
      Object.assign(new Error('Headers Timeout Error'), { name: 'HeadersTimeoutError' }),
      Object.assign(new Error('body timeout'), { name: 'BodyTimeoutError' }),
      Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'ETIMEDOUT' }) }),
    ]) {
      const run = await probe(err);
      assert.equal(run.outcome.ok ? '' : run.outcome.reason, 'timeout', `named/classified as timeout: ${err}`);
      assert.equal(run.http?.error, 'timeout', 'the capture carries the same verdict the reason does');
    }

    // A PLAIN abort (operator cancel, no timeout provenance) is transport, but it
    // is still not a credential verdict.
    const bare = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    const bareRun = await probe(bare);
    assert.equal(bareRun.outcome.ok ? '' : bareRun.outcome.reason, 'network');
    assert.notEqual(bareRun.outcome.ok ? '' : bareRun.outcome.reason, 'auth');

    // A real dead key still reads `auth` — the timeout branch must not swallow it.
    const dead = await runDslProbe(entry, { key: 'k', providerId: 'openrouter', prefix: 'p', fetchImpl: fetchStub(() => ({ status: 401 })) });
    assert.equal(dead.outcome.ok ? '' : dead.outcome.reason, 'auth');
  });
});

// ─── MiniMax code adapter (L-c) ─────────────────────────────────────────────

describe('minimax quota adapter', () => {
  const tokenPlanBody = {
    base_resp: { status_code: 0, status_msg: 'ok' },
    model_remains: [
      {
        model_name: 'MiniMax-M2',
        current_interval_total_count: 100,
        current_interval_usage_count: 30,
        current_weekly_total_count: 500,
        current_weekly_usage_count: 100,
        remains_time: 60_000,
      },
    ],
  };

  it('token_plan semantics: counts are USED', async () => {
    const urls: string[] = [];
    const r = await MINIMAX_ADAPTER.probe({
      providerId: 'minimax',
      key: 'k',
      now: () => 1_000_000,
      fetchImpl: (async (u: any) => {
        urls.push(String(u));
        return new Response(JSON.stringify(tokenPlanBody), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(r.ok, true);
    assert.equal(urls.length, 1, 'first URL succeeded, no fallback');
    const w = (r as any).windows;
    assert.equal(w.find((x: any) => x.name === 'MiniMax M2 (5h)').used, 30);
    assert.equal(w.find((x: any) => x.name === 'MiniMax M2 (5h)').total, 100);
    assert.equal(w.find((x: any) => x.name === 'MiniMax M2 (5h)').resetAt, 1_060_000, 'remains_time is RELATIVE to probe time');
  });

  it('coding_plan semantics: counts are REMAINING (the inverted mapping)', async () => {
    const r = await MINIMAX_ADAPTER.probe({
      providerId: 'minimax-cn',
      key: 'k',
      now: () => 1_000_000,
      fetchImpl: fetchStub(() => ({
        status: 200,
        body: {
          base_resp: { status_code: 0 },
          model_remains: [
            { modelName: 'MiniMax-M*', currentIntervalTotalCount: 40, currentIntervalUsageCount: 10 },
          ],
        },
      })),
    });
    assert.equal(r.ok, true);
    const w = (r as any).windows.find((x: any) => x.name === 'M-series (5h)');
    // coding_plan counts mean REMAINING: 10 left of 40 => used 30.
    assert.equal(w.used, 30);
    assert.equal(w.total, 40);
  });

  it('percent-only M-series bucket synthesizes on a 100 scale', async () => {
    const r = await MINIMAX_ADAPTER.probe({
      providerId: 'minimax',
      key: 'k',
      fetchImpl: fetchStub(() => ({
        status: 200,
        body: {
          base_resp: { status_code: 0 },
          model_remains: [{ model_name: 'MiniMax-M*', current_interval_remaining_percent: 62.5 }],
        },
      })),
    });
    assert.equal(r.ok, true);
    const w = (r as any).windows[0];
    assert.equal(w.total, 100);
    assert.equal(w.used, 37.5);
  });

  it('multi-URL fallback on 404; auth verdict does NOT fall back', async () => {
    const urls: string[] = [];
    let n = 0;
    const r = await MINIMAX_ADAPTER.probe({
      providerId: 'minimax',
      key: 'k',
      fetchImpl: (async (u: any) => {
        urls.push(String(u));
        n++;
        if (n === 1) return new Response('nope', { status: 404 });
        return new Response(JSON.stringify(tokenPlanBody), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(r.ok, true);
    assert.equal(urls.length, 2, 'fell back to the second URL');

    const r401 = await MINIMAX_ADAPTER.probe({
      providerId: 'minimax',
      key: 'k',
      fetchImpl: fetchStub(() => ({ status: 401 })),
    });
    assert.equal(r401.ok, false);
    assert.equal((r401 as any).reason, 'auth');
  });

  it('envelope error (base_resp.status_code != 0) is a failure at HTTP 200', async () => {
    const r = await MINIMAX_ADAPTER.probe({
      providerId: 'minimax',
      key: 'k',
      fetchImpl: fetchStub(() => ({ status: 200, body: { base_resp: { status_code: 1002, status_msg: 'rate limited' } } })),
    });
    assert.equal(r.ok, false);
    // The refusal body rides the capture: an envelope verdict ("no active
    // token plan subscription") is the operator's only explanation for an
    // empty credential, and the badge caption is built from it.
    const body = (r as any).http?.body as any;
    assert.equal(body?.base_resp?.status_msg, 'rate limited');
  });

  it('region follows the id REGION SEGMENT: minimax-cn-coding-plan probes the China hosts', async () => {
    // Regression: `endsWith('-cn')` missed this id and sent the China key to
    // the GLOBAL host, where it reads as `2049 invalid api key` (an auth
    // verdict, so no fallback) — the credential then sat at `unverified` forever.
    const china: string[] = [];
    const cn = await MINIMAX_ADAPTER.probe({
      providerId: 'minimax-cn-coding-plan',
      key: 'k',
      fetchImpl: (async (u: any) => {
        china.push(String(u));
        return new Response(JSON.stringify(tokenPlanBody), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(cn.ok, true);
    assert.ok(china[0].includes('minimaxi.com'), `first CN host must be minimaxi.com, got ${china[0]}`);

    const global: string[] = [];
    await MINIMAX_ADAPTER.probe({
      providerId: 'minimax-coding-plan',
      key: 'k',
      fetchImpl: (async (u: any) => {
        global.push(String(u));
        return new Response(JSON.stringify(tokenPlanBody), { status: 200 });
      }) as typeof fetch,
    });
    assert.ok(global[0].includes('minimax.io'), `global host must be minimax.io, got ${global[0]}`);
  });

  it('a transport throw keeps its cause AND the probe it happened on', async () => {
    const urls: string[] = [];
    const r = await MINIMAX_ADAPTER.probe({
      providerId: 'minimax',
      key: 'k',
      now: () => 1_000_000,
      fetchImpl: (async (u: any) => {
        urls.push(String(u));
        const cause = Object.assign(new Error('getaddrinfo ENOTFOUND www.minimax.io'), { code: 'ENOTFOUND' });
        throw new TypeError('fetch failed', { cause });
      }) as typeof fetch,
    });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.reason, 'network');
    assert.ok(r.http, 'a failed probe records an exchange — the last-probe dialog must not be empty');
    assert.equal(r.http?.error, 'network');
    assert.match(r.http?.detail ?? '', /TypeError: fetch failed: ENOTFOUND/, 'the capture names what broke');
    assert.match(r.http?.url ?? '', /coding_plan/, 'the probe reported is the LAST one attempted');
    assert.equal(urls.length, 2, 'a network throw is endpoint-shaped, so the fallback chain continues');
  });

  it('a fallback chain reports the probe that answered, not a bare reason code', async () => {
    const r = await MINIMAX_ADAPTER.probe({
      providerId: 'minimax',
      key: 'k',
      now: () => 1_000_000,
      fetchImpl: fetchStub((url) => ({ status: url.includes('coding_plan') ? 500 : 404 })),
    });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.reason, 'status');
    assert.equal(r.http?.status, 500, 'the badge explains the LAST answer, not the first miss');
    assert.match(r.http?.url ?? '', /coding_plan/);
  });
});

// ─── Prober: activation follows credentials ─────────────────────────────────

function fakeRegistry(
  chains: Record<string, { keyHashPrefix: string; key: string }[]>,
  stored?: Record<string, { keyHashPrefix: string; key: string }[]>
): QuotaRegistryView {
  return {
    getCredentialChain: (pid) => chains[pid],
    getProviderApiKey: () => undefined,
    getProviderBaseUrl: () => undefined,
    ...(stored ? { listStoredCredentials: (pid: string) => stored[pid] ?? [] } : {}),
  };
}

describe('quota prober scheduling', () => {
  it('a covered provider with a credential is scheduled immediately; no credential = no probe', async () => {
    const tmp = sandboxPaths('quota-prober');
    const store = new QuotaSnapshotStore({ paths: tmp, now: () => Date.now() });
    setQuotaStoreForTests(store);
    try {
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => baseCfg(),
        fetchImpl: (async () => {
          calls++;
          return new Response(JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: '1' }] }), { status: 200 });
        }) as typeof fetch,
      });
      const due = prober.planProbes(1000);
      assert.deepEqual(due.map((p) => `${p.providerId}#${p.keyHashPrefix}`), ['deepseek#K1']);
      // Uncovered providers never appear:
      assert.ok(!due.some((p) => p.providerId === 'openrouter'));
      await prober.tick(2000);
      assert.equal(calls, 1);
      assert.ok(store.get('deepseek', 'K1'));
      // Second tick: not due again (TTL active).
      const again = prober.planProbes(2100);
      assert.equal(again.length, 0);
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('a provider that owns its own login is one CLI-login credential once the operator claimed it', () => {
    const prober = new QuotaProber({
      registry: {
        ...fakeRegistry({}, {
          'qoder-cli-cn': [
            { keyHashPrefix: 'aaaa', key: MACHINE_LOGIN_VALUE },
            { keyHashPrefix: 'bbbb1234', key: 'sk-real' },
          ],
        }),
        credentialless: (pid) => pid === 'qoder-cli-cn',
      },
      pluginLayer: {
        candidateIds: () => ['qoder-cli-cn', 'deepseek'],
        adapterFor: (pid) => pid === 'qoder-cli-cn'
          ? { id: 'plugin:qoder-cli-models', providerIds: [pid], probe: async () => ({ ok: true, windows: [] }) }
          : undefined,
      },
      config: () => baseCfg(),
    });
    const due = prober.planProbes(1000);
    assert.deepEqual(due.map((p) => `${p.providerId}#${p.keyHashPrefix}`), [
      `qoder-cli-cn#${CLI_LOGIN_QUOTA_PREFIX}`,
      'qoder-cli-cn#bbbb1234',
    ]);
    assert.equal(due[0]?.key, '');
  });

  it('an unclaimed machine login activates nothing: loaded plugin, no connect = no credential', () => {
    const prober = new QuotaProber({
      registry: {
        ...fakeRegistry({}),
        credentialless: (pid) => pid === 'qoder-cli-cn',
        credentiallessOnly: (pid) => pid === 'qoder-cli-cn',
      },
      pluginLayer: {
        candidateIds: () => ['qoder-cli-cn'],
        adapterFor: (pid) => pid === 'qoder-cli-cn'
          ? { id: 'plugin:qoder-cli-models', providerIds: [pid], probe: async () => ({ ok: true, windows: [] }) }
          : undefined,
      },
      config: () => baseCfg(),
    });
    assert.deepEqual(prober.planProbes(1000), []);
  });

  it('a 429 activates the PER-PROVIDER backoff gate (not a per-entry field)', async () => {
    const tmp = sandboxPaths('quota-429');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => baseCfg(),
        fetchImpl: (async () => {
          calls++;
          return new Response('', { status: 429 });
        }) as typeof fetch,
        now: () => 10_000,
      });
      await prober.tick(10_000);
      assert.equal(calls, 1);
      assert.ok(prober.getRateLimitedUntil() > 10_000, 'provider gate active');
      assert.equal(prober.planProbes(11_000).length, 0, 'gate pauses that provider');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('a 429 on the ADAPTER path also activates the provider gate', async () => {
    const tmp = sandboxPaths('quota-429-adapter');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({ minimax: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => baseCfg(),
        fetchImpl: (async () => {
          calls++;
          return new Response('', { status: 429 });
        }) as typeof fetch,
        now: () => 10_000,
      });
      await prober.tick(10_000);
      assert.equal(calls, 1);
      assert.ok(prober.getRateLimitedUntil() > 10_000, 'provider gate active from adapter 429');
      assert.equal(prober.planProbes(11_000).length, 0, 'gate pauses that provider');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('a 429 backoff is PER PROVIDER: one provider\'s gate never pauses the others', async () => {
    const tmp = sandboxPaths('quota-429-per-provider');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      const hits: string[] = [];
      const gateBody = {
        base_resp: { status_code: 0 },
        model_remains: [
          {
            model_name: 'MiniMax-M2',
            current_interval_total_count: 100,
            current_interval_usage_count: 30,
            remains_time: 60_000,
          },
        ],
      };
      const prober = new QuotaProber({
        registry: fakeRegistry({
          deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }],
          minimax: [{ keyHashPrefix: 'K1', key: 'sk-1' }],
        }),
        config: () => baseCfg(),
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const provider = url.includes('deepseek') ? 'deepseek' : 'minimax';
          hits.push(provider);
          return provider === 'deepseek'
            ? new Response('', { status: 429 })
            : new Response(JSON.stringify(gateBody), { status: 200 });
        }) as typeof fetch,
        now: () => 10_000,
      });
      // Both providers are due in the same tick: deepseek answers 429, minimax succeeds.
      await prober.tick(10_000);
      assert.deepEqual(
        [...hits].sort(),
        ['deepseek', 'minimax'],
        'one provider\'s 429 did not stop the other in the same tick'
      );
      assert.ok(prober.getRateLimitedUntil('deepseek') > 10_000, 'deepseek gate active');
      assert.equal(prober.getRateLimitedUntil('minimax'), 0, 'minimax has no gate');
      // While deepseek sits out its window, minimax is still schedulable.
      prober.invalidateCredential('minimax', 'K1');
      assert.deepEqual(
        prober.planProbes(20_000).map((p) => p.providerId),
        ['minimax'],
        'the unaffected provider keeps probing on its own cadence'
      );
      // A scoped refresh of the gated provider is refused; the other provider still refreshes.
      const gated = await prober.refreshNow({ providerId: 'deepseek', keyHashPrefix: 'K1' });
      assert.deepEqual(gated, { probed: 0, pending: 0, rateLimited: true, disabled: false, busy: false });
      const other = await prober.refreshNow({ providerId: 'minimax', keyHashPrefix: 'K1' });
      assert.deepEqual(other, { probed: 1, pending: 0, rateLimited: false, disabled: false, busy: false });
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('activation is credential-store-driven: a stored credential activates probing with NO registry chain', async () => {
    // ADR-0009 §1: model registration is a routing concern. A connected
    // provider whose model list is still empty has no registry chain — the
    // store door is what keeps its quota alive.
    const tmp = sandboxPaths('quota-store-door');
    const store = new QuotaSnapshotStore({ paths: tmp });
    setQuotaStoreForTests(store);
    try {
      const prober = new QuotaProber({
        registry: fakeRegistry({}, { deepseek: [{ keyHashPrefix: 'K9', key: 'sk-9' }] }),
        config: () => baseCfg(),
        fetchImpl: fetchStub(() => ({
          status: 200,
          body: { balance_infos: [{ currency: 'CNY', total_balance: '3' }] },
        })),
        now: () => 1000,
      });
      assert.deepEqual(
        prober.planProbes(1000).map((p) => `${p.providerId}#${p.keyHashPrefix}`),
        ['deepseek#K9'],
        'the store door is the activation source'
      );
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('a never-succeeded credential keeps its failure verdict (and a success retires it)', async () => {
    // The complaint this fixes: a covered credential with a rejected credential read
    // as `unverified` ("not synced yet") forever — no snapshot meant the
    // failure was dropped. The verdict must survive without a snapshot.
    const tmp = sandboxPaths('quota-failure-verdict');
    const store = new QuotaSnapshotStore({ paths: tmp, now: () => 1000 });
    setQuotaStoreForTests(store);
    try {
      const prober = new QuotaProber({
        registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => baseCfg(),
        fetchImpl: fetchStub(() => ({ status: 401 })),
        now: () => 1000,
      });
      await prober.tick(1000);
      assert.equal(store.get('deepseek', 'K1'), undefined, 'no snapshot yet');
      const failure = store.getFailure('deepseek', 'K1');
      assert.ok(failure, 'the verdict is recorded even without a snapshot');
      assert.equal(failure!.reason, 'auth');
      assert.equal(failure!.statusCode, 401);

      // Next cycle (fresh prober, same store): success clears the verdict.
      const okProber = new QuotaProber({
        registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => baseCfg(),
        fetchImpl: fetchStub(() => ({
          status: 200,
          body: { balance_infos: [{ currency: 'CNY', total_balance: '5' }] },
        })),
        now: () => 2000,
      });
      await okProber.tick(2000);
      assert.ok(store.get('deepseek', 'K1'), 'snapshot landed');
      assert.equal(store.getFailure('deepseek', 'K1'), undefined, 'success retires the verdict');
      // The verdict survives a reload of the file (durable, like the snapshot).
      assert.ok(!JSON.stringify(store.get('deepseek', 'K1')).includes('k1'), 'no key material in the snapshot');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('quota.enabled:false is honored live — the kill switch needs no restart', async () => {    const tmp = sandboxPaths('quota-killswitch');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      const cfg = baseCfg();
      const prober = new QuotaProber({
        registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => cfg,
        fetchImpl: (async () => {
          calls++;
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      });
      // Saved off (boot default enabled) — probing schedules normally.
      assert.equal(prober.planProbes(1000).length, 1);
      // Config save flips the switch: planning and ticking stop immediately.
      cfg.quota = { ...cfg.quota, enabled: false };
      assert.equal(prober.planProbes(1000).length, 0, 'disabled engine plans nothing');
      await prober.tick(1000);
      assert.equal(calls, 0, 'disabled engine makes no outbound calls');
      // And back on: resumes without a restart.
      cfg.quota = { ...cfg.quota, enabled: true };
      assert.equal(prober.planProbes(1000).length, 1, 're-enabled engine schedules again');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('reloadConfig rebuilds the plan (save-path hot-sync target of syncRuntimeAuthView)', () => {
    const tmp = sandboxPaths('quota-reload');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      const cfg = baseCfg();
      const prober = new QuotaProber({
        registry: fakeRegistry({}),
        config: () => cfg,
      });
      assert.ok(prober.getPlan().byProvider.get('maisuitx') === undefined);
      (cfg as any).quotaProbes = {
        maisuitx: [{ url: '/api/usage', windows: { form: 'static', windows: [{ name: 'W', used: { path: 'u' } }] } }],
      };
      (cfg as any).providers = [{ name: 'maisuitx', baseUrl: 'http://192.168.18.10:20180/v1' }];
      // buildEffectivePlan resolves the origin through the registry view;
      // a bare registry (no providerConfigs) refuses the entry — correct.
      prober.reloadConfig();
      assert.ok(prober.getPlan().rejected.some((r) => r.id.startsWith('maisuitx')), 'no inference origin -> rejected loudly');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  // ─── Manual refresh: bounded probe INSIDE the request ────────────────────

  const okFetch = (onCall: () => void): typeof fetch =>
    (async () => {
      onCall();
      return new Response(JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: '1' }] }), { status: 200 });
    }) as typeof fetch;

  it('refreshNow probes inside the request and lands the snapshot before it resolves', async () => {
    const tmp = sandboxPaths('quota-refresh-now');
    const store = new QuotaSnapshotStore({ paths: tmp });
    setQuotaStoreForTests(store);
    try {
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => baseCfg(),
        fetchImpl: okFetch(() => calls++),
        now: () => 10_000,
      });
      const report = await prober.refreshNow();
      assert.deepEqual(report, { probed: 1, pending: 0, rateLimited: false, disabled: false, busy: false });
      assert.equal(calls, 1);
      assert.ok(store.get('deepseek', 'K1'), 'snapshot already landed when the request answered');
      // The cycle set the due date exactly like a tick — no double probe.
      assert.equal(prober.planProbes(10_100).length, 0);
      // The user's worst case: manual refresh, then the tick fires one second
      // later. It plans ZERO candidates — no outbound request, no rate limit.
      assert.equal((await prober.tick(10_001)).probed, 0, 'the tick right after a manual cycle probes nothing');
      assert.equal(calls, 1);
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('refreshNow is uncapped (the per-tick cap only bounds ticks)', async () => {
    const tmp = sandboxPaths('quota-refresh-uncapped');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      const chains = Array.from({ length: 7 }, (_, i) => ({ keyHashPrefix: `K${i}`, key: `sk-${i}` }));
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({ deepseek: chains }),
        config: () => baseCfg(),
        fetchImpl: okFetch(() => calls++),
        now: () => 10_000,
      });
      assert.equal((await prober.tick(10_000)).probed, 6, 'tick honors MAX_PER_TICK');
      const report = await prober.refreshNow();
      assert.equal(report.probed, 7, 'manual refresh probes every covered credential');
      assert.equal(calls, 13);
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('refreshNow narrows to ONE credential when an identity is given', async () => {
    const tmp = sandboxPaths('quota-refresh-credential');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({
          deepseek: [
            { keyHashPrefix: 'K1', key: 'sk-1' },
            { keyHashPrefix: 'K2', key: 'sk-2' },
          ],
        }),
        config: () => baseCfg(),
        fetchImpl: okFetch(() => calls++),
        now: () => 10_000,
      });
      const report = await prober.refreshNow({ providerId: 'deepseek', keyHashPrefix: 'K2' });
      assert.equal(report.probed, 1);
      assert.equal(calls, 1);
      assert.equal(prober.planProbes(10_100).length, 1, 'the untouched credential stays due');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('refreshNow refuses when the provider-level 429 gate is active', async () => {
    const tmp = sandboxPaths('quota-refresh-gate');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => baseCfg(),
        fetchImpl: (async () => {
          calls++;
          return new Response('', { status: 429 });
        }) as typeof fetch,
        now: () => 10_000,
      });
      await prober.tick(10_000);
      assert.equal(calls, 1);
      const report = await prober.refreshNow();
      assert.deepEqual(
        report,
        { probed: 0, pending: 0, rateLimited: true, disabled: false, busy: false },
        'the active gate refuses the manual cycle without clearing it'
      );
      assert.equal(calls, 1, 'no outbound call while gated');
      assert.equal(prober.planProbes(10_100).length, 0, 'the gate still pauses scheduling for that provider');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('refreshNow refused by the kill switch leaves the schedule untouched', async () => {
    const tmp = sandboxPaths('quota-refresh-disabled');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      let enabled = true;
      const prober = new QuotaProber({
        registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => ({ quota: { enabled } }) as unknown as RouterConfig,
        fetchImpl: okFetch(() => calls++),
        now: () => 10_000,
      });
      await prober.tick(10_000);
      assert.equal(calls, 1);
      // The credential now carries a due date. Turning the prober off and pressing
      // refresh must answer `disabled` WITHOUT clearing it — otherwise the
      // whole plan would fall due at once when the switch comes back on.
      enabled = false;
      assert.deepEqual(await prober.refreshNow(), {
        probed: 0,
        pending: 0,
        rateLimited: false,
        disabled: true,
        busy: false,
      });
      enabled = true;
      assert.equal(prober.planProbes(10_000).length, 0, 'the refused refresh did not rewrite due dates');
      assert.equal(calls, 1, 'nothing was probed while disabled');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('a mid-cycle 429 stops the manual cycle and leaves the rest due', async () => {
    const tmp = sandboxPaths('quota-refresh-midcycle-429');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({
          deepseek: [
            { keyHashPrefix: 'K1', key: 'sk-1' },
            { keyHashPrefix: 'K2', key: 'sk-2' },
            { keyHashPrefix: 'K3', key: 'sk-3' },
          ],
        }),
        config: () => baseCfg(),
        fetchImpl: (async () => {
          calls++;
          return calls === 2
            ? new Response('', { status: 429 })
            : new Response(JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: '1' }] }), { status: 200 });
        }) as typeof fetch,
        now: () => 10_000,
      });
      const report = await prober.refreshNow();
      assert.deepEqual(report, { probed: 2, pending: 1, rateLimited: true, disabled: false, busy: false });
      assert.equal(calls, 2, 'stopped at the 429 — the third credential was never attempted');
      assert.ok(prober.getRateLimitedUntil() > 10_000);
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('a tick firing during a manual refresh SKIPS — the two never run concurrently', async () => {
    const tmp = sandboxPaths('quota-refresh-exclusive');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => baseCfg(),
        fetchImpl: okFetch(() => calls++),
        now: () => 10_000,
      });
      const manual = prober.refreshNow();
      // The slot is taken synchronously → the tick must skip, not queue.
      const skipped = await prober.tick(10_000);
      assert.equal(skipped.probed, 0, 'tick skipped: due state survives, no queued cycle');
      assert.deepEqual(await manual, { probed: 1, pending: 0, rateLimited: false, disabled: false, busy: false });
      assert.equal(calls, 1, 'exactly one probe — no double-probe from the skipped tick');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('a manual refresh that finds the slot busy answers busy instead of hanging', async () => {
    const tmp = sandboxPaths('quota-refresh-busy');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => baseCfg(),
        fetchImpl: okFetch(() => calls++),
        now: () => 10_000,
      });
      const first = prober.refreshNow();
      // Budget 0 → the waiter must not block on the in-flight cycle.
      const second = await prober.refreshNow({ budgetMs: 0 });
      assert.deepEqual(second, { probed: 0, pending: 0, rateLimited: false, disabled: false, busy: true });
      assert.equal((await first).probed, 1);
      assert.equal(calls, 1, 'the busy answer probed nothing');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('refreshNow stops at its budget and leaves the rest due for the next tick', async () => {
    const tmp = sandboxPaths('quota-refresh-budget');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => baseCfg(),
        fetchImpl: okFetch(() => calls++),
        now: () => 10_000,
      });
      const report = await prober.refreshNow({ budgetMs: 0 });
      assert.deepEqual(report, { probed: 0, pending: 1, rateLimited: false, disabled: false, busy: false });
      assert.equal(calls, 0);
      assert.equal(prober.planProbes(10_100).length, 1, 'the credential is still due → the tick picks it up');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('a second manual refresh inside the cooldown answers `cooldown` without probing', async () => {
    const tmp = sandboxPaths('quota-refresh-cooldown');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      let clock = 10_000;
      const prober = new QuotaProber({
        registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }] }),
        config: () => baseCfg(),
        fetchImpl: okFetch(() => calls++),
        now: () => clock,
      });
      assert.equal((await prober.refreshNow()).probed, 1);
      assert.equal(calls, 1);

      // Inside the window (30 s): the answer is honest, and no second probe runs.
      clock = 10_000 + 29_999;
      const again = await prober.refreshNow();
      assert.equal(again.probed, 0);
      assert.equal(again.cooldown, true, 'the cooldown verdict rides the report');
      assert.equal(again.nextAllowedAt, 10_000 + 30_000);
      assert.equal(calls, 1, 'a cooled-down refresh never reaches the upstream');

      // Past the window the scope is refreshable again.
      clock = 10_000 + 30_001;
      assert.equal((await prober.refreshNow()).probed, 1);
      assert.equal(calls, 2);
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('the cooldown is scoped: a credential refresh does not block the whole-schedule one', async () => {
    const tmp = sandboxPaths('quota-refresh-cooldown-scope');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({
          deepseek: [
            { keyHashPrefix: 'K1', key: 'sk-1' },
            { keyHashPrefix: 'K2', key: 'sk-2' },
          ],
        }),
        config: () => baseCfg(),
        fetchImpl: okFetch(() => calls++),
        now: () => 10_000,
      });
      const one = await prober.refreshNow({ providerId: 'deepseek', keyHashPrefix: 'K1' });
      assert.equal(one.probed, 1);
      assert.equal(calls, 1);

      // K1 is cooled down…
      const cooled = await prober.refreshNow({ providerId: 'deepseek', keyHashPrefix: 'K1' });
      assert.equal(cooled.cooldown, true);
      assert.equal(calls, 1);

      // …but the global scope was never refreshed, so it still probes K1 + K2.
      const global = await prober.refreshNow();
      assert.equal(global.cooldown, undefined);
      assert.equal(global.probed, 2);
      assert.equal(calls, 3);
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('multi-key same-provider 429 stops remaining keys in the same tick and honors Retry-After', async () => {
    const tmp = sandboxPaths('quota-tick-429-ra');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      let calls = 0;
      const prober = new QuotaProber({
        registry: fakeRegistry({
          deepseek: [
            { keyHashPrefix: 'K1', key: 'sk-1' },
            { keyHashPrefix: 'K2', key: 'sk-2' },
            { keyHashPrefix: 'K3', key: 'sk-3' },
          ],
        }),
        config: () => baseCfg(),
        fetchImpl: (async () => {
          calls++;
          return new Response('', { status: 429, headers: { 'Retry-After': '120' } });
        }) as typeof fetch,
        now: () => 10_000,
      });
      await prober.tick(10_000);
      assert.equal(calls, 1, 'remaining keys for the same provider must be skipped inside the same tick');
      assert.ok(prober.getRateLimitedUntil('deepseek') >= 10_000 + 120_000, 'Retry-After header honored as backoff floor');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('provider-only refreshNow({ providerId }) leaves other providers schedule untouched', async () => {
    const tmp = sandboxPaths('quota-refresh-provider-only');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      const hits: string[] = [];
      const gateBody = {
        base_resp: { status_code: 0 },
        model_remains: [{ model_name: 'MiniMax-M2', current_interval_total_count: 100, current_interval_usage_count: 10, remains_time: 60_000 }],
      };
      const prober = new QuotaProber({
        registry: fakeRegistry({
          deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }],
          minimax: [{ keyHashPrefix: 'K1', key: 'sk-1' }],
        }),
        config: () => baseCfg(),
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const provider = url.includes('deepseek') ? 'deepseek' : 'minimax';
          hits.push(provider);
          return provider === 'deepseek'
            ? new Response(JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: '1' }] }), { status: 200 })
            : new Response(JSON.stringify(gateBody), { status: 200 });
        }) as typeof fetch,
        now: () => 10_000,
      });
      await prober.tick(10_000);
      assert.equal(prober.planProbes(10_100).length, 0);
      hits.length = 0;

      const report = await prober.refreshNow({ providerId: 'deepseek' });
      assert.equal(report.probed, 1);
      assert.deepEqual(hits, ['deepseek']);
      // minimax schedule was untouched, so nothing is unexpectedly due right after.
      assert.equal(prober.planProbes(10_100).length, 0);
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('whole-schedule refreshNow({}) keeps gated provider state and reports rateLimited: true', async () => {
    const tmp = sandboxPaths('quota-refresh-partial-gate');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      const gateBody = {
        base_resp: { status_code: 0 },
        model_remains: [{ model_name: 'MiniMax-M2', current_interval_total_count: 100, current_interval_usage_count: 10, remains_time: 60_000 }],
      };
      const prober = new QuotaProber({
        registry: fakeRegistry({
          deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }],
          minimax: [{ keyHashPrefix: 'K1', key: 'sk-1' }],
        }),
        config: () => baseCfg(),
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          return url.includes('deepseek')
            ? new Response('', { status: 429, headers: { 'Retry-After': '120' } })
            : new Response(JSON.stringify(gateBody), { status: 200 });
        }) as typeof fetch,
        now: () => 10_000,
      });
      await prober.tick(10_000);
      assert.ok(prober.getRateLimitedUntil('deepseek') >= 130_000);

      const report = await prober.refreshNow({});
      assert.equal(report.probed, 1, 'ungated minimax was refreshed');
      assert.equal(report.rateLimited, true, 'skipped gated deepseek marks report rateLimited');
      assert.ok(prober.getRateLimitedUntil('deepseek') >= 130_000, 'deepseek gate preserved');
      assert.deepEqual(prober.planProbes(10_100), [], 'deepseek remains paused rather than cleared to due');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('propagates Retry-After > 5m base backoff through probeCredential on BOTH DSL and adapter paths, clamped at 3h', async () => {
    const tmp = sandboxPaths('quota-ra-both-paths');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp }));
    try {
      const headersByProvider: Record<string, string> = { deepseek: '600', minimax: '600' };
      const prober = new QuotaProber({
        registry: fakeRegistry({
          deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }],
          minimax: [{ keyHashPrefix: 'K1', key: 'sk-1' }],
        }),
        config: () => baseCfg(),
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const provider = url.includes('deepseek') ? 'deepseek' : 'minimax';
          return new Response('', { status: 429, headers: { 'Retry-After': headersByProvider[provider] } });
        }) as typeof fetch,
        now: () => 10_000,
      });
      await prober.tick(10_000);
      assert.equal(prober.getRateLimitedUntil('deepseek'), 10_000 + 600_000, 'DSL path honors Retry-After: 600');
      assert.equal(prober.getRateLimitedUntil('minimax'), 10_000 + 600_000, 'adapter path honors Retry-After: 600');

      // Ceiling clamp check (3 h = 10_800_000 ms).
      prober.resetScheduling();
      headersByProvider.deepseek = '99999';
      headersByProvider.minimax = '99999';
      await prober.tick(10_000);
      assert.equal(prober.getRateLimitedUntil('deepseek'), 10_000 + 3 * 3_600_000, 'DSL Retry-After clamped to 3h');
      assert.equal(prober.getRateLimitedUntil('minimax'), 10_000 + 3 * 3_600_000, 'adapter Retry-After clamped to 3h');
    } finally {
      setQuotaStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });
});

// ─── Operator-disabled providers are outside quota tracking ────────────────

describe('quota tracking excludes operator-disabled providers', () => {
  it('a disabled provider is not planned, probed, or refreshed; re-enabling restores it', async () => {
    const tmp = sandboxPaths('quota-disabled-provider');
    setQuotaStoreForTests(new QuotaSnapshotStore({ paths: tmp, now: () => 10_000 }));
    const takedowns = new ProviderTakedownStore({ paths: tmp, now: () => 10_000 });
    setProviderTakedownStoreForTests(takedowns);
    try {
      const hits: string[] = [];
      const prober = new QuotaProber({
        registry: fakeRegistry({
          deepseek: [{ keyHashPrefix: 'K1', key: 'sk-1' }],
          minimax: [{ keyHashPrefix: 'K1', key: 'sk-1' }],
        }),
        config: () => baseCfg(),
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const provider = url.includes('deepseek') ? 'deepseek' : 'minimax';
          hits.push(provider);
          return provider === 'deepseek'
            ? new Response(JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: '1' }] }), { status: 200 })
            : new Response(JSON.stringify({
              base_resp: { status_code: 0 },
              model_remains: [{ model_name: 'MiniMax-M2', current_interval_total_count: 100, current_interval_usage_count: 10, remains_time: 60_000 }],
            }), { status: 200 });
        }) as typeof fetch,
        now: () => 10_000,
      });
      takedowns.disable('deepseek', 'maintenance');

      assert.deepEqual(
        prober.planProbes(10_000).map((p) => `${p.providerId}#${p.keyHashPrefix}`),
        ['minimax#K1'],
        'a disabled provider is not scheduled while other covered providers keep probing'
      );
      await prober.tick(10_000);
      assert.deepEqual(hits, ['minimax'], 'no upstream quota request for the disabled provider');
      hits.length = 0;

      const scoped = await prober.refreshNow({ providerId: 'deepseek' });
      assert.equal(scoped.probed, 0, 'scoped refresh of a disabled provider probes nothing');
      assert.deepEqual(hits, [], 'no upstream request on scoped refresh');
      const whole = await prober.refreshNow({});
      assert.equal(whole.probed, 1, 'whole-schedule refresh skips the disabled provider');
      assert.deepEqual(hits, ['minimax']);
      hits.length = 0;

      takedowns.enable('deepseek');
      assert.deepEqual(
        prober.planProbes(10_100).map((p) => `${p.providerId}#${p.keyHashPrefix}`),
        ['deepseek#K1'],
        're-enabling restores tracking'
      );
    } finally {
      setQuotaStoreForTests(undefined);
      setProviderTakedownStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });

  it('GET /api/admin/quota omits credentials and coverage of a disabled provider', async () => {
    const tmp = sandboxPaths('quota-console-disabled');
    const takedowns = new ProviderTakedownStore({ paths: tmp, now: () => 10_000 });
    setProviderTakedownStoreForTests(takedowns);
    setQuotaProber(new QuotaProber({
      registry: fakeRegistry({ deepseek: [{ keyHashPrefix: 'DISABLEDPFX', key: 'sk-x' }] }),
      config: () => baseCfg(),
    }));
    const { createServer } = await import('../../src/server.js');
    const { loadConfig } = await import('../../src/config/index.js');
    const { app, registry } = createServer(loadConfig(), true);
    try {
      const model = registry.getAllModels()[0];
      assert.ok(model);
      registry.registerModel({ ...model, id: 'deepseek/quota-disabled', provider: 'deepseek' }, false);
      registry.refreshCredentialChain('deepseek', [{ key: 'sk-disabled-provider-key', keyHashPrefix: 'DISABLEDPFX' }]);

      const before = (await app.inject({ method: 'GET', url: '/api/admin/quota' })).json();
      assert.ok(before.credentials.some((p: any) => p.providerId === 'deepseek' && p.keyHashPrefix === 'DISABLEDPFX'));
      assert.ok(before.coverage.some((c: any) => c.providerId === 'deepseek'));

      takedowns.disable('deepseek', 'maintenance');
      const after = (await app.inject({ method: 'GET', url: '/api/admin/quota' })).json();
      assert.equal(
        after.credentials.some((p: any) => p.providerId === 'deepseek'),
        false,
        'the quota directory excludes a disabled provider credential'
      );
      assert.equal(
        after.coverage.some((c: any) => c.providerId === 'deepseek'),
        false,
        'the coverage diagnostics exclude a disabled provider'
      );
    } finally {
      await app.close();
      setQuotaProber(undefined);
      setProviderTakedownStoreForTests(undefined);
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    }
  });
});

// ─── Linkage: QUOTA diagnosis -> quota_events (manager join point) ─────────

describe('quota events linkage', () => {
  it('recordFailureScoped emits one quota event per QUOTA diagnosis (and none for other classes)', () => {
    const log = new QuotaEventLog();
    setQuotaEventLogForTests(log);
    try {
      const tmp = sandboxPaths('quota-link');
      const credentialState = new CredentialStateStore({ paths: tmp });
      const manager = new CircuitBreakerManager(
        { enabled: true, failureThreshold: 3, slidingWindowSize: 20, failureRateThreshold: 0.5, initialCooldownMs: 1000, maxCooldownMs: 50_000, cooldownMultiplier: 2, quotaCooldownMs: 60_000, halfOpenMaxProbes: 1 },
        () => 1_000_000,
        credentialState
      );
      const diag = ErrorClassifier.classify({ status: 402, message: 'Insufficient Balance', usedCredentialKeyHashPrefix: 'K9' }, 'p/x', 'p');
      assert.equal(diag.category, 'QUOTA_EXHAUSTED');
      manager.recordFailureScoped('p/x', diag, 'p', 'K9');
      const other = ErrorClassifier.classify({ status: 500, message: 'boom' }, 'p/x', 'p');
      manager.recordFailureScoped('p/x', other, 'p', 'K9');

      const events = log.list();
      assert.equal(events.length, 1, 'only the QUOTA diagnosis emitted');
      assert.equal(events[0].providerId, 'p');
      assert.equal(events[0].keyHashPrefix, 'K9');
      assert.equal(events[0].reasonCode, 'quota-exhausted');

      // Rule OFF: tripping stops, the LEDGER KEEPS EMITTING (event plane !=
      // policy plane).
      const mgrOff = new CircuitBreakerManager(
        { enabled: true, failureThreshold: 3, slidingWindowSize: 20, failureRateThreshold: 0.5, initialCooldownMs: 1000, maxCooldownMs: 50_000, cooldownMultiplier: 2, quotaCooldownMs: 60_000, halfOpenMaxProbes: 1, rules: { trip: { quota: { enabled: false, cooldownMs: 60_000, scope: 'provider_credential' } } } as any },
        () => 1_000_000,
        new CredentialStateStore({ paths: tmp })
      );
      mgrOff.recordFailureScoped('p/x', diag, 'p', 'K9');
      assert.equal(log.list().length, 2, 'quota trip OFF still emits ledger events');
      fs.rmSync(path.dirname(tmp.ocrHome), { recursive: true, force: true });
    } finally {
      setQuotaEventLogForTests(undefined);
    }
  });
});

// ─── Trace attribution (step 1): per-credential aggregation ──────────────────────

describe('trace per-credential aggregation', () => {
  it('GROUP BY (provider, prefix) skips unattributed turns', () => {
    const t = new TraceTracker(100, undefined);
    const mk = (provider: string, prefix: string | undefined, cost: number) => ({
      requestId: `tr-${provider}-${prefix}-${cost}`,
      sessionId: 's',
      requestNumber: 1,
      timestamp: Date.now(),
      request: { model: 'm', userPromptSummary: '', messageCount: 1, hasSystemPrompt: false, hasToolsOrSchema: false },
      routing: { decisionSource: 'default', targetTier: 'lite', confidence: 1, reason: 'x', sessionRatchetApplied: false },
      execution: { modelUsed: 'm', provider, credentialKeyHashPrefix: prefix, tierUsed: 'lite', latencyMs: 5, fallbackOccurred: false },
      finops: { inputTokens: 10, outputTokens: 1, cachedTokens: 0, costUsd: cost },
    } as any);
    t.record(mk('p1', 'AAA', 0.1));
    t.record(mk('p1', 'AAA', 0.2));
    t.record(mk('p1', 'BBB', 0.3));
    t.record(mk('p2', 'AAA', 0.4));
    t.record(mk('p3', undefined, 0.5));
    const rows = t.getProviderCredentialUsageStats();
    assert.equal(rows.length, 3, 'only attributed credentials');
    const a = rows.find((r) => r.provider === 'p1' && r.keyHashPrefix === 'AAA')!;
    assert.equal(a.requests, 2);
    assert.equal(a.costUsd, 0.3);
  });

  it('counts unpriced turns as a floor, never folding them in as 0', () => {
    const t = new TraceTracker(100, undefined);
    const mk = (prefix: string, cost: number | undefined) => ({
      requestId: `tr-${prefix}-${cost}`,
      sessionId: 's',
      requestNumber: 1,
      timestamp: Date.now(),
      request: { model: 'm', userPromptSummary: '', messageCount: 1, hasSystemPrompt: false, hasToolsOrSchema: false },
      routing: { decisionSource: 'default', targetTier: 'lite', confidence: 1, reason: 'x', sessionRatchetApplied: false },
      execution: { modelUsed: 'm', provider: 'p1', credentialKeyHashPrefix: prefix, tierUsed: 'lite', latencyMs: 5, fallbackOccurred: false },
      finops: { inputTokens: 10, outputTokens: 1, cachedTokens: 0, costUsd: cost },
    } as any);
    t.record(mk('AAA', 0.1));
    t.record(mk('AAA', undefined));
    const rows = t.getProviderCredentialUsageStats();
    const a = rows.find((r) => r.provider === 'p1' && r.keyHashPrefix === 'AAA')!;
    assert.equal(a.requests, 2);
    assert.equal(a.costUsd, 0.1, 'unpriced turn excluded from the sum');
    assert.equal(a.unpricedRequests, 1, 'unpriced turn counted, not folded in as 0');
  });
});

// ─── Console surface (GET /api/admin/quota) — wire-shape smoke ─────────────

describe('quota console surface', () => {
  it('GET /api/admin/quota answers the credentials contract even with no prober', async () => {
    const { createServer } = await import('../../src/server.js');
    const { loadConfig } = await import('../../src/config/index.js');
    const { app } = createServer(loadConfig(), true);
    try {
      const res = await app.inject({ method: 'GET', url: '/api/admin/quota' });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.status, 'ok');
      assert.equal(body.enabled, false, 'prober is a boot (index.ts) singleton — absent here');
      for (const key of ['coverage', 'rejected', 'credentials', 'events']) {
        assert.ok(Array.isArray(body[key]), `${key} must be an array`);
      }
      // Mock-mode registry credentials must be shape-valid rows.
      for (const p of body.credentials) {
        assert.equal(typeof p.providerId, 'string');
        assert.equal(typeof p.keyHashPrefix, 'string');
        assert.equal(typeof p.covered, 'boolean');
        if (p.quota) assert.ok(['probed', 'declared', 'unverified', 'stale'].includes(p.quota.badge));
        // A store machine id must never surface as a display name (it used to
        // leak as a UUID through the credentialId fallback); an unnamed
        // credential carries the masked key instead.
        if (p.label !== undefined) {
          assert.ok(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(p.label), `label looks like a credentialId uuid: ${p.label}`);
        }
        if (p.maskedKey !== undefined) assert.equal(typeof p.maskedKey, 'string');
      }
    } finally {
      await app.close();
    }
  });

  it('shows OpenCode billing without claiming Zen is probeable', async () => {
    const { createServer } = await import('../../src/server.js');
    const { loadConfig } = await import('../../src/config/index.js');
    const { app, registry, orchestrator } = createServer(loadConfig(), true);
    const log = new QuotaEventLog();
    setQuotaEventLogForTests(log);
    try {
      const model = registry.getAllModels()[0];
      assert.ok(model);
      for (const provider of ['opencode', 'opencode-go']) {
        registry.registerModel({ ...model, id: `${provider}/quota-test`, provider }, false);
        registry.refreshCredentialChain(provider, [{ key: 'quota-fixture-key', keyHashPrefix: 'fixture-prefix' }]);
        for (const [i, debit] of [0.004, 0.001, undefined].entries()) {
          orchestrator.getTraceTracker().record({
            requestId: `${provider}-billing-${i}`,
            sessionId: 's', requestNumber: i, timestamp: Date.now(),
            request: { model: model.id, userPromptSummary: '', messageCount: 1, hasSystemPrompt: false, hasToolsOrSchema: false },
            routing: { decisionSource: 'default', targetTier: 'lite', confidence: 1, reason: 'test', sessionRatchetApplied: false },
            execution: { modelUsed: model.id, provider, credentialKeyHashPrefix: 'fixture-prefix', tierUsed: 'lite', latencyMs: 1, fallbackOccurred: false },
            finops: { inputTokens: 10, outputTokens: 1, cachedTokens: 0, costUsd: 99, openCodeBalanceCostUsd: debit },
          });
        }
      }
      log.record({ providerId: 'opencode', keyHashPrefix: 'fixture-prefix', statusCode: 402, reason: 'payment' }, 1000);
      log.record({ providerId: 'opencode', keyHashPrefix: 'fixture-prefix', statusCode: 429, reason: 'rate limited' }, 3000);
      const res = await app.inject({ method: 'GET', url: '/api/admin/quota' });
      assert.equal(res.statusCode, 200);
      const credentials = res.json().credentials.filter((p: { keyHashPrefix: string }) => p.keyHashPrefix === 'fixture-prefix');
      assert.equal(credentials.length, 2);
      const [zen, go] = credentials;
      assert.equal(zen.covered, false);
      assert.deepEqual(zen.openCodeBilling, { observedCostUsd: 0.005, lastPaymentFailureAt: 1000 });
      assert.deepEqual(go.openCodeBilling, { observedCostUsd: 0.005 });
      assert.ok(!res.body.includes('quota-fixture-key'));
    } finally {
      setQuotaEventLogForTests(undefined);
      await app.close();
    }
  });

  it('POST /api/admin/quota/refresh reports quota_disabled with no live prober', async () => {
    const { createServer } = await import('../../src/server.js');
    const { loadConfig } = await import('../../src/config/index.js');
    const { app } = createServer(loadConfig(), true);
    try {
      const res = await app.inject({ method: 'POST', url: '/api/admin/quota/refresh', payload: {} });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.success, false);
      assert.equal(body.reasonCode, 'quota_disabled');
    } finally {
      await app.close();
    }
  });
});
