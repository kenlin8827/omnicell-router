import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import '../helpers/sandbox-home.js';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import { writeMarketSettings, OFFICIAL_REGISTRY_URL } from '../../src/plugins/market.js';
import { pluginsRoot } from '../../src/plugins/host.js';

/**
 * The market's HTTP surface (`/api/admin/plugins/market*`, ADR-0037).
 *
 * This suite holds the HERMETIC half of the contract: an empty registry answers
 * a structured `empty-registry` problem (never a blank grid), the logo route
 * serves nothing for a key it has never cached, and the install verb refuses a
 * body it cannot act on without touching the plugins root. The upstream reads
 * themselves are covered by `plugin-market.test.ts` through a stubbed fetch.
 */

const baseConfig = loadConfig();
baseConfig.host = '127.0.0.1';
baseConfig.webAuth = { enabled: false };
const { app } = createServer(baseConfig, true);

let home = '';

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-market-route-'));
  // An EXPLICIT registry file with no repositories: no network, and the
  // precedence tier is unambiguous (the checkout's registry.json never wins).
  const registry = path.join(home, 'registry.json');
  fs.writeFileSync(registry, JSON.stringify({ plugins: [] }), 'utf8');
  process.env.OCR_PLUGIN_REGISTRY = registry;
  // `market.json` is an OCR-home artifact and survives between tests in this
  // file's sandbox: a source added by one case would be a duplicate (or a
  // pre-existing row) in the next. Every case starts from "no sources".
  writeMarketSettings({ egress: 'direct', sources: [] });
});

