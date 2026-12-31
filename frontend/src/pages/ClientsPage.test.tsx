import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';

const getClients = vi.fn();
const getStatus = vi.fn();
const listPlugins = vi.fn();

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getClients: (...a: unknown[]) => getClients(...a),
      getStatus: (...a: unknown[]) => getStatus(...a),
      getFollowCatalogSyncState: vi.fn().mockResolvedValue({ enabled: true, pending: [], failed: [] }),
      listGatewayModels: vi.fn().mockResolvedValue([]),
      getApiKeys: vi.fn().mockResolvedValue({ keys: [] }),
      getClientProfileMemory: vi.fn().mockResolvedValue({}),
      getProxyCaMeta: vi.fn().mockResolvedValue({ path: '' }),
      getProxyCaTrust: vi.fn().mockResolvedValue({ trusted: true }),
    },
    opencodeApi: {
      ...actual.opencodeApi,
      listPlugins: (...a: unknown[]) => listPlugins(...a),
    },
  };
});

import { ClientsRoute } from './ClientsPage';
import { I18nProvider } from '../i18n/testing';
import { ToastProvider } from '../components/ToastProvider';
import { ConfirmProvider } from '../components/ConfirmProvider';

// One config-writing hook and one ingress-proxy hook: the two rosters the
// third route segment has to be judged against.
const ROSTER = [
  { name: 'omp', displayName: 'OMP', hookKind: 'config', hooked: false, configPath: '/tmp/omp.json' },
  { name: 'minimax-code', displayName: 'MiniMax Code', hookKind: 'config', hooked: false, configPath: '/tmp/.minimax/config.yaml' },
  { name: 'cursor-gateway', displayName: 'Cursor Gateway', hookKind: 'launcher', hooked: false, configPath: '' },
];

const LocationProbe: React.FC = () => {
  const loc = useLocation();
  return <div data-testid="loc">{loc.pathname}</div>;
};

const BackProbe: React.FC = () => {
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>Back</button>;
};

const renderAt = (entry: string) =>
  render(
    <MemoryRouter initialEntries={[entry]}>
      <I18nProvider>
        <ToastProvider>
          <ConfirmProvider>
            <Routes>
              <Route path="/clients" element={<Navigate to="/clients/config" replace />} />
              <Route path="/clients/:tab/:clientId?" element={<ClientsRoute />} />
              <Route path="/overview" element={<Link to="/clients/config/omp">Open OMP</Link>} />
            </Routes>
            <LocationProbe />
            <BackProbe />
          </ConfirmProvider>
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );

const withRoster = () => getClients.mockResolvedValue({ clients: ROSTER });

