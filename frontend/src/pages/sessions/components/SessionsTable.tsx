import React from 'react';
import { useI18n } from '../../../i18n/I18nContext';
import { ScrollTable } from '../../../components/ScrollTable';
import { COL_W, colMinWidth } from '../constants';
import { pickRowActions, type SessionListProps } from '../types';
import { SessionRow } from './SessionRow';

/**
 * Table view of the sessions list: column definitions + row loop. All row
 * behaviour is passed through a single `SessionListProps` contract shared
 * with `SessionCardList`, so the page wires both views with one object.
 */
export const SessionsTable: React.FC<SessionListProps> = (props) => {
  const {
    rows,
    collapsedBranches,
    onToggleBranch,
    captureOn,
    empty,
    highlightSessionId,
    selectedSessionId,
    onSelectSession,
  } = props;
  const { t } = useI18n();
  const actions = pickRowActions(props);

  return (
    <ScrollTable
      fill
      columns={[
        { key: 'session', label: t('sessions.thSessionId'), width: COL_W.session },
        { key: 'apps', label: t('sessions.thApps'), width: COL_W.apps, align: 'center' },
        { key: 'model', label: t('sessions.thCurrent'), width: COL_W.model, align: 'center' },
        { key: 'switches', label: t('sessions.thSwitches'), width: COL_W.switches, align: 'center' },
        {
          key: 'turns',
          label: <span title={t('sessions.thTurnsTip')}>{t('sessions.thTurns')}</span>,
          width: COL_W.turns,
          align: 'center',
        },
        { key: 'requests', label: t('sessions.thRequests'), width: COL_W.requests, align: 'center' },
        { key: 'tokens', label: t('sessions.thTokens'), width: COL_W.tokens },
        {
          key: 'speed',
          label: <span title={t('sessions.thSpeedTip')}>{t('sessions.thSpeed')}</span>,
          width: COL_W.speed,
        },
        { key: 'cost', label: t('sessions.thCost'), width: COL_W.cost, align: 'center' },
        { key: 'active', label: t('sessions.thActive'), width: COL_W.active, align: 'center' },
        {
          key: 'actions',
          label: t('sessions.thActions'),
          width: COL_W.actions,
          align: 'center',
          sticky: 'right',
        },
      ]}
      minWidth={colMinWidth}
      headCellStyle={{ padding: '10px 12px' }}
      empty={empty}
    >
      {rows.map((row) => (
        <SessionRow
          key={row.session.id}
          row={row}
          collapsedBranches={collapsedBranches}
          onToggleBranch={onToggleBranch}
          captureOn={captureOn}
          actions={actions}
          highlight={highlightSessionId === row.session.id}
          selected={selectedSessionId === row.session.id}
          onSelect={() => onSelectSession(row.session.id)}
        />
      ))}
    </ScrollTable>
  );
};
