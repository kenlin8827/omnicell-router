import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const getProxyHosts = vi.fn();

vi.mock('../../lib/api', () => ({
  api: {
    getProxyHosts: (...a: unknown[]) => getProxyHosts(...a),
  },
  OcApiError: class extends Error {
    reasonCode?: string;
  },
}));

import { IngressHostsPage } from './IngressHostsPage';
import { I18nProvider } from '../../i18n/I18nContext';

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

const renderPage = () =>
  render(
    <I18nProvider>
      <IngressHostsPage />
    </I18nProvider>
  );

const HOSTS = [
  { host: 'api.example.com', requests: 3, httpRequests: 2, connectRequests: 1, pluginRequests: 0, errors: 0, reqBytes: 10, respBytes: 20, firstSeen: 1000, lastSeen: 3000 },
  { host: 'cdn.example.com', requests: 9, httpRequests: 9, connectRequests: 0, pluginRequests: 0, errors: 1, reqBytes: 0, respBytes: 0, firstSeen: 500, lastSeen: 2000 },
];

describe('IngressHostsPage', () => {
  beforeEach(() => {
    getProxyHosts.mockReset();
    getProxyHosts.mockResolvedValue({ status: 'ok', hosts: HOSTS, totalHosts: 2, enabled: true, persist: true, retentionDays: 7 });
  });

  it('renders aggregated hosts sorted by last active time by default', async () => {
    renderPage();
    expect(await screen.findByText('api.example.com')).toBeTruthy();
    expect(screen.getByText('cdn.example.com')).toBeTruthy();
    const rows = screen.getAllByRole('row');
    expect(rows[1].textContent).toContain('api.example.com');
    expect(rows[2].textContent).toContain('cdn.example.com');
    expect(getProxyHosts).toHaveBeenCalledWith({ since: undefined, kind: undefined });
  });

  it('filters hosts by name glob and sorts by a clicked column', async () => {
    renderPage();
    await screen.findByText('api.example.com');

    fireEvent.change(screen.getByPlaceholderText(/hostname/i), { target: { value: '*.example.com' } });
    await waitFor(() => expect(screen.getByText('cdn.example.com')).toBeTruthy());

    fireEvent.change(screen.getByPlaceholderText(/hostname/i), { target: { value: 'api' } });
    await waitFor(() => expect(screen.queryByText('cdn.example.com')).toBeNull());

    fireEvent.change(screen.getByPlaceholderText(/hostname/i), { target: { value: '' } });
    await screen.findByText('cdn.example.com');
    fireEvent.click(screen.getByRole('button', { name: /Requests/i }));
    const rows = screen.getAllByRole('row');
    expect(rows[1].textContent).toContain('cdn.example.com');
  });
});
