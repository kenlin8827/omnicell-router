import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runLauncherScript, type LauncherRunResult } from '../../src/cli/clients/launcher.js';
import { testAdapterHost } from '../helpers/adapter-host.js';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import { pemBundleContainsCa } from '../../src/ingress-proxy/ca-trust.js';
import { getEnvPaths } from '../../src/config/env.js';
import { currentYaml } from '../helpers/current-config.js';

// The plugin sources live in a gitignored dev tree (a separate repository), so a
// fresh checkout has no `plugins/cursor-gateway`. A static import cannot be
// conditional — the file would fail at module load — so the package is loaded
// only when its directory exists. Bun's `node:test` compat layer ignores a
// `skip` option, so the plugin-dependent blocks are not registered at all when
// it is missing; `src!` below is therefore only ever reached through `d`.
const pluginDir = path.resolve(import.meta.dirname, '../../../plugins/cursor-gateway');
const src = fs.existsSync(pluginDir) ? await import('../../../plugins/cursor-gateway/adapter.js') : null;
/** Register a plugin-dependent block only when the package is present. */
const d = src ? describe : null;

/**
 * Cursor's per-app hook has TWO proxy surfaces: Chromium's `--proxy-server`
 * flag and the lowercase http(s)_proxy env vars read by Electron's Node/gRPC
 * transports. The launcher must carry both, trust the OCR CA on the Node side
 * (bundled Mozilla roots, not the OS store) and keep loopback out of the hop.
 * These are pure script assertions — no Cursor install, no live proxy — plus
 * one behavioural setup case for the POSIX exec bit.
 */

const base = {
  binary: 'C:\\Apps\\Cursor.exe',
  port: 4555,
  caPath: 'C:\\ocr\\ingress-proxy\\ca.pem',
};

const PROXY_URL = `http://127.0.0.1:${base.port}`;

/** The package's adapter, wired to the real host seams (sandboxed OCR_HOME). */
const adapter = () => {
  const { CursorProxyClientAdapter } = src!;
  return new CursorProxyClientAdapter(testAdapterHost());
};

/** Launcher path in the CURRENT sandbox (the hook derives it from the host). */
const launcher = (): string => src!.launcherPath(getOcrHomeDir());
/** Retired CLI launcher (0.4.0 and earlier): only setup/teardown still touch it. */
const legacyAgentLauncher = (): string =>
  path.join(path.dirname(launcher()), `${process.platform === 'win32' ? 'cursor-agent-launcher.cmd' : process.platform === 'darwin' ? 'cursor-agent-launcher.command' : 'cursor-agent-launcher.sh'}`);

/**
 * Run one DECLARED launch verb — the same resolution `ocr cursor` does, so a
 * verb that is missing/mis-scripted fails here instead of in a user's shell.
 */
async function runVerb(verb: string, argv: string[] = []): Promise<LauncherRunResult> {
  const hit = adapter().launchVerbs().find((v) => v.verb === verb);
  assert.ok(hit, `no '${verb}' launch verb declared`);
  return runLauncherScript(hit.script, argv, hit.detached, hit.missingHint);
}

type ScriptLineKind = 'preamble' | 'comment' | 'env' | 'launch' | 'stray';

/** win32: `@echo off` + `setlocal`, two REM lines, four env lines, launch. */
const WIN32_SEQUENCE: ScriptLineKind[] = ['preamble', 'preamble', 'comment', 'comment', 'env', 'env', 'env', 'env', 'launch'];
/** POSIX: the shebang, two comments, five env lines, launch. */
const POSIX_SEQUENCE: ScriptLineKind[] = ['preamble', 'comment', 'comment', 'env', 'env', 'env', 'env', 'env', 'launch'];

/** The platform's own line ending: the generator joins on it, so a script that
 *  mixed endings would break cmd.exe / a POSIX shell — not just this test. */
function lineEnding(platform: NodeJS.Platform): string {
  return platform === 'win32' ? '\r\n' : '\n';
}

/** The script's statements, split on the platform's line ending. The generator
 *  terminates its join with one line ending, so trailing blanks are dropped. */
