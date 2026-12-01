import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';

import '../helpers/sandbox-home.js';
import {
  CACHE_RULE_VERSION,
  MARKET_CACHE_TTL_MS,
  findMarketRow,
  loadMarket,
  logoMimeFor,
  marketCacheDir,
  marketSettingsPath,
  normalizeEntry,
  normalizeRepo,
  parseRegistryText,
  addMarketSource,
  removeMarketSource,
  updateMarketSource,
  describeMarketSources,
  readMarketSettings,
  registryCandidates,
  writeMarketSettings,
} from '../../src/plugins/market.js';
import { loadInstalledPlugins, pluginsRoot } from '../../src/plugins/host.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';

/**
 * The plugin market's REGISTRY reader and manifest fetch (ADR-0037).
 *
 * The registry is a data file the operator curates, so the two things that must
 * never regress are (a) every spelling an operator can reasonably write is
 * accepted and every unusable one is refused rather than normalized, and (b) a
 * card is built from the repository's own `plugin.json`, validated with the
 * loader's validator — a market card can never offer a package this host would
 * refuse. The upstream reads are stubbed through `fetchImpl` so no test touches
 * the network.
 */

const REPO = 'acme/widget-models';
const MANIFEST = {
  id: 'widget-models',
  name: 'Widget Models',
  version: '1.4.2',
  apiVersion: SUPPORTED_PLUGIN_API,
  type: 'model-service',
  wires: ['widget'],
  description: { 'en-US': 'Widgets, but routed.', 'zh-CN': '路由化的 Widget。' },
  logo: 'logo.svg',
};

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';

function response(body: string | Uint8Array, init: { status?: number; type?: string } = {}): Response {
  return new Response(typeof body === 'string' ? body : new Uint8Array(body), {
    status: init.status ?? 200,
    headers: init.type ? { 'content-type': init.type } : {},
  });
}

/** A fetch that answers the market's GitHub-API URLs and 404s the rest.
 *  Repository files come back as the API's base64 `content` envelope; the
 *  default branch is stated so the committed-zip probe has a ref to read. */
function marketFetch(
  overrides: Record<string, () => Response> = {}
): typeof fetch {
  const file = (body: string) =>
    response(JSON.stringify({ content: Buffer.from(body, 'utf8').toString('base64') }), { type: 'application/json' });
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const override = Object.entries(overrides).find(([needle]) => url.includes(needle));
    if (override) return override[1]();
    if (url.endsWith('/contents/plugin.json')) return file(JSON.stringify(MANIFEST));
    if (url.endsWith('/contents/logo.svg')) return file(SVG);
    if (url.includes('/releases/latest')) return response('not found', { status: 404 });
    if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
      return response(
        JSON.stringify({ stargazers_count: 42, pushed_at: '2026-11-30T00:00:00Z', default_branch: 'trunk' }),
        { type: 'application/json' }
      );
    }
    return response('not found', { status: 404 });
  }) as typeof fetch;
}

let home = '';

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-market-'));
  process.env.OCR_HOME = home;
  await loadInstalledPlugins();
});

afterEach(() => {
  delete process.env.OCR_PLUGIN_REGISTRY;
  fs.rmSync(home, { recursive: true, force: true });
});

/** Write the operator's registry file into the sandbox `<ocrHome>`. */
function writeRegistry(text: string): string {
  const dir = pluginsRoot();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'registry.json');
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

