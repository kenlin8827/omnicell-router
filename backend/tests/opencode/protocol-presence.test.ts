import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveConfig } from '../../src/config/index.js';
import { resetEnvPathsForTests } from '../../src/config/env.js';
import { probeProtocolPresence, protocolPresenceMap, type ProtocolPresenceMap } from '../../src/opencode/probe.js';

/**
 * Which protocols a host SPEAKS, decided on each protocol's own DIAL endpoint.
 *
 * A model list is the wrong instrument: most relays and aggregators never expose
 * `/models`, so a list probe says "nothing answered" on exactly the endpoints operators
 * add. Every core wire has a distinct request mount instead, and the probe posts an
 * UNEXECUTABLE body there (no messages, an impossible model id) — zero tokens spent, no
 * content produced, and still a verdict, because a refusal names the handler that issued
 * it. Two rules carry the whole contract:
 *  - a route-level 404/405 counts as LIVE only when the body complains about the MODEL
 *    (an unopened plan, an unknown id — Ark reports both as 404) and is attributable to
 *    that family, otherwise it is an unmounted route;
 *  - anything the host failed to answer at all (no socket, 5xx, redirect, a foreign
 *    error shape) is `unknown`, never `absent` — the UI must not report "this URL speaks
 *    nothing" when the real story is "the URL was not understood".
 *
 * Hermetic: every upstream is a loopback mock.
 */

const CHAT_400 = () =>
  Response.json(
    { error: { message: "Missing required parameter: 'messages'.", type: 'invalid_request_error', param: 'messages', code: null } },
    { status: 400 },
  );
const RESPONSES_400 = () =>
  Response.json(
    { error: { message: "Missing required parameter: 'input'.", type: 'invalid_request_error', param: 'input', code: null } },
    { status: 400 },
  );
const ANTHROPIC_400 = () =>
  Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'messages: at least one message is required' } }, { status: 400 });
