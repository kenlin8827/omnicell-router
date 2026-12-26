import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ScrollText, Server, Sliders, type LucideIcon } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { ICON_SIZE } from '../../lib/icon-size';

/**
 * The inbound-proxy family strip: settings, traffic log and host summary are
 * VIEWS of one subject, so the proxy group lists the family once and this
 * strip moves between the deep-linkable sub-routes.
 */

export type IngressTab = 'settings' | 'log' | 'hosts';

interface IngressFamilyTab {
  tab: IngressTab;
  to: string;
  labelKey: string;
  icon: LucideIcon;
}

const TABS: IngressFamilyTab[] = [
  { tab: 'settings', to: '/proxy/ingress', labelKey: 'nav.proxySettings', icon: Sliders },
  { tab: 'log', to: '/proxy/ingress/log', labelKey: 'nav.proxyLog', icon: ScrollText },
  { tab: 'hosts', to: '/proxy/ingress/hosts', labelKey: 'nav.proxyHosts', icon: Server },
];

export const IngressFamilyNav: React.FC<{ tab: IngressTab }> = ({ tab }) => {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const settingsActive = pathname === '/proxy/ingress' || pathname === '/proxy/ingress/settings';
  return (
    <nav
      aria-label={t('nav.proxyAccess')}
      style={{
        display: 'flex',
        alignItems: 'stretch',
        gap: 4,
        margin: '0 0 12px',
        borderBottom: '1px solid var(--divider)',
        flexShrink: 0,
        minHeight: 44,
        overflowX: 'auto',
        overflowY: 'hidden',
      }}
    >
      {TABS.map((item) => {
        const active =
          item.tab === 'settings' ? settingsActive : pathname === item.to || pathname.startsWith(`${item.to}/`);
        const Icon = item.icon;
        return (
          <Link
            key={item.to}
            to={item.to}
            aria-current={active ? 'page' : undefined}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '11px 18px',
              borderBottom: active ? '2px solid var(--accent)' : '2px solid transparent',
              marginBottom: -1,
              color: active ? 'var(--text-main)' : 'var(--text-dim)',
              fontWeight: active ? 'var(--font-semibold)' : 'var(--font-regular)',
              fontSize: 'var(--text-md)',
              textDecoration: 'none',
              whiteSpace: 'nowrap',
            }}
          >
            <Icon size={ICON_SIZE['sm']} aria-hidden />
            {t(item.labelKey)}
          </Link>
        );
      })}
    </nav>
  );
};