describe('registry parsing', () => {
  it('reads the shipped TS module shape (export const plugins = [ … ])', () => {
    const entries = parseRegistryText(`export const plugins = [
  // a comment, a single quote, a trailing comma — all legal here
  'omnicell-router-plugins/qoder-cli-models',
];`);
    expect(entries).toEqual(['omnicell-router-plugins/qoder-cli-models']);
  });

  it('ignores header prose that mentions plugins and brackets', () => {
    // The real registry carries a JSDoc block above the array. Searching the raw
    // text for the first `plugins … [` started on that prose and handed JSON5 a
    // fragment of a sentence — a card grid that was empty for every operator.
    const entries = parseRegistryText(`/**
 * The plugin MARKETPLACE registry (ADR-0037).
 * Each entry is either a bare \`owner/repo\` string or an object:
 *   { repo: 'owner/monorepo', subdir: 'plugin-a' }
 */
export const plugins = [
  'omnicell-router-plugins/qoder-cli-models',
];
`);
    expect(entries).toEqual(['omnicell-router-plugins/qoder-cli-models']);
  });

  it('keeps a bracket inside a comment or a string from unbalancing the array', () => {
    const entries = parseRegistryText(`// see [the docs] for the shape
export const plugins = [
  'acme/widgets', // trailing note with a ] bracket
  { repo: 'acme/other', subdir: 'plugins/a' },
];`);
    expect(entries).toEqual(['acme/widgets', { repo: 'acme/other', subdir: 'plugins/a' }]);
  });

  it('reads a plain JSON document and the object spelling', () => {
    expect(parseRegistryText(JSON.stringify({ plugins: ['a/b'] }))).toEqual(['a/b']);
    const objects = parseRegistryText(`export const plugins = [
      { repo: 'acme/widgets', ref: 'v2.0.0', subdir: 'plugin-a' },
      { repo: 'acme/other' },
    ];`);
    expect(objects).toEqual([
      { repo: 'acme/widgets', ref: 'v2.0.0', subdir: 'plugin-a' },
      { repo: 'acme/other' },
    ]);
  });

  it('reads a bare array', () => {
    expect(parseRegistryText(`[ 'a/b', 'c/d' ]`)).toEqual(['a/b', 'c/d']);
  });

  it('refuses a document with no plugins array instead of returning empty', () => {
    expect(() => parseRegistryText('export const other = 1;')).toThrow();
    expect(() => parseRegistryText('export const plugins = { not: "an array" };')).toThrow();
  });

  it('normalizes every repository spelling an operator would paste', () => {
    expect(normalizeRepo('acme/widgets')).toBe('acme/widgets');
    expect(normalizeRepo('https://github.com/acme/widgets')).toBe('acme/widgets');
    expect(normalizeRepo('github.com/acme/widgets.git')).toBe('acme/widgets');
    expect(normalizeRepo('git@github.com:acme/widgets.git')).toBe('acme/widgets');
    expect(normalizeRepo('github:acme/widgets')).toBe('acme/widgets');
    // A path below the repo is NOT a repository name — `subdir` names it.
    expect(normalizeRepo('acme/widgets/tree/main/plugins/x')).toBeUndefined();
    expect(normalizeRepo('not a repo')).toBeUndefined();
  });

  it('refuses a subdir that could climb out of the repository', () => {
    expect(normalizeEntry({ repo: 'acme/widgets', subdir: '../../etc' })).toBeUndefined();
    expect(normalizeEntry({ repo: 'acme/widgets', subdir: '/abs' })).toBeUndefined();
    expect(normalizeEntry({ repo: 'acme/widgets', subdir: 'plugin-a' })).toEqual({ repo: 'acme/widgets', method: 'release', subdir: 'plugin-a' });
  });

  it('carries the install method, defaulting to release and refusing a typo', () => {
    // The shorthand installs the published zip.
    expect(normalizeEntry('acme/widgets')).toEqual({ repo: 'acme/widgets', method: 'release' });
    expect(normalizeEntry({ repo: 'acme/widgets' })).toEqual({ repo: 'acme/widgets', method: 'release' });
    expect(normalizeEntry({ repo: 'acme/widgets', method: 'release' })).toEqual({ repo: 'acme/widgets', method: 'release' });
    expect(normalizeEntry({ repo: 'acme/widgets', method: 'code' })).toEqual({ repo: 'acme/widgets', method: 'code' });
    // `method` decides WHERE the bytes come from, so an unknown value is refused
    // rather than defaulted — a typo'd 'source' must not silently download a zip.
    expect(normalizeEntry({ repo: 'acme/widgets', method: 'source' } as never)).toBeUndefined();
    expect(normalizeEntry({ repo: 'acme/widgets', method: 'tag' } as never)).toBeUndefined();
  });

  it('resolves the registry path from OCR_HOME before the checkout', () => {
    const candidates = registryCandidates();
    expect(candidates[0]).toBe(path.join(pluginsRoot(), 'registry.json'));
    // The checkout fallback is last and names the tracked registry file.
    expect(candidates.some((p) => p.endsWith(path.join('plugins', 'registry.ts')))).toBe(true);
  });

  it('MALFORMED registry is an error, not a silent fall-through to the next tier', async () => {
    writeRegistry('{ this is not json5 ');
    const snapshot = await loadMarket({ refresh: true });
    expect(snapshot.problem?.code).toBe('malformed-registry');
    // It names the file it tried, so the operator does not go hunting.
    expect(snapshot.problem?.tried[0]).toBe(path.join(pluginsRoot(), 'registry.json'));
    expect(snapshot.rows).toEqual([]);
  });

  it('an empty registry answers empty-registry, not "no registry"', async () => {
    writeRegistry('export const plugins = [];');
    const snapshot = await loadMarket({ refresh: true });
    expect(snapshot.problem?.code).toBe('empty-registry');
  });
});

