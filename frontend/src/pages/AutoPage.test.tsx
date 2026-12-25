import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * `routing.auto.workProfile` (ADR-0001 §4a) picks WHICH criteria variant the
 * routing judge reads — criteria TEXT only. The page therefore has to (a) write
 * the value without dropping a sibling of `routing.auto`, and (b) show it as
 * inert (dimmed) while nothing consumes it, i.e. while the judge is disabled or
 * the mode is not the smart cascade.
 */
const getConfig = vi.fn();
const saveConfig = vi.fn();

vi.mock('../lib/api', () => ({
  api: {
    getConfig: (...args: unknown[]) => getConfig(...args),
    saveConfig: (...args: unknown[]) => saveConfig(...args),
    listGatewayModels: vi.fn(async () => []),
    getDecisionOutcome: vi.fn(async () => null),
    getDecisionDataset: vi.fn(async () => ({
      enabled: false,
      path: '',
      sizeBytes: 0,
      capBytes: 0,
      paused: false,
    })),
    archiveDecisionDataset: vi.fn(),
  },
  WORK_PROFILES: ['auto', 'coding', 'general'],
}));

import { AutoPage } from './AutoPage';
import { I18nProvider } from '../i18n/I18nContext';
import { ToastProvider } from '../components/ToastProvider';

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

type Config = Record<string, any>;

const configWith = (patch: { routing?: Config; judge?: Config } = {}): Config => ({
  routing: { mode: 'smart', auto: { workProfile: 'auto' }, ...(patch.routing ?? {}) },
  judge: { enabled: true, ...(patch.judge ?? {}) },
  systemone: {},
});

async function renderPage(config: Config): Promise<HTMLElement> {
  getConfig.mockResolvedValue(config);
  render(
    <I18nProvider>
      <ToastProvider>
        <AutoPage />
      </ToastProvider>
    </I18nProvider>
  );
  return screen.findByText('Criteria profile');
}

const profileButton = (name: string) => screen.getByRole('button', { name });
const profileBlock = (label: HTMLElement) => label.parentElement as HTMLElement;

describe('Auto page — criteria profile', () => {
  beforeEach(() => {
    localStorage.setItem('ocr_lang', 'en');
    getConfig.mockReset();
    saveConfig.mockReset();
    saveConfig.mockResolvedValue(undefined);
  });

  it('marks the configured profile and writes a new one without dropping routing.auto siblings', async () => {
    await renderPage(configWith({ routing: { auto: { workProfile: 'general', keepMe: 1 } } }));

    expect(profileButton('General').className).toContain('btn-primary');
    expect(profileButton('Auto').className).not.toContain('btn-primary');

    fireEvent.click(profileButton('Coding'));
    expect(profileButton('Coding').className).toContain('btn-primary');

    fireEvent.click(screen.getByRole('button', { name: /Save & Hot-Reload/ }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1));
    const saved = saveConfig.mock.calls[0]![0] as Config;
    expect(saved.routing.auto.workProfile).toBe('coding');
    // The write is a patch of the node, never a replacement of it.
    expect(saved.routing.auto.keepMe).toBe(1);
    expect(saved.routing.mode).toBe('smart');
    expect(saved.judge.enabled).toBe(true);
  });

  it('creates routing.auto when the loaded config has none', async () => {
    await renderPage({ routing: { mode: 'smart' }, judge: { enabled: true }, systemone: {} });

    fireEvent.click(profileButton('General'));
    fireEvent.click(screen.getByRole('button', { name: /Save & Hot-Reload/ }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1));
    expect((saveConfig.mock.calls[0]![0] as Config).routing.auto.workProfile).toBe('general');
  });

  it('reads as live only while the judge answers under the smart cascade', async () => {
    const live = await renderPage(configWith());
    expect(profileBlock(live).style.opacity).toBe('1');
  });

  it('warns that the judge is inert when it is enabled but no decision model resolves', async () => {
    // The one state the status strip exists for: judge ON, nothing to call, and
    // no attempt has been made yet (getDecisionOutcome answers null).
    await renderPage(configWith({ judge: { enabled: true } }));
    expect(
      screen.getByText(/No judge model resolves, so the judge is inert/)
    ).toBeTruthy();
  });

  it('dims the selector when the judge is disabled or the mode pins the route', async () => {
    const judgeOff = await renderPage(configWith({ judge: { enabled: false } }));
    expect(profileBlock(judgeOff).style.opacity).toBe('0.5');

    const costMode = await renderPage(configWith({ routing: { mode: 'cost' } }));
    expect(profileBlock(costMode).style.opacity).toBe('0.5');
  });
});
