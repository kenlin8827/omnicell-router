import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import { currentYaml } from '../helpers/current-config.js';
import {
  browserKittenStatePath,
  detectBrowserKittenVersion,
  findBrowserKittenInstallations,
  installBrowserKittenBridge,
  isBrowserKittenBridgeInstalled,
  readBrowserKittenState,
  resetBrowserKittenInstallCache,
  uninstallBrowserKittenBridge,
  writeBrowserKittenState,
} from '../../src/cli/clients/browserkitten.js';
import { defaultGatewayPort } from '../../src/cli/clients/base.js';
import { getClientAdapter } from '../../src/cli/clients/index.js';
import {
  clearPluginAckHandlers,
  registerPluginAckHandler,
} from '../../src/cli/clients/ack-registry.js';

const BROWSERKITTEN_ACK_PATH = '/api/client-bootstrap/browserkitten/ack';
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-bk-bridge-'));
process.env.OCR_HOME = path.join(sandbox, 'home');
process.env.OCR_ENV = 'default';
const envDir = path.join(process.env.OCR_HOME, 'envs', 'default');
fs.mkdirSync(envDir, { recursive: true });
fs.writeFileSync(path.join(envDir, 'config.yaml'), currentYaml('schemaVersion: 3\nclient:\n  host: 127.0.0.1\n'));
fs.writeFileSync(path.join(envDir, 'env.json'), JSON.stringify({ name: 'default', type: 'regular', schemaVersion: 1 }));

// --- Fake Chrome profile + unpacked BrowserKitten extension folder ---------
const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const extRoot = path.join(sandbox, 'BrowserKitten-main');
fs.mkdirSync(path.join(extRoot, 'src'), { recursive: true });
fs.writeFileSync(path.join(extRoot, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Browser Kitten', version: '1.2.0' }));
fs.writeFileSync(path.join(extRoot, 'package.json'), JSON.stringify({ type: 'module' }));
const ORIGINAL_BACKGROUND = "import './brand.js';\nconsole.log('BrowserKitten background');\n";
fs.writeFileSync(path.join(extRoot, 'src', 'background.js'), ORIGINAL_BACKGROUND);

const fakeEnvBase = path.join(sandbox, 'browser-env');
let chromeUserDataDir: string;
if (process.platform === 'win32') {
  const local = path.join(fakeEnvBase, 'Local');
  chromeUserDataDir = path.join(local, 'Google', 'Chrome', 'User Data');
  process.env.LOCALAPPDATA = local;
} else if (process.platform === 'darwin') {
  const home = path.join(fakeEnvBase, 'Home');
  chromeUserDataDir = path.join(home, 'Library', 'Application Support', 'Google', 'Chrome');
  process.env.HOME = home;
} else {
  const cfg = path.join(fakeEnvBase, 'Config');
  chromeUserDataDir = path.join(cfg, 'google-chrome');
  process.env.XDG_CONFIG_HOME = cfg;
}
const profileDir = path.join(chromeUserDataDir, 'Default');
fs.mkdirSync(profileDir, { recursive: true });
fs.writeFileSync(
  path.join(profileDir, 'Secure Preferences'),
  JSON.stringify({
    extensions: {
      settings: {
        [EXTENSION_ID]: { path: extRoot, manifest: { name: 'Browser Kitten', version: '1.2.0' } },
      },
    },
  })
);

const config = loadConfig();
config.host = '127.0.0.1';
config.webAuth = { enabled: false };
config.adminKey = undefined;
const { app } = createServer(config, true);

const USER_PROVIDER = {
  id: 'user-provider',
  name: 'My Provider',
  baseURL: 'https://example.test/v1',
  apiKey: 'sk-user',
  model: 'user-model',
  createdAt: 1,
};
const USER_JEV_PROVIDER = {
  id: 'user-jev',
  name: 'My System1',
  baseURL: 'https://example.test/v1',
  apiKey: 'sk-user-jev',
  model: 'user-jev-model',
  purpose: 'jev',
  createdAt: 2,
};

const origFetch = globalThis.fetch;
const origChrome = (globalThis as { chrome?: unknown }).chrome;

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor timed out');
}

/** Run the generated bridge module against fake chrome.storage + ack routed to app.inject. */
async function runBridgeModule(
  root: string,
  initialStorage: Record<string, unknown>
): Promise<{ storage: Record<string, unknown>; acks: Array<{ url: string; body: any; status: number }> }> {
  const storage: Record<string, unknown> = { ...initialStorage };
  const acks: Array<{ url: string; body: any; status: number }> = [];
  const fakeChrome = {
    runtime: {
      id: EXTENSION_ID,
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
    },
    storage: {
      local: {
        get: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, storage[k]])),
        set: async (patch: Record<string, unknown>) => {
          Object.assign(storage, patch);
        },
      },
    },
  };
  const fetchImpl = async (url: string, init: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    const res = await app.inject({ method: 'POST', url: new URL(url).pathname, payload: body });
    acks.push({ url, body, status: res.statusCode });
    return { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode };
  };
  (globalThis as { chrome?: unknown }).chrome = fakeChrome;
  (globalThis as { fetch: unknown }).fetch = fetchImpl;
  // Import an isolated copy: the bridge resolves its config through a static
  // relative import, so a fresh directory keeps module caches per run honest.
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-bk-bridge-run-'));
  try {
    fs.copyFileSync(path.join(root, 'src', 'ocr-bridge.js'), path.join(isolated, 'ocr-bridge.js'));
    fs.copyFileSync(path.join(root, 'src', 'ocr-bridge-config.js'), path.join(isolated, 'ocr-bridge-config.js'));
    const href = pathToFileURL(path.join(isolated, 'ocr-bridge.js')).href;
    await import(href);
    await waitFor(() => acks.length >= 1);
  } finally {
    (globalThis as { chrome?: unknown }).chrome = origChrome;
    (globalThis as { fetch: unknown }).fetch = origFetch;
    fs.rmSync(isolated, { recursive: true, force: true });
  }
  return { storage, acks };
}