describe('market rows', () => {
  it('builds a card from the repository manifest and caches logo bytes', async () => {
    writeRegistry(`export const plugins = ['${REPO}'];`);
    const snapshot = await loadMarket({ fetchImpl: marketFetch() } as never);
    expect(snapshot.problem).toBeUndefined();
    expect(snapshot.registry?.origin).toBe('home');
    const row = snapshot.rows[0]!;
    expect(row.id).toBe('widget-models');
    expect(row.version).toBe('1.4.2');
    expect(row.stars).toBe(42);
    expect(row.types).toEqual(['model-service']);
    expect(row.wires).toEqual(['widget']);
    expect(row.compatible).toBe(true);
    expect(row.logo).toBe(true);
    // The logo landed in the market cache, with the MIME the route serves.
    const logos = fs.readdirSync(marketCacheDir()).filter((f) => f.includes('.logo'));
    expect(logos.length).toBe(1);
    expect(logoMimeFor(logos[0]!)).toBe('image/svg+xml');
  });

  it('a card with no installable package says so and stays a card', async () => {
    writeRegistry(`export const plugins = ['${REPO}'];`);
    const snapshot = await loadMarket({ fetchImpl: marketFetch() } as never);
    const row = snapshot.rows[0]!;
    expect(row.method).toBe('release');
    // No release, no committed zip — the fetch stub 404s both.
    expect(row.package).toBeUndefined();
    expect(row.packageError).toContain('no installable package');
    expect(row.id).toBe('widget-models');
  });

  it("a `code` row publishes nothing and says it builds from source", async () => {
    writeRegistry(`export const plugins = [{ repo: '${REPO}', method: 'code' }];`);
    const snapshot = await loadMarket({ fetchImpl: marketFetch() } as never);
    const row = snapshot.rows[0]!;
    expect(row.method).toBe('code');
    expect(row.package).toBeUndefined();
    expect(row.buildReady).toBe(true);
    expect(row.codeBranch).toBe('trunk');
    expect(row.packageError).toContain('SOURCE');
  });

  it('a repository with no plugin.json still renders, naming why', async () => {
    writeRegistry(`export const plugins = ['${REPO}'];`);
    const snapshot = await loadMarket({
      fetchImpl: marketFetch({ '/contents/plugin.json': () => response('missing', { status: 404 }) }),
    } as never);
    const row = snapshot.rows[0]!;
    expect(row.id).toBeUndefined();
    // GitHub answers 404 for BOTH "does not exist" and "private and invisible",
    // so the sentence names both and says what to do — a bare "not a plugin"
    // would send a customer with a mis-scoped token hunting the wrong problem.
    expect(row.error).toContain('no such repository, or it is PRIVATE');
    expect(row.repo).toBe(REPO);
  });

  it('is served from the disk cache on a second read, then reports STALE when upstream fails', async () => {
    writeRegistry(`export const plugins = ['${REPO}'];`);
    const first = await loadMarket({ refresh: true, fetchImpl: marketFetch() } as never);
    expect(first.rows[0]!.id).toBe('widget-models');

    // A fresh read through the TTL is answered from disk with no upstream call.
    let calls = 0;
    const cached = await loadMarket({
      fetchImpl: (async () => {
        calls += 1;
        return response('should not be reached', { status: 500 });
      }) as unknown as typeof fetch,
    } as never);
    expect(calls).toBe(0);
    expect(cached.rows[0]!.id).toBe('widget-models');

    // A FORCED refresh that fails upstream keeps the last good row and says stale.
    const stale = await loadMarket({
      refresh: true,
      fetchImpl: marketFetch({ '/contents/plugin.json': () => response('down', { status: 500 }) }),
    } as never);
    expect(stale.stale).toBe(true);
    expect(stale.rows[0]!.id).toBe('widget-models');
  });

  it('re-reads a cached row written by an OLDER rule instead of serving it', async () => {
    writeRegistry(`export const plugins = ['${REPO}'];`);
    await loadMarket({ refresh: true, fetchImpl: marketFetch() } as never);

    // Rewrite the cache entry as a previous RULE left it: same row, older rule.
    const key = `${REPO}`.replace(/[^A-Za-z0-9_.-]+/g, '__');
    const file = path.join(marketCacheDir(), `${key}.json`);
    const cached = JSON.parse(fs.readFileSync(file, 'utf8')) as { row: Record<string, unknown>; fetchedAt: number };
    fs.writeFileSync(
      file,
      JSON.stringify({ ...cached, ruleVersion: CACHE_RULE_VERSION - 1, row: { ...cached.row, method: 'code' } }),
      'utf8'
    );

    // The re-read must go UPSTREAM (proved by counting calls) and the cached
    // `method: 'code'` must not survive — that stamp is what makes a rule change
    // invalidate rows instead of serving an answer the new rule would not make.
    let calls = 0;
    const reread = await loadMarket({
      fetchImpl: (async (input: string | URL | Request) => {
        calls += 1;
        return marketFetch()(input as string);
      }) as unknown as typeof fetch,
    } as never);
    expect(calls).toBeGreaterThan(0);
    expect(reread.rows[0]!.method).not.toBe('code');
    // And the successful re-read stamped the CURRENT rule for the next read.
    const stamp = JSON.parse(fs.readFileSync(file, 'utf8')) as { ruleVersion: number };
    expect({ stamped: stamp.ruleVersion, expected: CACHE_RULE_VERSION }).toEqual({
      stamped: CACHE_RULE_VERSION,
      expected: CACHE_RULE_VERSION,
    });
  });

  it('caches an `auto` (scanned) row like any other — the rule version is the invalidation', async () => {
    // A per-read bypass for `auto` used to make every read of a scanned plugin a
    // full GitHub re-read. The resolved method rides IN the row, so a plain cache
    // hit is correct as long as the rule that produced it is current.
    writeRegistry(`export const plugins = ['acme/other-repo'];`);
    const { writeSourceIndex } = await import('../../src/plugins/source-index.js');
    writeSourceIndex({
      source: 'file',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: REPO, id: 'widget-models', ok: true, via: 'acme' }],
    });
    const first = await loadMarket({ refresh: true, fetchImpl: marketFetch() } as never);
    const scannedRow = first.rows.find((row) => row.repo === REPO);
    expect(scannedRow).toBeDefined();
    expect(scannedRow!.origin).toBe('source');

    // Second read: the scanned row comes from cache, so nothing is fetched for it.
    let calls = 0;
    await loadMarket({
      fetchImpl: (async () => {
        calls += 1;
        return response('should not be reached', { status: 500 });
      }) as unknown as typeof fetch,
    } as never);
    expect(calls).toBe(0);
  });

  it('marks an id this host already installed, and an update when the market is newer', async () => {
    const packageZip = zipSync({
      'plugin.json': strToU8(
        JSON.stringify({
          id: 'widget-models',
          name: 'Widget Models',
          version: '1.0.0',
          apiVersion: SUPPORTED_PLUGIN_API,
          type: 'model-service',
          wires: ['widget'],
        })
      ),
      'index.js': strToU8('export function createPlugin() { return { createProvider() { return {}; } }; }'),
      'package.json': strToU8(JSON.stringify({ type: 'module' })),
    });
    fs.mkdirSync(pluginsRoot(), { recursive: true });
    fs.writeFileSync(path.join(pluginsRoot(), 'widget-models.zip'), packageZip);
    await loadInstalledPlugins();

    writeRegistry(`export const plugins = ['${REPO}'];`);
    const snapshot = await loadMarket({ refresh: true, fetchImpl: marketFetch() } as never);
    const row = snapshot.rows[0]!;
    expect(row.installed?.version).toBe('1.0.0');
    expect(row.installed?.updateAvailable).toBe(true);
  });

  it('findMarketRow resolves one repository and rejects an unknown one', async () => {
    writeRegistry(`export const plugins = ['${REPO}'];`);
    const fetchImpl = marketFetch();
    const row = await findMarketRow(REPO, { refresh: true, fetchImpl } as never);
    expect(row?.id).toBe('widget-models');
    const absent = await findMarketRow('nobody/nothing', { fetchImpl } as never);
    expect(absent).toBeUndefined();
  });

  it('reads the manifest AT THE PINNED REF, not the default branch', async () => {
    // Without `?ref=` the contents endpoint always answers the default branch, so
    // a pinned entry would describe `main` instead of the release it names.
    writeRegistry(`export const plugins = [{ repo: '${REPO}', ref: 'v1.0.0' }];`);
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seen.push(url);
      const file = (body: string) =>
        new Response(JSON.stringify({ content: Buffer.from(body, 'utf8').toString('base64') }), { status: 200 });
      // Only the PINNED tree carries the old manifest.
      if (url.includes('/contents/plugin.json')) {
        const pinned = /[?&]ref=v1\.0\.0(?:&|$)/.test(url);
        return file(JSON.stringify({ ...MANIFEST, version: pinned ? '1.0.0' : '9.9.9' }));
      }
      if (url.includes('/releases/latest')) return new Response('nope', { status: 404 });
      if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ stargazers_count: 0, default_branch: 'main' }), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch;

    const snapshot = await loadMarket({ refresh: true, fetchImpl } as never);
    expect(snapshot.rows[0]!.version).toBe('1.0.0');
    // The pin travelled on the URL; that is the whole mechanism.
    expect(seen.some((url) => url.includes('contents/plugin.json') && url.includes('ref=v1.0.0'))).toBe(true);
  });

  it('reports the version a RELEASE asset would install, not the repository tip', async () => {
    // The classic trap: `main` moved to 0.9.0 while the newest RELEASE is still
    // the 0.8.0 package. Reporting the tip would offer an update that reinstalls
    // 0.8.0 forever.
    writeRegistry(`export const plugins = ['${REPO}'];`);
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const file = (body: string) =>
        new Response(JSON.stringify({ content: Buffer.from(body, 'utf8').toString('base64') }), { status: 200 });
      if (url.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({ tag_name: 'v0.8.0', assets: [{ name: 'widget-models.zip', browser_download_url: 'https://example.test/widget-models.zip' }] }),
          { status: 200 }
        );
      }
      if (url.includes('/contents/plugin.json')) return file(JSON.stringify({ ...MANIFEST, version: '0.9.0' }));
      if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ stargazers_count: 0, default_branch: 'main' }), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch;

    const snapshot = await loadMarket({ refresh: true, fetchImpl } as never);
    const row = snapshot.rows[0]!;
    expect(row.version).toBe('0.8.0');
    expect(row.package?.version).toBe('0.8.0');
  });

  it('a pinned `code` card says what an UPGRADE would land', async () => {
    // A pinned `code` entry shows its pin, but an upgrade follows the default
    // branch — so the row must carry the tip version separately.
    writeRegistry(`export const plugins = [{ repo: '${REPO}', method: 'code', ref: 'v1.0.0' }];`);
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const file = (body: string) =>
        new Response(JSON.stringify({ content: Buffer.from(body, 'utf8').toString('base64') }), { status: 200 });
      if (url.includes('/contents/plugin.json')) {
        const pinned = url.includes('ref=v1.0.0');
        return file(JSON.stringify({ ...MANIFEST, version: pinned ? '1.0.0' : '2.0.0' }));
      }
      if (url.includes('/tags')) return new Response(JSON.stringify([{ name: 'v1.0.0' }]), { status: 200 });
      if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ stargazers_count: 0, default_branch: 'main' }), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch;

    const snapshot = await loadMarket({ refresh: true, fetchImpl } as never);
    const row = snapshot.rows[0]!;
    expect(row.version).toBe('1.0.0');
    expect(row.upgradeVersion).toBe('2.0.0');
  });
});

