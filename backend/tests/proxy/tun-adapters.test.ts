import { afterEach, describe, expect, test } from 'bun:test';
import { osCommandEnv } from '../../src/utils/run-command.js';
import {
  foreignTunCapture,
  isRemovableWinTunAdapter,
  isWinTunInstanceId,
  listAddressableTunAdapters,
  listTunAdapters,
  markTunCaptureActive,
  parseLinuxRouteDevice,
  parseLinuxTunAdapters,
  parseMacRouteInterface,
  parseMacTunAdapters,
  parseWinTunAdapters,
  setTunAdapterProbeForTests,
  winTunAdaptersCommand,
  type AddressableTunAdapter,
  type TunAdapterCommand,
} from '../../src/ingress-proxy/global-tun.js';

/**
 * The TUN adapter listing: which TUN-kind adapters exist on this machine and
 * which one the OS routes Internet traffic through. Every platform is answered
 * from fixtures through the injected executor, so no case spawns a real command
 * and none depends on the machine running the suite.
 *
 * The Windows fixtures are payloads the real cmdlets produced on a host with
 * six leftover Wintun / TAP adapters, none of them routed — the shape that made
 * "an adapter exists" worthless as a conflict signal — and, while OCR's own TUN
 * capture was running, the one adapter that carried every packet: mihomo's,
 * named "Meta" and described "Meta Tunnel".
 */

type Answer = string | Error;

/** Answers each command from a table keyed by a fragment of its command line. */
function commandTable(table: Record<string, Answer>) {
  const ran: string[] = [];
  const execImpl = async (command: TunAdapterCommand): Promise<{ stdout: string }> => {
    const argv = [command.command, ...command.args].join(' ');
    ran.push(argv.replace(/\s+/g, ' ').trim());
    const answer = Object.entries(table).find(([needle]) => argv.includes(needle))?.[1];
    if (answer instanceof Error) throw answer;
    return { stdout: answer ?? '' };
  };
  return { execImpl, ran };
}

/** The leftovers as the cmdlets reported them: the older Wintun drivers
 *  enumerate their devices under `ROOT\WINTUN\000n`; the TAP adapter is a
 *  `ROOT\NET` device with its own component id. */
const WIN_LEFTOVERS = [
  { Name: '本地连接', InterfaceDescription: 'Wintun Userspace Tunnel', Status: 'Disconnected', ComponentID: 'Wintun', InstanceId: 'ROOT\\WINTUN\\0000', DefaultRoute: false },
  { Name: 'LetsTAP', InterfaceDescription: 'TAP-Windows Adapter V9', Status: 'Disconnected', ComponentID: 'tap0901', InstanceId: 'ROOT\\NET\\0000', DefaultRoute: false },
];

const WIN_NONE_ROUTED = JSON.stringify({ DefaultRouteIndex: [26], Adapters: WIN_LEFTOVERS });

/** OCR's own capture running — the same shape as any mihomo client's, Clash
 *  Verge included. The kind does not show in the description, and the current
 *  Wintun driver addresses its device as `SWD\Wintun\{GUID}`. */
const WIN_META = {
  Name: 'Meta',
  InterfaceDescription: 'Meta Tunnel',
  Status: 'Up',
  ComponentID: 'Wintun',
  InstanceId: 'SWD\\Wintun\\{0AFD3ED9-02C8-0811-124D-1682118B6574}',
  DefaultRoute: true,
};

const WIN_META_ROUTED = JSON.stringify({
  DefaultRouteIndex: [3],
  Adapters: [WIN_META, ...WIN_LEFTOVERS],
});

const MAC_IFCONFIG = [
  'lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> options=648<HOSTCACHE,TX4,TX6>',
  '\tinet 127.0.0.1 netmask 0xff000000',
  'en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500',
  '\tinet 192.168.1.20 netmask 0xffffff00 broadcast 192.168.1.255',
  'utun0: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1380',
  'utun1: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 2000',
  'utun5: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 9000',
  '\tinet 198.18.0.1 --> 198.18.0.1 netmask 0xfffffffe',
  'bridge100: flags=8a63<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500',
].join('\n');

/** `route -n get` for an address the physical interface serves. */
const MAC_ROUTE_EN0 = '   route to: 1.1.1.1\ndestination: default\nmask: default\n    gateway: 192.168.1.1\n        interface: en0\n      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING>\n';

/** The same lookup while a TUN client owns the `0.0.0.0/1` route: the kernel's
 *  answer names the utun, although no `default` entry points at it. */
const MAC_ROUTE_UTUN = '   route to: 1.1.1.1\ndestination: 0.0.0.0\n       mask: 128.0.0.0\n    gateway: 198.18.0.1\n  interface: utun5\n      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>\n';

