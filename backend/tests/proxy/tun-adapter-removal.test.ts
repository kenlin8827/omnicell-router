import { afterEach, describe, expect, test } from 'bun:test';
import { osCommandEnv } from '../../src/utils/run-command.js';
import { winArgumentList } from '../../src/egress-proxy/core-elevation.js';
import type { AddressableTunAdapter, TunAdapterList } from '../../src/ingress-proxy/global-tun.js';
import {
  TunAdapterRemovalError,
  parseRemovalRequest,
  removableCandidates,
  removeDisconnectedWintunAdapters,
  setTunAdapterRemovalDepsForTests,
  winElevatedRemovalCommand,
  winTunRemovalScript,
  type RemovalRunResult,
} from '../../src/ingress-proxy/tun-adapter-removal.js';

/**
 * Uninstalling the Wintun adapters earlier clients left behind. Nothing here
 * touches a machine: the listing, the privilege answer and the launcher are
 * all injected, and the cases pin the safety rules — nothing goes that was not
 * ticked and a tick only narrows a set recomputed inside the call, only a
 * strictly spelled device id crosses the consent, and the result is read back
 * from a fresh listing.
 */

const IDS = ['ROOT\\WINTUN\\0000', 'ROOT\\WINTUN\\0001'];

const leftover = (device: string, instanceId: string, over: Partial<AddressableTunAdapter> = {}): AddressableTunAdapter => ({
  device,
  description: 'Wintun Userspace Tunnel',
  status: 'disconnected',
  defaultRoute: false,
  kind: 'wintun',
  instanceId,
  removable: true,
  ...over,
});

/** What a machine keeps regardless of the removal: a capture in use and a TAP adapter. */
const IN_USE: AddressableTunAdapter[] = [
  {
    device: 'Meta',
    description: 'Meta Tunnel',
    status: 'connected',
    defaultRoute: true,
    own: true,
    kind: 'wintun',
    instanceId: 'SWD\\Wintun\\{0AFD3ED9-02C8-0811-124D-1682118B6574}',
  },
  { device: 'LetsTAP', description: 'TAP-Windows Adapter V9', status: 'disconnected', defaultRoute: false, kind: 'tap', instanceId: 'ROOT\\NET\\0000' },
];

/** A leftover that came back up before the click: connected, carrying traffic. */
const BACK_UP = { status: 'connected' as const, defaultRoute: true, removable: undefined };

const listing = (adapters: AddressableTunAdapter[]): TunAdapterList<AddressableTunAdapter> => ({ supported: true, adapters });

const GRANTED: RemovalRunResult = { code: 0, stdout: 'EXIT=0\r\n', stderr: '', notFound: false };
const DECLINED: RemovalRunResult = {
  code: 1,
  stdout: 'ERR=-2147023673|NATIVE=1223|TYPE=System.ComponentModel.Win32Exception|The operation was canceled by the user.\r\n',
  stderr: '',
  notFound: false,
};

/** Answers successive listings and records the launcher the gateway ran. */
function harness(opts: {
  listings: TunAdapterList<AddressableTunAdapter>[];
  run?: () => Promise<RemovalRunResult>;
  elevated?: boolean;
  canAsk?: boolean;
  platform?: NodeJS.Platform;
}) {
  const ran: Array<{ command: string; script: string }> = [];
  let listingsTaken = 0;
  setTunAdapterRemovalDepsForTests({
    platform: opts.platform ?? 'win32',
    elevated: async () => opts.elevated ?? false,
    canAsk: () => opts.canAsk ?? true,
    list: async () => {
      const next = opts.listings[Math.min(listingsTaken, opts.listings.length - 1)];
      listingsTaken += 1;
      return next;
    },
    run: async (command) => {
      ran.push({ command: command.command, script: command.args.at(-1) ?? '' });
      return (opts.run ?? (async () => GRANTED))();
    },
  });
  return { ran, listingsTaken: () => listingsTaken };
}

afterEach(() => setTunAdapterRemovalDepsForTests(null));

describe('the console selection', () => {
  test('is interface names, without duplicates', () => {
    expect(parseRemovalRequest(['本地连接', 'Meta', '本地连接'])).toEqual(['本地连接', 'Meta']);
  });

  test('is refused whole when it is not a selection: missing, empty, not an array, not a name, too many, too long', () => {
    expect(parseRemovalRequest(undefined)).toBeNull();
    expect(parseRemovalRequest([])).toBeNull();
    expect(parseRemovalRequest('本地连接')).toBeNull();
    expect(parseRemovalRequest(['本地连接', 7])).toBeNull();
    expect(parseRemovalRequest(['本地连接', ''])).toBeNull();
    expect(parseRemovalRequest(Array.from({ length: 65 }, (_, i) => `tun${i}`))).toBeNull();
    expect(parseRemovalRequest(['x'.repeat(257)])).toBeNull();
  });
});

