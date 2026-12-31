import React from 'react';
import { Bot, GitBranch, Hand, KeyRound, Shuffle } from 'lucide-react';
import type { SessionRecord } from '../../../lib/api';
import { credentialDisplayName, credentialFallbackName } from '../../../lib/credential-name';
import { formatSessionId } from '../../../lib/format';
import { FONT_MONO } from '../../../lib/fonts';
import { useI18n } from '../../../i18n/I18nContext';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { NO_VALUE } from '../constants';
import { ICON_SIZE } from '../../../lib/icon-size';
import { ClientFamilyIcon } from './ClientFamilyIcon';

/**
 * Shared session chips: the small identity / provenance badges rendered by
 * BOTH the table row and the card view. Each chip owns its own copy-to-
 * clipboard feedback, so the two hosts cannot drift in wording or style.
 */

const CHIP_BASE: React.CSSProperties = {
  display: 'inline-block',
  maxWidth: '100%',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  padding: '1px 6px',
  borderRadius: '4px',
  background: 'var(--chip-bg)',
  border: '1px solid var(--divider)',
  color: 'var(--text-dim)',
};

/** Gateway-internal marker. Only appears when the hide-internal filter is off. */
export const InternalBadge: React.FC<{ s: SessionRecord; style?: React.CSSProperties }> = ({ s, style }) => {
  const { t } = useI18n();
  if (!s.internal) return null;
  return (
    <span
      title={t('sessions.internalBadgeTip')}
      style={{
        ...CHIP_BASE,
        fontFamily: 'inherit',
        fontSize: 'var(--text-2xs)',
        lineHeight: 'var(--leading-14)',
        ...style,
      }}
    >
      {t('sessions.internalBadge')}
    </span>
  );
};

/**
 * Subagent branch chip: names the parent session (when known) or the subagent
 * role/id so both linked and parent-less subagent rows are clearly identified.
 * Click copies the full parent id when one is present.
 */
export const ParentSessionChip: React.FC<{ s: SessionRecord; style?: React.CSSProperties }> = ({ s, style }) => {
  const { t } = useI18n();
  const copy = useCopyFeedback();
  const isSubagent = s.agentRole === 'subagent' || Boolean(s.parentSessionId);
  if (!isSubagent) return null;
  const labelId = s.parentSessionId ? formatSessionId(s.parentSessionId) : (s.agentId ?? '—');
  return (
    <span
      title={t('sessions.subagentChipTip', {
        agent: s.agentId ?? '—',
        parent: s.parentSessionId ?? '—',
      })}
      data-selection-ignore=""
      style={{
        ...CHIP_BASE,
        fontFamily: FONT_MONO,
        fontSize: 'var(--text-2xs)',
        lineHeight: 'var(--leading-14)',
        cursor: s.parentSessionId ? 'copy' : 'default',
        ...style,
      }}
      onClick={s.parentSessionId ? () => void copy(s.parentSessionId!, 'sessions.copiedSessionId') : undefined}
    >
      {t('sessions.subagentChip', { id: labelId })}
    </span>
  );
};

/**
 * Client-minted conversation id chip(s): the OTHER half of the id mapping
 * (ADR-0002 §1). Full value in the tooltip, click copies the complete id.
 */
export const ClientRefChips: React.FC<{ refs: SessionRecord['clientRefs'] }> = ({ refs }) => {
  const { t } = useI18n();
  const copy = useCopyFeedback();
  if (!refs || refs.length === 0) return null;
  return (
    <>
      {refs.map((ref) => (
        <span
          key={`${ref.kind}:${ref.id}`}
          title={t('sessions.clientRefTooltip', { kind: ref.kind, id: ref.id })}
          data-selection-ignore=""
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '5px',
            minWidth: 0,
            maxWidth: '100%',
            padding: '1px 6px',
            borderRadius: '4px',
            background: 'var(--chip-bg)',
            border: '1px solid var(--divider)',
            lineHeight: 'var(--leading-14)',
            verticalAlign: 'middle',
            cursor: 'copy',
          }}
          onClick={() => void copy(ref.id, 'sessions.copiedClientRef')}
        >
          <span
            style={{
              flex: 'none',
              fontSize: 'var(--text-2xs)',
              letterSpacing: 'var(--tracking-caps)',
              textTransform: 'uppercase',
              color: 'var(--text-dim)',
            }}
          >
            {ref.kind}
          </span>
          {/* 15 leading characters + ellipsis is what makes the chip 152px wide
              — the run of a 21-char gateway id at 12px mono (151px), measured,
              not guessed. A CSS ellipsis would size the chip to the cell
              instead (it grows to fit whatever the column allows), which is
              the alignment the row should NOT have. A trailing separator (UUID
              hyphen) is dropped so the label ends on a glyph, not on a dangling
              dash: 56-60 bits, unambiguous between rows. */}
          <span
            style={{
              fontFamily: FONT_MONO,
              fontSize: 'var(--text-2xs)',
              color: 'var(--text-dim)',
              whiteSpace: 'nowrap',
            }}
          >
            {ref.id.length > 15 ? `${ref.id.slice(0, 15).replace(/-$/, '')}…` : ref.id}
          </span>
        </span>
      ))}
    </>
  );
};

