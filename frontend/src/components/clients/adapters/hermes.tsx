import React from 'react';
import { useI18n } from '../../../i18n/I18nContext';
import { FONT_MONO } from '../../../lib/fonts';
import { SLOT_TH, SLOT_TD } from '../helpers';
import { registerClientUiAdapter } from './registry';
import type { ClientSlotsSectionProps } from './types';

/** Hermes' agent matrix: one row per agent profile plus the delegation knob.
 *  Same picker control as the generic slot grid, laid out as a table. */
const HermesSlotsTable: React.FC<ClientSlotsSectionProps> = ({
  slots,
  slotLabel,
  renderSlotPicker,
}) => {
  const { t } = useI18n();
  return (
    <div style={{ gridColumn: '1 / -1' }}>
      <table style={{ width: '100%', maxWidth: 640, borderCollapse: 'collapse', tableLayout: 'fixed' }}>
        <colgroup>
          <col style={{ width: 160 }} />
          <col style={{ width: 200 }} />
          <col />
        </colgroup>
        <thead>
          <tr>
            <th style={SLOT_TH}>{t('clients.slotColAgent')}</th>
            <th style={SLOT_TH}>{t('clients.slotColModel')}</th>
            <th style={SLOT_TH}>{t('clients.slotColDesc')}</th>
          </tr>
        </thead>
        <tbody>
          {slots.map((s) => (
            <tr key={s.key}>
              <td style={SLOT_TD}>
                <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={slotLabel(s)}>
                  {slotLabel(s)}
                </div>
                {/* Identity line: the directory name is the payload key
                   *  (`agent.<dir>` — what setup writes), shown under the
                   *  display name and omitted when it merely repeats it. */}
                {s.key.startsWith('agent.') &&
                  s.key.slice('agent.'.length).toLowerCase() !== slotLabel(s).toLowerCase() && (
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontFamily: FONT_MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 2 }}>
                      {s.key.slice('agent.'.length)}
                    </div>
                  )}
              </td>
              <td style={SLOT_TD}>{renderSlotPicker(s)}</td>
              <td style={{ ...SLOT_TD, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                {s.key === 'delegation' ? t('clients.slotDelegationTip') : s.description}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

registerClientUiAdapter({
  id: 'hermes',
  supportsModelList: true,
  slotsHeader: { titleKey: 'clients.agentMatrixTitle', tipKey: 'clients.agentMatrixTip' },
  // hermes' main slot IS its default agent — the agent matrix reads
  // agent-first, so the row is labeled as an agent, not a model tier.
  slotLabel: (slot, t) => (slot.key === 'main' ? t('clients.slotDefaultAgent') : undefined),
  SlotsSection: HermesSlotsTable,
});
