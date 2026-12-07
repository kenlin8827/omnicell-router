import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import { testAdapterHost } from '../helpers/adapter-host.js';

// The plugin sources live in a gitignored dev tree (a separate repository), so a
// fresh checkout has no `plugins/qoder-gateway`. A static import cannot be
// conditional — the file would fail at module load — so the package is loaded
// only when its directory exists. Bun's `node:test` compat layer ignores a
// `skip` option, so every block below registers only through `d`; `src!` is
// therefore never evaluated without the package.
const pluginDir = path.resolve(import.meta.dirname, '../../../plugins/qoder-gateway');
const src = fs.existsSync(pluginDir) ? await import('../../../plugins/qoder-gateway/adapter.js') : null;
/** Register a plugin-dependent block only when the package is present. */
const d = src ? describe : null;

/**
 * Qoder's hook has THREE proxy surfaces: Chromium's `--proxy-server`, the
 * lowercase http(s)_proxy vars read by the agent SDK's Node/undici fetch, and
 * `grpc_proxy`, which grpc-js consults FIRST for the chat channel. The launcher
 * must carry all three, trust the OCR CA on the Node side and keep loopback out
 * of the hop — these are pure script assertions (no Qoder install, no proxy).
 */

const base = {
  binary: 'C:\\Apps\\Qoder.exe',
  port: 4555,
  caPath: 'C:\\ocr\\ingress-proxy\\ca.pem',
};

const PROXY_URL = `http://127.0.0.1:${base.port}`;

type LineKind = 'preamble' | 'comment' | 'env' | 'launch' | 'stray';

