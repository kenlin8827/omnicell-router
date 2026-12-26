import React from 'react';
import { Copy } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { copyToClipboard } from '../lib/clipboard';
import { FONT_MONO } from '../lib/fonts';
import { ICON_SIZE } from '../lib/icon-size';

const preStyle: React.CSSProperties = {
  margin: '6px 0 0 0',
  padding: '10px 12px',
  borderRadius: '8px',
  // Terminal well (--term-bg): one step deeper than the card in dark, a
  // clear paper tint in light — the background is what makes the block read
  // as a terminal pane instead of floating mono text.
  background: 'var(--term-bg)',
  border: '1px solid var(--card-border)',
  fontFamily: FONT_MONO,
  fontSize: 'var(--text-xs)',
  lineHeight: 'var(--leading-normal)',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-all',
  color: 'var(--text-muted)',
};

/**
 * Copyable command well shared by EVERY command/snippet surface (the ingress
 * wizard, the Global Proxy shell guide).
 *
 * The visual baseline is the CA install row's original look: a terminal
 * well with bright (`--text-main`) command text and the copy glyph sitting
 * ON the command line as a flex sibling at the right edge. All other steps
 * — verify, env snippets, client routing — inherit that look, so no step
 * grows a second species of code block.
 *
 * `prompt` is the shell-glyph decoration (`$` / `PS>`): it marks the lines
 * that can be pasted at a terminal AS-IS, and it is DISPLAY-ONLY — the copy
 * payload is always the raw `text`, glyph never included. Comment (`#`) and
 * blank lines carry no glyph; blocks of plain config values (env settings
 * that are written into a profile, not typed) take no `prompt` at all —
 * the glyph means "this line runs". The toast is the feedback: the icon
 * alone cannot confirm a hit while the command is being pasted.
 *
 * `flush` removes the 6px stand-off when a parent row already owns the
 * spacing (TrustCmdRow), keeping the badge and the well on one top edge.
 * `renderText` customizes display without changing what is copied. When a
 * prompt is present it receives each command line without the prompt glyph.
 */
export const CodePre: React.FC<{
  text: string;
  prompt?: string;
  flush?: boolean;
  renderText?: (text: string) => React.ReactNode;
}> = ({ text, prompt, flush = false, renderText }) => {
  const { t } = useI18n();
  const toast = useToast();
  /** Promptable = a typed command: comments and blank separators are not. */
  const isCommand = (line: string): boolean => line.trim() !== '' && !line.trimStart().startsWith('#');
  return (
    <div
      style={{
        ...preStyle,
        margin: flush ? 0 : '6px 0 0 0',
        padding: '8px 10px',
        display: 'flex',
        alignItems: text.includes('\n') ? 'flex-start' : 'center',
        gap: '6px',
        whiteSpace: 'normal',
      }}
    >
      <pre
        style={{
          flex: 1,
          minWidth: 0,
          margin: 0,
          fontFamily: FONT_MONO,
          fontSize: 'var(--text-xs)',
          lineHeight: 'var(--leading-normal)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
          color: 'var(--text-main)',
        }}
      >
        {prompt
          ? text.split('\n').map((line, i) => (
              <React.Fragment key={i}>
                {i > 0 && '\n'}
                {isCommand(line) ? (
                  <>
                    <span style={{ color: 'var(--text-dim)' }}>{prompt} </span>
                    {renderText ? renderText(line) : line}
                  </>
                ) : (
                  line
                )}
              </React.Fragment>
            ))
          : renderText ? renderText(text) : text}
      </pre>
      <button
        type="button"
        className="btn btn-sm btn-icon"
        title={t('common.copy')}
        style={{ flexShrink: 0 }}
        onClick={() =>
          void copyToClipboard(text).then(ok =>
            ok ? toast.success(t('common.copied')) : toast.error(t('common.copyFailed')),
          )
        }
      >
        <Copy size={ICON_SIZE['xs']} />
      </button>
    </div>
  );
};
