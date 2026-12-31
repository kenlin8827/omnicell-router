import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';

/**
 * Two decisions on this page that a screenshot cannot protect:
 *   1. the error-classifier reference is a LOOKUP, not an editing block — it must
 *      stay out of the vertical flow and open from the header as a dialog, so it
 *      never pushes the configurable blocks down the scroll region;
 *   2. that dialog shows the blast radius ONLY. Any disposition it printed would
 *      be the classifier's pre-override default, i.e. advice, while block A owns
 *      the effective one — printing both is how a page ends up with two truths.
 */
const getConfig = vi.fn();

vi.mock('../lib/api', () => ({
  api: {
    getConfig: (...args: unknown[]) => getConfig(...args),
    saveConfig: vi.fn(),
  },
}));

import { BreakerRulesPage } from './BreakerRulesPage';
import { api } from '../lib/api';
import { I18nProvider } from '../i18n/testing';
import { ToastProvider } from '../components/ToastProvider';
import { ConfirmProvider } from '../components/ConfirmProvider';
import type { ClassifierTaxonomyEntry } from '../lib/api';

const CLASSIFIER: ClassifierTaxonomyEntry[] = [
  { category: 'QUOTA_EXHAUSTED', defaultScope: 'provider_credential', disposition: 'hard_trip', countingToggle: false, governedBy: 'trip.quota' },
  { category: 'AUTHENTICATION_ERROR', defaultScope: 'provider_credential', disposition: 'hard_trip', countingToggle: false, governedBy: 'trip.auth', marksSuspect: true },
  { category: 'RATE_LIMITED', defaultScope: 'model_credential', disposition: 'counted', countingToggle: false, governedBy: 'trip.rateLimit', providerCredentialScope: 'provider_credential', conditionalHardTrip: true },
  { category: 'CLIENT_ERROR', defaultScope: 'model', disposition: 'ignored', countingToggle: true, governedBy: 'counting.clientErrors' },
  { category: 'SERVICE_UNAVAILABLE', defaultScope: 'model', disposition: 'counted', countingToggle: true, governedBy: 'counting.serverErrors', hostScope: 'provider' },
  { category: 'UNKNOWN', defaultScope: 'model_credential', disposition: 'counted', countingToggle: true, governedBy: 'counting.unknownErrors' },
];

const renderPage = () =>
  render(
    <I18nProvider>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={['/']}>
            <Routes>
              <Route element={<Outlet context={{ status: { circuitBreakers: { classifier: CLASSIFIER } } }} />}>
                <Route path="/" element={<BreakerRulesPage />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </I18nProvider>
  );

const dialogEl = () => document.querySelector('[data-ocr-dialog]') as HTMLElement | null;

beforeEach(() => {
  localStorage.setItem('ocr_lang', 'en');
  getConfig.mockReset();
  getConfig.mockResolvedValue({ circuitBreaker: {} });
  vi.mocked(api.saveConfig).mockReset();
});

describe('breaker-rules classifier reference', () => {
  it('stays out of the page flow until the header button opens it', async () => {
    renderPage();

    // The configurable block A proves the draft has loaded; the reference table
    // must still be absent from the page at that point.
    await screen.findByText('A · When upstream fails this way');
    expect(dialogEl()).toBeNull();
    expect(screen.queryByText('Default radius (Automatic)')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Error classifier reference' }));

    const dialog = dialogEl();
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('Default radius (Automatic)');
  });

  it('shows the blast radius only — no disposition column to argue with block A', async () => {
    renderPage();
    await screen.findByText('A · When upstream fails this way');
    fireEvent.click(screen.getByRole('button', { name: 'Error classifier reference' }));

    const heads = Array.from(dialogEl()!.querySelectorAll('thead th')).map((th) => th.textContent);
    expect(heads).toEqual(['Error class', 'Trigger', 'Default radius (Automatic)']);
    // Six classes, one row each — the reference is the whole taxonomy, not a subset.
    expect(dialogEl()!.querySelectorAll('tbody tr')).toHaveLength(CLASSIFIER.length);
  });
});

describe('breaker-rules rate-limit escalation', () => {
  it('exposes the escalation switch on the throttle row and saves it nested', async () => {
    renderPage();
    await screen.findByText('A · When upstream fails this way');

    // On by default: the top-level blast radius stays one model × credential
    // tuple, escalation is what reaches the credential, so the three knobs must
    // be visible out of the box.
    const toggle = screen.getByLabelText('and escalate to the whole credential') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(screen.getByText('different models throttled')).toBeTruthy();

    // Off hides the knobs (they are inert without the switch) and the save
    // payload carries the nested object, not a flattened twin.
    fireEvent.click(toggle);
    expect(screen.queryByText('different models throttled')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /save rules/i }));
    await vi.waitFor(() => expect(api.saveConfig).toHaveBeenCalled());
    const body = (api.saveConfig as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0] as {
      circuitBreaker: { rules?: { trip?: { rateLimit?: { escalate?: { enabled?: boolean } } } } };
    };
    expect(body.circuitBreaker.rules?.trip?.rateLimit?.escalate?.enabled).toBe(false);
  });

  it('hides escalation controls when throttle scope is overridden to a non-model_credential scope', async () => {
    for (const scope of ['provider_credential', 'model', 'provider'] as const) {
      getConfig.mockResolvedValueOnce({
        circuitBreaker: { rules: { trip: { rateLimit: { enabled: true, scope } } } },
      });
      const { unmount } = renderPage();
      await screen.findByText('A · When upstream fails this way');
      expect(screen.queryByLabelText('and escalate to the whole credential')).toBeNull();
      unmount();
    }
  });

  it('normalizes the read-only legacy pair scope alias to model_credential', async () => {
    getConfig.mockResolvedValueOnce({
      circuitBreaker: { rules: { trip: { rateLimit: { enabled: true, scope: 'pair' } } } },
    });
    renderPage();
    await screen.findByText('A · When upstream fails this way');

    // Escalation controls are visible only for the canonical model_credential scope.
    expect(screen.getByLabelText('and escalate to the whole credential')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /save rules/i }));
    await vi.waitFor(() => expect(api.saveConfig).toHaveBeenCalled());
    // The mocked saveConfig receives our client-built config payload.
    const body = vi.mocked(api.saveConfig).mock.calls[0]?.[0] as {
      circuitBreaker: { rules?: { trip?: { rateLimit?: { scope?: string } } } };
    };
    expect(body.circuitBreaker.rules?.trip?.rateLimit?.scope).toBe('model_credential');
  });

  it('normalizes the read-only legacy credential scope alias to provider_credential', async () => {
    getConfig.mockResolvedValueOnce({
      circuitBreaker: { rules: { trip: { quota: { enabled: true, scope: 'credential' } } } },
    });
    renderPage();
    await screen.findByText('A · When upstream fails this way');

    fireEvent.click(screen.getByRole('button', { name: /save rules/i }));
    await vi.waitFor(() => expect(api.saveConfig).toHaveBeenCalled());
    const body = vi.mocked(api.saveConfig).mock.calls[0]?.[0] as {
      circuitBreaker: { rules?: { trip?: { quota?: { scope?: string } } } };
    };
    expect(body.circuitBreaker.rules?.trip?.quota?.scope).toBe('provider_credential');
  });
});