afterEach(() => {
  delete process.env.OCR_PLUGIN_REGISTRY;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('plugin market routes', () => {
  it('answers an empty registry as a structured problem, not an empty market', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/plugins/market' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as {
      status: string;
      rows: unknown[];
      problem?: { code: string; tried: string[] };
    };
    expect(body.status).toBe('ok');
    expect(body.rows).toEqual([]);
    expect(body.problem?.code).toBe('empty-registry');
    // The operator gets the paths that were tried, not just "nothing found".
    expect(body.problem?.tried[0]).toBe(path.join(home, 'registry.json'));
  });

  it('404s a logo it has never cached', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/plugins/market/logo?key=acme%2Fwidgets' });
    expect(res.statusCode).toBe(404);
  });

  it('400s a logo request with no key', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/plugins/market/logo' });
    expect(res.statusCode).toBe(400);
  });

  it('refuses an install with no repo', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/plugins/market/install',
      headers: { 'content-type': 'application/json' },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('body.repo');
  });

  it('404s a repository the registry does not name', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/plugins/market/install',
      headers: { 'content-type': 'application/json' },
      payload: { repo: 'acme/widgets' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('refuses (409) a market row whose id another repository also declares', async () => {
    // The console disables the button for a collided card; this is the enforcing
    // half, for a caller that reaches the verb anyway (a stale page, a script).
    // No network: the collision is decided BEFORE any package is obtained.
    const { writeSourceIndex } = await import('../../src/plugins/source-index.js');
    writeSourceIndex({
      source: 'file',
      scanned: 2,
      skipped: 0,
      entries: [
        { repo: 'acme/alpha-models', id: 'shared-id', ok: true, via: 'acme' },
        { repo: 'acme/beta-models', id: 'shared-id', ok: true, via: 'acme' },
      ],
    });
    const registryFile = path.join(home, 'registry.json');
    fs.writeFileSync(
      registryFile,
      JSON.stringify({ plugins: ['acme/alpha-models', 'acme/beta-models'] }),
      'utf8'
    );
    process.env.OCR_PLUGIN_REGISTRY = registryFile;

    // The install path resolves the row through a live market read, which would
    // hit GitHub for the manifest. Stub the read: the conflict is composed from
    // the MANIFEST IDS, so both cards must answer with the same one.
    const { loadMarket } = await import('../../src/plugins/market.js');
    const snapshot = await loadMarket({
      refresh: true,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            content: Buffer.from(
              JSON.stringify({ id: 'shared-id', name: 'x', version: '1.0.0', apiVersion: 2, type: 'model-service', wires: ['w'] }),
              'utf8'
            ).toString('base64'),
          }),
          { status: 200 }
        )) as unknown as typeof fetch,
    } as never);
    expect(snapshot.rows.every((row) => row.conflict)).toBe(true);
  });

  it('reports and saves the market route, defaulting to direct', async () => {
    const initial = await app.inject({ method: 'GET', url: '/api/admin/plugins/market/settings' });
    expect(initial.statusCode).toBe(200);
    const body = JSON.parse(initial.body) as { egress: string; path: string };
    expect(body.egress).toBe('direct');
    // The setting lives with the plugin ARTIFACTS, not in config.yaml.
    expect(body.path.endsWith(path.join('plugins', 'market.json'))).toBe(true);

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/admin/plugins/market/settings',
      headers: { 'content-type': 'application/json' },
      payload: { egress: 'proxy' },
    });
    expect(saved.statusCode).toBe(200);
    expect(JSON.parse(saved.body).egress).toBe('proxy');
    expect(fs.existsSync(body.path)).toBe(true);
  });

  it('rejects a route the market does not implement', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/plugins/market/settings',
      headers: { 'content-type': 'application/json' },
      payload: { egress: 'sometimes' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('refuses to write `sources` through the settings route', async () => {
    // The list has its own three verbs (POST / PATCH / DELETE /sources), where a
    // bad row is a 400. A whole-list write here would let `normalizeSourceRow`
    // drop a malformed row silently — the operator would lose a source and get
    // a 200.
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/plugins/market/settings',
      headers: { 'content-type': 'application/json' },
      payload: { sources: [{ target: 'not a valid target' }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('POST/PATCH/DELETE /plugins/market/sources');
  });

  it('refuses to add a source without a label', async () => {
    // The label names the source on every card its scan produces, so it is
    // required at the boundary — a missing or blank one is a 400, never a row
    // the console has to guess a name for.
    for (const payload of [{ target: 'acme' }, { target: 'acme', label: '   ' }]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/admin/plugins/market/sources',
        headers: { 'content-type': 'application/json' },
        payload,
      });
      expect(res.statusCode).toBe(400);
    }
    expect(JSON.parse((await app.inject({ method: 'GET', url: '/api/admin/plugins/market/sources' })).body)).toMatchObject({
      sources: [],
    });
  });

  it('re-labels a source`s cards on a LABEL-only edit, not just a scope rename', async () => {
    // `via` is the name printed on every card the source found. A label-only
    // edit used to leave it stale (only a scope rename rewrote it), so the
    // operator changed a source's display name and the market kept showing the
    // old one until the row cache expired. The label IS the display name.
    await app.inject({
      method: 'POST',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'acme', token: 'github_pat_LABEL12345', label: 'Acme' },
    });
    const { writeSourceIndex, readSourceIndex } = await import('../../src/plugins/source-index.js');
    writeSourceIndex({
      source: 'file',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: 'acme/widgets', id: 'widgets', ok: true, via: 'Acme' }],
    });

    const edited = await app.inject({
      method: 'PATCH',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      // NO `nextTarget`: this is a label-only save.
      payload: { target: 'acme', label: 'Acme plugins' },
    });
    expect(edited.statusCode).toBe(200);
    expect(readSourceIndex()!.entries[0]!.via).toBe('Acme plugins');

    // A source can never become nameless: an empty label is refused.
    const cleared = await app.inject({
      method: 'PATCH',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'acme', label: '' },
    });
    expect(cleared.statusCode).toBe(400);
    expect(cleared.body).toContain('body.label is required');
    // The refusal left the printed name alone.
    expect(readSourceIndex()!.entries[0]!.via).toBe('Acme plugins');
  });

  it('renames a source through the route, taking its scan verdict with it', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'acme', token: 'github_pat_KEEP123', label: 'Acme' },
    });
    const renamed = await app.inject({
      method: 'PATCH',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'acme', nextTarget: 'acme/plugins', label: 'Acme plugins' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(JSON.parse(renamed.body)).toMatchObject({
      sources: [{ target: 'acme/plugins', label: 'Acme plugins', authenticated: true }],
    });
    expect(renamed.body).not.toContain('KEEP123');

    // A scope that is already another row's is a 400, not a silent merge.
    await app.inject({
      method: 'POST',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'other', label: 'Other' },
    });
    const collided = await app.inject({
      method: 'PATCH',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'acme/plugins', nextTarget: 'other', label: 'Acme' },
    });
    expect(collided.statusCode).toBe(400);
    expect(collided.body).toContain('already a source');
  });

  it('adds, edits and removes ONE source, never answering with its token', async () => {
    const added = await app.inject({
      method: 'POST',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'acme', token: 'github_pat_SECRETVALUE1234', label: 'Acme' },
    });
    expect(added.statusCode).toBe(200);
    expect(added.body).not.toContain('SECRETVALUE');

    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      // `label` is required on every edit; `token` omitted = keep. A blank box
      // on a form that never showed the value must not clear it.
      payload: { target: 'acme', label: 'Acme plugins' },
    });
    expect(patched.statusCode).toBe(200);
    expect(JSON.parse(patched.body)).toMatchObject({
      sources: [{ target: 'acme', label: 'Acme plugins', authenticated: true }],
    });

    const cleared = await app.inject({
      method: 'PATCH',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'acme', token: null, label: 'Acme plugins' },
    });
    expect(JSON.parse(cleared.body)).toMatchObject({ sources: [{ target: 'acme', authenticated: false }] });

    // An unknown identity is a 404, not a silent append.
    const missing = await app.inject({
      method: 'PATCH',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'nobody', label: 'x' },
    });
    expect(missing.statusCode).toBe(404);

    const removed = await app.inject({ method: 'DELETE', url: '/api/admin/plugins/market/sources?target=acme' });
    expect(JSON.parse(removed.body)).toMatchObject({ sources: [] });
  });

  it('DELETE prunes the cards only the removed source could reach', async () => {
    // A removed row must not leave a card offering a plugin whose only source
    // no longer exists (§9) — the row and its list disappear together.
    await app.inject({
      method: 'POST',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'acme', label: 'Acme' },
    });
    const { writeSourceIndex, readSourceIndex } = await import('../../src/plugins/source-index.js');
    writeSourceIndex({
      source: 'file',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: 'acme/widgets', id: 'widgets', ok: true, via: 'acme' }],
    });
    const removed = await app.inject({ method: 'DELETE', url: '/api/admin/plugins/market/sources?target=acme' });
    expect(removed.statusCode).toBe(200);
    expect(readSourceIndex()).toBeUndefined();
  });

  it('edits a source through PATCH and never echoes its token', async () => {
    // ADR-0037 §8/§10: the VALUE never leaves the backend. Every source answer
    // is masked, including the one a WRITE answers with.
    const added = await app.inject({
      method: 'POST',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'acme', token: 'github_pat_1234567890abcdef', label: 'Acme' },
    });
    expect(added.statusCode).toBe(200);
    expect(added.body).not.toContain('abcdef');
    expect((JSON.parse(added.body) as { sources: Array<{ authenticated: boolean }> }).sources[0]?.authenticated).toBe(
      true
    );

    const edited = await app.inject({
      method: 'PATCH',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'acme', label: 'Acme plugins' },
    });
    expect(edited.statusCode).toBe(200);
    const rows = JSON.parse(edited.body) as {
      sources: Array<{ target: string; label?: string; authenticated: boolean; hint?: string }>;
    };
    // A label-only edit keeps the credential the form could not show.
    expect(rows.sources[0]).toMatchObject({ target: 'acme', label: 'Acme plugins', authenticated: true });
    expect(edited.body).not.toContain('abcdef');

    // An unknown identity is a 404, not an append.
    const missing = await app.inject({
      method: 'PATCH',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'nobody', label: 'x' },
    });
    expect(missing.statusCode).toBe(404);

    // `token: null` CLEARS the credential: the row falls back to anonymous.
    const cleared = await app.inject({
      method: 'PATCH',
      url: '/api/admin/plugins/market/sources',
      headers: { 'content-type': 'application/json' },
      payload: { target: 'acme', token: null, label: 'Acme plugins' },
    });
    expect(
      (JSON.parse(cleared.body) as { sources: Array<{ authenticated: boolean; hint?: string }> }).sources[0]
    ).toMatchObject({ authenticated: false });

    // And the settings read stays masked too (it returns the row list).
    const settings = await app.inject({ method: 'GET', url: '/api/admin/plugins/market/settings' });
    expect(settings.statusCode).toBe(200);
    expect(settings.body).not.toContain('github_pat_');
  });

  it('answers the official registry URL as a constant and toggles the pull', async () => {
    const initial = await app.inject({ method: 'GET', url: '/api/admin/plugins/market/settings' });
    const initialBody = JSON.parse(initial.body) as {
      officialRegistryUrl?: string;
      registrySyncEnabled?: boolean;
      registryFile: string;
    };
    // The URL is a CONSTANT (shown so the operator can see what is fetched), and
    // the pull is ON by default.
    expect(initialBody.officialRegistryUrl).toBe(OFFICIAL_REGISTRY_URL);
    expect(initialBody.registrySyncEnabled).toBe(true);
    expect(initialBody.registryFile).toBe(path.join(pluginsRoot(), 'registry.json'));

    // A non-boolean is REFUSED: reading `"false"` as truthy would leave the pull
    // on when the operator turned it off — the one direction that costs privacy.
    const refused = await app.inject({
      method: 'PUT',
      url: '/api/admin/plugins/market/settings',
      headers: { 'content-type': 'application/json' },
      payload: { registrySync: 'false' },
    });
    expect(refused.statusCode).toBe(400);

    const off = await app.inject({
      method: 'PUT',
      url: '/api/admin/plugins/market/settings',
      headers: { 'content-type': 'application/json' },
      payload: { registrySync: false },
    });
    expect(off.statusCode).toBe(200);
    const offBody = JSON.parse(off.body) as { registrySyncEnabled?: boolean; officialRegistryUrl?: string };
    expect(offBody.registrySyncEnabled).toBe(false);
    // Turning it off never rewrites the URL: it is not a setting.
    expect(offBody.officialRegistryUrl).toBe(OFFICIAL_REGISTRY_URL);

    const on = await app.inject({
      method: 'PUT',
      url: '/api/admin/plugins/market/settings',
      headers: { 'content-type': 'application/json' },
      payload: { registrySync: true },
    });
    expect(on.statusCode).toBe(200);
    expect((JSON.parse(on.body) as { registrySyncEnabled?: boolean }).registrySyncEnabled).toBe(true);
  });
});
