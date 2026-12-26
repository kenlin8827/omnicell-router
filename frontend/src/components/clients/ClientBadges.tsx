import React from 'react';
import { Activity, AlertTriangle, ArrowUpRight, Check, Copy, X } from 'lucide-react';
import { InfoTip } from '../InfoTip';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../ToastProvider';
import { FONT_MONO } from '../../lib/fonts';
import { lastActiveParts } from '../../lib/format';
import { copyToClipboard } from '../../lib/clipboard';
import { pluginClientText } from '../../lib/warnings';
import type { ClientArtifact, ClientStatus, PluginClientText } from '../../lib/api';
import { MODEL_CHIP_LIMIT, launchCommandsOf } from './helpers';
import { ICON_SIZE } from '../../lib/icon-size';

export const ClientArtifactRow: React.FC<{ artifact: ClientArtifact }> = ({ artifact }) => (
  <div
    style={{
      display: 'flex',
      alignItems: 'center',
      gap: '6px',
      fontFamily: FONT_MONO,
      fontSize: 'var(--text-xs)',
      color: 'var(--text-muted)',
      wordBreak: 'break-all',
      marginTop: '3px',
    }}
  >
    {artifact.exists ? (
      <Check size={ICON_SIZE['xs']} color="var(--accent-emerald)" style={{ flexShrink: 0 }} />
    ) : (
      <X size={ICON_SIZE['xs']} color="var(--text-dim)" style={{ flexShrink: 0 }} />
    )}
    <span>{artifact.path}</span>
  </div>
);

export const ClientLaunchCommands: React.FC<{ client: ClientStatus }> = ({ client }) => {
  const { t } = useI18n();
  const toast = useToast();
  if (!client.hooked || client.hookKind !== 'launcher') return null;
  const cmds = launchCommandsOf(client);
  if (!cmds) return null;

  const copy = (text: string) =>
    copyToClipboard(text).then((ok) =>
      ok ? toast.success(t('clients.manualCopied')) : toast.error(t('common.failed')),
    );

  const row = (label: string, cmd: string) => (
    <div key={cmd} style={{ display: 'contents' }}>
      <span style={{ color: 'var(--text-dim)', fontSize: 'var(--text-xs)', whiteSpace: 'nowrap' }}>{label}</span>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          minWidth: 0,
          background: 'var(--well-bg)',
          border: '1px solid var(--card-border)',
          borderRadius: '6px',
          padding: '4px 6px 4px 10px',
        }}
      >
        <code
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontFamily: FONT_MONO,
            fontSize: 'var(--text-sm)',
            color: 'var(--text-main)',
          }}
        >
          {cmd}
        </code>
        <button
          type="button"
          className="btn btn-sm"
          style={{ flexShrink: 0 }}
          title={t('clients.manualCopied')}
          onClick={() => void copy(cmd)}
        >
          <Copy size={ICON_SIZE['xs']} />
        </button>
      </div>
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontWeight: 'var(--font-semibold)'}}>
        {t('clients.launchCmdLabel')}
      </div>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'max-content minmax(0, max-content)',
          columnGap: '10px',
          rowGap: '8px',
          alignItems: 'center',
        }}
      >
        {row(t('clients.launchCmdDesktop'), cmds.primary)}
        {cmds.alt ? row(t('clients.launchCmdAlt'), cmds.alt) : null}
      </div>
      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
        {t('clients.launchCmdQuit', { client: client.displayName })}
      </div>
    </div>
  );
};

export const ClientHookBadge: React.FC<{ client: ClientStatus }> = ({ client }) => {
  const { t } = useI18n();
  return client.hooked ? (
    <span className="badge badge-success">
      {t(client.hookKind === 'launcher' ? 'clients.launcherHookedBadge' : 'overview.hooked')}
    </span>
  ) : (
    <span className="badge client-idle">
      {t(client.hookKind === 'launcher' ? 'clients.launcherNotHookedBadge' : 'overview.notHooked')}
    </span>
  );
};

export const ClientVersionBadge: React.FC<{ client: ClientStatus }> = ({ client }) => {
  const { t } = useI18n();
  const v = client.version;
  if (!v) return null;
  if (v.state === 'missing') {
    return (
      <span className="badge client-version" data-tone="missing" title={t('clients.versionMissingTip')}>
        {t('clients.versionMissing')}
      </span>
    );
  }
  if (v.state === 'unknown' || !v.current) {
    return (
      <span className="badge client-version" data-tone="unknown" title={t('clients.versionUnknownTip')}>
        {t('clients.versionUnknown')}
      </span>
    );
  }
  return (
    <span
      className="badge client-version"
      data-warn={v.meetsMin ? 'false' : 'true'}
      title={v.meetsMin ? t('clients.versionOk') : t('clients.versionBelow', { min: v.min || '?' })}
    >
      v{v.current}
    </span>
  );
};

