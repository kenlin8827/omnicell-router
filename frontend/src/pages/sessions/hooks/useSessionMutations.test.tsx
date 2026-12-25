import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../../lib/api';

const { plan, remove, confirm, success, error } = vi.hoisted(() => ({
  plan: vi.fn(), remove: vi.fn(), confirm: vi.fn(), success: vi.fn(), error: vi.fn(),
}));
vi.mock('../../../lib/api', () => ({ api: { sessionDeletionPlan: plan, deleteSession: remove } }));
vi.mock('../../../i18n/I18nContext', () => ({ useI18n: () => ({ t: (key: string, args?: { id?: string }) => `${key} ${args?.id ?? ''}` }) }));
vi.mock('../../../components/ToastProvider', () => ({ useToast: () => ({ success, error }) }));
vi.mock('../../../components/ConfirmProvider', () => ({ useConfirm: () => confirm }));

import { useSessionMutations } from './useSessionMutations';

describe('session deletion confirmation', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('confirms the complete plan and submits exactly its revision', async () => {
    plan.mockResolvedValue({ ids: ['root', 'child"quoted'], revision: 'rev-1', conflict: false });
    confirm.mockResolvedValue(true);
    remove.mockResolvedValue({ status: 'ok' });
    const onChanged = vi.fn();
    const { result } = renderHook(() => useSessionMutations({ onChanged, onCleared: vi.fn() }));
    await act(() => result.current.deleteOne({ id: 'root' } as SessionRecord));
    expect(confirm.mock.calls[0]![0].description).toContain('"root", "child\\"quoted"');
    expect(remove).toHaveBeenCalledWith('root', 'rev-1');
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('does not confirm or delete an ambiguous plan, and reports changed plans', async () => {
    plan.mockResolvedValueOnce({ ids: ['root'], revision: 'one', conflict: true })
      .mockResolvedValueOnce({ ids: ['root'], revision: 'two', conflict: false });
    confirm.mockResolvedValue(true);
    remove.mockResolvedValue({ status: 'conflict' });
    const onChanged = vi.fn();
    const { result } = renderHook(() => useSessionMutations({ onChanged, onCleared: vi.fn() }));
    await act(() => result.current.deleteOne({ id: 'root' } as SessionRecord));
    expect(confirm).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    await act(() => result.current.deleteOne({ id: 'root' } as SessionRecord));
    expect(remove).toHaveBeenCalledWith('root', 'two');
    expect(error).toHaveBeenCalledTimes(2);
    expect(onChanged).not.toHaveBeenCalled();
  });
});