describe('ClientsPage — access-mode tabs and detail cards are routes', () => {
  beforeEach(() => {
    localStorage.setItem('ocr_lang', 'en');
    getClients.mockReset().mockResolvedValue({ clients: [] });
    getStatus.mockReset().mockResolvedValue({ port: 4555, ingressProxy: { enabled: false, running: false } });
    listPlugins.mockReset().mockResolvedValue({ plugins: [] });
  });

  it('redirects the bare path to /clients/config', async () => {
    renderAt('/clients');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/config'));
  });

  it('redirects an unknown segment before the roster ever mounts', async () => {
    renderAt('/clients/bogus');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/config'));
    // The guard answers <Navigate> instead of rendering a config view that a
    // redirect would immediately discard: the roster is fetched ONCE, by the
    // page that actually stays mounted at /clients/config.
    expect(getClients).toHaveBeenCalledTimes(1);
  });

  it('keeps the roster filter draft across tab switches', async () => {
    renderAt('/clients/config');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/config'));
    const box = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(box, { target: { value: 'codex' } });
    expect(box.value).toBe('codex');

    fireEvent.click(screen.getByRole('button', { name: 'Proxy hookup' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/proxy'));
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('codex');

    fireEvent.click(screen.getByRole('button', { name: 'Manual hookup' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/manual'));

    fireEvent.click(screen.getByRole('button', { name: 'Config hookup' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/config'));
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('codex');
  });

  it('floats recently active clients, then recently hooked, then registry order', async () => {
    getClients.mockResolvedValue({
      clients: [
        { name: 'idle-a', displayName: 'Idle A', hookKind: 'config', hooked: false, configPath: '/tmp/a' },
        { name: 'setup-b', displayName: 'Setup B', hookKind: 'config', hooked: true, configPath: '/tmp/b', lastSetupAt: 100 },
        { name: 'idle-c', displayName: 'Idle C', hookKind: 'config', hooked: false, configPath: '/tmp/c' },
        { name: 'active-d', displayName: 'Active D', hookKind: 'config', hooked: true, configPath: '/tmp/d', lastActiveAt: 300 },
        { name: 'both-e', displayName: 'Both E', hookKind: 'config', hooked: true, configPath: '/tmp/e', lastActiveAt: 200, lastSetupAt: 999 },
      ],
    });
    const { container } = renderAt('/clients/config');
    await waitFor(() => expect(screen.getByText('Active D')).toBeTruthy());
    const names = Array.from(container.querySelectorAll('.client-name')).map(el => el.textContent);
    expect(names).toEqual(['Active D', 'Both E', 'Setup B', 'Idle A', 'Idle C']);
  });

  it('matches client names with whitespace removed (minimaxcode finds MiniMax Code)', async () => {
    withRoster();
    renderAt('/clients/config');
    await waitFor(() => expect(screen.getByText('MiniMax Code')).toBeTruthy());
    const box = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(box, { target: { value: 'minimaxcode' } });
    await waitFor(() => expect(screen.getByText('MiniMax Code')).toBeTruthy());
    expect(screen.queryByText('OMP')).toBeNull();
    expect(screen.queryByText('Cursor Gateway')).toBeNull();
  });

  it('returns from a detail to the linked-from page, not the roster', async () => {
    withRoster();
    renderAt('/overview');
    fireEvent.click(screen.getByText('Open OMP'));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/config/omp'));
    await waitFor(() => expect(screen.getByText('OMP')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/overview'));
  });

  it('returns a deep-linked detail to its tab roster', async () => {
    withRoster();
    renderAt('/clients/config/omp');
    await waitFor(() => expect(screen.getByText('OMP')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/config'));
  });

  it('drills into a config client and Back returns to the roster', async () => {
    withRoster();
    renderAt('/clients/config');
    await waitFor(() => expect(screen.getByText('OMP')).toBeTruthy());
    fireEvent.click(screen.getByText('OMP'));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/config/omp'));
    // Drilled in: the tab strip is hidden so switching rosters cannot orphan
    // the detail card.
    expect(screen.queryByRole('button', { name: 'Config hookup' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/config'));
    expect(screen.getByRole('button', { name: 'Config hookup' })).toBeTruthy();
  });

  it('offers the whole-roster update check only where the roster is on screen', async () => {
    withRoster();
    renderAt('/clients/config');
    await waitFor(() => expect(screen.getByText('OMP')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeTruthy();

    fireEvent.click(screen.getByText('OMP'));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/config/omp'));
    expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull();
    // Refresh still belongs here: the detail reads its own hooked/version facts
    // off the same roster, so re-reading it is meaningful.
    expect(screen.getByRole('button', { name: 'Refresh Status' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/config'));
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeTruthy();
  });

  it('hides the update check on the manual tab, which owns no roster', async () => {
    withRoster();
    renderAt('/clients/manual');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/manual'));
    expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh Status' })).toBeTruthy();
  });

  it('deep-links a proxy detail after a fresh mount', async () => {
    withRoster();
    renderAt('/clients/proxy/cursor-gateway');
    await waitFor(() => expect(screen.getByText('Cursor Gateway')).toBeTruthy());
    expect(screen.getByTestId('loc').textContent).toBe('/clients/proxy/cursor-gateway');
    expect(screen.queryByRole('button', { name: 'Proxy hookup' })).toBeNull();
  });

  it('corrects a client that belongs to the other roster', async () => {
    withRoster();
    renderAt('/clients/config/cursor-gateway');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/proxy/cursor-gateway'));
  });

  it('returns to the tab roster for an unknown client id', async () => {
    withRoster();
    renderAt('/clients/config/nope');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/clients/config'));
  });

  it('does not judge a deep link before the first roster load settles', async () => {
    let settle: (value: { clients: typeof ROSTER }) => void = () => {};
    getClients.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    renderAt('/clients/config/omp');
    // The roster is still in flight: an empty `clients` array is NOT evidence
    // that `omp` is missing, so the URL must not be "corrected" away.
    expect(screen.getByTestId('loc').textContent).toBe('/clients/config/omp');
    await act(async () => { settle({ clients: ROSTER }); });
    await waitFor(() => expect(screen.getByText('OMP')).toBeTruthy());
    expect(screen.getByTestId('loc').textContent).toBe('/clients/config/omp');
  });
});
