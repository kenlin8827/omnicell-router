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
  pruneSourceIndexForRemovedSource,
  removeMarketSource,
  updateMarketSource,
  prepareMarketPackage,
  describeMarketSources,
  readMarketSettings,
  registryCandidates,
  OFFICIAL_REGISTRY_URL,
  syncRemoteRegistry,
  writeMarketSettings,
} from '../../src/plugins/market.js';
import { configureGitHubMirrors, resetGitHubSourcesForTests } from '../../src/utils/github.js';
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
    // The checkout fallback is last and carries the SAME file name: the tracked
    // registry, the OCR-home snapshot and the remote document are one format.
    expect(candidates.at(-1)?.endsWith(path.join('plugins', 'registry.json'))).toBe(true);
    expect(candidates.every((p) => p.endsWith('registry.json'))).toBe(true);
  });

  it('parses a registry whose first line is a comment (the shipped .json shape)', () => {
    // `plugins/registry.json` opens with a `//` header. Deciding "is this a
    // whole JSON document?" on the RAW text would miss it and report
    // "no `plugins` array found" for a perfectly valid file.
    expect(parseRegistryText('{\n  // header\n  plugins: ["acme/widgets"],\n}')).toEqual(['acme/widgets']);
    expect(parseRegistryText('// header\n{ "plugins": ["acme/widgets"] }')).toEqual(['acme/widgets']);
    // The TS-module shape is still read, so an old operator file keeps working.
    expect(parseRegistryText('export const plugins = ["acme/widgets"];')).toEqual(['acme/widgets']);
  });

  it('lists ONLY reachable paths, naming the OCR home file exactly once', () => {
    // A packaged sidecar (`bun build --compile`) has no checkout, so the
    // repo-relative walk would land on the virtual embedded FS and offer two
    // paths that cannot exist. The list is what the console shows an operator,
    // so it must name only files something can actually read.
    const candidates = registryCandidates({ packaged: true });
    expect(candidates).toEqual([path.join(pluginsRoot(), 'registry.json')]);
    // No `B:\~BUN\…` / `/$bunfs/…` spelling ever reaches the operator.
    expect(candidates.some((p) => p.includes('~BUN') || p.includes('$bunfs'))).toBe(false);
  });

  it('MALFORMED registry is an error, not a silent fall-through to the next tier', async () => {
    writeRegistry('{ this is not json5 ');
    const snapshot = await loadMarket({ refresh: true, fetchImpl: marketFetch() } as never);
    expect(snapshot.problem?.code).toBe('malformed-registry');
    // It names the file it tried, so the operator does not go hunting.
    expect(snapshot.problem?.tried[0]).toBe(path.join(pluginsRoot(), 'registry.json'));
    expect(snapshot.rows).toEqual([]);
  });

  it('an empty registry answers empty-registry, not "no registry"', async () => {
    writeRegistry('export const plugins = [];');
    const snapshot = await loadMarket({ refresh: true, fetchImpl: marketFetch() } as never);
    expect(snapshot.problem?.code).toBe('empty-registry');
  });

  it('a broken official registry does NOT erase cards a scan found', async () => {
    // The two halves are independent inputs (ADR-0037 §9): a curated file the
    // gateway cannot read must not hide repositories a source scan already read.
    writeRegistry('{ this is not json5 ');
    const { writeSourceIndex } = await import('../../src/plugins/source-index.js');
    writeSourceIndex({
      source: 'file',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: REPO, id: 'widget-models', ok: true, via: 'acme' }],
    });
    const snapshot = await loadMarket({ refresh: true, fetchImpl: marketFetch() } as never);
    expect(snapshot.problem?.code).toBe('malformed-registry');
    expect(snapshot.registry).toBeUndefined();
    expect(snapshot.rows.map((row) => row.repo)).toEqual([REPO]);
    expect(snapshot.rows[0]!.origin).toBe('source');
  });

  it('an EMPTY official registry still shows the scanned half', async () => {
    writeRegistry('export const plugins = [];');
    const { writeSourceIndex } = await import('../../src/plugins/source-index.js');
    writeSourceIndex({
      source: 'file',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: REPO, id: 'widget-models', ok: true, via: 'acme' }],
    });
    const snapshot = await loadMarket({ refresh: true, fetchImpl: marketFetch() } as never);
    expect(snapshot.problem?.code).toBe('empty-registry');
    expect(snapshot.rows.map((row) => row.repo)).toEqual([REPO]);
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
    expect(row.apiVersions).toEqual({ 'model-service': SUPPORTED_PLUGIN_API });
    expect(row.logo).toBe(true);
    // The logo landed in the market cache, with the MIME the route serves.
    const logos = fs.readdirSync(marketCacheDir()).filter((f) => f.includes('.logo'));
    expect(logos.length).toBe(1);
    expect(logoMimeFor(logos[0]!)).toBe('image/svg+xml');
  });

  it('populates per-axis apiVersions and incompatibleReason for multi-part market cards', async () => {
    writeRegistry(`export const plugins = ['${REPO}'];`);
    const multiPartIncompatible = {
      id: 'widget-gateway',
      name: 'Widget Gateway',
      version: '2.0.0',
      parts: [
        { type: 'client-adapter', apiVersion: 2 },
        { type: 'client-gateway', apiVersion: SUPPORTED_PLUGIN_API + 1, hosts: ['api.example.com'] },
      ],
    };
    const file = (body: string) =>
      response(JSON.stringify({ content: Buffer.from(body, 'utf8').toString('base64') }), { type: 'application/json' });
    const snapshot = await loadMarket({
      refresh: true,
      fetchImpl: marketFetch({
        '/contents/plugin.json': () => file(JSON.stringify(multiPartIncompatible)),
      }),
    } as never);
    const row = snapshot.rows[0]!;
    expect(row.apiVersions).toEqual({ 'client-adapter': 2, 'client-gateway': SUPPORTED_PLUGIN_API + 1 });
    expect(row.compatible).toBe(false);
    expect(row.incompatibleReason).toMatch(/targets client-gateway plugin contract/);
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

  it('reads a PUBLIC repository from the raw host when the GitHub API is rate limited', async () => {
    writeRegistry(`export const plugins = ['${REPO}'];`);
    const rateLimited = () =>
      new Response(JSON.stringify({ message: 'API rate limit exceeded for 203.0.113.7.' }), {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0' },
      });
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.github.com/')) return rateLimited();
      if (url === `https://raw.githubusercontent.com/${REPO}/HEAD/plugin.json`) {
        return response(JSON.stringify(MANIFEST), { type: 'application/json' });
      }
      if (url === `https://raw.githubusercontent.com/${REPO}/HEAD/logo.svg`) return response(SVG, { type: 'image/svg+xml' });
      return response('not found', { status: 404 });
    }) as typeof fetch;
    const snapshot = await loadMarket({ refresh: true, fetchImpl } as never);
    const row = snapshot.rows[0]!;
    // The anonymous 60/hour API budget is exhausted; the card still reads from
    // raw instead of telling the operator a public repo is private.
    expect(row.error).toBeUndefined();
    expect(row.id).toBe('widget-models');
    expect(row.version).toBe('1.4.2');
  });

  it('names a GitHub API rate limit as a rate limit when the raw fallback fails too', async () => {
    writeRegistry(`export const plugins = ['${REPO}'];`);
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.github.com/repos/')) {
        return new Response(JSON.stringify({ message: 'API rate limit exceeded for 203.0.113.7.' }), {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0' },
        });
      }
      return response('not found', { status: 404 });
    }) as typeof fetch;
    const snapshot = await loadMarket({ refresh: true, fetchImpl } as never);
    const row = snapshot.rows[0]!;
    expect(row.error).toContain('rate limit');
    expect(row.error).not.toContain('PRIVATE');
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
    expect(readMarketSettings()).toEqual({ egress: 'direct', sources: [], registrySync: true });
    expect(writeMarketSettings({ egress: 'proxy' })).toMatchObject({ egress: 'proxy', sources: [] });
    expect(readMarketSettings()).toMatchObject({ egress: 'proxy' });
    // A value the file does not understand degrades to the default.
    expect(writeMarketSettings({ egress: 'nonsense' })).toMatchObject({ egress: 'direct' });
    // A corrupt file must not brick the market page.
    fs.writeFileSync(marketSettingsPath(), '{ not json', 'utf8');
    expect(readMarketSettings()).toEqual({ egress: 'direct', sources: [], registrySync: true });
  });

  it('keeps sources when only the route changes, and adds/removes one source at a time', () => {
    writeMarketSettings({ egress: 'direct', sources: [] });
    expect(addMarketSource({ target: 'acme', label: 'Acme' })).toMatchObject({ sources: [{ target: 'acme', label: 'Acme' }] });
    // A route flip must not wipe the scan scope.
    expect(writeMarketSettings({ egress: 'proxy' })).toMatchObject({ sources: [{ target: 'acme' }] });
    // The same target twice is one source, refused at the boundary.
    expect(() => addMarketSource({ target: 'ACME', label: 'Acme again' })).toThrow(/already a source/);
    expect(removeMarketSource('acme').sources).toEqual([]);
    // Removing an unknown target is idempotent, not an error.
    expect(removeMarketSource('missing').sources).toEqual([]);
  });

  it('REQUIRES a label when adding a source', () => {
    // The label names the source on every card its scan produces, so a row
    // without one is unattributable (ADR-0037 §9).
    writeMarketSettings({ egress: 'direct', sources: [] });
    expect(() => addMarketSource({ target: 'acme', label: '' })).toThrow(/label is required/);
    expect(() => addMarketSource({ target: 'acme', label: '   ' })).toThrow(/label is required/);
    expect(readMarketSettings().sources).toEqual([]);
  });

  describe('removing a source prunes its cards', () => {
    it('drops the entries only the removed SCOPE could reach', async () => {
      writeMarketSettings({ egress: 'direct', sources: [] });
      addMarketSource({ target: 'acme', label: 'Acme' });
      addMarketSource({ target: 'other', label: 'Other' });
      const { writeSourceIndex, readSourceIndex } = await import('../../src/plugins/source-index.js');
      writeSourceIndex({
        source: 'file',
        scanned: 2,
        skipped: 0,
        entries: [
          { repo: REPO, id: 'widget-models', ok: true, via: 'acme' },
          { repo: 'other/tool-models', id: 'tool-models', ok: true, via: 'other' },
        ],
      });
      // A card backed only by the deleted row would otherwise keep offering a
      // plugin whose only source no longer exists.
      const settings = removeMarketSource('acme');
      pruneSourceIndexForRemovedSource(settings.sources);
      expect(readSourceIndex()?.entries.map((entry) => entry.repo)).toEqual(['other/tool-models']);
    });

    it('keeps an entry a remaining OVERLAPPING source still matches', async () => {
      writeMarketSettings({ egress: 'direct', sources: [] });
      addMarketSource({ target: 'acme', label: 'Acme' });
      addMarketSource({ target: 'acme/widget-models', label: 'Widgets' });
      const { writeSourceIndex, readSourceIndex } = await import('../../src/plugins/source-index.js');
      writeSourceIndex({
        source: 'file',
        scanned: 2,
        skipped: 0,
        entries: [
          { repo: REPO, id: 'widget-models', ok: true, via: 'acme' },
          { repo: 'acme/other-repo', id: 'other-repo', ok: true, via: 'acme' },
        ],
      });
      // The narrower row can still see REPO, so ITS card survives; `via` is a
      // stale label here, which the next Sync re-derives.
      const settings = removeMarketSource('acme');
      pruneSourceIndexForRemovedSource(settings.sources);
      expect(readSourceIndex()?.entries.map((entry) => entry.repo)).toEqual([REPO]);
    });

    it('clears the index when the LAST source goes', async () => {
      writeMarketSettings({ egress: 'direct', sources: [] });
      addMarketSource({ target: 'acme', label: 'Acme' });
      const { writeSourceIndex, readSourceIndex, sourceIndexPath } = await import(
        '../../src/plugins/source-index.js'
      );
      writeSourceIndex({
        source: 'file',
        scanned: 1,
        skipped: 0,
        entries: [{ repo: REPO, id: 'widget-models', ok: true, via: 'acme' }],
      });
      const settings = removeMarketSource('acme');
      pruneSourceIndexForRemovedSource(settings.sources);
      // "Ready, zero entries" would be a scan verdict with no scan behind it;
      // the state goes back to not-built.
      expect(readSourceIndex()).toBeUndefined();
      expect(fs.existsSync(sourceIndexPath())).toBe(false);
    });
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
    // The label is REQUIRED on every edit, so it is always sent — there is no
    // "omit to keep" for it.
    expect(updateMarketSource({ target: 'acme', label: 'Acme plugins' }).sources).toMatchObject([
      { target: 'acme', token: 'github_pat_first', label: 'Acme plugins' },
    ]);
    // A token string replaces; omitted keeps the stored one.
    expect(updateMarketSource({ target: 'acme', token: 'github_pat_second', label: 'Acme plugins' }).sources).toMatchObject([
      { target: 'acme', token: 'github_pat_second', label: 'Acme plugins' },
    ]);
    // `null` CLEARS a token (anonymous, public repositories only).
    expect(updateMarketSource({ target: 'acme', token: null, label: 'Acme plugins' }).sources).toMatchObject([
      { target: 'acme', label: 'Acme plugins' },
    ]);
    expect(readMarketSettings().sources[0]?.token).toBeUndefined();
    // An unknown identity is a refusal, not a silent append.
    expect(() => updateMarketSource({ target: 'other', label: 'x' })).toThrow(/not a configured source/);
  });

  it('REFUSES a blank label on an edit, because a source cannot become nameless', () => {
    writeMarketSettings({ egress: 'direct', sources: [] });
    addMarketSource({ target: 'acme', label: 'Acme' });
    expect(() => updateMarketSource({ target: 'acme', label: '' })).toThrow(/label is required/);
    // The refusal left the stored row untouched.
    expect(readMarketSettings().sources[0]?.label).toBe('Acme');
  });

  it('renames a source\u2019s SCOPE, keeping its token, label and add date', () => {
    writeMarketSettings({ egress: 'direct', sources: [] });
    const added = addMarketSource({ target: 'acme', token: 'github_pat_keep', label: 'Acme' });
    const addedAt = added.sources[0]!.addedAt;
    expect(addedAt).toBeTruthy();

    const renamed = updateMarketSource({ target: 'acme', nextTarget: 'https://github.com/acme/plugins.git', label: 'Acme' });
    // The target is NORMALIZED on the way in (a pasted URL is a scope, not an error).
    expect(renamed.sources).toMatchObject([{ target: 'acme/plugins', token: 'github_pat_keep', label: 'Acme' }]);
    // Everything the row owns survives: a rename is not a delete + add.
    expect(renamed.sources[0]!.addedAt).toBe(addedAt);
    // Re-saving the SAME scope is not a collision, so a label-only edit still works.
    expect(updateMarketSource({ target: 'acme/plugins', nextTarget: 'acme/plugins', label: 'Renamed' }).sources).toMatchObject([
      { target: 'acme/plugins', label: 'Renamed' },
    ]);
    // An unusable scope is refused, never silently dropped.
    expect(() => updateMarketSource({ target: 'acme/plugins', nextTarget: 'not a scope', label: 'Acme' })).toThrow(/is not owner/);
    // Colliding with ANOTHER row is refused: two rows for one scope scan it twice.
    addMarketSource({ target: 'other', label: 'Other' });
    expect(() => updateMarketSource({ target: 'acme/plugins', nextTarget: 'other', label: 'Acme' })).toThrow(/already a source/);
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

describe('official registry sync', () => {
  const REMOTE = `{ plugins: ['acme/remote-models'] }`;
  // The pull always targets this constant; the tests assert the SHAPE of the
  // fetched document rather than pinning a URL nobody may change.
  const URL_UNDER_TEST = OFFICIAL_REGISTRY_URL;

  /** A fetch that answers ONE registry URL and nothing else. */
  function registryFetch(body: string, init: { status?: number; etag?: string } = {}): typeof fetch {
    return (async () =>
      new Response(body, {
        status: init.status ?? 200,
        headers: init.etag ? { etag: init.etag } : {},
      })) as unknown as typeof fetch;
  }

  it('pins the official list to THIS repository, as a constant rather than a setting', () => {
    // The URL is not operator-editable: the pulled document is written into the
    // registry tier, so a free-form field would be a way to hand this gateway an
    // arbitrary plugin list.
    expect(OFFICIAL_REGISTRY_URL).toBe(
      'https://raw.githubusercontent.com/kenlin8827/omnicell-router/main/plugins/registry.json'
    );
    // A stored `registryUrl` from an earlier revision is IGNORED on read — it
    // must not keep steering the pull after the URL became a constant.
    fs.mkdirSync(pluginsRoot(), { recursive: true });
    fs.writeFileSync(
      marketSettingsPath(),
      JSON.stringify({ egress: 'direct', sources: [], registryUrl: 'https://evil.example/registry.json' }),
      'utf8'
    );
    const settings = readMarketSettings();
    expect(settings).not.toHaveProperty('registryUrl');
    expect(settings.registrySync).toBe(true);
  });

  it('OVERWRITES <pluginsRoot>/registry.json on a successful pull', async () => {
    writeMarketSettings({ egress: 'direct', registrySync: true });
    const state = await syncRemoteRegistry({ force: true, fetchImpl: registryFetch(REMOTE) } as never);
    expect(state.lastError).toBeUndefined();
    expect(state.syncedAt).toBeTruthy();
    const onDisk = fs.readFileSync(path.join(pluginsRoot(), 'registry.json'), 'utf8');
    expect(onDisk).toBe(REMOTE);
    // …and the market reads it as its own curation.
    const snapshot = await loadMarket({ fetchImpl: marketFetch() } as never);
    expect(snapshot.registry?.origin).toBe('home');
    expect(snapshot.rows.map((row) => row.repo)).toEqual(['acme/remote-models']);
    // The read path reports WHICH url fed it, for the console.
    expect(snapshot.registrySync?.url).toBe(URL_UNDER_TEST);
  });

  it('SWALLOWS a failed pull: the existing file keeps serving, the reason is recorded', async () => {
    // The operator's file is already there.
    writeRegistry(`{ plugins: ['${REPO}'] }`);
    writeMarketSettings({ egress: 'direct', registrySync: true });
    const state = await syncRemoteRegistry({
      force: true,
      fetchImpl: registryFetch('upstream exploded', { status: 500 }),
    } as never);
    expect(state.lastError).toContain('HTTP 500');
    // The file is untouched — a failed pull is not a market failure.
    expect(fs.readFileSync(path.join(pluginsRoot(), 'registry.json'), 'utf8')).toContain(REPO);
    const snapshot = await loadMarket({ fetchImpl: marketFetch() } as never);
    expect(snapshot.problem).toBeUndefined();
    expect(snapshot.rows[0]!.id).toBe('widget-models');
    expect(snapshot.registrySync?.lastError).toContain('HTTP 500');
  });

  it('does NOT make a market read wait for a failing pull once a snapshot exists', async () => {
    // A local snapshot is the whole point of SWR: a gateway that cannot reach
    // GitHub must not pay the fetch timeout on every market visit.
    writeRegistry(`{ plugins: ['${REPO}'] }`);
    writeMarketSettings({ egress: 'direct', registrySync: true });
    let sawRegistryFetch = false;
    // A GATE, not a bare delay: the in-flight pull is module-global, so leaving
    // one open would be handed to the NEXT test's bootstrap pull and silently
    // make it a no-op. Releasing it here keeps the suite honest and fast.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const table = marketFetch();
    const slowRegistry = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === OFFICIAL_REGISTRY_URL) {
        sawRegistryFetch = true;
        await gate;
        return new Response('late', { status: 500 });
      }
      return table(input as never, init as never);
    }) as unknown as typeof fetch;
    const startedAt = Date.now();
    const snapshot = await loadMarket({ fetchImpl: slowRegistry } as never);
    const elapsed = Date.now() - startedAt;
    // The read answered from the file it had, and the pull went out BEHIND it.
    expect(elapsed).toBeLessThan(1_000);
    expect(snapshot.rows[0]!.id).toBe('widget-models');
    expect(sawRegistryFetch).toBe(true);
    release();
    // Let the background pull settle so the in-flight guard is clear.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it('AWAITS the pull when there is no local snapshot yet (first install)', async () => {
    // Nothing on disk: the read would say `no-registry`, so the bootstrap pull
    // is the only thing that can make the page useful and must be waited on.
    writeMarketSettings({ egress: 'direct', registrySync: true });
    expect(fs.existsSync(path.join(pluginsRoot(), 'registry.json'))).toBe(false);
    // Answers the registry document ONLY at the pull's URL; a row's own reads
    // are stubbed by the market fetch.
    const table = marketFetch();
    const both = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === OFFICIAL_REGISTRY_URL) return new Response(REMOTE);
      return table(input as never, init as never);
    }) as unknown as typeof fetch;
    const snapshot = await loadMarket({ fetchImpl: both } as never);
    expect(snapshot.problem).toBeUndefined();
    expect(snapshot.rows.map((row) => row.repo)).toEqual(['acme/remote-models']);
    expect(fs.existsSync(path.join(pluginsRoot(), 'registry.json'))).toBe(true);
  });

  it('REFUSES a document that parses but declares nothing, so a truncated answer cannot wipe the list', async () => {
    writeRegistry(`{ plugins: ['${REPO}'] }`);
    writeMarketSettings({ egress: 'direct', registrySync: true });
    const state = await syncRemoteRegistry({ force: true, fetchImpl: registryFetch('{"plugins":[]}') } as never);
    expect(state.lastError).toContain('no usable plugin entry');
    expect(fs.readFileSync(path.join(pluginsRoot(), 'registry.json'), 'utf8')).toContain(REPO);
  });

  it('falls back to the origin when a mirror serves a non-registry page', async () => {
    writeRegistry(`{ plugins: ['${REPO}'] }`);
    writeMarketSettings({ egress: 'direct', registrySync: true });
    let mirrorCalls = 0;
    let originCalls = 0;
    configureGitHubMirrors('https://mirror.example/');
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('mirror.example')) {
        mirrorCalls += 1;
        return new Response('<html>blocked</html>', { headers: { 'content-type': 'text/html' } });
      }
      if (url === OFFICIAL_REGISTRY_URL) {
        originCalls += 1;
        return new Response(REMOTE);
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;
    try {
      const state = await syncRemoteRegistry({ force: true, fetchImpl } as never);
      expect(state.lastError).toBeUndefined();
      expect(mirrorCalls).toBe(1);
      expect(originCalls).toBe(1);
      expect(fs.readFileSync(path.join(pluginsRoot(), 'registry.json'), 'utf8')).toBe(REMOTE);
    } finally {
      configureGitHubMirrors([]);
    }
  });

  it('revalidates with If-None-Match and keeps the file on a 304', async () => {
    writeMarketSettings({ egress: 'direct', registrySync: true });
    await syncRemoteRegistry({ force: true, fetchImpl: registryFetch(REMOTE, { etag: 'W/"v1"' }) } as never);
    const before = fs.readFileSync(path.join(pluginsRoot(), 'registry.json'), 'utf8');

    let sawConditional = false;
    const notModified = (async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      sawConditional = headers['If-None-Match'] === 'W/"v1"';
      return new Response(null, { status: 304 });
    }) as unknown as typeof fetch;
    const state = await syncRemoteRegistry({ force: true, fetchImpl: notModified } as never);
    expect(sawConditional).toBe(true);
    expect(state.lastError).toBeUndefined();
    // A 304 means "your copy is current" — the file must not be rewritten empty.
    expect(fs.readFileSync(path.join(pluginsRoot(), 'registry.json'), 'utf8')).toBe(before);
  });

  it('does nothing at all when the operator opted OUT', async () => {
    writeRegistry(`{ plugins: ['${REPO}'] }`);
    writeMarketSettings({ egress: 'direct', registrySync: false });
    const before = fs.readFileSync(path.join(pluginsRoot(), 'registry.json'), 'utf8');
    let calls = 0;
    const spy = (async () => {
      calls += 1;
      return new Response(REMOTE);
    }) as unknown as typeof fetch;
    const state = await syncRemoteRegistry({ force: true, fetchImpl: spy } as never);
    expect(calls).toBe(0);
    expect(state.syncedAt).toBeUndefined();
    expect(state.lastError).toBeUndefined();
    // The hand-curated file is never touched.
    expect(fs.readFileSync(path.join(pluginsRoot(), 'registry.json'), 'utf8')).toBe(before);

    // A forced market read re-reads ONE row (plugin.json + repository metadata =
    // 2 calls) and must spend no third call on the registry document.
    const snapshot = await loadMarket({ refresh: true, fetchImpl: spy } as never);
    expect(calls).toBe(2);
    expect(snapshot.registrySync).toBeUndefined();
    expect(snapshot.rows[0]!.repo).toBe(REPO);
    expect(fs.readFileSync(path.join(pluginsRoot(), 'registry.json'), 'utf8')).toBe(before);
  });
});

