import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

/** The selector browses configuration; active-mode changes require confirmation. */
const getConfig = vi.fn();
const getGlobalProxy = vi.fn();
const saveConfig = vi.fn();

vi.mock('../../lib/api', () => ({
  api: {
    getConfig: (...a: unknown[]) => getConfig(...a),
    getGlobalProxy: (...a: unknown[]) => getGlobalProxy(...a),
    saveConfig: (...a: unknown[]) => saveConfig(...a),
    getMihomoStatus: vi.fn(async () => ({ running: false, installed: false, secretConfigured: true })),
    getMihomoSubscriptions: vi.fn(async () => ({ subscriptions: [], providers: [] })),
    getMihomoSubscriptionNodes: vi.fn(async () => ({ status: 'ok', subscriptions: [] })),
    getMihomoProxies: vi.fn(async () => ({ groups: [], nodes: [], groupType: 'select', group: '' })),
    getMihomoRules: vi.fn(async () => []),
    getMihomoGeo: vi.fn(async () => ({ downloaded: false, files: [] })),
    downloadMihomoGeo: vi.fn(async () => ({ status: 'ok', ok: true, present: true, files: [] })),
    getMihomoLogs: vi.fn(async () => ({ lines: [], reset: true })),
    getMihomoDnsLogs: vi.fn(async () => ({ lines: [], reset: true, active: false, expiresAt: null })),
    setMihomoDnsCapture: vi.fn(async () => ({ active: true, expiresAt: Date.now() + 10000 })),
    clearMihomoDnsLogs: vi.fn(async () => undefined),
    getMihomoNodeCatalog: vi.fn(async () => ({ protocols: [], transport: [] })),
    getMihomoNodes: vi.fn(async () => ({ nodes: [] })),
    getMihomoDashboard: vi.fn(async () => ({ status: 'ok', downloadTotal: 0, uploadTotal: 0, memory: null, connections: [] })),
    getMihomoRulePresets: vi.fn(async () => []),
  },
  OcApiError: class extends Error {
    reasonCode?: string;
  },
}));

import { EgressPage } from './EgressPage';
import { api } from '../../lib/api';
import { I18nProvider } from '../../i18n/testing';
import { ToastProvider } from '../../components/ToastProvider';
import { ConfirmProvider } from '../../components/ConfirmProvider';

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

// The mode picker buttons are i18n labels (`proxy.modeUrl` / `proxy.modeMihomo`,
// currently 'URL mode' / 'Mihomo mode'). Match either that wording or a bare
// mode name so these tests pin the page wiring, not the label text.
const MIHOMO_MODE = /^Mihomo( mode)?(\s*Current)?$/;
const URL_MODE = /^URL( mode)?(\s*Current)?$/;

// The endpoints table carries no test ids. From a row's name input,
// `parentElement` is the row's flex line and one level up is the row wrapper,
// which carries that row's own name-charset hint (role="status").
const endpointRow = (nameInput: HTMLElement) => nameInput.parentElement as HTMLElement;
const endpointSection = (nameInput: HTMLElement) => endpointRow(nameInput).parentElement as HTMLElement;

const LocationProbe: React.FC = () => {
  const loc = useLocation();
  return <div data-testid="loc">{loc.pathname}</div>;
};

const renderPage = (entry = '/proxy/egress') => {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <I18nProvider>
        <ToastProvider>
          <ConfirmProvider>
            <Routes>
              <Route path="/proxy/egress/*" element={<EgressPage />} />
            </Routes>
            <LocationProbe />
          </ConfirmProvider>
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>
  );
};

