import { useCallback } from 'react';
import { copyToClipboard } from '../../../lib/clipboard';
import { useI18n } from '../../../i18n/I18nContext';
import { useToast } from '../../../components/ToastProvider';

/**
 * Copy-to-clipboard with the sessions page's standard success/failure toasts.
 * `successKey` is the i18n key naming WHAT was copied (session id, prompt,
 * client ref…); failure always reports `sessions.copyFailed`.
 */
export function useCopyFeedback(): (text: string, successKey: string) => Promise<void> {
  const { t } = useI18n();
  const toast = useToast();
  return useCallback(
    async (text: string, successKey: string) => {
      const ok = await copyToClipboard(text);
      if (ok) toast.success(t(successKey));
      else toast.error(t('sessions.copyFailed'));
    },
    [t, toast],
  );
}