function statements(script: string, platform: NodeJS.Platform): string[] {
  const lines = script.split(lineEnding(platform));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Classify one generated line by SHAPE. Comment TEXT is deliberately not
 *  pinned (rewording a REM must not fail a contract test), but anything that is
 *  none of the known shapes is `stray` — which is the check an `includes()`
 *  over the whole script can never make. */
function classify(line: string, platform: NodeJS.Platform): ScriptLineKind {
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

/** Ordered `set` / `export` assignments, with name and value split apart. */
function envAssignments(script: string, platform: NodeJS.Platform): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  for (const line of statements(script, platform)) {
    if (classify(line, platform) !== 'env') continue;
    const match = platform === 'win32' ? /^set "([^=]+)=(.*)"$/.exec(line) : /^export ([^=]+)="(.*)"$/.exec(line);
    assert.ok(match, `an env line must be fully quoted: ${line}`);
    out.push({ name: match[1], value: match[2] });
  }
  return out;
}

/** No env name may be assigned twice. Windows' env block is case-insensitive
 *  (`no_proxy` IS `NO_PROXY` there); POSIX is not, and needs both spellings. */
function assertUniqueEnvNames(script: string, platform: NodeJS.Platform): void {
  const names = envAssignments(script, platform).map((a) => (platform === 'win32' ? a.name.toLowerCase() : a.name));
  assert.deepEqual(names, [...new Set(names)], `duplicate env assignment in: ${names.join(', ')}`);
}

/** The script's statement SEQUENCE, by kind. A stray line is anything that
 *  shifts it: one extra statement, a moved env block, a launch that is not
 *  last. Comment TEXT stays free, the COUNT does not — a launcher script is a
 *  fixed shape and one extra line is one extra thing cmd.exe / sh will run. */
function assertStatementSequence(script: string, platform: NodeJS.Platform, expected: ScriptLineKind[]): void {
  assert.deepEqual(statements(script, platform).map((line) => classify(line, platform)), expected);
}

/** The ONE launch line of a script: exactly one statement may start the app and
 *  it must be the LAST statement — a forwarding suffix that landed in an
 *  earlier statement (or inside a quoted argument) never sees the caller's
 *  args. */
function launchStatement(script: string, platform: NodeJS.Platform): string {
  const all = statements(script, platform);
  const stray = all.filter((line) => classify(line, platform) === 'stray');
  assert.deepEqual(stray, [], `no unrecognised statement expected: ${stray.join(' | ')}`);
  const launches = all.filter((line) => classify(line, platform) === 'launch');
  assert.equal(launches.length, 1, `exactly one launch line expected, got: ${launches.join(' | ')}`);
  assert.equal(all[all.length - 1], launches[0], `the launch line must be the last statement: ${all.join(' | ')}`);
  return launches[0];
}

/** A binary as a regex, quoted: the launcher must quote it so a path with a
 *  space cannot split the command. */
function quotedBinary(binary: string): RegExp {
  return new RegExp(`"${binary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`);
}

/** The launch line's SHAPE, asserted on that single line (never as a substring
 *  of the whole file): quoted binary, the Chromium flag naming the gateway, and
 *  the platform's argument-forwarding suffix as the line's tail. */
function assertLaunchShape(line: string, platform: NodeJS.Platform, binary: string): void {
  assert.match(line, quotedBinary(binary), `the binary must be quoted on the launch line: ${line}`);
  assert.match(line, /--proxy-server=http:\/\/127\.0\.0\.1:4555(?!\d)/, `the gateway must be the Chromium proxy: ${line}`);
  assert.match(line, /--proxy-bypass-list="localhost;127\.0\.0\.1;\[::1\]"/, `Chromium must bypass loopback: ${line}`);
  assert.ok(!line.includes('<-loopback>'), `<-loopback> subtracts the implicit bypass and forces loopback through the proxy: ${line}`);
  assert.match(line, platform === 'win32' ? / %\*$/ : / "\$@"(?: |$)/, `the forwarding suffix must end the launch line: ${line}`);
}

/** The exact win32 env contract, in order: the CA, both proxy spellings, and
 *  ONE case-insensitive `NO_PROXY`. */
function win32Env(): { name: string; value: string }[] {
  const { CURSOR_NO_PROXY } = src!;
  return [
    { name: 'NODE_EXTRA_CA_CERTS', value: base.caPath },
    { name: 'https_proxy', value: PROXY_URL },
    { name: 'http_proxy', value: PROXY_URL },
    { name: 'NO_PROXY', value: CURSOR_NO_PROXY },
  ];
}

/** The POSIX env contract: the same lines plus the lowercase `no_proxy`, which
 *  a case-sensitive shell needs alongside the uppercase one. */
function posixEnv(caPath: string): { name: string; value: string }[] {
  const { CURSOR_NO_PROXY } = src!;
  return [
    { name: 'NODE_EXTRA_CA_CERTS', value: caPath },
    { name: 'https_proxy', value: PROXY_URL },
    { name: 'http_proxy', value: PROXY_URL },
    { name: 'NO_PROXY', value: CURSOR_NO_PROXY },
    { name: 'no_proxy', value: CURSOR_NO_PROXY },
  ];
}

d?.('Cursor launcher scripts', () => {
  const { buildCursorLaunchers, CURSOR_NO_PROXY } = src!;
  it('win32 carries the Chromium flag, the Node env and the loopback bypass', () => {
    const { main } = buildCursorLaunchers({ platform: 'win32', ...base });

    assertStatementSequence(main, 'win32', WIN32_SEQUENCE);
    assert.deepEqual(envAssignments(main, 'win32'), win32Env());
    assertUniqueEnvNames(main, 'win32');
    assertLaunchShape(launchStatement(main, 'win32'), 'win32', base.binary);
    assert.ok(!main.includes('export '), 'a win32 script must not carry POSIX exports');
  });

  it('win32 scopes the env to the launcher', () => {
    const { main } = buildCursorLaunchers({ platform: 'win32', ...base });
    // `setlocal` as the first statement after `@echo off`: without it the
    // `set` lines rewrite the CALLING shell's proxy env and echo state.
    assert.deepEqual(statements(main, 'win32').slice(0, 2), ['@echo off', 'setlocal']);
  });

  it('win32 sets ONE no_proxy variable — the env block is case-insensitive', () => {
    const { main } = buildCursorLaunchers({ platform: 'win32', ...base });
    const noProxy = envAssignments(main, 'win32').filter((a) => a.name.toLowerCase() === 'no_proxy');
    assert.deepEqual(noProxy, [{ name: 'NO_PROXY', value: CURSOR_NO_PROXY }]);
  });

  it('posix exports the same contract, in BOTH no_proxy spellings', () => {
    const caPath = '/home/u/.omnicell-router/ingress-proxy/ca.pem';
    const { main } = buildCursorLaunchers({ platform: 'linux', binary: '/opt/cursor/cursor', port: 4555, caPath });

    assertStatementSequence(main, 'linux', POSIX_SEQUENCE);
    assert.deepEqual(envAssignments(main, 'linux'), posixEnv(caPath));
    assertUniqueEnvNames(main, 'linux');
    // Linux `.sh` is terminal-launched by design: `exec` keeps it in the
    // foreground so its exit status is the caller's.
    const launch = launchStatement(main, 'linux');
    assert.match(launch, /^exec /, `linux must exec in the foreground: ${launch}`);
    assertLaunchShape(launch, 'linux', '/opt/cursor/cursor');
    assert.ok(!main.includes('nohup'));
    assert.ok(!main.includes('set '));
    assert.ok(!main.includes('setlocal'));
  });

  it('posix quotes the values so a path with a space survives', () => {
    const caPath = '/Users/Jane Doe/.omnicell-router/ingress-proxy/ca.pem';
    const { main } = buildCursorLaunchers({
      platform: 'darwin',
      binary: '/Applications/Cursor.app/Contents/MacOS/Cursor',
      port: 4555,
      caPath,
    });

    // An unquoted `export K=v` truncates at the first space — a macOS home
    // directory with a space would silently point Node at the wrong CA file.
    // The parsed value keeping the WHOLE path is what the quoting buys.
    assert.deepEqual(envAssignments(main, 'darwin'), posixEnv(caPath));
    assertUniqueEnvNames(main, 'darwin');
  });

  it('darwin carries the same env contract through a .command body', () => {
    const caPath = '/Users/u/.omnicell-router/ingress-proxy/ca.pem';
    const binary = '/Applications/Cursor.app/Contents/MacOS/Cursor';
    const { main } = buildCursorLaunchers({
      platform: 'darwin',
      binary,
      port: 4555,
      caPath,
    });

    assert.equal(statements(main, 'darwin')[0], '#!/bin/sh');
    assertStatementSequence(main, 'darwin', POSIX_SEQUENCE);
    assert.deepEqual(envAssignments(main, 'darwin'), posixEnv(caPath));
    assertUniqueEnvNames(main, 'darwin');
    // The `.command` runs in a Terminal window: Cursor is detached (`nohup … &`)
    // so closing that window does not SIGHUP it.
    const launch = launchStatement(main, 'darwin');
    assert.match(launch, /^nohup /, `darwin must detach: ${launch}`);
    assertLaunchShape(launch, 'darwin', binary);
    assert.match(launch, />\/dev\/null 2>&1 &$/, `the detached launch must not hold the terminal: ${launch}`);
    assert.ok(!main.includes('exec "'));
  });
});

d?.('Cursor adapter teardown', () => {
  it('removes the launcher AND a retired CLI launcher left by an older release', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-cursor-launcher-'));
    const previous = process.env.OCR_HOME;
    process.env.OCR_HOME = home;
    try {
      // The live launcher comes from the exported helper (its filename is the
      // adapter's contract); the CLI one is the RETIRED name, which teardown
      // must still sweep so an upgrade leaves no dead artifact behind.
      const files = [launcher(), legacyAgentLauncher()];
      for (const file of files) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'managed');
      }

      const result = await adapter().teardown();

      assert.equal(result.success, true);
      for (const file of files) assert.equal(fs.existsSync(file), false);
    } finally {
      if (previous === undefined) delete process.env.OCR_HOME;
      else process.env.OCR_HOME = previous;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

d?.('Cursor adapter status', () => {
  it('names the launcher as the owned artifact and reports it present', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-cursor-status-'));
    const previous = {
      OCR_HOME: process.env.OCR_HOME,
      CURSOR_BIN: process.env.CURSOR_BIN,
    };
    process.env.OCR_HOME = home;
    // Pin the binary so detection never depends on the host machine.
    const binary = path.join(home, 'Cursor');
    fs.writeFileSync(binary, '');
    process.env.CURSOR_BIN = binary;
    try {
      fs.mkdirSync(path.dirname(launcher()), { recursive: true });
      fs.writeFileSync(launcher(), 'managed');

      const status = await adapter().getStatus();

      assert.equal(status.configPath, launcher());
      assert.equal(status.exists, true);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('flags a launcher whose embedded proxy port no longer matches the live ingress proxy', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-cursor-stale-port-'));
    const binary = path.join(home, 'Cursor');
    fs.writeFileSync(binary, '');
    const previousBin = process.env.CURSOR_BIN;
    process.env.CURSOR_BIN = binary;
    try {
      const { CursorProxyClientAdapter, buildCursorLaunchers, launcherPath, launcherPort } = src!;
      const file = launcherPath(home);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const script = buildCursorLaunchers({
        platform: process.platform,
        binary,
        port: 4555,
      }).main;
      fs.writeFileSync(file, script);
      assert.equal(launcherPort(file), 4555);

      const host = {
        ...testAdapterHost(),
        ocrHome: () => home,
        ingressProxy: () => ({ url: 'http://127.0.0.1:4666', port: 4666, caPath: path.join(home, 'ca.pem') }),
        ingressProxyStatus: () => ({ running: true, port: 4666 }),
        caTrust: async () => ({ trusted: true as const }),
        probeVersion: async () => '3.32.0',
      };
      const status = await new CursorProxyClientAdapter(host).getStatus();
      assert.equal(status.exists, true);
      assert.equal(status.hooked, false);
      assert.match(status.details, /4555.*4666/);
    } finally {
      if (previousBin === undefined) delete process.env.CURSOR_BIN;
      else process.env.CURSOR_BIN = previousBin;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

/**
 * Setup writes real files, so its file-system contract needs a real run: the
 * per-file sandbox OCR_HOME gets a config with `ingressProxy` enabled and a CA
 * on disk, and both binaries are pinned through the adapters' env overrides.
 * POSIX only — Windows has no exec bit.
 */
if (process.platform !== 'win32') {
  d?.('Cursor adapter setup (POSIX)', () => {
    /** Point the adapter at a sandboxed ingress proxy; returns the restore fn. */
    const setupSandbox = (): (() => void) => {
      const configPath = getEnvPaths().configPath;
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-cursor-setup-'));
      const caDir = path.join(home, 'ingress-proxy');
      fs.mkdirSync(caDir, { recursive: true });
      fs.writeFileSync(path.join(caDir, 'ca.pem'), 'test-ca');
      const binary = path.join(home, 'Cursor');
      fs.writeFileSync(binary, '');

      const original = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null;
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(
        configPath,
        currentYaml([
          'schemaVersion: 3',
          'client:',
          '  ingressProxy:',
          '    enabled: true',
          `    caDir: ${JSON.stringify(caDir)}`,
          '    rules: [{match: "*", ingress: intercept, egress: proxy}]',
          '',
        ].join('\n'))
      );
      const previous = {
        CURSOR_BIN: process.env.CURSOR_BIN,
      };
      process.env.CURSOR_BIN = binary;

      return () => {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        if (original === null) fs.rmSync(configPath, { force: true });
        else fs.writeFileSync(configPath, original);
        fs.rmSync(home, { recursive: true, force: true });
      };
    };

    it('re-applies the exec bit and sweeps the retired CLI launcher', async () => {
      const restore = setupSandbox();
      try {
        const target = launcher();
        fs.mkdirSync(path.dirname(target), { recursive: true });
        // 0644: what a restored backup / a copy / an older build leaves behind.
        fs.writeFileSync(target, 'stale', 'utf8');
        fs.chmodSync(target, 0o644);
        assert.equal(fs.statSync(target).mode & 0o111, 0, 'precondition: the launcher is not executable');
        // The 0.4.0 CLI launcher must not survive an upgrade.
        fs.mkdirSync(path.dirname(legacyAgentLauncher()), { recursive: true });
        fs.writeFileSync(legacyAgentLauncher(), 'retired');

        const result = await adapter().setup();

        assert.equal(result.success, true);
        assert.notEqual(fs.statSync(target).mode & 0o111, 0, 'the launcher must be executable after setup');
        assert.ok(fs.readFileSync(target, 'utf8').startsWith('#!/bin/sh'));
        assert.equal(fs.existsSync(legacyAgentLauncher()), false, 'a retired CLI launcher must be swept by setup');
      } finally {
        restore();
      }
    });
  });
}

describe('CA bundle probe', () => {
  const body = 'TUlJQ3RBSVNBREJBR0NTcUdTSWIzRFFFSEJxQ0NBd0F3Z2dM';
  const pem = `-----BEGIN CERTIFICATE-----\n${body.slice(0, 32)}\n${body.slice(32)}\n-----END CERTIFICATE-----\n`;

  it('matches the same certificate across PEM line wrapping', () => {
    const bundle = `-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----\n${pem.replace(/\n/g, '\r\n')}`;
    assert.equal(pemBundleContainsCa(bundle, pem), true);
  });

  it('does not match a different certificate body', () => {
    const other = '-----BEGIN CERTIFICATE-----\nREVG\n-----END CERTIFICATE-----\n';
    assert.equal(pemBundleContainsCa(other, pem), false);
  });
});

d?.('ocr cursor passthrough', () => {
  /** Sandboxed OCR_HOME with the restore fn, mirroring the teardown fixture. */
  const withSandbox = async (fn: () => Promise<void>): Promise<void> => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-cursor-run-'));
    const previous = process.env.OCR_HOME;
    process.env.OCR_HOME = home;
    try {
      await fn();
    } finally {
      if (previous === undefined) delete process.env.OCR_HOME;
      else process.env.OCR_HOME = previous;
      fs.rmSync(home, { recursive: true, force: true });
    }
  };

  it('refuses to launch before setup wrote the launcher', async () => {
    await withSandbox(async () => {
      const ide = await runVerb('cursor');
      assert.equal(ide.ok, false);
      assert.match(ide.message ?? '', /ocr setup cursor-proxy/);
    });
  });

  it('publishes no cursor-agent verb — the CLI is relay-only', async () => {
    const hit = adapter().launchVerbs().find((v) => v.verb === 'cursor-agent');
    assert.equal(hit, undefined);
  });

  it('forwards the launcher exit code', async () => {
    await withSandbox(async () => {
      const p = launcher();
      fs.mkdirSync(path.dirname(p), { recursive: true });
      if (process.platform === 'win32') {
        fs.writeFileSync(p, '@echo off\r\nexit /b 7\r\n');
      } else {
        fs.writeFileSync(p, '#!/bin/sh\nexit 7\n');
        fs.chmodSync(p, 0o755);
      }

      const res = await runVerb('cursor');

      assert.equal(res.ok, false);
      assert.equal(res.code, 7);
    });
  });
});
