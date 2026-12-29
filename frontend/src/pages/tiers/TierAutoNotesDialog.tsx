import React, { useEffect, useRef } from 'react';
import { Dialog } from '../../components/Dialog';
import { useI18n } from '../../i18n/I18nContext';
import { TierModelMark } from './TierModelMark';
import { ProviderChip } from '../../components/ProviderChip';
import { modelRefParts } from '../../lib/model-options';

export type AutoNotesFocus = 'rules' | 'excluded';

export type AutoExcludedRow = {
  id: string;
  reason: string;
};

const RULE_KEYS = [
  'tierPolicy.autoReadOnlyHint',
  'tierPolicy.autoRuleLite',
  'tierPolicy.autoRulePlus',
  'tierPolicy.autoRulePro',
  'tierPolicy.autoRuleUltra',
  'tierPolicy.autoRuleOrder',
  'tierPolicy.autoRefreshCadence',
] as const;

/** One dialog for the auto-policy notes. The page keeps both entries on the
 *  header row; this surface holds the rule text and the not-admitted list. */
export const TierAutoNotesDialog: React.FC<{
  focus: AutoNotesFocus | null;
  excluded: AutoExcludedRow[];
  logoMap: Record<string, string>;
  /** See TierMembershipMatrix.modelNames — full id → catalog name. */
  modelNames?: Record<string, string>;
  onClose: () => void;
}> = ({ focus, excluded, logoMap, modelNames = {}, onClose }) => {
  const { t } = useI18n();
  const excludedRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (focus !== 'excluded') return;
    excludedRef.current?.scrollIntoView({ block: 'nearest' });
  }, [focus]);

  if (!focus) return null;

  return (
    <Dialog
      title={t('tierPolicy.autoRulesTitle')}
      onClose={onClose}
      closeLabel={t('common.close')}
      width={640}
    >
      <div className="tiers-auto-notes">
        <div className="tiers-auto-notes-rules">
          {RULE_KEYS.map((key) => (
            <div key={key}>{t(key)}</div>
          ))}
        </div>
        {excluded.length > 0 && (
          <div className="tiers-auto-excluded" ref={excludedRef}>
            <div className="tiers-auto-excluded-title">
              {t('tierPolicy.autoExcludedTitle', { n: excluded.length })}
            </div>
            <div className="tiers-auto-excluded-list">
              {excluded.map((row) => {
                const dn = modelNames[row.id];
                const parts = modelRefParts(row.id);
                return (
                <div key={row.id} className="tiers-auto-excluded-row" data-tip={dn ? `${row.id}\n${row.reason}` : row.reason}>
                  <TierModelMark id={row.id} name={dn} logoMap={logoMap} size={18} />
                  <span className="tiers-auto-excluded-id">{dn ?? parts.model}</span>
                  {parts.provider && <ProviderChip ns={parts.provider} />}
                  <span className="tiers-auto-excluded-reason">{row.reason}</span>
                </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
};
