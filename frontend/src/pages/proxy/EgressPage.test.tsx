import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

/**
 * Top of the Outbound Proxy page picks the mode; the panel that mode owns
 * renders below it (`manual` = URL field, `mihomo` = ClashPanel). The switch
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
    getMihomoProxies: vi.fn(async () => ({ groups: [], nodes: [], groupType: 'select', group: '' })),
    getMihomoRules: vi.fn(async () => []),
    getMihomoGeo: vi.fn(async () => ({ downloaded: false, files: [] })),
    getMihomoLogs: vi.fn(async () => ({ lines: [], reset: true })),
    getMihomoNodeCatalog: vi.fn(async () => ({ protocols: [], transport: [] })),
    getMihomoNodes: vi.fn(async () => ({ nodes: [] })),
    getMihomoRulePresets: vi.fn(async () => []),
  },
  OcApiError: class extends Error {
    reasonCode?: string;
  },
}));

import { EgressPage } from './EgressPage';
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

const renderPage = () => {
  render(
    <MemoryRouter>
      <I18nProvider>
        <ToastProvider>
          <ConfirmProvider>
            <EgressPage />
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
  });

  it('renders the manual URL field and no Clash panel while the mode is manual', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Built-in Clash/ });

    expect(screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Subscriptions$/ })).toBeNull();
  });

  it('renders ClashPanel below the selector when the draft mode switches to mihomo', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Built-in Clash/ });

    fireEvent.click(screen.getByRole('button', { name: /Built-in Clash/ }));
    expect(await screen.findByRole('button', { name: /^Subscriptions$/ })).toBeTruthy();
    expect(screen.queryByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080')).toBeNull();

    // Switching back before saving hides the panel and restores the URL field.
    fireEvent.click(screen.getByRole('button', { name: /Manual proxy URL/ }));
    expect(screen.queryByRole('button', { name: /^Subscriptions$/ })).toBeNull();
    expect(screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080')).toBeTruthy();
  });

  const headerOf = (name: RegExp) => screen.getByRole('button', { name }).closest('.card-header') as HTMLElement;

  it('mounts ClashPanel directly when the saved mode is mihomo and keeps Save out of the toolbar', async () => {
    getConfig.mockResolvedValue({ proxy: { enabled: true, mode: 'mihomo', url: '', mihomo: { subscriptions: [] } } });
    renderPage();
    expect(await screen.findByRole('button', { name: /^Subscriptions$/ })).toBeTruthy();
    expect(within(headerOf(/Built-in Clash/)).queryByRole('button', { name: /Save Proxy Policy/ })).toBeNull();
  });

  it('commits the master switch immediately via merge-on-write save', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Built-in Clash/ });

    fireEvent.click(screen.getByRole('switch'));
    await vi.waitFor(() => expect(saveConfig).toHaveBeenCalled());
    expect(saveConfig).toHaveBeenLastCalledWith({
      proxy: expect.objectContaining({ enabled: true, mode: 'manual', mihomo: { subscriptions: [] } }),
    });
  });

  it('commits mode changes without toggling the enable switch', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Built-in Clash/ });

    fireEvent.click(screen.getByRole('button', { name: /Built-in Clash/ }));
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
    await screen.findByRole('button', { name: /Built-in Clash/ });
    expect(within(headerOf(/Built-in Clash/)).queryByRole('button', { name: /^Save settings$/ })).toBeNull();
    const field = screen.getByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080');
    expect(within(field.parentElement as HTMLElement).getByRole('button', { name: /^Save settings$/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Built-in Clash/ }));
    await screen.findByRole('button', { name: /^Subscriptions$/ });
    expect(screen.queryByPlaceholderText('http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Save settings$/ })).toBeNull();
  });
});
