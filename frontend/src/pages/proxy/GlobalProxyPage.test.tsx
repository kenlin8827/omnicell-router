import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const getGlobalProxy = vi.fn();
const enableGlobalProxy = vi.fn();
const exitGlobalProxy = vi.fn();
const listTunAdapters = vi.fn();
const removeTunAdapterLeftovers = vi.fn();
const installTunRuntime = vi.fn();
const cancelMihomoTransfer = vi.fn();
const probeProxyPath = vi.fn();

vi.mock('../../lib/api', () => ({
  api: {
    getGlobalProxy: (...a: unknown[]) => getGlobalProxy(...a),
    enableGlobalProxy: (...a: unknown[]) => enableGlobalProxy(...a),
    exitGlobalProxy: (...a: unknown[]) => exitGlobalProxy(...a),
    listTunAdapters: (...a: unknown[]) => listTunAdapters(...a),
    removeTunAdapterLeftovers: (...a: unknown[]) => removeTunAdapterLeftovers(...a),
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
import { I18nProvider } from '../../i18n/testing';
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
    listTunAdapters.mockReset();
    removeTunAdapterLeftovers.mockReset();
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

  it('keeps TUN selected after a restart that could not restore it and offers enable', async () => {
    getGlobalProxy.mockResolvedValue(status({
      mode: 'system-proxy',
      state: 'off',
      currentServer: undefined,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, selected: true, elevation: 'prompt' },
    }));
    renderPage();

    expect(await screen.findByText(/selected TUN mode is not running/i)).toBeTruthy();
    expect(screen.getAllByText('TUN not started').length).toBeGreaterThan(0);
    expect(screen.getByRole('radio', { name: 'TUN mode' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('button', { name: /enable tun mode/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /clear proxy/i })).toBeTruthy();
  });

  it('reports a restore still awaiting the consent dialog as restoring, not as stale or a failed start', async () => {
    getGlobalProxy.mockResolvedValue(status({
      mode: 'tun',
      state: 'stale',
      currentServer: undefined,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: true, selected: true, elevation: 'prompt', restoring: true, ingressPort: 4555, directPort: 4666 },
    }));
    renderPage();

    expect(await screen.findByText(/Restoring the TUN capture/i)).toBeTruthy();
    expect(screen.getAllByText('Restoring…').length).toBeGreaterThan(0);
    expect(screen.queryByText(/A TUN ownership marker exists/i)).toBeNull();
    expect(screen.queryByText('TUN not started')).toBeNull();
    expect((screen.getByRole('button', { name: /enable tun mode/i }) as HTMLButtonElement).disabled).toBe(true);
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
      egress: { via: 'proxy', proxy: '127.0.0.1:7890', proxyMode: 'url' },
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /probe url/i }));
    expect(await screen.findByText('URL path probe')).toBeTruthy();
    const input = screen.getByLabelText('URL to probe') as HTMLInputElement;
    expect(input.value).toBe('https://www.gstatic.com/generate_204');
    const probeBtn = screen.getByRole('button', { name: /^probe$/i });
    expect(input.style.height).toBe('36px');
    expect(probeBtn.classList.contains('btn')).toBe(true);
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

  it('shows one teardown button: clear while captured, reset proxy settings whenever idle on a supported platform', async () => {
    getGlobalProxy.mockResolvedValue(status({ platform: 'linux', state: 'on' }));
    const linuxActive = renderPage();
    expect(await screen.findByRole('button', { name: /clear proxy/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /reset proxy settings/i })).toBeNull();
    linuxActive.unmount();

    getGlobalProxy.mockResolvedValue(status({ platform: 'linux', state: 'off', currentServer: null }));
    const linuxIdle = renderPage();
    expect(await screen.findByText('Capture mode')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /clear proxy/i })).toBeNull();
    expect(screen.getByRole('button', { name: /reset proxy settings/i })).toBeTruthy();
    linuxIdle.unmount();

    // A platform with no deep cleanup at all still offers nothing.
    getGlobalProxy.mockResolvedValue(status({ platform: 'freebsd', state: 'off', currentServer: null }));
    const freebsd = renderPage();
    expect(await screen.findByText('Capture mode')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /reset proxy settings/i })).toBeNull();
    freebsd.unmount();

    getGlobalProxy.mockResolvedValue(status({ platform: 'win32', state: 'off', currentServer: null }));
    renderPage();
    expect(await screen.findByRole('button', { name: /reset proxy settings/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /clear proxy/i })).toBeNull();
  });

  it('offers the copyable manual commands when the reset could not clear everything', async () => {
    getGlobalProxy.mockResolvedValue(status({ platform: 'win32', state: 'off', currentServer: null }));
    const manual = [
      "powershell -NoProfile -Command \"foreach($n in @('HTTP_PROXY')){ [Environment]::SetEnvironmentVariable($n,$null,'Machine') }\"",
      'netsh winhttp reset proxy',
    ];
    exitGlobalProxy.mockResolvedValue({
      ...status({ platform: 'win32', state: 'off', currentServer: null }),
      cleanup: { cleared: [], skipped: ['Machine HTTP_PROXY', 'WinHTTP'], failed: [], elevation: 'declined', manual },
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /reset proxy settings/i }));
    await screen.findByText('Reset proxy settings?');
    clickConfirm(/reset proxy settings/i);
    expect(await screen.findByText(/the administrator consent was declined/)).toBeTruthy();
    expect(await screen.findByText(/Run these in an administrator terminal/)).toBeTruthy();
    expect(screen.getByText(manual[1])).toBeTruthy();

    const copy = screen.getByRole('button', { name: /^copy$/i });
    fireEvent.click(copy);
    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith(manual.join('\n')));
  });

  it('confirms a plain Windows exit without resetting machine proxy settings', async () => {
    getGlobalProxy.mockResolvedValue(status({ platform: 'win32' }));
    exitGlobalProxy.mockResolvedValue(status({ platform: 'win32', state: 'off', currentServer: null }));
    renderPage();

    const clear = await screen.findByRole('button', { name: /clear proxy/i });
    fireEvent.click(clear);
    expect(await screen.findByText('Exit Global Proxy?')).toBeTruthy();
    const deep = screen.getByRole('checkbox', { name: /also reset all proxy/i }) as HTMLInputElement;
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
    fireEvent.click(screen.getByRole('checkbox', { name: /also reset all proxy/i }));
    clickConfirm(/clear proxy/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledWith(true));
    expect(await screen.findByText('Reset 2 proxy setting(s)')).toBeTruthy();
  });

  it('exits capture with the deep cleanup option on every supported platform, and without it elsewhere', async () => {
    getGlobalProxy.mockResolvedValue(status({ platform: 'linux', state: 'on' }));
    exitGlobalProxy.mockResolvedValue(status({ platform: 'linux', state: 'off', currentServer: null }));
    const linux = renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /clear proxy/i }));
    expect(await screen.findByText('Exit Global Proxy?')).toBeTruthy();
    const deep = screen.getByRole('checkbox', { name: /also reset all proxy/i }) as HTMLInputElement;
    expect(deep.checked).toBe(false);
    fireEvent.click(deep);
    clickConfirm(/clear proxy/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledWith(true));
    linux.unmount();

    // A platform with no deep cleanup at all keeps the plain exit.
    getGlobalProxy.mockResolvedValue(status({ platform: 'freebsd', state: 'on' }));
    exitGlobalProxy.mockResolvedValue(status({ platform: 'freebsd', state: 'off', currentServer: null }));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /clear proxy/i }));
    expect(await screen.findByText('Exit Global Proxy?')).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    clickConfirm(/clear proxy/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledWith(false));
  });

  it('resets proxy settings on Windows when OCR owns no capture, after confirmation', async () => {
    // An idle Windows host: no capture and no proxy set, so there is nothing to
    // clear — but the machine may still carry proxy settings OCR never set
    // (env vars / WinHTTP), which only the reset reaches.
    getGlobalProxy.mockResolvedValue(status({ platform: 'win32', state: 'off', currentServer: null }));
    exitGlobalProxy.mockResolvedValue({
      ...status({ platform: 'win32', state: 'off', currentServer: null }),
      cleanup: { cleared: ['WinINET'], skipped: ['Machine HTTP_PROXY'], failed: [] },
    });
    renderPage();

    const cleanup = await screen.findByRole('button', { name: /reset proxy settings/i });
    expect(screen.queryByRole('button', { name: /clear proxy/i })).toBeNull();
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

  it('describes a system proxy clear separately from TUN when TUN is only selected', async () => {
    getGlobalProxy.mockResolvedValue(status({
      platform: 'linux',
      state: 'external',
      currentServer: '127.0.0.1:7890',
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, selected: true },
    }));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /clear proxy/i }));
    expect(await screen.findByText('Clear the system proxy?')).toBeTruthy();
    expect(screen.queryByText(/Stops TUN capture/i)).toBeNull();
  });

  it('says TUN capture will stop when TUN is the mode being cleared', async () => {
    getGlobalProxy.mockResolvedValue(status({
      mode: 'tun',
      state: 'on',
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: true, configured: true, selected: true },
    }));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /clear proxy/i }));
    expect(await screen.findByText(/Stops TUN capture/i)).toBeTruthy();
  });

  it('clears a system proxy another application set, and says so', async () => {
    // The OS proxy pointer is one machine-wide resource. With only another
    // application's proxy on the machine there is no capture of ours to exit,
    // but the operator's clear must still take effect over it — the state used
    // to offer no action at all here.
    getGlobalProxy.mockResolvedValue(status({ platform: 'linux', state: 'external', currentServer: '127.0.0.1:7890' }));
    exitGlobalProxy.mockResolvedValue(status({ platform: 'linux', state: 'off', currentServer: null }));
    renderPage();

    expect((await screen.findAllByText('another proxy is set')).length).toBeGreaterThan(0);
    const clear = screen.getByRole('button', { name: /clear proxy/i });
    expect(clear.className).toContain('btn-danger');
    fireEvent.click(clear);
    expect(await screen.findByText('Clear the system proxy?')).toBeTruthy();
    expect(screen.getByText(/was set by another application/i)).toBeTruthy();
    // Nothing of ours is being exited, so it is not framed as an exit.
    expect(screen.queryByText('Exit Global Proxy?')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('Clear the system proxy?')).toBeNull());
    expect(exitGlobalProxy).not.toHaveBeenCalled();

    fireEvent.click(clear);
    await screen.findByText('Clear the system proxy?');
    clickConfirm(/clear proxy/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledWith(false));
    expect(await screen.findByText('System proxy cleared')).toBeTruthy();
  });

  it('localizes another application\'s TUN and names the device it refused on', async () => {
    getGlobalProxy.mockResolvedValue(status({
      state: 'off',
      currentServer: null,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, ingressPort: 4555 },
    }));
    enableGlobalProxy.mockRejectedValue(Object.assign(new Error('tun-conflict'), { detail: 'utun9' }));
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    fireEvent.click(screen.getByRole('button', { name: /enable tun mode/i }));
    const toastText = (await screen.findByText(/Another application is already capturing this machine/i)).textContent ?? '';
    expect(toastText).toContain('utun9');
  });

  it('lists the TUN adapters when its card is opened — and only then, never in the status poll', async () => {
    const offTun = status({
      state: 'off',
      currentServer: null,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, ingressPort: 4555 },
    });
    getGlobalProxy.mockResolvedValue(offTun);
    listTunAdapters.mockResolvedValue({
      supported: true,
      adapters: [
        { device: 'utun5', status: 'connected', defaultRoute: true },
        { device: 'utun0', status: 'disconnected', defaultRoute: false },
      ],
    });
    renderPage();

    // The page lands on the system-proxy card: nothing is listed there.
    await screen.findByRole('radio', { name: 'TUN mode' });
    expect(listTunAdapters).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('radio', { name: 'TUN mode' }));
    // Opening the TUN card lists the adapters: the verdict is simply there.
    expect(await screen.findByText('TUN adapters on this machine')).toBeTruthy();
    expect(listTunAdapters).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/utun5/)).toBeTruthy();
    expect(screen.getByText(/utun0/)).toBeTruthy();
    // Only the routed adapter is tagged as capturing; the leftover one is a
    // plain disconnected row, and there is no "default route" column — mihomo
    // installs no literal default route, and such a column sits empty on
    // almost every row.
    expect(screen.getAllByText('capturing')).toHaveLength(1);
    expect(screen.getByText('Not connected')).toBeTruthy();
    expect(screen.queryByText('Default route')).toBeNull();
    expect(screen.getByText('Another application is capturing this machine through TUN. Turn TUN off in that application first.')).toBeTruthy();

    // The 5 s status poll never lists them again: one platform command per
    // opening. (One real poll tick is waited for; the interval is the page's own.)
    await waitFor(() => expect(getGlobalProxy.mock.calls.length).toBeGreaterThan(1), { timeout: 8000 });
    expect(listTunAdapters).toHaveBeenCalledTimes(1);
    // The button takes a fresh one on demand.
    fireEvent.click(screen.getByRole('button', { name: /detect tun adapters/i }));
    await waitFor(() => expect(listTunAdapters).toHaveBeenCalledTimes(2));
  }, 12_000);

  it('reads a listing where nothing carries Internet traffic as no conflict', async () => {
    getGlobalProxy.mockResolvedValue(status({
      state: 'off',
      currentServer: null,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, ingressPort: 4555 },
    }));
    listTunAdapters.mockResolvedValue({
      supported: true,
      adapters: [{ device: 'Wintun', description: 'Wintun Userspace Tunnel', status: 'disconnected', defaultRoute: false }],
    });
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    expect(await screen.findByText(/nothing is capturing this machine/i)).toBeTruthy();
    expect(screen.getByText(/Wintun Userspace Tunnel/)).toBeTruthy();
    expect(screen.queryByText('capturing')).toBeNull();
    // Nothing here is marked removable: no uninstall action is offered.
    expect(screen.queryByRole('button', { name: /uninstall leftover adapters/i })).toBeNull();
  });

  it('reports a failed adapter listing instead of leaving an old answer on screen', async () => {
    getGlobalProxy.mockResolvedValue(status({
      state: 'off',
      currentServer: null,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, ingressPort: 4555 },
    }));
    listTunAdapters.mockResolvedValueOnce({ supported: true, adapters: [{ device: 'utun5', status: 'connected', defaultRoute: true }] });
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    expect(await screen.findByText(/is capturing this machine through TUN/i)).toBeTruthy();

    listTunAdapters.mockRejectedValueOnce(new Error('probe-failed'));
    fireEvent.click(screen.getByRole('button', { name: /detect tun adapters/i }));
    // The failure is said where the listing was, and the old answer is gone.
    expect(await screen.findByText('Could not list the TUN adapters.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('TUN adapters on this machine')).toBeNull());
    expect(screen.queryByText(/is capturing this machine through TUN/i)).toBeNull();
  });

  it('says a failed automatic listing in place, and lists again when the card is reopened', async () => {
    getGlobalProxy.mockResolvedValue(status({
      state: 'off',
      currentServer: null,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, ingressPort: 4555 },
    }));
    listTunAdapters.mockRejectedValueOnce(new Error('probe-failed'));
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    // Nobody clicked anything, so the failure is one line where the listing
    // would be — not a toast over a page the operator only opened.
    expect(await screen.findByText('Could not list the TUN adapters.')).toBeTruthy();
    expect(screen.queryByText('TUN adapters on this machine')).toBeNull();
    expect(listTunAdapters).toHaveBeenCalledTimes(1);

    // Reopening the card is the one moment it is retried on its own.
    listTunAdapters.mockResolvedValueOnce({ supported: true, adapters: [] });
    fireEvent.click(screen.getByRole('radio', { name: 'System proxy' }));
    fireEvent.click(screen.getByRole('radio', { name: 'TUN mode' }));
    expect(await screen.findByText('No TUN adapters exist on this machine.')).toBeTruthy();
    expect(screen.queryByText('Could not list the TUN adapters.')).toBeNull();
    expect(listTunAdapters).toHaveBeenCalledTimes(2);
  });

  it('drops a listing once the capture mode changes, so no stale verdict stays on screen', async () => {
    // A listing is a snapshot of one moment. After an exit it would still say
    // "OCR's own capture" over a machine that is no longer captured.
    const active = status({
      mode: 'tun',
      state: 'on',
      currentServer: undefined,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: true, configured: true, ingressPort: 4555, directPort: 4666 },
    });
    getGlobalProxy.mockResolvedValue(active);
    // The first answer predates the exit; the one after it describes a machine
    // with no adapter left.
    listTunAdapters
      .mockResolvedValueOnce({ supported: true, adapters: [{ device: 'Meta', description: 'Meta Tunnel', status: 'connected', defaultRoute: true, own: true }] })
      .mockResolvedValue({ supported: true, adapters: [] });
    exitGlobalProxy.mockResolvedValue(status({ state: 'off', currentServer: null }));
    renderPage();

    // TUN is the active mode, so the page lands on its card and lists at once.
    expect(await screen.findByText('127.0.0.1:4666')).toBeTruthy();
    expect(await screen.findByText(/goes through the TUN capture OCR itself is running/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /clear proxy/i }));
    await screen.findByText('Exit Global Proxy?');
    clickConfirm(/clear proxy/i);
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledWith(false));
    // The old verdict is gone with the exit…
    await waitFor(() => expect(screen.queryByText(/goes through the TUN capture OCR itself is running/i)).toBeNull());
    // …and reopening the TUN card takes a FRESH listing instead of resurfacing it.
    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    expect(await screen.findByText('No TUN adapters exist on this machine.')).toBeTruthy();
    expect(screen.queryByText(/goes through the TUN capture OCR itself is running/i)).toBeNull();
    expect(listTunAdapters).toHaveBeenCalledTimes(2);
  });

  it('keeps the listing a diagnostic: the button opens a dialog where only what is ticked is uninstalled, and refreshes the listing afterwards', async () => {
    const tunReady = {
      state: 'off',
      currentServer: null,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, ingressPort: 4555 },
    };
    getGlobalProxy.mockResolvedValue(status(tunReady));
    listTunAdapters.mockResolvedValue({
      supported: true,
      adapters: [
        { device: 'Meta', description: 'Meta Tunnel', status: 'connected', defaultRoute: true, own: true },
        { device: '本地连接', description: 'Wintun Userspace Tunnel', status: 'disconnected', defaultRoute: false, removable: true },
        { device: 'LetsTAP', description: 'TAP-Windows Adapter V9', status: 'disconnected', defaultRoute: false },
      ],
    });
    removeTunAdapterLeftovers.mockResolvedValue({ removed: ['本地连接'], failed: [], skipped: [] });
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    // No listing yet, so nothing to offer: the action follows the listing.
    expect(screen.queryByRole('button', { name: /uninstall leftover adapters/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /detect tun adapters/i }));
    const uninstall = await screen.findByRole('button', { name: /uninstall leftover adapters/i });

    // The table carries no box at all, and the action is ready as soon as
    // there is something to uninstall.
    expect((uninstall as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('checkbox')).toBeNull();

    fireEvent.click(uninstall);
    expect(await screen.findByText('Uninstall leftover adapters?')).toBeTruthy();
    // Nothing is ticked when the dialog opens, so its action waits. Only the
    // removable adapter is listed — the capture in use and the TAP adapter
    // cannot even be ticked — and the one left alone is explained.
    expect((screen.getByRole('button', { name: 'Uninstall 0 selected adapter(s)' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('checkbox', { name: 'Select 本地连接' }) as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole('checkbox', { name: 'Select Meta' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Select LetsTAP' })).toBeNull();
    expect(screen.getByText('TAP-Windows adapters are not uninstalled here: they usually belong to an installed VPN client, which may stop connecting without one.')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select 本地连接' }));
    expect((screen.getByRole('button', { name: 'Uninstall 1 selected adapter(s)' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('Uninstall leftover adapters?')).toBeNull());
    expect(removeTunAdapterLeftovers).not.toHaveBeenCalled();

    // Reopened, nothing is ticked: a closed dialog discards its selection.
    fireEvent.click(uninstall);
    await screen.findByText('Uninstall leftover adapters?');
    expect((screen.getByRole('checkbox', { name: 'Select 本地连接' }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select 本地连接' }));
    clickConfirm(/uninstall 1 selected/i);
    await waitFor(() => expect(removeTunAdapterLeftovers).toHaveBeenCalledTimes(1));
    // The console sends the ticked names and nothing else; who is a candidate
    // is recomputed on the backend.
    expect(removeTunAdapterLeftovers.mock.calls[0]).toEqual([['本地连接']]);
    expect(await screen.findByText('Uninstalled 1 leftover adapter(s).')).toBeTruthy();
    // The dialog closes and the listing is taken again, so the table
    // describes the machine after it.
    await waitFor(() => expect(listTunAdapters).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('Uninstall leftover adapters?')).toBeNull());
  });

  it('lets the dialog’s header box tick every removable adapter at once — and only those', async () => {
    getGlobalProxy.mockResolvedValue(status({
      state: 'off',
      currentServer: null,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, ingressPort: 4555 },
    }));
    listTunAdapters.mockResolvedValue({
      supported: true,
      adapters: [
        { device: 'Meta', description: 'Meta Tunnel', status: 'connected', defaultRoute: true, own: true },
        { device: '本地连接', description: 'Wintun Userspace Tunnel', status: 'disconnected', defaultRoute: false, removable: true },
        { device: '本地连接 2', description: 'Wintun Userspace Tunnel #2', status: 'disconnected', defaultRoute: false, removable: true },
        { device: 'LetsTAP', description: 'TAP-Windows Adapter V9', status: 'disconnected', defaultRoute: false },
      ],
    });
    removeTunAdapterLeftovers.mockResolvedValue({ removed: ['本地连接'], failed: [], skipped: [] });
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    fireEvent.click(screen.getByRole('button', { name: /detect tun adapters/i }));
    fireEvent.click(await screen.findByRole('button', { name: /uninstall leftover adapters/i }));
    await screen.findByText('Uninstall leftover adapters?');
    const header = screen.getByRole('checkbox', { name: 'Select every removable adapter' }) as HTMLInputElement;
    const first = screen.getByRole('checkbox', { name: 'Select 本地连接' }) as HTMLInputElement;
    const second = screen.getByRole('checkbox', { name: 'Select 本地连接 2' }) as HTMLInputElement;
    expect(header.checked).toBe(false);

    fireEvent.click(header);
    expect(first.checked).toBe(true);
    expect(second.checked).toBe(true);
    expect(header.indeterminate).toBe(false);
    // The capture in use and the TAP adapter are not listed, so they are not in it.
    expect(screen.queryByRole('checkbox', { name: 'Select Meta' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Select LetsTAP' })).toBeNull();
    // Unticking one leaves the header box half-way.
    fireEvent.click(second);
    expect(first.checked).toBe(true);
    expect(header.checked).toBe(false);
    expect(header.indeterminate).toBe(true);

    clickConfirm(/uninstall 1 selected/i);
    await waitFor(() => expect(removeTunAdapterLeftovers).toHaveBeenCalledTimes(1));
    expect(removeTunAdapterLeftovers.mock.calls[0]).toEqual([['本地连接']]);
  });

  it('reports a cancelled administrator prompt as nothing done and keeps the dialog, then a partial removal as a warning', async () => {
    getGlobalProxy.mockResolvedValue(status({
      state: 'off',
      currentServer: null,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, ingressPort: 4555 },
    }));
    listTunAdapters.mockResolvedValue({
      supported: true,
      adapters: [{ device: 'leftover', status: 'disconnected', defaultRoute: false, removable: true }],
    });
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    fireEvent.click(screen.getByRole('button', { name: /detect tun adapters/i }));
    fireEvent.click(await screen.findByRole('button', { name: /uninstall leftover adapters/i }));
    await screen.findByText('Uninstall leftover adapters?');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select leftover' }));

    removeTunAdapterLeftovers.mockRejectedValueOnce(new Error('elevation-declined'));
    clickConfirm(/uninstall 1 selected/i);
    expect(await screen.findByText('The administrator prompt was cancelled; nothing was uninstalled.')).toBeTruthy();
    // Nothing ran: the listing was not taken again, and the dialog keeps its
    // tick so trying again is one click.
    expect(listTunAdapters).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Uninstall leftover adapters?')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Select leftover' }) as HTMLInputElement).checked).toBe(true);

    removeTunAdapterLeftovers.mockResolvedValueOnce({ removed: [], failed: ['leftover'], skipped: [] });
    clickConfirm(/uninstall 1 selected/i);
    expect(await screen.findByText('Uninstalled 0; 1 could not be uninstalled.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Uninstall leftover adapters?')).toBeNull());
  });

  it('says when a ticked adapter changed state and was left alone, and when nothing ticked can be uninstalled any more', async () => {
    getGlobalProxy.mockResolvedValue(status({
      state: 'off',
      currentServer: null,
      availableModes: ['system-proxy', 'tun'],
      tun: { available: true, active: false, configured: false, ingressPort: 4555 },
    }));
    listTunAdapters.mockImplementation(async () => ({
      supported: true,
      adapters: [
        { device: 'a', status: 'disconnected', defaultRoute: false, removable: true },
        { device: 'b', status: 'disconnected', defaultRoute: false, removable: true },
      ],
    }));
    renderPage();

    fireEvent.click(await screen.findByRole('radio', { name: 'TUN mode' }));
    fireEvent.click(screen.getByRole('button', { name: /detect tun adapters/i }));
    const uninstall = await screen.findByRole('button', { name: /uninstall leftover adapters/i });

    // Two ticked, one of them came up before the click: the backend removed
    // the other and reports the first as skipped — its own statement, not a
    // failure and not silence.
    fireEvent.click(uninstall);
    await screen.findByText('Uninstall leftover adapters?');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select a' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select b' }));
    removeTunAdapterLeftovers.mockResolvedValueOnce({ removed: ['a'], failed: [], skipped: ['b'] });
    clickConfirm(/uninstall 2 selected/i);
    expect(await screen.findByText('Uninstalled 1; 1 changed state (connected or in use) and were left alone.')).toBeTruthy();
    expect(screen.queryByText('Uninstalled 1 leftover adapter(s).')).toBeNull();
    await waitFor(() => expect(listTunAdapters).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('Uninstall leftover adapters?')).toBeNull());

    // Every ticked name stopped being a candidate: the listing on screen
    // described a moment that is over, so it is taken again.
    fireEvent.click(uninstall);
    await screen.findByText('Uninstall leftover adapters?');
    expect((screen.getByRole('checkbox', { name: 'Select a' }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select a' }));
    removeTunAdapterLeftovers.mockRejectedValueOnce(new Error('nothing-to-remove'));
    clickConfirm(/uninstall 1 selected/i);
    expect(await screen.findByText('Nothing ticked can be uninstalled any more (connected, in use or already gone); nothing was uninstalled.')).toBeTruthy();
    await waitFor(() => expect(listTunAdapters).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByText('Uninstall leftover adapters?')).toBeNull());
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
