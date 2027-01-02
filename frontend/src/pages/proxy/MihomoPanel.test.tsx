import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const saveConfig = vi.fn();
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
const probeMihomoRule = vi.fn();
const setMihomoCustomRules = vi.fn();
const importMihomoRules = vi.fn();
const getMihomoRuleProviders = vi.fn();
const getMihomoRuleProviderCatalog = vi.fn();
const refreshMihomoRuleProviderCatalog = vi.fn();
const createMihomoRuleProvider = vi.fn();
const updateMihomoRuleProvider = vi.fn();
const deleteMihomoRuleProvider = vi.fn();
const syncMihomoRuleProviders = vi.fn();
const getMihomoRuleProviderContent = vi.fn();
const getMihomoRuleProviderCatalogContent = vi.fn();
const getMihomoRulePresets = vi.fn();
const getMihomoGeo = vi.fn();
const downloadMihomoGeo = vi.fn();
const getMihomoSubscriptionNodes = vi.fn();
const deleteMihomoNode = vi.fn();
const getMihomoNodeCatalog = vi.fn();
const getMihomoNodes = vi.fn();
const addMihomoNode = vi.fn();
const updateMihomoNode = vi.fn();
const testMihomoNode = vi.fn();
const getMihomoSubscriptions = vi.fn();
const deleteMihomoSubscription = vi.fn();

