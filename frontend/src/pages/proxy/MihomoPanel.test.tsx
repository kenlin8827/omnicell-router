import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

/**
 * "Measure all" is a ranking question, so a completed batch promotes the node
 * table to ascending latency order on its own — and only from the neutral
 * state: an operator who already picked descending keeps that order, because
 * the header arrow stays the single source of what order is on screen.
 *
 * A batch is one controller call that settles every row at once, so the table
 * reorders exactly once; the config order it displaces is display-only.
 */
const getConfig = vi.fn();
const getMihomoStatus = vi.fn();
const getMihomoProxies = vi.fn();
const getMihomoDashboard = vi.fn();
const testMihomoDelay = vi.fn();
const getMihomoDnsLogs = vi.fn();
const setMihomoDnsCapture = vi.fn();
const clearMihomoDnsLogs = vi.fn();
const queryMihomoDns = vi.fn();
const queryMihomoIpPurity = vi.fn();
const getMihomoRules = vi.fn();
const getMihomoSubscriptionNodes = vi.fn();

vi.mock('../../lib/api', () => ({
  api: {
    getConfig: (...a: unknown[]) => getConfig(...a),
    getMihomoStatus: (...a: unknown[]) => getMihomoStatus(...a),
    getMihomoProxies: (...a: unknown[]) => getMihomoProxies(...a),
    getMihomoDashboard: (...a: unknown[]) => getMihomoDashboard(...a),
    testMihomoDelay: (...a: unknown[]) => testMihomoDelay(...a),
    getMihomoSubscriptions: vi.fn(async () => ({ subscriptions: [], providers: [] })),
    getMihomoSubscriptionNodes: (...a: unknown[]) => getMihomoSubscriptionNodes(...a),
    getMihomoRules: (...a: unknown[]) => getMihomoRules(...a),
    getMihomoGeo: vi.fn(async () => ({ downloaded: false, files: [] })),
    getMihomoLogs: vi.fn(async () => ({ lines: [], reset: true })),
    getMihomoDnsLogs: (...a: unknown[]) => getMihomoDnsLogs(...a),
    setMihomoDnsCapture: (...a: unknown[]) => setMihomoDnsCapture(...a),
    clearMihomoDnsLogs: (...a: unknown[]) => clearMihomoDnsLogs(...a),
    queryMihomoDns: (...a: unknown[]) => queryMihomoDns(...a),
    queryMihomoIpPurity: (...a: unknown[]) => queryMihomoIpPurity(...a),
    getGlobalProxy: vi.fn(async () => ({ owner: null })),
    getMihomoNodeCatalog: vi.fn(async () => ({ protocols: [], transport: [] })),
    getMihomoNodes: vi.fn(async () => ({ nodes: [] })),
  },
  OcApiError: class extends Error {
    reasonCode?: string;
    constructor(message?: string, reasonCode?: string, _body?: unknown) {
      super(message);
      this.reasonCode = reasonCode;
    }
  },
}));

import { MihomoPanel } from './MihomoPanel';
import { OcApiError } from '../../lib/api';
import { I18nProvider } from '../../i18n/I18nContext';
import { ToastProvider } from '../../components/ToastProvider';
import { ConfirmProvider } from '../../components/ConfirmProvider';

// jsdom ships no ResizeObserver; ScrollTable measures its columns from the body.
if (!('ResizeObserver' in globalThis)) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
}
if (typeof Element.prototype.scrollIntoView !== 'function') {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { value: vi.fn(), writable: true, configurable: true });
}

const node = (name: string) => ({
  name,
  type: 'Shadowsocks',
  delay: null,
  selected: false,
  manualId: null,
  source: { kind: 'manual', id: name },
});

/** Row order as rendered: the name column of every body row, top to bottom. */
const rowNames = () => Array.from(document.querySelectorAll('tbody tr'), tr => tr.querySelector('td')?.textContent ?? '');

const LocationProbe: React.FC = () => {
  const loc = useLocation();
  return <div data-testid="loc">{loc.pathname}</div>;
};

