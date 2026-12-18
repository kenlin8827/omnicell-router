import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const getGlobalProxy = vi.fn();
const enableGlobalProxy = vi.fn();
const disableGlobalProxy = vi.fn();
const installTunRuntime = vi.fn();
const cancelMihomoTransfer = vi.fn();

vi.mock('../../lib/api', () => ({
  api: {
    getGlobalProxy: (...a: unknown[]) => getGlobalProxy(...a),
    enableGlobalProxy: (...a: unknown[]) => enableGlobalProxy(...a),
    disableGlobalProxy: (...a: unknown[]) => disableGlobalProxy(...a),
    installTunRuntime: (...a: unknown[]) => installTunRuntime(...a),
    cancelMihomoTransfer: (...a: unknown[]) => cancelMihomoTransfer(...a),
  },
}));

vi.mock('../../lib/clipboard', () => ({
  copyToClipboard: vi.fn(async () => true),
}));

import { GlobalProxyPage } from './GlobalProxyPage';
import { I18nProvider } from '../../i18n/I18nContext';
import { ToastProvider } from '../../components/ToastProvider';

const INGRESS = { port: 4555, enabled: true, running: true };
const PAC_URL = 'http://127.0.0.1:3000/proxy.pac';

const status = (over: Record<string, unknown> = {}) => ({
  mode: 'system-proxy',
  availableModes: ['system-proxy'],
  state: 'on',
  supported: true,
  currentServer: '127.0.0.1:4555',
  ingress: INGRESS,
  proxyEnabled: true,
  pacUrl: PAC_URL,
  ...over,
});

const renderPage = () =>
  render(
    <MemoryRouter>
      <I18nProvider>
        <ToastProvider>
          <GlobalProxyPage />
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );

