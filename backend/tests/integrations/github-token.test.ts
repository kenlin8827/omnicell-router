/**
 * GitHub integration credential — the NEUTRAL API token (ADR-0037 §GitHub
 * token). Owned by an integration module and a dedicated display-safe console
 * endpoint, NOT by local-model settings or the whole-config editor.
 *
 * Pinned here: the resolution chain (console setting → GITHUB_TOKEN env →
 * anonymous), the masked read (presence + source + `••••` hint, never clear),
 * a standalone store, legacy local-settings.json migration on first write,
 * and that every GitHub reader resolves through the SAME function.
 */
import '../helpers/sandbox-home.js';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerIntegrationRoutes } from '../../src/routes/integrations.js';
import {
  githubTokenFile,
  readGithubTokenSetting,
  resolveGithubToken,
  writeGithubTokenSetting,
} from '../../src/integrations/github.js';
import { localSettingsFile } from '../../src/local/settings.js';

let app: FastifyInstance;
const getView = () => app.inject({ method: 'GET', url: '/api/admin/integrations/github-token' });
const put = (token: string) =>
  app.inject({ method: 'PUT', url: '/api/admin/integrations/github-token', payload: { token } });

const envBefore = process.env.GITHUB_TOKEN;

beforeAll(async () => {
  delete process.env.GITHUB_TOKEN;
  writeGithubTokenSetting(undefined);
  app = Fastify();
  registerIntegrationRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  if (envBefore === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = envBefore;
});

describe('neutral GitHub token store', () => {
  test('lives in its own file, separate from local-settings.json', () => {
    expect(githubTokenFile()).not.toBe(localSettingsFile());
    expect(githubTokenFile()).toMatch(/github\.json$/);
  });

  test('setting round-trips masked and clears back to anonymous', async () => {
    const saved = JSON.parse((await put('ghp_secret1234')).body);
    expect(saved.status).toBe('ok');
    expect(saved.githubTokenSet).toBe(true);
    expect(saved.githubTokenSource).toBe('setting');
    expect(saved.githubTokenHint).toBe('••••1234');
    // Never returned in clear — neither on write nor on read.
    expect(JSON.stringify(saved)).not.toContain('ghp_secret1234');
    const got = JSON.parse((await getView()).body);
    expect(JSON.stringify(got)).not.toContain('ghp_secret1234');
    expect(got.githubTokenHint).toBe('••••1234');
    expect(readGithubTokenSetting()).toBe('ghp_secret1234');

    const cleared = JSON.parse((await put('')).body);
    expect(cleared.githubTokenSet).toBe(false);
    expect(cleared.githubTokenSource).toBe('none');
    expect(resolveGithubToken().token).toBe('');
  });

  test('console setting outranks the GITHUB_TOKEN env fallback', async () => {
    process.env.GITHUB_TOKEN = 'ghp_fromenv9999';
    await put('ghp_fromsetting0000');
    let view = JSON.parse((await getView()).body);
    expect(view.githubTokenSource).toBe('setting');
    expect(view.githubTokenHint).toBe('••••0000');

    await put('');
    view = JSON.parse((await getView()).body);
    expect(view.githubTokenSource).toBe('env');
    expect(view.githubTokenHint).toBe('••••9999');
    delete process.env.GITHUB_TOKEN;
  });

  test('rejects a non-string token payload', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/integrations/github-token',
      payload: { token: 123 },
    });
    expect(res.statusCode).toBe(400);
  });

  test('migrates a legacy local-settings.json token on first write', () => {
    const legacy = { hfEndpoint: 'https://hf.example', githubToken: 'ghp_legacy0000' };
    fs.writeFileSync(localSettingsFile(), `${JSON.stringify(legacy)}\n`, 'utf8');
    // Before any write: the legacy value is still honored (transparent upgrade).
    expect(resolveGithubToken().token).toBe('ghp_legacy0000');

    writeGithubTokenSetting('ghp_new1111');
    // First write moves the truth into the neutral file AND drops the old key.
    expect(readGithubTokenSetting()).toBe('ghp_new1111');
    const after = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8'));
    expect('githubToken' in after).toBe(false);
    expect(after.hfEndpoint).toBe('https://hf.example');
    writeGithubTokenSetting(undefined);
  });
});