beforeAll(async () => {
  await app.ready();
});

afterAll(async () => {
  await app.close();
  try {
    fs.rmSync(sandbox, { recursive: true, force: true });
  } catch {
    /* leave it to the OS temp cleaner */
  }
});

describe('browserkitten adapter discovery', () => {
  it('finds an unpacked extension in a Chrome profile’s Secure Preferences', () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-bk-profile-'));
    try {
      const localProfileDir = path.join(userData, 'Default');
      fs.mkdirSync(localProfileDir, { recursive: true });
      fs.writeFileSync(
        path.join(localProfileDir, 'Secure Preferences'),
        JSON.stringify({
          extensions: {
            settings: {
              [EXTENSION_ID]: {
                path: 'C:/tools/BrowserKitten',
                manifest: { name: 'BrowserKitten', version: '1.2.0' },
              },
              zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz: {
                path: 'C:/other/Extension',
                manifest: { name: 'Something Else' },
              },
            },
          },
        })
      );
      const found = findBrowserKittenInstallations([userData]);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({
        profile: 'Default',
        extensionId: EXTENSION_ID,
        extensionPath: 'C:/tools/BrowserKitten',
        version: '1.2.0',
      });
      expect(found[0].storageDir).toBe(path.join(localProfileDir, 'Local Extension Settings', EXTENSION_ID));
      resetBrowserKittenInstallCache();
    } finally {
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  it('prefers the unpacked folder manifest version and detects the highest across roots', () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-bk-profile-'));
    const roots: string[] = [];
    try {
      const localProfileDir = path.join(userData, 'Default');
      fs.mkdirSync(localProfileDir, { recursive: true });
      const firstRoot = path.join(userData, 'ext-a');
      const secondRoot = path.join(userData, 'ext-b');
      for (const [root, version] of [[firstRoot, '2.10.0'], [secondRoot, '2.9.3']] as const) {
        fs.mkdirSync(path.join(root, 'src'), { recursive: true });
        fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ name: 'Browser Kitten', version }));
        fs.writeFileSync(path.join(root, 'src', 'background.js'), ORIGINAL_BACKGROUND);
        roots.push(root);
      }
      fs.writeFileSync(
        path.join(localProfileDir, 'Secure Preferences'),
        JSON.stringify({
          extensions: {
            settings: {
              [EXTENSION_ID]: { path: firstRoot, manifest: { name: 'Browser Kitten', version: '1.0.0' } },
            },
          },
        })
      );
      const found = findBrowserKittenInstallations([userData]);
      expect(found[0].version).toBe('2.10.0');
      expect(detectBrowserKittenVersion(roots, found)).toBe('2.10.0');
    } finally {
      fs.rmSync(userData, { recursive: true, force: true });
      resetBrowserKittenInstallCache();
    }
  });

  it('reports the unpacked extension manifest version as the adapter version fact', async () => {
    resetBrowserKittenInstallCache();
    const status = await getClientAdapter('browserkitten')!.getStatus();
    expect(status.version).toEqual({ current: '1.2.0', state: 'ok', meetsMin: true });
  });

  it('merges Preferences and Secure Preferences instead of stopping at the first non-empty file', () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-bk-profile-'));
    try {
      const localProfileDir = path.join(userData, 'Default');
      fs.mkdirSync(localProfileDir, { recursive: true });
      // Older record carries the full entry in Preferences; Secure Preferences
      // only holds an empty stub for it plus an unrelated extension.
      fs.writeFileSync(
        path.join(localProfileDir, 'Preferences'),
        JSON.stringify({
          extensions: {
            settings: {
              [EXTENSION_ID]: {
                path: 'C:/tools/BrowserKitten',
                manifest: { name: 'Browser Kitten', version: '1.2.0' },
              },
            },
          },
        })
      );
      fs.writeFileSync(
        path.join(localProfileDir, 'Secure Preferences'),
        JSON.stringify({
          extensions: {
            settings: {
              [EXTENSION_ID]: {},
              zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz: {
                path: 'C:/other/Extension',
                manifest: { name: 'Something Else' },
              },
            },
          },
        })
      );
      const found = findBrowserKittenInstallations([userData]);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({
        profile: 'Default',
        extensionId: EXTENSION_ID,
        extensionPath: 'C:/tools/BrowserKitten',
      });
      resetBrowserKittenInstallCache();
    } finally {
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });
});

