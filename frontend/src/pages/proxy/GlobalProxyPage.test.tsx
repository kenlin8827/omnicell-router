import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const getGlobalProxy = vi.fn();
const enableGlobalProxy = vi.fn();
const exitGlobalProxy = vi.fn();
const installTunRuntime = vi.fn();
const cancelMihomoTransfer = vi.fn();
const probeProxyPath = vi.fn();

vi.mock('../../lib/api', () => ({
  api: {
    getGlobalProxy: (...a: unknown[]) => getGlobalProxy(...a),
    enableGlobalProxy: (...a: unknown[]) => enableGlobalProxy(...a),
    exitGlobalProxy: (...a: unknown[]) => exitGlobalProxy(...a),
    installTunRuntime: (...a: unknown[]) => installTunRuntime(...a),
    cancelMihomoTransfer: (...a: unknown[]) => cancelMihomoTransfer(...a),
    probeProxyPath: (...a: unknown[]) => probeProxyPath(...a),
  },
}));

vi.mock('../../lib/clipboard', () => ({
  copyToClipboard: vi.fn(async () => true),
}));

import { GlobalProxyPage } from './GlobalProxyPage';
import { copyToClipboard } from '../../lib/clipboard';
import { clearSnippet, setSnippet } from '../../lib/proxy-snippets';
import { I18nProvider } from '../../i18n/I18nContext';
import { ToastProvider } from '../../components/ToastProvider';
import { ConfirmProvider } from '../../components/ConfirmProvider';

// jsdom does not implement the option scrolling used by Combobox.
if (typeof Element.prototype.scrollIntoView !== 'function') {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { value: vi.fn(), writable: true, configurable: true });
}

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

/** Confirm the open dialog: its button repeats the object-named action label,
 *  so pick the last match (the dialog renders after the header). */
const clickConfirm = (name: RegExp) => {
  const buttons = screen.getAllByRole('button', { name });
  fireEvent.click(buttons[buttons.length - 1]);
};

const renderPage = () =>
  render(
    <MemoryRouter>
      <I18nProvider>
        <ToastProvider>
          <ConfirmProvider>
            <GlobalProxyPage />
          </ConfirmProvider>
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );

