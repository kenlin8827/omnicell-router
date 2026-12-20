import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n/I18nContext';
import { ToastProvider } from '../../components/ToastProvider';
import { EgressPatternsPage } from './EgressPatternsPage';

const { getConfig, saveConfig, listModels } = vi.hoisted(() => ({
  getConfig: vi.fn(), saveConfig: vi.fn(), listModels: vi.fn(),
}));
vi.mock('../../lib/api', () => ({ api: { getConfig, saveConfig }, opencodeApi: { listModels } }));

const connectedModels = [
  { providerId: 'vendor', providerName: 'Example Vendor', id: 'm1', name: 'Example Model', connected: true },
  { providerId: 'vendor', providerName: 'Example Vendor', id: 'image1', name: 'Image Model', type: 'image', connected: true },
];
let config: { proxy: { enabled: boolean; url: string; includes: string[]; excludes: string[] } };

function renderPage() {
  render(<MemoryRouter><I18nProvider><ToastProvider><EgressPatternsPage /></ToastProvider></I18nProvider></MemoryRouter>);
}

function dialog() {
  return within(screen.getByRole('heading', { name: 'Edit routing rules' }).closest('[data-ocr-dialog]') as HTMLElement);
}

function pick(placeholder: string, option: RegExp) {
  fireEvent.click(screen.getByRole('combobox', { name: placeholder }));
  fireEvent.click(screen.getByRole('option', { name: option }));
}

async function ready() {
  await screen.findByText('Saved rules');
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.setItem('ocr_lang', 'en');
  Element.prototype.scrollIntoView = vi.fn();
  config = { proxy: { enabled: true, url: 'socks5://user:password@proxy.example:1080', includes: [], excludes: [] } };
  getConfig.mockImplementation(async () => config);
  saveConfig.mockImplementation(async ({ proxy }) => { config = { proxy: { ...config.proxy, ...proxy } }; });
  listModels.mockResolvedValue({ models: connectedModels });
});

describe('model proxy routing', () => {
  it('shows saved rules in precedence order, redacts the endpoint, and expands long lists', async () => {
    config.proxy.excludes = Array.from({ length: 8 }, (_, i) => `vendor/m${i}`);
    renderPage();
    await ready();
    expect(screen.getAllByRole('heading', { level: 3 }).map(node => node.textContent)).toEqual(['Force direct', 'Use proxy']);
    expect(screen.getByText('socks5://proxy.example:1080')).toBeTruthy();
    expect(document.body.textContent).not.toContain('password');
    expect(screen.queryByText('vendor/m7')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all rules' }));
    expect(screen.getByText('vendor/m7')).toBeTruthy();
    expect(screen.getByText(/These lists send no traffic through the proxy/)).toBeTruthy();
  });

  it('adds a provider directly to the chosen group, edits both groups, and saves only the two lists', async () => {
    renderPage();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Add proxy rule' }));
    expect(document.activeElement).toBe(dialog().getByRole('combobox', { name: 'Choose a connected provider' }));
    pick('Choose a connected provider', /Example Vendor/);
    expect((dialog().getByRole('textbox', { name: 'Use proxy 1' }) as HTMLInputElement).value).toBe('vendor/*');
    fireEvent.click(dialog().getByRole('button', { name: 'Force direct · 0' }));
    fireEvent.click(dialog().getByRole('button', { name: 'Add Pattern' }));
    const input = dialog().getByRole('textbox', { name: 'Force direct 1' });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '  vendor/m1  ' } });
    fireEvent.click(dialog().getByRole('button', { name: 'Add Pattern' }));
    expect(screen.queryByText('vendor/*')).toBeNull();
    fireEvent.click(dialog().getByRole('button', { name: 'Save' }));
    await screen.findByText('vendor/*');
    expect(screen.getByText('vendor/m1')).toBeTruthy();
    expect(saveConfig).toHaveBeenCalledExactlyOnceWith({ proxy: { excludes: ['vendor/m1'], includes: ['vendor/*'] } });
  });

  it('keeps unsaved rules after save failure and discards them on Cancel', async () => {
    saveConfig.mockRejectedValueOnce(new Error('Write rejected'));
    renderPage();
    await ready();
    const opener = screen.getByRole('button', { name: 'Add direct exception' });
    fireEvent.click(opener);
    pick('Choose a connected provider', /Example Vendor/);
    fireEvent.click(dialog().getByRole('button', { name: 'Save' }));
    expect((await dialog().findByRole('alert')).textContent).toContain('Write rejected');
    expect((dialog().getByRole('textbox', { name: 'Force direct 1' }) as HTMLInputElement).value).toBe('vendor/*');
    fireEvent.click(dialog().getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(document.activeElement).toBe(opener));
    expect(screen.queryByText('vendor/*')).toBeNull();
    fireEvent.click(opener);
    expect(dialog().queryByRole('textbox')).toBeNull();
  });

  it('recovers from config failures and keeps manual editing working without the model catalog', async () => {
    getConfig.mockRejectedValueOnce(new Error('config unavailable'));
    listModels.mockRejectedValueOnce(new Error('catalog unavailable'));
    renderPage();
    const configAlert = await screen.findByRole('alert');
    expect(configAlert.textContent).toContain('Could not load the saved routing rules.');
    fireEvent.click(within(configAlert).getByRole('button', { name: 'Refresh' }));
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Add proxy rule' }));
    expect(document.activeElement).toBe(dialog().getByRole('button', { name: 'Add Pattern' }));
    fireEvent.click(dialog().getByRole('button', { name: 'Cancel' }));
  });

  it('shows refusal when the proxy is disabled and never labels it as a direct dial', async () => {
    config.proxy.enabled = false;
    config.proxy.includes = ['vendor/*'];
    renderPage();
    await ready();
    expect(screen.getByText(/They do not fall back to direct/)).toBeTruthy();
  });
});
