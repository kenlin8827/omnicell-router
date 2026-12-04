import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import '../helpers/sandbox-home.js';
import {
  clearSourceIndex,
  sourceIndexPath,
  sourceIndexState,
  readSourceIndex,
  writeSourceIndex,
} from '../../src/plugins/source-index.js';
import { loadMarket, rowAuthToken, writeMarketSettings } from '../../src/plugins/market.js';
import { pluginsRoot } from '../../src/plugins/host.js';

/**
 * The market is ONE list with TWO origins (ADR-0037 §9): the committed registry
 * the operator curates, and the repositories a scan of the configured SOURCES
 * discovered.
 *
 * The merge rules that are silent bugs when broken:
 *  - a repository the committed registry ALREADY lists keeps `official` — a
 *    scan must not relabel a deliberate entry;
 *  - a scanned card is tagged `origin: 'source'` and names the source that found
 *    it, so the console can say "which of my sources";
 *  - the source index lives under `<ocrHome>`, never in the tracked registry
 *    (a private repository name must not reach a commit).
 */

const PUBLIC_REPO = 'acme/public-models';
const PRIVATE_REPO = 'acme/private-models';

let home = '';

/** A fetch that answers a manifest for `repo` and 404s everything else. */
function marketFetch(ids: Record<string, string>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    for (const [repo, id] of Object.entries(ids)) {
      if (url.includes(`/repos/${repo}/contents/plugin.json`)) {
        const manifest = {
          id,
          name: id,
          version: '1.0.0',
          apiVersion: 2,
          type: 'model-service',
          wires: [id],
        };
        return new Response(JSON.stringify({ content: Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64') }), {
          status: 200,
        });
      }
    }
    if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
      return new Response(JSON.stringify({ stargazers_count: 0, default_branch: 'main' }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-private-index-'));
  process.env.OCR_HOME = home;
  fs.mkdirSync(pluginsRoot(), { recursive: true });
  fs.writeFileSync(path.join(pluginsRoot(), 'registry.json'), JSON.stringify({ plugins: [PUBLIC_REPO] }), 'utf8');
  process.env.OCR_PLUGIN_REGISTRY = path.join(pluginsRoot(), 'registry.json');
});

afterEach(() => {
  delete process.env.OCR_PLUGIN_REGISTRY;
  delete process.env.GITHUB_TOKEN;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('private index storage', () => {
  it('reports not-built before any scan ran (no token needed to have sources)', () => {
    // A source needs no credential, so "no token" is not a state of the index —
    // the only question is whether a scan has produced one.
    expect(sourceIndexState()).toEqual({ state: 'not-built' });
  });

  it('reports not-built after a source is added but before a sync', () => {
    writeMarketSettings({ egress: 'direct', sources: [{ target: 'acme' }] });
    expect(sourceIndexState()).toEqual({ state: 'not-built' });
  });

  it('lives under the OCR home, never in the tracked registry', () => {
    writeSourceIndex({ source: 'file', scanned: 3, skipped: 0, entries: [{ repo: PRIVATE_REPO, id: 'x', ok: true }] });
    expect(sourceIndexPath().startsWith(home)).toBe(true);
    // The committed registry is untouched by construction.
    const committed = fs.readFileSync(path.join(pluginsRoot(), 'registry.json'), 'utf8');
    expect(committed).not.toContain(PRIVATE_REPO);
  });

  it('a corrupt index degrades to nothing instead of throwing', () => {
    fs.writeFileSync(sourceIndexPath(), '{ not json', 'utf8');
    expect(readSourceIndex()).toBeUndefined();
  });

  it('clearing removes the file so a revoked token leaves no list behind', () => {
    writeSourceIndex({ source: 'file', scanned: 1, skipped: 0, entries: [] });
    expect(fs.existsSync(sourceIndexPath())).toBe(true);
    clearSourceIndex();
    expect(fs.existsSync(sourceIndexPath())).toBe(false);
  });
});

describe('market merges the official registry with a scan', () => {
  it('adds scanned rows and tags them as source', async () => {
    writeSourceIndex({
      source: 'file',
      scanned: 2,
      skipped: 0,
      entries: [{ repo: PRIVATE_REPO, id: 'private-models', ok: true, via: 'acme customer' }],
    });
    const snapshot = await loadMarket({
      refresh: true,
      fetchImpl: marketFetch({ [PUBLIC_REPO]: 'public-models', [PRIVATE_REPO]: 'private-models' }),
    } as never);
    const byRepo = new Map(snapshot.rows.map((row) => [row.repo, row]));
    // The committed registry's row is OFFICIAL...
    expect(byRepo.get(PUBLIC_REPO)?.origin).toBe('official');
    // ...and a scanned one carries the SOURCE that found it, so the card can say
    // which source rather than a generic category.
    expect(byRepo.get(PRIVATE_REPO)?.origin).toBe('source');
    expect(byRepo.get(PRIVATE_REPO)?.originLabel).toBe('acme customer');
    expect(snapshot.rows).toHaveLength(2);
  });

  it('keeps ONE row for a repository in both, and it stays OFFICIAL', async () => {
    // The committed list is the curated truth: a repository the operator listed
    // is official even when a scan also finds it. The scan does not get a second
    // card, and it does not relabel a deliberate entry.
    writeSourceIndex({
      source: 'file',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: PUBLIC_REPO, id: 'public-models', ok: true, via: 'scanner' }],
    });
    const snapshot = await loadMarket({
      refresh: true,
      fetchImpl: marketFetch({ [PUBLIC_REPO]: 'public-models' }),
    } as never);
    expect(snapshot.rows).toHaveLength(1);
    expect(snapshot.rows[0]!.origin).toBe('official');
    // No source label survives on an official row.
    expect(snapshot.rows[0]!.originLabel).toBeUndefined();
  });

  it('skips index entries that are not plugins', async () => {
    writeSourceIndex({
      source: 'file',
      scanned: 2,
      skipped: 0,
      entries: [
        { repo: PRIVATE_REPO, id: 'private-models', ok: true },
        // A repository with no manifest: discovery recorded it, the market skips it.
        { repo: 'acme/not-a-plugin', id: '', ok: false },
      ],
    });
    const snapshot = await loadMarket({
      refresh: true,
      fetchImpl: marketFetch({ [PUBLIC_REPO]: 'public-models', [PRIVATE_REPO]: 'private-models' }),
    } as never);
    expect(snapshot.rows.map((row) => row.repo).sort()).toEqual([PUBLIC_REPO, PRIVATE_REPO].sort());
  });

  it('works with no private index at all (the committed registry alone)', async () => {
    const snapshot = await loadMarket({
      refresh: true,
      fetchImpl: marketFetch({ [PUBLIC_REPO]: 'public-models' }),
    } as never);
    expect(snapshot.rows).toHaveLength(1);
    expect(snapshot.rows[0]!.origin).toBe('official');
  });

  it('recomposes a cached card`s provenance, so a renamed source shows its NEW name', async () => {
    // The row is cached for thirty minutes; the SOURCE is not. `originLabel` is a
    // property of the ENTRY (rebuilt from `source-index.json` on every read), so a
    // cache hit — which never reaches `fetchRow` — must still take the entry's
    // current name, exactly like the live install state. Serving the cached label
    // kept a stale name on every card until the TTL ran out.
    writeSourceIndex({
      source: 'file',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: PRIVATE_REPO, id: 'private-models', ok: true, via: 'Old name' }],
    });
    // Both rows answer a manifest, so BOTH are cached: the second read must make
    // zero upstream calls, which is what proves the new label came from the
    // ENTRY rather than from a re-fetch.
    const fetcher = () => marketFetch({ [PUBLIC_REPO]: 'public-models', [PRIVATE_REPO]: 'private-models' });
    const first = await loadMarket({ refresh: true, fetchImpl: fetcher() } as never);
    expect(first.rows.find((row) => row.repo === PRIVATE_REPO)?.originLabel).toBe('Old name');

    // Re-index with the NEW name; the ROW cache is still fresh, so no upstream call.
    writeSourceIndex({
      source: 'file',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: PRIVATE_REPO, id: 'private-models', ok: true, via: 'New name' }],
    });
    let calls = 0;
    const second = await loadMarket({
      fetchImpl: (async () => {
        calls += 1;
        return new Response('should not be reached', { status: 500 });
      }) as unknown as typeof fetch,
    } as never);
    expect(calls).toBe(0);
    expect(second.rows.find((row) => row.repo === PRIVATE_REPO)?.originLabel).toBe('New name');
  });

  it('drops the provenance of a card that is now OFFICIAL, even when its cached row says source', async () => {
    // The same repository moving from a scan to the committed registry must read
    // as `official` with no source label — a cached `source` row must not pin it.
    writeSourceIndex({
      source: 'file',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: PRIVATE_REPO, id: 'private-models', ok: true, via: 'scanner' }],
    });
    const first = await loadMarket({ refresh: true, fetchImpl: marketFetch({ [PRIVATE_REPO]: 'private-models' }) } as never);
    expect(first.rows.find((row) => row.repo === PRIVATE_REPO)?.origin).toBe('source');

    // Now the operator adds that repository to the committed registry. The row
    // cache is still fresh (no upstream call), but the ENTRY is official.
    fs.writeFileSync(
      path.join(pluginsRoot(), 'registry.json'),
      JSON.stringify({ plugins: [PUBLIC_REPO, PRIVATE_REPO] }),
      'utf8'
    );
    const second = await loadMarket({ fetchImpl: marketFetch({}) as never } as never);
    const row = second.rows.find((candidate) => candidate.repo === PRIVATE_REPO);
    expect(row?.origin).toBe('official');
    expect(row?.originLabel).toBeUndefined();
  });

  it('marks BOTH cards of a same-id collision, naming the peer repository', async () => {
    // Two repositories declare one plugin `id`. The id is the INSTALL identity,
    // so either install would replace the other and rewrite its provenance —
    // the market is where both are visible, so it is where the collision is
    // reported (the console disables Install; the install verb refuses with 409).
    writeSourceIndex({
      source: 'file',
      scanned: 2,
      skipped: 0,
      entries: [
        { repo: 'acme/alpha-models', id: 'shared-id', ok: true, via: 'acme' },
        { repo: 'acme/beta-models', id: 'shared-id', ok: true, via: 'acme' },
      ],
    });
    const snapshot = await loadMarket({
      refresh: true,
      fetchImpl: marketFetch({ 'acme/alpha-models': 'shared-id', 'acme/beta-models': 'shared-id' }),
    } as never);
    const collided = snapshot.rows.filter((row) => row.conflict);
    expect(collided).toHaveLength(2);
    for (const row of collided) {
      expect(row.conflict?.id).toBe('shared-id');
      // Both repos are listed on BOTH rows, so either card can say who else
      // claims the id without a second lookup.
      expect(row.conflict?.repos.sort()).toEqual(['acme/alpha-models', 'acme/beta-models']);
    }
    // A row with a unique id carries no flag at all (never `conflict: {}`).
    expect(snapshot.rows.find((row) => row.repo === PUBLIC_REPO)?.conflict).toBeUndefined();
  });
});

