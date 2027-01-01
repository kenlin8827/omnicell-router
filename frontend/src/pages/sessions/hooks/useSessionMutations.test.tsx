import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../../lib/api';

const { plan, remove, confirm, success, error } = vi.hoisted(() => ({
  plan: vi.fn(), remove: vi.fn(), confirm: vi.fn(), success: vi.fn(), error: vi.fn(),
}));
vi.mock('../../../lib/api', () => ({ api: { sessionDeletionPlan: plan, deleteSession: remove } }));
vi.mock('../../../i18n/I18nContext', () => ({ useI18n: () => ({ t: (key: string, args?: { id?: string }) => `${key} ${args?.id ?? JSON.stringify(args ?? {})}` }) }));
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

  it('deduplicates selected descendants and deletes each confirmed branch once', async () => {
    plan.mockImplementation(async (id: string) => id === 'root'
      ? { ids: ['root', 'child', 'grandchild'], revision: 'root-rev', conflict: false }
      : { ids: ['child', 'grandchild'], revision: 'child-rev', conflict: false });
    confirm.mockResolvedValue(true);
    remove.mockResolvedValue({ status: 'ok' });
    const onChanged = vi.fn();
    const { result } = renderHook(() => useSessionMutations({ onChanged, onCleared: vi.fn() }));
    let deleted: string[] = [];
    await act(async () => { deleted = await result.current.deleteSelected(['root', 'child']); });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]![0].description).toContain('"selected":2,"additional":1,"total":3');
    expect(remove).toHaveBeenCalledWith('root', 'root-rev');
    expect(deleted).toEqual(['root', 'child', 'grandchild']);
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('keeps unfinished branches selected when a later deletion conflicts', async () => {
    plan.mockImplementation(async (id: string) => ({ ids: [id], revision: `${id}-rev`, conflict: false }));
    confirm.mockResolvedValue(true);
    remove.mockResolvedValueOnce({ status: 'ok' }).mockResolvedValueOnce({ status: 'conflict' });
    const onChanged = vi.fn();
    const { result } = renderHook(() => useSessionMutations({ onChanged, onCleared: vi.fn() }));
    let deleted: string[] = [];
    await act(async () => { deleted = await result.current.deleteSelected(['one', 'two']); });
    expect(deleted).toEqual(['one']);
    // One toast for the partial result: the failure is reported by the partial
    // message, not by an error toast plus a partial toast.
    expect(error).toHaveBeenCalledOnce();
    expect(error.mock.calls[0]![0]).toContain('sessions.deleteSelectedPartial');
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('does not delete any branch if a plan is ambiguous or confirmation is cancelled', async () => {
    plan.mockResolvedValueOnce({ ids: ['one'], revision: 'r', conflict: true })
      .mockResolvedValueOnce({ ids: ['one'], revision: 'r', conflict: false });
    confirm.mockResolvedValue(false);
    const { result } = renderHook(() => useSessionMutations({ onChanged: vi.fn(), onCleared: vi.fn() }));
    await act(() => result.current.deleteSelected(['one']));
    expect(confirm).not.toHaveBeenCalled();
    await act(() => result.current.deleteSelected(['one']));
    expect(remove).not.toHaveBeenCalled();
  });
});
