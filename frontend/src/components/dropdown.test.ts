import { afterEach, describe, expect, it } from 'vitest';
import { positionDropdown } from './dropdown';
import { metaCrowdsOption } from './Combobox';

describe('positionDropdown', () => {
  const prev = { w: window.innerWidth, h: window.innerHeight };

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prev.w });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: prev.h });
  });

  it('clamps panel width to the viewport when minWidth would overflow', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    const trigger = {
      getBoundingClientRect: () => ({
        left: 12,
        right: 252,
        top: 40,
        bottom: 72,
        width: 240,
        height: 32,
      }),
    } as HTMLElement;

    const pos = positionDropdown(trigger, 320);
    expect(pos.width).toBe(264); // innerWidth - 16
    expect(pos.left + pos.width).toBeLessThanOrEqual(280 - 8);
    expect(pos.left).toBeGreaterThanOrEqual(8);
  });
});

describe('metaCrowdsOption', () => {
  it('keeps provider meta', () => {
    expect(metaCrowdsOption({ meta: 'codex-cli' })).toBe(false);
  });

  it('drops meta that only repeats the badge', () => {
    expect(metaCrowdsOption({ meta: 'COMBO', badge: 'combo' })).toBe(true);
  });

  it('keeps a distinct owner', () => {
    expect(metaCrowdsOption({ meta: 'omnicell-router' })).toBe(false);
  });
});
