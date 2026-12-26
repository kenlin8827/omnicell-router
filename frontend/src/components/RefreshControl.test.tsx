import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { RefreshControl } from './RefreshControl';

describe('RefreshControl', () => {
  it('renders the toggle and the refresh action as one framed compound control', () => {
    const onAuto = vi.fn();
    const onRefresh = vi.fn();
    render(
      <RefreshControl
        autoRefresh
        onAutoRefreshChange={onAuto}
        autoLabel="Auto-refresh"
        autoHint="every 3s"
        refreshLabel="Refresh"
        onRefresh={onRefresh}
      />,
    );
    const frame = screen.getByRole('switch').closest('.refresh-control');
    expect(frame).toBeTruthy();
    expect(frame!.className).toContain('refresh-control--sm');
    expect(frame!.querySelector('.btn.btn-sm.refresh-control-action')).toBeTruthy();
    fireEvent.click(screen.getByRole('switch'));
    expect(onAuto).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('disables the refresh action and spins while loading', () => {
    render(
      <RefreshControl
        size="md"
        autoRefresh={false}
        onAutoRefreshChange={() => undefined}
        autoLabel="Auto-refresh"
        refreshLabel="Refresh"
        onRefresh={() => undefined}
        loading
      />,
    );
    const button = screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.querySelector('svg')!.getAttribute('class')).toContain('is-spinning');
    expect(button.closest('.refresh-control')!.className).toContain('refresh-control--md');
  });
});
