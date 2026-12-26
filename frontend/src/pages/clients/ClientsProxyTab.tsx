import React from 'react';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { ClientsCore } from './useClientsCore';
import { ClientsRoster } from './ClientsRoster';
import { ICON_SIZE } from '../../lib/icon-size';

/**
 * Proxy hookup tab (`/clients/proxy`): ingress-proxy hooks (service env or
 * launcher scripts) whose model surface is owned by a gateway plugin, plus the
 * prerequisite banner that names a dead takeover BEFORE the setup button.
 */
export const ClientsProxyTab: React.FC<{ core: ClientsCore }> = ({ core }) => {
  const { t } = useI18n();
  const { focusedClient, fpEnabled, fpRunning, caTrust, caPath } = core;
  return (
    <>
        {!focusedClient && (fpEnabled === false || fpRunning === false || caTrust?.trusted === false) && (
          <div style={{ padding: '10px 14px', borderRadius: '8px', background: 'color-mix(in srgb, var(--accent-amber) 12%, transparent)', border: '1px solid color-mix(in srgb, var(--accent-amber) 35%, transparent)', color: 'var(--accent-amber)', fontSize: 'var(--text-md)', display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' }}>
            <X size={ICON_SIZE['sm']} />
            <span style={{ flex: 1 }}>
              {t(
                fpEnabled === false
                  ? 'clients.fpPrereqOff'
                  : fpRunning === false
                    ? 'clients.fpPrereqDown'
                    : 'clients.warnCaNotTrusted',
                { path: caPath || '<appData>/ingress-proxy/ca.pem' },
              )}
            </span>
            <Link
              to={fpEnabled === false || fpRunning === false ? '/proxy/ingress' : '/proxy/ingress?view=wizard'}
              style={{ color: 'var(--accent)', textDecoration: 'none', flexShrink: 0 }}
            >
              {t(fpEnabled === false || fpRunning === false ? 'nav.proxyAccess' : 'ingressProxy.helpTitle')} →
            </Link>
          </div>
        )}
      <ClientsRoster core={core} mode="proxy" />
    </>
  );
};
