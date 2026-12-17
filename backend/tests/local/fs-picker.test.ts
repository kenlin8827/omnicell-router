import '../helpers/sandbox-home.js';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerLocalModelRoutes } from '../../src/routes/local-models.js';

let app: FastifyInstance;
let dir: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-fs-role-'));
  fs.mkdirSync(path.join(dir, 'UD-IQ4_XS'));
  for (const name of [
    'Demo-7B-Q4_K_M-00001-of-00002.gguf',
    'Demo-7B-Q4_K_M-00001-of-00002.gguf.sha256',
    'Demo-7B-Q4_K_M-00002-of-00002.gguf',
    'Demo-7B-Q4_K_M-00002-of-00002.gguf.sha256',
    'Demo-7B-Q4_K_M-00002-of-00002.gguf.part',
    'Demo-7B-Q4_K_M-00002-of-00002.gguf.part.json',
    'Demo-PLE.gguf',
    'mmproj-Demo-F16.gguf',
    'notes.txt',
  ]) {
    fs.writeFileSync(path.join(dir, name), 'x');
  }
  app = Fastify();
  registerLocalModelRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('fs listing carries model roles and hides internal download sidecars', async () => {
  const res = await app.inject({
    method: 'GET',
    url: `/api/admin/local-models/fs?files=1&models=1&path=${encodeURIComponent(dir)}`,
  });
  expect(res.statusCode).toBe(200);
  const body = JSON.parse(res.body) as {
    entries: Array<{ name: string; type: 'dir' | 'file'; role?: string }>;
  };
  const byName = new Map(body.entries.map((entry) => [entry.name, entry]));

  expect(byName.get('UD-IQ4_XS')?.type).toBe('dir');
  expect(byName.get('Demo-7B-Q4_K_M-00001-of-00002.gguf')?.role).toBe('model');
  expect(byName.get('Demo-7B-Q4_K_M-00002-of-00002.gguf')?.role).toBe('shard');
  expect(byName.get('Demo-PLE.gguf')?.role).toBe('ple');
  expect(byName.get('mmproj-Demo-F16.gguf')?.role).toBe('projector');
  expect(byName.get('notes.txt')?.role).toBeUndefined();

  for (const hidden of [
    'Demo-7B-Q4_K_M-00001-of-00002.gguf.sha256',
    'Demo-7B-Q4_K_M-00002-of-00002.gguf.sha256',
    'Demo-7B-Q4_K_M-00002-of-00002.gguf.part',
    'Demo-7B-Q4_K_M-00002-of-00002.gguf.part.json',
  ]) {
    expect(byName.has(hidden)).toBe(false);
  }
});

test('ordinary file listings keep raw files and do not classify roles', async () => {
  const res = await app.inject({
    method: 'GET',
    url: `/api/admin/local-models/fs?files=1&path=${encodeURIComponent(dir)}`,
  });
  expect(res.statusCode).toBe(200);
  const body = JSON.parse(res.body) as {
    entries: Array<{ name: string; type: 'dir' | 'file'; role?: string }>;
  };
  const byName = new Map(body.entries.map((entry) => [entry.name, entry]));

  expect(byName.has('Demo-7B-Q4_K_M-00002-of-00002.gguf.sha256')).toBe(true);
  expect(byName.has('Demo-7B-Q4_K_M-00002-of-00002.gguf.part')).toBe(true);
  expect(byName.get('Demo-7B-Q4_K_M-00001-of-00002.gguf')?.role).toBeUndefined();
  expect(body.entries.every((entry) => entry.role === undefined)).toBe(true);
});
