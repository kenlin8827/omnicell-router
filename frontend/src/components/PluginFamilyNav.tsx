import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Download, Puzzle, RefreshCw, ScrollText, type LucideIcon } from 'lucide-react';

import { useI18n } from '../i18n/I18nContext';
import { opencodeApi } from '../lib/api';
import { useSwr } from '../lib/swr-store';
import { ICON_SIZE } from '../lib/icon-size';

/**
 * The plugin FAMILY's tab strip (ADR-0037).
 *
 * `/plugins/installed`, `/plugins/market`, `/plugins/updates` and
 * `/plugins/activity` are VIEWS of one subject, not peer subjects:
 *
 *  - `installed` changes THIS machine's state (upload, enable, uninstall, settings);
 *  - `market`    reads remote repositories the registry names (and installs);
 *  - `updates`   compares the two and upgrades;
 *  - `activity`  reads job-level day JSONL each package wrote (check-in, …).
 *
 * So the nav lists the family ONCE and this strip moves between the views —
 * peer nav entries for one noun was the noise, and a `?tab=` VIEW state
 * would have cost each view its own bookmark (`/plugins/installed?plugin=…` is a
 * real deep-link target from the Client Hub).
 *
 * Links, not buttons: every tab is a location, so middle-click and Back behave
 * the way the rest of the console does.
 */

interface PluginFamilyTab {
  to: string;
  labelKey: string;
  icon: LucideIcon;
  /** The badge source: the market shows how much is installed, updates shows
   *  how much is pending. Counts are read once per mount and kept off the tab
   *  itself when unavailable (never a permanent "0"). */
  badge?: 'pending';
}

const TABS: PluginFamilyTab[] = [
  { to: '/plugins/installed', labelKey: 'pluginFamily.installed', icon: Puzzle },
  { to: '/plugins/market', labelKey: 'pluginFamily.market', icon: Download },
  { to: '/plugins/updates', labelKey: 'pluginFamily.updates', icon: RefreshCw, badge: 'pending' },
  { to: '/plugins/activity', labelKey: 'pluginFamily.activity', icon: ScrollText },
];

/** True when `pathname` is one of the family's views (or the retired flat
 *  `/plugins`, which redirects into one). */
export function isPluginFamilyPath(pathname: string): boolean {
  return pathname === '/plugins' || TABS.some((tab) => pathname === tab.to || pathname.startsWith(`${tab.to}/`));
}

export const PluginFamilyNav: React.FC<{ pendingUpdates: number }> = ({ pendingUpdates }) => {
  const { t } = useI18n();
  const { pathname } = useLocation();
  return (
    <nav
      aria-label={t('pluginFamily.label')}
      style={{
        display: 'flex',
        alignItems: 'stretch',
        gap: 4,
        margin: '0 0 12px',
        borderBottom: '1px solid var(--divider)',
        // A tab strip must never be compressed or clipped by a flex parent: it is
        // the family's only navigation, and `overflowX: auto` alone let a scroll
        // container shrink it to zero height when the parent laid out in column.
        flexShrink: 0,
        minHeight: 44,
        overflowX: 'auto',
        overflowY: 'hidden',
      }}
    >
      {TABS.map((tab) => {
        const active = pathname === tab.to || pathname.startsWith(`${tab.to}/`);
        const Icon = tab.icon;
        const count = tab.badge === 'pending' ? pendingUpdates : 0;
        return (
          <Link
            key={tab.to}
            to={tab.to}
            aria-current={active ? 'page' : undefined}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '11px 18px',
              // The active tab is marked by the underline sitting ON the strip's
              // own border — one seam, not a boxed pill that would read as a
              // button beside two plain labels.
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
            {t(tab.labelKey)}
            {count > 0 ? <span className="badge badge-info">{count}</span> : null}
          </Link>
        );
      })}
    </nav>
  );
};

/**
 * Read the pending-update count for the family strip.
 *
 * Shares the `plugin-updates` store key with the sidebar badge and the updates
 * page, so a console showing all three still runs the comparison ONCE. The empty
 * answer is silent by construction: a failed read surfaces as `error` in the
 * store and this function reports 0, because a family strip must never grow an
 * error state for a display-only count.
 */
export function usePendingPluginUpdates(): number {
  const feed = useSwr('plugin-updates', (signal) => opencodeApi.getPluginUpdates({ signal }), {
    staleTime: 0,
    revalidateOnFocus: 'throttled',
  });
  return feed.data?.updates?.length ?? 0;
}