describe('the owner listing endpoint', () => {
  /** A fetch that records every URL it was asked for. */
  function record(urls: string[]): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      if (/\/users\/acme-org$/.test(url)) return new Response(JSON.stringify({ type: 'Organization' }), { status: 200 });
      if (/\/users\/acme-user$/.test(url)) return new Response(JSON.stringify({ type: 'User' }), { status: 200 });
      if (url.includes('/orgs/acme-org/repos')) {
        return new Response(JSON.stringify([{ full_name: 'acme-org/private-plugin' }]), { status: 200 });
      }
      // `/users/{org}/repos` lists PUBLIC repositories only — a private one is
      // simply absent, which is the failure this test pins.
      if (url.includes('/users/acme-org/repos')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/users/acme-user/repos')) {
        return new Response(JSON.stringify([{ full_name: 'acme-user/public-plugin' }]), { status: 200 });
      }
      if (url.includes('/contents/plugin.json')) {
        const repo = /repos\/([^/]+\/[^/]+)\/contents/.exec(url)?.[1] ?? '';
        const id = repo.split('/')[1]!;
        const manifest = { id, name: id, version: '1.0.0', apiVersion: 2, type: 'model-service', wires: [id] };
        return new Response(
          JSON.stringify({ content: Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64') }),
          { status: 200 }
        );
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;
  }

  it('lists an ORGANIZATION through /orgs, so its private repositories are found', async () => {
    // `GET /users/{owner}/repos` is documented as "Lists public repositories":
    // a fine-grained token scoped to a private plugin repo found nothing, and the
    // scan reported a clean run with one card. The org endpoint is the fix.
    writeMarketSettings({ egress: 'direct', sources: [{ target: 'acme-org', token: 'github_pat_SCOPED' }] });
    const urls: string[] = [];
    const { discoverFromSources } = await import('../../src/plugins/market.js');
    const result = await discoverFromSources({ fetchImpl: record(urls) } as never);

    expect(urls.some((u) => u.includes('/orgs/acme-org/repos'))).toBe(true);
    expect(urls.some((u) => u.includes('/users/acme-org/repos'))).toBe(false);
    expect(result.index?.entries.map((entry) => entry.repo)).toEqual(['acme-org/private-plugin']);
    expect(result.perSource?.[0]).toMatchObject({ scanned: 1, found: 1 });
  });

  it('keeps a USER account on /users', async () => {
    // `/orgs/{user}` 404s, so a user must still be listed through `/users`.
    writeMarketSettings({ egress: 'direct', sources: [{ target: 'acme-user', token: 'github_pat_USER' }] });
    const urls: string[] = [];
    const { discoverFromSources } = await import('../../src/plugins/market.js');
    const result = await discoverFromSources({ fetchImpl: record(urls) } as never);

    expect(urls.some((u) => u.includes('/users/acme-user/repos'))).toBe(true);
    expect(urls.some((u) => u.includes('/orgs/acme-user'))).toBe(false);
    expect(result.index?.entries.map((entry) => entry.repo)).toEqual(['acme-user/public-plugin']);
  });
});

  it('counts a 403 as NOT READABLE, never as "not a plugin"', async () => {
    // A fine-grained token can LIST a repository's name while `Contents` stays at
    // No access, so the manifest read answers 403. Reporting that as "no
    // plugin.json" told the operator a plugin repository was not a plugin — the
    // exact confusion this pins.
    writeMarketSettings({ egress: 'direct', sources: [{ target: 'acme-org', token: 'github_pat_SCOPED' }] });
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (/\/users\/acme-org$/.test(url)) return new Response(JSON.stringify({ type: 'Organization' }), { status: 200 });
      if (url.includes('/orgs/acme-org/repos')) {
        return new Response(
          JSON.stringify([
            { full_name: 'acme-org/readable-but-empty' },
            { full_name: 'acme-org/locked-plugin' },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/readable-but-empty/contents/plugin.json')) return new Response('nope', { status: 404 });
      if (url.includes('/locked-plugin/contents/plugin.json')) return new Response('forbidden', { status: 403 });
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;

    const { discoverFromSources } = await import('../../src/plugins/market.js');
    const result = await discoverFromSources({ fetchImpl } as never);
    const row = result.perSource?.[0];
    // The 404 is a real "not a plugin"; the 403 is a permission answer.
    expect(row).toMatchObject({ scanned: 2, found: 0, notPlugins: 1, forbidden: 1 });
    expect(row?.forbiddenRepos).toEqual(['acme-org/locked-plugin']);
    // The index-level counters stay disjoint too.
    const index = readSourceIndex();
    expect(index?.notPlugins).toBe(1);
    expect(index?.forbidden).toBe(1);
  });

  it('reports an unusable token as a SOURCE error, not a pile of non-plugins', async () => {
    writeMarketSettings({ egress: 'direct', sources: [{ target: 'acme-org', token: 'github_pat_REVOKED' }] });
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (/\/users\/acme-org$/.test(url)) return new Response(JSON.stringify({ type: 'Organization' }), { status: 200 });
      if (url.includes('/orgs/acme-org/repos')) {
        return new Response(JSON.stringify([{ full_name: 'acme-org/a' }, { full_name: 'acme-org/b' }]), { status: 200 });
      }
      return new Response('rejected', { status: 401 });
    }) as unknown as typeof fetch;

    const { discoverFromSources } = await import('../../src/plugins/market.js');
    const result = await discoverFromSources({ fetchImpl } as never);
    const row = result.perSource?.[0];
    expect(row?.notPlugins).toBe(0);
    expect(row?.error).toContain('401');
  });

  it('resolves a SCANNED row to release when the repository publishes a zip', async () => {
    // A scan only learns "this repository has a plugin.json" — it cannot know
    // whether the author also publishes a package. Hard-coding `code` there made
    // a scanned plugin need git + bun even when a ready-made asset existed, and
    // made one repository install differently depending on whether a registry or
    // a scan named it. `auto` resolves at card-read time: published asset first.
    writeSourceIndex({
      source: 'file',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: 'acme/published-models', id: 'published-models', ok: true, via: 'acme' }],
    });
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/contents/plugin.json')) {
        const manifest = {
          id: 'published-models',
          name: 'p',
          version: '2.0.0',
          apiVersion: 2,
          type: 'model-service',
          wires: ['w'],
        };
        return new Response(
          JSON.stringify({ content: Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64') }),
          { status: 200 }
        );
      }
      if (url.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v2.0.0',
            assets: [{ name: 'published-models.zip', browser_download_url: 'https://example.invalid/p.zip' }],
          }),
          { status: 200 }
        );
      }
      if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ stargazers_count: 0, default_branch: 'main' }), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;

    const snapshot = await loadMarket({ refresh: true, fetchImpl } as never);
    const row = snapshot.rows.find((candidate) => candidate.repo === 'acme/published-models')!;
    // The card states the CONCRETE method it will use — never `auto`.
    expect(row.method).toBe('release');
    expect(row.package?.kind).toBe('release');
    // And no source-build fields are composed for a released row.
    expect(row.buildReady).toBeUndefined();
    expect(row.codeTags).toBeUndefined();
  });

  it('falls back to a SOURCE BUILD for a scanned row that publishes nothing', async () => {
    writeSourceIndex({
      source: 'file',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: 'acme/tree-only-models', id: 'tree-only-models', ok: true, via: 'acme' }],
    });
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/contents/plugin.json')) {
        const manifest = {
          id: 'tree-only-models',
          name: 'p',
          version: '1.0.0',
          apiVersion: 2,
          type: 'model-service',
          wires: ['w'],
        };
        return new Response(
          JSON.stringify({ content: Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64') }),
          { status: 200 }
        );
      }
      if (url.includes('/releases/latest')) return new Response(JSON.stringify({ assets: [] }), { status: 200 });
      if (url.includes('/tags')) return new Response(JSON.stringify([{ name: 'v0.9.0' }]), { status: 200 });
      if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ stargazers_count: 0, default_branch: 'main' }), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;

    const snapshot = await loadMarket({ refresh: true, fetchImpl } as never);
    const row = snapshot.rows.find((candidate) => candidate.repo === 'acme/tree-only-models')!;
    expect(row.method).toBe('code');
    expect(row.package).toBeUndefined();
    expect(row.codeBranch).toBe('main');
    // The tag list is the "earlier versions" set a source build offers.
    expect(row.codeTags).toEqual(['v0.9.0']);
  });