export const ClientUpdateBadge: React.FC<{ client: ClientStatus }> = ({ client }) => {
  const { t } = useI18n();
  const u = client.update;
  if (!u?.available || !u.latest) return null;
  return (
    <a
      className="badge client-update"
      href={u.url}
      target="_blank"
      rel="noreferrer noopener"
      title={t('clients.updateAvailableTip', { latest: u.latest, current: client.version?.current ?? '?' })}
      onClick={(e) => e.stopPropagation()}
    >
      <ArrowUpRight size={ICON_SIZE['xs']} />
      {u.latest}
    </a>
  );
};

export const ClientProductCountBadge: React.FC<{
  client: ClientStatus;
  clientText?: PluginClientText;
}> = ({ client, clientText }) => {
  const { lang } = useI18n();
  if (!client.products) return null;
  const installed = client.products.filter((p) => p.available !== false).length;
  if (installed <= 1) return null;
  const label = pluginClientText(clientText?.family?.product_count, lang, { n: installed });
  return label ? <span className="badge client-idle">{label}</span> : null;
};

export const ClientLastActive: React.FC<{ client: ClientStatus }> = ({ client }) => {
  const { t } = useI18n();
  const at = client.lastActiveAt;
  const parts = at ? lastActiveParts(at) : null;
  if (!at || !parts) return null;
  return (
    <span className="client-stamp" title={`${t('sessions.thActive')} · ${new Date(at).toLocaleString()}`}>
      <Activity size={ICON_SIZE['xs']} />
      {parts.date ? `${parts.date} ${parts.time}` : parts.time}
    </span>
  );
};

export const ClientFollowSyncBadge: React.FC<{ client: ClientStatus }> = ({ client }) => {
  const { t } = useI18n();
  const issue = client.followCatalogIssue;
  const failed = issue?.status === 'failed';
  const pending = !failed && (client.followCatalogPending || issue?.status === 'pending');
  if (!failed && !pending) return null;
  const reason = issue?.reason;
  const detail = failed
    ? reason === 'api_key_unusable'
      ? t('clients.followSyncCardKeyUnusable')
      : t('clients.followSyncCardFailed', { reason: reason || '' })
    : t('clients.followSyncCardPending');
  return (
    <>
      <span className="badge client-sync" data-tone={failed ? 'failed' : 'pending'}>
        <AlertTriangle size={ICON_SIZE['2xs']} />
        {t(failed ? 'clients.followSyncChipFailed' : 'clients.followSyncChipPending')}
      </span>
      <InfoTip variant={failed ? 'danger' : 'warning'} text={detail} />
    </>
  );
};

export const ClientModelChips: React.FC<{
  ids: string[];
  expanded: boolean;
  onToggleExpanded: (next: boolean) => void;
  onRemove?: (id: string) => void;
  trailing?: React.ReactNode;
  cell?: React.CSSProperties;
}> = ({ ids, expanded, onToggleExpanded, onRemove, trailing, cell }) => {
  const { t } = useI18n();
  const truncated = !expanded && ids.length > MODEL_CHIP_LIMIT;
  const shown = truncated ? ids.slice(0, MODEL_CHIP_LIMIT) : ids;
  const chipStyle: React.CSSProperties = {
    padding: '3px 10px',
    borderRadius: '999px',
    border: '1px solid var(--card-border)',
    fontSize: 'var(--text-xs)',
    fontFamily: FONT_MONO,
  };
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', marginBottom: '6px', ...cell }}>
      {shown.map((id) => (
        <span key={id} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', ...chipStyle }}>
          {id}
          {onRemove && (
            <button
              type="button"
              onClick={() => onRemove(id)}
              style={{ display: 'inline-flex', cursor: 'pointer', color: 'var(--text-dim)', background: 'none', border: 'none', padding: 0 }}
            >
              <X size={ICON_SIZE['2xs']} />
            </button>
          )}
        </span>
      ))}
      {truncated && (
        <button
          type="button"
          title={t('clients.modelsShowAll', { n: ids.length })}
          onClick={() => onToggleExpanded(true)}
          style={{ ...chipStyle, display: 'inline-flex', alignItems: 'center', cursor: 'pointer', background: 'var(--chip-bg)', color: 'var(--accent)' }}
        >
          +{ids.length - MODEL_CHIP_LIMIT} {t('clients.modelsMore')}
        </button>
      )}
      {!truncated && ids.length > MODEL_CHIP_LIMIT && (
        <button
          type="button"
          onClick={() => onToggleExpanded(false)}
          style={{ ...chipStyle, display: 'inline-flex', alignItems: 'center', cursor: 'pointer', background: 'transparent', color: 'var(--text-dim)' }}
        >
          {t('clients.modelsCollapse')}
        </button>
      )}
      {trailing}
    </div>
  );
};