describe('the administrator script', () => {
  test('is one line of single quotes, one pnputil call per device', () => {
    const script = winTunRemovalScript(IDS);
    expect(script).toBe(
      "$ErrorActionPreference = 'Continue'; $failed = 0; foreach ($id in @('ROOT\\WINTUN\\0000','ROOT\\WINTUN\\0001')) { pnputil.exe /remove-device $id *> $null; if ($LASTEXITCODE -ne 0) { $failed++ } }; exit $failed",
    );
    expect(script).not.toContain('"');
    expect(script).not.toContain('\n');
  });
});

describe('the launcher an unprivileged gateway runs', () => {
  test('asks for the consent once, waits, and hands the script over as ONE argument', () => {
    const command = winElevatedRemovalCommand(IDS);
    expect(command.command).toBe('powershell');
    const script = command.args.at(-1) ?? '';
    expect(script).toContain("-FilePath 'powershell.exe'");
    expect(script).toContain('-Verb RunAs -WindowStyle Hidden -Wait -PassThru');
    // CRT quoting on the way to the child: the whole script is one element of
    // the `-ArgumentList` array literal, itself spelled as a string literal.
    const element = winArgumentList(['-NoProfile', '-NonInteractive', '-Command', winTunRemovalScript(IDS)]);
    expect(script).toContain(`-ArgumentList ${element} `);
    expect(script).toContain('"EXIT=" + $p.ExitCode');
    expect(script).toContain('"ERR=" + $hr + "|NATIVE=" + $native');
    expect(Object.keys(command.env ?? {}).sort()).toEqual(Object.keys(osCommandEnv()).sort());
  });
});

