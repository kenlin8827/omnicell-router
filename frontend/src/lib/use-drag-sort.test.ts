import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useDragSort } from './use-drag-sort';

const rect = (top: number, left = 0, width = 200, height = 40): DOMRect =>
  ({
    top,
    left,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

describe('useDragSort', () => {
  it('creates a ghost clone, reorders on target entry and cleans up on pointerup', () => {
    const list = document.createElement('div');
    list.setAttribute('data-drag-list', '');
    const makeItem = (id: string, top: number) => {
      const item = document.createElement('div');
      item.setAttribute('data-drag-item', '');
      item.setAttribute('data-drag-id', id);
      item.getBoundingClientRect = () => rect(top);
      const handle = document.createElement('button');
      item.appendChild(handle);
      list.appendChild(item);
      return { item, handle };
    };
    const a = makeItem('a', 0);
    makeItem('b', 50);
    document.body.appendChild(list);

    const onReorder = vi.fn();
    const { result, unmount } = renderHook(() => useDragSort(onReorder));
    const startEvent = {
      button: 0,
      pointerId: undefined,
      clientX: 10,
      clientY: 10,
      currentTarget: a.handle,
      preventDefault: vi.fn(),
    } as unknown as Parameters<typeof result.current.startDrag>[2];

    act(() => result.current.startDrag('g', 'a', startEvent));
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 10, clientY: 15 }));
    });
    expect(document.querySelector('.drag-ghost')).toBeTruthy();
    expect(a.item.classList.contains('drag-source')).toBe(true);
    expect(document.body.classList.contains('drag-sorting')).toBe(true);

    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 10, clientY: 60 }));
    });
    expect(onReorder).toHaveBeenCalledWith('g', 'a', 'b');

    act(() => {
      window.dispatchEvent(new MouseEvent('pointerup', { clientX: 10, clientY: 60 }));
    });
    expect(document.querySelector('.drag-ghost')).toBeNull();
    expect(a.item.classList.contains('drag-source')).toBe(false);
    expect(document.body.classList.contains('drag-sorting')).toBe(false);

    unmount();
    list.remove();
  });
});