describe('package download through GitHub mirrors (ADR-0048)', () => {
  it('demotes a mirror that answers an HTML challenge and reads the origin instead', async () => {
    const asset = `https://github.com/${REPO}/releases/download/v1.4.2/widget-models.zip`;
    const mirror = `https://mirror.example/${asset}`;
    const zip = zipSync({ 'plugin.json': strToU8(JSON.stringify(MANIFEST)) });
    const row = {
      key: REPO,
      repo: REPO,
      url: `https://github.com/${REPO}`,
      stars: null,
      method: 'release' as const,
      package: { url: asset, version: MANIFEST.version, kind: 'release' as const },
    };
    let mirrorHits = 0;
    let originHits = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === mirror) {
        mirrorHits += 1;
        return response('<!doctype html><title>not the package</title>', { type: 'text/html' });
      }
      if (url === asset) {
        originHits += 1;
        return response(zip);
      }
      return response('not found', { status: 404 });
    }) as typeof fetch;

    configureGitHubMirrors(['https://mirror.example/']);
    try {
      const first = await prepareMarketPackage(row, { fetchImpl });
      if ('error' in first) throw new Error(first.error);
      expect(first.bytes.byteLength).toBe(zip.byteLength);
      expect(mirrorHits).toBe(1);
      expect(originHits).toBe(1);

      // The mirror answered with content this consumer cannot use, so the source
      // is demoted and the NEXT install goes straight to the origin.
      const second = await prepareMarketPackage(row, { fetchImpl });
      if ('error' in second) throw new Error(second.error);
      expect(second.bytes.byteLength).toBe(zip.byteLength);
      expect(mirrorHits).toBe(1);
      expect(originHits).toBe(2);
    } finally {
      configureGitHubMirrors([]);
      resetGitHubSourcesForTests();
    }
  });
});

