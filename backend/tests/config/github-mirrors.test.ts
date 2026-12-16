import '../helpers/sandbox-home.js';
import { describe, it, expect, beforeEach, vi } from 'bun:test';
import {
  expandGitHubMirror,
  configureGitHubMirrors,
  classifyGitHubUrl,
  githubCloneSourcesFor,
  githubFetch,
  githubSourcesFor,
  noteGitHubSourceFailure,
  noteGitHubSourceSuccess,
  parseGitHubMirrors,
  gitEnvFor,
  resetGitHubSourcesForTests,
  setGitHubMirrorTimeoutForTests,
} from '../../src/utils/github.js';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import { GITHUB_MIRRORS_MAX } from '../../src/config/defaults.js';

/**
 * Anonymous GitHub mirrors (ADR-0048): parsing is the write gate, the wrapper is the
 * read path. The two failure modes this locks shut are silent — a `http://` mirror
 * sending a public read in clear text, and a credential leaking to a mirror — so the
 * wrapper asserts BOTH that auth bypasses the list and that a rate-limited mirror is
 * skipped on the next call in the window.
 */

const API = 'https://api.github.com/repos/o/r/releases/latest';

beforeEach(() => {
  resetGitHubSourcesForTests();
  configureGitHubMirrors([]);
});

describe('classifyGitHubUrl — repository archives', () => {
  it('makes a source archive mirror-eligible like a release asset', () => {
    const archive = 'https://github.com/o/r/archive/refs/tags/v1.zip';
    expect(classifyGitHubUrl(archive)).toBe('archive');
    expect(classifyGitHubUrl('https://github.com/o/r/archive/main.tar.gz')).toBe('archive');
    expect(classifyGitHubUrl('https://github.com/o/r/archive')).toBeUndefined();
    configureGitHubMirrors(['https://gh-proxy.com/']);
    expect(githubSourcesFor(archive, 'direct')).toEqual([
      `https://gh-proxy.com/${archive}`,
      archive,
    ]);
  });
});

describe('parseGitHubMirrors', () => {
  it('normalizes prefixes, keeps {url} templates and drops the origin itself', () => {
    const parsed = parseGitHubMirrors([
      'https://gh-proxy.com',
      'https://mirror.example/{url}',
      'https://github.com/',
    ]);
    expect(parsed.mirrors).toEqual(['https://gh-proxy.com/', 'https://mirror.example/{url}']);
    expect(parsed.rejected).toEqual([]);
  });

  it('rejects plain HTTP, credentials, query strings and repeated placeholders', () => {
    const parsed = parseGitHubMirrors([
      'http://gh-proxy.com/',
      'https://user:pass@gh-proxy.com/',
      'https://gh-proxy.com/?token=x',
      'https://mirror.example/{url}/{url}',
    ]);
    expect(parsed.mirrors).toEqual([]);
    expect(parsed.rejected).toHaveLength(4);
  });

  it('caps the list and reports the overflow instead of silently dropping it', () => {
    const raw = Array.from({ length: GITHUB_MIRRORS_MAX + 2 }, (_, i) => `https://m${i}.example/`);
    const parsed = parseGitHubMirrors(raw);
    expect(parsed.mirrors).toHaveLength(GITHUB_MIRRORS_MAX);
    expect(parsed.rejected).toHaveLength(2);
  });

  it('expands a prefix and a template without double slashes', () => {
    expect(expandGitHubMirror('https://gh-proxy.com/', API)).toBe(`https://gh-proxy.com/${API}`);
    expect(expandGitHubMirror('https://m.example/{url}', API)).toBe(`https://m.example/${API}`);
    expect(expandGitHubMirror('https://m.example', API)).toBe(`https://m.example/${API}`);
  });
});

describe('saveConfig — github.mirrors', () => {
  it('refuses an invalid entry and persists the normalized valid list', () => {
    expect(saveConfig({ github: { mirrors: ['http://plain.example/'] } }).success).toBe(false);
    expect(saveConfig({ github: { mirrors: ['https://gh-proxy.com', 'https://m.example/{url}'] } }).success).toBe(true);
    expect(loadConfig().github?.mirrors).toEqual(['https://gh-proxy.com/', 'https://m.example/{url}']);
  });
});