describe('GlobalProxyPage — capture mode chooser (system proxy / TUN)', () => {
  beforeEach(() => {
    getGlobalProxy.mockReset();
    enableGlobalProxy.mockReset();
    exitGlobalProxy.mockReset();
    installTunRuntime.mockReset();
    cancelMihomoTransfer.mockReset();
    probeProxyPath.mockReset();
    vi.mocked(copyToClipboard).mockClear();
  });

  afterEach(() => vi.unstubAllGlobals());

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

  it('fetches PAC only when expanded and highlights it without changing the text', async () => {
    const comment = '// return <script>preview</script>';
    const literal = '"DIRECT // literal"';
    const script = `${comment}\nfunction FindProxyForURL() { return ${literal}; }\n`;
    const fetchPac = vi.fn(async () => new Response(script));
    vi.stubGlobal('fetch', fetchPac);
    getGlobalProxy.mockResolvedValue(status());
    renderPage();

    const show = await screen.findByRole('button', { name: /show pac url/i });
    fireEvent.click(show);
    const toggle = screen.getByRole('button', { name: /preview pac content/i });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(fetchPac).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(fetchPac).toHaveBeenCalledExactlyOnceWith('/proxy.pac', { signal: expect.any(AbortSignal) });
    expect(screen.getByRole('status')).toBeTruthy();
    const preview = await screen.findByRole('region', { name: /preview pac content/i });
    expect(preview.querySelector('pre')?.textContent).toBe(script);
    expect(preview.querySelector('.code-pre-token-comment')?.textContent).toBe(comment);
    expect(preview.querySelector('.code-pre-token-value')?.textContent).toBe(literal);
    expect(Array.from(preview.querySelectorAll('.code-pre-token-keyword'), token => token.textContent)).toEqual(['function', 'return']);
    expect(preview.querySelector('script')).toBeNull();
    fireEvent.click(within(preview).getByRole('button', { name: 'Copy' }));
    expect(copyToClipboard).toHaveBeenCalledWith(script);

    fireEvent.click(toggle);
    expect(screen.queryByRole('region', { name: /preview pac content/i })).toBeNull();
    fireEvent.click(toggle);
    await screen.findByRole('region', { name: /preview pac content/i });
    fireEvent.click(screen.getByRole('button', { name: /^close$/i }));
    fireEvent.click(show);
    expect(screen.getByRole('button', { name: /preview pac content/i }).getAttribute('aria-expanded')).toBe('false');
    expect(fetchPac).toHaveBeenCalledTimes(2);
  });

  it('keeps copying the PAC URL available when the preview fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
    getGlobalProxy.mockResolvedValue(status());
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /show pac url/i }));
    fireEvent.click(screen.getByRole('button', { name: /preview pac content/i }));
    expect(await screen.findByText(/could not load pac content/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Copy URL' }));
    expect(copyToClipboard).toHaveBeenCalledWith(PAC_URL);
  });

  it.each([
    { shell: 'sh', setVariable: 'HTTP_PROXY', clearVariable: 'HTTP_PROXY', clearCommand: 'unset' },
    { shell: 'cmd', setVariable: 'HTTP_PROXY', clearVariable: 'HTTP_PROXY', clearCommand: 'set' },
    { shell: 'PowerShell', setVariable: '$env:HTTP_PROXY', clearVariable: 'Env:HTTP_PROXY', clearCommand: 'Remove-Item' },
  ] as const)('highlights $shell snippets and copies them without prompt glyphs', async ({ shell, setVariable, clearVariable, clearCommand }) => {
    getGlobalProxy.mockResolvedValue(status());
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Shell env guide' }));
    if (shell !== 'sh') {
      fireEvent.click(screen.getByRole('combobox'));
      fireEvent.click(await screen.findByRole('option', { name: shell }));
    }

    const server = 'http://127.0.0.1:4555';
    const [setCopy, clearCopy] = screen.getAllByRole('button', { name: /^copy$/i });
    const setBlock = within(setCopy.parentElement!);
    const clearBlock = within(clearCopy.parentElement!);
    expect(setBlock.getByText(setVariable).classList.contains('code-pre-token-variable')).toBe(true);
    expect(setBlock.getAllByText(shell === 'PowerShell' ? `'${server}'` : server)[0].classList.contains('code-pre-token-value')).toBe(true);
    expect(clearBlock.getByText(clearVariable).classList.contains('code-pre-token-variable')).toBe(true);
    expect(clearBlock.getAllByText(clearCommand)[0].classList.contains('code-pre-token-keyword')).toBe(true);

    fireEvent.click(setCopy);
    fireEvent.click(clearCopy);
    expect(copyToClipboard).toHaveBeenNthCalledWith(1, setSnippet(server, 'socks5h://127.0.0.1:4555')[shell]);
    expect(copyToClipboard).toHaveBeenNthCalledWith(2, clearSnippet(shell));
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

  it('renders an active TUN capture and clears it from the header action', async () => {
    getGlobalProxy.mockResolvedValue(status({
      mode: 'tun',
      state: 'on',
      currentServer: undefined,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: true, configured: true, ingressPort: 4555, directPort: 4666 },
    }));
    exitGlobalProxy.mockResolvedValue(status({
      mode: 'tun',
      state: 'off',
      currentServer: undefined,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, ingressPort: 4555, directPort: 4666 },
    }));
    renderPage();

    expect(await screen.findByText('127.0.0.1:4666')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'TUN mode' }).getAttribute('aria-checked')).toBe('true');
    const clear = screen.getByRole('button', { name: /clear proxy/i });
    // The only exit action while active must never be a quiet ghost button.
    expect(clear.className).toContain('btn-danger');
    fireEvent.click(clear);
    expect(await screen.findByText('Exit Global Proxy?')).toBeTruthy();
    clickConfirm(/clear proxy/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledWith(false));
  });

  it('flags a stale TUN marker and offers clear', async () => {
    getGlobalProxy.mockResolvedValue(status({
      mode: 'tun',
      state: 'stale',
      currentServer: undefined,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: true, ingressPort: 4555, directPort: 4666 },
    }));
    exitGlobalProxy.mockResolvedValue(status({ state: 'off', currentServer: undefined }));
    renderPage();

    expect(await screen.findByText(/A TUN ownership marker exists, but capture is not active/i)).toBeTruthy();
    expect(screen.getAllByText('TUN not active').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /clear proxy/i }));
    await screen.findByText('Exit Global Proxy?');
    clickConfirm(/clear proxy/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledTimes(1));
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

  it('reports an unreadable OS proxy and keeps clear reachable when a snapshot exists', async () => {
    getGlobalProxy.mockResolvedValue(status({
      state: 'unreadable',
      currentServer: undefined,
      readError: 'Access denied',
      snapshot: { platform: 'darwin', setAt: 1, targetServer: '127.0.0.1:4555' },
    }));
    exitGlobalProxy.mockResolvedValue(status({ state: 'off', currentServer: undefined }));
    renderPage();

    expect((await screen.findAllByText('System proxy unreadable')).length).toBeGreaterThan(1);
    expect(screen.getByText('OS proxy read failed')).toBeTruthy();
    expect(screen.getByText('Access denied')).toBeTruthy();
    const clear = screen.getByRole('button', { name: /clear proxy/i });
    expect(clear.className).toContain('btn-danger');
    fireEvent.click(clear);
    await screen.findByText('Exit Global Proxy?');
    clickConfirm(/clear proxy/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledTimes(1));
  });

  it('offers clear when the snapshot is stale', async () => {
    getGlobalProxy.mockResolvedValue(status({ state: 'stale', currentServer: '127.0.0.1:7890' }));
    exitGlobalProxy.mockResolvedValue(status({ state: 'off', currentServer: undefined }));
    const { container } = renderPage();

    expect(await screen.findByText(/no longer points at OCR/i)).toBeTruthy();
    expect(screen.getAllByText('System proxy changed').length).toBeGreaterThan(0);
    expect(container.querySelector('.badge svg')).toBeTruthy();
    const clear = screen.getByRole('button', { name: /clear proxy/i });
    expect(clear.className).toContain('btn-danger');
    fireEvent.click(clear);
    await screen.findByText('Exit Global Proxy?');
    clickConfirm(/clear proxy/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledTimes(1));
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

  it('opens the URL path probe dialog and renders capture, rule, DNS and egress', async () => {
    getGlobalProxy.mockResolvedValue(status());
    probeProxyPath.mockResolvedValue({
      status: 'ok',
      url: 'https://api.example.com/v1',
      scheme: 'https',
      host: 'api.example.com',
      port: 443,
      targetIps: ['93.184.216.34'],
      capture: {
        mode: 'tun',
        state: 'on',
        applies: true,
        reason: 'tun',
        entry: 'http-ingress',
        ingress: { port: 4555, socksPort: 4556, enabled: true, running: true },
        forward: { tcp: 'rules', udp: 'reject' },
      },
      ingress: { action: 'proxy', tunnel: false, reason: 'rule', ruleIndex: 0, match: 'api.example.com' },
      dns: {
        state: 'core',
        rcode: 0,
        answers: [{ name: 'api.example.com', type: 'A', ttl: 60, data: '93.184.216.34' }],
      },
      egress: { via: 'proxy', proxy: '127.0.0.1:7890', proxyMode: 'manual' },
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /probe url/i }));
    expect(await screen.findByText('URL path probe')).toBeTruthy();
    const input = screen.getByLabelText('URL to probe') as HTMLInputElement;
    expect(input.value).toBe('https://www.gstatic.com/generate_204');
    const probeBtn = screen.getByRole('button', { name: /^probe$/i });
    expect(input.style.height).toBe('36px');
    expect(probeBtn.style.height).toBe(input.style.height);
    fireEvent.change(input, { target: { value: 'https://api.example.com/v1' } });
    fireEvent.click(probeBtn);

    await waitFor(() => expect(probeProxyPath).toHaveBeenCalledWith('https://api.example.com/v1'));
    expect(await screen.findByText('Captured by TUN and sent into OCR through the HTTP ingress.')).toBeTruthy();
    expect(screen.getByText('Target')).toBeTruthy();
    expect(screen.getByText('api.example.com:443')).toBeTruthy();
    expect(screen.getByText('→ 93.184.216.34:443')).toBeTruthy();
    expect(screen.getByText('Entry: the HTTP ingress (127.0.0.1:4555)')).toBeTruthy();
    expect(screen.getByText('proxy · Intercept · rule #1: api.example.com')).toBeTruthy();
    expect(screen.getByText('Resolved by the proxy core (rcode 0).')).toBeTruthy();
    expect(screen.getByText('93.184.216.34')).toBeTruthy();
    expect(screen.getByText('Through the outbound proxy: 127.0.0.1:7890')).toBeTruthy();
    expect(Array.from(document.querySelectorAll('[data-tone]')).map((el) => el.getAttribute('data-tone'))).toEqual([
      'ok',
      'ok',
      'ok',
      'ok',
      'default',
    ]);
  });

  it('renders ingress claim provenance and blocked egress for a captured system-proxy URL', async () => {
    getGlobalProxy.mockResolvedValue(status());
    probeProxyPath.mockResolvedValue({
      status: 'ok',
      url: 'https://bypass.example.com/',
      scheme: 'https',
      host: 'bypass.example.com',
      port: 443,
      targetIps: ['198.51.100.20'],
      capture: {
        mode: 'system-proxy',
        state: 'on',
        applies: true,
        reason: 'system-proxy',
        entry: 'http-ingress',
        ingress: { port: 4555, socksPort: 4556, enabled: true, running: true },
        forward: { tcp: 'rules', udp: 'reject' },
      },
      ingress: { action: 'proxy', tunnel: true, reason: 'claim', egressClaim: 'manifest' },
      dns: { state: 'local', addresses: ['198.51.100.20'] },
      egress: { via: 'blocked', reason: 'no-endpoint' },
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /probe url/i }));
    const input = await screen.findByLabelText('URL to probe');
    fireEvent.change(input, { target: { value: 'bypass.example.com' } });
    fireEvent.submit(input.closest('form')!);

    expect(await screen.findByText('Captured by the OS proxy — the client sends this URL to OCR.')).toBeTruthy();
    expect(screen.getByText('bypass.example.com:443')).toBeTruthy();
    expect(screen.getByText('→ 198.51.100.20:443')).toBeTruthy();
    expect(screen.getByText('proxy · Passthrough · claimed by a gateway plugin')).toBeTruthy();
    expect(screen.getByText('Declared by the plugin package')).toBeTruthy();
    expect(screen.getByText('DNS')).toBeTruthy();
    expect(screen.getByText('Resolved by the local DNS resolver (system-proxy mode).')).toBeTruthy();
    expect(screen.getByText('198.51.100.20')).toBeTruthy();
    expect(screen.getByText('Blocked — routed to the outbound proxy, but no outbound proxy is configured.')).toBeTruthy();
    expect(Array.from(document.querySelectorAll('[data-tone]')).map((el) => el.getAttribute('data-tone'))).toEqual([
      'ok',
      'ok',
      'ok',
      'error',
      'default',
    ]);
  });

  it('stops at capture and hides downstream stages when Global Proxy is off or bypasses the host', async () => {
    getGlobalProxy.mockResolvedValue(status({ state: 'off', currentServer: null }));
    probeProxyPath.mockResolvedValue({
      status: 'ok',
      url: 'https://bypass.example.com/',
      scheme: 'https',
      host: 'bypass.example.com',
      port: 443,
      capture: {
        mode: 'system-proxy',
        state: 'off',
        applies: false,
        reason: 'inactive',
        entry: 'http-ingress',
        ingress: { port: 4555, socksPort: 4556, enabled: true, running: true },
        forward: { tcp: 'rules', udp: 'reject' },
      },
      dns: null,
      ingress: null,
      egress: null,
    });
    const { unmount } = renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /probe url/i }));
    fireEvent.click(screen.getByRole('button', { name: /^probe$/i }));
    expect(await screen.findByText('Global Proxy is off — this URL does not pass through OCR.')).toBeTruthy();
    expect(screen.queryByText('DNS')).toBeNull();
    expect(screen.queryByText('Ingress rule')).toBeNull();
    expect(screen.queryByText('Egress')).toBeNull();
    unmount();

    probeProxyPath.mockResolvedValue({
      status: 'ok',
      url: 'https://bypass.example.com/',
      scheme: 'https',
      host: 'bypass.example.com',
      port: 443,
      capture: {
        mode: 'system-proxy',
        state: 'on',
        applies: false,
        reason: 'system-proxy-bypass',
        entry: 'http-ingress',
        ingress: { port: 4555, socksPort: 4556, enabled: true, running: true },
        forward: { tcp: 'rules', udp: 'reject' },
      },
      dns: null,
      ingress: null,
      egress: null,
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /probe url/i }));
    fireEvent.click(screen.getByRole('button', { name: /^probe$/i }));
    expect(await screen.findByText('Bypassed by the OS proxy — the client connects directly, outside OCR.')).toBeTruthy();
    expect(screen.queryByText('DNS')).toBeNull();
    expect(screen.queryByText('Ingress rule')).toBeNull();
    expect(screen.queryByText('Egress')).toBeNull();
  });

  it('shows one teardown button: clear while captured, reset proxy settings only on Windows when idle', async () => {
    getGlobalProxy.mockResolvedValue(status({ platform: 'linux', state: 'on' }));
    const linuxActive = renderPage();
    expect(await screen.findByRole('button', { name: /clear proxy/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /reset proxy settings/i })).toBeNull();
    linuxActive.unmount();

    getGlobalProxy.mockResolvedValue(status({ platform: 'linux', state: 'off', currentServer: null }));
    const linuxIdle = renderPage();
    expect(await screen.findByText('Capture mode')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /clear proxy/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /reset proxy settings/i })).toBeNull();
    linuxIdle.unmount();

    getGlobalProxy.mockResolvedValue(status({ platform: 'win32', state: 'off', currentServer: null }));
    renderPage();
    expect(await screen.findByRole('button', { name: /reset proxy settings/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /clear proxy/i })).toBeNull();
  });

  it('confirms a plain Windows exit without resetting machine proxy settings', async () => {
    getGlobalProxy.mockResolvedValue(status({ platform: 'win32' }));
    exitGlobalProxy.mockResolvedValue(status({ platform: 'win32', state: 'off', currentServer: null }));
    renderPage();

    const clear = await screen.findByRole('button', { name: /clear proxy/i });
    fireEvent.click(clear);
    expect(await screen.findByText('Exit Global Proxy?')).toBeTruthy();
    const deep = screen.getByRole('checkbox', { name: /also reset proxy settings/i }) as HTMLInputElement;
    expect(deep.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('Exit Global Proxy?')).toBeNull());
    expect(exitGlobalProxy).not.toHaveBeenCalled();

    fireEvent.click(clear);
    await screen.findByText('Exit Global Proxy?');
    clickConfirm(/clear proxy/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledWith(false));
    expect(await screen.findByText('Exited Global Proxy')).toBeTruthy();
  });

  it('lets a Windows exit opt into resetting machine proxy settings from the confirmation dialog', async () => {
    getGlobalProxy.mockResolvedValue(status({ platform: 'win32' }));
    exitGlobalProxy.mockResolvedValue({
      ...status({ platform: 'win32', state: 'off', currentServer: null }),
      cleanup: { cleared: ['User HTTP_PROXY', 'WinINET'], skipped: [], failed: [] },
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /clear proxy/i }));
    await screen.findByText('Exit Global Proxy?');
    fireEvent.click(screen.getByRole('checkbox', { name: /also reset proxy settings/i }));
    clickConfirm(/clear proxy/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledWith(true));
    expect(await screen.findByText('Reset 2 proxy setting(s)')).toBeTruthy();
  });

  it('exits capture without the deep cleanup option outside Windows', async () => {
    getGlobalProxy.mockResolvedValue(status({ platform: 'linux', state: 'on' }));
    exitGlobalProxy.mockResolvedValue(status({ platform: 'linux', state: 'off', currentServer: null }));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /clear proxy/i }));
    expect(await screen.findByText('Exit Global Proxy?')).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    clickConfirm(/clear proxy/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledWith(false));
    expect(await screen.findByText('Exited Global Proxy')).toBeTruthy();
  });

  it('resets proxy settings on Windows when OCR owns no capture, after confirmation', async () => {
    getGlobalProxy.mockResolvedValue(status({ platform: 'win32', state: 'external', currentServer: '127.0.0.1:7890' }));
    exitGlobalProxy.mockResolvedValue({
      ...status({ platform: 'win32', state: 'off', currentServer: null }),
      cleanup: { cleared: ['WinINET'], skipped: ['Machine HTTP_PROXY'], failed: [] },
    });
    renderPage();

    const cleanup = await screen.findByRole('button', { name: /reset proxy settings/i });
    fireEvent.click(cleanup);
    expect(await screen.findByText('Reset proxy settings?')).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('Reset proxy settings?')).toBeNull());
    expect(exitGlobalProxy).not.toHaveBeenCalled();

    fireEvent.click(cleanup);
    await screen.findByText('Reset proxy settings?');
    clickConfirm(/reset proxy settings/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledWith(true));
    expect(await screen.findByText('Reset 1; 1 could not be reset (administrator rights may be required)')).toBeTruthy();
  });

  it('shows the invalid-URL message when the probe rejects input', async () => {
    getGlobalProxy.mockResolvedValue(status());
    probeProxyPath.mockRejectedValue(new Error('invalid-url'));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /probe url/i }));
    const input = await screen.findByLabelText('URL to probe');
    fireEvent.change(input, { target: { value: 'ftp://example.com' } });
    fireEvent.click(screen.getByRole('button', { name: /^probe$/i }));

    expect(await screen.findByText('Enter an http:// or https:// URL.')).toBeTruthy();
  });
});
