import React from 'react';
import { Check, Copy, MessageCircle, Server, SquareTerminal, Wrench } from 'lucide-react';
import type { Translate } from '../../../../lib/reason';
import { copyToClipboard } from '../../../../lib/clipboard';
import { lastActiveParts } from '../../../../lib/format';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { useToast } from '../../../../components/ToastProvider';
import { ProviderChip } from '../../../../components/ProviderChip';
import { NO_VALUE } from '../../constants';
import { ICON_SIZE } from '../../../../lib/icon-size';

/**
 * Last-active cell. The clock line is the row's staleness anchor; a row from
 * another day stacks its localized date above the clock so "14:32" on a
 * three-day-old session never reads as today. The extra line costs no height —
 * the tokens cell beside it is a 4-row stack already — and keeps the column
 * narrow (see `lastActiveParts`). `0` / unusable stamps render a BLANK line
 * with no tooltip: the backend's trace-reconstruction fallback (`?? 0`) is
 * "unknown", not a 1970 instant.
 *
 * `inline` puts date and clock on ONE line. The stacked shape exists only
 * because the table column is narrow; in the card HEADER it wrapped the pair
 * onto two lines and knocked the action icons off the row's axis, so the
 * header is the one host that must never stack.
 */
export const LastActiveCell: React.FC<{ at: number; inline?: boolean }> = ({ at, inline }) => {
  const parts = lastActiveParts(at);
  if (!parts) return <span>{NO_VALUE}</span>;
  if (inline) {
    return (
      <span title={new Date(at).toLocaleString()} style={{ whiteSpace: 'nowrap' }}>
        {parts.date !== null && (
          <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', marginRight: 5 }}>{parts.date}</span>
        )}
        <span style={{ fontFamily: FONT_MONO }}>{parts.time}</span>
      </span>
    );
  }
  return (
    <span title={new Date(at).toLocaleString()}>
      {parts.date !== null && (
        <span
          style={{
            display: 'block',
            fontSize: 'var(--text-2xs)',
            color: 'var(--text-dim)',
            whiteSpace: 'nowrap',
          }}
        >
          {parts.date}
        </span>
      )}
      <span style={{ display: 'block', fontFamily: FONT_MONO, whiteSpace: 'nowrap' }}>{parts.time}</span>
    </span>
  );
};

/**
 * Shared-provider chip (trail + request-detail fold headers): printed once
 * above rows that omit the `provider/` prefix; the tooltip explains the
 * omission and the rows' own tooltips carry the full refs. Styling is the
 * shared `ProviderChip` (components/ProviderChip.tsx) — the same pill the
 * /tiers board rows use — so the chip cannot drift between pages.
 */
export const ProviderNsChip: React.FC<{ ns: string }> = ({ ns }) => {
  const { t } = useI18n();
  return <ProviderChip ns={ns} title={t('sessions.switchProviderTip')} prefix />;
};

/**
 * Micro-badge stating which side MINTED a session id (see SessionIdSource,
 * backend/src/session/session-row.ts). The id's shape is not evidence: a client
 * naming it (`x-conversation-id`, embedded metadata.user_id, request.user) is
 * adopted verbatim, so a 36-char UUID in this column is the CLIENT's choice,
 * not a verbose gateway — the gateway's own mint is `sess_` + 16 hex. Icon-only
 * so the id stays the row's subject; the tooltip carries the sentence, and
 * aria-label keeps the word available to screen readers. Rendered IN FRONT of
 * the id: as a prefix it labels the value that follows, and it is not the
 * first thing an ellipsized cell drops.
 *
 * Colour: the CHIP stays neutral for both sides (`--chip-bg` / `--divider`, the
 * same quiet treatment as the internal badge and the client-ref chips) and only
 * the GLYPH is tinted. Provenance is not a status, so it must not paint blocks
 * of accent into the first column — on this gateway the client side is the
 * COMMON case (every WorkBuddy turn names its own id), and an accent block per
 * row would read as a warning and compete with the accent's selection/focus
 * meaning elsewhere. The tinted glyph keeps the one surprising fact ("the
 * client chose this string") noticeable without shouting.
 */