describe('gitEnvFor — mirror rewrite', () => {
  it('rewrites the origin to the mirror with the full URL appended', () => {
    const env = gitEnvFor({ mirror: 'https://gh-proxy.com/' });
    expect(env.GIT_CONFIG_KEY_0).toBe('url.https://gh-proxy.com/https://github.com/.insteadOf');
    expect(env.GIT_CONFIG_VALUE_0).toBe('https://github.com/');
  });

  it('never combines a token with a mirror', () => {
    const env = gitEnvFor({ authorization: 'Authorization: Basic x', mirror: 'https://gh-proxy.com/' });
    expect(env.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader');
    expect(Object.values(env).some((value) => String(value).includes('gh-proxy.com'))).toBe(false);
  });
});

describe('githubFetch', () => {
  it('mirrors the release-page fallback as its own shape', async () => {
    configureGitHubMirrors(['https://gh-proxy.com/']);
    const page = 'https://github.com/o/r/releases/latest';
    expect(classifyGitHubUrl(page)).toBe('page');
    expect(classifyGitHubUrl('https://github.com/o/r/releases/download/v1/a.zip')).toBe('asset');
    const calls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      calls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      return new Response('<a href="/o/r/releases/tag/v1">v1</a>', { status: 200 });
    }) as unknown as typeof fetch;

    const response = await githubFetch(fake, 'direct')(page, { redirect: 'manual' });
    expect(response.status).toBe(200);
    expect(calls).toEqual([`https://gh-proxy.com/${page}`]);
  });
  it('keeps a Request-scoped abort on the mirror attempt', async () => {
    configureGitHubMirrors(['https://gh-proxy.com/']);
    const controller = new AbortController();
    const request = new Request(API, { signal: controller.signal });
    controller.abort();
    let seen: AbortSignal | undefined;
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      seen = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      throw new DOMException('aborted', 'AbortError');
    }) as unknown as typeof fetch;

    await expect(githubFetch(fake, 'direct')(request)).rejects.toThrow();
    expect(seen?.aborted).toBe(true);
  });

  it('falls over to the origin and skips the rate-limited mirror on the next call', async () => {
    configureGitHubMirrors(['https://gh-proxy.com/']);
    const calls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url.startsWith('https://gh-proxy.com/')) return new Response('blocked', { status: 403 });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const transport = githubFetch(fake, 'direct');
    expect((await transport(API)).status).toBe(200);
    expect(calls).toEqual([`https://gh-proxy.com/${API}`, API]);

    calls.length = 0;
    expect((await transport(API)).status).toBe(200);
    expect(calls).toEqual([API]);
  });

  it('falls back to the origin when the mirror transport fails', async () => {
    configureGitHubMirrors(['https://gh-proxy.com/']);
    const calls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url.startsWith('https://gh-proxy.com/')) throw new TypeError('connect ECONNREFUSED');
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const transport = githubFetch(fake, 'direct');
    expect((await transport(API)).status).toBe(200);
    expect(calls).toEqual([`https://gh-proxy.com/${API}`, API]);
  });

  it('never sends an authenticated request through a mirror', async () => {
    configureGitHubMirrors(['https://gh-proxy.com/']);
    const calls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      calls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    await githubFetch(fake, 'direct')(API, { headers: { Authorization: 'Bearer secret' } });
    expect(calls).toEqual([API]);
  });

  it('leaves an ineligible URL on the original transport', async () => {
    configureGitHubMirrors(['https://gh-proxy.com/']);
    const calls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      calls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    await githubFetch(fake, 'direct')('https://example.com/repos/o/r');
    expect(calls).toEqual(['https://example.com/repos/o/r']);
  });

  it('never mirrors a URL carrying credentials', async () => {
    configureGitHubMirrors(['https://gh-proxy.com/']);
    const calls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      calls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const url = 'https://token@github.com/o/r.git';
    await githubFetch(fake, 'direct')(url);
    expect(calls).toEqual([url]);
  });

  it('falls through a mirror 404 without demoting it', async () => {
    configureGitHubMirrors(['https://gh-proxy.com/']);
    const calls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      return new Response(url.startsWith('https://gh-proxy.com/') ? 'missing' : '{}', {
        status: url.startsWith('https://gh-proxy.com/') ? 404 : 200,
      });
    }) as unknown as typeof fetch;

    const transport = githubFetch(fake, 'direct');
    expect((await transport(API)).status).toBe(200);
    expect(calls).toEqual([`https://gh-proxy.com/${API}`, API]);

    calls.length = 0;
    expect((await transport(API)).status).toBe(200);
    expect(calls).toEqual([`https://gh-proxy.com/${API}`, API]);
  });

  it('orders and demotes a mirror across different URLs', () => {
    configureGitHubMirrors(['https://slow.example/', 'https://fast.example/']);
    const other = 'https://api.github.com/repos/o/r/tags';
    noteGitHubSourceSuccess('direct', 'api', 'https://fast.example/', 20);
    noteGitHubSourceSuccess('direct', 'api', 'https://slow.example/', 900);
    expect(githubSourcesFor(API, 'direct')).toEqual([
      'https://fast.example/' + API,
      'https://slow.example/' + API,
      API,
    ]);
    expect(githubSourcesFor(other, 'direct')).toEqual([
      'https://fast.example/' + other,
      'https://slow.example/' + other,
      other,
    ]);

    noteGitHubSourceFailure('direct', 'api', 'https://fast.example/', 'transport');
    expect(githubSourcesFor(other, 'direct')).toEqual([
      'https://slow.example/' + other,
      other,
    ]);
  });
});

