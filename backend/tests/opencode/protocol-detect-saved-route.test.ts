import { beforeAll, afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import { currentYaml } from '../helpers/current-config.js';

/**
 * Protocol detection for a SAVED provider — the def edit dialog's manual trigger.
 *
 * The create-form probe takes both facts from the request body; this one takes
 * neither: the URL is the def's own baseURL and the key is the credential already bound
 * to the provider. Two properties have to hold that only the route can enforce:
 *  - Security S-03: a body baseURL is refused, so a caller cannot aim a STORED key at a
 *    destination of their choosing (the same pairing rule `test` applies);
 *  - a provider with nothing to authenticate with answers `no_key` instead of dialing
 *    unauthenticated — a knock without a key only names the host's family, and the
 *    console must be able to say "no credential" rather than render a guess.
 *
 * Every upstream is a loopback mock; the route runs in-process via `app.inject`.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-protocol-detect-saved-'));
process.env.OCR_HOME = path.join(sandbox, 'home');
process.env.OCR_ENV = 'default';
// The keyless fixture references an env slot that must stay unset.
delete process.env.OCR_DETECT_UNSET;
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
      if (req.headers.get('authorization') !== 'Bearer sk-saved') {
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

const create = (payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/admin/providers', payload });

const detect = (id: string, payload: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: `/api/admin/providers/${id}/protocol-detect`, payload });

describe('saved-provider protocol detection', () => {
  it('probes the saved baseURL with the credential bound to the provider', async () => {
    const created = await create({ id: 'saved-detect', baseURL, apiKey: 'sk-saved' });
    expect(created.statusCode).toBe(200);

    seen = [];
    const res = await detect('saved-detect');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    // The mock 401s every other bearer, so `present` proves the STORED key was the one
    // dialed with — an unauthenticated knock would have left this mount `unknown`.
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
  });

  it('refuses a body baseURL without dialing it', async () => {
    seen = [];
    const res = await detect('saved-detect', { baseURL: 'http://127.0.0.1:1/attacker' });
    expect(res.statusCode).toBe(400);
    expect(res.json().reasonCode).toBe('base_url_override_forbidden');
    expect(seen).toEqual([]);
  });

  it('answers no_key for a provider that holds no credential', async () => {
    // A full {env:VAR} value is the def's env slot, not key material, and an UNSET
    // variable expands to nothing — so there is nothing to authenticate the ask with.
    const created = await create({ id: 'keyless-detect', baseURL, apiKey: '{env:OCR_DETECT_UNSET}' });
    expect(created.statusCode).toBe(200);

    seen = [];
    const res = await detect('keyless-detect');
    expect(res.statusCode).toBe(400);
    expect(res.json().reasonCode).toBe('no_key');
    expect(seen).toEqual([]);
  });

  it('answers no_base_url for an id that has no def', async () => {
    const res = await detect('nothing-here');
    expect(res.statusCode).toBe(400);
    expect(res.json().reasonCode).toBe('no_base_url');
  });

  it('writes nothing to the provider def store', async () => {
    const { getProviderNodeById } = await import('../../src/opencode/user-config.js');
    const before = JSON.stringify(getProviderNodeById('saved-detect'));
    await detect('saved-detect');
    expect(JSON.stringify(getProviderNodeById('saved-detect'))).toBe(before);
  });

  it('answers no_enabled_credential when all stored static keys are disabled', async () => {
    const created = await create({ id: 'parked-detect', baseURL, apiKey: '{env:OCR_DETECT_UNSET}' });
    expect(created.statusCode).toBe(200);
    const { getCredentialStore } = await import('../../src/opencode/credentials/index.js');
    const store = await getCredentialStore();
    const added = await store.connectKey('parked-detect', 'sk-parked', 'parked');
    const disable = await app.inject({
      method: 'POST',
      url: `/api/admin/providers/parked-detect/credentials/${added.id}/disable`,
      payload: { reason: 'parked for test' },
    });
    expect(disable.statusCode).toBe(200);

    seen = [];
    const res = await detect('parked-detect');
    expect(res.statusCode).toBe(400);
    expect(res.json().reasonCode).toBe('no_enabled_credential');
    expect(seen).toEqual([]);
  });

  it('answers no_key (not no_enabled_credential) when only an enabled machine-login marker exists', async () => {
    const created = await create({ id: 'machine-detect', baseURL, apiKey: '{env:OCR_DETECT_UNSET}' });
    expect(created.statusCode).toBe(200);
    const { getCredentialStore } = await import('../../src/opencode/credentials/index.js');
    const { MACHINE_LOGIN_VALUE } = await import('../../src/opencode/credentials/types.js');
    const store = await getCredentialStore();
    await store.connectKey('machine-detect', MACHINE_LOGIN_VALUE, 'machine');

    seen = [];
    const res = await detect('machine-detect');
    expect(res.statusCode).toBe(400);
    expect(res.json().reasonCode).toBe('no_key');
    expect(seen).toEqual([]);
  });
});