export function IdSourceBadge({
  source,
  t,
  style,
}: {
  source: 'gateway' | 'client';
  t: Translate;
  style?: React.CSSProperties;
}) {
  const client = source === 'client';
  // `Server` (two stacked slabs) vs `SquareTerminal` (a framed screen carrying
  // `>_`). The old pair was `Server` vs `Laptop` — at 10px both collapse into "a
  // small box with a line in it", so the two were told apart by COLOUR alone
  // (and the dim gateway one read as disabled).
  //
  // NOT `Terminal`: that icon has no frame at all, it is a bare `>_` — inside a
  // 16px badge it reads as punctuation rather than as a device, which is worse
  // than the pair it replaced. `SquareTerminal` is the same glyph with the
  // screen drawn around it, so the silhouette survives at this size.
  const Icon = client ? SquareTerminal : Server;
  const label = t(client ? 'sessions.idSourceClient' : 'sessions.idSourceGateway');
  return (
    <span
      title={t(client ? 'sessions.idSourceClientTip' : 'sessions.idSourceGatewayTip')}
      role="img"
      aria-label={label}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 16,
        height: 16,
        flex: 'none',
        borderRadius: '4px',
        verticalAlign: 'middle',
        background: 'var(--chip-bg)',
        border: '1px solid var(--divider)',
        color: client ? 'var(--accent)' : 'var(--text-dim)',
        cursor: 'help',
        ...style,
      }}
    >
      <Icon size={ICON_SIZE['xs']} strokeWidth={2.2} />
    </span>
  );
}

/**
 * Quiet glyph labelling the identity cell's title line as the conversation's
 * opening user prompt (`firstUserMessage`). BARE glyph, no chip chrome: the
 * cell already carries one boxed micro-badge (`IdSourceBadge` on the id line),
 * and a second box read as its sibling instead of a marker on the prompt.
 * Tooltip and aria-label carry the sentence. The glyph is `MessageCircle`, NOT
 * `MessagesSquare`: the row's action bar already owns `MessagesSquare`
 * (`openMessages`), and a matching glyph would read as a second button.
 */
export function PromptBadge({ t, style }: { t: Translate; style?: React.CSSProperties }) {
  const label = t('sessions.promptBadgeTip');
  return (
    <span
      title={label}
      role="img"
      aria-label={label}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flex: 'none',
        color: 'var(--text-dim)',
        ...style,
      }}
    >
      <MessageCircle size={ICON_SIZE['xs']} strokeWidth={2} />
    </span>
  );
}

/**
 * Per-turn prompt cell for the detail grid: inline summary, or — when the
 * turn carried no user message (tool-result continuation) — a bare dim
 * wrench glyph (the tooltip carries the explanation). Hovering the cell
 * reveals a copy icon; clicking it copies the full summary. `copied`
 * flips the icon to a check for a moment as feedback.
 */
export const PromptCell: React.FC<{ text: string }> = ({ text }) => {
  const { t } = useI18n();
  const toast = useToast();
  const [hover, setHover] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const hasText = text.length > 0;
  return (
    <span
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setCopied(false);
      }}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '4px',
        minWidth: 0,
        width: '100%',
        color: hasText ? 'var(--text-muted)' : 'var(--text-dim)',
      }}
    >
      <span
        data-tip={hasText ? text : t('sessions.promptFallbackTip')}
        style={{
          minWidth: 0,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {hasText ? text : <Wrench size={ICON_SIZE['2xs']} style={{ flexShrink: 0 }} />}
      </span>
      {hasText && hover && (
        <span
          style={{ display: 'inline-flex', flexShrink: 0, cursor: 'copy', color: 'var(--text-dim)' }}
          onClick={async (e) => {
            e.stopPropagation();
            const ok = await copyToClipboard(text);
            if (ok) {
              setCopied(true);
              toast.success(t('sessions.copiedPrompt'));
              window.setTimeout(() => setCopied(false), 1500);
            } else {
              toast.error(t('sessions.copyFailed'));
            }
          }}
        >
          {copied ? <Check size={ICON_SIZE['2xs']} /> : <Copy size={ICON_SIZE['2xs']} />}
        </span>
      )}
    </span>
  );
};
