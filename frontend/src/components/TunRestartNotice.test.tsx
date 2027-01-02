import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { GatewayStatusResponse } from '../lib/api';
import { TunRestartNotice } from './TunRestartNotice';
import { I18nProvider } from '../i18n/testing';

type NoticeStatus = Pick<GatewayStatusResponse, 'globalProxy'>;

const statusWith = (tun: { selected: boolean; active: boolean; restoring: boolean }): NoticeStatus => ({
  globalProxy: { tun },
});

const renderNotice = (
  status: NoticeStatus | null,
  path = '/',
  settleMs = 0,
) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <I18nProvider>
        <TunRestartNotice status={status} settleMs={settleMs} />
      </I18nProvider>
    </MemoryRouter>,
  );

describe('TunRestartNotice', () => {
  beforeEach(() => {
    localStorage.setItem('ocr_lang', 'en');
  });

  it('points back to Global Proxy when TUN was selected but is not running', async () => {
    renderNotice(statusWith({ selected: true, active: false, restoring: false }));

    expect(await screen.findByText(/The selected TUN mode is not running/i)).toBeTruthy();
    const link = screen.getByRole('link', { name: /Open Global Proxy/i });
    expect(link.getAttribute('href')).toBe('/proxy/global');
  });

  it('shows a neutral restoring strip while the boot restore awaits the consent dialog', async () => {
    renderNotice(statusWith({ selected: true, active: false, restoring: true }));

    expect(await screen.findByText(/Restoring TUN mode/i)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Open Global Proxy/i })).toBeNull();
  });

  it('stays hidden while TUN is active', async () => {
    renderNotice(statusWith({ selected: true, active: true, restoring: false }));

    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('stays hidden when TUN is not the selected capture mode', async () => {
    renderNotice(statusWith({ selected: false, active: false, restoring: false }));

    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('stays hidden on the Global Proxy page, where the TUN card carries the prompt', () => {
    renderNotice(statusWith({ selected: true, active: false, restoring: false }), '/proxy/global');

    expect(screen.queryByRole('status')).toBeNull();
  });

  it('waits out the settle window before judging the restored state', async () => {
    renderNotice(statusWith({ selected: true, active: false, restoring: false }), '/', 60_000);

    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByRole('status')).toBeNull();
  });
});
