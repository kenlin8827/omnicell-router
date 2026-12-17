import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import { installPluginPackage, loadInstalledPlugins } from '../../src/plugins/host.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';

/**
 * The installed-plugin listing's type filter (`GET /api/admin/plugins?type=`).
 *
 * A package occupies one or more extension axes (ADR-0028), so the filter is
 * MEMBERSHIP in `types`, not equality with the primary `type`: a multi-part
 * package must answer every axis it declares, or filtering by the gateway half
 * would hide the package that actually owns those hosts.
 */

const baseConfig = loadConfig();
baseConfig.host = '127.0.0.1';
baseConfig.webAuth = { enabled: false };
const { app } = createServer(baseConfig, true);

/** Writes an installable package. `entry` omitted = the bytes are valid but the
 *  code cannot load; the row still lists the manifest's axes. */
function install(id: string, manifest: Record<string, unknown>, entry?: string): void {
  const files: Record<string, Uint8Array> = {
    'plugin.json': strToU8(
      JSON.stringify({ id, name: id, version: '1.0.0', apiVersion: SUPPORTED_PLUGIN_API, ...manifest })
    ),
  };
  if (entry) files['index.js'] = strToU8(entry);
  installPluginPackage(zipSync(files));
}

async function list(type?: string): Promise<string[]> {
  const suffix = type === undefined ? '' : `?type=${encodeURIComponent(type)}`;
  const res = await app.inject({ method: 'GET', url: `/api/admin/plugins${suffix}` });
  expect(res.statusCode).toBe(200);
  const body = JSON.parse(res.body) as { status: string; plugins: Array<{ id: string; types: string[] }> };
  expect(body.status).toBe('ok');
  return body.plugins.map((p) => p.id).sort();
}

let tmpHome = '';
let oldHome: string | undefined;

beforeEach(async () => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-plugin-list-'));
  oldHome = process.env.OCR_HOME;
  process.env.OCR_HOME = tmpHome;
  install(
    'list-model',
    { type: 'model-service', wires: ['list-model'] },
    'export function createPlugin() { return { createProvider() { return {}; } }; }'
  );
  install('list-gateway', { type: 'client-gateway', hosts: ['list-gateway.example.com'] });
  install('list-both', {
    parts: [
      { type: 'model-service', wires: ['list-both'] },
      { type: 'client-gateway', hosts: ['list-both.example.com'] },
    ],
  });
  await loadInstalledPlugins();
});

afterEach(() => {
  if (oldHome === undefined) delete process.env.OCR_HOME;
  else process.env.OCR_HOME = oldHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('GET /api/admin/plugins type filter', () => {
  it('lists every installed package when no type is given', async () => {
    expect(await list()).toEqual(['list-both', 'list-gateway', 'list-model']);
    // An empty value is not a filter at all, never "match nothing".
    expect(await list('')).toEqual(['list-both', 'list-gateway', 'list-model']);
  });

  it('narrows to the packages occupying that axis', async () => {
    // `list-both` answers BOTH axes it declares (ADR-0028): its two halves make
    // it one row, not one row per type.
    expect(await list('client-gateway')).toEqual(['list-both', 'list-gateway']);
    expect(await list('model-service')).toEqual(['list-both', 'list-model']);
    expect(await list(' model-service ')).toEqual(['list-both', 'list-model']);
  });

  it('answers an empty list for an axis nothing occupies', async () => {
    expect(await list('client-adapter')).toEqual([]);
  });
});