describe('githubFetch — content and media fallback', () => {
  it('explores every configured mirror before the origin when no sample exists', async () => {
    configureGitHubMirrors(['https://first.example/', 'https://second.example/']);
    const calls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url.startsWith('https://first.example/')) return new Response('down', { status: 500 });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    expect((await githubFetch(fake, 'direct')(API)).status).toBe(200);
    expect(calls).toEqual([`https://first.example/${API}`, `https://second.example/${API}`]);
  });

  it('demotes a mirror that answers an API read with HTML and retries the origin', async () => {
    configureGitHubMirrors(['https://gh-proxy.com/']);
    const calls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      return url.startsWith('https://gh-proxy.com/')
        ? new Response('<html>not the API</html>', { status: 200, headers: { 'content-type': 'text/html' } })
        : new Response('{"tag_name":"v1"}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const response = await githubFetch(fake, 'direct')(API);
    expect(await response.text()).toContain('"v1"');
    expect(calls).toEqual([`https://gh-proxy.com/${API}`, API]);
    expect(githubSourcesFor(API, 'direct')).toEqual([API]);
  });

  it('falls back to the origin when a mirror page is HTML that the parser rejects', async () => {
    const page = 'https://github.com/o/r/releases/latest';
    configureGitHubMirrors(['https://gh-proxy.com/']);
    const calls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url.startsWith('https://gh-proxy.com/')) {
        return new Response('<html>challenge</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      }
      return new Response('', { status: 302, headers: { location: 'https://github.com/o/r/releases/tag/v1' } });
    }) as unknown as typeof fetch;

    const tag = await githubFetch(fake, 'direct').read(page, { redirect: 'manual' }, async (response) => {
      const location = response.headers.get('location');
      return location ? location.split('/').pop() ?? null : null;
    });
    expect(tag).toBe('v1');
    expect(calls).toEqual([`https://gh-proxy.com/${page}`, page]);
    expect(githubSourcesFor(page, 'direct')).toEqual([page]);
  });

  it('bounds only the mirror response headers, not the time to read the body', async () => {
    vi.useFakeTimers();
    try {
      setGitHubMirrorTimeoutForTests(20);
      configureGitHubMirrors(['https://slow-body.example/']);
      const fake = (async (_input: string | URL | Request, init?: RequestInit) => {
        const signal = init?.signal;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            const timer = setTimeout(() => {
              controller.enqueue(new TextEncoder().encode('late'));
              controller.close();
            }, 80);
            signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              controller.error(new DOMException('Aborted', 'AbortError'));
            });
          },
        }), { status: 200 });
      }) as unknown as typeof fetch;

      const response = await githubFetch(fake, 'direct')(API);
      const body = response.text();
      vi.advanceTimersByTime(100);
      expect(await body).toBe('late');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('githubCloneSourcesFor — cold probes', () => {
  it('probes cold mirrors concurrently and returns them in operator order', async () => {
    configureGitHubMirrors(['https://one.example/', 'https://two.example/']);
    let started = 0;
    const fake = (async () => {
      started += 1;
      return new Response('', {
        status: 200,
        headers: { 'content-type': 'application/x-git-upload-pack-advertisement' },
      });
    }) as unknown as typeof fetch;

    const pending = githubCloneSourcesFor('https://github.com/o/r.git', 'direct', fake);
    // Every cold probe must be in flight before the first one is awaited.
    expect(started).toBe(2);
    expect(await pending).toEqual(['https://one.example/', 'https://two.example/']);
  });
});
