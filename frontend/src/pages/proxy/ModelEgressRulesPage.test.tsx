import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n/testing';
import { ToastProvider } from '../../components/ToastProvider';
import { ModelEgressRulesPage } from './ModelEgressRulesPage';

const { getConfig, saveConfig, listModels } = vi.hoisted(() => ({ getConfig: vi.fn(), saveConfig: vi.fn(), listModels: vi.fn() }));
vi.mock('../../lib/api', () => ({ api: { getConfig, saveConfig }, opencodeApi: { listModels } }));
type Rule = { pattern: string; egress: 'direct' | 'proxy'; endpoint?: string };
let config: { proxy: { enabled: boolean; url: string; modelRules: Rule[]; mode?: string;
  endpoints?: { name: string; url: string; primary?: boolean }[]; mihomo?: { selectedGroup?: string; groups?: { name: string }[] } } };
function renderPage() { render(<MemoryRouter><I18nProvider><ToastProvider><ModelEgressRulesPage /></ToastProvider></I18nProvider></MemoryRouter>); }
async function ready() { await screen.findByText('Direct rules take priority. Among proxy rules, the first match wins.'); await act(async () => { await Promise.resolve(); }); }
function section(name: string) { return within(screen.getByRole('heading', { name }).closest('section') as HTMLElement); }
function add(name: string, value: string) {
  const field = screen.getByRole('textbox', { name });
  fireEvent.change(field, { target: { value } });
  fireEvent.keyDown(field, { key: 'Enter' });
}
beforeEach(() => {
  vi.resetAllMocks(); localStorage.setItem('ocr_lang', 'en'); Element.prototype.scrollIntoView = vi.fn();
  config = { proxy: { enabled: true, url: 'socks5://user:password@proxy.example:1080', modelRules: [] } };
  getConfig.mockImplementation(async () => config);
  saveConfig.mockImplementation(async ({ proxy }) => { config = { proxy: { ...config.proxy, ...proxy } }; });
  listModels.mockResolvedValue({ models: [{ providerId: 'vendor', providerName: 'Example Vendor' }] });
});

