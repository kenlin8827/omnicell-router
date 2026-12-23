import { beforeAll, afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import { currentYaml } from '../helpers/current-config.js';

/**
 * The create-form protocol probe as an ADMIN ROUTE, not just a catalog helper.
 *
 * Two things have to hold that the primitive cannot enforce on its own:
 *  - the destination goes through `assertAllowedUpstream`, so a console caller cannot
 *    turn the gateway into a port-scanner for cloud metadata or its own listener;
 *  - the route stays READ-only — it must never create or patch a provider def, because
 *    the form calls it on every URL the operator finishes typing.
 *
 * Every upstream is a loopback mock; the route runs in-process via `app.inject`.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-protocol-detect-route-'));
process.env.OCR_HOME = path.join(sandbox, 'home');
process.env.OCR_ENV = 'default';
const envDir = path.join(process.env.OCR_HOME, 'envs', 'default');
fs.mkdirSync(envDir, { recursive: true });
fs.writeFileSync(path.join(envDir, 'config.yaml'), currentYaml('schemaVersion: 3\nclient:\n  host: 127.0.0.1\n'));
fs.writeFileSync(path.join(envDir, 'env.json'), JSON.stringify({ name: 'default', type: 'regular', schemaVersion: 1 }));

const config = loadConfig();
config.host = '127.0.0.1';
config.webAuth = { enabled: false };
config.adminKey = undefined;
const { app } = createServer(config, true);

let chatUpstream: ReturnType<typeof Bun.serve>;
let baseURL = '';
let seen: string[] = [];

beforeAll(async () => {
  chatUpstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (req) => {
      const u = new URL(req.url);
      seen.push(`${req.method} ${u.pathname}`);
      if (u.pathname !== '/v1/chat/completions') return new Response('nope', { status: 404 });
      if (req.headers.get('authorization') !== 'Bearer sk-route') {
        return Response.json({ error: { message: 'bad key', type: 'authentication_error', code: 'invalid_api_key' } }, { status: 401 });
      }
      // The probe body carries no `messages` on purpose: a real handler refuses it, and
      // the refusal in this family's envelope is what marks the mount as live.
      return Response.json({ error: { message: "Missing required parameter: 'messages'.", type: 'invalid_request_error' } }, { status: 400 });
    },
  });
  baseURL = `http://127.0.0.1:${chatUpstream.port}/v1`;
  await app.ready();
});

afterAll(async () => {
  chatUpstream?.stop(true);
  await app.close();
  // A background writer (ledgers keep their sqlite handles) can still hold the
  // sandbox open; the OS temp dir is the fallback owner, never a test failure.
  try {
    fs.rmSync(sandbox, { recursive: true, force: true });
  } catch {
    /* leave it to the OS temp cleaner */
  }
});

const post = (payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/admin/opencode/protocol-detect', payload });

describe('protocol-detect route', () => {
  it('answers with one verdict per core protocol', async () => {
    seen = [];
    const res = await post({ baseURL, apiKey: 'sk-route' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    // Keys are canonical protocol ids (ADR-0033): no short `chat` / `anthropic` spelling,
    // and no second `detected` array to drift from this one map.
    expect(body.protocols).toEqual({
      'openai-chat': 'present',
      'anthropic-messages': 'absent',
      'google-gemini': 'absent',
      'openai-responses': 'absent',
      systemone: 'absent',
    });
    expect(body.detected).toBeUndefined();
    // One request per mount: a probe knocks on five endpoints, it does not sweep a catalog.
    expect(seen.length).toBe(5);
    expect(seen.filter((s) => s.startsWith('POST ')).length).toBe(5);
  });

  it('refuses a destination the upstream guard forbids, without dialing it', async () => {
    const res = await post({ baseURL: 'http://169.254.169.254/latest', apiKey: 'x' });
    expect(res.statusCode).toBe(400);
    expect(res.json().reasonCode).toBe('metadata_target_refused');
  });

  it('rejects a missing URL and a non-http scheme', async () => {
    expect((await post({})).json().reasonCode).toBe('no_base_url');
    const scheme = await post({ baseURL: 'ftp://127.0.0.1:21/v1' });
    expect(scheme.statusCode).toBe(400);
    expect(scheme.json().reasonCode).toBe('invalid_upstream_scheme');
  });

  it('writes nothing to the provider def store', async () => {
    const { getProviderNodeById } = await import('../../src/opencode/user-config.js');
    const before = getProviderNodeById('detect-probe-target');
    await post({ baseURL, apiKey: 'sk-route', providerId: 'detect-probe-target' });
    expect(getProviderNodeById('detect-probe-target')).toBe(before);
    const providersFile = path.join(envDir, 'providers.json');
    expect(fs.existsSync(providersFile)).toBe(false);
  });
});
