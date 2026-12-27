import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  GlobalProxyUnsupportedError,
  cleanupMachineProxySettings,
  darwinElevatedClearCommand,
  darwinPrivilegedClearScript,
  macDirtyServices,
  parseSystemdUserEnv,
  parseWinEnvProbe,
  sessionUserIsAdmin,
  setMachineCleanupDepsForTests,
  winElevatedCleanupCommand,
  winEnvCleanupPs,
  winPrivilegedCleanupCommand,
  type GnomeSnapshot,
  type MacServiceSnapshot,
  type MachineCleanupDeps,
} from '../../src/ingress-proxy/global-proxy.js';
import type { CapturedRun } from '../../src/egress-proxy/core-elevation.js';

/**
 * Deep cleanup (the Global Proxy page's "Reset proxy settings") is the one
 * place that wipes proxy leftovers OCR may never have set. It elevates ONLY
 * the platform-owned part, asks at most once per run, never asks when a
 * gateway already holds the privilege, and never prompts for something that
 * is not there. Every probe, launcher and write is injected here — a suite
 * must never raise a real consent dialog or touch the operator's settings.
 */

const cleanMac = (service: string): MacServiceSnapshot => ({
  service,
  web: { enabled: false, host: '', port: 0 },
  secure: { enabled: false, host: '', port: 0 },
  socks: { enabled: false, host: '', port: 0 },
  bypass: [],
});
const dirtyMac = (service: string): MacServiceSnapshot => ({
  ...cleanMac(service),
  web: { enabled: true, host: '127.0.0.1', port: 4555 },
});
const cleanGnome: GnomeSnapshot = {
  mode: 'none',
  http: { host: '', port: 0 },
  https: { host: '', port: 0 },
  ignoreHosts: [],
};
const dirtyGnome: GnomeSnapshot = { ...cleanGnome, mode: 'manual' };

