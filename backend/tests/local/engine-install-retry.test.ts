/**
 * The release lookup gates the whole install, so a transient socket failure
 * must be retried — while the vendor's own status answer must not be. These
 * disagreed in practice: the lookup dialled a repository name the archive URL
 * never used, and every install died with a 404 before a byte moved.
 */
import '../helpers/sandbox-home.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { registerEngine, unregisterEngine } from '../../src/local/engines.js';
import { installEngine } from '../../src/local/install.js';

const ENGINE_ID = 'retry-engine';

afterEach(() => {
  unregisterEngine(ENGINE_ID);
});

/** An engine whose release read the test scripts; `matchAssets` returns null so
 *  the install stops right after the resolve stage (no download, no unpack). */
function registerScriptedEngine(resolveRelease: () => Promise<{ tag: string; assets: string[] }>): { calls: () => number } {
  let calls = 0;
  registerEngine({
    id: ENGINE_ID,
    name: 'Retry Engine',
    repo: 'example/retry-engine',
    description: 'test double',
    binaryNames: ['retry-server'],
    targets: () => [{ id: 'cpu', backend: 'cpu', label: 'CPU', requires: [], approxBytes: 0 }],
    matchAssets: () => null,
    resolveRelease: async () => {
      calls += 1;
      return resolveRelease();
    },
  });
  return { calls: () => calls };
}

describe('engine install release lookup', () => {
  test('a thrown socket reset is retried instead of failing the click', async () => {
    let attempts = 0;
    const script = registerScriptedEngine(async () => {
      attempts += 1;
      // The measured shape on a flaky route: THREE resets in a burst, then an
      // answer. Two attempts would have failed a click that was about to work.
      if (attempts < 4) throw new TypeError('The socket connection was closed unexpectedly');
      return { tag: 'v1.0.0', assets: ['retry-engine-v1.0.0.tar.gz'] };
    });
    const result = await installEngine({ engineId: ENGINE_ID, target: 'cpu' });
    expect(script.calls()).toBe(4);
    // The lookup succeeded, so the install moved on and refused the MISSING
    // ASSET — proof the reset never reached the operator as the failure.
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('asset-missing');
  }, 30_000);

  test("the caller's cancel stops the retry backoff instead of waiting it out", async () => {
    const controller = new AbortController();
    const script = registerScriptedEngine(async () => {
      throw new TypeError('The socket connection was closed unexpectedly');
    });
    const started = Date.now();
    const install = installEngine({ engineId: ENGINE_ID, target: 'cpu', signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    const result = await install;
    // One attempt, then the abort: the first backoff alone is 600ms, so a
    // cancel that rode it out would show up here.
    expect(script.calls()).toBe(1);
    expect(Date.now() - started).toBeLessThan(600);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('download-aborted');
  }, 30_000);

  test("the vendor's own HTTP answer is not retried", async () => {
    const script = registerScriptedEngine(async () => {
      throw new Error('Basalt release lookup failed (HTTP 404)');
    });
    const result = await installEngine({ engineId: ENGINE_ID, target: 'cpu' });
    expect(script.calls()).toBe(1);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('release-lookup-failed');
    expect(result.error).toContain('HTTP 404');
  });
});