describe('Windows listing', () => {
  test('one command lists every layer-3 tunnel adapter, each marked by the route the OS picks', async () => {
    const routed = commandTable({ Find: WIN_META_ROUTED });
    const list = await listTunAdapters({ platform: 'win32', execImpl: routed.execImpl });
    expect(routed.ran).toHaveLength(1);
    expect(list).toEqual({
      supported: true,
      adapters: [
        { device: 'Meta', description: 'Meta Tunnel', status: 'connected', defaultRoute: true },
        { device: '本地连接', description: 'Wintun Userspace Tunnel', status: 'disconnected', defaultRoute: false, removable: true },
        { device: 'LetsTAP', description: 'TAP-Windows Adapter V9', status: 'disconnected', defaultRoute: false },
      ],
    });
  });

  test('the console never sees a device address; only the removal path does', async () => {
    const routed = commandTable({ Find: WIN_META_ROUTED });
    const publicList = await listTunAdapters({ platform: 'win32', execImpl: routed.execImpl });
    expect(publicList.adapters.every((adapter) => !('instanceId' in adapter) && !('kind' in adapter))).toBe(true);

    const addressable = await listAddressableTunAdapters({ platform: 'win32', execImpl: routed.execImpl });
    expect(addressable.adapters.map((adapter) => adapter.instanceId)).toEqual([
      'SWD\\Wintun\\{0AFD3ED9-02C8-0811-124D-1682118B6574}',
      'ROOT\\WINTUN\\0000',
      'ROOT\\NET\\0000',
    ]);
    expect(addressable.adapters.map((adapter) => adapter.kind)).toEqual(['wintun', 'wintun', 'tap']);
  });

  test('leftover adapters that carry no route are listed and none is capturing', async () => {
    const none = commandTable({ Find: WIN_NONE_ROUTED });
    const list = await listTunAdapters({ platform: 'win32', execImpl: none.execImpl });
    expect(list.supported).toBe(true);
    expect(list.adapters).toHaveLength(2);
    expect(list.adapters.every((adapter) => adapter.defaultRoute === false && adapter.status === 'disconnected')).toBe(true);
    expect(await foreignTunCapture({ platform: 'win32', execImpl: none.execImpl })).toEqual([]);
  });

  test('asks the OS which interface serves each address family, with no gateway secrets in the environment', () => {
    const command = winTunAdaptersCommand();
    expect(command.command).toBe('powershell');
    const script = command.args.at(-1) ?? '';
    expect(script).toContain("Find-NetRoute -RemoteIPAddress $_");
    expect(script).toContain("'1.1.1.1', '2606:4700:4700::1111'");
    // The driver family and the device address ride along: they decide what may
    // be uninstalled and how to address it.
    expect(script).toContain('ComponentID, PnPDeviceID');
    expect(script).toContain('InstanceId = [string]$_.PnPDeviceID');
    // The WinINET backend's payload rides in OCR_WIN_REG_JSON; a listing that
    // inherited it would hand a registry write to an unrelated command.
    expect(Object.keys(command.env ?? {}).sort()).toEqual(Object.keys(osCommandEnv()).sort());
  });

  test('reads the kind from the interface type and the driver, never from the description', () => {
    // mihomo names its adapter "Meta" / "Meta Tunnel"; only the Wintun
    // leftovers read "Wintun Userspace Tunnel". A description filter therefore
    // listed six dead leftovers and missed the one adapter carrying every
    // packet — and would have missed a running Clash Verge at enable time.
    const script = winTunAdaptersCommand().args.at(-1) ?? '';
    expect(script).toContain('InterfaceType -eq 53');
    expect(script).toContain("ComponentID -match '^(wintun|tap)'");
    expect(script).not.toContain('InterfaceDescription -match');
  });

  test('an unparsable payload or a nameless entry yields no adapter', () => {
    for (const stdout of ['', 'garbage', 'null', '{}', '{"Adapters":{}}', '{"Adapters":[{},"x",null]}']) {
      expect(parseWinTunAdapters(stdout)).toEqual({ supported: true, adapters: [] }, JSON.stringify(stdout));
    }
    // A single adapter still arrives as an array, and `Up` is the only state
    // in which a Wintun adapter carries traffic.
    expect(parseWinTunAdapters(JSON.stringify({ Adapters: [{ Name: ' Meta ', Status: 'Up', DefaultRoute: true }] }))).toEqual({
      supported: true,
      adapters: [{ device: 'Meta', status: 'connected', defaultRoute: true, kind: 'other-tunnel' }],
    });
  });
});