describe('removeDisconnectedWintunAdapters', () => {
  test('uninstalls what was ticked in one consent and reports what a fresh listing shows gone', async () => {
    const h = harness({ listings: [listing([...IN_USE, leftover('本地连接', IDS[0]), leftover('本地连接 2', IDS[1])]), listing(IN_USE)] });
    const result = await removeDisconnectedWintunAdapters(['本地连接', '本地连接 2']);
    expect(result).toEqual({ removed: ['本地连接', '本地连接 2'], failed: [], skipped: [] });
    expect(h.ran).toHaveLength(1);
    expect(h.ran[0].script).toContain('-Verb RunAs');
    expect(h.ran[0].script).toContain("pnputil.exe /remove-device $id");
    // Inside the PowerShell string literal the script's own single quotes are doubled.
    expect(h.ran[0].script).toContain("''ROOT\\WINTUN\\0000''");
    expect(h.ran[0].script).toContain("''ROOT\\WINTUN\\0001''");
    // The capture in use and the TAP adapter never reach the command line:
    // asserted on fragments a launcher really spells that way — the GUID has
    // no backslash to escape, and the TAP id is matched by its tail.
    expect(h.ran[0].script).not.toContain('0AFD3ED9');
    expect(h.ran[0].script).not.toContain('NET\\0000');
    expect(h.listingsTaken()).toBe(2);
  });

  test('removes only what was ticked: an unticked leftover stays', async () => {
    const h = harness({
      listings: [listing([...IN_USE, leftover('本地连接', IDS[0]), leftover('本地连接 2', IDS[1])]), listing([...IN_USE, leftover('本地连接 2', IDS[1])])],
    });
    expect(await removeDisconnectedWintunAdapters(['本地连接'])).toEqual({ removed: ['本地连接'], failed: [], skipped: [] });
    expect(h.ran[0].script).toContain("''ROOT\\WINTUN\\0000''");
    expect(h.ran[0].script).not.toContain('WINTUN\\0001');
  });

  test('the tick only narrows a set recomputed inside the call: an adapter that came up since the console listed is never touched, and is reported as skipped', async () => {
    // The console saw three leftovers; by the time of the click the first one
    // is carrying traffic again. It is not a candidate any more.
    const h = harness({
      listings: [
        listing([...IN_USE, leftover('本地连接', IDS[0], BACK_UP), leftover('本地连接 2', IDS[1])]),
        listing([...IN_USE, leftover('本地连接', IDS[0], BACK_UP)]),
      ],
    });
    const result = await removeDisconnectedWintunAdapters(['本地连接', '本地连接 2']);
    expect(result).toEqual({ removed: ['本地连接 2'], failed: [], skipped: ['本地连接'] });
    expect(h.ran[0].script).toContain("''ROOT\\WINTUN\\0001''");
    expect(h.ran[0].script).not.toContain('WINTUN\\0000');
  });

  test('a ticked name that is no candidate — in use, a TAP adapter, or not on this machine — is skipped, never attempted', async () => {
    const h = harness({ listings: [listing([...IN_USE, leftover('本地连接', IDS[0])]), listing(IN_USE)] });
    const result = await removeDisconnectedWintunAdapters(['本地连接', 'Meta', 'LetsTAP', 'no such adapter']);
    expect(result).toEqual({ removed: ['本地连接'], failed: [], skipped: ['Meta', 'LetsTAP', 'no such adapter'] });
    expect(h.ran[0].script).toContain("''ROOT\\WINTUN\\0000''");
    expect(h.ran[0].script).not.toContain('0AFD3ED9');
    expect(h.ran[0].script).not.toContain('NET\\0000');
  });

  test('reports, from the machine, the devices the administrator could not remove', async () => {
    const h = harness({
      listings: [listing([...IN_USE, leftover('本地连接', IDS[0]), leftover('本地连接 2', IDS[1])]), listing([...IN_USE, leftover('本地连接 2', IDS[1])])],
      run: async () => ({ ...GRANTED, stdout: 'EXIT=1\r\n' }),
    });
    expect(await removeDisconnectedWintunAdapters(['本地连接', '本地连接 2'])).toEqual({ removed: ['本地连接'], failed: ['本地连接 2'], skipped: [] });
  });

  test('refuses, before asking anything, when nothing ticked is a candidate any more', async () => {
    const h = harness({ listings: [listing([...IN_USE, leftover('本地连接', IDS[0], BACK_UP)])] });
    const err = await removeDisconnectedWintunAdapters(['本地连接']).catch((e) => e);
    expect(err).toBeInstanceOf(TunAdapterRemovalError);
    expect(err.code).toBe('nothing-to-remove');
    expect(err.message).toContain('本地连接');
    expect(h.ran).toHaveLength(0);
    // No second listing: nothing ran, so there is no outcome to read back.
    expect(h.listingsTaken()).toBe(1);
  });

  test('a dismissed consent is the operator\'s answer: the launcher ran, nothing is read back as removed', async () => {
    const h = harness({
      listings: [listing([...IN_USE, leftover('本地连接', IDS[0])])],
      run: async () => DECLINED,
    });
    const err = await removeDisconnectedWintunAdapters(['本地连接']).catch((e) => e);
    expect(err).toBeInstanceOf(TunAdapterRemovalError);
    expect(err.code).toBe('elevation-declined');
    expect(h.ran).toHaveLength(1);
    // No second listing: a refusal has no outcome to read back.
    expect(h.listingsTaken()).toBe(1);
  });

  test('a session that cannot show the prompt, or a missing launcher, is unavailable — never "declined"', async () => {
    setTunAdapterRemovalDepsForTests({
      platform: 'win32',
      elevated: async () => false,
      canAsk: () => false,
      list: async () => listing([...IN_USE, leftover('本地连接', IDS[0])]),
      run: async () => GRANTED,
    });
    const noDialog = await removeDisconnectedWintunAdapters(['本地连接']).catch((e) => e);
    expect(noDialog.code).toBe('elevation-unavailable');

    setTunAdapterRemovalDepsForTests({
      platform: 'win32',
      elevated: async () => false,
      canAsk: () => true,
      list: async () => listing([...IN_USE, leftover('本地连接', IDS[0])]),
      run: async () => { throw Object.assign(new Error('spawn powershell ENOENT'), { code: 'ENOENT' }); },
    });
    const noLauncher = await removeDisconnectedWintunAdapters(['本地连接']).catch((e) => e);
    expect(noLauncher.code).toBe('elevation-unavailable');
    expect(noLauncher.message).toContain('ENOENT');
  });

  test('a gateway that already holds the administrator runs the script directly, with no consent', async () => {
    const h = harness({
      listings: [listing([...IN_USE, leftover('本地连接', IDS[0])]), listing(IN_USE)],
      elevated: true,
      canAsk: () => false,
    });
    expect(await removeDisconnectedWintunAdapters(['本地连接'])).toEqual({ removed: ['本地连接'], failed: [], skipped: [] });
    expect(h.ran[0].script).toBe(winTunRemovalScript([IDS[0]]));
    expect(h.ran[0].script).not.toContain('Start-Process');
  });

  test('is Windows only: a utun or a tun device exists only while a process holds it', async () => {
    const h = harness({ platform: 'darwin', listings: [listing(IN_USE)] });
    const err = await removeDisconnectedWintunAdapters(['Meta']).catch((e) => e);
    expect(err.code).toBe('unsupported-platform');
    expect(h.listingsTaken()).toBe(0);
  });

  test('a candidate whose id is not a Wintun device\'s is never a candidate', () => {
    expect(removableCandidates([
      leftover('ok', 'ROOT\\WINTUN\\0000'),
      leftover('not wintun', 'ROOT\\NET\\0000'),
      leftover('injectable', "ROOT\\WINTUN\\0000'; calc; '"),
      leftover('unaddressed', undefined as unknown as string),
      { ...IN_USE[1], removable: true },
    ]).map((adapter) => adapter.device)).toEqual(['ok']);
  });
});
