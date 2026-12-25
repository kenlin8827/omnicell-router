import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

/**
 * Top of the Outbound Proxy page picks the mode; the panel that mode owns
 * renders below it (`manual` = URL field, `mihomo` = MihomoPanel). The switch
 * and mode commit immediately; only the manual URL needs the Save button.
 */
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
import { I18nProvider } from '../../i18n/I18nContext';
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
    getConfig.mockResolvedValue({ proxy: { enabled: false, mode: 'manual', url: '', mihomo: { subscriptions: [] } } });
    getGlobalProxy.mockResolvedValue({ owner: null });
    saveConfig.mockResolvedValue({});
    vi.mocked(api.getMihomoStatus).mockResolvedValue({ running: false, installed: false, secretConfigured: true } as never);
    vi.mocked(api.getMihomoProxies).mockResolvedValue({ groups: [], nodes: [], groupType: 'select', group: '' } as never);
  });

  it('renders the manual URL field and no proxy core panel while the mode is manual', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Built-in Proxy Core/ });

    expect(screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Subscriptions$/ })).toBeNull();
  });

  it('renders MihomoPanel below the selector when the draft mode switches to mihomo', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Built-in Proxy Core/ });

    fireEvent.click(screen.getByRole('button', { name: /Built-in Proxy Core/ }));
    expect(await screen.findByRole('button', { name: /^Subscriptions$/ })).toBeTruthy();
    expect(screen.queryByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080')).toBeNull();

    // Switching back before saving hides the panel and restores the URL field.
    fireEvent.click(screen.getByRole('button', { name: /Manual proxy URL/ }));
    expect(screen.queryByRole('button', { name: /^Subscriptions$/ })).toBeNull();
    expect(screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080')).toBeTruthy();
  });

  const headerOf = (name: RegExp) => screen.getByRole('button', { name }).closest('.card-header') as HTMLElement;

  it('mounts MihomoPanel directly when the saved mode is mihomo and keeps Save out of the toolbar', async () => {
    getConfig.mockResolvedValue({ proxy: { enabled: true, mode: 'mihomo', url: '', mihomo: { subscriptions: [] } } });
    renderPage();
    expect(await screen.findByRole('button', { name: /^Subscriptions$/ })).toBeTruthy();
    expect(within(headerOf(/Built-in Proxy Core/)).queryByRole('button', { name: /Save Proxy Policy/ })).toBeNull();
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
    expect(within(headerOf(/Built-in Proxy Core/)).getByRole('button', { name: /Current node/ })).toBe(pill);

    fireEvent.click(pill);
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/nodes'));
  });

  it('commits the master switch immediately via merge-on-write save', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Built-in Proxy Core/ });

    fireEvent.click(screen.getByRole('switch'));
    await vi.waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveConfig).toHaveBeenLastCalledWith({
      proxy: expect.objectContaining({ enabled: true, mode: 'manual', mihomo: { subscriptions: [] } }),
    });
  });

  it('commits mode changes without toggling the enable switch', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Built-in Proxy Core/ });

    fireEvent.click(screen.getByRole('button', { name: /Built-in Proxy Core/ }));
    await vi.waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveConfig).toHaveBeenLastCalledWith({
      proxy: expect.objectContaining({ enabled: false, mode: 'mihomo', mihomo: { subscriptions: [] } }),
    });
  });

  it('turns the outbound proxy off through the switch', async () => {
    getConfig.mockResolvedValue({ proxy: { enabled: true, mode: 'manual', url: 'http://x', mihomo: { subscriptions: [] } } });
    renderPage();
    await screen.findByRole('button', { name: /Manual proxy URL/ });

    fireEvent.click(screen.getByRole('switch'));
    await vi.waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveConfig).toHaveBeenLastCalledWith({
      proxy: expect.objectContaining({ enabled: false, mode: 'manual', mihomo: { subscriptions: [] } }),
    });
  });

  it('puts the Save button inside the manual URL form only', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Built-in Proxy Core/ });
    expect(within(headerOf(/Built-in Proxy Core/)).queryByRole('button', { name: /^Save settings$/ })).toBeNull();
    const field = screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080');
    expect(within(field.parentElement as HTMLElement).getByRole('button', { name: /^Save settings$/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Built-in Proxy Core/ }));
    await screen.findByRole('button', { name: /^Subscriptions$/ });
    expect(screen.queryByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080')).toBeNull();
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

  it('drops a proxy core sub-route when the saved mode is manual', async () => {
    renderPage('/proxy/egress/mihomo/nodes');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress'));
    expect(screen.queryByRole('button', { name: /^Subscriptions$/ })).toBeNull();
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

  it('falls back to the dashboard for an unknown section segment', async () => {
    getConfig.mockResolvedValue({ proxy: { enabled: false, mode: 'mihomo', url: '', mihomo: { subscriptions: [] } } });
    renderPage('/proxy/egress/mihomo/bogus');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/proxy/egress/mihomo/dashboard'));
    await screen.findByRole('button', { name: /^Subscriptions$/ });
  });
});
