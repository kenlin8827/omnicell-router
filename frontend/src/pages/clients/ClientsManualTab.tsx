import React from 'react';
import { Link } from 'react-router-dom';
import { Activity, Check, Copy, X } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';
import { copyToClipboard } from '../../lib/clipboard';
import { FONT_MONO } from '../../lib/fonts';
import type { ClientsCore } from './useClientsCore';
import { ICON_SIZE } from '../../lib/icon-size';
import { SecretInput } from '../../components/SecretInput';

/**
 * Manual hookup tab (`/clients/manual`): the guide for any client that speaks
 * the OpenAI or Anthropic wire protocol. Documentation plus a live connectivity
 * probe — no backend adapter, no roster, no setup buttons. The probe draft and
 * last result live in the page controller so a tab round-trip keeps them, like
 * every other form draft on this page.
 */
export const ClientsManualTab: React.FC<{ core: ClientsCore }> = ({ core }) => {
  const { t } = useI18n();
  const toast = useToast();
  const { gwBase, manualKey, setManualKey, manualTest, setManualTest } = core;
  return (
    <div className="client-roster" style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'stretch' }}>
          <div style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: '14px', background: 'var(--bg-elev)', border: '1px solid var(--card-border)', borderRadius: '10px', flexShrink: 0 }}>
            <p style={{ margin: 0, fontSize: 'var(--text-sm)', color: 'var(--text-dim)', lineHeight: 'var(--leading-relaxed)'}}>
              {t('clients.otherIntro')}
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', fontSize: 'var(--text-sm)', color: 'var(--text-muted)', lineHeight: 'var(--leading-relaxed)'}}>
              <div>{t('clients.otherStep1')}</div>
              <div>{t('clients.otherStep2')}</div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '12px' }}>
              {([
                { proto: t('clients.otherProtoOpenai'), base: `${gwBase}/v1`, endpoints: 'POST /v1/chat/completions · /v1/responses · /v1/models', auth: t('clients.otherOpenaiAuth') },
                { proto: t('clients.otherProtoAnthropic'), base: gwBase, endpoints: 'POST /v1/messages', auth: t('clients.otherAnthropicAuth') },
              ] as const).map(x => (
                <div key={x.proto} style={{ background: 'var(--well-bg)', border: '1px solid var(--card-border)', borderRadius: '8px', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{x.proto}</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <code style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-sm)', color: 'var(--text-main)', wordBreak: 'break-all', flex: 1 }}>
                      {x.base}
                    </code>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ flexShrink: 0 }}
                      title={t('clients.manualCopied')}
                      onClick={() => {
                        void copyToClipboard(x.base).then((ok) =>
                          ok ? toast.success(t('clients.manualCopied')) : toast.error(t('common.failed')),
                        );
                      }}
                    >
                      <Copy size={ICON_SIZE['xs']} />
                    </button>
                  </div>
                  <div style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                    {x.endpoints}
                  </div>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{x.auth}</div>
                </div>
              ))}
            </div>

            <div style={{ borderTop: '1px solid var(--divider)', paddingTop: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', lineHeight: 'var(--leading-relaxed)'}}>
                {t('clients.otherStep3')}
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                <SecretInput
                  value={manualKey}
                  onChange={setManualKey}
                  placeholder={t('clients.manualKeyPh')}
                  style={{ flex: '1 1 220px', minWidth: 0 }}
                  inputStyle={{ padding: '6px 10px', borderRadius: '8px', border: '1px solid var(--card-border)', background: 'var(--well-bg)', color: 'var(--text-main)', fontSize: 'var(--text-sm)', fontFamily: FONT_MONO }}
                />
                <button
                  className="btn btn-primary btn-sm"
                  disabled={manualTest?.state === 'running'}
                  onClick={async () => {
                    setManualTest({ state: 'running' });
                    try {
                      const res = await fetch(`${gwBase}/v1/models`, {
                        headers: manualKey
                          ? { Authorization: `Bearer ${manualKey}`, 'x-api-key': manualKey, 'anthropic-version': '2023-06-01' }
                          : {},
                      });
                      if (!res.ok) throw new Error(`HTTP ${res.status}`);
                      const body = await res.json();
                      const n = Array.isArray(body?.data) ? body.data.length : 0;
                      setManualTest({ state: 'ok', detail: String(n) });
                    } catch (err) {
                      setManualTest({ state: 'fail', detail: err instanceof Error ? err.message : String(err) });
                    }
                  }}
                >
                  <Activity size={ICON_SIZE['xs']} />
                  <span>{t('clients.manualTest')}</span>
                </button>
              </div>
              {manualTest?.state === 'ok' && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-sm)', color: 'var(--accent-emerald)' }}>
                  <Check size={ICON_SIZE['sm']} />
                  <span>{t('clients.manualTestOk', { n: manualTest.detail || '0' })}</span>
                </div>
              )}
              {manualTest?.state === 'fail' && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-sm)', color: 'var(--accent-amber)' }}>
                  <X size={ICON_SIZE['sm']} />
                  <span>{t('clients.manualTestFail', { detail: manualTest.detail || '' })}</span>
                </div>
              )}
            </div>

            <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', lineHeight: 'var(--leading-relaxed)'}}>
              {t('clients.otherMore')}{' '}
              <Link to="/api-keys" style={{ color: 'var(--accent)', textDecoration: 'none' }}>
                {t('nav.apiKeys')} →
              </Link>
            </div>
          </div>
      </div>
    </div>
  );
};
