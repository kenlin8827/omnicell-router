import React from 'react';

import { Drawer } from './Drawer';
import { Prose } from './Prose';
import { useI18n } from '../i18n/I18nContext';
import { pickLocaleText } from '../lib/plugin-config';
import type { PluginChangelogEntry } from '../lib/api';

/**
 * Release history of one plugin, read as a timeline — the ONE drawer shared by
 * the installed list, the marketplace cards and the update monitor. The
 * marketplace and update rows carry the manifest `changelog` of the REMOTE
 * repository (`PluginMarketRow.changelog`), so a package can be inspected
 * before it is installed; the installed list passes its own `PluginView`.
 *
 * Manifest order IS the display order (the author declares newest first). The
 * entry matching `currentVersion` carries the marker; a caller with no
 * installed baseline (an uninstalled marketplace card) omits it — marking the
 * latest release as "current" would claim something this host does not have.
 */
export const PluginChangelogDrawer: React.FC<{
  name: string;
  version: string;
  changelog: PluginChangelogEntry[];
  /** Installed version on this host; omit when the plugin is not installed. */
  currentVersion?: string;
  onClose: () => void;
}> = ({ name, version, changelog, currentVersion, onClose }) => {
  const { t, lang } = useI18n();
  return (
    <Drawer
      title={t('pluginPage.changelogTitle')}
      subtitle={version ? `${name} · v${version}` : name}
      onClose={onClose}
      closeLabel={t('common.close')}
      width="min(600px, 94vw)"
    >
      {/* Timeline styling lives in styles/index.css (`.plugin-changelog`). */}
      <div className="plugin-changelog">
        {changelog.map((entry) => {
          const notes = pickLocaleText(entry.notes, lang) ?? '';
          const current = currentVersion !== undefined && entry.version === currentVersion;
          return (
            <article key={entry.version} className="plugin-changelog-entry" data-current={current}>
              <div className="plugin-changelog-head">
                <span className="plugin-changelog-version">v{entry.version}</span>
                {entry.date ? <span className="plugin-changelog-date">{entry.date}</span> : null}
                {current ? (
                  <span className="badge badge-success plugin-changelog-current">
                    {t('pluginPage.changelogCurrent')}
                  </span>
                ) : null}
              </div>
              <div className="plugin-changelog-notes">
                <Prose text={notes} markdown open hideToggle bg="transparent" border="transparent" />
              </div>
            </article>
          );
        })}
      </div>
    </Drawer>
  );
};