describe('which adapters may be uninstalled', () => {
  const leftover = (over: Partial<AddressableTunAdapter> = {}): AddressableTunAdapter => ({
    device: '本地连接',
    description: 'Wintun Userspace Tunnel',
    status: 'disconnected',
    defaultRoute: false,
    kind: 'wintun',
    instanceId: 'ROOT\\WINTUN\\0000',
    ...over,
  });

  test('a disconnected, unrouted Wintun adapter is the only kind offered', () => {
    expect(isRemovableWinTunAdapter(leftover())).toBe(true);
    // Connected, or carrying traffic: in use by someone.
    expect(isRemovableWinTunAdapter(leftover({ status: 'connected' }))).toBe(false);
    expect(isRemovableWinTunAdapter(leftover({ defaultRoute: true }))).toBe(false);
    // TAP-Windows: "disconnected" is an installed VPN client's idle state.
    expect(isRemovableWinTunAdapter(leftover({ kind: 'tap', instanceId: 'ROOT\\NET\\0000' }))).toBe(false);
    expect(isRemovableWinTunAdapter(leftover({ kind: 'other-tunnel' }))).toBe(false);
    // No address, or one that is not a Wintun device's, is never offered.
    expect(isRemovableWinTunAdapter(leftover({ instanceId: undefined }))).toBe(false);
    expect(isRemovableWinTunAdapter(leftover({ instanceId: 'ROOT\\NET\\0000' }))).toBe(false);
  });

  test('the instance id spelling is strict — it is the one value that reaches an elevated command line', () => {
    expect(isWinTunInstanceId('ROOT\\WINTUN\\0000')).toBe(true);
    expect(isWinTunInstanceId('ROOT\\WINTUN\\00012')).toBe(true);
    expect(isWinTunInstanceId('SWD\\Wintun\\{0AFD3ED9-02C8-0811-124D-1682118B6574}')).toBe(true);
    expect(isWinTunInstanceId('swd\\wintun\\{0AFD3ED9-02C8-0811-124D-1682118B6574}')).toBe(true);
    for (const unsafe of [
      'ROOT\\NET\\0000',
      'SWD\\Wintun\\{0AFD3ED9-02C8-0811-124D-1682118B657}',
      'SWD\\Wintun\\{0AFD3ED9-02C8-0811-124D-1682118B6574X}',
      "ROOT\\WINTUN\\0000'; calc; '",
      'ROOT\\WINTUN\\0000 & calc',
      'ROOT\\WINTUN\\0000\n',
      ' ROOT\\WINTUN\\0000',
      'ROOT\\WINTUN\\00',
      '',
    ]) {
      expect(isWinTunInstanceId(unsafe)).toBe(false, JSON.stringify(unsafe));
    }
  });

  test('the listing parser offers only leftovers with a well-formed address', () => {
    const list = parseWinTunAdapters(JSON.stringify({
      Adapters: [
        WIN_META,
        ...WIN_LEFTOVERS,
        // A Wintun device whose id cannot be spelled safely is listed, never offered.
        { Name: 'odd', Status: 'Disconnected', ComponentID: 'Wintun', InstanceId: 'not a device', DefaultRoute: false },
        // A device with no component id at all (half-removed, or hidden).
        { Name: 'bare', Status: 'Disconnected', DefaultRoute: false },
      ],
    }));
    expect(list.adapters.map((adapter) => adapter.removable)).toEqual([undefined, true, undefined, undefined, undefined]);
  });
});

describe('macOS listing', () => {
  test('the utun of the Internet route is capturing; the built-in utuns are not', async () => {
    const table = commandTable({ 'get 1.1.1.1': MAC_ROUTE_UTUN, '-inet6 2606': MAC_ROUTE_UTUN, ifconfig: MAC_IFCONFIG });
    const list = await listTunAdapters({ platform: 'darwin', execImpl: table.execImpl });
    expect(table.ran).toHaveLength(3);
    expect(list).toEqual({
      supported: true,
      adapters: [
        { device: 'utun0', defaultRoute: false },
        { device: 'utun1', defaultRoute: false },
        { device: 'utun5', defaultRoute: true },
      ],
    });
  });

  test('no utun carries the route: every service stays off the conflict path', async () => {
    const table = commandTable({ 'get 1.1.1.1': MAC_ROUTE_EN0, '-inet6 2606': new Error('route: writing to routing socket: not in table'), ifconfig: MAC_IFCONFIG });
    const list = await listTunAdapters({ platform: 'darwin', execImpl: table.execImpl });
    expect(list.adapters.map((adapter) => adapter.device)).toEqual(['utun0', 'utun1', 'utun5']);
    expect(await foreignTunCapture({ platform: 'darwin', execImpl: table.execImpl })).toEqual([]);
  });

  test('a lookup that cannot run marks nothing and never fails the listing', () => {
    expect(parseMacRouteInterface('')).toBeUndefined();
    expect(parseMacRouteInterface('route to: 1.1.1.1\n   mask: default')).toBeUndefined();
    expect(parseMacRouteInterface('   interface: utun12 \n')).toBe('utun12');
    // Only a utun block header counts; `bridge100` and an indented continuation
    // line that merely mentions a utun do not.
    expect(parseMacTunAdapters('utun3: flags=8051<UP>\n\tinet 1.2.3.4\n  utun9: x\nbridge100: flags=8a63', []).adapters).toEqual([
      { device: 'utun3', defaultRoute: false },
    ]);
  });
});