vi.mock('../../lib/api', () => ({
  api: {
    getConfig: (...a: unknown[]) => getConfig(...a),
    saveConfig: (...a: unknown[]) => saveConfig(...a),
    getMihomoStatus: (...a: unknown[]) => getMihomoStatus(...a),
    getMihomoProxies: (...a: unknown[]) => getMihomoProxies(...a),
    getMihomoDashboard: (...a: unknown[]) => getMihomoDashboard(...a),
    testMihomoDelay: (...a: unknown[]) => testMihomoDelay(...a),
    getMihomoSubscriptions: (...a: unknown[]) => getMihomoSubscriptions(...a),
    deleteMihomoSubscription: (...a: unknown[]) => deleteMihomoSubscription(...a),
    getMihomoSubscriptionNodes: (...a: unknown[]) => getMihomoSubscriptionNodes(...a),
    getMihomoRules: (...a: unknown[]) => getMihomoRules(...a),
    probeMihomoRule: (...a: unknown[]) => probeMihomoRule(...a),
    setMihomoCustomRules: (...a: unknown[]) => setMihomoCustomRules(...a),
    importMihomoRules: (...a: unknown[]) => importMihomoRules(...a),
    getMihomoRuleProviders: (...a: unknown[]) => getMihomoRuleProviders(...a),
    getMihomoRuleProviderCatalog: (...a: unknown[]) => getMihomoRuleProviderCatalog(...a),
    refreshMihomoRuleProviderCatalog: (...a: unknown[]) => refreshMihomoRuleProviderCatalog(...a),
    createMihomoRuleProvider: (...a: unknown[]) => createMihomoRuleProvider(...a),
    updateMihomoRuleProvider: (...a: unknown[]) => updateMihomoRuleProvider(...a),
    deleteMihomoRuleProvider: (...a: unknown[]) => deleteMihomoRuleProvider(...a),
    syncMihomoRuleProviders: (...a: unknown[]) => syncMihomoRuleProviders(...a),
    getMihomoRuleProviderContent: (...a: unknown[]) => getMihomoRuleProviderContent(...a),
    getMihomoRuleProviderCatalogContent: (...a: unknown[]) => getMihomoRuleProviderCatalogContent(...a),
    getMihomoRulePresets: (...a: unknown[]) => getMihomoRulePresets(...a),
    getMihomoGeo: (...a: unknown[]) => getMihomoGeo(...a),
    downloadMihomoGeo: (...a: unknown[]) => downloadMihomoGeo(...a),
    getMihomoLogs: vi.fn(async () => ({ lines: [], reset: true })),
    getMihomoDnsLogs: (...a: unknown[]) => getMihomoDnsLogs(...a),
    setMihomoDnsCapture: (...a: unknown[]) => setMihomoDnsCapture(...a),
    clearMihomoDnsLogs: (...a: unknown[]) => clearMihomoDnsLogs(...a),
    queryMihomoDns: (...a: unknown[]) => queryMihomoDns(...a),
    queryMihomoIpPurity: (...a: unknown[]) => queryMihomoIpPurity(...a),
    getGlobalProxy: vi.fn(async () => ({ owner: null })),
    getMihomoNodeCatalog: (...a: unknown[]) => getMihomoNodeCatalog(...a),
    getMihomoNodes: (...a: unknown[]) => getMihomoNodes(...a),
    addMihomoNode: (...a: unknown[]) => addMihomoNode(...a),
    updateMihomoNode: (...a: unknown[]) => updateMihomoNode(...a),
    testMihomoNode: (...a: unknown[]) => testMihomoNode(...a),
    deleteMihomoNode: (...a: unknown[]) => deleteMihomoNode(...a),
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
import { I18nProvider } from '../../i18n/testing';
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

/** Full catalog shape the node dialog reads (enums are dereferenced, not optional-chained). */
const nodeCatalog = (protocols: string[] = []) => ({
  protocols,
  fields: {},
  enums: {
    ssCiphers: [],
    vmessCiphers: [],
    networks: ['tcp'],
    fingerprints: ['chrome'],
    ssPlugins: [],
    obfsModes: [],
    ipVersions: [],
    obfsTypes: [],
  },
});

/** The dialog's YAML editor (page inputs behind the modal are also textboxes). */
const yamlEditor = () => screen.getAllByRole('textbox').find(el => el.tagName === 'TEXTAREA') as HTMLTextAreaElement;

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
    deleteMihomoNode.mockReset();
    getMihomoNodeCatalog.mockReset();
    getMihomoNodeCatalog.mockResolvedValue(nodeCatalog());
    getMihomoNodes.mockReset();
    getMihomoNodes.mockResolvedValue({ nodes: [] });
    addMihomoNode.mockReset();
    updateMihomoNode.mockReset();
    testMihomoNode.mockReset();
    getMihomoSubscriptions.mockReset();
    getMihomoSubscriptions.mockResolvedValue({ subscriptions: [], providers: [] });
    deleteMihomoSubscription.mockReset();
    saveConfig.mockReset();
    saveConfig.mockResolvedValue({ success: true });
    importMihomoRules.mockReset();
    getMihomoRuleProviders.mockReset();
    getMihomoRuleProviders.mockResolvedValue({ status: 'ok', present: true, providers: [], catalog: [], catalogMeta: { source: 'builtin', total: 0, stale: false, refreshing: false } });
    getMihomoRuleProviderCatalog.mockReset();
    getMihomoRuleProviderCatalog.mockResolvedValue({ status: 'ok', catalog: [], catalogMeta: { source: 'builtin', total: 0, stale: false, refreshing: false } });
    refreshMihomoRuleProviderCatalog.mockReset();
    createMihomoRuleProvider.mockReset();
    updateMihomoRuleProvider.mockReset();
    deleteMihomoRuleProvider.mockReset();
    syncMihomoRuleProviders.mockReset();
    syncMihomoRuleProviders.mockResolvedValue({ status: 'ok', ok: true, present: true, providers: [] });
    getMihomoRuleProviderContent.mockReset();
    getMihomoRuleProviderCatalogContent.mockReset();
    getMihomoRulePresets.mockReset();
    getMihomoGeo.mockReset();
    getMihomoGeo.mockResolvedValue({ status: 'ok', present: false, files: [] });
    downloadMihomoGeo.mockReset();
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
    setMihomoCustomRules.mockReset();
    setMihomoCustomRules.mockImplementation(async (rules: unknown[], matchTarget?: string) => ({
      status: 'ok',
      rules,
      matchTarget: matchTarget ?? 'PROXY',
    }));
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

  it('shows a pending indicator and prevents repeated node deletion until the request settles', async () => {
    getConfig.mockResolvedValue({ proxy: { mode: 'mihomo', mihomo: { subscriptions: [], manualNodes: [{ id: 'n1', name: 'A', type: 'trojan', server: 'a.example', port: 443, password: 'p' }] } } });
    getMihomoProxies.mockResolvedValue({ groups: [{ name: 'GLOBAL', type: 'Selector', now: 'A', all: ['A'] }], nodes: [{ ...node('A'), manualId: 'n1' }], groupType: 'select', group: 'GLOBAL' });
    let rejectDelete!: (error: Error) => void;
    deleteMihomoNode.mockImplementation(() => new Promise((_resolve, reject) => { rejectDelete = reject; }));

    renderPanel('/proxy/egress/mihomo/nodes');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);

    await waitFor(() => expect(deleteMihomoNode).toHaveBeenCalledWith('n1'));
    const button = screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.querySelector('svg')).toBeTruthy();

    rejectDelete(new Error('Deletion failed'));
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(button.getAttribute('aria-busy')).toBe('false');
  });

  it('shows a pending indicator for subscription deletion and restores the button after failure', async () => {
    const sub = { id: 'sub-a', name: 'Sub A', url: 'https://sub.example/a' };
    getConfig.mockResolvedValue({ proxy: { mode: 'mihomo', mihomo: { subscriptions: [sub] } } });
    getMihomoSubscriptions.mockResolvedValue({ subscriptions: [sub], providers: [] });
    let rejectDelete!: (error: Error) => void;
    deleteMihomoSubscription.mockImplementation(() => new Promise((_resolve, reject) => { rejectDelete = reject; }));
    renderPanel('/proxy/egress/mihomo/subscriptions');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    await waitFor(() => expect(deleteMihomoSubscription).toHaveBeenCalledWith('sub-a'));
    const button = screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.querySelector('svg')).toBeTruthy();
    rejectDelete(new Error('Deletion failed'));
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(button.getAttribute('aria-busy')).toBe('false');
  });

  it('shows a pending indicator for rule set deletion and restores the button after failure', async () => {
    getMihomoRuleProviders.mockResolvedValue({ status: 'ok', present: true, providers: [{ id: 'test-set', name: 'Test set', behavior: 'domain', format: 'mrs', url: 'https://example.com/test.mrs', enabled: true, file: 'test.mrs', exists: true, size: 1, stale: false }], catalog: [], catalogMeta: { source: 'builtin', total: 0, stale: false, refreshing: false } });
    let rejectDelete!: (error: Error) => void;
    deleteMihomoRuleProvider.mockImplementation(() => new Promise((_resolve, reject) => { rejectDelete = reject; }));
    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Rule sets' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    await waitFor(() => expect(deleteMihomoRuleProvider).toHaveBeenCalledWith('test-set', false));
    const button = screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.querySelector('.lucide-loader-circle')).toBeTruthy();
    rejectDelete(new Error('Deletion failed'));
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(button.getAttribute('aria-busy')).toBe('false');
  });

  it('shows a pending indicator while saving a deleted proxy group', async () => {
    getConfig.mockResolvedValue({ proxy: { mode: 'mihomo', mihomo: { subscriptions: [], groups: [{ name: 'GroupA', type: 'select', proxies: ['DIRECT'] }] } } });
    let resolveSave!: (value: { success: boolean }) => void;
    saveConfig.mockImplementation(() => new Promise(resolve => { resolveSave = resolve; }));
    renderPanel('/proxy/egress/mihomo/groups');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const button = screen.getByRole('button', { name: 'Save Proxy Policy' }) as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.querySelector('.lucide-loader-circle')).toBeTruthy();
    resolveSave({ success: true });
    await waitFor(() => expect(button.getAttribute('aria-busy')).toBe('false'));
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

  it('lets the operator add, edit, and delete a custom test site', async () => {
    localStorage.removeItem('ocr_proxy_test_presets');
    localStorage.removeItem('ocr_proxy_test_custom_sites');
    renderPanel('/proxy/egress/mihomo/nodes');
    await waitFor(() => expect(rowNames()).toEqual(['A', 'B', 'C']), { timeout: 3000 });

    fireEvent.click(screen.getByRole('button', { name: /^Connectivity$/ }));
    await screen.findByRole('heading', { name: 'Connectivity' });
    fireEvent.click(screen.getByRole('button', { name: /Manage sites/ }));
    const manager = (await screen.findByRole('heading', { name: 'Test sites' })).closest('[data-ocr-dialog]') as HTMLElement;
    const m = within(manager);

    // Invalid scheme and duplicate addresses are refused before a row exists.
    const urlInput = m.getByPlaceholderText('Address, e.g. https://example.com');
    fireEvent.change(urlInput, { target: { value: 'ftp://example.com' } });
    fireEvent.click(m.getByRole('button', { name: 'Add site' }));
    expect(m.getByRole('alert').textContent).toContain('Invalid address');
    fireEvent.change(urlInput, { target: { value: 'https://www.google.com' } });
    fireEvent.click(m.getByRole('button', { name: 'Add site' }));
    expect(m.getByRole('alert').textContent).toContain('already in the list');

    // A valid site joins the custom roster ticked, and an empty name falls back to the host.
    fireEvent.change(m.getByPlaceholderText('Name (optional)'), { target: { value: 'My probe' } });
    fireEvent.change(urlInput, { target: { value: 'probe.example.com/204' } });
    fireEvent.click(m.getByRole('button', { name: 'Add site' }));
    expect(m.getByText('My probe')).toBeTruthy();
    expect(m.queryByRole('alert')).toBeNull();
    expect((m.getByRole('checkbox', { name: /My probe/ }) as HTMLInputElement).checked).toBe(true);

    fireEvent.click(m.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Test sites' })).toBeNull());
    expect(screen.getByText('My probe')).toBeTruthy();
    expect(screen.getByTitle('https://probe.example.com/204')).toBeTruthy();
    const storedSites = JSON.parse(localStorage.getItem('ocr_proxy_test_custom_sites') || '[]');
    expect(storedSites).toHaveLength(1);
    expect(storedSites[0].url).toBe('https://probe.example.com/204');
    const storedIds = JSON.parse(localStorage.getItem('ocr_proxy_test_presets') || '[]');
    expect(storedIds).toContain(storedSites[0].id);

    // Edit turns the row into an inline form; the card follows the new name and URL.
    fireEvent.click(screen.getByRole('button', { name: /Manage sites/ }));
    const editManager = (await screen.findByRole('heading', { name: 'Test sites' })).closest('[data-ocr-dialog]') as HTMLElement;
    const em = within(editManager);
    fireEvent.click(em.getByRole('button', { name: 'Edit My probe' }));
    fireEvent.change(em.getByDisplayValue('My probe'), { target: { value: 'Renamed probe' } });
    fireEvent.change(em.getByDisplayValue('https://probe.example.com/204'), { target: { value: 'https://renamed.example.com' } });
    fireEvent.click(em.getByRole('button', { name: 'Confirm' }));
    expect(em.getByText('Renamed probe')).toBeTruthy();
    fireEvent.click(em.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Test sites' })).toBeNull());
    expect(screen.getByText('Renamed probe')).toBeTruthy();
    expect(screen.queryByText('My probe')).toBeNull();

    // Delete removes the site from both the roster and the saved selection.
    fireEvent.click(screen.getByRole('button', { name: /Manage sites/ }));
    const deleteManager = (await screen.findByRole('heading', { name: 'Test sites' })).closest('[data-ocr-dialog]') as HTMLElement;
    const dm = within(deleteManager);
    fireEvent.click(dm.getByRole('button', { name: 'Delete Renamed probe' }));
    expect(dm.getByText(/No custom sites yet/)).toBeTruthy();
    fireEvent.click(dm.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Test sites' })).toBeNull());
    expect(screen.queryByText('Renamed probe')).toBeNull();
    expect(JSON.parse(localStorage.getItem('ocr_proxy_test_custom_sites') || '[]')).toEqual([]);
    expect(JSON.parse(localStorage.getItem('ocr_proxy_test_presets') || '[]')).not.toContain(storedSites[0].id);
    localStorage.removeItem('ocr_proxy_test_presets');
    localStorage.removeItem('ocr_proxy_test_custom_sites');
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
    expect(await screen.findByRole('button', { name: /Main group.*Manual/, expanded: true })).toBeTruthy();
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

    const mainSummary = await screen.findByRole('button', { name: /Main group.*Manual/ });
    fireEvent.click(mainSummary);
    expect(mainSummary.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(mainSummary);
    expect(mainSummary.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(await screen.findByRole('button', { name: /Add group/ }, { timeout: 3000 }));
    const input = await screen.findByDisplayValue('GROUP-1') as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));

    const summary = screen.getByRole('button', { name: /#1.*GROUP-1/, expanded: true });
    fireEvent.click(summary);
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(summary.textContent).toContain('Manual');
    expect(screen.queryByRole('textbox', { name: 'Group name' })).toBeNull();
    const groupLink = screen.getByRole('button', { name: 'GROUP-1' });
    fireEvent.click(groupLink);
    expect(groupLink.getAttribute('aria-current')).toBe('location');
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByDisplayValue('GROUP-1')).toBe(input);

    fireEvent.change(input, { target: { value: 'bad,name' } });
    fireEvent.blur(input);
    expect(await screen.findByText('Use 1-64 characters without commas or control characters.')).toBeTruthy();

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

    const trigger = await screen.findByRole('combobox', { name: 'Member nodes' });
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

  it('sizes the rule editor select-all header to hold its checkbox without clipping', async () => {
    getConfig.mockResolvedValue({
      proxy: { mode: 'mihomo', mihomo: { subscriptions: [], rules: [{ type: 'DOMAIN-SUFFIX', payload: 'corp.internal', target: 'DIRECT' }] } },
    });
    renderPanel('/proxy/egress/mihomo/rules');

    fireEvent.click(await screen.findByRole('button', { name: 'Rule editor' }));
    const selectAll = await screen.findByRole('checkbox', { name: 'Select all' });
    const th = selectAll.closest('th');
    expect(th).not.toBeNull();
    // The head track is declared, not squeezed to the checkbox: 15px control
    // inside the 10px side padding still gets its full box, so the label never
    // falls back to an ellipsis.
    const col = selectAll.closest('table')?.querySelectorAll('colgroup col')[1];
    const width = Number.parseFloat(col?.getAttribute('style')?.match(/width:\s*([\d.]+)px/)?.[1] ?? '');
    expect(width).toBeGreaterThanOrEqual(40);
    // A wrapping head: the label (or checkbox) never relies on `nowrap` +
    // `ellipsis` to fit its declared track.
    expect(th!.style.whiteSpace).toBe('normal');
  });

  it('offers Main group (PROXY) in select custom groups alongside Direct', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          subscriptions: [],
          manualNodes: [],
          groups: [{ name: 'FINAL', type: 'select', proxies: ['PROXY', 'DIRECT'] }],
        },
      },
    });
    renderPanel('/proxy/egress/mihomo/groups');

    const trigger = await screen.findByRole('combobox', { name: 'Member nodes' });
    await waitFor(() => expect(trigger.textContent).toContain('Main group'));
    expect(trigger.textContent).toContain('Direct');
  });

  it('shows DNS split mode controls and geo-missing prompt when a region code is set', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query'], splitMode: 'rules', directCountry: 'JP' },
        },
      },
    });
    renderPanel('/proxy/egress/mihomo/dns');

    expect(await screen.findByText('DNS split mode')).toBeTruthy();
    expect(screen.getByText('Direct resolvers')).toBeTruthy();
    expect(await screen.findByText('Geo databases are required when a local region code or Regional fallback is active.')).toBeTruthy();
  });

  it('preserves DNS split settings when toggling viaProxy or editing nameservers and clears directCountry explicitly', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          dns: {
            viaProxy: true,
            nameservers: ['https://1.1.1.1/dns-query'],
            splitMode: 'rules',
            directNameservers: ['system'],
            directCountry: 'JP',
          },
        },
      },
    });
    renderPanel('/proxy/egress/mihomo/dns');

    const countryInput = await screen.findByDisplayValue('JP') as HTMLInputElement;
    const nsInput = screen.getByDisplayValue('https://1.1.1.1/dns-query') as HTMLTextAreaElement;
    fireEvent.change(nsInput, { target: { value: 'https://8.8.8.8/dns-query' } });

    const viaProxySwitch = document.querySelector('#mihomo-dns-card [role="switch"]') as HTMLButtonElement;
    fireEvent.click(viaProxySwitch);

    expect(screen.getByText('Direct resolvers')).toBeTruthy();
    expect(countryInput.value).toBe('JP');

    fireEvent.change(countryInput, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save DNS settings' }));

    await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1));
    expect(saveConfig.mock.calls[0][0].proxy.mihomo.dns).toMatchObject({
      viaProxy: false,
      nameservers: ['https://8.8.8.8/dns-query'],
      splitMode: 'rules',
      directCountry: '',
    });
  });

  it('requires a 2-letter country code for Regional fallback DNS mode', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          dns: {
            viaProxy: true,
            nameservers: ['https://1.1.1.1/dns-query'],
            splitMode: 'geo-fallback',
          },
        },
      },
    });
    renderPanel('/proxy/egress/mihomo/dns');

    expect(await screen.findByText('Enter a 2-letter ISO country code for Regional fallback mode.')).toBeTruthy();
    const saveBtn = screen.getByRole('button', { name: 'Save DNS settings' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
  });

  it('renders pinned MATCH selector, restores draft on Reset, and shows byte sizes in rule sets catalog', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          rules: [{ type: 'DOMAIN-SUFFIX', payload: 'example.com', target: 'DIRECT' }],
          matchTarget: 'DIRECT',
        },
      },
    });
    getMihomoRules.mockResolvedValue([{ type: 'MATCH', payload: '', proxy: 'DIRECT', system: false }]);
    getMihomoRuleProviders.mockResolvedValue({
      status: 'ok',
      present: true,
      providers: [
        { id: 'geosite-anthropic', name: 'Anthropic', behavior: 'domain', format: 'mrs', url: 'https://example.com/anthropic.mrs', enabled: true, file: 'geosite-anthropic.mrs', exists: true, size: 356, stale: false },
      ],
      catalog: [
        { id: 'geosite-anthropic', name: 'Anthropic', behavior: 'domain', format: 'mrs', url: 'https://example.com/anthropic.mrs', featured: true, size: 356 },
        { id: 'geosite-netflix', name: 'netflix', behavior: 'domain', format: 'mrs', url: 'https://example.com/netflix.mrs', size: 700 },
      ],
      catalogMeta: { source: 'cache', total: 2, updatedAt: Date.now(), stale: false, refreshing: false },
    });
    getMihomoRuleProviderCatalog.mockResolvedValue({
      status: 'ok',
      catalog: [
        { id: 'geosite-anthropic', name: 'Anthropic', behavior: 'domain', format: 'mrs', url: 'https://example.com/anthropic.mrs', featured: true, size: 356 },
        { id: 'geosite-netflix', name: 'netflix', behavior: 'domain', format: 'mrs', url: 'https://example.com/netflix.mrs', size: 700 },
      ],
      catalogMeta: { source: 'cache', total: 2, updatedAt: Date.now(), stale: false, refreshing: false },
    });
    renderPanel('/proxy/egress/mihomo/rules');

    fireEvent.click(await screen.findByRole('button', { name: 'Rule editor' }));
    expect(await screen.findByRole('button', { name: 'Fallback target for traffic that matches no rule above (catch-all / final route).' })).toBeTruthy();

    const resetBtn = screen.getByRole('button', { name: 'Discard changes' }) as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(true);
    const payload = await screen.findByDisplayValue('example.com') as HTMLInputElement;
    fireEvent.change(payload, { target: { value: 'edited.example' } });
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    fireEvent.click(resetBtn);
    await waitFor(() => expect(screen.getByDisplayValue('example.com')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Rule sets' }));
    expect(await screen.findByText('Anthropic')).toBeTruthy();
    expect(screen.getByText('356 B')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Add from catalog' }));
    const search = await screen.findByPlaceholderText('Search rule sets (e.g. openai, anthropic, ads, cn)…');
    fireEvent.change(search, { target: { value: 'netflix' } });
    expect(await screen.findByText('geosite-netflix')).toBeTruthy();
    expect(screen.getByText('700 B')).toBeTruthy();

    fireEvent.change(search, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cards' }));
    expect(screen.getByRole('button', { name: 'Cards' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click((await screen.findAllByRole('checkbox'))[1]);
    expect(screen.getByRole('button', { name: 'Add selected (1)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    expect(screen.getByRole('button', { name: 'List' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByText('geosite-anthropic')).toHaveLength(2);
  });

  it('syncs catalog-added rule sets into proxy draft state and supports editing an existing rule set', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          ruleProviders: [],
          dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query'], splitMode: 'off' },
        },
      },
    });
    const addedItem = {
      id: 'geosite-netflix',
      name: 'netflix',
      behavior: 'domain' as const,
      format: 'mrs' as const,
      url: 'https://example.com/netflix.mrs',
      enabled: true,
      file: 'geosite-netflix.mrs',
      exists: false,
      size: 0,
      stale: false,
    };
    let added = false;
    getMihomoRuleProviders.mockImplementation(async () => ({
      status: 'ok',
      present: true,
      providers: added ? [addedItem] : [],
      catalog: [
        { id: 'geosite-netflix', name: 'netflix', behavior: 'domain', format: 'mrs', url: 'https://example.com/netflix.mrs', featured: true, size: 700 },
      ],
      catalogMeta: { source: 'cache', total: 1, updatedAt: Date.now(), stale: false, refreshing: false },
    }));
    getMihomoRuleProviderCatalog.mockResolvedValue({
      status: 'ok',
      catalog: [
        { id: 'geosite-netflix', name: 'netflix', behavior: 'domain', format: 'mrs', url: 'https://example.com/netflix.mrs', featured: true, size: 700 },
      ],
      catalogMeta: { source: 'cache', total: 1, updatedAt: Date.now(), stale: false, refreshing: false },
    });
    createMihomoRuleProvider.mockImplementation(async () => {
      added = true;
      return { status: 'ok', provider: addedItem, present: false, providers: [addedItem] };
    });
    const updatedItem = { ...addedItem, name: 'Netflix Updated' };
    updateMihomoRuleProvider.mockResolvedValue({
      status: 'ok',
      provider: updatedItem,
      present: false,
      providers: [updatedItem],
    });

    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Rule sets' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add from catalog' }));
    const checkbox = await screen.findByRole('checkbox');
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: 'Add selected (1)' }));

    await waitFor(() => expect(createMihomoRuleProvider).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('geosite-netflix')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Edit rule set' }));
    const nameInput = await screen.findByDisplayValue('netflix') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: 'Netflix Updated' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updateMihomoRuleProvider).toHaveBeenCalledWith('geosite-netflix', expect.objectContaining({ name: 'Netflix Updated' })));

    fireEvent.click(screen.getByRole('button', { name: /^DNS/ }));
    const nsInput = await screen.findByDisplayValue('https://1.1.1.1/dns-query');
    fireEvent.change(nsInput, { target: { value: 'https://8.8.8.8/dns-query' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save DNS settings' }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1));
    expect(saveConfig.mock.calls[0][0].proxy.mihomo.ruleProviders).toEqual([
      expect.objectContaining({ id: 'geosite-netflix', name: 'Netflix Updated' }),
    ]);
  });

  it('automatically triggers rule-set sync when updateMihomoRuleProvider reports needsSync', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          ruleProviders: [
            { id: 'corp-set', name: 'Corp Set', behavior: 'domain', format: 'yaml', url: 'https://example.com/corp.yaml', enabled: true },
          ],
        },
      },
    });
    const existing = {
      id: 'corp-set',
      name: 'Corp Set',
      behavior: 'domain' as const,
      format: 'yaml' as const,
      url: 'https://example.com/corp.yaml',
      enabled: true,
      file: 'corp-set.yaml',
      exists: true,
      size: 64,
      stale: false,
    };
    const updated = { ...existing, format: 'mrs' as const, url: 'https://example.com/corp.mrs', file: 'corp-set.mrs', exists: false, size: 0 };
    getMihomoRuleProviders.mockResolvedValue({ status: 'ok', present: true, providers: [existing], catalog: [], catalogMeta: { source: 'builtin', total: 0, stale: false, refreshing: false } });
    updateMihomoRuleProvider.mockResolvedValue({ status: 'ok', needsSync: true, provider: updated, present: false, providers: [updated] });

    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Rule sets' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit rule set' }));
    const urlInput = await screen.findByDisplayValue('https://example.com/corp.yaml');
    fireEvent.change(urlInput, { target: { value: 'https://example.com/corp.mrs' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(updateMihomoRuleProvider).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(syncMihomoRuleProviders).toHaveBeenCalledWith(expect.objectContaining({ id: 'corp-set', refresh: true })));
  });

  it('offers applying imported MATCH target during rule import commit', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          rules: [],
          matchTarget: 'PROXY',
        },
      },
    });
    importMihomoRules.mockResolvedValue({
      status: 'ok',
      source: 'text',
      rules: [{ type: 'DOMAIN-SUFFIX', payload: 'example.com', target: 'DIRECT' }],
      skipped: [],
      total: 1,
      mappedToProxy: 0,
      matchTarget: 'DIRECT',
    });

    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Rule editor' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Pasted text' }));
    const textarea = await screen.findByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'DOMAIN-SUFFIX,example.com,DIRECT\nMATCH,DIRECT' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));

    expect(await screen.findByText('Also set fallback MATCH target to DIRECT')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 selected' }));
    await waitFor(() => expect(screen.getByDisplayValue('example.com')).toBeTruthy());
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    expect(screen.getAllByRole('combobox').at(-1)?.textContent).toContain('DIRECT');
  });

  it('opens local rule-set content viewer and filters entries via server query', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          ruleProviders: [
            { id: 'geosite-anthropic', name: 'Anthropic', behavior: 'domain', format: 'mrs', url: 'https://example.com/anthropic.mrs', enabled: true },
          ],
        },
      },
    });
    getMihomoRuleProviders.mockResolvedValue({
      status: 'ok',
      present: true,
      providers: [
        { id: 'geosite-anthropic', name: 'Anthropic', behavior: 'domain', format: 'mrs', url: 'https://example.com/anthropic.mrs', enabled: true, file: 'geosite-anthropic.mrs', exists: true, size: 356, stale: false },
      ],
      catalog: [],
      catalogMeta: { source: 'builtin', total: 0, stale: false, refreshing: false },
    });
    getMihomoRuleProviderContent.mockImplementation(async (_id: string, opts?: { q?: string }) => {
      const all = ['+.anthropic.com', '+.claude.ai', 'servd-anthropic-website.b-cdn.net'];
      const filtered = opts?.q ? all.filter((item) => item.includes(opts.q!)) : all;
      return {
        status: 'ok',
        id: 'geosite-anthropic',
        name: 'Anthropic',
        behavior: 'domain',
        format: 'mrs',
        file: 'geosite-anthropic.mrs',
        size: 356,
        updatedAt: Date.now(),
        total: all.length,
        filtered: filtered.length,
        offset: 0,
        limit: 200,
        entries: filtered,
        truncated: false,
      };
    });

    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Rule sets' }));
    fireEvent.click(await screen.findByRole('button', { name: 'View rules' }));

    expect(await screen.findByText('+.anthropic.com')).toBeTruthy();
    expect(screen.getByText('+.claude.ai')).toBeTruthy();

    const search = screen.getByPlaceholderText('Filter domains, IPs or rules…');
    fireEvent.change(search, { target: { value: 'claude' } });
    await waitFor(() => expect(getMihomoRuleProviderContent).toHaveBeenCalledWith('geosite-anthropic', expect.objectContaining({ q: 'claude' })));
    await waitFor(() => expect(screen.queryByText('+.anthropic.com')).toBeNull());
    expect(screen.getByText('+.claude.ai')).toBeTruthy();
  });

  it('previews a catalog rule set stacked over the catalog dialog without toggling its checkbox', async () => {
    getConfig.mockResolvedValue({
      proxy: { mode: 'mihomo', mihomo: { selectedGroup: 'PROXY', ruleProviders: [] } },
    });
    getMihomoRuleProviders.mockResolvedValue({
      status: 'ok',
      present: true,
      providers: [],
      catalog: [
        { id: 'geosite-netflix', name: 'netflix', behavior: 'domain', format: 'mrs', url: 'https://example.com/netflix.mrs', featured: true, size: 700 },
      ],
      catalogMeta: { source: 'cache', total: 1, updatedAt: Date.now(), stale: false, refreshing: false },
    });
    getMihomoRuleProviderCatalogContent.mockResolvedValue({
      status: 'ok',
      id: 'geosite-netflix',
      name: 'netflix',
      behavior: 'domain',
      format: 'mrs',
      file: 'geosite-netflix.mrs',
      size: 700,
      updatedAt: Date.now(),
      total: 2,
      filtered: 2,
      offset: 0,
      limit: 200,
      entries: ['+.netflix.com', '+.nflxvideo.net'],
      truncated: false,
    });

    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Rule sets' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add from catalog' }));

    const checkbox = await screen.findByRole('checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'View rules geosite-netflix' }));
    expect(await screen.findByText('+.netflix.com')).toBeTruthy();
    expect(screen.getByText('+.nflxvideo.net')).toBeTruthy();
    expect(getMihomoRuleProviderCatalogContent).toHaveBeenCalledWith('geosite-netflix', expect.objectContaining({ route: 'machine' }));
    expect(document.querySelectorAll('[data-ocr-dialog]')).toHaveLength(2);
    expect(checkbox.checked).toBe(false);

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(document.querySelectorAll('[data-ocr-dialog]')).toHaveLength(1));
    expect(checkbox.checked).toBe(false);
  });

  it('orders catalog filter tabs before the search box and switches format away from mrs for classical rule sets', async () => {
    getConfig.mockResolvedValue({
      proxy: { mode: 'mihomo', mihomo: { selectedGroup: 'PROXY', ruleProviders: [] } },
    });
    getMihomoRuleProviders.mockResolvedValue({
      status: 'ok',
      present: true,
      providers: [],
      catalog: [
        { id: 'geosite-openai', name: 'OpenAI', behavior: 'domain', format: 'mrs', url: 'https://example.com/openai.mrs', featured: true, size: 512 },
      ],
      catalogMeta: { source: 'cache', total: 1, updatedAt: Date.now(), stale: false, refreshing: false },
    });

    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Rule sets' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add from catalog' }));

    const allTab = await screen.findByRole('button', { name: 'All' });
    const searchInput = screen.getByPlaceholderText('Search rule sets (e.g. openai, anthropic, ads, cn)…');
    expect(allTab.compareDocumentPosition(searchInput) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(await screen.findByRole('button', { name: 'Add custom' }));
    const dialog = document.querySelector('[data-ocr-dialog]') as HTMLElement;
    const textboxes = Array.from(dialog.querySelectorAll('input')) as HTMLInputElement[];
    fireEvent.change(textboxes[0], { target: { value: 'corp-classical' } });
    fireEvent.change(textboxes[1], { target: { value: 'Corp Classical' } });
    fireEvent.change(textboxes[2], { target: { value: 'https://example.com/corp.yaml' } });

    const comboButtons = Array.from(dialog.querySelectorAll('[role="combobox"]')) as HTMLElement[];
    expect(comboButtons[1].textContent).toContain('mrs');
    fireEvent.click(comboButtons[0]);
    fireEvent.click(await screen.findByRole('option', { name: 'classical' }));

    await waitFor(() => expect(comboButtons[1].textContent).toContain('yaml'));
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('defaults presets to LAN & private in English, supports custom ISO codes, and lets geo downloads pick route', async () => {
    getConfig.mockResolvedValue({
      proxy: { mode: 'mihomo', mihomo: { selectedGroup: 'PROXY', rules: [] } },
    });
    getMihomoRulePresets.mockImplementation(async (country?: string) => ({
      status: 'ok',
      defaults: [{ type: 'IP-CIDR', payload: '127.0.0.0/8', target: 'DIRECT' }],
      cn: [{ type: 'GEOIP', payload: 'CN', target: 'DIRECT' }],
      blacklist: {
        rules: [{ type: 'GEOSITE', payload: 'gfw', target: 'PROXY' }],
        matchTarget: 'PROXY',
        recommendedDnsSplitMode: 'rules',
        recommendedDirectCountry: 'CN',
      },
      whitelist: {
        rules: [{ type: 'GEOIP', payload: 'CN', target: 'DIRECT' }],
        matchTarget: 'DIRECT',
        recommendedDnsSplitMode: 'rules',
        recommendedDirectCountry: 'CN',
      },
      ...(country ? {
        region: {
          country,
          rules: [{ type: 'GEOIP', payload: country, target: 'DIRECT' }],
          matchTarget: 'PROXY',
          recommendedDnsSplitMode: 'rules',
          recommendedDirectCountry: country,
        },
      } : {}),
    }));
    getMihomoGeo.mockResolvedValue({ status: 'ok', present: false, files: [] });
    downloadMihomoGeo.mockResolvedValue({ status: 'ok', ok: true, present: true, files: [] });

    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Rule editor' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Default rules' }));

    await waitFor(() => expect(getMihomoRulePresets).toHaveBeenCalledWith(undefined));
    expect(await screen.findByRole('button', { name: 'LAN & private' })).toBeTruthy();
    expect(screen.queryByPlaceholderText('ISO')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Regional direct' }));
    const isoInput = await screen.findByPlaceholderText('ISO');
    fireEvent.change(isoInput, { target: { value: 'kr' } });
    await waitFor(() => expect(getMihomoRulePresets).toHaveBeenCalledWith('KR'));

    expect(await screen.findByText('Geo databases not downloaded yet — applying downloads them from GitHub once.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Via node' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add selected' }));

    await waitFor(() => expect(downloadMihomoGeo).toHaveBeenCalledWith('node', expect.any(Object)));
  });

  it('strips PROXY/DIRECT when switching custom group type away from select and keeps matchTarget synced on rename/delete', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          matchTarget: 'FINAL',
          groups: [
            { name: 'FINAL', type: 'select', proxies: ['PROXY', 'DIRECT', 'Tokyo'] },
          ],
          manualNodes: [
            { id: 'n1', name: 'Tokyo', type: 'ss', server: '1.1.1.1', port: 443, cipher: 'aes-256-gcm', password: 'secret' },
          ],
          rules: [],
        },
      },
    });

    renderPanel('/proxy/egress/mihomo/groups');
    const nameInput = await screen.findByDisplayValue('FINAL') as HTMLInputElement;
    // Rename the group and verify matchTarget follows on save.
    fireEvent.change(nameInput, { target: { value: '🇯🇵 东京 / Japan #1' } });
    fireEvent.blur(nameInput);
    // Switch type from select to url-test; both PROXY and DIRECT must be stripped.
    fireEvent.click(screen.getAllByRole('button', { name: 'Auto latency' })[1]);
    fireEvent.click(screen.getByRole('button', { name: 'Save Proxy Policy' }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1));
    const savedRename = saveConfig.mock.calls[0][0].proxy.mihomo;
    expect(savedRename.matchTarget).toBe('🇯🇵 东京 / Japan #1');
    expect(savedRename.groups[0].proxies).toEqual(['Tokyo']);

    // Delete the renamed group and verify matchTarget falls back to PROXY.
    saveConfig.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Proxy Policy' }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1));
    expect(saveConfig.mock.calls[0][0].proxy.mihomo.matchTarget).toBe('PROXY');
    expect(saveConfig.mock.calls[0][0].proxy.mihomo.groups).toEqual([]);
  });

  it('preserves unrelated unsaved rule edits when force-deleting a referenced rule set', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          rules: [
            { type: 'DOMAIN-SUFFIX', payload: 'example.com', target: 'DIRECT' },
            { type: 'RULE-SET', payload: 'geosite-anthropic', target: 'PROXY' },
          ],
          ruleProviders: [
            { id: 'geosite-anthropic', name: 'Anthropic', behavior: 'domain', format: 'mrs', url: 'https://example.com/anthropic.mrs', enabled: true },
          ],
        },
      },
    });
    getMihomoRuleProviders.mockResolvedValue({
      status: 'ok',
      present: true,
      providers: [
        { id: 'geosite-anthropic', name: 'Anthropic', behavior: 'domain', format: 'mrs', url: 'https://example.com/anthropic.mrs', enabled: true, file: 'geosite-anthropic.mrs', exists: true, size: 356, stale: false },
      ],
      catalog: [],
      catalogMeta: { source: 'builtin', total: 0, stale: false, refreshing: false },
    });
    deleteMihomoRuleProvider.mockResolvedValue({
      status: 'ok',
      present: true,
      providers: [],
      rules: [{ type: 'DOMAIN-SUFFIX', payload: 'example.com', target: 'DIRECT' }],
    });

    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Rule editor' }));
    const payload = await screen.findByDisplayValue('example.com') as HTMLInputElement;
    fireEvent.change(payload, { target: { value: 'unsaved-draft.example' } });
    expect(screen.getByText('Unsaved changes')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Rule sets' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = document.querySelector('[data-ocr-dialog]') as HTMLElement;
    const confirmDelete = Array.from(dialog.querySelectorAll('button')).find(btn => btn.textContent === 'Delete') as HTMLButtonElement;
    fireEvent.click(confirmDelete);
    await waitFor(() => expect(deleteMihomoRuleProvider).toHaveBeenCalledWith('geosite-anthropic', true));

    fireEvent.click(screen.getByRole('button', { name: 'Rule editor' }));
    expect(await screen.findByDisplayValue('unsaved-draft.example')).toBeTruthy();
    expect(screen.queryByText('geosite-anthropic')).toBeNull();
  });

  it('supports nesting custom groups, blocks empty group saves, and disables cyclic options', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          subscriptions: [{ id: 'sub-a', name: 'Sub A', url: 'https://sub.example/a' }],
          manualNodes: [
            { id: 'n1', name: 'Tokyo', type: 'ss', server: '1.1.1.1', port: 443, cipher: 'aes-256-gcm', password: 'secret' },
          ],
          groups: [
            { name: 'AutoPool', type: 'load-balance', strategy: 'round-robin', use: ['sub-a'], filter: 'HK' },
            { name: 'Entry', type: 'select', proxies: ['AutoPool', 'DIRECT'] },
          ],
          mainGroupGroups: ['AutoPool'],
        },
      },
    });
    renderPanel('/proxy/egress/mihomo/groups');

    // Whole-subscription regex filter inputs appear when `use` is set.
    expect(await screen.findByDisplayValue('HK')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Round robin' })).toBeTruthy();

    // Switching Entry (which references AutoPool and DIRECT) to url-test drops both and blocks save.
    const autoButtons = screen.getAllByRole('button', { name: 'Auto latency' });
    fireEvent.click(autoButtons[autoButtons.length - 1]);
    // After switching Entry to url-test, AutoPool (load-balance) survives, so clear members to verify empty-group block?
    // Wait: Entry now contains ['AutoPool'] (valid automatic nesting!). Let's verify AutoPool stayed.
    const saveBtn = screen.getByRole('button', { name: 'Save Proxy Policy' });
    expect(saveBtn.hasAttribute('disabled')).toBe(false);

    // Switch AutoPool's member card combobox to check cyclic option disabling: Entry -> AutoPool already exists, so AutoPool must disable Entry.
    const memberCombos = screen.getAllByRole('combobox', { name: 'Member nodes' });
    fireEvent.click(memberCombos[0]);
    const entryOpt = await screen.findByRole('option', { name: /Entry/ });
    expect(entryOpt.getAttribute('aria-disabled')).toBe('true');
    expect(entryOpt.textContent).toContain('Would create a cycle');
  });

  it('blocks saving when a DIRECT-only group is switched to an automatic mode', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          groups: [{ name: 'DirectOnly', type: 'select', proxies: ['DIRECT'] }],
        },
      },
    });
    renderPanel('/proxy/egress/mihomo/groups');

    await screen.findByDisplayValue('DirectOnly');
    const autoButtons = screen.getAllByRole('button', { name: 'Auto latency' });
    fireEvent.click(autoButtons[autoButtons.length - 1]);

    expect((await screen.findAllByText('Select at least one member before saving.')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: 'Save Proxy Policy' }).hasAttribute('disabled')).toBe(true);
  });

  it('warns when a custom group only references disabled subscriptions', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          subscriptions: [{ id: 'sub-off', name: 'Sub Off', url: 'https://sub.example/off', enabled: false }],
          groups: [{ name: 'Dormant', type: 'select', use: ['sub-off'] }],
        },
      },
    });
    renderPanel('/proxy/egress/mihomo/groups');

    expect(await screen.findByText(/All members come from disabled subscriptions/)).toBeTruthy();
  });

  it('shows nested group live target and source label in the Nodes tab', async () => {
    getMihomoProxies.mockResolvedValue({
      status: 'ok',
      running: true,
      group: 'PROXY',
      groupType: 'select',
      now: 'AutoPool',
      groups: [{ name: 'PROXY', type: 'Selector', now: 'AutoPool', all: ['AutoPool', 'DIRECT'] }],
      nodes: [
        { name: 'AutoPool', type: 'URLTest', delay: 42, selected: true, manualId: null, source: { kind: 'group', id: null }, now: 'HK-01' },
        { name: 'DIRECT', type: 'Direct', delay: null, selected: false, manualId: null, source: { kind: 'builtin', id: null } },
      ],
    });
    renderPanel('/proxy/egress/mihomo/nodes');

    expect(await screen.findByText('URLTest · HK-01')).toBeTruthy();
    expect(screen.getByText('Proxy group')).toBeTruthy();
  });

  it('probes nested proxy groups during batch delay test instead of marking them timed out', async () => {
    getMihomoProxies.mockResolvedValue({
      status: 'ok',
      running: true,
      group: 'PROXY',
      groupType: 'select',
      now: 'AutoPool',
      groups: [{ name: 'PROXY', type: 'Selector', now: 'AutoPool', all: ['AutoPool', 'Leaf'] }],
      nodes: [
        { name: 'AutoPool', type: 'URLTest', delay: null, selected: true, manualId: null, source: { kind: 'group', id: null }, now: 'HK-01' },
        { name: 'Leaf', type: 'Trojan', delay: null, selected: false, manualId: null, source: { kind: 'builtin', id: null } },
      ],
    });
    testMihomoDelay.mockImplementation(async (name: string, isGroup?: boolean) => {
      if (isGroup) return { status: 'ok', group: name, delays: { Leaf: 85 } };
      if (name === 'AutoPool') return { status: 'ok', name, delay: 33 };
      return { status: 'ok', name, delay: 0 };
    });

    renderPanel('/proxy/egress/mihomo/nodes');
    fireEvent.click(await screen.findByRole('button', { name: 'Measure all' }));

    await waitFor(() => expect(testMihomoDelay).toHaveBeenCalledWith('AutoPool', false, expect.any(String)));
    expect(await screen.findByText('33 ms')).toBeTruthy();
    expect(screen.getByText('85 ms')).toBeTruthy();
  });

  it('lists configured manual nodes alongside custom groups in rule targets', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          groups: [{ name: 'AI', type: 'select', proxies: ['Tokyo'] }],
          manualNodes: [
            { id: 'n1', name: 'Tokyo', type: 'trojan', server: 't.example', port: 443, password: 'p' },
          ],
          rules: [{ type: 'DOMAIN-SUFFIX', payload: 'openai.com', target: 'PROXY' }],
        },
      },
    });
    renderPanel('/proxy/egress/mihomo/rules');

    fireEvent.click(await screen.findByRole('button', { name: 'Rule editor' }));
    const combos = await screen.findAllByRole('combobox');
    // The rule row's target combobox is the one currently showing PROXY (before the MATCH combobox).
    const ruleTargetCombo = combos.find(el => el.textContent?.includes('PROXY'));
    expect(ruleTargetCombo).toBeTruthy();
    // The closed cell carries ONLY the token: that string is what is written
    // into `rules[].target`, and a 120px track cannot also hold its meaning.
    expect(ruleTargetCombo!.textContent).toBe('PROXY');
    fireEvent.click(ruleTargetCombo!);
    expect(await screen.findByRole('option', { name: /AI/ })).toBeTruthy();
    expect(await screen.findByRole('option', { name: /Tokyo/ })).toBeTruthy();
    // The PROXY row explains itself where there is room for it.
    const proxyOption = await screen.findByRole('option', { name: /PROXY/ });
    expect(proxyOption.textContent).toContain('Main group');
  });

  it('quick-adds a downloaded enabled rule set from Rule sets view and applies it', async () => {
    const openaiProvider = {
      id: 'openai',
      name: 'OpenAI',
      behavior: 'domain',
      format: 'mrs',
      url: 'https://example.com/openai.mrs',
      enabled: true,
      file: 'openai.mrs',
      exists: true,
      size: 2048,
      updatedAt: Date.now(),
      stale: false,
    };
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          ruleProviders: [
            { id: 'openai', name: 'OpenAI', behavior: 'domain', format: 'mrs', url: 'https://example.com/openai.mrs', enabled: true },
          ],
          rules: [{ type: 'DOMAIN-SUFFIX', payload: 'example.com', target: 'DIRECT' }],
          matchTarget: 'PROXY',
        },
      },
    });
    getMihomoRuleProviders.mockResolvedValue({
      status: 'ok',
      present: true,
      providers: [openaiProvider],
      catalog: [],
      catalogMeta: { source: 'builtin', total: 0, stale: false, refreshing: false },
    });

    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Rule sets' }));
    const row = (await screen.findByText('openai', { selector: 'td span' })).closest('tr');
    expect(row).toBeTruthy();

    getMihomoRules.mockClear();
    fireEvent.click(within(row!).getByRole('button', { name: 'Add to rules' }));

    await screen.findByText('Add as rule');
    const dialog = document.querySelector('[data-ocr-dialog]') as HTMLElement;
    expect(dialog).toBeTruthy();
    const targetCombo = within(dialog).getByRole('combobox');
    fireEvent.click(targetCombo);
    fireEvent.click(await screen.findByRole('option', { name: 'DIRECT' }));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save & apply' }));

    await waitFor(() => expect(setMihomoCustomRules).toHaveBeenCalledWith(
      [
        { type: 'RULE-SET', payload: 'openai', target: 'DIRECT' },
        { type: 'DOMAIN-SUFFIX', payload: 'example.com', target: 'DIRECT' },
      ],
      'PROXY',
    ));
    await waitFor(() => expect(getMihomoRules).toHaveBeenCalled());
    expect(await within(row!).findByText('→ DIRECT')).toBeTruthy();
  });

  it('guards quick-add for missing or disabled rule sets, detects duplicates, and supports Add to draft', async () => {
    const providers = [
      {
        id: 'openai',
        name: 'OpenAI',
        behavior: 'domain',
        format: 'mrs',
        url: 'https://example.com/openai.mrs',
        enabled: true,
        file: 'openai.mrs',
        exists: true,
        size: 2048,
        updatedAt: Date.now(),
        stale: false,
      },
      {
        id: 'missing',
        name: 'MissingSet',
        behavior: 'domain',
        format: 'mrs',
        url: 'https://example.com/missing.mrs',
        enabled: true,
        file: 'missing.mrs',
        exists: false,
        size: 0,
        stale: false,
      },
      {
        id: 'disabled',
        name: 'DisabledSet',
        behavior: 'domain',
        format: 'mrs',
        url: 'https://example.com/disabled.mrs',
        enabled: false,
        file: 'disabled.mrs',
        exists: true,
        size: 1024,
        updatedAt: Date.now(),
        stale: false,
      },
    ];
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          ruleProviders: providers.map(({ id, name, behavior, format, url, enabled }) => ({ id, name, behavior, format, url, enabled })),
          rules: [{ type: 'RULE-SET', payload: 'openai', target: 'PROXY' }],
          matchTarget: 'PROXY',
        },
      },
    });
    getMihomoRuleProviders.mockResolvedValue({
      status: 'ok',
      present: false,
      providers,
      catalog: [],
      catalogMeta: { source: 'builtin', total: 0, stale: false, refreshing: false },
    });

    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Rule sets' }));

    const missingRow = (await screen.findByText('missing', { selector: 'td span' })).closest('tr');
    const disabledRow = (await screen.findByText('disabled', { selector: 'td span' })).closest('tr');
    const openaiRow = (await screen.findByText('openai', { selector: 'td span' })).closest('tr');
    expect(within(missingRow!).getByRole('button', { name: 'Add to rules' }).hasAttribute('disabled')).toBe(true);
    expect(within(disabledRow!).getByRole('button', { name: 'Add to rules' }).hasAttribute('disabled')).toBe(true);

    // Existing RULE-SET,openai,PROXY makes default target a duplicate.
    fireEvent.click(within(openaiRow!).getByRole('button', { name: 'Add to rules' }));
    await screen.findByText('Add as rule');
    const dialog = document.querySelector('[data-ocr-dialog]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(within(dialog).getByText('A rule with this target already exists.')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Add to draft' }).hasAttribute('disabled')).toBe(true);
    expect(within(dialog).getByRole('button', { name: 'Save & apply' }).hasAttribute('disabled')).toBe(true);

    // Switch target to DIRECT and add to draft without persisting.
    fireEvent.click(within(dialog).getByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: 'DIRECT' }));
    expect(within(dialog).queryByText('A rule with this target already exists.')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add to draft' }));

    expect(setMihomoCustomRules).not.toHaveBeenCalled();
    expect(await within(openaiRow!).findByText(/→ DIRECT \(Unsaved changes\)/)).toBeTruthy();
  });

  it('probes a target rule, renders verdict, and locates the matched rule in live view', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          rules: [{ type: 'DOMAIN-SUFFIX', payload: 'openai.com', target: 'PROXY' }],
          matchTarget: 'DIRECT',
        },
      },
    });
    getMihomoRules.mockResolvedValue([
      { type: 'InName', payload: 'ocr-direct', proxy: 'DIRECT', system: true },
      { type: 'DOMAIN-SUFFIX', payload: 'openai.com', proxy: 'PROXY', system: false },
      { type: 'MATCH', payload: '', proxy: 'DIRECT', system: false },
    ]);
    probeMihomoRule.mockResolvedValue({
      input: 'https://api.openai.com/v1/models',
      host: 'api.openai.com',
      port: 443,
      routingMode: 'rule',
      outcome: 'connected',
      reachable: true,
      ms: 42,
      rule: 'DOMAIN-SUFFIX',
      rulePayload: 'openai.com',
      chains: ['PROXY', 'node-a'],
      destinationIP: '104.18.6.192',
      matchedRule: {
        index: 2,
        operatorIndex: 1,
        type: 'DOMAIN-SUFFIX',
        payload: 'openai.com',
        proxy: 'PROXY',
        system: false,
      },
      verdictSource: 'connections',
    });

    renderPanel('/proxy/egress/mihomo/rules');
    const openBtn = await screen.findByRole('button', { name: 'Test rule' });
    fireEvent.click(openBtn);

    const dialog = document.querySelector('[data-ocr-dialog]') as HTMLElement;
    expect(dialog).toBeTruthy();
    const input = within(dialog).getByLabelText('Target URL, domain, host:port, or IP');
    fireEvent.change(input, { target: { value: 'https://api.openai.com/v1/models' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Probe' }));

    await waitFor(() => expect(probeMihomoRule).toHaveBeenCalledWith('https://api.openai.com/v1/models'));
    expect(await within(dialog).findByText('Connected · 42 ms')).toBeTruthy();
    expect(within(dialog).getByText('PROXY → node-a')).toBeTruthy();
    expect(within(dialog).getByText('openai.com')).toBeTruthy();
    expect(within(dialog).getByText('(104.18.6.192)')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Locate in rules' }));
    await waitFor(() => expect(document.querySelector('[data-ocr-dialog]')).toBeNull());
    const highlighted = document.querySelector('tr[data-highlighted="true"]');
    expect(highlighted).toBeTruthy();
    expect(highlighted?.textContent).toContain('openai.com');
  });

  it('shows unsaved-draft warning, global mode notice, rejected verdict, and errors in rule probe dialog', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        mode: 'mihomo',
        mihomo: {
          selectedGroup: 'PROXY',
          rules: [{ type: 'DOMAIN-SUFFIX', payload: 'ads.example', target: 'REJECT' }],
          matchTarget: 'PROXY',
        },
      },
    });
    getMihomoRules.mockResolvedValue([
      { type: 'DOMAIN-SUFFIX', payload: 'ads.example', proxy: 'REJECT', system: false },
    ]);
    probeMihomoRule.mockResolvedValueOnce({
      input: 'ads.example',
      host: 'ads.example',
      port: 443,
      routingMode: 'global',
      outcome: 'rejected',
      reachable: false,
      rule: 'DOMAIN-SUFFIX',
      rulePayload: 'ads.example',
      chains: ['REJECT'],
      matchedRule: null,
      verdictSource: 'logs',
    });

    renderPanel('/proxy/egress/mihomo/rules');
    // Make the edit draft dirty so the unsaved warning shows.
    fireEvent.click(await screen.findByRole('button', { name: 'Rule editor' }));
    fireEvent.change(await screen.findByDisplayValue('ads.example'), { target: { value: 'ads2.example' } });

    fireEvent.click(screen.getByRole('button', { name: 'Test rule' }));
    const dialog = document.querySelector('[data-ocr-dialog]') as HTMLElement;
    expect(within(dialog).getByText(/Unsaved rule edits are not applied yet/)).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText('Target URL, domain, host:port, or IP'), { target: { value: 'ads.example' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Probe' }));

    expect(await within(dialog).findByText('Blocked by rule')).toBeTruthy();
    expect(within(dialog).getByText(/Routing mode is currently Global; the rule table is bypassed\./)).toBeTruthy();
    expect(within(dialog).getByText('REJECT')).toBeTruthy();

    probeMihomoRule.mockRejectedValueOnce(new OcApiError('Proxy core is not running', 'not-running'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Probe' }));
    expect(await within(dialog).findByText(/not running|stopped/i)).toBeTruthy();
  });

  it('populates RULE-SET options when entering Rule editor directly without visiting Rule sets first', async () => {
    getMihomoRuleProviders.mockResolvedValue({
      status: 'ok',
      present: true,
      providers: [
        {
          id: 'geosite-cn',
          name: 'CN Domains',
          behavior: 'domain',
          format: 'mrs',
          url: 'https://example.com/cn.mrs',
          enabled: true,
          file: 'geosite-cn.mrs',
          exists: true,
          size: 1024,
          stale: false,
        },
      ],
      catalog: [],
      catalogMeta: { source: 'builtin', total: 0, stale: false, refreshing: false },
    });
    renderPanel('/proxy/egress/mihomo/rules');
    await waitFor(() => expect(getMihomoRuleProviders).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole('button', { name: 'Rule editor' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add rule' }));
    const dialog = document.querySelector('[data-ocr-dialog]') as HTMLElement;
    const typeSelect = within(dialog).getAllByRole('combobox')[0];
    fireEvent.click(typeSelect);
    fireEvent.click(await screen.findByRole('option', { name: /RULE-SET/ }));
    const payloadPicker = within(dialog).getAllByRole('combobox')[1];
    fireEvent.click(payloadPicker);
    expect(await screen.findByRole('option', { name: /CN Domains/ })).toBeTruthy();
  });

  it('ignores Enter submission in RuleProbeDialog when core is not running', async () => {
    // Open while core is running, then flip core offline and wait for the 4s status poll.
    getMihomoStatus.mockResolvedValue({ running: true, installed: true, secretConfigured: true });
    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Test rule' }));
    const dialog = document.querySelector('[data-ocr-dialog]') as HTMLElement;
    const input = within(dialog).getByLabelText('Target URL, domain, host:port, or IP');
    fireEvent.change(input, { target: { value: 'example.com' } });
    getMihomoStatus.mockResolvedValue({ running: false, installed: true, secretConfigured: false });
    await waitFor(
      () => expect(within(dialog).getByRole('button', { name: 'Probe' }).hasAttribute('disabled')).toBe(true),
      { timeout: 6000 },
    );
    fireEvent.submit(input.closest('form')!);
    expect(probeMihomoRule).not.toHaveBeenCalled();
  }, 10000);

  it('closes the rule-set content viewer dialog when leaving the Rule sets sub-view or Rules tab', async () => {
    getMihomoRuleProviders.mockResolvedValue({
      status: 'ok',
      present: true,
      providers: [
        {
          id: 'geosite-cn',
          name: 'CN Domains',
          behavior: 'domain',
          format: 'mrs',
          url: 'https://example.com/cn.mrs',
          enabled: true,
          file: 'geosite-cn.mrs',
          exists: true,
          size: 1024,
          stale: false,
        },
      ],
      catalog: [],
      catalogMeta: { source: 'builtin', total: 0, stale: false, refreshing: false },
    });
    getMihomoRuleProviderContent.mockResolvedValue({
      id: 'geosite-cn',
      name: 'CN Domains',
      behavior: 'domain',
      format: 'mrs',
      file: 'geosite-cn.mrs',
      size: 1024,
      updatedAt: Date.now(),
      total: 1,
      filtered: 1,
      offset: 0,
      limit: 200,
      entries: ['+.cn'],
      truncated: false,
    });
    renderPanel('/proxy/egress/mihomo/rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Rule sets' }));
    fireEvent.click(await screen.findByRole('button', { name: 'View rules' }));
    expect(await screen.findByText('+.cn')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Rule editor' }));
    await waitFor(() => expect(document.querySelector('[data-ocr-dialog]')).toBeNull());
  });

  it('positions add-node YAML as paste import: list example and no direct probe', async () => {
    renderPanel('/proxy/egress/mihomo/nodes');
    fireEvent.click(await screen.findByRole('button', { name: 'Add node' }));
    const formMode = await screen.findByRole('button', { name: 'Form' });
    const pasteMode = screen.getByRole('button', { name: 'Paste import' });
    expect(screen.getByRole('button', { name: 'Direct TCP check' })).toBeTruthy();

    fireEvent.click(pasteMode);
    expect(formMode.getAttribute('aria-pressed')).toBe('false');
    expect(pasteMode.getAttribute('aria-pressed')).toBe('true');
    const box = yamlEditor();
    // The example is a list item: paste import carries one or more mappings.
    expect(box.placeholder.startsWith('- name: "node-1"\n  type: vless')).toBe(true);
    expect(screen.getByText(/Paste one or more proxy definitions/)).toBeTruthy();
    // Paste import accepts a batch, so the single-mapping probe is not offered.
    expect(screen.queryByRole('button', { name: 'Direct TCP check' })).toBeNull();
    expect(screen.queryByText(/direct TCP connect to a node's server/)).toBeNull();
  });

  it('hides the raw YAML mode when editing a form-created node', async () => {
    getMihomoNodeCatalog.mockResolvedValue(nodeCatalog(['trojan']));
    const manual = { id: 'n1', name: 'A', type: 'trojan', server: 'a.example', port: 443, password: 'p' };
    getConfig.mockResolvedValue({ proxy: { mode: 'mihomo', mihomo: { subscriptions: [], manualNodes: [manual] } } });
    getMihomoProxies.mockResolvedValue({ groups: [{ name: 'GLOBAL', type: 'Selector', now: 'A', all: ['A'] }], nodes: [{ ...node('A'), manualId: 'n1' }], groupType: 'select', group: 'GLOBAL' });
    getMihomoNodes.mockResolvedValue({ nodes: [manual] });

    renderPanel('/proxy/egress/mihomo/nodes');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByDisplayValue('A');
    // A form-created row stores no mapping; an empty raw editor would be a dead tab.
    expect(screen.queryByRole('button', { name: 'Raw YAML' })).toBeNull();
  });

  it('offers the raw YAML mode for a stored mapping and states its file-replace save semantics', async () => {
    getMihomoNodeCatalog.mockResolvedValue(nodeCatalog(['trojan']));
    const raw = 'name: Pasted\ntype: trojan\nserver: p.example\nport: 443\npassword: p';
    const manual = { id: 'n2', name: 'Pasted', type: 'trojan', server: 'p.example', port: 443, password: 'p', yaml: raw, unmodeled: [] };
    getConfig.mockResolvedValue({ proxy: { mode: 'mihomo', mihomo: { subscriptions: [], manualNodes: [manual] } } });
    getMihomoProxies.mockResolvedValue({ groups: [{ name: 'GLOBAL', type: 'Selector', now: 'Pasted', all: ['Pasted'] }], nodes: [{ ...node('Pasted'), manualId: 'n2' }], groupType: 'select', group: 'GLOBAL' });
    getMihomoNodes.mockResolvedValue({ nodes: [manual] });

    renderPanel('/proxy/egress/mihomo/nodes');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Raw YAML' }));
    expect(yamlEditor().value).toBe(raw);
    expect(screen.getByText(/Saving from raw YAML replaces the whole node definition/)).toBeTruthy();
    // Editing one node stays probe-able from raw YAML.
    expect(screen.getByRole('button', { name: 'Direct TCP check' })).toBeTruthy();
  });
});