const launcherNevers = (): never => {
  throw new Error('no consent launcher may run in this case');
};
describe('deep cleanup — pure shapes', () => {
  it('keeps every privileged script one line of single quotes so it survives as one ArgumentList element', () => {
    for (const script of [winEnvCleanupPs(['User']), winEnvCleanupPs(['Machine']), winPrivilegedCleanupCommand().args.at(-1) ?? '']) {
      assert.equal(/[\r\n]/.test(script), false, 'must be one line');
      assert.equal(script.includes('"'), false, 'no double quotes may cross the launcher boundary');
    }
    // The user-scope script never names Machine: the scopes are passed in.
    const userOnly = winEnvCleanupPs(['User']);
    assert.ok(userOnly.includes("'User'"));
    assert.ok(!userOnly.includes("'Machine'"));
    assert.ok(userOnly.includes('SetEnvironmentVariable'));
    // The privileged one-shot carries the WinHTTP reset too.
    assert.ok(winPrivilegedCleanupCommand().args.at(-1)?.includes('netsh winhttp reset proxy'));
  });

  it('the elevated launcher asks for one consent and reports the classifier line shape', () => {
    const launcher = winElevatedCleanupCommand();
    const ps = launcher.args.at(-1) ?? '';
    assert.ok(ps.includes('-Verb RunAs'));
    assert.ok(ps.includes('Start-Process'));
    assert.ok(ps.includes('ERR='));
    // The inner script rides as one quoted element with its quotes doubled
    // (the CRT/PowerShell one-element rule), never re-split on whitespace.
    const inner = winPrivilegedCleanupCommand().args.at(-1) ?? '';
    assert.ok(ps.includes('-ArgumentList'));
    assert.ok(ps.includes(inner.replace(/'/g, "''").slice(0, 80)));
  });

  it('parses the env probe and separates the scopes', () => {
    assert.deepEqual(parseWinEnvProbe("set|User|HTTP_PROXY\nset|Machine|NO_PROXY\n\ngarbage\nset|User|"), {
      user: ['HTTP_PROXY'],
      machine: ['NO_PROXY'],
    });
  });

  it('names only services that actually carry a proxy', () => {
    assert.deepEqual(macDirtyServices([cleanMac('Wi-Fi'), dirtyMac('Ethernet')]), ['Ethernet']);
    // A host without the flag still counts: an inert leftover is still cleared.
    assert.deepEqual(
      macDirtyServices([{ ...cleanMac('USB LAN'), secure: { enabled: false, host: '1.2.3.4', port: 8080 } }]),
      ['USB LAN'],
    );
  });

  it('classifies the macOS administrator group by word, not by substring', () => {
    assert.equal(sessionUserIsAdmin('staff admin everyone'), true);
    assert.equal(sessionUserIsAdmin('staff everyone'), false);
    // "administrator" is not the admin group.
    assert.equal(sessionUserIsAdmin('staff administrator'), false);
  });

  it('builds the macOS privileged script as quoted networksetup lines', () => {
    const script = darwinPrivilegedClearScript(['Wi-Fi', "Bob's LAN"]);
    assert.ok(script.includes("'networksetup' '-setwebproxystate' 'Wi-Fi' 'off'"));
    assert.ok(script.includes("'Bob'\\''s LAN'"), 'a quote in a service name is escaped, never interpolated');
    assert.equal(script.includes('\n'), false);

    const cmd = darwinElevatedClearCommand(script);
    assert.equal(cmd.command, 'osascript');
    assert.ok(cmd.args.at(-1)?.includes('with administrator privileges'));
    assert.ok(cmd.args.at(-1)?.includes('; exit 0'), 'a failed write must not read as a canceled dialog');
  });

  it('reads the systemd user environment for proxy names only', () => {
    assert.deepEqual(
      parseSystemdUserEnv('HTTP_PROXY=http://127.0.0.1:4555\nPATH=/usr/bin\nno_proxy=localhost\nEMPTY=\n'),
      ['HTTP_PROXY', 'no_proxy'],
    );
  });
});

describe('deep cleanup — Windows', () => {
  const winDeps = (over: Partial<MachineCleanupDeps>): MachineCleanupDeps => ({
    platform: 'win32',
    elevated: async () => false,
    canAsk: () => true,
    winInet: async () => false,
    runLauncher: launcherNevers,
    ...over,
  });

  it('clears user env and WinINET with no consent, and reports the privileged leftovers as skipped when the session cannot ask', async () => {
    const deps = winDeps({
      canAsk: () => false,
      run: async (_cmd, args) => {
        const script = args.at(-1) ?? '';
        if (script.includes("foreach($s in @('User'))")) return { stdout: 'removed|User|HTTP_PROXY', stderr: '' };
        if (script.includes("foreach($s in @('User','Machine'))")) return { stdout: 'set|Machine|HTTPS_PROXY', stderr: '' };
        return { stdout: 'Proxy Server(s) : 1.2.3.4:8080', stderr: '' };
      },
    });
    setMachineCleanupDepsForTests(deps);
    try {
      const result = await cleanupMachineProxySettings();
      assert.deepEqual(result.cleared, ['User HTTP_PROXY']);
      assert.deepEqual(result.skipped.sort(), ['Machine HTTPS_PROXY', 'WinHTTP']);
      assert.equal(result.elevation, 'unavailable');
      assert.deepEqual(result.failed, []);
      // Whatever is left behind comes with the command that finishes it.
      assert.equal(result.manual.length, 2);
      assert.ok(result.manual.some((c) => c.startsWith('powershell -NoProfile -Command')));
      assert.ok(result.manual.includes('netsh winhttp reset proxy'));
    } finally {
      setMachineCleanupDepsForTests(null);
    }
  });

  it('asks ONCE for machine env + WinHTTP, then reads the verdict back from the machine', async () => {
    let machine: string[] = ['HTTPS_PROXY'];
    let winhttp = 'Proxy Server(s) : 1.2.3.4:8080';
    const launches: string[][] = [];
    const deps = winDeps({
      run: async (_cmd, args) => {
        const script = args.at(-1) ?? '';
        if (script.includes("foreach($s in @('User'))")) return { stdout: '', stderr: '' };
        if (script.includes("foreach($s in @('User','Machine'))")) {
          return { stdout: machine.map((n) => `set|Machine|${n}`).join('\n'), stderr: '' };
        }
        return { stdout: winhttp, stderr: '' };
      },
      runLauncher: async (command) => {
        launches.push(command.args);
        // The elevated one-shot ran: the two privileged leftovers are gone.
        machine = [];
        winhttp = 'Direct access (no proxy server).';
        return { code: 0, stdout: 'EXIT=0', stderr: '', notFound: false };
      },
    });
    setMachineCleanupDepsForTests(deps);
    try {
      const result = await cleanupMachineProxySettings();
      assert.equal(launches.length, 1, 'one consent covers the whole batch');
      assert.ok(launches[0].at(-1)?.includes('-Verb RunAs'));
      assert.equal(result.elevation, 'granted');
      assert.deepEqual(result.cleared.sort(), ['Machine HTTPS_PROXY', 'WinHTTP']);
      assert.deepEqual(result.skipped, []);
      assert.deepEqual(result.failed, []);
      assert.deepEqual(result.manual, [], 'a clean machine offers no manual commands');
    } finally {
      setMachineCleanupDepsForTests(null);
    }
  });

  it('reports a declined consent as declined, leaves the items skipped, and never half-clears', async () => {
    const deps = winDeps({
      run: async (_cmd, args) => {
        const script = args.at(-1) ?? '';
        if (script.includes("foreach($s in @('User','Machine'))")) return { stdout: 'set|Machine|HTTP_PROXY', stderr: '' };
        if (script.includes("foreach($s in @('User'))")) return { stdout: '', stderr: '' };
        return { stdout: 'Direct access (no proxy server).', stderr: '' };
      },
      runLauncher: async () => ({
        code: 1,
        stdout: 'ERR=-2147023673|NATIVE=1223|TYPE=System.ComponentModel.Win32Exception|canceled by the user',
        stderr: '',
        notFound: false,
      }),
    });
    setMachineCleanupDepsForTests(deps);
    try {
      const result = await cleanupMachineProxySettings();
      assert.equal(result.elevation, 'declined');
      assert.deepEqual(result.skipped, ['Machine HTTP_PROXY']);
      assert.deepEqual(result.cleared, []);
      assert.deepEqual(result.failed, []);
      // WinHTTP was not set, so its command is NOT offered.
      assert.equal(result.manual.length, 1);
      assert.ok(result.manual[0].includes("'Machine'"));
    } finally {
      setMachineCleanupDepsForTests(null);
    }
  });

  it('never asks when nothing privileged is present', async () => {
    const deps = winDeps({
      run: async (_cmd, args) => {
        const script = args.at(-1) ?? '';
        if (script.includes("foreach($s in @('User','Machine'))")) return { stdout: '', stderr: '' };
        if (script.includes("foreach($s in @('User'))")) return { stdout: '', stderr: '' };
        return { stdout: 'Direct access (no proxy server).', stderr: '' };
      },
    });
    setMachineCleanupDepsForTests(deps);
    try {
      const result = await cleanupMachineProxySettings();
      assert.equal(result.elevation, 'none');
      assert.deepEqual(result.cleared, []);
      assert.deepEqual(result.skipped, []);
      assert.deepEqual(result.manual, []);
    } finally {
      setMachineCleanupDepsForTests(null);
    }
  });

  it('runs the privileged command directly when the gateway already holds the administrator', async () => {
    let machine: string[] = ['HTTP_PROXY'];
    const ran: string[] = [];
    const deps = winDeps({
      elevated: async () => true,
      canAsk: () => false,
      run: async (cmd, args) => {
        const script = args.at(-1) ?? '';
        ran.push(`${cmd} ${script}`);
        if (script === (winPrivilegedCleanupCommand().args.at(-1) ?? '')) {
          machine = [];
          return { stdout: '', stderr: '' };
        }
        if (script.includes("foreach($s in @('User','Machine'))")) {
          return { stdout: machine.map((n) => `set|Machine|${n}`).join('\n'), stderr: '' };
        }
        if (script.includes("foreach($s in @('User'))")) return { stdout: '', stderr: '' };
        return { stdout: 'Direct access (no proxy server).', stderr: '' };
      },
    });
    setMachineCleanupDepsForTests(deps);
    try {
      const result = await cleanupMachineProxySettings();
      assert.equal(result.elevation, 'granted');
      assert.deepEqual(result.cleared, ['Machine HTTP_PROXY']);
      assert.ok(ran.some((line) => line.includes('netsh winhttp reset proxy')));
    } finally {
      setMachineCleanupDepsForTests(null);
    }
  });
});

describe('deep cleanup — macOS and Linux', () => {
  it('macOS: an administrator clears directly, with no dialog', async () => {
    let dirty = true;
    let cleared: string[] = [];
    const deps: MachineCleanupDeps = {
      platform: 'darwin',
      elevated: async () => false,
      canAsk: launcherNevers,
      runLauncher: launcherNevers,
      run: async (cmd, args) => {
        if (cmd === 'launchctl') return { stdout: '', stderr: '' };
        if (cmd === 'id') return { stdout: 'staff admin everyone', stderr: '' };
        throw new Error(`unexpected ${args.join(' ')}`);
      },
      macSnapshots: async () => [dirty ? dirtyMac('Wi-Fi') : cleanMac('Wi-Fi')],
      macClearServices: async (services) => { cleared = services; dirty = false; },
    };
    setMachineCleanupDepsForTests(deps);
    try {
      const result = await cleanupMachineProxySettings();
      assert.deepEqual(cleared, ['Wi-Fi']);
      assert.deepEqual(result.cleared, ['macOS proxy']);
      assert.equal(result.elevation, 'none');
    } finally {
      setMachineCleanupDepsForTests(null);
    }
  });

  it('macOS: a non-administrator gets one authorization dialog for the whole service set', async () => {
    let dirty = true;
    const launches: string[][] = [];
    const deps: MachineCleanupDeps = {
      platform: 'darwin',
      elevated: async () => false,
      canAsk: () => true,
      run: async (cmd, args) => {
        if (cmd === 'launchctl') return { stdout: '', stderr: '' };
        if (cmd === 'id') return { stdout: 'staff everyone', stderr: '' };
        throw new Error(`unexpected ${args.join(' ')}`);
      },
      macSnapshots: async () => [dirty ? dirtyMac('Wi-Fi') : cleanMac('Wi-Fi'), dirty ? dirtyMac('Thunderbolt') : cleanMac('Thunderbolt')],
      runLauncher: async (command) => {
        launches.push(command.args);
        dirty = false;
        return { code: 0, stdout: '', stderr: '', notFound: false };
      },
    };
    setMachineCleanupDepsForTests(deps);
    try {
      const result = await cleanupMachineProxySettings();
      assert.equal(launches.length, 1, 'one dialog covers every service');
      const script = launches[0].at(-1) ?? '';
      assert.ok(script.includes('with administrator privileges'));
      assert.ok(script.includes('-setwebproxystate') && script.includes('Wi-Fi') && script.includes('Thunderbolt'));
      assert.equal(result.elevation, 'granted');
      assert.deepEqual(result.cleared, ['macOS proxy']);
      assert.deepEqual(result.manual, []);
    } finally {
      setMachineCleanupDepsForTests(null);
    }
  });

  it('macOS: a canceled dialog reads as declined and leaves the proxy skipped', async () => {
    const deps: MachineCleanupDeps = {
      platform: 'darwin',
      elevated: async () => false,
      canAsk: () => true,
      run: async (cmd) => {
        if (cmd === 'launchctl') return { stdout: '', stderr: '' };
        if (cmd === 'id') return { stdout: 'staff everyone', stderr: '' };
        return { stdout: '', stderr: '' };
      },
      macSnapshots: async () => [dirtyMac('Wi-Fi')],
      runLauncher: async () => ({ code: 1, stdout: '', stderr: 'execution error: User canceled. (-128)', notFound: false }),
    };
    setMachineCleanupDepsForTests(deps);
    try {
      const result = await cleanupMachineProxySettings();
      assert.equal(result.elevation, 'declined');
      assert.deepEqual(result.skipped, ['macOS proxy']);
      assert.deepEqual(result.cleared, []);
      // One line per dirty service, quoted, in the order the services came back.
      assert.equal(result.manual.length, 1);
      assert.ok(result.manual[0].includes("networksetup -setwebproxystate 'Wi-Fi' off"));
      assert.ok(result.manual[0].includes("networksetup -setsocksfirewallproxystate 'Wi-Fi' off"));
    } finally {
      setMachineCleanupDepsForTests(null);
    }
  });

  it('Linux: GNOME settings and the systemd user environment clear with NO consent at all', async () => {
    let gnomeCleared = 0;
    let env = 'HTTP_PROXY=http://127.0.0.1:4555\nPATH=/usr/bin';
    const deps: MachineCleanupDeps = {
      platform: 'linux',
      // Any attempt to consult the privilege or show a dialog is a failure:
      // nothing on Linux needs one.
      elevated: launcherNevers as unknown as () => Promise<boolean>,
      canAsk: launcherNevers,
      runLauncher: launcherNevers,
      gnomeSnapshot: async () => dirtyGnome,
      gnomeClearSettings: async () => { gnomeCleared += 1; },
      run: async (cmd, args) => {
        assert.equal(cmd, 'systemctl');
        if (args.includes('show-environment')) return { stdout: env, stderr: '' };
        if (args.includes('unset-environment')) {
          const names = args.slice(args.indexOf('unset-environment') + 1);
          env = env.split('\n').filter((line) => !names.includes(line.split('=')[0])).join('\n');
          return { stdout: '', stderr: '' };
        }
        throw new Error(`unexpected ${args.join(' ')}`);
      },
    };
    setMachineCleanupDepsForTests(deps);
    try {
      const result = await cleanupMachineProxySettings();
      assert.equal(gnomeCleared, 1);
      assert.equal(result.elevation, 'none');
      assert.deepEqual(result.cleared.sort(), ['GNOME proxy', 'HTTP_PROXY']);
      assert.deepEqual(result.failed, []);
      assert.deepEqual(result.manual, [], 'a clean Linux host needs no manual command');
    } finally {
      setMachineCleanupDepsForTests(null);
    }
  });

  it('refuses a platform with no deep cleanup at all', async () => {
    setMachineCleanupDepsForTests({ platform: 'freebsd' });
    try {
      await assert.rejects(() => cleanupMachineProxySettings(), (err: unknown) => err instanceof GlobalProxyUnsupportedError);
    } finally {
      setMachineCleanupDepsForTests(null);
    }
  });
});
