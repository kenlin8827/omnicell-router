import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensurePluginClientAdapters, setupClient } from '../../src/cli/clients/index.js';
import { registerPluginClientAdapter } from '../../src/cli/clients/plugin-adapters.js';
import type { ClientAdapter } from '../../src/cli/clients/base.js';

/**
 * Hook exclusivity (`ClientAdapter.exclusiveWith`, ADR-0027) through the real
 * `setupClient`: the declared sibling is torn down only AFTER the new hook is
 * written, a refused setup leaves the previous mode intact, a failed sibling
 * teardown rolls the new hook back, and a successful switch reports
 * `exclusive_teardown` so the operator knows the other mode was removed.
 *
 * Uses two packaged-hook stand-ins so no real client config is touched.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-client-exclusive-'));
process.env.OCR_HOME = path.join(sandbox, 'home');
fs.mkdirSync(process.env.OCR_HOME, { recursive: true });

interface FakeState {
  hooked: boolean;
  failSetup: boolean;
  failTeardown: boolean;
  calls: Array<'setup' | 'teardown'>;
}

const states = new Map<string, FakeState>();
let order: string[] = [];

const stateOf = (name: string): FakeState => {
  let s = states.get(name);
  if (!s) {
    s = { hooked: false, failSetup: false, failTeardown: false, calls: [] };
    states.set(name, s);
  }
  return s;
};

const fake = (name: string, displayName: string, exclusiveWith?: readonly string[]): ClientAdapter =>
  ({
    name,
    displayName,
    hookKind: 'service-env',
    ...(exclusiveWith ? { exclusiveWith } : {}),
    getConfigPath: () => path.join(sandbox, 'none'),
    getStatus: async () => {
      const s = stateOf(name);
      return {
        name,
        displayName,
        configPath: path.join(sandbox, 'none'),
        exists: true,
        hooked: s.hooked,
        backupExists: false,
        details: '',
        modelSlots: [],
      };
    },
    setup: async () => {
      const s = stateOf(name);
      s.calls.push('setup');
      order.push(`${name}.setup`);
      if (s.failSetup) return { success: false, message: `${name} setup refused` };
      s.hooked = true;
      return { success: true, message: `${name} hooked` };
    },
    teardown: async () => {
      const s = stateOf(name);
      s.calls.push('teardown');
      order.push(`${name}.teardown`);
      if (s.failTeardown) return { success: false, message: `${name} teardown refused` };
      s.hooked = false;
      return { success: true, message: `${name} unhooked` };
    },
  }) as unknown as ClientAdapter;

beforeAll(async () => {
  await ensurePluginClientAdapters();
  registerPluginClientAdapter('exclusive-test', fake('excl-a', 'Fake A', ['excl-b']));
  registerPluginClientAdapter('exclusive-test', fake('excl-b', 'Fake B'));
});

afterAll(() => {
  try {
    fs.rmSync(sandbox, { recursive: true, force: true });
  } catch {
    /* leave it to the OS temp cleaner */
  }
});

beforeEach(() => {
  states.clear();
  order = [];
});

describe('hook exclusivity through setupClient', () => {
  it('switches modes: the new hook is written first, then the hooked sibling is torn down', async () => {
    stateOf('excl-b').hooked = true;
    const res = await setupClient('excl-a');
    expect(res.success).toBe(true);
    expect(stateOf('excl-a').hooked).toBe(true);
    expect(stateOf('excl-b').hooked).toBe(false);
    expect(order).toEqual(['excl-a.setup', 'excl-b.teardown']);
    expect(res.warnings).toContainEqual({ code: 'exclusive_teardown', params: { client: 'Fake B' } });
  });

  it('one-sided declaration covers the reverse direction too', async () => {
    stateOf('excl-a').hooked = true;
    const res = await setupClient('excl-b');
    expect(res.success).toBe(true);
    expect(stateOf('excl-b').hooked).toBe(true);
    expect(stateOf('excl-a').hooked).toBe(false);
    expect(order).toEqual(['excl-b.setup', 'excl-a.teardown']);
    expect(res.warnings).toContainEqual({ code: 'exclusive_teardown', params: { client: 'Fake A' } });
  });

  it('a refused setup leaves the previous mode hooked and untouched', async () => {
    stateOf('excl-b').hooked = true;
    stateOf('excl-a').failSetup = true;
    const res = await setupClient('excl-a');
    expect(res.success).toBe(false);
    expect(stateOf('excl-a').hooked).toBe(false);
    expect(stateOf('excl-b').hooked).toBe(true);
    expect(stateOf('excl-b').calls).toEqual([]);
  });

  it('a failed sibling teardown rolls the new hook back and fails the action', async () => {
    stateOf('excl-b').hooked = true;
    stateOf('excl-b').failTeardown = true;
    const res = await setupClient('excl-a');
    expect(res.success).toBe(false);
    expect(res.message).toContain('Fake B');
    expect(res.message).toContain('rolled back');
    expect(stateOf('excl-a').hooked).toBe(false);
    expect(stateOf('excl-b').hooked).toBe(true);
    expect(order).toEqual(['excl-a.setup', 'excl-b.teardown', 'excl-a.teardown']);
  });

  it('keeps an already-hooked new mode when the sibling teardown fails', async () => {
    stateOf('excl-a').hooked = true;
    stateOf('excl-b').hooked = true;
    stateOf('excl-b').failTeardown = true;
    const res = await setupClient('excl-a');
    expect(res.success).toBe(false);
    expect(res.message).toContain('both hooks remain enabled');
    expect(stateOf('excl-a').hooked).toBe(true);
    expect(stateOf('excl-b').hooked).toBe(true);
  });
});