/**
 * Application / client-family chips of a session: its own `apps` column in
 * the sessions table (`stack` — one chip per line, capped to the column) and
 * inside the card's meta row. Returns the blank placeholder when the session
 * carries neither.
 */
export const OriginChips: React.FC<{ s: SessionRecord; stack?: boolean }> = ({ s, stack }) => {
  const { t } = useI18n();
  const hasKeys = Boolean(s.apiKeys && s.apiKeys.length > 0);
  const hasFamilies = Boolean(s.clientFamilies && s.clientFamilies.length > 0);
  if (!hasKeys && !hasFamilies) return <span>{NO_VALUE}</span>;
  // In `stack` mode the chip cap is the host column, not the 150px content
  // cap: the apps column is 132px wide, and a 150px chip would spill into
  // the next column instead of ellipsizing.
  const cap = stack ? '100%' : '150px';
  const chips = (
    <>
      {s.apiKeys?.map((k) => (
        <span
          key={k.id}
          title={t('captures.apiKeyTooltip', { name: k.name, id: k.id })}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            minWidth: 0,
            fontSize: 'var(--text-2xs)',
            lineHeight: 'var(--leading-14)',
            // Same neutral chrome as the client-family chip beside it: the key
            // name is a label, not a status. A tinted chip would compete with
            // the session id's own accents and blur which line names the
            // session and which names the app that called it. The key glyph
            // carries the distinction instead — a key names a credential, a
            // brand mark names the client app — so the two chips never read
            // as the same kind of badge.
            padding: '1px 4px',
            borderRadius: '4px',
            background: 'var(--chip-bg)',
            border: '1px solid var(--divider)',
            color: 'var(--text-muted)',
            maxWidth: cap,
            overflow: 'hidden',
            whiteSpace: 'nowrap',
          }}
        >
          <KeyRound size={ICON_SIZE['xs']} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{k.name}</span>
        </span>
      ))}
      {s.clientFamilies?.map((f) => (
        <span
          key={f.id}
          title={t('sessions.clientTip', { id: f.fingerprints.join(' · ') })}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            minWidth: 0,
            fontSize: 'var(--text-2xs)',
            lineHeight: 'var(--leading-14)',
            padding: '1px 4px',
            borderRadius: '4px',
            background: 'var(--chip-bg)',
            border: '1px solid var(--divider)',
            color: 'var(--text-muted)',
            maxWidth: cap,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          <ClientFamilyIcon id={f.id} size={12} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {f.id === 'unknown' ? t('sessions.clientOther') : f.label}
          </span>
        </span>
      ))}
    </>
  );
  if (!stack) return chips;
  return (
    <span
      style={{
        display: 'inline-flex',
        flexDirection: 'column',
        alignItems: 'center',
        // One chip per line with breathing room: the chips carry 18px-tall
        // boxes, so the default 4px gap reads as a solid stack in the centered
        // apps column.
        gap: '8px',
        width: '100%',
        minWidth: 0,
      }}
    >
      {chips}
    </span>
  );
};

/**
 * Credential affinity chip: the operator's label when the registry chain
 * carries one, else the display-safe keyHash prefix (ADR-0002 §3).
 * `inline` is the card's inline-flex host; the table stacks it as a block
 * line under the model ref.
 */
