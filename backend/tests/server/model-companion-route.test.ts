/**
 * `POST/DELETE /models/:id/companions` — the transport half of attachment.
 *
 * The unit file (`tests/local/companion-attach.test.ts`) owns the rules; this
 * one pins the WIRE: the status codes the console branches on, the shape the
 * page renders (`role`/`path`/`already`/`warnings`), and that a refused file
 * leaves the registry untouched. `?path=` on the DELETE is what the console
 * sends (a proxy may strip a DELETE body).
 */
import '../helpers/sandbox-home.js';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import { modelsRoot, readInstalledModels } from '../../src/local/model-store.js';
import { buildGguf } from '../helpers/gguf-builder.js';

const TEST_KEY = '«redacted:sk-route-companions»';
let app: ReturnType<typeof createServer>['app'];
let modelId = '';
let scratch = '';

const auth = (): Record<string, string> => ({ authorization: `Bearer ${TEST_KEY}` });
const url = (suffix = ''): string => `/api/admin/local-models/models/${encodeURIComponent(modelId)}/companions${suffix}`;

beforeAll(() => {
  const dir = modelsRoot();
  fs.mkdirSync(path.join(dir, 'local-import'), { recursive: true });
  const filePath = path.join(dir, 'local-import', 'route-model.gguf');
  fs.writeFileSync(filePath, buildGguf([
    { key: 'general.architecture', type: 'string', value: 'lfm3' },
    { key: 'lfm3.block_count', type: 'uint32', value: 24 },
  ]));
  modelId = 'local-import/route-model.gguf';
  fs.writeFileSync(
    path.join(dir, 'installed.json'),
    `${JSON.stringify({
      [modelId]: {
        id: modelId,
        repo: 'local-import',
        filename: 'route-model.gguf',
        filePath,
        size: fs.statSync(filePath).size,
        downloadedAt: Date.now(),
      },
    }, null, 2)}\n`,
  );

  scratch = path.join(modelsRoot(), '..', 'route-scratch');
  fs.mkdirSync(scratch, { recursive: true });
  fs.writeFileSync(path.join(scratch, 'cvec.gguf'), buildGguf([
    { key: 'general.architecture', type: 'string', value: 'controlvector' },
    { key: 'controlvector.layer_count', type: 'uint32', value: 40 },
    { key: 'controlvector.model_hint', type: 'string', value: 'cohere' },
  ]));

  const config = loadConfig();
  config.host = '127.0.0.1';
  config.webAuth = { enabled: false };
  config.apiKeys = [{ id: 'key-route-companions', name: 'companion fixture', key: TEST_KEY, role: 'user', enabled: true, createdAt: new Date().toISOString() }];
  app = createServer(config, true).app;
});

afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('POST /models/:id/companions', () => {
  test('a control vector is attached and its layer/arch mismatch comes back as warnings', async () => {
    const res = await app.inject({
      method: 'POST',
      url: url(),
      headers: auth(),
      payload: { path: path.join(scratch, 'cvec.gguf') },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as {
      status: string;
      role: string;
      path: string;
      already: boolean;
      warnings: string[];
      model: { companions?: Array<{ role: string; path: string }> };
    };
    expect(body.status).toBe('ok');
    expect(body.role).toBe('control');
    expect(body.already).toBe(false);
    expect(body.path).toBe('_attachments/cvec.gguf');
    expect(body.warnings.length).toBe(2);
    expect(body.warnings.join('\n')).toContain('UNSTEERED');
    expect(body.model.companions).toHaveLength(1);

    // The registry, not just the response, carries the record.
    expect(readInstalledModels()[modelId].companions?.[0]?.role).toBe('control');
  });

  test('attaching the same file again reports `already` instead of duplicating', async () => {
    const res = await app.inject({
      method: 'POST',
      url: url(),
      headers: auth(),
      payload: { path: path.join(scratch, 'cvec.gguf') },
    });
    expect(res.statusCode).toBe(200);
    expect((JSON.parse(res.body) as { already: boolean }).already).toBe(true);
    expect(readInstalledModels()[modelId].companions).toHaveLength(1);
  });

  test('a checkpoint is refused with 400 and the row keeps its one companion', async () => {
    const weights = path.join(scratch, 'weights.gguf');
    fs.writeFileSync(weights, buildGguf([
      { key: 'general.architecture', type: 'string', value: 'llama' },
      { key: 'llama.block_count', type: 'uint32', value: 32 },
    ]));
    const res = await app.inject({ method: 'POST', url: url(), headers: auth(), payload: { path: weights } });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body) as { code: string; message: string };
    expect(body.code).toBe('looks-like-weights');
    expect(readInstalledModels()[modelId].companions).toHaveLength(1);
  });

  test('an unknown model is 404, and an empty body is 400', async () => {
    const missing = await app.inject({
      method: 'POST',
      url: `/api/admin/local-models/models/${encodeURIComponent('nope/none.gguf')}/companions`,
      headers: auth(),
      payload: { path: path.join(scratch, 'cvec.gguf') },
    });
    expect(missing.statusCode).toBe(404);
    expect((JSON.parse(missing.body) as { code: string }).code).toBe('not-found');

    const empty = await app.inject({ method: 'POST', url: url(), headers: auth(), payload: {} });
    expect(empty.statusCode).toBe(400);
    expect((JSON.parse(empty.body) as { code: string }).code).toBe('invalid-file');
  });
});

describe('DELETE /models/:id/companions', () => {
  test('?path= detaches the companion and the bytes go with it', async () => {
    const recorded = readInstalledModels()[modelId].companions?.[0];
    expect(recorded).toBeDefined();
    const bytes = path.join(modelsRoot(), ...(recorded?.path ?? '').split('/'));
    expect(fs.existsSync(bytes)).toBe(true);

    const res = await app.inject({ method: 'DELETE', url: url(`?path=${encodeURIComponent(recorded?.path ?? '')}`), headers: auth() });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { status: string; model: { companions?: unknown[] } };
    expect(body.status).toBe('ok');
    expect(body.model.companions ?? []).toHaveLength(0);
    expect(fs.existsSync(bytes)).toBe(false);
  });

  test('a path the row does not list is 404', async () => {
    const res = await app.inject({ method: 'DELETE', url: url('?path=_attachments/nope.gguf'), headers: auth() });
    expect(res.statusCode).toBe(404);
    expect((JSON.parse(res.body) as { code: string }).code).toBe('not-found');
  });
});