function classify(line: string, platform: NodeJS.Platform): LineKind {
  if (platform === 'win32') {
    if (line === '@echo off' || line === 'setlocal') return 'preamble';
    if (/^REM /.test(line)) return 'comment';
    if (/^set "[A-Za-z_]\w*=/.test(line)) return 'env';
    if (/^start "/.test(line)) return 'launch';
    return 'stray';
  }
  if (line === '#!/bin/sh') return 'preamble';
  if (/^# /.test(line)) return 'comment';
  if (/^export [A-Za-z_]\w*=/.test(line)) return 'env';
  if (/^(?:exec|nohup) /.test(line)) return 'launch';
  return 'stray';
}

function statements(script: string, platform: NodeJS.Platform): string[] {
  const lines = script.split(platform === 'win32' ? '\r\n' : '\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}
function assignments(lines: string[], platform: NodeJS.Platform): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of lines) {
    const match = platform === 'win32' ? /^set "([A-Za-z_]\w*)=(.*)"$/ : /^export ([A-Za-z_]\w*)="(.*)"$/;
    const hit = match.exec(line);
    if (hit) out.set(hit[1], hit[2]);
  }
  return out;
}

d?.('qoder launcher — Windows', () => {
  const { buildQoderLauncher, QODER_NO_PROXY } = src!;
  const script = buildQoderLauncher({ platform: 'win32', ...base });
  const lines = statements(script, 'win32');

  it('uses cmd.exe preambles, CRLF and no stray statements', () => {
    assert.deepEqual(lines.slice(0, 2), ['@echo off', 'setlocal']);
    assert.equal(script.includes('\r\n'), true);
    assert.equal(script.replace(/\r\n/g, '').includes('\n'), false, 'every newline is CRLF');
    for (const line of lines) assert.notEqual(classify(line, 'win32'), 'stray', line);
  });

  it('routes Chromium through --proxy-server and the Node/gRPC transports through lowercase env', () => {
    const env = assignments(lines, 'win32');
    assert.equal(env.get('grpc_proxy'), PROXY_URL);
    assert.equal(env.get('https_proxy'), PROXY_URL);
    assert.equal(env.get('http_proxy'), PROXY_URL);
    assert.equal(env.get('NODE_EXTRA_CA_CERTS'), base.caPath);
    assert.equal(env.get('NO_PROXY'), QODER_NO_PROXY);
    // Windows env is case-insensitive: a second spelling would be a drift twin.
    assert.equal(env.has('no_proxy'), false);
    assert.match(lines.find((line) => classify(line, 'win32') === 'launch') ?? '', /--proxy-server=http:\/\/127\.0\.0\.1:4555/);
  });

  it('keeps loopback out of the proxy hop', () => {
    for (const host of ['localhost', '127.0.0.1', '::1']) assert.equal(QODER_NO_PROXY.includes(host), true);
  });
});

d?.('qoder launcher — no credential in the URL', () => {
  const { buildQoderLauncher, buildQoderCliLauncher } = src!;
  it('never embeds a key: the proxy URL is plain loopback (ADR-0008 §3)', () => {
    const script = buildQoderLauncher({ platform: 'win32', ...base });
    assert.match(script, /--proxy-server=http:\/\/127\.0\.0\.1:4555/);
    assert.match(script, /grpc_proxy=http:\/\/127\.0\.0\.1:4555/);
    assert.match(script, /https_proxy=http:\/\/127\.0\.0\.1:4555/);
    // No userinfo component anywhere — that is where a key would leak.
    assert.doesNotMatch(script, /@127\.0\.0\.1/);
  });

  it('the CLI launcher is plain loopback too', () => {
    const text = buildQoderCliLauncher({
      platform: 'linux',
      binary: '/usr/bin/qodercli',
      port: 4556,
    });
    assert.match(text, /https_proxy="?http:\/\/127\.0\.0\.1:4556/);
    assert.match(text, /grpc_proxy="?http:\/\/127\.0\.0\.1:4556/);
    assert.doesNotMatch(text, /@127\.0\.0\.1/);
  });
});

d?.('qoder launcher — POSIX', () => {
  const { buildQoderLauncher, QODER_NO_PROXY } = src!;
  it('exports grpc_proxy, both http(s)_proxy spellings and both no_proxy spellings', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const script = buildQoderLauncher({ platform, binary: '/opt/Qoder/qoder', ...base, caPath: undefined });
      const lines = statements(script, platform);
      assert.equal(lines[0], '#!/bin/sh');
      const env = assignments(lines, platform);
      assert.equal(env.get('grpc_proxy'), PROXY_URL);
      assert.equal(env.get('https_proxy'), PROXY_URL);
      assert.equal(env.get('http_proxy'), PROXY_URL);
      assert.equal(env.get('NO_PROXY'), QODER_NO_PROXY);
      assert.equal(env.get('no_proxy'), QODER_NO_PROXY);
      assert.equal(env.has('NODE_EXTRA_CA_CERTS'), false, 'no CA path passed, no CA export');
      for (const line of lines) assert.notEqual(classify(line, platform), 'stray', line);
    }
  });

  it('detaches on macOS so closing the terminal window cannot kill Qoder', () => {
    const mac = buildQoderLauncher({ platform: 'darwin', binary: '/Applications/Qoder.app/Contents/MacOS/Qoder', ...base });
    assert.match(mac, /^nohup .* &$/m);
    const linux = buildQoderLauncher({ platform: 'linux', binary: '/opt/Qoder/qoder', ...base });
    assert.match(linux, /^exec /m);
  });
});

d?.('qoder launcher path', () => {
  const { launcherPathFor, cliLauncherPathFor, QODER_EDITIONS } = src!;
  it('one launcher pair per edition under the OCR home clients directory', () => {
    const intl = QODER_EDITIONS.find((edition) => edition.id === 'qoder')!;
    const cn = QODER_EDITIONS.find((edition) => edition.id === 'qoder-cn')!;
    const home = getOcrHomeDir();
    const stem = (file: string): string => file.split(/[\\/]/).pop() ?? '';
    assert.match(stem(launcherPathFor(home, intl)), /^qoder-launcher\.(cmd|sh|command)$/);
    assert.match(stem(cliLauncherPathFor(home, intl)), /^qoder-cli-launcher\.(cmd|sh|command)$/);
    assert.match(stem(launcherPathFor(home, cn)), /^qoder-cn-launcher\.(cmd|sh|command)$/);
    assert.match(stem(cliLauncherPathFor(home, cn)), /^qoder-cn-cli-launcher\.(cmd|sh|command)$/);
  });
});

/**
 * The client only refreshes a catalog that EXISTS but is stale; deleting it
 * makes `get_models` return an empty list forever. Setup must therefore
 * backdate, never rename, and must undo renames left by older builds.
 */
d?.('qoder model catalog freshness', () => {
  const { countFreshCatalogs, staleModelCatalog } = src!;
  it('backdates catalog-v<N> in place and leaves everything else alone', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-home-'));
    const uid = path.join(home, '.models', 'uid-1');
    fs.mkdirSync(path.join(uid, 'external-providers'), { recursive: true });
    fs.writeFileSync(path.join(uid, 'catalog-v7'), '{"app":[]}');
    fs.writeFileSync(path.join(uid, 'notes.txt'), 'keep');
    fs.writeFileSync(path.join(uid, 'external-providers', 'catalog-v7-abc'), 'keep');

    assert.equal(countFreshCatalogs(home), 1, 'just written, so fresh');
    const staled = staleModelCatalog(home);
    assert.deepEqual(staled, [path.join(uid, 'catalog-v7')]);
    assert.equal(countFreshCatalogs(home), 0, 'the client now refreshes in the background');
    assert.equal(fs.existsSync(path.join(uid, 'catalog-v7')), true, 'the file must stay readable');
    assert.equal(fs.readFileSync(path.join(uid, 'catalog-v7'), 'utf8'), '{"app":[]}');
    assert.equal(fs.existsSync(path.join(uid, 'notes.txt')), true);
    assert.equal(fs.existsSync(path.join(uid, 'external-providers', 'catalog-v7-abc')), true);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('a missing data home is not an error', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-empty-'));
    assert.equal(countFreshCatalogs(home), 0);
    assert.deepEqual(staleModelCatalog(home), []);
    fs.rmSync(home, { recursive: true, force: true });
  });
});

/**
 * Two launchers, two trust stories. The desktop (Electron) daemon drops
 * NODE_OPTIONS and ignores NODE_EXTRA_CA_CERTS, so its script disables
 * verification for that process; qodercli is plain Node and can use the clean
 * system-root switch.
 */
d?.('qoder CLI launcher', () => {
  const { buildQoderCliLauncher, QODER_NO_PROXY, buildQoderLauncher, detectQoderCliFor, QODER_EDITIONS } = src!;
  it('runs qodercli with argv passthrough and the clean system-CA switch', () => {
    const text = buildQoderCliLauncher({
      platform: 'win32',
      binary: 'C:\\npm\\qodercli.cmd',
      port: 4556,
      caPath: 'C:\\ca.pem',
    });
    assert.match(text, /NODE_OPTIONS=--use-system-ca/);
    assert.match(text, /C:\\npm\\qodercli\.cmd/);
    assert.match(text, /call "C:\\npm\\qodercli\.cmd" %\*/, 'call keeps the caller cmd alive');
    assert.match(text, /exit \/b %ERRORLEVEL%/);
    assert.doesNotMatch(text, /NODE_TLS_REJECT_UNAUTHORIZED/, 'the CLI does not need verification disabled');
    assert.doesNotMatch(text, /--proxy-server/, 'the CLI reads http(s)_proxy, not a Chromium flag');
    assert.match(text, /https_proxy=http:\/\/127\.0\.0\.1:4556/);
    assert.match(text, /grpc_proxy=http:\/\/127\.0\.0\.1:4556/);
    assert.ok(text.includes(`NO_PROXY=${QODER_NO_PROXY}`));
  });

  it('the desktop launcher carries the daemon TLS workaround', () => {
    const text = buildQoderLauncher({ platform: 'win32', binary: 'C:\\Qoder.exe', port: 4556, caPath: 'C:\\ca.pem' });
    assert.match(text, /NODE_TLS_REJECT_UNAUTHORIZED=0/);
    assert.match(text, /--proxy-server=http:\/\/127\.0\.0\.1:4556/);
  });

  it('detects each edition CLI on PATH and honours the edition env override', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-cli-'));
    const intl = QODER_EDITIONS.find((edition) => edition.id === 'qoder')!;
    const cn = QODER_EDITIONS.find((edition) => edition.id === 'qoder-cn')!;
    const win = process.platform === 'win32';
    const intlStub = path.join(dir, win ? 'qodercli.cmd' : 'qodercli');
    const cnStub = path.join(dir, win ? 'qoderclicn.cmd' : 'qoderclicn');
    fs.writeFileSync(intlStub, '');
    fs.writeFileSync(cnStub, '');
    assert.equal(detectQoderCliFor(intl, { PATH: dir }), intlStub);
    assert.equal(detectQoderCliFor(cn, { PATH: dir }), cnStub);
    assert.equal(detectQoderCliFor(cn, { PATH: path.join(dir, 'nowhere') }), null);
    const override = path.join(dir, 'custom-cli');
    fs.writeFileSync(override, '');
    assert.equal(detectQoderCliFor(cn, { PATH: '', QODERCLICN_BIN: override }), override);
    assert.equal(detectQoderCliFor(intl, { PATH: '', QODERCLI_BIN: override }), override);
    assert.equal(detectQoderCliFor(cn, { PATH: '', QODERCLICN_BIN: path.join(dir, 'missing') }), null);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

d?.('qoder editions', () => {
  const { QODER_EDITIONS, qoderHomeFor } = src!;
  const byId = (id: string) => QODER_EDITIONS.find((edition) => edition.id === id)!;

  it('the CN edition carries the vendor constants', () => {
    const cn = byId('qoder-cn');
    assert.equal(cn.displayName, 'Qoder CN');
    assert.equal(cn.homeDirName, '.qoder-cn');
    assert.equal(cn.homeEnv, 'QODERCN_CONFIG_DIR');
    assert.equal(cn.cliName, 'qoderclicn');
    assert.equal(cn.binEnv, 'QODERCN_BIN');
    assert.deepEqual(cn.verbs, { app: 'qoder-cn', cli: 'qoder-cn-cli' });
  });

  it('each data home honours its OWN env var, never the other edition\u2019s', () => {
    assert.equal(qoderHomeFor(byId('qoder'), { QODER_HOME: path.join(os.tmpdir(), 'q-intl') }), path.join(os.tmpdir(), 'q-intl'));
    assert.equal(
      qoderHomeFor(byId('qoder-cn'), { QODERCN_CONFIG_DIR: path.join(os.tmpdir(), 'q-cn') }),
      path.join(os.tmpdir(), 'q-cn')
    );
    assert.equal(qoderHomeFor(byId('qoder-cn'), { QODER_HOME: path.join(os.tmpdir(), 'q-intl') }).endsWith('.qoder-cn'), true);
    assert.equal(qoderHomeFor(byId('qoder'), { QODERCN_CONFIG_DIR: path.join(os.tmpdir(), 'q-cn') }).endsWith('.qoder'), true);
  });
});

/**
 * The family contract (ADR-0017): ONE adapter, two products, and every action
 * scopes to the named `product` — hooking the CN edition must not touch the
 * international launcher, its data home, or vice versa.
 */
d?.('qoder family setup', () => {
  const { QoderProxyClientAdapter } = src!;
  const ENV_KEYS = ['QODER_BIN', 'QODERCN_BIN', 'QODERCLI_BIN', 'QODERCLICN_BIN', 'QODER_HOME', 'QODERCN_CONFIG_DIR'] as const;

  it('hooks only the named edition and backdates only its catalog home', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-family-'));
    const saved = new Map<string, string | undefined>();
    for (const key of ENV_KEYS) {
      saved.set(key, process.env[key]);
    }
    try {
      const ocrHome = path.join(root, 'ocr');
      const intlHome = path.join(root, 'home-intl');
      const cnHome = path.join(root, 'home-cn');
      const intlBin = path.join(root, 'Qoder.exe');
      const cnBin = path.join(root, 'Qoder CN.exe');
      fs.writeFileSync(intlBin, '');
      fs.writeFileSync(cnBin, '');
      const intlCatalog = path.join(intlHome, '.models', 'uid-intl', 'catalog-v7');
      const cnCatalog = path.join(cnHome, '.models', 'uid-cn', 'catalog-v7');
      for (const home of [intlHome, cnHome]) fs.mkdirSync(path.dirname(home === intlHome ? intlCatalog : cnCatalog), { recursive: true });
      fs.writeFileSync(intlCatalog, '{"app":[]}');
      fs.writeFileSync(cnCatalog, '{"app":[]}');
      const caPath = path.join(root, 'ca.pem');
      fs.writeFileSync(caPath, 'test-ca');

      process.env.QODER_BIN = intlBin;
      process.env.QODERCN_BIN = cnBin;
      process.env.QODER_HOME = intlHome;
      process.env.QODERCN_CONFIG_DIR = cnHome;

      const host = testAdapterHost({
        ocrHome: () => ocrHome,
        ingressProxy: () => ({ url: 'http://127.0.0.1:4555', port: 4555, caPath }),
        ingressProxyStatus: () => ({ running: true, port: 4555 }),
        caTrust: async () => ({ trusted: true }),
        probeVersion: async () => null,
      });
      const adapter = new QoderProxyClientAdapter(host);
      const ext = process.platform === 'win32' ? '.cmd' : process.platform === 'darwin' ? '.command' : '.sh';
      const intlLauncher = path.join(ocrHome, 'clients', `qoder-launcher${ext}`);
      const cnLauncher = path.join(ocrHome, 'clients', `qoder-cn-launcher${ext}`);
      const ageMs = (file: string): number => Date.now() - fs.statSync(file).mtimeMs;

      const cnOnly = await adapter.setup({ product: 'qoder-cn' });
      assert.equal(cnOnly.success, true, JSON.stringify(cnOnly));
      assert.equal(fs.existsSync(cnLauncher), true, 'the named edition launcher is written');
      assert.equal(fs.existsSync(intlLauncher), false, 'the un-named edition is untouched');
      assert.ok(ageMs(cnCatalog) > 24 * 60 * 60 * 1000, 'CN catalog backdated so the client refreshes');
      assert.ok(ageMs(intlCatalog) < 60_000, 'the international catalog home is untouched');

      const status = await adapter.getStatus();
      const ids = (status.products ?? []).map((product) => product.id).sort();
      assert.deepEqual(ids, ['qoder', 'qoder-cn']);
      const cn = status.products?.find((product) => product.id === 'qoder-cn')!;
      assert.equal(cn.displayName, 'Qoder CN');
      assert.equal(cn.hooked, true);
      const intl = status.products?.find((product) => product.id === 'qoder')!;
      assert.equal(intl.hooked, false, 'detected but not hooked');

      const all = await adapter.setup();
      assert.equal(all.success, true, JSON.stringify(all));
      assert.equal(fs.existsSync(intlLauncher), true, 'absent product hooks every detected edition');
      assert.ok(ageMs(intlCatalog) > 24 * 60 * 60 * 1000);

      const downCn = await adapter.teardown({ product: 'qoder-cn' });
      assert.equal(downCn.success, true);
      assert.equal(fs.existsSync(cnLauncher), false);
      assert.equal(fs.existsSync(intlLauncher), true, 'teardown of one edition keeps the other');

      const bad = await adapter.setup({ product: 'nope' });
      assert.equal(bad.success, false);
      assert.match(bad.message, /qoder, qoder-cn/);

      const downAll = await adapter.teardown();
      assert.equal(downAll.success, true);
      assert.equal(fs.existsSync(intlLauncher), false);
    } finally {
      for (const key of ENV_KEYS) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
