import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeClientVersionState } from '../../src/cli/clients/base.js';
import {
  createClientUpdateChecker,
  updateSourceUrl,
} from '../../src/cli/clients/update-check.js';
import { probePathDirs, runCommand } from '../../src/utils/run-command.js';

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });


describe('runCommand not-found detection', () => {
  it('separates "no such command" from "it ran and failed"', async () => {
    const missing = await runCommand('ocr-definitely-not-a-real-command', ['--version'], 5000);
    expect(missing.ok).toBe(false);
    expect(missing.notFound).toBe(true);

    const failing = await runCommand(process.execPath, ['-e', 'process.exit(3)'], 5000);
    expect(failing.ok).toBe(false);
    expect(failing.notFound).toBe(false);
    expect(failing.code).toBe(3);
  });
});

describe('installed-version probe is tri-state', () => {
  it('reads a version out of a prose banner', async () => {
    const probe = await probeClientVersionState([
      process.execPath,
      '-e',
      "console.log('kimi version 2.4.1')",
    ]);
    expect(probe).toEqual({ state: 'ok', version: '2.4.1' });
  });

  it('reports missing only when there is no such command', async () => {
    const probe = await probeClientVersionState(['ocr-definitely-not-a-real-command', '--version']);
    expect(probe).toEqual({ state: 'missing', version: null });
  });

  it('reports unknown when the command exists but says nothing usable', async () => {
    const exitNonZero = await probeClientVersionState([process.execPath, '-e', 'process.exit(1)']);
    expect(exitNonZero).toEqual({ state: 'unknown', version: null });

    const noVersionToken = await probeClientVersionState([
      process.execPath,
      '-e',
      "console.log('ready')",
    ]);
    expect(noVersionToken).toEqual({ state: 'unknown', version: null });
  });
});

