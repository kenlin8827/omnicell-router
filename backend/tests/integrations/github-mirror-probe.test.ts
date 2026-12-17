/**
 * GitHub mirror console probe — measurement only (ADR-0048). The probe checks
 * every transport shape the gateway uses (raw, api, archive, git) and validates
 * the body, not just the status code, so a 200 HTML block page or a partially
 * working mirror (raw ok, api 404) fails.
 */
import { describe, expect, test } from 'bun:test';
import { probeGithubMirror } from '../../src/utils/github.js';

const RAW = 'https://raw.githubusercontent.com/octocat/Hello-World/master/README';
const API = 'https://api.github.com/repos/octocat/Hello-World';
const ARCHIVE = 'https://github.com/octocat/Hello-World/archive/refs/heads/master.tar.gz';
const GIT = 'https://github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack';

/** A well-behaved mirror: answers every probe path with the real payload. */
function goodFetch(calls: string[] = []) {
  return (async (url: string) => {
    calls.push(String(url));
    const target = String(url);
    if (target.endsWith(RAW)) {
      return new Response('Hello World!\n', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (target.endsWith(API)) {
      return new Response(JSON.stringify({ full_name: 'octocat/Hello-World' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (target.endsWith(ARCHIVE)) {
      return new Response(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]), { status: 200 });
    }
    if (target.endsWith(GIT)) {
      return new Response('001e# service=git-upload-pack\n0000', { status: 200 });
    }
    return new Response('missing', { status: 404 });
  }) as unknown as typeof fetch;
}

describe('probeGithubMirror', () => {
  test('requires every path (raw, api, archive, git) and reports each check', async () => {
    const calls: string[] = [];
    const result = await probeGithubMirror('https://gh-proxy.com', goodFetch(calls));
    expect(result?.ok).toBe(true);
    expect(result?.code).toBe(200);
    expect(typeof result?.ms).toBe('number');
    expect(result?.checks.map(c => c.kind).sort()).toEqual(['api', 'archive', 'git', 'raw']);
    expect(result?.checks.every(c => c.ok)).toBe(true);
    expect(calls.sort()).toEqual(
      [`https://gh-proxy.com/${RAW}`, `https://gh-proxy.com/${API}`, `https://gh-proxy.com/${ARCHIVE}`, `https://gh-proxy.com/${GIT}`].sort(),
    );
  });

  test('expands a {url} template', async () => {
    const calls: string[] = [];
    const result = await probeGithubMirror('https://mirror.example/{url}', goodFetch(calls));
    expect(result?.ok).toBe(true);
    expect(calls).toContain(`https://mirror.example/${API}`);
  });

  test('fails when one path is broken even though the others work', async () => {
    const good = goodFetch();
    const partial = (async (url: string) => {
      if (String(url).includes('api.github.com')) return new Response('<html>404</html>', { status: 404 });
      return good(url as unknown as RequestInfo, {} as RequestInit);
    }) as unknown as typeof fetch;
    const result = await probeGithubMirror('https://ghproxy.net/', partial);
    expect(result?.ok).toBe(false);
    expect(result?.code).toBe(404);
    expect(result?.error).toBe('api: HTTP 404');
    expect(result?.checks.find(c => c.kind === 'api')?.ok).toBe(false);
    expect(result?.checks.find(c => c.kind === 'raw')?.ok).toBe(true);
  });

  test('treats a 200 HTML block page or wrong body as a failure', async () => {
    const html = (async () =>
      new Response('<html><body>blocked</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })) as unknown as typeof fetch;
    const result = await probeGithubMirror('https://gh-proxy.com/', html);
    expect(result?.ok).toBe(false);
    expect(result?.error).toContain('raw: unexpected content');
    expect(result?.error).toContain('api: unexpected content');
    expect(result?.error).toContain('archive: unexpected content');
  });

  test('reports non-2xx statuses and transport errors', async () => {
    const badStatus = (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch;
    const res503 = await probeGithubMirror('https://gh-proxy.com/', badStatus);
    expect(res503?.ok).toBe(false);
    expect(res503?.code).toBe(503);
    expect(res503?.error).toContain('raw: HTTP 503');
    const throwing = (async () => {
      throw new TypeError('connect ECONNREFUSED');
    }) as unknown as typeof fetch;
    const resErr = await probeGithubMirror('https://gh-proxy.com/', throwing);
    expect(resErr?.ok).toBe(false);
    expect(resErr?.error).toContain('connect ECONNREFUSED');
  });

  test('returns null for invalid entries without fetching', async () => {
    let called = false;
    const fake = (async () => {
      called = true;
      return new Response('Hello World!');
    }) as unknown as typeof fetch;
    expect(await probeGithubMirror('http://gh-proxy.com/', fake)).toBeNull();
    expect(await probeGithubMirror('https://github.com/', fake)).toBeNull();
    expect(await probeGithubMirror(' ', fake)).toBeNull();
    expect(called).toBe(false);
  });
});