describe('the market route setting', () => {
  it('defaults to direct with no sources, and round-trips both fields', () => {
    // No file yet: reading GitHub directly is the default, because a market read
    // is console traffic and must not borrow the model-scoped provider split.
    // No sources either — the scan is a thing the operator OPTS INTO.
    expect(readMarketSettings()).toEqual({ egress: 'direct', sources: [] });
    expect(writeMarketSettings({ egress: 'proxy' })).toMatchObject({ egress: 'proxy', sources: [] });
    expect(readMarketSettings()).toMatchObject({ egress: 'proxy' });
    // A value the file does not understand degrades to the default.
    expect(writeMarketSettings({ egress: 'nonsense' })).toMatchObject({ egress: 'direct' });
    // A corrupt file must not brick the market page.
    fs.writeFileSync(marketSettingsPath(), '{ not json', 'utf8');
    expect(readMarketSettings()).toEqual({ egress: 'direct', sources: [] });
  });

  it('keeps sources when only the route changes, and adds/removes one source at a time', () => {
    writeMarketSettings({ egress: 'direct', sources: [] });
    expect(addMarketSource({ target: 'acme' })).toMatchObject({ sources: [{ target: 'acme' }] });
    // A route flip must not wipe the scan scope.
    expect(writeMarketSettings({ egress: 'proxy' })).toMatchObject({ sources: [{ target: 'acme' }] });
    // The same target twice is one source, refused at the boundary.
    expect(() => addMarketSource({ target: 'ACME' })).toThrow(/already a source/);
    expect(removeMarketSource('acme').sources).toEqual([]);
    // Removing an unknown target is idempotent, not an error.
    expect(removeMarketSource('missing').sources).toEqual([]);
  });

  it('folds the retired discoveryOrgs field into sources', () => {
    // §10 shipped with `discoveryOrgs: string[]`; an install that configured it
    // must not silently lose its scan scope.
    fs.mkdirSync(path.dirname(marketSettingsPath()), { recursive: true });
    fs.writeFileSync(
      marketSettingsPath(),
      JSON.stringify({ egress: 'direct', discoveryOrgs: ['legacy-org'] }),
      'utf8'
    );
    expect(readMarketSettings().sources).toEqual([{ target: 'legacy-org' }]);
  });

  it('edits a source IN PLACE: label and token are replaceable', () => {
    writeMarketSettings({ egress: 'direct', sources: [] });
    addMarketSource({ target: 'acme', token: 'github_pat_first', label: 'Acme' });
    // `undefined` keeps a field — the console never received the token, so a
    // blank form field can only mean "leave it alone".
    expect(updateMarketSource({ target: 'acme', label: 'Acme plugins' }).sources).toMatchObject([
      { target: 'acme', token: 'github_pat_first', label: 'Acme plugins' },
    ]);
    // A string replaces.
    expect(updateMarketSource({ target: 'acme', token: 'github_pat_second' }).sources).toMatchObject([
      { target: 'acme', token: 'github_pat_second', label: 'Acme plugins' },
    ]);
    // `null` / `''` CLEARS (a cleared token = anonymous, public repositories only).
    expect(updateMarketSource({ target: 'acme', token: null, label: '' }).sources).toMatchObject([
      { target: 'acme' },
    ]);
    expect(readMarketSettings().sources[0]?.token).toBeUndefined();
    // An unknown identity is a refusal, not a silent append.
    expect(() => updateMarketSource({ target: 'other', label: 'x' })).toThrow(/not a configured source/);
  });

  it('renames a source\u2019s SCOPE, keeping its token, label and add date', () => {
    writeMarketSettings({ egress: 'direct', sources: [] });
    const added = addMarketSource({ target: 'acme', token: 'github_pat_keep', label: 'Acme' });
    const addedAt = added.sources[0]!.addedAt;
    expect(addedAt).toBeTruthy();

    const renamed = updateMarketSource({ target: 'acme', nextTarget: 'https://github.com/acme/plugins.git' });
    // The target is NORMALIZED on the way in (a pasted URL is a scope, not an error).
    expect(renamed.sources).toMatchObject([{ target: 'acme/plugins', token: 'github_pat_keep', label: 'Acme' }]);
    // Everything the row owns survives: a rename is not a delete + add.
    expect(renamed.sources[0]!.addedAt).toBe(addedAt);
    // Re-saving the SAME scope is not a collision, so a label-only edit still works.
    expect(updateMarketSource({ target: 'acme/plugins', nextTarget: 'acme/plugins', label: 'Renamed' }).sources).toMatchObject([
      { target: 'acme/plugins', label: 'Renamed' },
    ]);
    // An unusable scope is refused, never silently dropped.
    expect(() => updateMarketSource({ target: 'acme/plugins', nextTarget: 'not a scope' })).toThrow(/is not owner/);
    // Colliding with ANOTHER row is refused: two rows for one scope scan it twice.
    addMarketSource({ target: 'other' });
    expect(() => updateMarketSource({ target: 'acme/plugins', nextTarget: 'other' })).toThrow(/already a source/);
  });

  it('never answers with the token VALUE, only with whether there is one', () => {
    writeMarketSettings({ egress: 'direct', sources: [] });
    addMarketSource({ target: 'acme', token: 'github_pat_1234567890abcdef', label: 'Acme' });
    const [row] = describeMarketSources(readMarketSettings().sources);
    // The stored shape carries the secret; the console projection must not.
    expect(JSON.stringify(row)).not.toContain('abcdef');
    expect(row).toMatchObject({
      target: 'acme',
      label: 'Acme',
      authenticated: true,
      hint: 'github_pat_1…cdef',
    });
  });

  it('REFUSES a proxy read with no endpoint instead of dialing direct', async () => {
    writeRegistry(`export const plugins = ['${REPO}'];`);
    writeMarketSettings({ egress: 'proxy' });
    // No proxy is initialized in this sandbox, so `egressEndpointUrl()` is
    // undefined and the read must answer the transport problem, never a direct
    // dial the operator explicitly routed away from.
    const snapshot = await loadMarket({ refresh: true, fetchImpl: marketFetch() } as never);
    expect(snapshot.egress).toBe('proxy');
    expect(snapshot.problem?.code).toBe('egress-unavailable');
    expect(snapshot.problem?.message).toContain('outbound proxy');
    expect(snapshot.rows).toEqual([]);
  });
});
