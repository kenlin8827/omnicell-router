import React from 'react';
import { ChevronDown, ChevronRight, GitBranch } from 'lucide-react';
import type { SessionRecord } from '../../../../lib/api';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { TIER_BADGE, TIER_LABEL } from '../../../../lib/tier-board';
import { SWITCH_BADGE, SWITCH_DOT, SWITCH_LABEL, commonProviderOf, type SwitchEvent } from '../../domain';
import { ProviderNsChip } from '../../components/cells';
import { DecisionModeIcon } from '../../components/SessionChips';
import { ICON_SIZE } from '../../../../lib/icon-size';

/** Model-switch trail card inside the request-detail dialog. */
export const TimelineSwitchTrail: React.FC<{
  session: SessionRecord;
  events: SwitchEvent[];
  open: boolean;
  onToggle: () => void;
}> = ({ session, events, open, onToggle }) => {
  const { t } = useI18n();
  // When every event shares one provider prefix, print that prefix once as a
  // header chip and show bare model ids in the rows. Only pays off across
  // MULTIPLE events — a single-row trail renders the full ref inline instead of
  // a dangling "ns/" fragment.
  const providerNs = events.length > 1 ? commonProviderOf(events.flatMap((ev) => [ev.from, ev.to])) : null;
  const shortModel = (ns: string | null, m: string): string =>
    ns && m.startsWith(`${ns}/`) ? m.slice(ns.length + 1) : m;
  return (
    <div
      style={{
        border: '1px solid var(--divider)',
        borderRadius: 8,
        background: 'color-mix(in srgb, var(--card-bg), var(--bg))',
        overflow: 'hidden',
        // Content-height like the summary card — see the flex note there.
        flex: '0 0 auto',
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          width: '100%',
          padding: '9px 12px',
          background: 'none',
          border: 'none',
          cursor: 'pointer',
          color: 'var(--text-dim)',
          fontSize: 'var(--text-2xs)',
          fontWeight: 'var(--font-medium)',
          textTransform: 'uppercase',
          letterSpacing: 'var(--tracking-label)',
          textAlign: 'left',
        }}
      >
        {open ? <ChevronDown size={ICON_SIZE['xs']} /> : <ChevronRight size={ICON_SIZE['xs']} />}
        <span>{t('sessions.switchTitle')}</span>
        <DecisionModeIcon mode={session.decisionMode} />
        <span
          style={{
            marginLeft: 'auto',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            fontFamily: FONT_MONO,
            fontSize: 'var(--text-xs)',
            textTransform: 'none',
            letterSpacing: 'var(--tracking-normal)',
            color: session.switchCount > 0 ? 'var(--accent)' : 'var(--text-dim)',
          }}
        >
          <GitBranch size={ICON_SIZE['xs']} />×{session.switchCount}
        </span>
      </button>
      {open && (
        <div style={{ padding: '2px 12px 14px' }}>
          {events.length === 0 ? (
            <p style={{ fontSize: 'var(--text-md)', color: 'var(--text-dim)', margin: 0 }}>{t('sessions.switchEmpty')}</p>
          ) : (
      <>
      {/* Legend, not a header ornament: the chip explains why the rows
          BELOW omit `provider/`, so it belongs with them (and only
          exists while they are visible). It also keeps the fold header
          to two things — title and count. */}
      {providerNs && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            marginBottom: 10,
            fontSize: 'var(--text-2xs)',
            color: 'var(--text-dim)',
          }}
        >
          <ProviderNsChip ns={providerNs} />
          <span>{t('sessions.switchPrefixLegend')}</span>
        </div>
      )}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
          // Spine: rows read as one chronological trail, the per-row
          // dot carries the badge's kind color.
          borderLeft: '2px solid var(--divider)',
          paddingLeft: '16px',
          marginLeft: '4px',
        }}
      >
        {events.map((ev, i) => {
          // A detail that merely restates the transition (the gateway's
          // raw reason can be the bare target ref) is pure noise.
          const detail =
            ev.detail && ev.detail !== ev.to && ev.detail !== `${ev.from} → ${ev.to}` ? ev.detail : undefined;
          // judge decision identity lives in the tooltip only (suffix line) —
          // an inline model id reads like reverse inference.
          const detailTip =
            ev.tieredDetail?.model && detail
              ? `${detail}\n${t('routing.reason.decisionModel', { model: ev.tieredDetail.model })}`
              : detail;
          return (
            <div
              key={i}
              style={{
                display: 'flex',
                alignItems: 'baseline',
                gap: '10px',
                fontSize: 'var(--text-sm)',
                flexWrap: 'wrap',
                position: 'relative',
              }}
            >
              <span
                aria-hidden
                style={{
                  position: 'absolute',
                  // 6px dot centered on the 2px spine: row content
                  // starts 18px from the container edge (2 border +
                  // 16 padding), so left edge = 1 - 3 - 18 = -20.
                  left: -20,
                  top: 4,
                  width: 6,
                  height: 6,
                  borderRadius: '50%',
                  background: SWITCH_DOT[ev.kind],
                }}
              />
              <span style={{ fontFamily: FONT_MONO, color: 'var(--text-dim)', minWidth: 68 }}>
                {new Date(ev.at).toLocaleTimeString()}
              </span>
              <span className={'badge' + (SWITCH_BADGE[ev.kind] ? ` ${SWITCH_BADGE[ev.kind]}` : '')}>
                {t(SWITCH_LABEL[ev.kind])}
              </span>
              <DecisionModeIcon mode={ev.decisionMode} />
              <span
                title={providerNs ? (ev.from ? `${ev.from} → ${ev.to}` : ev.to) : undefined}
                style={{ fontWeight: 'var(--font-semibold)', fontFamily: FONT_MONO }}
              >
                {ev.from ? <><span style={{ color: 'var(--text-dim)' }}>{shortModel(providerNs, ev.from)}</span>{' → '}</> : null}
                {shortModel(providerNs, ev.to)}
              </span>
              {detail && (
                <span
                  style={{ color: 'var(--text-dim)', fontSize: 'var(--text-xs)', flexBasis: '100%', wordBreak: 'break-word' }}
                  title={detailTip}
                >
                  {ev.tieredDetail ? (
                    <>
                      {ev.tieredDetail.pre}
                      <span
                        className={`badge ${TIER_BADGE[ev.tieredDetail.tier as SessionRecord['maxTier']] ?? ''}`}
                        style={{ margin: '0 3px' }}
                      >
                        {TIER_LABEL[ev.tieredDetail.tier as SessionRecord['maxTier']]
                          ? t(TIER_LABEL[ev.tieredDetail.tier as SessionRecord['maxTier']])
                          : ev.tieredDetail.tier}
                      </span>
                      {ev.tieredDetail.post}
                    </>
                  ) : (
                    detail
                  )}
                </span>
              )}
            </div>
          );
        })}
      </div>
      </>
          )}
        </div>
      )}
    </div>
  );
};
