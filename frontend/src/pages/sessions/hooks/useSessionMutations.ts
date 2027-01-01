import { useCallback } from 'react';
import { api, type SessionRecord } from '../../../lib/api';
import { useI18n } from '../../../i18n/I18nContext';
import { useToast } from '../../../components/ToastProvider';
import { useConfirm } from '../../../components/ConfirmProvider';

export interface SessionMutationsOptions {
  /** Reload the current page after an in-place change (delete one). */
  onChanged: () => void;
  /** Return to page 1 and reload (clear all). */
  onCleared: () => void;
}

export interface SessionMutations {
  clearAll: () => Promise<void>;
  /** Only the id is used — the rail's context menu deletes without fetching the
   *  full row. */
  deleteOne: (s: Pick<SessionRecord, 'id'>) => Promise<void>;
  deleteSelected: (ids: string[]) => Promise<string[]>;
}

/**
 * Destructive actions of the sessions page: confirmation dialog, API call,
 * toast feedback, and the list refresh contract. The page only wires the
 * callbacks, so no confirm/toast plumbing lives in the page component.
 */
export function useSessionMutations({ onChanged, onCleared }: SessionMutationsOptions): SessionMutations {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();

  /** Clear ALL sessions (live routing state + every trace, incl. durable store). */
  const clearAll = useCallback(async () => {
    const ok = await confirmDialog({
      title: t('sessions.clearConfirmTitle'),
      description: t('sessions.clearConfirmDesc'),
      danger: true,
      confirmLabel: t('sessions.clearAll'),
    });
    if (!ok) return;
    try {
      const res = await api.clearSessions();
      if (res.status === 'ok') {
        toast.success(
          t('sessions.clearDone', { sessions: res.sessionsCleared ?? 0, traces: res.tracesCleared ?? 0 }),
        );
        onCleared();
      } else {
        toast.error(res.message || t('common.failed'));
      }
    } catch (err: any) {
      toast.error(err.message || t('common.failed'));
    }
  }, [confirmDialog, t, toast, onCleared]);

  /** Delete ONE session (live state + traces, incl. reconstructed history). */
  const deleteOne = useCallback(
    async (s: Pick<SessionRecord, 'id'>) => {
      try {
        const plan = await api.sessionDeletionPlan(s.id);
        if (plan.conflict) return toast.error(t('sessions.deleteConflict'));
        const ok = await confirmDialog({
          title: t('sessions.deleteConfirmTitle'),
          description: t('sessions.deleteConfirmDesc', { id: plan.ids.map(id => JSON.stringify(id)).join(', ') }),
          danger: true,
          confirmLabel: t('common.delete'),
        });
        if (!ok) return;
        const res = await api.deleteSession(s.id, plan.revision);
        if (res.status === 'conflict') return toast.error(t('sessions.deleteConflict'));
        if (res.status === 'ok') {
          toast.success(t('sessions.deleteDone'));
          onChanged();
        } else {
          toast.error(res.message || t('common.failed'));
        }
      } catch (err: any) {
        toast.error(err.message || t('common.failed'));
      }
    },
    [confirmDialog, t, toast, onChanged],
  );

  const deleteSelected = useCallback(async (ids: string[]): Promise<string[]> => {
    const removed = new Set<string>();
    try {
      const plans: Array<{ id: string; ids: string[]; revision: string; conflict: boolean }> = [];
      for (const id of ids) {
        const plan = { id, ...await api.sessionDeletionPlan(id) };
        if (plan.conflict) {
          toast.error(t('sessions.deleteConflict'));
          return [];
        }
        plans.push(plan);
      }
      // A selected ancestor already includes its selected descendants.
      const roots = plans.filter(plan => !plans.some(other => other.id !== plan.id && other.ids.includes(plan.id)));
      const allIds = new Set(roots.flatMap(plan => plan.ids));
      const ok = await confirmDialog({
        title: t('sessions.deleteSelectedTitle'),
        description: t('sessions.deleteSelectedConfirm', { selected: ids.length, additional: [...allIds].filter(id => !ids.includes(id)).length, total: allIds.size }),
        danger: true,
        confirmLabel: t('sessions.deleteSelected'),
      });
      if (!ok) return [];
      for (const plan of roots) {
        const result = await api.deleteSession(plan.id, plan.revision);
        if (result.status !== 'ok') {
          // A partial delete reports once, through the partial toast below.
          if (removed.size === 0) {
            toast.error(result.status === 'conflict' ? t('sessions.deleteConflict') : result.message || t('common.failed'));
          }
          break;
        }
        for (const id of plan.ids) removed.add(id);
      }
      if (removed.size === allIds.size) toast.success(t('sessions.deleteSelectedDone', { count: removed.size }));
      else if (removed.size) toast.error(t('sessions.deleteSelectedPartial', { count: removed.size }));
    } catch (err: any) {
      if (removed.size) toast.error(t('sessions.deleteSelectedPartial', { count: removed.size }));
      else toast.error(err.message || t('common.failed'));
    } finally {
      if (removed.size) onChanged();
    }
    return [...removed];
  }, [confirmDialog, t, toast, onChanged]);

  return { clearAll, deleteOne, deleteSelected };
}
