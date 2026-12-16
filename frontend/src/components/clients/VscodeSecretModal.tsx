import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Dialog } from '../Dialog';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../ToastProvider';
import { FONT_MONO } from '../../lib/fonts';
import { copyToClipboard } from '../../lib/clipboard';

interface VscodeSecretModalProps {
  apiKey: string;
  onClose: () => void;
}

/**
 * Post-setup guide for VS Code Custom Endpoint: lets the operator copy the
 * gateway API key and paste it into VS Code's own SecretStorage UI once.
 */
export const VscodeSecretModal: React.FC<VscodeSecretModalProps> = ({ apiKey, onClose }) => {
  const { t } = useI18n();
  const toast = useToast();
  const [copied, setCopied] = useState(false);

  return (
    <Dialog
      title={t('clients.vscodeSecretTitle')}
      subtitle={t('clients.vscodeSecretDesc')}
      closeLabel={t('common.close')}
      onClose={onClose}
      width={520}
      footerRight={(
        <button
          type="button"
          className="btn btn-primary"
          onClick={onClose}
        >
          {t('clients.vscodeSecretDone')}
        </button>
      )}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, fontSize: 'var(--text-sm)', lineHeight: 1.55 }}>
        <div>
          <div style={{ fontWeight: 500, marginBottom: 6 }}>
            1. {t('clients.vscodeSecretStep1')}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <code
              style={{
                flex: 1,
                fontFamily: FONT_MONO,
                fontSize: 'var(--text-xs)',
                padding: '8px 10px',
                borderRadius: 'var(--r-md)',
                background: 'var(--bg-subtle)',
                border: '1px solid var(--border-base)',
                wordBreak: 'break-all',
                userSelect: 'all',
              }}
            >
              {apiKey}
            </code>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 6 }}
              onClick={async () => {
                const ok = await copyToClipboard(apiKey);
                if (ok) {
                  setCopied(true);
                  toast.success(t('clients.vscodeSecretCopied'));
                } else {
                  toast.error(t('common.failed'));
                }
              }}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? t('clients.vscodeSecretCopied') : t('clients.vscodeSecretCopy')}
            </button>
          </div>
        </div>
        <div>
          <div style={{ fontWeight: 500, marginBottom: 4 }}>
            2. {t('clients.vscodeSecretStep2')}
          </div>
          <code
            style={{
              display: 'inline-block',
              fontFamily: FONT_MONO,
              fontSize: 'var(--text-xs)',
              padding: '4px 8px',
              borderRadius: 'var(--r-sm)',
              background: 'var(--bg-subtle)',
              border: '1px solid var(--border-base)',
            }}
          >
            Chat: Manage Language Models
          </code>
        </div>
        <div>
          <span style={{ fontWeight: 500 }}>3. </span>
          {t('clients.vscodeSecretStep3')}
        </div>
        <div
          style={{
            fontSize: 'var(--text-xs)',
            color: 'var(--text-dim)',
            padding: '8px 10px',
            borderRadius: 'var(--r-md)',
            background: 'var(--bg-subtle)',
          }}
        >
          {t('clients.vscodeSecretNote')}
        </div>
      </div>
    </Dialog>
  );
};