const GEMINI_400 = () =>
  Response.json(
    { error: { code: 400, message: 'Invalid JSON payload received.', status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo' }] } },
    { status: 400 },
  );
/** A 404 in the provider's own shape that blames the MODEL: the mount is live (Ark). */
const MODEL_404_OPENAI = () =>
  Response.json({ code: 'InvalidParameter', message: 'The model `ocr-presence-probe` does not exist or you do not have access to it.', request_id: 'r-1' }, { status: 404 });
/** The same route-level 404 every framework answers with when a route is not mounted. */
const GATEWAY_404 = () => new Response('<html><body>404 page not found</body></html>', { status: 404 });

describe('protocol presence — verdicts from the dial endpoints', () => {
  let tmpDir: string;
  let oldConfigHome: string | undefined;
  let oldDataHome: string | undefined;
  let oldCacheHome: string | undefined;
  let oldOcrHome: string | undefined;
  let servers: ReturnType<typeof Bun.serve>[] = [];
  let seen: { path: string; method: string; headers: Record<string, string> }[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-presence-'));
    oldConfigHome = process.env.XDG_CONFIG_HOME;
    oldDataHome = process.env.XDG_DATA_HOME;
    oldCacheHome = process.env.XDG_CACHE_HOME;
    oldOcrHome = process.env.OCR_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
    process.env.XDG_CACHE_HOME = path.join(tmpDir, 'cache');
    process.env.OCR_HOME = path.join(tmpDir, 'home');
    resetEnvPathsForTests();
    const envDir = path.join(tmpDir, 'home', 'envs', 'itest');
    fs.mkdirSync(envDir, { recursive: true });
    fs.writeFileSync(path.join(envDir, 'config.yaml'), 'port: 3000\nhost: 127.0.0.1\napiKeys: []\nmodels: []\n');
    fs.writeFileSync(path.join(envDir, 'env.json'), JSON.stringify({ name: 'itest', type: 'regular', createdAt: new Date().toISOString(), schemaVersion: 1 }));
    saveConfig({ port: 3000, host: '127.0.0.1', apiKeys: [], models: [] });
    seen = [];
  });

  afterEach(() => {
    for (const s of servers) s.stop(true);
    servers = [];
    // `process.env.X = undefined` assigns the STRING "undefined", so an unset
    // variable must be DELETED — otherwise the next read resolves `OCR_HOME` to a
    // literal `undefined/` directory in the current working directory.
    if (oldConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldConfigHome;
    if (oldDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = oldDataHome;
    if (oldCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = oldCacheHome;
    if (oldOcrHome === undefined) delete process.env.OCR_HOME;
    else process.env.OCR_HOME = oldOcrHome;
    resetEnvPathsForTests();
    // Windows keeps a directory busy while a socket handle lingers; the temp dir
    // cleaner owns the leftover, a teardown never fails the run.
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* leave it to the OS temp cleaner */
    }
  });

  /** A mock host that mounts ONLY the paths given, 404s the rest like a gateway would.
   *  `prefix` places the API under a path segment, as a path-prefixed provider is. */
  const serveHost = async (routes: Record<string, () => Response>, prefix = '/v1'): Promise<string> => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const u = new URL(req.url);
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k] = v;
        });
        seen.push({ path: u.pathname, method: req.method, headers });
        return (routes[u.pathname] ?? GATEWAY_404)();
      },
    });
    servers.push(server);
    return `http://127.0.0.1:${server.port}${prefix}`;
  };

  const verdicts = async (baseURL: string, apiKey = ''): Promise<ProtocolPresenceMap> =>
    protocolPresenceMap(await probeProtocolPresence({ baseURL, apiKey }));

  const ALL_PROTOCOLS = ['openai-chat', 'anthropic-messages', 'openai-responses', 'google-gemini', 'systemone'];

  it('asks every core protocol its own endpoint, POST, with an unexecutable body', async () => {
    const base = await serveHost({});
    const map = await verdicts(base);
    expect(Object.keys(map).sort()).toEqual([...ALL_PROTOCOLS].sort());
    expect(seen.map((s) => s.method).every((m) => m === 'POST')).toBe(true);
    expect(seen.map((s) => s.path).sort()).toEqual(
      ['/v1/chat/completions', '/v1/messages', '/v1/models/ocr-presence-probe:generateContent', '/v1/responses', '/v1/systemone'].sort(),
    );
  });

  it('tells chat from responses, which share a model list and an answer shape', async () => {
    const base = await serveHost({ '/v1/chat/completions': CHAT_400 });
    const map = await verdicts(base);
    expect(map['openai-chat']).toBe('present');
    expect(map['openai-responses']).toBe('absent');
    expect(map['anthropic-messages']).toBe('absent');
    expect(map['google-gemini']).toBe('absent');
    expect(map['systemone']).toBe('absent');
  });

  it('reports both openai mounts for a host that serves both', async () => {
    const base = await serveHost({ '/v1/chat/completions': CHAT_400, '/v1/responses': RESPONSES_400 });
    const map = await verdicts(base);
    expect(map['openai-chat']).toBe('present');
    expect(map['openai-responses']).toBe('present');
  });

  it('counts a model-level 404 in the provider shape as a live mount', async () => {
    // Ark / Volcano answers an unopened plan or an unknown id with 404 + top-level
    // code/message: the route exists, the list route does not, so this is the ONLY
    // signal a form gets before a working key exists.
    const base = await serveHost({ '/v1/responses': MODEL_404_OPENAI, '/v1/chat/completions': MODEL_404_OPENAI });
    const map = await verdicts(base);
    expect(map['openai-responses']).toBe('present');
    expect(map['openai-chat']).toBe('present');
    expect(map['systemone']).toBe('absent');
  });

  it('reads an Anthropic host by its own error envelope', async () => {
    const base = await serveHost({ '/v1/messages': ANTHROPIC_400 });
    const map = await verdicts(base);
    expect(map['anthropic-messages']).toBe('present');
    expect(map['openai-chat']).toBe('absent');
  });

  it('reads a Gemini host by its own error envelope', async () => {
    const base = await serveHost({ '/v1/models/ocr-presence-probe:generateContent': GEMINI_400 });
    const map = await verdicts(base);
    expect(map['google-gemini']).toBe('present');
    expect(map['openai-chat']).toBe('absent');
  });

  it('attributes a refusal by envelope: a foreign shape is unknown, never absent', async () => {
    // An auth wall in FRONT of the router answers 401 for every path, so the body, not
    // the status, decides. A gateway-shaped 401 says nothing about the mount.
    const base = await serveHost({
      '/v1/chat/completions': () => Response.json({ error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } }, { status: 401 }),
      '/v1/messages': () => Response.json({ error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } }, { status: 401 }),
      '/v1/responses': () => new Response('<html><body>401 Unauthorized</body></html>', { status: 401 }),
    });
    const map = await verdicts(base);
    expect(map['openai-chat']).toBe('present');
    // OpenAI's envelope on Anthropic's mount is the wall, not the protocol.
    expect(map['anthropic-messages']).toBe('unknown');
    expect(map['openai-responses']).toBe('unknown');
  });

  it('calls a route-level 404 with a generic JSON body absent', async () => {
    // FastAPI/Starlette answers `{ "detail": "Not Found" }`: JSON, but no error shape and
    // no complaint about a model — the mount is not there.
    const base = await serveHost({ '/v1/systemone': () => Response.json({ detail: 'Not Found' }, { status: 404 }) });
    const map = await verdicts(base);
    expect(map['systemone']).toBe('absent');
  });

  it('calls a catch-all 404 handler in the right envelope absent', async () => {
    // The trap the model-level wording avoids: a router with a family-shaped fallback
    // answers EVERY path with this body, so envelope attribution alone would call
    // `/responses` live. It complains about the route, not the model.
    const notFound = () => Response.json({ error: { message: 'Not Found', type: 'invalid_request_error' } }, { status: 404 });
    const base = await serveHost({ '/v1/responses': notFound, '/v1/chat/completions': notFound });
    const map = await verdicts(base);
    expect(map['openai-responses']).toBe('absent');
    expect(map['openai-chat']).toBe('absent');
  });

  it('does not read a route 404 that echoes a model-bearing path as a live mount', async () => {
    // The trap `withoutEchoedPaths` exists for. A router answers an unmounted route by
    // naming the path it could not match, and the mounted PREFIX is part of that echo —
    // so a provider served under a path containing the word (a gateway's own
    // `/model-service/v1`) quotes `model` on EVERY mount, and the bare model-word test
    // would propose two protocols from a host that serves none.
    const notFound = (p: string) =>
      Response.json({ message: `Route POST:${p} not found`, error: 'Not Found', statusCode: 404 }, { status: 404 });
    const base = await serveHost({
      '/model-service/v1/chat/completions': () => notFound('/model-service/v1/chat/completions'),
      '/model-service/v1/responses': () => notFound('/model-service/v1/responses'),
    }, '/model-service/v1');
    const map = await verdicts(base, 'sk-echo');
    expect(map['openai-chat']).toBe('absent');
    expect(map['openai-responses']).toBe('absent');
  });

  it('still credits a model complaint that happens to quote a path', async () => {
    // The other side of the strip: an id complaint is PROSE, so it survives removing the
    // slashed run — the verdict must not depend on how the message spells the endpoint.
    const base = await serveHost({
      '/v1/chat/completions': () =>
        Response.json({ error: { message: 'The model `ocr-presence-probe` does not exist for /v1/chat/completions', type: 'invalid_request_error', code: 'model_not_found' } }, { status: 404 }),
    });
    expect((await verdicts(base, 'sk-prose'))['openai-chat']).toBe('present');
  });

  it('leaves 5xx and redirects unknown instead of guessing', async () => {
    const base = await serveHost({
      '/v1/chat/completions': () => Response.json({ error: { message: 'engine overloaded', type: 'server_error' } }, { status: 503 }),
      '/v1/responses': () => new Response(null, { status: 302, headers: { location: 'https://example.invalid/' } }),
    });
    const map = await verdicts(base);
    expect(map['openai-chat']).toBe('unknown');
    expect(map['openai-responses']).toBe('unknown');
  });

  it('credits only chat when one catch-all answers every OpenAI mount alike', async () => {
    // Measured on a real OpenAI compatible-mode relay (yjmaas-api.10010.com): with a key
    // header present it answers `/chat/completions`, `/responses` AND `/v1/messages` with
    // ONE identical 400, and the other two mounts with a 403 carrying a per-request id.
    // "Not 404 means supported" would propose three protocols from a single gatekeeper.
    const wall = () =>
      Response.json({ error: { type: 'invalid_request_error', message: 'Invalid model request or protocol' } }, { status: 400 });
    const authWall = () =>
      Response.json({ code: 16, msg: '鉴权失败', lid: '1e24ce73bfd0eaa6eb1dcb3b3964c3a1' }, { status: 403 });
    const base = await serveHost({
      '/v1/chat/completions': wall,
      '/v1/responses': wall,
      '/v1/messages': wall,
      '/v1/systemone': authWall,
      '/v1/models/ocr-presence-probe:generateContent': () =>
        Response.json({ code: 16, msg: '鉴权失败', lid: '48e66eae995538d05ee90230c7c7d6d8' }, { status: 403 }),
    });
    const map = await verdicts(base, 'sk-invalid');
    expect(map['openai-chat']).toBe('present');
    expect(map['openai-responses']).toBe('unknown');
    expect(map['anthropic-messages']).toBe('unknown');
    expect(map['systemone']).toBe('unknown');
    expect(map['google-gemini']).toBe('unknown');
  });

  it('credits only the family\'s own wire when a wall 404s every mount alike', async () => {
    // The same gatekeeper, one status code over: a host that answers EVERY path with an
    // identical OpenAI-shaped model complaint (`404 model does not exist`) has not told
    // anything about `/v1/messages` or Gemini — the wall runs ahead of routing. Those
    // mounts must stay `unknown`, exactly as they do under the 400 and 401 walls above;
    // only the wire that NAMES the family may read a route-level verdict out of it.
    const notFound = () =>
      Response.json({ error: { type: 'invalid_request_error', message: 'The model `ocr-presence-probe` does not exist' } }, { status: 404 });
    const base = await serveHost({
      '/v1/chat/completions': notFound,
      '/v1/responses': notFound,
      '/v1/messages': notFound,
      '/v1/systemone': notFound,
      '/v1/models/ocr-presence-probe:generateContent': notFound,
    });
    const map = await verdicts(base, 'sk-invalid');
    expect(map['openai-chat']).toBe('present');
    expect(map['openai-responses']).toBe('unknown');
    expect(map['anthropic-messages']).toBe('unknown');
    expect(map['google-gemini']).toBe('unknown');
    expect(map['systemone']).toBe('unknown');
  });

  it('reads a top-level numeric code as the OpenAI family, never as Google', async () => {
    // Measured on the same relay with NO key: every path answers
    // `401 {"code":401,"message":"Authorization header is required."}`. A numeric `code`
    // shortcut in the envelope classifier used to call that Google, so the probe reported
    // `google-gemini` as the one live protocol of an OpenAI-only host — inverted.
    const unauthorized = () => Response.json({ code: 401, message: 'Authorization header is required.' }, { status: 401 });
    const base = await serveHost({
      '/v1/chat/completions': unauthorized,
      '/v1/responses': unauthorized,
      '/v1/messages': unauthorized,
      '/v1/systemone': unauthorized,
      '/v1/models/ocr-presence-probe:generateContent': unauthorized,
    });
    const presences = await probeProtocolPresence({ baseURL: base });
    const map = protocolPresenceMap(presences);
    const byProtocol = Object.fromEntries(presences.map((p) => [p.protocol, p]));
    expect(byProtocol['google-gemini']?.envelope).toBe('openai');
    expect(map['openai-chat']).toBe('present');
    expect(map['openai-responses']).toBe('unknown');
    expect(map['anthropic-messages']).toBe('unknown');
    expect(map['google-gemini']).toBe('unknown');
  });

  it('still reads a real Google error envelope as Google', async () => {
    // The ordering fix must not over-correct: Google names the failure with an enum
    // `status` (and a google.rpc detail) inside `error`, numeric code included.
    const base = await serveHost({
      '/v1/models/ocr-presence-probe:generateContent': () =>
        Response.json(
          { error: { code: 16, message: 'API key not valid.', status: 'UNAUTHENTICATED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo' }] } },
          { status: 401 },
        ),
    });
    const map = await verdicts(base, 'AIza-invalid');
    expect(map['google-gemini']).toBe('present');
    expect(map['openai-chat']).toBe('absent');
  });

  it('never reports absent for a host it could not reach', async () => {
    // A closed port: the probe must not render "this URL speaks none of the five".
    const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('x') });
    const deadPort = probe.port;
    probe.stop(true);
    const presences = await probeProtocolPresence({ baseURL: `http://127.0.0.1:${deadPort}/v1` });
    expect(presences.every((p) => p.verdict === 'unknown')).toBe(true);
    expect(presences.every((p) => p.transportCode === 'unreachable')).toBe(true);
  });

  it('carries each protocol its own credential header', async () => {
    const base = await serveHost({});
    await verdicts(base, 'sk-presence');
    const byPath = new Map(seen.map((s) => [s.path, s.headers]));
    expect(byPath.get('/v1/chat/completions')?.authorization).toBe('Bearer sk-presence');
    expect(byPath.get('/v1/responses')?.authorization).toBe('Bearer sk-presence');
    expect(byPath.get('/v1/messages')?.['x-api-key']).toBe('sk-presence');
    expect(byPath.get('/v1/messages')?.['anthropic-version']).toBeTruthy();
    expect(byPath.get('/v1/models/ocr-presence-probe:generateContent')?.['x-goog-api-key']).toBe('sk-presence');
  });

  it('lets an inline header override the derived carrier', async () => {
    // A relay that wants `apikey` (or a fixed `anthropic-version`) instead of the
    // default carrier must be probed the way it will really be dialed.
    const base = await serveHost({});
    const presences = await probeProtocolPresence({ baseURL: base, apiKey: 'sk-presence', headers: { Authorization: 'Bearer custom-token' } });
    // Every mount dialed, and the def's own header won over the derived `Bearer <key>` —
    // asserting on the map here would prove nothing, since a host that mounts nothing is
    // also a full map.
    expect(presences.map((p) => p.protocol).sort()).toEqual([...ALL_PROTOCOLS].sort());
    expect(seen).toHaveLength(presences.length);
    expect(seen.every((s) => s.headers.authorization === 'Bearer custom-token')).toBe(true);
  });
});
