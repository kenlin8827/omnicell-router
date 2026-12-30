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

  return { clearAll, deleteOne };
}