const renderPanel = (entry = '/proxy/egress/mihomo/dashboard') => render(
  <MemoryRouter initialEntries={[entry]}>
    <I18nProvider>
      <ToastProvider>
        <ConfirmProvider>
          <Routes>
            <Route path="/proxy/egress/*" element={<MihomoPanel />} />
          </Routes>
          <LocationProbe />
        </ConfirmProvider>
      </ToastProvider>
    </I18nProvider>
  </MemoryRouter>
);

const renderPage = async () => {
  renderPanel();
  fireEvent.click(await screen.findByRole('button', { name: /Nodes/ }));
  await waitFor(() => expect(rowNames()).toEqual(['A', 'B', 'C']), { timeout: 3000 });
};

describe('mihomo node table latency order', () => {
  beforeEach(() => {
    getConfig.mockResolvedValue({ proxy: { mode: 'mihomo', mihomo: { subscriptions: [] } } });
    getMihomoStatus.mockResolvedValue({ running: true, installed: true, secretConfigured: true });
    getMihomoProxies.mockResolvedValue({
      groups: [{ name: 'GLOBAL', type: 'Selector', now: 'A', all: ['A', 'B', 'C'] }],
      nodes: [node('A'), node('B'), node('C')],
      groupType: 'select',
      group: 'GLOBAL',
    });
    testMihomoDelay.mockResolvedValue({ status: 'ok', delays: { A: 300, B: 100, C: 200 } });
    getMihomoDnsLogs.mockResolvedValue({ lines: [], reset: true, active: true, expiresAt: Date.now() + 10000 });
    setMihomoDnsCapture.mockResolvedValue({ active: true, expiresAt: Date.now() + 10000 });
    clearMihomoDnsLogs.mockResolvedValue(undefined);
    queryMihomoDns.mockReset();
    queryMihomoIpPurity.mockReset();
    getMihomoRules.mockReset();
    getMihomoRules.mockResolvedValue([]);
    getMihomoSubscriptionNodes.mockResolvedValue({ status: 'ok', subscriptions: [] });
    getMihomoDashboard.mockResolvedValue({
      status: 'ok',
      downloadTotal: 4096,
      uploadTotal: 1024,
      memory: 2 * 1024 * 1024,
      connections: [
        {
          id: 'live-1',
          host: 'api.example.com',
          network: 'tcp',
          type: 'HTTPS',
          sourceIP: '127.0.0.1',
          sourcePort: '5555',
          destinationIP: '93.184.216.34',
          destinationPort: '443',
          upload: 120,
          download: 5000,
          start: '2026-01-01T00:00:00Z',
          chains: ['PROXY', 'A'],
          rule: 'DomainSuffix',
          rulePayload: 'example.com',
          processPath: '',
        },
      ],
      at: Date.now(),
    });
  });

  it('opens on the dashboard and lists active connections', async () => {
    renderPanel();

    expect(await screen.findByText('api.example.com', {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByText(/2\.00 MB/)).toBeTruthy();
    expect(screen.getByText('PROXY → A')).toBeTruthy();
    // The endpoint probe is a dialog on the nodes page, not a rail section.
    expect(screen.queryByRole('button', { name: /^Connectivity$/ })).toBeNull();
  });

  it('opens the endpoint connectivity dialog from the nodes header and closes it on section leave', async () => {
    renderPanel('/proxy/egress/mihomo/nodes');
    await waitFor(() => expect(rowNames()).toEqual(['A', 'B', 'C']), { timeout: 3000 });

    fireEvent.click(screen.getByRole('button', { name: /^Connectivity$/ }));
    expect(await screen.findByRole('heading', { name: 'Connectivity' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Probe every endpoint/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Rules$/ }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/rules'));
    expect(screen.queryByRole('heading', { name: 'Connectivity' })).toBeNull();
  });

  it('opens the endpoint connectivity dialog from the general probe-URL row', async () => {
    renderPanel('/proxy/egress/mihomo/general');
    const openBtn = await screen.findByRole('button', { name: /^Connectivity$/ });
    fireEvent.click(openBtn);

    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/nodes'));
    expect(await screen.findByRole('heading', { name: 'Connectivity' })).toBeTruthy();
  });

  it('opens the preset manager as its own dialog layer over the endpoint dialog', async () => {
    renderPanel('/proxy/egress/mihomo/nodes');
    await waitFor(() => expect(rowNames()).toEqual(['A', 'B', 'C']), { timeout: 3000 });

    fireEvent.click(screen.getByRole('button', { name: /^Connectivity$/ }));
    await screen.findByRole('heading', { name: 'Connectivity' });
    fireEvent.click(screen.getByRole('button', { name: /Manage sites/ }));

    expect(await screen.findByRole('heading', { name: 'Test sites' })).toBeTruthy();
    expect(document.querySelectorAll('[data-ocr-dialog]')).toHaveLength(2);

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Test sites' })).toBeNull());
    expect(screen.getByRole('heading', { name: 'Connectivity' })).toBeTruthy();
  });

  it('filters active connections by host, rule, or chain', async () => {
    const base = {
      network: 'tcp',
      sourceIP: '127.0.0.1',
      sourcePort: '5555',
      start: '2026-01-01T00:00:00Z',
      processPath: '',
    };
    getMihomoDashboard.mockResolvedValue({
      status: 'ok',
      downloadTotal: 4096,
      uploadTotal: 1024,
      memory: 2 * 1024 * 1024,
      connections: [
        {
          ...base,
          id: 'live-1',
          host: 'api.example.com',
          type: 'HTTPS',
          destinationIP: '93.184.216.34',
          destinationPort: '443',
          upload: 120,
          download: 5000,
          chains: ['PROXY', 'A'],
          rule: 'DomainSuffix',
          rulePayload: 'example.com',
        },
        {
          ...base,
          id: 'live-2',
          host: 'cdn.test.org',
          type: 'HTTP',
          destinationIP: '203.0.113.9',
          destinationPort: '80',
          upload: 30,
          download: 700,
          chains: ['DIRECT'],
          rule: 'Match',
          rulePayload: '',
        },
      ],
      at: Date.now(),
    });
    renderPanel();

    expect(await screen.findByText('api.example.com', {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByText('cdn.test.org')).toBeTruthy();

    const filter = screen.getByPlaceholderText('Filter host, rule, or chain') as HTMLInputElement;
    fireEvent.change(filter, { target: { value: 'DIRECT' } });
    await waitFor(() => expect(screen.queryByText('api.example.com')).toBeNull());
    expect(screen.getByText('cdn.test.org')).toBeTruthy();
    expect(screen.getByText('1/2')).toBeTruthy();

    fireEvent.change(filter, { target: { value: '203.0.113.9:80' } });
    expect(screen.getByText('cdn.test.org')).toBeTruthy();

    fireEvent.change(filter, { target: { value: 'no-such-target' } });
    await waitFor(() => expect(screen.getByText('No matches')).toBeTruthy());
    expect(screen.queryByText('cdn.test.org')).toBeNull();

    fireEvent.click(screen.getByTitle('Clear'));
    await waitFor(() => expect(screen.getByText('cdn.test.org')).toBeTruthy());
    expect(screen.getByText('2', { selector: '.badge' })).toBeTruthy();
  });

  it('opens proxy groups as their own section and updates the address on click', async () => {
    renderPanel('/proxy/egress/mihomo/general');
    const groupsBtn = await screen.findByRole('button', { name: /^Proxy groups$/ });
    expect(groupsBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(groupsBtn);
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/groups'));
    expect(screen.getByRole('button', { name: /^Proxy groups$/ }).getAttribute('aria-pressed')).toBe('true');
    expect(await screen.findByText('Main group')).toBeTruthy();
  });
  it('drives the active section from the sub-route and updates the address on click', async () => {
    renderPanel('/proxy/egress/mihomo/rules');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/rules'));
    expect(screen.getByRole('button', { name: /^Rules$/ }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: /^Nodes$/ }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/nodes'));
    expect(screen.getByRole('button', { name: /^Nodes$/ }).getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(rowNames()).toEqual(['A', 'B', 'C']), { timeout: 3000 });
  });

  it('ranks fastest-first after a completed batch', async () => {
    await renderPage();

    fireEvent.click(screen.getByRole('button', { name: /Measure all/ }));
    await waitFor(() => expect(rowNames()).toEqual(['B', 'C', 'A']), { timeout: 3000 });
  });

  it('keeps an order the operator already chose', async () => {
    await renderPage();

    // Two clicks on the latency head: ascending, then descending.
    fireEvent.click(screen.getByRole('button', { name: /Sort by latency/ }));
    fireEvent.click(screen.getByRole('button', { name: /Sort by latency/ }));

    fireEvent.click(screen.getByRole('button', { name: /Measure all/ }));
    await waitFor(() => expect(rowNames()).toEqual(['A', 'C', 'B']), { timeout: 3000 });
  });

  it('folds the gateway-injected TUN rules in the live rule table', async () => {
    getMihomoRules.mockResolvedValue([
      { type: 'InName', payload: 'ocr-direct', proxy: 'DIRECT', system: true },
      { type: 'AND', payload: '((Network,tcp) && (InType,TUN) && (DstPort,443))', proxy: 'OCR-INGRESS', system: true },
      { type: 'DomainSuffix', payload: 'corp.internal', proxy: 'DIRECT', system: false },
      { type: 'Match', payload: '', proxy: 'PROXY', system: false },
    ]);
    renderPanel('/proxy/egress/mihomo/rules');

    const band = await screen.findByText('OCR system rules (TUN capture)');
    expect(screen.getByText('corp.internal')).toBeTruthy();
    expect(screen.queryByText('ocr-direct')).toBeNull();
    expect(screen.queryByText('((Network,tcp) && (InType,TUN) && (DstPort,443))')).toBeNull();

    fireEvent.click(band);
    expect(await screen.findByText('ocr-direct')).toBeTruthy();
    expect(screen.getByText('((Network,tcp) && (InType,TUN) && (DstPort,443))')).toBeTruthy();

    fireEvent.click(band);
    await waitFor(() => expect(screen.queryByText('ocr-direct')).toBeNull());
  });

  it('keeps a deep-linked rules section when the core is down without toasting or bouncing', async () => {
    getMihomoStatus.mockResolvedValue({ running: false, installed: true, secretConfigured: false });
    getMihomoRules.mockRejectedValue(Object.assign(new Error('Proxy core is not running'), { reasonCode: 'not-running' }));
    renderPanel('/proxy/egress/mihomo/rules');

    expect(await screen.findByText('The core is not running, so there is no loaded rule table to read.')).toBeTruthy();
    await waitFor(() => expect(getMihomoStatus).toHaveBeenCalled());
    expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/rules');
    expect(getMihomoRules).not.toHaveBeenCalled();
    expect(screen.queryByText('Proxy core is not running')).toBeNull();
    expect(screen.getByRole('button', { name: /^Refresh$/ }).hasAttribute('disabled')).toBe(true);
  });

  it('opens the DNS section with lookup logs and stops the debug lease on leave', async () => {    getMihomoDnsLogs.mockResolvedValueOnce({
      lines: [{ id: 'd-1', ts: Date.now(), level: 'debug', text: '[DNS] resolve example.com A from 127.0.0.1:1234' }],
      reset: true,
      active: true,
      expiresAt: Date.now() + 10000,
    });
    renderPanel('/proxy/egress/mihomo/dns');

    await waitFor(() => expect(setMihomoDnsCapture).toHaveBeenCalledWith(true));
    expect(await screen.findByText('[DNS] resolve example.com A from 127.0.0.1:1234')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Logs$/ }));
    await waitFor(() => expect(setMihomoDnsCapture).toHaveBeenCalledWith(false));
  });

  it('tests a domain through the core and shows resolved IPs with location details', async () => {
    queryMihomoDns.mockResolvedValue({
      name: 'www.google.com',
      type: 'A',
      rcode: 0,
      answers: [
        {
          name: 'www.google.com',
          type: 'A',
          ttl: 120,
          data: '142.250.72.196',
          geo: {
            country: 'United States',
            region: 'California',
            city: 'Mountain View',
            org: 'Google LLC',
            asn: 15169,
          },
        },
        {
          name: 'www.google.com',
          type: 'AAAA',
          ttl: 60,
          data: '2607:f8b0:4005:80b::2004',
          geo: null,
        },
      ],
    });
    renderPanel('/proxy/egress/mihomo/dns');

    const testBtn = await screen.findByRole('button', { name: /Test lookup/ });
    await waitFor(() => expect(testBtn.hasAttribute('disabled')).toBe(false));
    fireEvent.click(testBtn);

    const input = screen.getByLabelText('Domain') as HTMLInputElement;
    expect(input.value).toBe('www.google.com');

    fireEvent.click(screen.getByRole('button', { name: /^Resolve$/ }));
    await waitFor(() => expect(queryMihomoDns).toHaveBeenCalledWith('www.google.com', { lang: expect.any(String) }));
    expect(await screen.findByText('142.250.72.196')).toBeTruthy();
    expect(screen.getByText('United States · California · Mountain View')).toBeTruthy();
    expect(screen.getByText('Google LLC · AS15169')).toBeTruthy();
    expect(screen.getByText('2607:f8b0:4005:80b::2004')).toBeTruthy();
    expect(screen.getByText('Location info unavailable')).toBeTruthy();
  });

  it('shows a localized message when the DNS lookup times out', async () => {
    queryMihomoDns.mockRejectedValue(new OcApiError('DNS query timed out', 'dns-timeout'));
    renderPanel('/proxy/egress/mihomo/dns');

    const testBtn = await screen.findByRole('button', { name: /Test lookup/ });
    await waitFor(() => expect(testBtn.hasAttribute('disabled')).toBe(false));
    fireEvent.click(testBtn);
    fireEvent.click(screen.getByRole('button', { name: /^Resolve$/ }));

    expect(await screen.findByText('Lookup timed out — the configured nameservers or proxy did not answer in time.')).toBeTruthy();
  });

  it('shows the IP purity result for the current node', async () => {
    queryMihomoIpPurity.mockResolvedValue({
      ip: '183.15.21.223',
      riskScore: 2,
      riskLevel: 'very-clean',
      asn: {
        number: 4134,
        organization: 'CHINANET BACKBONE',
        isResidential: true,
        type: 'isp',
        cidr: '183.12.0.0/14',
      },
      geo: { country: 'China', countryCode: 'CN', region: 'Guangdong', city: 'Shenzhen', timeZone: 'Asia/Shanghai' },
      traits: { isBroadcast: false, isWarp: false },
      botRatio: { bot: 62.46, human: 37.54 },
      checkedAt: 1700000000000,
    });
    renderPanel('/proxy/egress/mihomo/nodes');

    const purityBtn = await screen.findByRole('button', { name: /^IP Purity$/ });
    await waitFor(() => expect(purityBtn.hasAttribute('disabled')).toBe(false));
    fireEvent.click(purityBtn);

    const runBtn = await screen.findByRole('button', { name: /Run check/ });
    fireEvent.click(runBtn);

    await waitFor(() => expect(queryMihomoIpPurity).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('183.15.21.223')).toBeTruthy();
    expect(screen.getByText('Very clean')).toBeTruthy();
    expect(screen.getByText('/ 100')).toBeTruthy();
    expect(screen.getByText('Residential IP')).toBeTruthy();
    expect(screen.getByText('Native IP')).toBeTruthy();
    expect(screen.getByText('CHINANET BACKBONE')).toBeTruthy();
    expect(screen.getByText('AS4134')).toBeTruthy();
    expect(screen.getByText('183.12.0.0/14')).toBeTruthy();
    expect(screen.getByText('China · Guangdong · Shenzhen')).toBeTruthy();
    expect(screen.getByText('Human 37.5%')).toBeTruthy();
    expect(screen.getByText('Bot 62.5%')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Run again/ })).toBeTruthy();
  });

  it('shows a localized message when the IP purity lookup times out', async () => {
    queryMihomoIpPurity.mockRejectedValue(new OcApiError('IP purity lookup timed out', 'ip-purity-timeout'));
    renderPanel('/proxy/egress/mihomo/nodes');

    fireEvent.click(await screen.findByRole('button', { name: /^IP Purity$/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Run check/ }));
    expect(await screen.findByText('IP purity check timed out — the lookup endpoint or the current node did not answer in time.')).toBeTruthy();
  });

  it('disables the IP purity button while the core is down', async () => {
    getMihomoStatus.mockResolvedValue({ running: false, installed: true, secretConfigured: false });
    renderPanel('/proxy/egress/mihomo/nodes');

    const purityBtn = await screen.findByRole('button', { name: /^IP Purity$/ });
    await waitFor(() => expect(purityBtn.hasAttribute('disabled')).toBe(true));
    expect(purityBtn.getAttribute('title')).toContain('The proxy core is not running — start it in General settings before running the check.');
    fireEvent.click(purityBtn);
    expect(screen.queryByRole('button', { name: /Run check/ })).toBeNull();
  });

  it('disables the DNS test button while the core is down', async () => {
    getMihomoStatus.mockResolvedValue({ running: false, installed: true, secretConfigured: false });
    renderPanel('/proxy/egress/mihomo/dns');

    const testBtn = await screen.findByRole('button', { name: /Test lookup/ });
    expect(testBtn.hasAttribute('disabled')).toBe(true);
    expect(testBtn.getAttribute('title')).toContain('Proxy core is not running');
  });
it('adds a custom proxy group and rejects invalid or reserved names before save', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          subscriptions: [{ id: 'sub-a', name: 'Sub A', url: 'https://sub.example/a' }],
          manualNodes: [{ id: 'n1', name: 'HK', type: 'trojan', server: 'h.example', port: 443, password: 'p' }],
          groups: [],
        },
      },
    });
    renderPanel('/proxy/egress/mihomo/groups');

    fireEvent.click(await screen.findByRole('button', { name: /Add group/ }, { timeout: 3000 }));
    const input = await screen.findByDisplayValue('GROUP-1') as HTMLInputElement;

    fireEvent.change(input, { target: { value: 'bad name' } });
    fireEvent.blur(input);
    expect(await screen.findByText('Use 1-64 letters, digits, "_" or "-".')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'PROXY' } });
    fireEvent.blur(input);
    expect(await screen.findByText('That name is already used by another group, a node, a subscription or a built-in route.')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'Asia' } });
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByDisplayValue('Asia')).toBeTruthy());
  });

  it('picks individual subscription nodes into a custom proxy group', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          subscriptions: [
            { id: 'sub-a', name: 'Sub A', url: 'https://sub.example/a' },
            { id: 'sub-off', name: 'Sub Off', url: 'https://sub.example/off', enabled: false },
          ],
          manualNodes: [{ id: 'n1', name: 'Manual HK', type: 'trojan', server: 'h.example', port: 443, password: 'p' }],
          groups: [
            { name: 'Asia', type: 'select', proxies: ['DIRECT'], subscriptionNodes: { 'sub-a': ['Sub HK', 'Gone Node'], 'sub-off': ['Off SG'] } },
          ],
        },
      },
    });
    getMihomoSubscriptionNodes.mockResolvedValue({
      status: 'ok',
      subscriptions: [
        { id: 'sub-a', name: 'Sub A', enabled: true, nodes: [{ name: 'Sub HK', type: 'trojan' }, { name: 'Sub US', type: 'ss' }] },
        { id: 'sub-off', name: 'Sub Off', enabled: false, nodes: [{ name: 'Off SG', type: 'trojan' }] },
      ],
    });
    renderPanel('/proxy/egress/mihomo/groups');

    const trigger = await screen.findByRole('combobox');
    await waitFor(() => expect(trigger.textContent).toContain('Sub HK'));
    expect(trigger.textContent).toContain('Off SG');
    expect(trigger.textContent).toContain('Gone Node');
    expect(trigger.textContent).toContain('Direct');

    fireEvent.click(trigger);
    const usPick = await screen.findByRole('option', { name: /Sub US/ });
    await waitFor(() => expect(screen.getByRole('option', { name: /Off SG/ }).textContent).toContain('Disabled'));
    expect(screen.getByRole('option', { name: /Off SG/ }).textContent).toContain('Sub Off');
    expect(screen.getByRole('option', { name: /Gone Node/ }).textContent).toContain('Node unavailable');
    fireEvent.click(usPick);
    await waitFor(() => expect(trigger.textContent).toContain('Sub US'));
    expect(screen.getByRole('option', { name: /Manual HK/ }).textContent).toContain('trojan');
  });
});
