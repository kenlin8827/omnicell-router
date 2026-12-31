import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Eye, Trash2 } from 'lucide-react';
import { SessionActionMenu, type SessionActionMenuItem } from './SessionActionMenu';

const items = (onSelect = vi.fn()): SessionActionMenuItem[] => [
  { key: 'detail', label: 'Detail', icon: Eye, onSelect },
  { key: 'delete', label: 'Delete', icon: Trash2, danger: true, onSelect: vi.fn() },
];

describe('SessionActionMenu', () => {
  afterEach(cleanup);

  it('focuses the first item, cycles with arrow keys and dismisses on Escape', () => {
    const onClose = vi.fn();
    render(<SessionActionMenu x={10} y={20} label="Session actions" items={items()} onClose={onClose} />);
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    const buttons = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(buttons[1]);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('runs the item handler when a menuitem is clicked', () => {
    const onSelect = vi.fn();
    render(<SessionActionMenu x={10} y={20} label="Session actions" items={items(onSelect)} onClose={() => {}} />);
    fireEvent.click(document.querySelectorAll('[role="menuitem"]')[0]!);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('dismisses on an outside press but not on a press inside the menu', () => {
    const onClose = vi.fn();
    render(<SessionActionMenu x={10} y={20} label="Session actions" items={items()} onClose={onClose} />);
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    fireEvent.mouseDown(menu);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
