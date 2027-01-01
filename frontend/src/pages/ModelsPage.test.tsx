/**
 * `ModelsPage` — an active capability filter must always be escapable.
 *
 * Motivation: `caps` is URL state, so a pasted `?caps=reasoning` link arrives with a
 * filter the operator never clicked in this session. The chip row used to render only
 * when the loaded catalog declared at least one capability (`capAxes.length > 0`), so on
 * thin catalog data the filter emptied the list while the include-undeclared switch that
 * fixes it was NOT in the DOM — and the empty state told the operator to use exactly that
 * missing switch. These tests pin the escape hatch's presence, not the axis pills'.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const listModels = vi.fn();

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getAuthSession: vi.fn().mockResolvedValue({ webAuth: { active: false } }),
    },
    opencodeApi: {
      ...actual.opencodeApi,
      listModels: (params?: unknown) => listModels(params),
      lockedCatalogModels: vi.fn(async () => ({ status: 'ok', lockedModels: [] })),
    },
  };
});

import { ModelsPage } from './ModelsPage';
import { I18nProvider } from '../i18n/testing';
import { ToastProvider } from '../components/ToastProvider';
import { ConfirmProvider } from '../components/ConfirmProvider';
import type { OpenCodeModelView } from '../lib/api';

// jsdom ships no ResizeObserver, and `ScrollTable` (the page's default view) measures its
// body through one — same stub as `FailuresPage.test.tsx`.
if (!('ResizeObserver' in globalThis)) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
}

/** A row whose capabilities the catalog NEVER stated: no `true`, no `false`, no
 *  `modalities` — which is exactly the thin data that hid the escape chip. */
const undeclaredModel = (id: string): OpenCodeModelView => ({
  providerId: 'acme',
  providerName: 'Acme',
  custom: true,
  connected: true,
  id,
  name: id,
  // Required on the wire: the baseline source stamps every model it serves.
  source: 'models-dev',
  maintained: true,
});

const renderPage = (search = '') =>
  render(
    <MemoryRouter initialEntries={[`/models${search}`]}>
      <I18nProvider>
        <ToastProvider>
          <ConfirmProvider>
            <ModelsPage />
          </ConfirmProvider>
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );

beforeEach(() => {
  localStorage.setItem('ocr_lang', 'en-US');
  localStorage.removeItem('models.view.v1');
  Element.prototype.scrollIntoView = vi.fn();
  listModels.mockReset().mockResolvedValue({
    status: 'ok',
    source: 'ocr-catalog',
    total: 2,
    models: [undeclaredModel('m-a'), undeclaredModel('m-b')],
  });
});

describe('ModelsPage capability filter', () => {
  it('offers the undeclared escape for a URL-restored caps filter on an undeclared catalog', async () => {
    renderPage('?caps=reasoning');
    const escape = await screen.findByRole('button', { name: /include undeclared/i });
    // The filter is strict by default, so the rows are gone AND the way back is on screen.
    expect(escape.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByText('m-a')).toBeNull();

    fireEvent.click(escape);
    await waitFor(() => expect(screen.getByText('m-a')).toBeTruthy());
    expect(screen.getByRole('button', { name: /include undeclared/i }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  it('renders no chip row when nothing is filtered and the catalog states no capabilities', async () => {
    renderPage();
    await waitFor(() => expect(listModels).toHaveBeenCalled());
    // The gate is an OR with an ACTIVE filter, not a bare truthiness check: with no caps
    // and no declared axis, an empty pill group would be noise.
    expect(screen.queryByRole('button', { name: /include undeclared/i })).toBeNull();
    expect(screen.getByText('m-a')).toBeTruthy();
  });
});

describe('ModelsPage price labels', () => {
  it('renders the backend-matched label using the saved label table name', async () => {
    listModels.mockResolvedValueOnce({
      status: 'ok',
      source: 'ocr-catalog',
      total: 1,
      models: [{ ...undeclaredModel('m-a'), priceLabel: 'budget' }],
      priceLabels: [{ id: 'budget', name: 'Budget', maxInput: 0.5 }],
    });
    renderPage();
    const badge = await screen.findByTestId('model-price-label');
    expect(badge.textContent).toBe('Budget');
    // The label classifies the prices, so it lives in the output cell (5th column), not on the name line.
    expect(badge.closest('tr')!.querySelectorAll('td')[4]!.contains(badge)).toBe(true);
  });

  it('keeps the label out of the card title, next to the output price', async () => {
    localStorage.setItem('models.view.v1', 'card');
    listModels.mockResolvedValueOnce({
      status: 'ok',
      source: 'ocr-catalog',
      total: 1,
      models: [{ ...undeclaredModel('m-a'), priceLabel: 'budget' }],
      priceLabels: [{ id: 'budget', name: 'Budget', maxInput: 0.5 }],
    });
    renderPage();
    const badge = await screen.findByTestId('model-price-label');
    // Third metric cell (context / input / output). In the title a long name pushed
    // the label onto a line of its own.
    expect(badge.closest('.model-card-metrics')!.children[2]!.contains(badge)).toBe(true);
  });

  it('filters by price label from the URL', async () => {
    listModels.mockResolvedValueOnce({
      status: 'ok',
      source: 'ocr-catalog',
      total: 2,
      models: [
        { ...undeclaredModel('m-a'), priceLabel: 'budget' },
        { ...undeclaredModel('m-b'), priceLabel: 'unknown' },
      ],
      priceLabels: [{ id: 'budget', name: 'Budget', maxInput: 0.5 }],
    });
    renderPage('?priceLabel=unknown');
    await waitFor(() => expect(screen.getByText('m-b')).toBeTruthy());
    expect(screen.queryByText('m-a')).toBeNull();
  });
});