describe('Linux listing', () => {
  const netDevices = () => ['eth0', 'tun0', 'docker0', 'tun123'];
  const isTunDevice = (device: string): boolean => device.startsWith('tun');

  test('the registered tun devices, marked by the interface the kernel routes through', async () => {
    const table = commandTable({ 'route get 1.1.1.1': '1.1.1.1 via 10.0.0.1 dev tun0 table 2022 src 198.18.0.1 uid 1000' });
    const list = await listTunAdapters({
      platform: 'linux',
      execImpl: table.execImpl,
      netDevices,
      isTunDevice,
      operState: (device) => (device === 'tun0' ? 'up' : 'down'),
    });
    expect(table.ran).toHaveLength(2);
    expect(table.ran.some((argv) => argv.includes('-6 route get 2606:4700:4700::1111'))).toBe(true);
    expect(list).toEqual({
      supported: true,
      adapters: [
        { device: 'tun0', status: 'connected', defaultRoute: true },
        { device: 'tun123', status: 'disconnected', defaultRoute: false },
      ],
    });
  });

  test('a physical default route leaves every tun device off the conflict path', async () => {
    const table = commandTable({ 'route get 1.1.1.1': '1.1.1.1 via 192.168.1.1 dev eth0 src 192.168.1.20' });
    expect(await foreignTunCapture({ platform: 'linux', execImpl: table.execImpl, netDevices, isTunDevice })).toEqual([]);
  });

  test('the route parser names the dev of a lookup and nothing else', () => {
    expect(parseLinuxRouteDevice('1.1.1.1 dev eth0 src 192.168.1.20 uid 0')).toBe('eth0');
    expect(parseLinuxRouteDevice('')).toBeUndefined();
    expect(parseLinuxRouteDevice('RTNETLINK answers: Network is unreachable')).toBeUndefined();
  });

  test('an unknown operational state yields no status instead of a wrong one', () => {
    expect(parseLinuxTunAdapters(['tun0', 'eth0'], ['tun0'], { isTunDevice, operState: () => 'unknown' })).toEqual({
      supported: true,
      adapters: [{ device: 'tun0', defaultRoute: true }],
    });
  });
});

describe('the refusal and the diagnostic share one listing', () => {
  afterEach(() => {
    setTunAdapterProbeForTests(null);
    markTunCaptureActive(false);
  });

  test('a platform without a listing is unsupported and never refuses', async () => {
    expect(await listTunAdapters({ platform: 'freebsd' })).toEqual({ supported: false, adapters: [] });
    expect(await foreignTunCapture({ platform: 'freebsd' })).toEqual([]);
  });

  test('a listing that cannot run is reported by the diagnostic and answered "none seen" by the refusal', async () => {
    const broken = commandTable({ Get: new Error('powershell not found') });
    await expect(listTunAdapters({ platform: 'win32', execImpl: broken.execImpl })).rejects.toThrow('powershell not found');
    expect(await foreignTunCapture({ platform: 'win32', execImpl: broken.execImpl })).toEqual([]);
  });

  test('while this gateway captures, the one routed adapter is its own — and no conflict', async () => {
    const routed = async () => ({ supported: true, adapters: [{ device: 'utun5', status: 'connected' as const, defaultRoute: true }] });
    setTunAdapterProbeForTests(routed);
    expect((await listTunAdapters()).adapters).toEqual([{ device: 'utun5', status: 'connected', defaultRoute: true }]);
    expect(await foreignTunCapture()).toEqual([{ device: 'utun5', status: 'connected', defaultRoute: true }]);

    markTunCaptureActive(true);
    expect((await listTunAdapters()).adapters).toEqual([{ device: 'utun5', status: 'connected', defaultRoute: true, own: true }]);
    expect(await foreignTunCapture()).toEqual([]);
  });

  test('two routed TUN adapters tell nothing apart, so neither is claimed as this gateway\'s own', async () => {
    markTunCaptureActive(true);
    setTunAdapterProbeForTests(async () => ({
      supported: true,
      adapters: [
        { device: 'utun5', status: 'connected', defaultRoute: true },
        { device: 'Meta', description: 'Meta Tunnel', status: 'connected', defaultRoute: true },
      ],
    }));
    const { adapters } = await listTunAdapters();
    expect(adapters.map((adapter) => adapter.own)).toEqual([undefined, undefined]);
    expect((await foreignTunCapture()).map((adapter) => adapter.device)).toEqual(['utun5', 'Meta']);
  });
});