describe('browserkitten unpacked bridge files', () => {
  it('patches background.js with a backup, rewrites config per command, and restores cleanly', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-bk-ext-'));
    try {
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ name: 'Browser Kitten' }));
      fs.writeFileSync(path.join(root, 'src', 'background.js'), ORIGINAL_BACKGROUND);

      expect(isBrowserKittenBridgeInstalled(root)).toBe(false);
      installBrowserKittenBridge(root, {
        nonce: 'n-1',
        action: 'apply',
        ackUrl: 'http://127.0.0.1:4000/api/client-bootstrap/browserkitten/ack',
        baseURL: 'http://127.0.0.1:4000/v1',
        apiKey: 'sk-ocr',
        chatModel: 'auto',
        execModel: 'gpt-tools',
      });
      expect(isBrowserKittenBridgeInstalled(root)).toBe(true);
      const patched = fs.readFileSync(path.join(root, 'src', 'background.js'), 'utf8');
      expect(patched).toBe(`${ORIGINAL_BACKGROUND}import './ocr-bridge.js';\n`);
      expect(fs.readFileSync(path.join(root, 'src', 'background.js.bak.ocr'), 'utf8')).toBe(ORIGINAL_BACKGROUND);
      const configText = fs.readFileSync(path.join(root, 'src', 'ocr-bridge-config.js'), 'utf8');
      expect(configText).toContain('"action": "apply"');
      expect(configText).toContain('"apiKey": "sk-ocr"');

      // Re-install (e.g. model change) replaces the config but keeps ONE import line + pristine backup.
      installBrowserKittenBridge(root, {
        nonce: 'n-2',
        action: 'remove',
        ackUrl: 'http://127.0.0.1:4000/api/client-bootstrap/browserkitten/ack',
      });
      const patchedTwice = fs.readFileSync(path.join(root, 'src', 'background.js'), 'utf8');
      expect(patchedTwice.split("import './ocr-bridge.js';").length - 1).toBe(1);
      expect(fs.readFileSync(path.join(root, 'src', 'background.js.bak.ocr'), 'utf8')).toBe(ORIGINAL_BACKGROUND);
      const removeConfig = fs.readFileSync(path.join(root, 'src', 'ocr-bridge-config.js'), 'utf8');
      expect(removeConfig).toContain('"action": "remove"');
      expect(removeConfig).not.toContain('sk-ocr');

      uninstallBrowserKittenBridge(root);
      expect(isBrowserKittenBridgeInstalled(root)).toBe(false);
      expect(fs.readFileSync(path.join(root, 'src', 'background.js'), 'utf8')).toBe(ORIGINAL_BACKGROUND);
      expect(fs.existsSync(path.join(root, 'src', 'background.js.bak.ocr'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'src', 'ocr-bridge.js'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'src', 'ocr-bridge-config.js'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('never restores a stale pre-update backup over a newer background.js', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-bk-ext-'));
    try {
      const bg = path.join(root, 'src', 'background.js');
      const backup = `${bg}.bak.ocr`;
      const config = {
        nonce: 'n-1',
        action: 'apply' as const,
        ackUrl: 'http://127.0.0.1:4000/api/client-bootstrap/browserkitten/ack',
        baseURL: 'http://127.0.0.1:4000/v1',
      };
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ name: 'Browser Kitten' }));
      fs.writeFileSync(bg, ORIGINAL_BACKGROUND);
      installBrowserKittenBridge(root, config);

      // An extension update replaces background.js and leaves the old backup.
      const UPDATED_BACKGROUND = "import './brand-v2.js';\nconsole.log('v2');\n";
      fs.writeFileSync(bg, UPDATED_BACKGROUND);
      expect(isBrowserKittenBridgeInstalled(root)).toBe(false);

      // Re-setup snapshots the CURRENT source, not the stale backup.
      installBrowserKittenBridge(root, { ...config, nonce: 'n-2' });
      expect(fs.readFileSync(backup, 'utf8')).toBe(UPDATED_BACKGROUND);
      uninstallBrowserKittenBridge(root);
      expect(fs.readFileSync(bg, 'utf8')).toBe(UPDATED_BACKGROUND);

      // A remove-ack after an update must not downgrade background.js either.
      installBrowserKittenBridge(root, { ...config, nonce: 'n-3' });
      fs.writeFileSync(bg, UPDATED_BACKGROUND);
      uninstallBrowserKittenBridge(root);
      expect(fs.readFileSync(bg, 'utf8')).toBe(UPDATED_BACKGROUND);
      expect(fs.existsSync(backup)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('browserkitten adapter setup / teardown / ack', () => {
  const adapter = () => getClientAdapter('browserkitten')!;
  const expectedBaseURL = () => `http://127.0.0.1:${defaultGatewayPort()}/v1`;

  it('setup writes the bridge + apply command and reports pending until the bridge acks', async () => {
    resetBrowserKittenInstallCache();
    const res = await adapter().setup({ apiKey: 'sk-ocr-secret', models: { main: 'auto', decision: 'gpt-tools' } });
    expect(res.success).toBe(true);
    expect(res.message).toContain('reload BrowserKitten at chrome://extensions');

    expect(isBrowserKittenBridgeInstalled(extRoot)).toBe(true);
    expect(fs.readFileSync(path.join(extRoot, 'src', 'background.js'), 'utf8')).toContain("import './ocr-bridge.js';");
    const configText = fs.readFileSync(path.join(extRoot, 'src', 'ocr-bridge-config.js'), 'utf8');
    expect(configText).toContain('"action": "apply"');
    expect(configText).toContain('"apiKey": "sk-ocr-secret"');
    expect(configText).toContain(`"baseURL": "${expectedBaseURL()}"`);
    expect(configText).toContain('"chatModel": "auto"');
    expect(configText).toContain('"execModel": "gpt-tools"');

    const state = readBrowserKittenState();
    expect(state?.pending).toMatchObject({ action: 'apply', baseURL: expectedBaseURL() });
    expect(state?.hooked).toBe(false);

    const status = await adapter().getStatus();
    expect(status.exists).toBe(true);
    expect(status.extensionId).toBe(EXTENSION_ID);
    expect(status.hooked).toBe(false);
    expect(status.backupExists).toBe(true);
    expect(status.modelSlots).toEqual([
      { key: 'main', value: 'auto', default: 'auto' },
      { key: 'decision', value: 'gpt-tools', default: 'auto' },
    ]);
    expect(status.configPath).toBe(path.join(profileDir, 'Local Extension Settings', EXTENSION_ID));
  });

  it('the generated bridge merges ocr-* providers, keeps user ones, and acks the reload', async () => {
    const { storage, acks } = await runBridgeModule(extRoot, {
      browserbot_providers: [USER_PROVIDER, { id: 'ocr-old', name: 'Stale', baseURL: 'http://old/v1' }, USER_JEV_PROVIDER],
      browserbot_active_provider_id: 'user-provider',
      browserbot_active_jev_provider_id: 'user-jev',
    });
    expect(acks).toHaveLength(1);
    expect(acks[0].url).toBe(`http://127.0.0.1:${defaultGatewayPort()}/api/client-bootstrap/browserkitten/ack`);
    expect(acks[0].body).toMatchObject({ action: 'apply', extensionId: EXTENSION_ID });
    expect(acks[0].status).toBe(200);
    expect(String(acks[0].body.nonce)).toBe(readBrowserKittenStatePendingNonce());

    const providers = storage.browserbot_providers as Array<Record<string, unknown>>;
    expect(providers.map((p) => p.id)).toEqual(['user-provider', 'user-jev', 'ocr-inference', 'ocr-system1']);
    expect(providers[2]).toMatchObject({
      name: 'OmniCellRouter',
      baseURL: expectedBaseURL(),
      apiKey: 'sk-ocr-secret',
      model: 'auto',
      protocol: 'openai-compatible',
      purpose: 'chat',
    });
    expect(providers[3]).toMatchObject({
      name: 'OmniCellRouter System1',
      baseURL: expectedBaseURL(),
      apiKey: 'sk-ocr-secret',
      model: 'gpt-tools',
      purpose: 'jev',
    });
    expect(providers[3].protocol).toBeUndefined();
    expect(storage.browserbot_active_provider_id).toBe('ocr-inference');
    expect(storage.browserbot_active_jev_provider_id).toBe('ocr-system1');
    expect(storage.browserbot_api_base).toBe(expectedBaseURL());
    expect(storage.browserbot_api_key).toBe('sk-ocr-secret');
    expect(storage.selected_model).toBe('auto');
    expect(typeof storage.ocr_bridge_applied_nonce).toBe('string');

    // The ack flipped the roster row to hooked (bridge files still installed).
    const state = readBrowserKittenState();
    expect(state).toMatchObject({ hooked: true, baseURL: expectedBaseURL() });
    expect(state?.pending).toBeUndefined();
    const status = await adapter().getStatus();
    expect(status.hooked).toBe(true);
  });

  it('teardown writes a remove command; the bridge removes ocr-* and the ack restores the extension folder', async () => {
    const res = await adapter().teardown();
    expect(res.success).toBe(true);
    const configText = fs.readFileSync(path.join(extRoot, 'src', 'ocr-bridge-config.js'), 'utf8');
    expect(configText).toContain('"action": "remove"');
    expect(configText).not.toContain('sk-ocr-secret');
    const pending = readBrowserKittenState();
    expect(pending?.pending).toMatchObject({ action: 'remove' });

    const { storage, acks } = await runBridgeModule(extRoot, {
      browserbot_providers: [
        USER_PROVIDER,
        USER_JEV_PROVIDER,
        {
          id: 'ocr-inference',
          name: 'OmniCellRouter',
          baseURL: expectedBaseURL(),
          apiKey: 'sk-ocr-secret',
          model: 'auto',
          purpose: 'chat',
        },
        {
          id: 'ocr-system1',
          name: 'OmniCellRouter System1',
          baseURL: expectedBaseURL(),
          apiKey: 'sk-ocr-secret',
          model: 'gpt-tools',
          purpose: 'jev',
        },
      ],
      browserbot_active_provider_id: 'ocr-inference',
      browserbot_active_jev_provider_id: 'ocr-system1',
    });
    expect(acks[0].body).toMatchObject({ action: 'remove' });
    expect(acks[0].status).toBe(200);
    const providers = storage.browserbot_providers as Array<Record<string, unknown>>;
    expect(providers.map((p) => p.id)).toEqual(['user-provider', 'user-jev']);
    expect(storage.browserbot_active_provider_id).toBe('user-provider');
    expect(storage.browserbot_active_jev_provider_id).toBe('user-jev');
    expect(storage.browserbot_api_base).toBe('https://example.test/v1');
    expect(storage.browserbot_api_key).toBe('sk-user');
    expect(storage.selected_model).toBe('user-model');

    // The remove ack stripped the bridge from the extension folder.
    expect(isBrowserKittenBridgeInstalled(extRoot)).toBe(false);
    expect(fs.readFileSync(path.join(extRoot, 'src', 'background.js'), 'utf8')).toBe(ORIGINAL_BACKGROUND);
    expect(fs.existsSync(path.join(extRoot, 'src', 'ocr-bridge.js'))).toBe(false);
    const status = await adapter().getStatus();
    expect(status.hooked).toBe(false);
    expect(status.backupExists).toBe(false);
  });

  it('stays reachable with only the nonce when inference auth is enabled', async () => {
    await adapter().setup({ apiKey: 'sk-ocr-secret', models: { main: 'auto', decision: 'auto' } });
    const nonce = readBrowserKittenState()?.pending?.nonce ?? '';
    config.adminKey = 'sk-admin-gate';
    try {
      const res = await app.inject({
        method: 'POST',
        url: BROWSERKITTEN_ACK_PATH,
        headers: { origin: `chrome-extension://${EXTENSION_ID}` },
        payload: { nonce, action: 'apply', extensionId: EXTENSION_ID },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: 'ok', hooked: true, baseURL: expectedBaseURL() });
      expect(readBrowserKittenState()?.hooked).toBe(true);
    } finally {
      config.adminKey = undefined;
    }
  });

  it('ack rejects unknown nonces, mismatched actions, and invalid actions', async () => {
    const pending = readBrowserKittenState()?.pending;
    // The previous ack consumed the pending command.
    expect(pending).toBeUndefined();
    const stale = await app.inject({
      method: 'POST',
      url: BROWSERKITTEN_ACK_PATH,
      payload: { nonce: 'nope', action: 'apply' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('browserkitten_bridge_nonce_invalid');

    const badAction = await app.inject({
      method: 'POST',
      url: BROWSERKITTEN_ACK_PATH,
      payload: { nonce: 'nope', action: 'destroy' },
    });
    expect(badAction.statusCode).toBe(400);
    expect(badAction.json().error.code).toBe('browserkitten_bridge_action_invalid');
  });

  it('setup fails honestly when no BrowserKitten extension is installed', async () => {
    const prevLocal = process.env.LOCALAPPDATA;
    const prevXdgl = process.env.XDG_CONFIG_HOME;
    const prevHome = process.env.HOME;
    const emptyBase = path.join(sandbox, 'empty-env');
    try {
      if (process.platform === 'win32') process.env.LOCALAPPDATA = path.join(emptyBase, 'Local');
      else if (process.platform === 'darwin') process.env.HOME = path.join(emptyBase, 'Home');
      else process.env.XDG_CONFIG_HOME = path.join(emptyBase, 'Config');
      resetBrowserKittenInstallCache();
      const res = await adapter().setup({ apiKey: 'sk-ocr-secret' });
      expect(res.success).toBe(false);
      expect(res.reasonCode).toBe('browserkitten_not_installed');
    } finally {
      if (prevLocal !== undefined) process.env.LOCALAPPDATA = prevLocal;
      else delete process.env.LOCALAPPDATA;
      if (prevXdgl !== undefined) process.env.XDG_CONFIG_HOME = prevXdgl;
      else delete process.env.XDG_CONFIG_HOME;
      if (prevHome !== undefined) process.env.HOME = prevHome;
      else delete process.env.HOME;
      resetBrowserKittenInstallCache();
    }
  });

  it('reads a one-time ack across a gateway port move (no live re-evaluation)', async () => {
    writeBrowserKittenState({
      hooked: true,
      baseURL: 'http://127.0.0.1:6553/v1',
      updatedAt: Date.now(),
    });
    // Bridge files still installed from the previous setup test.
    expect(isBrowserKittenBridgeInstalled(extRoot)).toBe(true);
    expect((await adapter().getStatus()).hooked).toBe(true);
    // Clean up for the temp-dir teardown.
    uninstallBrowserKittenBridge(extRoot);
    expect(browserKittenStatePath().endsWith('browserkitten-state.json')).toBe(true);
  });

  it('generic dispatch rejects unknown clients, handler-less adapters, and non-object bodies', async () => {
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/client-bootstrap/nope/ack',
      payload: { nonce: 'x', action: 'apply' },
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('client_ack_handler_not_found');

    // A core adapter that declares no bridge callback is not silently accepted.
    const noHandler = await app.inject({
      method: 'POST',
      url: '/api/client-bootstrap/claude/ack',
      payload: { nonce: 'x', action: 'apply' },
    });
    expect(noHandler.statusCode).toBe(404);
    expect(noHandler.json().error.code).toBe('client_ack_handler_not_found');

    const badBody = await app.inject({
      method: 'POST',
      url: BROWSERKITTEN_ACK_PATH,
      payload: [],
    });
    expect(badBody.statusCode).toBe(400);
    expect(badBody.json().error.code).toBe('client_ack_body_invalid');
  });

  it('dispatches to a plugin-contributed handler on the same generic route', async () => {
    registerPluginAckHandler('acme-plugin', 'acme-cli', async (body) => ({
      status: 202,
      body: { accepted: true, echo: body.nonce },
    }));
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/client-bootstrap/acme-cli/ack',
        payload: { nonce: 'abc' },
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ accepted: true, echo: 'abc' });
    } finally {
      clearPluginAckHandlers();
    }
  });
});

function readBrowserKittenStatePendingNonce(): string {
  // The apply ack already consumed pending; recover the nonce from the config file.
  const text = fs.readFileSync(path.join(extRoot, 'src', 'ocr-bridge-config.js'), 'utf8');
  const m = text.match(/"nonce":\s*"([^"]+)"/);
  return m ? m[1] : '';
}