describe('client update checker', () => {
  it('builds the link from the DECLARED source, never from a payload', () => {
    expect(updateSourceUrl({ kind: 'npm', package: '@openai/codex' })).toBe(
      'https://www.npmjs.com/package/@openai/codex'
    );
    expect(updateSourceUrl({ kind: 'github', repo: 'owner/repo' })).toBe(
      'https://github.com/owner/repo/releases/latest'
    );
    expect(
      updateSourceUrl({
        kind: 'endpoint',
        url: 'https://x.ai/cli/stable',
        page: 'https://x.ai/cli',
      })
    ).toBe('https://x.ai/cli');
  });

  it('reads a bare version line from a text endpoint (installer-probe shape)', async () => {
    let accept: string | null = null;
    const checker = createClientUpdateChecker({
      fetchImpl: async (_url, init) => {
        accept = new Headers(init?.headers).get('accept');
        return new Response('\r\n 1.0.104 \r\n', { status: 200 });
      },
    });
    const out = await checker.checkNow([
      {
        client: 'grok',
        source: { kind: 'endpoint', url: 'https://x.ai/cli/stable', page: 'https://x.ai/cli' },
        installed: '1.0.77',
        priority: 0,
      },
    ]);
    expect(accept).toBe('text/plain');
    expect(out.grok.latest).toBe('1.0.104');
    expect(out.grok.available).toBe(true);
    expect(out.grok.url).toBe('https://x.ai/cli');
  });

  it('walks a dotted pick through a JSON endpoint (download-API shape)', async () => {
    const checker = createClientUpdateChecker({
      fetchImpl: async () =>
        jsonResponse({
          downloadUrl: 'https://example.invalid/CursorUserSetup-x64-3.33.23.exe',
          download: { version: 'v3.33.23' },
        }),
    });
    const out = await checker.checkNow([
      {
        client: 'cursor-proxy',
        source: {
          kind: 'endpoint',
          url: 'https://cursor.com/api/download?platform=win32-x64-user&releaseTrack=stable',
          pick: 'download.version',
          page: 'https://cursor.com/downloads',
        },
        installed: '3.33.17',
        priority: 0,
      },
    ]);
    expect(out['cursor-proxy'].latest).toBe('3.33.23');
    expect(out['cursor-proxy'].available).toBe(true);
    expect(out['cursor-proxy'].url).toBe('https://cursor.com/downloads');
  });

  it('never turns an HTML page into a version', async () => {
    const checker = createClientUpdateChecker({
      fetchImpl: async () => new Response('<!DOCTYPE html><title>blocked</title>', { status: 200 }),
    });
    const out = await checker.checkNow([
      {
        client: 'grok',
        source: { kind: 'endpoint', url: 'https://x.ai/cli/stable', page: 'https://x.ai/cli' },
        installed: '1.0.77',
        priority: 0,
      },
    ]);
    expect(out.grok.latest).toBeNull();
    expect(out.grok.available).toBe(false);
    expect(out.grok.error).toContain('payload carries no version');
  });

  it('refuses an endpoint declaration that is not a plain HTTPS URL', async () => {
    let calls = 0;
    const checker = createClientUpdateChecker({
      fetchImpl: async () => {
        calls += 1;
        return new Response('1.0.0', { status: 200 });
      },
    });
    const out = await checker.checkNow([
      {
        client: 'plain-http',
        source: {
          kind: 'endpoint',
          url: 'http://example.com/stable',
          page: 'https://example.com',
        },
        installed: '1.0.0',
        priority: 0,
      },
      {
        client: 'with-credentials',
        source: {
          kind: 'endpoint',
          url: 'https://user:pass@example.com/stable',
          page: 'https://example.com',
        },
        installed: '1.0.0',
        priority: 0,
      },
      {
        client: 'prototype-pick',
        source: {
          kind: 'endpoint',
          url: 'https://example.com/api',
          pick: '__proto__.version',
          page: 'https://example.com',
        },
        installed: '1.0.0',
        priority: 0,
      },
    ]);
    expect(calls).toBe(0);
    expect(out['plain-http'].error).toContain('must be https');
    expect(out['with-credentials'].error).toContain('must not carry credentials');
    expect(out['prototype-pick'].error).toContain('invalid endpoint pick');
    expect(out['plain-http'].latest).toBeNull();
  });

  it('answers from cache only — a roster read never dials a registry', async () => {
    const { promise, resolve: resolveFetch } = Promise.withResolvers<Response>();
    const checker = createClientUpdateChecker({
      now: () => 1_000_000,
      fetchImpl: () => promise,
    });
    const request = {
      client: 'codex',
      source: { kind: 'npm', package: '@openai/codex' },
      installed: '0.166.0',
      priority: 0,
    };

    // Before any manual check the roster read simply reports "not checked yet".
    expect(checker.snapshot(request)).toMatchObject({ latest: null, available: false, checking: false });

    const pending = checker.checkNow([request]);
    resolveFetch(jsonResponse({ version: '0.174.0' }));
    const out = await pending;
    expect(out.codex).toMatchObject({ latest: '0.174.0', available: true, checking: false });

    // The settled answer stays visible on later roster reads without dialing.
    expect(checker.snapshot(request)).toMatchObject({ latest: '0.174.0', available: true, checking: false });
  });

  it('never invents an update when the installed version is unknown', async () => {
    const checker = createClientUpdateChecker({
      fetchImpl: async () => jsonResponse({ version: '9.9.9' }),
    });
    const out = await checker.checkNow([
      { client: 'pi', source: { kind: 'npm', package: 'pi' }, installed: null, priority: 1 },
    ]);
    expect(out.pi.latest).toBe('9.9.9');
    expect(out.pi.available).toBe(false);
  });

  it('checks a hooked client before the rest', async () => {
    const order: string[] = [];
    const checker = createClientUpdateChecker({
      fetchImpl: async (url) => {
        order.push(url);
        return jsonResponse({ version: '1.0.0' });
      },
    });
    await checker.checkNow([
      { client: 'plain', source: { kind: 'npm', package: 'plain' }, installed: '1.0.0', priority: 2 },
      { client: 'hooked', source: { kind: 'npm', package: 'hooked' }, installed: '1.0.0', priority: 0 },
    ]);
    expect(order[0]).toContain('/hooked/latest');
  });

  it('the manual check is the only trigger — reads never dial, even past a TTL window', async () => {
    let calls = 0;
    let now = 5_000_000;
    const checker = createClientUpdateChecker({
      now: () => now,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ version: '2.0.0' });
      },
    });
    const request = {
      client: 'opencode',
      source: { kind: 'npm', package: '@opencode/cli' },
      installed: '2.4.3',
      priority: 1,
    };

    // Repeated reads — and reads days past the former refresh window — dial nothing.
    checker.snapshot(request);
    checker.snapshot(request);
    now += 24 * 60 * 60 * 1000;
    expect(calls).toBe(0);
    expect(checker.snapshot(request).latest).toBeNull();

    // The button dials once and the answer stays visible on later reads.
    const out = await checker.checkNow([request]);
    expect(calls).toBe(1);
    expect(out.opencode.latest).toBe('2.0.0');
    now += 24 * 60 * 60 * 1000;
    expect(calls).toBe(1);
    expect(checker.snapshot(request).latest).toBe('2.0.0');
  });

  it('refuses a declaration that is not a plain package or owner/repo', async () => {
    let calls = 0;
    const checker = createClientUpdateChecker({
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ version: '1.0.0' });
      },
    });
    const out = await checker.checkNow([
      {
        client: 'evil',
        source: { kind: 'npm', package: '../../etc/passwd' },
        installed: '1.0.0',
        priority: 0,
      },
    ]);
    expect(calls).toBe(0);
    expect(out.evil.error).toContain('invalid npm package name');
    expect(out.evil.latest).toBeNull();
  });
});

describe('version-probe PATH augmentation', () => {
  it('finds a CLI that lives only in a probePathDirs dir', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-probe-path-'));
    const name = 'ocr-probe-path-fixture';
    const script = path.join(dir, process.platform === 'win32' ? `${name}.cmd` : name);
    fs.writeFileSync(
      script,
      process.platform === 'win32' ? '@echo off\r\necho 9.9.9\r\n' : '#!/bin/sh\necho 9.9.9\n'
    );
    if (process.platform !== 'win32') fs.chmodSync(script, 0o755);

    // Off the probe PATH: the tri-state's `missing`, never a false "unknown".
    const without = await runCommand(name, [], 5000);
    expect(without.ok).toBe(false);
    expect(without.notFound).toBe(true);

    const withDir = await runCommand(name, [], 5000, { pathDirs: [dir] });
    expect(withDir.ok).toBe(true);
    expect(withDir.stdout).toContain('9.9.9');
  });

  it('probePathDirs returns only dirs that exist, none on Windows', () => {
    const dirs = probePathDirs();
    if (process.platform === 'win32') {
      expect(dirs).toEqual([]);
    } else {
      for (const dir of dirs) expect(fs.existsSync(dir)).toBe(true);
    }
  });
});
