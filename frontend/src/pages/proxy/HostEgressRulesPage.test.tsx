import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n/testing';
import { ToastProvider } from '../../components/ToastProvider';
import { HostEgressRulesPage } from './HostEgressRulesPage';

const { getConfig, saveConfig } = vi.hoisted(() => ({ getConfig: vi.fn(), saveConfig: vi.fn() }));
vi.mock('../../lib/api', () => ({ api: { getConfig, saveConfig } }));
type Rule = { pattern: string; egress: 'direct' | 'proxy'; endpoint?: string };
let config: { proxy: { enabled: boolean; url: string; hostRules: Rule[]; mode?: string;
  endpoints?: { name: string; url: string; primary?: boolean }[]; mihomo?: { groups?: { name: string }[] } } };
function renderPage() { render(<MemoryRouter><I18nProvider><ToastProvider><HostEgressRulesPage /></ToastProvider></I18nProvider></MemoryRouter>); }
async function ready() { await screen.findByText('Direct host rules take priority. Among proxy rules, the first match wins.'); await act(async () => { await Promise.resolve(); }); }
function add(name: string, value: string) {
  const field = screen.getByRole('textbox', { name });
  fireEvent.change(field, { target: { value } });
  fireEvent.keyDown(field, { key: 'Enter' });
}
beforeEach(() => {
  vi.resetAllMocks(); localStorage.setItem('ocr_lang', 'en'); Element.prototype.scrollIntoView = vi.fn();
  config = { proxy: { enabled: true, url: 'http://proxy.example:8080', hostRules: [] } };
  getConfig.mockImplementation(async () => config);
  saveConfig.mockImplementation(async ({ proxy }) => { config = { proxy: { ...config.proxy, ...proxy } }; });
});

describe('host egress rules', () => {
  it('saves direct and proxy host patterns with a destination group or endpoint', async () => {
    config.proxy.endpoints = [{ name: 'HK', url: 'http://hk.example:8080', primary: true }];
    renderPage(); await ready();
    add('Add a direct rule', '*.internal.test');
    add('Add a proxy rule', 'api.openai.com');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledExactlyOnceWith({ proxy: { hostRules: [
      { pattern: '*.internal.test', egress: 'direct' },
      { pattern: 'api.openai.com', egress: 'proxy', endpoint: '@ocr,primary' },
    ] } }));
  });

  it('offers custom proxy groups in mihomo mode and explains core-rule bypass', async () => {
    config.proxy.mode = 'mihomo'; config.proxy.mihomo = { groups: [{ name: 'US' }, { name: 'HK' }] };
    config.proxy.hostRules = [{ pattern: 'api.openai.com', egress: 'proxy', endpoint: 'HK' }];
    renderPage(); await ready();
    expect(screen.getByText(/bypasses the proxy core's own rules/)).toBeTruthy();
    const select = screen.getByRole('combobox', { name: 'Destination 1' });
    expect(select.textContent).toContain('HK');
    fireEvent.click(select);
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Main proxy', 'US', 'HK']);
    expect(within(screen.getByRole('heading', { name: 'Use proxy' }).closest('section') as HTMLElement)
      .getByRole('link', { name: 'Open proxy groups' }).getAttribute('href')).toBe('/proxy/egress/mihomo/groups');
  });

  it('reorders proxy rules, rejects duplicates in the same section, and discards changes', async () => {
    config.proxy.endpoints = [
      { name: 'Main', url: 'http://main.example:8080', primary: true },
      { name: 'HK', url: 'http://hk.example:8080' },
    ];
    config.proxy.hostRules = [
      { pattern: 'a.example.com', egress: 'proxy', endpoint: 'Main' },
      { pattern: 'b.example.com', egress: 'proxy', endpoint: 'HK' },
    ];
    renderPage(); await ready();
    add('Add a proxy rule', 'A.EXAMPLE.COM');
    expect(screen.getByRole('alert').textContent).toContain('That host pattern already exists in this section.');

    fireEvent.click(screen.getByRole('button', { name: 'Move up 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByRole('textbox', { name: 'Host pattern 1' })).toHaveProperty('value', 'a.example.com');

    fireEvent.click(screen.getByRole('button', { name: 'Move down 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledExactlyOnceWith({ proxy: { hostRules: [
      { pattern: 'b.example.com', egress: 'proxy', endpoint: 'HK' },
      { pattern: 'a.example.com', egress: 'proxy', endpoint: 'Main' },
    ] } }));
  });

  it('warns when outbound proxy is disabled and flags missing endpoints', async () => {
    config.proxy.enabled = false;
    config.proxy.endpoints = [{ name: 'Main', url: 'http://main.example:8080', primary: true }];
    config.proxy.hostRules = [{ pattern: 'api.openai.com', egress: 'proxy', endpoint: 'GONE' }];
    renderPage(); await ready();
    expect(screen.getByText('Outbound proxy disabled')).toBeTruthy();
    expect(screen.getByText(/Host proxy rules do not take effect/)).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Destination 1' }).textContent).toContain('GONE (missing)');
  });
});
