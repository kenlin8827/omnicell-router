import { render, fireEvent, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18nContext';
import { UsageStackedBarChart } from './UsageStackedBarChart';
import { ActivityHeatmap } from './ActivityHeatmap';
import { DimensionMatrixHeatmap } from './DimensionMatrixHeatmap';
import type { UsageBucketRow, UsageHeatmapResponse, UsageSeriesItem } from '../lib/api';

afterEach(cleanup);

const HOUR_MS = 3_600_000;

describe('UsageStackedBarChart', () => {
  it('renders legend items and triggers onSelectBucket when clicking a bar', () => {
    const start = Date.UTC(2026, 11, 22, 6, 0, 0);
    const buckets: UsageBucketRow[] = [
      {
        bucketStartMs: start,
        requests: 5,
        inputTokens: 120_000,
        outputTokens: 30_000,
        cachedTokens: 90_000,
        latencyMsSum: 500,
        degraded: 0,
        breakdown: [
          { id: 'DeepSeek-Flash', name: 'DeepSeek-Flash', requests: 3, inputTokens: 80_000, outputTokens: 20_000, cachedTokens: 60_000 },
          { id: 'MiniMax-M4', name: 'MiniMax-M4', requests: 2, inputTokens: 40_000, outputTokens: 10_000, cachedTokens: 30_000 },
        ],
      },
      {
        bucketStartMs: start + HOUR_MS,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        latencyMsSum: 0,
        degraded: 0,
        breakdown: [],
      },
    ];
    const series: UsageSeriesItem[] = [
      { id: 'DeepSeek-Flash', name: 'DeepSeek-Flash', requests: 3, inputTokens: 80_000, outputTokens: 20_000, cachedTokens: 60_000 },
      { id: 'MiniMax-M4', name: 'MiniMax-M4', requests: 2, inputTokens: 40_000, outputTokens: 10_000, cachedTokens: 30_000 },
    ];
    const onSelect = vi.fn();

    const { getByText, getAllByRole } = render(
      <I18nProvider>
        <UsageStackedBarChart
          buckets={buckets}
          series={series}
          bucketMs={HOUR_MS}
          onSelectBucket={onSelect}
        />
      </I18nProvider>,
    );

    expect(getByText('DeepSeek-Flash')).toBeTruthy();
    expect(getByText('MiniMax-M4')).toBeTruthy();

    const barButtons = getAllByRole('button');
    expect(barButtons.length).toBe(2);
    fireEvent.click(barButtons[0]);
    expect(onSelect).toHaveBeenCalledWith(buckets[0]);
  });

  it('positions the hover tooltip beside the active column instead of centered over it', () => {
    const start = Date.UTC(2026, 11, 22, 6, 0, 0);
    const buckets: UsageBucketRow[] = Array.from({ length: 6 }, (_, i) => ({
      bucketStartMs: start + i * HOUR_MS,
      requests: 10 + i,
      inputTokens: 50_000,
      outputTokens: 10_000,
      cachedTokens: 20_000,
      latencyMsSum: 200,
      degraded: 0,
      breakdown: [],
    }));

    const { getAllByRole, getByRole } = render(
      <I18nProvider>
        <UsageStackedBarChart
          buckets={buckets}
          bucketMs={HOUR_MS}
          onSelectBucket={() => {}}
        />
      </I18nProvider>,
    );

    const bars = getAllByRole('button');
    // Hovering the leftmost bar places the tooltip to its right (`left` set, `right` unset).
    fireEvent.mouseEnter(bars[0]);
    const leftTip = getByRole('status');
    expect(leftTip.style.left).toMatch(/px$/);
    expect(leftTip.style.right).toBe('');

    // Hovering the rightmost bar flips the tooltip to its left (`right` set, `left` unset).
    fireEvent.mouseEnter(bars[5]);
    const rightTip = getByRole('status');
    expect(rightTip.style.right).toMatch(/px$/);
    expect(rightTip.style.left).toBe('');
  });

  it('keeps tiny non-zero slices visible with a 2px floor while conserving total bar height', () => {
    const start = Date.UTC(2026, 11, 22, 6, 0, 0);
    const buckets: UsageBucketRow[] = [
      {
        bucketStartMs: start,
        requests: 100,
        inputTokens: 999_900,
        outputTokens: 100,
        cachedTokens: 0,
        latencyMsSum: 1000,
        degraded: 0,
        breakdown: [
          { id: 'big', name: 'Big Model', requests: 99, inputTokens: 999_800, outputTokens: 0, cachedTokens: 0 },
          { id: 'tiny', name: 'Tiny Model', requests: 1, inputTokens: 100, outputTokens: 100, cachedTokens: 0 },
        ],
      },
    ];
    const series: UsageSeriesItem[] = [
      { id: 'big', name: 'Big Model', requests: 99, inputTokens: 999_800, outputTokens: 0, cachedTokens: 0 },
      { id: 'tiny', name: 'Tiny Model', requests: 1, inputTokens: 100, outputTokens: 100, cachedTokens: 0 },
    ];

    const { container } = render(
      <I18nProvider>
        <UsageStackedBarChart buckets={buckets} series={series} bucketMs={HOUR_MS} height={200} />
      </I18nProvider>,
    );

    const segs = Array.from(container.querySelectorAll<SVGRectElement>('rect.usage-bar-seg'));
    expect(segs.length).toBe(2);
    const heights = segs.map((el) => Number(el.getAttribute('height')));
    expect(Math.min(...heights)).toBeGreaterThanOrEqual(2);
    // Total bar height stays faithful to plot height (200 - 10 - 26 = 164px).
    expect(heights[0] + heights[1]).toBe(164);
  });
});

describe('ActivityHeatmap', () => {
  it('renders summary stats and triggers onSelectDay when a day cell is clicked', () => {
    const startMs = Date.UTC(2026, 11, 21, 0, 0, 0);
    const heatmap: UsageHeatmapResponse = {
      status: 'ok',
      spanDays: 2,
      tzOffsetMin: 0,
      startDate: '2026-12-21',
      endDate: '2026-12-22',
      totalTokens: 232_870_000,
      totalInputTokens: 200_000_000,
      totalOutputTokens: 32_870_000,
      totalCachedTokens: 180_000_000,
      totalRequests: 420,
      dailyPeakTokens: 232_870_000,
      dailyPeakDate: '2026-12-22',
      activeDays: 1,
      days: [
        {
          date: '2026-12-21',
          startMs,
          endMs: startMs + 86_400_000,
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
          costUsd: 0,
        },
        {
          date: '2026-12-22',
          startMs: startMs + 86_400_000,
          endMs: startMs + 2 * 86_400_000,
          requests: 420,
          inputTokens: 200_000_000,
          outputTokens: 32_870_000,
          cachedTokens: 180_000_000,
          totalTokens: 232_870_000,
          costUsd: 12.5,
        },
      ],
    };
    const onSelectDay = vi.fn();

    const { getAllByText, getByLabelText } = render(
      <I18nProvider>
        <ActivityHeatmap heatmap={heatmap} selectedDate="2026-12-22" onSelectDay={onSelectDay} />
      </I18nProvider>,
    );

    expect(getAllByText('12/21–12/22').length).toBeGreaterThanOrEqual(1);

    const activeCell = getByLabelText(/^2026-12-22: 232,870,000/);
    expect(activeCell.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(activeCell);
    expect(onSelectDay).toHaveBeenCalledWith(heatmap.days[1]);
  });
});

describe('DimensionMatrixHeatmap', () => {
  it('renders dimension rows and invokes onSelectCell / onSelectItem', () => {
    const start = Date.UTC(2026, 11, 22, 6, 0, 0);
    const buckets: UsageBucketRow[] = [
      {
        bucketStartMs: start,
        requests: 4,
        inputTokens: 100_000,
        outputTokens: 20_000,
        cachedTokens: 80_000,
        latencyMsSum: 400,
        degraded: 0,
        breakdown: [
          { id: 'anthropic', name: 'anthropic', requests: 3, inputTokens: 80_000, outputTokens: 15_000, cachedTokens: 60_000 },
          { id: 'openai', name: 'openai', requests: 1, inputTokens: 20_000, outputTokens: 5_000, cachedTokens: 20_000 },
        ],
      },
    ];
    const series: UsageSeriesItem[] = [
      { id: 'anthropic', name: 'anthropic', requests: 3, inputTokens: 80_000, outputTokens: 15_000, cachedTokens: 60_000 },
      { id: 'openai', name: 'openai', requests: 1, inputTokens: 20_000, outputTokens: 5_000, cachedTokens: 20_000 },
    ];
    const onSelectCell = vi.fn();
    const onSelectItem = vi.fn();

    const { getByText, getAllByRole } = render(
      <I18nProvider>
        <DimensionMatrixHeatmap
          buckets={buckets}
          series={series}
          bucketMs={HOUR_MS}
          onSelectCell={onSelectCell}
          onSelectItem={onSelectItem}
        />
      </I18nProvider>,
    );

    fireEvent.click(getByText('anthropic'));
    expect(onSelectItem).toHaveBeenCalledWith('anthropic');

    const cells = getAllByRole('button');
    expect(cells.length).toBe(2);
    fireEvent.click(cells[0]);
    expect(onSelectCell).toHaveBeenCalledWith(buckets[0], 'anthropic');
  });
});
