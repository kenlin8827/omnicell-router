import { expect, test } from 'vitest';
import { resourceUsage } from './resource-usage';

test('occupancy thresholds are shared and exact at 75 and 90 percent', () => {
  expect(resourceUsage(0).color).toBe('var(--accent-emerald)');
  expect(resourceUsage(.7499).color).toBe('var(--accent-emerald)');
  expect(resourceUsage(.75).color).toBe('var(--accent-amber)');
  expect(resourceUsage(.8999).color).toBe('var(--accent-amber)');
  expect(resourceUsage(.9).color).toBe('var(--accent-rose)');
  expect(resourceUsage(1.5).percent).toBe(100);
});
test('missing and invalid readings remain neutral', () => {
  for (const value of [null, NaN, Infinity, -1]) expect(resourceUsage(value)).toEqual({ percent: null, color: 'var(--text-dim)' });
});