describe('GlobalProxyPage — capture mode chooser (system proxy / TUN)', () => {
  beforeEach(() => {
    getGlobalProxy.mockReset();
    enableGlobalProxy.mockReset();
    disableGlobalProxy.mockReset();
    installTunRuntime.mockReset();
    cancelMihomoTransfer.mockReset();
  });

  it('offers both capture modes and serves the PAC URL from the page', async () => {
    getGlobalProxy.mockResolvedValue(status());
    renderPage();

    expect(await screen.findByText('Capture mode')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'System proxy' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: 'TUN mode' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('button', { name: /active/i }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /show pac url/i }));

    const input = await screen.findByDisplayValue(PAC_URL);
    expect(input).toBeTruthy();
  });

  it('shows the concrete TUN unavailable reason instead of the old placeholder', async () => {
    getGlobalProxy.mockResolvedValue(status({
      availableModes: ['system-proxy'],
      tun: { available: false, reason: 'platform-unsupported', active: false, configured: false },
    }));
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    expect(screen.getByRole('radio', { name: 'TUN mode' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/This platform does not support TUN capture/i)).toBeTruthy();
    // The button stays clickable: a disabled button hides the reason behind a
    // hover-only tooltip. Clicking surfaces the same reason as a toast instead.
    const enable = screen.getByRole('button', { name: /enable tun mode/i });
    expect(enable.hasAttribute('disabled')).toBe(false);
    fireEvent.click(enable);
    await waitFor(() => expect(screen.getAllByText(/This platform does not support TUN capture/i).length).toBeGreaterThan(1));
    expect(enableGlobalProxy).not.toHaveBeenCalled();
  });

  it('shows platform-specific elevation steps when TUN requires privileges', async () => {
    getGlobalProxy.mockResolvedValue(status({
      platform: 'win32',
      availableModes: ['system-proxy'],
      tun: { available: false, reason: 'privilege-required', active: false, configured: false },
    }));
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    expect(screen.getByText('Restart with elevation')).toBeTruthy();
    expect(screen.getByText(/Run as administrator/i)).toBeTruthy();
  });

  it('offers the TUN runtime install button for a missing Windows driver and starts the transfer', async () => {
    getGlobalProxy.mockResolvedValue(status({
      platform: 'win32',
      availableModes: ['system-proxy'],
      tun: { available: false, reason: 'driver-missing', active: false, configured: false },
    }));
    installTunRuntime.mockResolvedValue({ status: 'ok', ok: true });
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    const install = screen.getByRole('button', { name: /download and install tun components/i });
    expect(install.hasAttribute('disabled')).toBe(false);
    fireEvent.click(install);
    await waitFor(() => expect(installTunRuntime).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getGlobalProxy.mock.calls.length).toBeGreaterThan(1));
  });

  it('does not offer the install button where the refusal cannot be fixed by downloading', async () => {
    getGlobalProxy.mockResolvedValue(status({
      platform: 'win32',
      availableModes: ['system-proxy'],
      tun: { available: false, reason: 'privilege-required', active: false, configured: false },
    }));
    const { unmount } = renderPage();
    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    expect(screen.queryByRole('button', { name: /download and install tun components/i })).toBeNull();
    unmount();

    getGlobalProxy.mockResolvedValue(status({
      platform: 'linux',
      availableModes: ['system-proxy'],
      tun: { available: false, reason: 'driver-missing', active: false, configured: false },
    }));
    const linux = renderPage();
    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    expect(screen.queryByRole('button', { name: /download and install tun components/i })).toBeNull();
    linux.unmount();

    // A Linux host still gets the button when only the core binary is missing.
    getGlobalProxy.mockResolvedValue(status({
      platform: 'linux',
      availableModes: ['system-proxy'],
      tun: { available: false, reason: 'binary-missing', active: false, configured: false },
    }));
    renderPage();
    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    expect(screen.getByRole('button', { name: /download and install tun components/i })).toBeTruthy();
  });

  it('enables TUN mode when this machine reports it available', async () => {
    const offTun = status({
      state: 'off',
      currentServer: null,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, ingressPort: 4555 },
    });
    getGlobalProxy.mockResolvedValue(offTun);
    enableGlobalProxy.mockResolvedValue(status({
      mode: 'tun',
      state: 'on',
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: true, configured: true, ingressPort: 4555, directPort: 4666 },
    }));
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    const enable = screen.getByRole('button', { name: /enable tun mode/i });
    expect(enable.hasAttribute('disabled')).toBe(false);
    fireEvent.click(enable);
    await waitFor(() => expect(enableGlobalProxy).toHaveBeenCalledWith('tun'));
  });

  it('renders an active TUN capture and restores it from the header action', async () => {
    getGlobalProxy.mockResolvedValue(status({
      mode: 'tun',
      state: 'on',
      currentServer: undefined,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: true, configured: true, ingressPort: 4555, directPort: 4666 },
    }));
    disableGlobalProxy.mockResolvedValue(status({ state: 'off', currentServer: undefined }));
    renderPage();

    expect(await screen.findByText('127.0.0.1:4666')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'TUN mode' }).getAttribute('aria-checked')).toBe('true');
    const restore = screen.getByRole('button', { name: /restore settings/i });
    // The only exit action while active must never be a quiet ghost button.
    expect(restore.className).toContain('btn-danger');
    fireEvent.click(restore);
    await waitFor(() => expect(disableGlobalProxy).toHaveBeenCalledTimes(1));
  });

  it('flags a stale TUN marker and offers restore', async () => {
    getGlobalProxy.mockResolvedValue(status({
      mode: 'tun',
      state: 'stale',
      currentServer: undefined,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: true, ingressPort: 4555, directPort: 4666 },
    }));
    renderPage();

    expect(await screen.findByText(/A TUN ownership marker exists, but capture is not active/i)).toBeTruthy();
    expect(screen.getAllByText('TUN not active').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /restore settings/i }));
    await waitFor(() => expect(disableGlobalProxy).toHaveBeenCalledTimes(1));
  });

  it('localizes a concrete TUN activation failure code', async () => {
    getGlobalProxy.mockResolvedValue(status({
      state: 'off',
      currentServer: null,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, ingressPort: 4555 },
    }));
    enableGlobalProxy.mockRejectedValue(new Error('privilege-required'));
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    fireEvent.click(screen.getByRole('button', { name: /enable tun mode/i }));
    expect(await screen.findByText(/Restart the gateway elevated/i)).toBeTruthy();
  });

  it('offers restore when the snapshot is stale without re-snapshotting', async () => {
    getGlobalProxy.mockResolvedValue(status({ state: 'stale', currentServer: '127.0.0.1:7890' }));
    disableGlobalProxy.mockResolvedValue(status({ state: 'off', currentServer: undefined }));
    const { container } = renderPage();

    expect(await screen.findByText(/no longer points at OCR/i)).toBeTruthy();
    expect(screen.getAllByText('System proxy changed').length).toBeGreaterThan(0);
    expect(container.querySelector('.badge svg')).toBeTruthy();
    const restore = screen.getByRole('button', { name: /restore settings/i });
    expect(restore.className).toContain('btn-danger');
    fireEvent.click(restore);
    await waitFor(() => expect(disableGlobalProxy).toHaveBeenCalledTimes(1));
  });

  it('gates enabling on the ingress proxy being enabled and running', async () => {
    getGlobalProxy.mockResolvedValue(status({
      state: 'off',
      currentServer: null,
      ingress: { port: 4555, enabled: false, running: true },
    }));
    renderPage();

    expect(await screen.findByText('Enable the inbound ingress proxy first')).toBeTruthy();
    const enable = screen.getByRole('button', { name: /enable global proxy/i });
    expect(enable.hasAttribute('disabled')).toBe(false);
    fireEvent.click(enable);
    await waitFor(() => expect(screen.getAllByText('Enable the inbound ingress proxy first').length).toBeGreaterThan(1));
    expect(enableGlobalProxy).not.toHaveBeenCalled();
  });

  it('treats enabled-but-not-running ingress as a pending restart, not a missing switch', async () => {
    getGlobalProxy.mockResolvedValue(status({
      state: 'off',
      currentServer: null,
      ingress: { port: 4555, enabled: true, running: false },
    }));
    renderPage();

    expect(await screen.findByText(/enabled but not listening yet/i)).toBeTruthy();
    expect(screen.queryByText('Enable the inbound ingress proxy first')).toBeNull();
    const enable = screen.getByRole('button', { name: /enable global proxy/i });
    expect(enable.hasAttribute('disabled')).toBe(false);
    fireEvent.click(enable);
    await waitFor(() => expect(screen.getAllByText(/enabled but not listening yet/i).length).toBeGreaterThan(1));
    expect(enableGlobalProxy).not.toHaveBeenCalled();
  });

  it('surfaces an ingress start failure instead of a restart hint', async () => {
    getGlobalProxy.mockResolvedValue(status({
      state: 'off',
      currentServer: null,
      ingress: { port: 4555, enabled: true, running: false, error: 'EADDRINUSE' },
    }));
    renderPage();

    expect(await screen.findByText(/Start failed: EADDRINUSE/i)).toBeTruthy();
  });

  it('enables the selected system-proxy capture mode when ingress is ready', async () => {
    getGlobalProxy.mockResolvedValue(status({ state: 'off', currentServer: null }));
    enableGlobalProxy.mockResolvedValue(status());
    renderPage();

    const enable = await screen.findByRole('button', { name: /enable global proxy/i });
    expect(enable.hasAttribute('disabled')).toBe(false);
    fireEvent.click(enable);
    await waitFor(() => expect(enableGlobalProxy).toHaveBeenCalledWith('system-proxy'));
  });
});