describe('model egress rules', () => {
  it('shows separate sections, explains direct priority and redacts endpoint credentials', async () => {
    config.proxy.modelRules = [{ pattern: 'vendor/*', egress: 'proxy', endpoint: 'B' }, { pattern: 'vendor/safe', egress: 'direct' }];
    config.proxy.endpoints = [{ name: 'B', url: 'http://b.example:7890', primary: true }];
    renderPage(); await ready();
    expect(section('Force direct').getByDisplayValue('vendor/safe')).toBeTruthy();
    expect(section('Use proxy').getByDisplayValue('vendor/*')).toBeTruthy();
    expect(screen.getByText('http://b.example:7890')).toBeTruthy();
    expect(screen.getByRole('button', { name: /No match → direct by default/ })).toBeTruthy();
    expect(document.body.textContent).not.toContain('password');
  });

  it('quickly adds rules in both sections and saves one table without changing existing defaults', async () => {
    config.proxy.modelRules = [{ pattern: 'vendor/m1', egress: 'proxy', endpoint: 'B' }, { pattern: 'vendor/*', egress: 'proxy' }];
    config.proxy.endpoints = [{ name: 'B', url: 'http://b.example:7890', primary: true }];
    renderPage(); await ready();
    add('Add a direct rule', 'vendor/safe');
    add('Add a proxy rule', 'other/*');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledExactlyOnceWith({ proxy: { modelRules: [
      { pattern: 'vendor/m1', egress: 'proxy', endpoint: 'B' }, { pattern: 'vendor/*', egress: 'proxy', endpoint: '@ocr,primary' },
      { pattern: 'vendor/safe', egress: 'direct' }, { pattern: 'other/*', egress: 'proxy', endpoint: '@ocr,primary' },
    ] } }));
  });

  it('adds a provider in one click, and explains duplicate patterns in the matching section', async () => {
    renderPage(); await ready();
    fireEvent.click(screen.getByRole('combobox', { name: 'Add provider to direct rules' }));
    fireEvent.click(screen.getByRole('option', { name: /Example Vendor/ }));
    expect(section('Force direct').getByDisplayValue('vendor/*')).toBeTruthy();
    add('Add a direct rule', 'vendor/*');
    expect(section('Force direct').getByRole('alert').textContent).toContain('already exists');
    expect(section('Use proxy').queryByRole('alert')).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'Add a direct rule' }), { target: { value: 'vendor/other' } });
    expect(section('Force direct').queryByRole('alert')).toBeNull();
  });

  it('saves a typed pattern even if Add was not clicked', async () => {
    renderPage(); await ready();
    fireEvent.change(screen.getByRole('textbox', { name: 'Add a direct rule' }), { target: { value: 'vendor/private' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledExactlyOnceWith({ proxy: { modelRules: [
      { pattern: 'vendor/private', egress: 'direct' },
    ] } }));
  });

  it('reorders proxy rules and retains a missing destination', async () => {
    config.proxy.mode = 'mihomo'; config.proxy.mihomo = { groups: [{ name: 'US' }] };
    config.proxy.modelRules = [{ pattern: 'a/*', egress: 'proxy', endpoint: 'GONE' }, { pattern: 'b/*', egress: 'proxy', endpoint: 'US' }];
    renderPage(); await ready();
    expect(screen.getByRole('combobox', { name: 'Destination 1' }).textContent).toContain('GONE (missing)');
    fireEvent.click(screen.getByRole('button', { name: 'Move up 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledExactlyOnceWith({ proxy: { modelRules: [
      { pattern: 'b/*', egress: 'proxy', endpoint: 'US' }, { pattern: 'a/*', egress: 'proxy', endpoint: 'GONE' },
    ] } }));
  });

  it('lays out each rule as one table row with pattern, destination and actions', async () => {
    config.proxy.modelRules = [{ pattern: 'vendor/*', egress: 'proxy', endpoint: 'B' }, { pattern: 'vendor/safe', egress: 'direct' }];
    config.proxy.endpoints = [{ name: 'B', url: 'http://b.example:7890', primary: true }];
    renderPage(); await ready();
    const proxy = section('Use proxy');
    expect(proxy.getByRole('columnheader', { name: /^Model pattern/ })).toBeTruthy();
    expect(proxy.getByRole('button', { name: /Use \* for any number of characters/ })).toBeTruthy();
    expect(proxy.getByRole('columnheader', { name: /^Destination/ })).toBeTruthy();
    expect(proxy.getByRole('columnheader', { name: 'Actions' })).toBeTruthy();
    const proxyRow = screen.getByDisplayValue('vendor/*').closest('tr') as HTMLElement;
    expect(proxyRow).not.toBeNull();
    expect(within(proxyRow).getByRole('combobox', { name: 'Destination 1' })).toBeTruthy();
    expect(within(proxyRow).getByRole('button', { name: 'Move up 1' })).toBeTruthy();
    expect(within(proxyRow).getByRole('button', { name: 'Move down 1' })).toBeTruthy();
    expect(within(proxyRow).getByRole('button', { name: 'Remove route 1' })).toBeTruthy();
    const directRow = screen.getByDisplayValue('vendor/safe').closest('tr') as HTMLElement;
    expect(within(directRow).getByRole('button', { name: 'Remove route 2' })).toBeTruthy();
    expect(within(directRow).queryByRole('combobox')).toBeNull();
  });
  it('retains the draft when save fails and discards it on request', async () => {
    saveConfig.mockRejectedValueOnce(new Error('Write rejected'));
    renderPage(); await ready(); add('Add a proxy rule', 'vendor/*');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Write rejected');
    expect(screen.getByDisplayValue('vendor/*')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByDisplayValue('vendor/*')).toBeNull();
  });

  it('offers the mihomo main group once as Main proxy, never by its core name', async () => {
    config.proxy.mode = 'mihomo'; config.proxy.mihomo = { groups: [{ name: 'US' }] };
    config.proxy.modelRules = [{ pattern: 'vendor/*', egress: 'proxy', endpoint: 'PROXY' }];
    renderPage(); await ready();
    const select = screen.getByRole('combobox', { name: 'Destination 1' });
    expect(select.textContent).toContain('Main proxy');
    fireEvent.click(select);
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Main proxy', 'US']);
  });

  it('saves a stored main-group name as the stable Main proxy target', async () => {
    config.proxy.mode = 'mihomo'; config.proxy.mihomo = { selectedGroup: 'MAIN', groups: [] };
    config.proxy.modelRules = [{ pattern: 'vendor/*', egress: 'proxy', endpoint: 'MAIN' }];
    renderPage(); await ready();
    expect(screen.getByRole('combobox', { name: 'Destination 1' }).textContent).toContain('Main proxy');
    add('Add a direct rule', 'vendor/safe');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledExactlyOnceWith({ proxy: { modelRules: [
      { pattern: 'vendor/*', egress: 'proxy', endpoint: '@ocr,primary' }, { pattern: 'vendor/safe', egress: 'direct' },
    ] } }));
  });

  it('explains that mihomo destinations are proxy groups via InfoTip and links to the groups panel', async () => {
    config.proxy.mode = 'mihomo'; config.proxy.mihomo = { groups: [] };
    renderPage(); await ready();
    const hint = section('Use proxy').getByRole('button', { name: /A destination is a proxy group/ });
    expect(hint.className).not.toContain('info-tip--warning');
    expect(section('Use proxy').getByRole('link', { name: 'Open proxy groups' }).getAttribute('href')).toBe('/proxy/egress/mihomo/groups');
  });

  it('names saved endpoints as URL-mode destinations', async () => {
    renderPage(); await ready();
    expect(section('Use proxy').getByRole('button', { name: /A destination is Main proxy or a saved named endpoint/ })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open proxy groups' })).toBeNull();
  });

  it('shows a refusal when the proxy is disabled', async () => {
    config.proxy.enabled = false; config.proxy.modelRules = [{ pattern: 'vendor/*', egress: 'proxy' }];
    renderPage(); await ready(); expect(screen.getByText(/They do not fall back to direct/)).toBeTruthy();
  });
});
