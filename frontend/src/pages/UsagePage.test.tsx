import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

const { getSessionTraces, getTracesByModel, getUsageStats, getUsageHeatmap } = vi.hoisted(() => ({
  getSessionTraces: vi.fn(), getTracesByModel: vi.fn(), getUsageStats: vi.fn(), getUsageHeatmap: vi.fn(),
}));
vi.mock('../lib/api', () => ({ api: { getSessionTraces, getTracesByModel, getUsageStats, getUsageHeatmap } }));

import { UsagePage } from './UsagePage';
import { I18nProvider } from '../i18n/I18nContext';

describe('usage refresh', () => {
  beforeEach(() => {
    localStorage.setItem('ocr_lang', 'en');
    getSessionTraces.mockReset().mockResolvedValue([]);
    getTracesByModel.mockReset().mockResolvedValue([]);
    getUsageStats.mockReset().mockImplementation(() => new Promise(() => {}));
    getUsageHeatmap.mockReset();
  });

  it('refreshes scoped session traces along with usage statistics', async () => {
    render(<I18nProvider><MemoryRouter initialEntries={['/usage?session=sess-1']}><UsagePage /></MemoryRouter></I18nProvider>);
    await waitFor(() => expect(getSessionTraces).toHaveBeenCalledWith('sess-1'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(getSessionTraces).toHaveBeenCalledTimes(2));
    expect(getUsageStats).toHaveBeenCalledTimes(2);
  });

  it('requests the same historical day for model traces and usage totals', async () => {
    render(<I18nProvider><MemoryRouter initialEntries={['/usage?modelId=p%2Fm&day=2026-03-08']}><UsagePage /></MemoryRouter></I18nProvider>);
    const since = new Date(2026, 2, 8).getTime();
    const until = new Date(2026, 2, 9).getTime();
    await waitFor(() => expect(getTracesByModel).toHaveBeenCalledWith('p/m', since, 500, until));
    expect(getUsageStats).toHaveBeenCalledWith(since, 3_600_000, expect.objectContaining({ untilMs: until }));
  });

  it('does not replace newer usage data with an older response', async () => {
    const stats = (requests: number) => ({
      status: 'ok', groupBy: 'model', rows: [], keys: [],
      totals: { requests, inputTokens: 0, outputTokens: 0, cachedTokens: 0, avgLatencyMs: 0,
        costUsd: 0, unpricedRequests: 0, genOutputTokens: 0, genMsSum: 0, degradedRequests: 0 },
    });
    let finishOld!: (value: ReturnType<typeof stats>) => void;
    getUsageStats.mockReset().mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockResolvedValueOnce(stats(321));
    render(<I18nProvider><MemoryRouter initialEntries={['/usage?session=sess-1']}><UsagePage /></MemoryRouter></I18nProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('321')).toBeTruthy();
    await act(async () => finishOld(stats(123)));
    expect(screen.getByText('321')).toBeTruthy();
    expect(screen.queryByText('123')).toBeNull();
  });
});
