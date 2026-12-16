import { render, cleanup } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { ResourceProgress } from './ResourceProgress';
afterEach(cleanup);
test('reported occupied capacity drives the fill even on an idle GPU', () => {
  const { getByRole } = render(<ResourceProgress label="VRAM" value="22.2 GiB / 24.0 GiB" ratio={22.2 / 24} />);
  const bar = getByRole('progressbar');
  expect(Number(bar.getAttribute('aria-valuenow'))).toBeCloseTo(92.5);
  expect((bar.firstElementChild as HTMLElement).style.width).toBe('92.5%');
  expect((bar.firstElementChild as HTMLElement).style.backgroundColor).toBe('var(--accent-rose)');
});
test('unknown, zero, full and over-capacity remain distinct', () => {
  const { getByRole, rerender } = render(<ResourceProgress label="RAM" value="unknown" ratio={null} />);
  expect(getByRole('progressbar').hasAttribute('aria-valuenow')).toBe(false);
  expect(getByRole('progressbar').childElementCount).toBe(0);
  for (const [ratio, expected] of [[0, 0], [1, 100], [1.5, 100]]) {
    rerender(<ResourceProgress label="RAM" value="usage" ratio={ratio} />);
    expect(getByRole('progressbar').getAttribute('aria-valuenow')).toBe(String(expected));
  }
});