describe('outbound proxy page mode-driven panel', () => {
  beforeEach(() => {
    // The legacy 'manual' spelling exercises the read-side alias: the page
    // normalizes it to 'url', so saves below must carry mode: 'url'.
    getConfig.mockResolvedValue({ proxy: { enabled: false, mode: 'manual', url: '', mihomo: { subscriptions: [] } } });
    getGlobalProxy.mockResolvedValue({ owner: null });
    saveConfig.mockResolvedValue({});
    vi.mocked(api.getMihomoStatus).mockResolvedValue({ running: false, installed: false, secretConfigured: true } as never);
    vi.mocked(api.getMihomoProxies).mockResolvedValue({ groups: [], nodes: [], groupType: 'select', group: '' } as never);
  });

  it('renders the URL field and no proxy core panel while the mode is url', async () => {
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });

    expect(screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Subscriptions$/ })).toBeNull();
  });

  it('renders MihomoPanel below the selector when the draft mode switches to mihomo', async () => {
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });

    fireEvent.click(screen.getByRole('button', { name: MIHOMO_MODE }));
    expect(await screen.findByRole('button', { name: /^Subscriptions$/ })).toBeTruthy();
    expect(screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080').closest('[style*="display: none"]')).toBeTruthy();

    // Switching back before saving hides the panel and restores the URL field.
    fireEvent.click(screen.getByRole('button', { name: URL_MODE }));
    expect(screen.queryByRole('button', { name: /^Subscriptions$/ })).toBeNull();
    expect(screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080')).toBeTruthy();
  });

  it('offers a machine-route geo download when a mihomo switch is refused with geo-missing, then retries it', async () => {
    const refused = new Error('GEOIP/GEOSITE rules or geo-based DNS split need the geo databases');
    (refused as any).code = 'geo-missing';
    saveConfig.mockRejectedValueOnce(refused);
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });

    fireEvent.click(screen.getByRole('button', { name: MIHOMO_MODE }));
    await screen.findByRole('button', { name: /^Subscriptions$/ });
    fireEvent.click(screen.getByRole('button', { name: 'Switch to this mode' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Switch to this mode' }).at(-1)!);
    expect(await screen.findByText(/Geo databases needed to switch/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /^URL mode\s*Current$/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Download and switch/ }));

    await waitFor(() => expect(api.downloadMihomoGeo).toHaveBeenCalledWith('machine', expect.anything()));
    // The refused write is replayed automatically once the databases land.
    await screen.findByRole('button', { name: /^Subscriptions$/ });
    const calls = saveConfig.mock.calls;
    expect(calls.length).toBe(2);
    expect((calls[1][0] as any).proxy.mode).toBe('mihomo');
  });

  const headerOf = (name: RegExp) => screen.getByRole('button', { name }).closest('.card')!.querySelector('.card-header') as HTMLElement;

  it('mounts MihomoPanel directly when the saved mode is mihomo and keeps Save out of the toolbar', async () => {
    getConfig.mockResolvedValue({ proxy: { enabled: true, mode: 'mihomo', url: '', mihomo: { subscriptions: [] } } });
    renderPage();
    expect(await screen.findByRole('button', { name: /^Subscriptions$/ })).toBeTruthy();
    expect(within(headerOf(MIHOMO_MODE)).queryByRole('button', { name: /Save Proxy Policy/ })).toBeNull();
  });

  it('portals the live-node pill into the card header in proxy core mode', async () => {
    getConfig.mockResolvedValue({ proxy: { enabled: true, mode: 'mihomo', url: '', mihomo: { subscriptions: [] } } });
    vi.mocked(api.getMihomoStatus).mockResolvedValue({ running: true, installed: true, secretConfigured: true } as never);
    vi.mocked(api.getMihomoProxies).mockResolvedValue({
      groups: [{ name: 'GLOBAL', type: 'Selector', now: 'us01', all: ['us01'] }],
      nodes: [{ name: 'us01', type: 'Hysteria2', delay: null, selected: true, manualId: null, source: { kind: 'manual', id: 'n1' } }],
      groupType: 'select',
      group: 'GLOBAL',
    } as never);
    renderPage('/proxy/egress/mihomo/dashboard');

    const pill = await screen.findByRole('button', { name: /Current node/ });
    expect(within(headerOf(MIHOMO_MODE)).getByRole('button', { name: /Current node/ })).toBe(pill);

    fireEvent.click(pill);
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/nodes'));
  });

  it('commits the master switch immediately via merge-on-write save', async () => {
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });

    fireEvent.click(screen.getByRole('switch'));
    await vi.waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveConfig).toHaveBeenLastCalledWith({
      proxy: expect.objectContaining({ enabled: true, mode: 'url', mihomo: { subscriptions: [] } }),
    });
  });

  it('views without writing, and changes mode only after confirmation without saving the URL draft', async () => {
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });
    fireEvent.change(screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080'), { target: { value: 'http://draft:1' } });
    fireEvent.click(screen.getByRole('button', { name: MIHOMO_MODE }));
    await screen.findByRole('button', { name: /^Subscriptions$/ });
    expect(saveConfig).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Switch to this mode' }));
    expect(screen.getByText(/Existing connections or sessions may be interrupted/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(saveConfig).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Switch to this mode' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Switch to this mode' }).at(-1)!);
    await waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveConfig).toHaveBeenLastCalledWith({ proxy: expect.objectContaining({ enabled: false, mode: 'mihomo', url: '' }) });
    fireEvent.click(screen.getByRole('button', { name: URL_MODE }));
    expect((screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080') as HTMLInputElement).value).toBe('http://draft:1');
    expect((screen.getByRole('button', { name: 'Switch to this mode' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('does not save a URL draft when the master switch changes', async () => {
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });
    fireEvent.change(screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080'), { target: { value: 'http://draft:1' } });
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveConfig).toHaveBeenLastCalledWith({ proxy: expect.objectContaining({ enabled: true, url: '' }) });
    expect(screen.getByRole('button', { name: /Discard changes/ })).toBeTruthy();
  });

  it('keeps the core draft when changing auto-start or browsing the URL tab', async () => {
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });
    fireEvent.click(screen.getByRole('button', { name: MIHOMO_MODE }));
    fireEvent.click(await screen.findByRole('button', { name: 'General' }));
    const port = await screen.findByDisplayValue('7890');
    fireEvent.change(port, { target: { value: '8888' } });
    const row = screen.getByText('Keep the core running with the gateway').closest('label')!;
    fireEvent.click(within(row).getByRole('switch'));
    await waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveConfig).toHaveBeenLastCalledWith({ proxy: expect.objectContaining({ mihomo: expect.not.objectContaining({ mixedPort: 8888 }) }) });
    expect((screen.getByRole('button', { name: 'Switch to this mode' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: URL_MODE }));
    fireEvent.click(screen.getByRole('button', { name: MIHOMO_MODE }));
    fireEvent.click(screen.getByRole('button', { name: 'General' }));
    expect(screen.getByDisplayValue('8888')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Switch to this mode' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('turns the outbound proxy off through the switch', async () => {
    getConfig.mockResolvedValue({ proxy: { enabled: true, mode: 'manual', url: 'http://x', mihomo: { subscriptions: [] } } });
    renderPage();
    await screen.findByRole('button', { name: URL_MODE });

    fireEvent.click(screen.getByRole('switch'));
    await vi.waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveConfig).toHaveBeenLastCalledWith({
      proxy: expect.objectContaining({ enabled: false, mode: 'url', mihomo: { subscriptions: [] } }),
    });
  });

  it('puts the Save button inside the URL form only', async () => {
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });
    expect(within(headerOf(MIHOMO_MODE)).queryByRole('button', { name: /^Save settings$/ })).toBeNull();
    const field = screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080');
    // Save lives in the URL panel (the card body), not the toolbar header.
    expect(within(field.closest('.card') as HTMLElement).getByRole('button', { name: /^Save settings$/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: MIHOMO_MODE }));
    await screen.findByRole('button', { name: /^Subscriptions$/ });
    expect(screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080').closest('[style*="display: none"]')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Save settings$/ })).toBeNull();
  });

  it('canonicalizes the bare address to the dashboard section in proxy core mode', async () => {
    getConfig.mockResolvedValue({ proxy: { enabled: false, mode: 'mihomo', url: '', mihomo: { subscriptions: [] } } });
    renderPage('/proxy/egress');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/dashboard'));
    await screen.findByRole('button', { name: /^Subscriptions$/ });
  });

  it('keeps a deep-linked proxy core section and updates the address from its sub-nav', async () => {
    getConfig.mockResolvedValue({ proxy: { enabled: false, mode: 'mihomo', url: '', mihomo: { subscriptions: [] } } });
    renderPage('/proxy/egress/mihomo/nodes');
    await screen.findByRole('button', { name: /^Subscriptions$/ });
    expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/nodes');
    expect(screen.getByRole('button', { name: /^Nodes$/ }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: /^Rules$/ }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/rules'));
    expect(screen.getByRole('button', { name: /^Rules$/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('opens a deep-linked core section for viewing even when URL mode is active', async () => {
    renderPage('/proxy/egress/mihomo/nodes');
    await screen.findByRole('button', { name: /^Subscriptions$/ });
    expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/nodes');
    expect(screen.getByRole('button', { name: /^URL mode\s*Current$/ })).toBeTruthy();
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it('canonicalizes the retired /proxy/egress/clash/<section> spelling to mihomo', async () => {
    getConfig.mockResolvedValue({ proxy: { enabled: false, mode: 'mihomo', url: '', mihomo: { subscriptions: [] } } });
    renderPage('/proxy/egress/clash/nodes');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/nodes'));
    await screen.findByRole('button', { name: /^Subscriptions$/ });
  });

  it('canonicalizes the retired endpoint-probe section to nodes with the dialog open', async () => {
    getConfig.mockResolvedValue({ proxy: { enabled: false, mode: 'mihomo', url: '', mihomo: { subscriptions: [] } } });
    renderPage('/proxy/egress/mihomo/test');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/nodes'));
    expect(screen.getByRole('button', { name: /^Nodes$/ }).getAttribute('aria-pressed')).toBe('true');
    expect(await screen.findByText('Probe every endpoint')).toBeTruthy();
  });

  it('edits named endpoints and persists them on save; model-split routes live on the Patterns page (ADR-0022 amendment)', async () => {
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });

    // Add one named endpoint; it becomes primary by default (first row).
    fireEvent.click(screen.getByRole('button', { name: /^Add endpoint$/ }));
    const nameInputs = screen.getAllByPlaceholderText('name label');
    expect(nameInputs.length).toBe(1);
    fireEvent.change(nameInputs[0], { target: { value: 'A' } });
    fireEvent.change(screen.getByPlaceholderText('http://user:pass@host:port · socks5://user:pass@host:port'), {
      target: { value: 'socks5://u:p@1.2.3.4:1080' },
    });

    // This page owns endpoint controls only — no route target picker here.
    expect(screen.queryByRole('combobox', { name: 'endpoint' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Save settings$/ }));
    await vi.waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveConfig).toHaveBeenLastCalledWith({
      proxy: expect.objectContaining({
        mode: 'url',
        endpoints: expect.arrayContaining([
          expect.objectContaining({ name: 'A', url: 'socks5://u:p@1.2.3.4:1080', primary: true }),
        ]),
      }),
    });
    // Routes are never written from this page.
    expect(saveConfig.mock.calls.at(-1)?.[0].proxy.routes).toBeUndefined();
  });

  // ADR-0022 amendment 2026-12-28: endpoint names share the mihomo group-name
  // charset, because a route target is ONE namespace across modes.
  it('blocks a new endpoint name outside the proxy-group charset and unblocks it once fixed', async () => {
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });

    fireEvent.click(screen.getByRole('button', { name: /^Add endpoint$/ }));
    const nameInput = screen.getByPlaceholderText('name label');
    const list = endpointSection(nameInput);
    const save = () => screen.getByRole('button', { name: /^Save settings$/ }) as HTMLButtonElement;
    const calls = () => saveConfig.mock.calls.length;

    // The required name is still empty → blocked, nothing written.
    expect(save().disabled).toBe(true);
    const baseline = calls();

    fireEvent.change(screen.getByPlaceholderText('http://user:pass@host:port · socks5://user:pass@host:port'), {
      target: { value: 'http://1.2.3.4:8080' },
    });

    // A CJK label can never equal a legal group name → the row is marked, the
    // hint shows and Save stays out of reach (a route pointing at it would
    // dangle the moment the mode switches).
    fireEvent.change(nameInput, { target: { value: '东京,出口' } });
    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    expect(within(list).getByRole('status').textContent).toMatch(/proxy group names/);
    expect(save().disabled).toBe(true);
    expect(calls()).toBe(baseline);

    fireEvent.change(nameInput, { target: { value: '🇯🇵 东京 / Japan #1' } });
    expect(nameInput.getAttribute('aria-invalid')).toBeNull();
    expect(within(list).queryByRole('status')).toBeNull();
    expect(save().disabled).toBe(false);

    fireEvent.click(save());
    await vi.waitFor(() => expect(calls()).toBeGreaterThan(baseline));
    expect(saveConfig).toHaveBeenLastCalledWith({
      proxy: expect.objectContaining({
        mode: 'url',
        endpoints: expect.arrayContaining([
          expect.objectContaining({ name: '🇯🇵 东京 / Japan #1', url: 'http://1.2.3.4:8080', primary: true }),
        ]),
      }),
    });
  });

  it('grandfatheres a legacy out-of-charset name: it warns but still saves, until renamed to another bad name', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        enabled: true,
        mode: 'url',
        url: '',
        endpoints: [{ id: 'legacy-1', name: '东京,出口', url: 'http://1.2.3.4:8080', primary: true }],
        mihomo: { subscriptions: [] },
      },
    });
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });

    const nameInput = screen.getByPlaceholderText('name label') as HTMLInputElement;
    const row = endpointRow(nameInput);
    const list = endpointSection(nameInput);
    const save = () => screen.getByRole('button', { name: /^Save settings$/ }) as HTMLButtonElement;
    const calls = () => saveConfig.mock.calls.length;
    const baseline = calls();

    // An already-saved name outside the charset loads as-is: a reminder, not an
    // error — the operator is never locked out of an existing row.
    expect(nameInput.value).toBe('东京,出口');
    expect(nameInput.getAttribute('aria-invalid')).toBeNull();
    expect(within(list).getByRole('status').textContent).toMatch(/proxy group names/);
    // Untouched draft: Save is idle because there is nothing to save, not because
    // the name blocks it.
    expect(save().disabled).toBe(true);

    // Editing another field on the legacy row keeps the old name and stays saveable.
    fireEvent.change(within(row).getByPlaceholderText('http://user:pass@host:port · socks5://user:pass@host:port'), {
      target: { value: 'http://1.2.3.4:9090' },
    });
    expect(save().disabled).toBe(false);

    fireEvent.click(save());
    await vi.waitFor(() => expect(calls()).toBeGreaterThan(baseline));
    expect(saveConfig).toHaveBeenLastCalledWith({
      proxy: expect.objectContaining({
        endpoints: expect.arrayContaining([
          expect.objectContaining({ name: '东京,出口', url: 'http://1.2.3.4:9090' }),
        ]),
      }),
    });

    // Renaming the legacy row to ANOTHER out-of-charset name is a new write → blocked.
    fireEvent.change(nameInput, { target: { value: '大阪,出口' } });
    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    expect(save().disabled).toBe(true);

    // Renaming it INTO the charset clears the reminder and saves.
    fireEvent.change(nameInput, { target: { value: 'osaka-1' } });
    expect(within(list).queryByRole('status')).toBeNull();
    expect(save().disabled).toBe(false);
  });

  it('blocks case-only duplicate endpoint names — route matching ignores case and the sanitizer would drop the second row', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        enabled: true,
        mode: 'url',
        url: '',
        endpoints: [
          { id: 'a', name: 'Tokyo', url: 'http://a:8080', primary: true },
          { id: 'b', name: 'tokyo', url: 'http://b:8080' },
        ],
        mihomo: { subscriptions: [] },
      },
    });
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });

    const inputs = screen.getAllByPlaceholderText('name label');
    const list = endpointSection(inputs[0]);
    const save = () => screen.getByRole('button', { name: /^Save settings$/ }) as HTMLButtonElement;

    // Both rows are marked and the hint explains the dedupe hazard.
    expect(inputs[0].getAttribute('aria-invalid')).toBe('true');
    expect(inputs[1].getAttribute('aria-invalid')).toBe('true');
    expect(within(list).getByRole('status').textContent).toMatch(/unique/i);

    // Dirty via another field, yet Save stays blocked: the write would collapse
    // to one row while the draft (and the console) still show two.
    fireEvent.change(within(endpointRow(inputs[1])).getByPlaceholderText('http://user:pass@host:port · socks5://user:pass@host:port'), {
      target: { value: 'http://1.2.3.4:7070' },
    });
    expect(save().disabled).toBe(true);

    // De-duplicate → saveable.
    fireEvent.change(inputs[1], { target: { value: 'osaka' } });
    expect(within(list).queryByRole('status')).toBeNull();
    expect(save().disabled).toBe(false);
  });

  it('persists clearing every named endpoint with an explicit empty list', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        enabled: true,
        mode: 'url',
        url: 'http://fallback:7890',
        endpoints: [{ id: 'a', name: 'Tokyo', url: 'http://a:8080', primary: true }],
        mihomo: { subscriptions: [] },
      },
    });
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });

    fireEvent.click(screen.getByRole('button', { name: 'Remove endpoint' }));
    expect(screen.queryByPlaceholderText('name label')).toBeNull();
    const save = screen.getByRole('button', { name: /^Save settings$/ }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);

    await vi.waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveConfig.mock.calls.at(-1)?.[0].proxy.endpoints).toEqual([]);
  });

  it('stays dirty when the server sanitizer drops a saved endpoint row', async () => {
    getConfig.mockResolvedValue({
      proxy: {
        enabled: true,
        mode: 'url',
        url: '',
        endpoints: [{ id: 'a', name: 'Tokyo', url: 'http://a:8080', primary: true }],
        mihomo: { subscriptions: [] },
      },
    });
    saveConfig.mockResolvedValue({
      status: 'ok',
      proxy: { enabled: true, mode: 'url', url: '', mihomo: { subscriptions: [] } },
    });
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });

    fireEvent.change(screen.getByPlaceholderText('http://user:pass@host:port · socks5://user:pass@host:port'), {
      target: { value: 'bogus://dropped-by-sanitizer' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Save settings$/ }));

    // The server stored no endpoints: the draft row is not reported as saved.
    await screen.findByRole('button', { name: /Discard changes/ });
  });

  it('offers a discard-changes button only while dirty, and it re-pulls the saved draft', async () => {
    getConfig.mockResolvedValue({
      proxy: { enabled: true, mode: 'url', url: 'http://saved:7890', endpoints: [], mihomo: { subscriptions: [] } },
    });
    renderPage();
    await screen.findByRole('button', { name: MIHOMO_MODE });

    const urlField = () => screen.getByPlaceholderText(
      'http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080',
    ) as HTMLInputElement;
    expect(urlField().value).toBe('http://saved:7890');
    // Nothing to discard yet: the button is absent, not mysteriously disabled.
    expect(screen.queryByRole('button', { name: /Discard changes/ })).toBeNull();

    fireEvent.change(urlField(), { target: { value: 'http://typo:1' } });
    const discard = await screen.findByRole('button', { name: /Discard changes/ });

    fireEvent.click(discard);
    await waitFor(() => expect(urlField().value).toBe('http://saved:7890'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Discard changes/ })).toBeNull());
    // Discarding is a re-read, never a write.
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it('falls back to the dashboard for an unknown section segment', async () => {
    getConfig.mockResolvedValue({ proxy: { enabled: false, mode: 'mihomo', url: '', mihomo: { subscriptions: [] } } });
    renderPage('/proxy/egress/mihomo/bogus');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/dashboard'));
    await screen.findByRole('button', { name: /^Subscriptions$/ });
  });
});