export const BoundCredentialChip: React.FC<{ s: SessionRecord; inline?: boolean }> = ({ s, inline }) => {
  const { t } = useI18n();
  if (!s.boundKeyHashPrefix) return null;
  return (
    <span
      title={t('sessions.boundCredentialTip', {
        prefix: s.boundKeyHashPrefix,
        time: s.boundAt ? new Date(s.boundAt).toLocaleString() : '—',
      })}
      style={{
        display: inline ? 'inline-block' : 'block',
        marginTop: inline ? undefined : '3px',
        fontSize: 'var(--text-2xs)',
        fontFamily: s.boundCredentialLabel || s.boundCredentialMachineLogin ? undefined : FONT_MONO,
        lineHeight: 'var(--leading-14)',
        padding: '1px 6px',
        borderRadius: '4px',
        background: 'var(--chip-bg)',
        border: inline ? 'none' : '1px solid var(--card-border)',
        color: 'var(--text-dim)',
        fontWeight: 'var(--font-medium)',
        maxWidth: inline ? '180px' : '100%',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      }}
    >
      {credentialDisplayName(
        {
          label: s.boundCredentialLabel,
          machineLogin: s.boundCredentialMachineLogin,
        },
        {
          unnamed: credentialFallbackName(
            { maskedKey: s.boundCredentialMaskedKey, keyHashPrefix: s.boundKeyHashPrefix },
            t('op.credentialUnnamed'),
          ),
          machineLogin: t('op.credentialMachineLogin'),
        },
      )}
    </span>
  );
};

/**
 * Session capability latch chips (ADR-0064): shows capabilities currently
 * locked for this content epoch (cleared automatically on compaction reset).
 */
export const CapabilityLatchChips: React.FC<{ s: SessionRecord }> = ({ s }) => {
  const caps = s.requiredCapabilities;
  if (!caps || caps.length === 0) return null;
  return (
    <>
      {caps.map((cap) => (
        <span
          key={cap}
          title={cap}
          style={{
            ...CHIP_BASE,
            fontFamily: FONT_MONO,
            fontSize: 'var(--text-2xs)',
            lineHeight: 'var(--leading-14)',
          }}
        >
          {cap.replace(/^input:/, '').replace(/^output:/, 'out:')}
        </span>
      ))}
    </>
  );
};

const DECISION_MODE_META: Record<
  'manual' | 'auto' | 'mixed',
  { label: string; hint: string; icon: typeof Hand; color: string }
> = {
  manual: {
    label: 'sessions.decisionModeManual',
    hint: 'sessions.decisionModeManualHint',
    icon: Hand,
    color: 'var(--accent)',
  },
  auto: {
    label: 'sessions.decisionModeAuto',
    hint: 'sessions.decisionModeAutoHint',
    icon: Bot,
    color: 'var(--accent-emerald)',
  },
  mixed: {
    label: 'sessions.decisionModeMixed',
    hint: 'sessions.decisionModeMixedHint',
    icon: Shuffle,
    color: 'var(--accent-amber)',
  },
};

/**
 * Manual vs automatic routing micro-icon (shared by the table/card rows and
 * the switch-trail dialog). Text lives in the tooltip/aria-label so the row
 * stays quiet; `null` renders nothing — a session with no primary decision
 * trace gets no guess.
 */
export const DecisionModeIcon: React.FC<{
  mode?: 'manual' | 'auto' | 'mixed' | null;
  style?: React.CSSProperties;
}> = ({ mode, style }) => {
  const { t } = useI18n();
  if (!mode) return null;
  const meta = DECISION_MODE_META[mode];
  const Icon = meta.icon;
  const label = t(meta.label);
  return (
    <span
      role="img"
      aria-label={label}
      title={t(meta.hint)}
      style={{ display: 'inline-flex', alignItems: 'center', flex: 'none', color: meta.color, lineHeight: 'var(--leading-none)', ...style }}
    >
      <Icon size={ICON_SIZE['xs']} />
    </span>
  );
};

/**
 * Switch count affordance: opens the model-switch trail. Color = signal —
 * accent only when switches actually happened; a zero row stays quiet gray.
 */
export const SwitchCountButton: React.FC<{ s: SessionRecord; onView: (s: SessionRecord) => void }> = ({
  s,
  onView,
}) => {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="session-switch-count"
      title={`${t('sessions.switchTitle')} · ${t('sessions.switchHint')}`}
      onClick={() => onView(s)}
      style={{ color: s.switchCount > 0 ? 'var(--accent)' : 'var(--text-dim)' }}
    >
      <GitBranch size={ICON_SIZE['xs']} />
      ×{s.switchCount}
    </button>
  );
};
