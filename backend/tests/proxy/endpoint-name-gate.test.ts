// ADR-0022 amendment (2026-12-28): endpoint names and mihomo group names share
// ONE namespace, because `proxy.routes[].endpoint` is a single token whose
// meaning follows the mode. The charset is enforced on the WRITE side only —
// both config-save routes must refuse a newly written name that breaks it
// (`endpoint-name-invalid`), while names already on disk stay grandfathered so
// an existing install keeps loading and keeps saving everything else.
import '../helpers/sandbox-home.js'; // must precede config imports: OCR_HOME sandbox
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import { registerConsoleRoutes } from '../../src/routes/console.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { setMihomoSidecarDepsForTests } from '../../src/egress-proxy/mihomo-sidecar.js';
import type { ProxyConfig } from '../../src/config/types.js';

describe('endpoint-name write gate (shared namespace with proxy-group names)', () => {
  const app = Fastify();
  let prevProxy: ProxyConfig | undefined;

  const endpoint = (id: string, name: string, url = `http://${id}:8080`) => ({
    id, name, url, primary: id === 'a',
  });

  const postConfig = (payload: unknown) => app.inject({
    method: 'POST', url: '/api/admin/config', payload,
  });

  const postRaw = (yaml: string) => app.inject({
    method: 'POST', url: '/api/admin/config/raw', payload: { yaml },
  });

  // Direct write that bypasses the routes — simulates a config file that
  // already carries a pre-amendment (free-form) name on disk.
  const seedDisk = (endpoints: Array<ReturnType<typeof endpoint>>) => {
    saveConfig({ proxy: { mode: 'url', endpoints } as unknown as Partial<ProxyConfig> });
  };

  beforeAll(() => {
    // A save triggers a sidecar reconciliation; keep it inert so an accepted
    // test save never spawns a core or reaches the real taskkill.
    setMihomoSidecarDepsForTests({
      persistSecret: () => {},
      binaryResolver: () => ({ path: null, source: null }),
      spawnImpl: () => ({ pid: 1, on() {}, unref() {} }),
      killTreeImpl: () => true,
      pidByPortImpl: () => 1,
    });
    const registry = new ProviderRegistry(loadConfig(), true);
    registerConsoleRoutes(app, registry, new PipelineOrchestrator({} as never, registry, new FinOpsTracker()));
    prevProxy = loadConfig().proxy;
  });

  afterAll(async () => {
    saveConfig({ proxy: prevProxy });
    await app.close();
  });

  test('a NEW out-of-charset endpoint name is refused on /api/admin/config', async () => {
    seedDisk([endpoint('a', 'alpha')]);
    for (const name of ['东京,出口', 'Bad,Name!']) {
      const res = await postConfig({
        proxy: { mode: 'url', endpoints: [endpoint('a', 'alpha'), endpoint('b', name)] },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        success: false, status: 'error', code: 'endpoint-name-invalid',
      });
      expect(res.json().message).toContain(name);
      // refused = nothing written
      expect((loadConfig().proxy?.endpoints ?? []).map((e) => e.name)).toEqual(['alpha']);
    }
  });

  test('Unicode, spaces and punctuation are accepted as endpoint names', async () => {
    seedDisk([endpoint('a', 'alpha')]);
    const name = '🇯🇵 东京 / Japan #1';
    const res = await postConfig({ proxy: { mode: 'url', endpoints: [endpoint('a', 'alpha'), endpoint('b', name)] } });
    expect(res.statusCode).toBe(200);
    expect(loadConfig().proxy?.endpoints?.map((e) => e.name)).toContain(name);
  });

  test('a name that DOES match the group charset is accepted and returned', async () => {
    seedDisk([endpoint('a', 'alpha')]);
    const res = await postConfig({
      proxy: { mode: 'url', endpoints: [endpoint('a', 'alpha'), endpoint('b', 'Tokyo-1')] },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { proxy?: ProxyConfig }).proxy?.endpoints?.map((e) => e.name)).toEqual(['alpha', 'Tokyo-1']);
  });

  test('a legacy CJK name re-saved unchanged is grandfathered, and so is a case-only variant', async () => {
    seedDisk([endpoint('a', '东京,出口'), endpoint('b', 'beta')]);

    // same name, other fields edited → allowed (the operator is not locked out)
    const edited = await postConfig({
      proxy: {
        mode: 'url',
        endpoints: [endpoint('a', '东京,出口', 'http://tokyo:9000'), endpoint('b', 'beta')],
      },
    });
    expect(edited.statusCode).toBe(200);
    expect(loadConfig().proxy?.endpoints?.find((e) => e.id === 'a')?.url).toBe('http://tokyo:9000');

    // renaming to another out-of-charset name → refused
    const renamed = await postConfig({
      proxy: { mode: 'url', endpoints: [endpoint('a', '大阪,出口'), endpoint('b', 'beta')] },
    });
    expect(renamed.statusCode).toBe(400);
    expect(renamed.json()).toMatchObject({ code: 'endpoint-name-invalid' });
    expect(loadConfig().proxy?.endpoints?.find((e) => e.id === 'a')?.name).toBe('东京,出口');

    // a case-only variant of a stored name is the SAME token → grandfathered
    const recased = await postConfig({
      proxy: { mode: 'url', endpoints: [endpoint('a', 'Tokyo'), endpoint('b', 'beta')] },
    });
    expect(recased.statusCode).toBe(200);
  });

  test('an unrelated proxy save never trips the gate on a legacy name', async () => {
    seedDisk([endpoint('a', '东京,出口')]);
    const res = await postConfig({ proxy: { enabled: true } });
    expect(res.statusCode).toBe(200);
    expect(loadConfig().proxy?.endpoints?.map((e) => e.name)).toEqual(['东京,出口']);
  });

  // Contract pin, not an endorsement: two rows whose names differ only by case
  // pass the charset gate (both are legal tokens) and the sanitizer then keeps
  // the FIRST one — the write succeeds with a shorter table than the operator
  // submitted. The console page now blocks case-insensitive duplicate names in
  // the draft (EgressPage nameIssueOf → 'duplicate'), so an operator cannot
  // submit this shape from the UI; the collapse stays the documented behavior
  // for raw-YAML writes.
  test('case-only duplicate names collapse to one row on write', async () => {
    seedDisk([endpoint('a', 'alpha')]);
    const res = await postConfig({
      proxy: { mode: 'url', endpoints: [endpoint('a', 'Tokyo'), endpoint('b', 'tokyo')] },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { proxy?: ProxyConfig }).proxy?.endpoints?.map((e) => e.name)).toEqual(['Tokyo']);
    expect(loadConfig().proxy?.endpoints?.map((e) => e.name)).toEqual(['Tokyo']);
  });

  test('the raw-YAML save path enforces the same gate', async () => {
    seedDisk([endpoint('a', 'alpha')]);
    const refused = await postRaw(`
schemaVersion: 24
upstream:
  proxy:
    mode: url
    endpoints:
      - id: a
        name: alpha
        url: http://a:8080
        primary: true
      - id: b
        name: 东京,出口
        url: http://b:8080
`);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ success: false, status: 'error', code: 'endpoint-name-invalid' });
    expect((loadConfig().proxy?.endpoints ?? []).map((e) => e.name)).toEqual(['alpha']);

    // With the legacy name actually on disk, the raw path grandfatheres it and
    // the new legal row lands.
    seedDisk([endpoint('a', 'alpha'), endpoint('b', '东京,出口')]);
    const ok = await postRaw(`
schemaVersion: 24
upstream:
  proxy:
    mode: url
    endpoints:
      - id: a
        name: alpha
        url: http://a:8080
        primary: true
      - id: b
        name: 东京,出口
        url: http://b:8080
      - id: c
        name: Tokyo-2
        url: http://c:8080
`);
    // The stored legacy name is grandfathered even on the raw path; the new
    // legal row still lands.
    expect(ok.statusCode).toBe(200);
    expect((loadConfig().proxy?.endpoints ?? []).map((e) => e.name)).toEqual(['alpha', '东京,出口', 'Tokyo-2']);
  });
});