describe('discovery unions several SOURCES', () => {
  it('scans each source and merges without reading a repository twice', async () => {
    // Two sources, one repository in common. A source's credential is a FIELD of
    // that source, so each may use a different identity.
    writeMarketSettings({
      egress: 'direct',
      sources: [
        { target: 'alpha', token: 'github_pat_ALPHA' },
        { target: 'beta', token: 'github_pat_BETA' },
      ],
    });

    const ALPHA_ONLY = 'alpha/alpha-plugin';
    const BETA_ONLY = 'beta/beta-plugin';
    let manifestReads = 0;

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/users/alpha/repos')) {
        return new Response(JSON.stringify([{ full_name: ALPHA_ONLY }]), { status: 200 });
      }
      if (url.includes('/users/beta/repos')) {
        return new Response(JSON.stringify([{ full_name: BETA_ONLY }]), { status: 200 });
      }
      if (url.includes('/contents/plugin.json')) {
        manifestReads += 1;
        const repo = /repos\/([^/]+\/[^/]+)\/contents/.exec(url)?.[1] ?? '';
        const id = repo.split('/')[1]!;
        const manifest = { id, name: id, version: '1.0.0', apiVersion: 2, type: 'model-service', wires: [id] };
        return new Response(
          JSON.stringify({ content: Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64') }),
          { status: 200 }
        );
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;

    const { discoverFromSources } = await import('../../src/plugins/market.js');
    const result = await discoverFromSources({ fetchImpl } as never);
    expect(result.error).toBeUndefined();
    const repos = (result.index?.entries ?? []).map((entry) => entry.repo).sort();
    expect(repos).toEqual([ALPHA_ONLY, BETA_ONLY].sort());
    // Exactly one manifest read per repository.
    expect(manifestReads).toBe(2);
    expect(result.perSource).toHaveLength(2);
  });

  it('keeps going when ONE source is dead, and names it', async () => {
    writeMarketSettings({
      egress: 'direct',
      sources: [
        { target: 'good', token: 'github_pat_GOOD' },
        { target: 'dead', token: 'github_pat_DEAD' },
      ],
    });
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/users/dead/repos')) return new Response('nope', { status: 401 });
      if (url.includes('/users/good/repos')) {
        return new Response(JSON.stringify([{ full_name: 'good/repo-plugin' }]), { status: 200 });
      }
      if (url.includes('/contents/plugin.json')) {
        const manifest = { id: 'repo-plugin', name: 'p', version: '1.0.0', apiVersion: 2, type: 'model-service', wires: ['w'] };
        return new Response(
          JSON.stringify({ content: Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64') }),
          { status: 200 }
        );
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;

    const { discoverFromSources } = await import('../../src/plugins/market.js');
    const result = await discoverFromSources({ fetchImpl } as never);
    // The good source's findings survive a dead sibling.
    expect(result.index?.entries.map((entry) => entry.repo)).toEqual(['good/repo-plugin']);
    const dead = result.perSource?.find((row) => row.target === 'dead');
    expect(dead?.error).toContain('401');
  });

  it('refuses when EVERY source is unusable, instead of an empty index', async () => {
    writeMarketSettings({ egress: 'direct', sources: [{ target: 'dead', token: 'github_pat_DEAD' }] });
    const fetchImpl = (async () => new Response('nope', { status: 401 })) as unknown as typeof fetch;
    const { discoverFromSources } = await import('../../src/plugins/market.js');
    const result = await discoverFromSources({ fetchImpl } as never);
    expect(result.index).toBeUndefined();
    expect(result.error).toContain('no source could be read');
    // The refusal still names the rows, so the console can paint every source
    // red instead of one opaque sentence.
    expect(result.perSource?.[0]).toMatchObject({ target: 'dead' });
    expect(result.perSource?.[0]?.error).toContain('401');
  });

  it('PERSISTS each source outcome, so reachability survives a reload', async () => {
    // Reachability is a property of the ROW, not of the second after a sync: the
    // console shows it on the source the operator can then fix, which is why the
    // per-source outcome rides WITH the index instead of being a transient
    // refresh response (and why no separate "test this repository" probe is
    // needed — the scan already asked GitHub, per source, once).
    writeMarketSettings({
      egress: 'direct',
      sources: [
        { target: 'good', token: 'github_pat_GOOD' },
        { target: 'dead', token: 'github_pat_DEAD' },
      ],
    });
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/users/dead/repos')) return new Response('nope', { status: 401 });
      if (url.includes('/users/good/repos')) {
        return new Response(JSON.stringify([{ full_name: 'good/repo-plugin' }, { full_name: 'good/not-a-plugin' }]), {
          status: 200,
        });
      }
      if (url.includes('/repos/good/repo-plugin/contents/plugin.json')) {
        const manifest = { id: 'repo-plugin', name: 'p', version: '1.0.0', apiVersion: 2, type: 'model-service', wires: ['w'] };
        return new Response(
          JSON.stringify({ content: Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64') }),
          { status: 200 }
        );
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;
    const { discoverFromSources } = await import('../../src/plugins/market.js');
    await discoverFromSources({ fetchImpl } as never);

    // Read through the STATE (what the console receives), never the transient
    // return value: this is the reload path.
    const state = sourceIndexState();
    expect(state.state).toBe('ready');
    const rows = state.state === 'ready' ? state.sources : undefined;
    expect(rows?.map((row) => row.target).sort()).toEqual(['dead', 'good']);
    expect(rows?.find((row) => row.target === 'good')).toMatchObject({
      authenticated: true,
      scanned: 2,
      found: 1,
      notPlugins: 1,
    });
    expect(rows?.find((row) => row.target === 'dead')?.error).toContain('401');
  });

  it('scans a PUBLIC source with no token at all', async () => {
    // The whole point of making the token a field: an empty one scans public
    // repositories, so "add a repository" needs no secret.
    writeMarketSettings({ egress: 'direct', sources: [{ target: 'public-owner' }] });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get('authorization');
      expect(auth ?? null).toBeNull(); // no credential must be sent
      if (url.includes('/users/public-owner/repos')) {
        return new Response(JSON.stringify([{ full_name: 'public-owner/open-plugin' }]), { status: 200 });
      }
      if (url.includes('/contents/plugin.json')) {
        const manifest = { id: 'open-plugin', name: 'o', version: '1.0.0', apiVersion: 2, type: 'model-service', wires: ['w'] };
        return new Response(
          JSON.stringify({ content: Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64') }),
          { status: 200 }
        );
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;
    const { discoverFromSources } = await import('../../src/plugins/market.js');
    const result = await discoverFromSources({ fetchImpl } as never);
    expect(result.index?.entries.map((entry) => entry.repo)).toEqual(['public-owner/open-plugin']);
    expect(result.perSource?.[0]).toMatchObject({ target: 'public-owner', authenticated: false, found: 1 });
  });

  it('forgets a row\u2019s scan verdict when its credential is replaced or it is removed', async () => {
    writeMarketSettings({ egress: 'direct', sources: [{ target: 'acme', token: 'github_pat_old' }] });
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/users/acme/repos')) {
        return new Response(JSON.stringify([{ full_name: 'acme/plugin' }]), { status: 200 });
      }
      if (url.includes('/repos/acme/plugin/contents/plugin.json')) {
        const manifest = { id: 'acme-plugin', name: 'a', version: '1.0.0', apiVersion: 2, type: 'model-service', wires: ['w'] };
        return new Response(
          JSON.stringify({ content: Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64') }),
          { status: 200 }
        );
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;
    const { discoverFromSources } = await import('../../src/plugins/market.js');
    await discoverFromSources({ fetchImpl } as never);
    expect(sourceIndexState().state === 'ready' && sourceIndexState().sources?.length).toBe(1);

    // A replacement credential has not been scanned yet — the old verdict must
    // not be painted on the new one. The INDEX itself stays: only that row's
    // claim goes, and `builtAt` is not re-stamped (no scan ran).
    const { forgetSourceOutcome } = await import('../../src/plugins/source-index.js');
    const before = readSourceIndex()!;
    forgetSourceOutcome('ACME');
    const after = readSourceIndex()!;
    expect(after.sources).toEqual([]);
    expect(after.builtAt).toBe(before.builtAt);
    expect(after.entries.map((entry) => entry.repo)).toEqual(['acme/plugin']);
  });

  it('leaves the index alone when the row has no stored verdict', async () => {
    clearSourceIndex();
    // No index at all: forgetting is a no-op, not a write.
    const { forgetSourceOutcome } = await import('../../src/plugins/source-index.js');
    expect(() => forgetSourceOutcome('acme')).not.toThrow();
    expect(fs.existsSync(sourceIndexPath())).toBe(false);
  });

  it('re-labels the entries a source claimed when its display name changes', async () => {
    // `via` is stamped at scan time as `label ?? target` and the console prints
    // it on the card, so a rename that left it alone would keep the old name.
    writeSourceIndex({
      source: 'env',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: 'acme/plugin', id: 'acme-plugin', ok: true, via: 'Acme' }],
    });
    const { relabelSourceEntries } = await import('../../src/plugins/source-index.js');
    relabelSourceEntries('Acme', 'Acme plugins');
    expect(readSourceIndex()!.entries[0]).toMatchObject({ repo: 'acme/plugin', via: 'Acme plugins' });
    // Only that name is touched: an entry another source claimed keeps its own.
    expect(readSourceIndex()!.entries).toHaveLength(1);
  });
});

describe('a row authenticates as ITS OWN source', () => {
  /** A fetch that records the Authorization header per requested repository. */
  function authSpy(seen: Record<string, string | null>): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      // Capture the repo plus any trailing path, so BOTH the metadata read and
      // the contents read are attributed to one repository key.
      const repo = /repos\/([^/]+\/[^/]+)/.exec(url)?.[1] ?? url;
      const auth = new Headers(init?.headers).get('authorization');
      // One repository must always answer with ONE header. Anything else is the
      // leak this spy exists to catch (first answer wins; a difference is
      // recorded under a sentinel key so an assertion can name it).
      if (seen[repo] === undefined) seen[repo] = auth;
      else if (auth !== seen[repo]) seen[`${repo}#MISMATCH`] = auth;
      if (url.includes('/contents/plugin.json')) {
        const manifest = { id: 'p', name: 'p', version: '1.0.0', apiVersion: 2, type: 'model-service', wires: ['w'] };
        return new Response(
          JSON.stringify({ content: Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64') }),
          { status: 200 }
        );
      }
      if (url.includes('/releases/latest')) return new Response(JSON.stringify({ assets: [] }), { status: 200 });
      if (url.includes('api.github.com/repos/')) return new Response(JSON.stringify({}), { status: 200 });
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;
  }

  it('uses the SOURCE token for a scanned row and the ENV token for a registry row', async () => {
    // The registry names one repository; a source claims another. There is no
    // "market token" to fall back to - each row authenticates as its own scope.
    const registry = path.join(home, 'registry.json');
    fs.writeFileSync(registry, JSON.stringify({ plugins: ['official/widget'] }), 'utf8');
    process.env.OCR_PLUGIN_REGISTRY = registry;
    writeMarketSettings({ egress: 'direct', sources: [{ target: 'alpha/widget', token: 'github_pat_SRC' }] });
    writeSourceIndex({
      source: 'env',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: 'alpha/widget', id: 'p', ok: true, via: 'alpha/widget' }],
    });

    const savedEnv = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_ENV';
    try {
      const seen: Record<string, string | null> = {};
      await loadMarket({ refresh: true, fetchImpl: authSpy(seen) } as never);
      expect(seen['alpha/widget']).toBe('Bearer github_pat_SRC');
      expect(seen['official/widget']).toBe('Bearer ghp_ENV');
      // EVERY read of a scanned repo carries its own token - the tag list used to
      // fall through to the env tier, which is exactly the leak this pins.
      expect(Object.keys(seen).filter((key) => key.includes('#MISMATCH'))).toEqual([]);
    } finally {
      if (savedEnv === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = savedEnv;
      delete process.env.OCR_PLUGIN_REGISTRY;
    }
  });

  it('sends NO credential for a source that carries no token', async () => {
    // A public source is ANONYMOUS - never "inherit GITHUB_TOKEN", or the scan's
    // reach would depend on ambient configuration the operator cannot see.
    writeMarketSettings({ egress: 'direct', sources: [{ target: 'public/widget' }] });
    writeSourceIndex({
      source: 'env',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: 'public/widget', id: 'p', ok: true, via: 'public/widget' }],
    });
    const savedEnv = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_ENV';
    try {
      const seen: Record<string, string | null> = {};
      await loadMarket({ refresh: true, fetchImpl: authSpy(seen) } as never);
      // Not one request for that repository carries the env token.
      const publicKeys = Object.keys(seen).filter((key) => key.startsWith('public/'));
      expect(publicKeys).toContain('public/widget');
      for (const key of publicKeys) expect(seen[key] ?? null).toBeNull();
    } finally {
      if (savedEnv === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = savedEnv;
    }
  });
});

/**
 * The CONCRETE credential a `code` row's `git clone` must present.
 *
 * The reads above prove the API half of ADR-0037 §8. The clone is a separate
 * child process, so it resolves the same THREE scope answers into something a
 * child can use — and the one case that must NOT resolve is a token-less source
 * inheriting the env token, which is the leak the read-side test above pins.
 */
describe('the clone credential a `code` row resolves', () => {
  it('uses the source token for a scanned row, the env token for a registry row', () => {
    writeMarketSettings({ egress: 'direct', sources: [{ target: 'alpha/widget', token: 'github_pat_SRC' }] });
    const savedEnv = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_ENV';
    try {
      expect(rowAuthToken('alpha/widget')).toBe('github_pat_SRC');
      // A registry entry has no source of its own, so the env tier is its scope.
      expect(rowAuthToken('official/widget')).toBe('ghp_ENV');
    } finally {
      if (savedEnv === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = savedEnv;
    }
  });

  it('resolves a token-less source to NOTHING, not to the env token', () => {
    writeMarketSettings({ egress: 'direct', sources: [{ target: 'public/widget' }] });
    const savedEnv = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_ENV';
    try {
      expect(rowAuthToken('public/widget')).toBeUndefined();
    } finally {
      if (savedEnv === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = savedEnv;
    }
  });
});