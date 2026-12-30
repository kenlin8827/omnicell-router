import React, { useEffect, useState } from 'react';
import { Gauge } from 'lucide-react';
import {
  api,
  type ContextBreakdownRow,
  type ContextCategoryKey,
  type SessionContextBreakdown,
  type SessionRecord,
} from '../../../../lib/api';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { Dialog } from '../../../../components/Dialog';
import { ICON_SIZE } from '../../../../lib/icon-size';
import { PROMPT_BYTES_PER_TOKEN } from '../../../../lib/defaults';

const CATEGORY_LABEL_KEY: Record<ContextCategoryKey, string> = {
  system: 'sessions.contextCategorySystem',
  userMessages: 'sessions.contextCategoryUserMessages',
  assistantMessages: 'sessions.contextCategoryAssistantMessages',
  thinking: 'sessions.contextCategoryThinking',
  toolCalls: 'sessions.contextCategoryToolCalls',
  toolResults: 'sessions.contextCategoryToolResults',
  tools: 'sessions.contextCategoryTools',
  other: 'sessions.contextCategoryOther',
};

const CATEGORY_COLOR: Record<ContextCategoryKey, string> = {
  system: 'var(--accent)',
  userMessages: 'var(--accent-blue)',
  assistantMessages: 'var(--accent-emerald)',
  thinking: 'var(--accent-violet)',
  toolCalls: 'var(--accent-star)',
  toolResults: 'var(--accent-rose)',
  tools: 'var(--hue-orange)',
  other: 'var(--text-dim)',
};

const TOOL_TYPE_LABEL_KEY: Record<string, string> = {
  function: 'sessions.contextToolTypeFunction',
  custom: 'sessions.contextToolTypeCustom',
  builtin: 'sessions.contextToolTypeBuiltin',
  extension: 'sessions.contextToolTypeExtension',
};

const COUNT_FMT = new Intl.NumberFormat('en-US');

/** One decimal percent, or `<0.1%` for a non-zero sliver, `0%` for nothing. */
const percentOf = (part: number, total: number): string => {
  if (part <= 0) return '0%';
  if (total <= 0) return '—';
  const pct = (part / total) * 100;
  if (pct < 0.1) return '<0.1%';
  return `${pct.toFixed(1)}%`;
};

/**
 * Context breakdown of ONE stored request (ADR-0038): structural section sizes
 * estimated from the pre-compression canonical request, against the
 * provider-reported prompt tokens and the served model's declared context
 * window. Every number is read-only observation; the gateway never edits the
 * prompt (prompt/cache integrity gates).
 */
export const ContextDialog: React.FC<{ session: SessionRecord; onClose: () => void }> = ({
  session,
  onClose,
}) => {
  const { t } = useI18n();
  const [data, setData] = useState<SessionContextBreakdown | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setData(null);
    api
      .getSessionContext(session.id)
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [session.id]);

  const childLabel = (categoryKey: ContextCategoryKey, child: ContextBreakdownRow): string => {
    if (categoryKey === 'tools') return t(TOOL_TYPE_LABEL_KEY[child.key] ?? child.key);
    if (child.key === 'unknown') return t('sessions.contextToolUnknown');
    return child.key;
  };

  return (
    <Dialog
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Gauge size={ICON_SIZE['md']} color="var(--accent)" />
          {t('sessions.contextTitle')}
        </span>
      }
      subtitle={<span style={{ fontFamily: FONT_MONO, wordBreak: 'break-all' }}>{session.id}</span>}
      onClose={onClose}
      closeLabel={t('common.close')}
      width={720}
      maxSize={{ height: '88vh' }}
      footerLeft={
        data && (data.compressed || data.mediaParts > 0) ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
              fontSize: 'var(--text-xs)',
              color: 'var(--text-dim)',
              lineHeight: 'var(--leading-normal)',
            }}
          >
            {data.compressed && (
              <span style={{ color: 'var(--accent-amber)' }}>{t('sessions.contextCompressedNotice')}</span>
            )}
            {data.mediaParts > 0 && (
              <span>{t('sessions.contextMediaNote', { count: data.mediaParts })}</span>
            )}
          </div>
        ) : undefined
      }
      footerRight={
        <button type="button" className="btn btn-sm" onClick={onClose}>
          {t('common.close')}
        </button>
      }
    >
      {loading ? (
        <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('common.loading')}</div>
      ) : error ? (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            fontSize: 'var(--text-sm)',
            color: 'var(--accent-rose)',
            lineHeight: 'var(--leading-normal)',
          }}
        >
          <span>{t('sessions.contextLoadFailed')}</span>
          <span
            style={{
              fontFamily: FONT_MONO,
              fontSize: 'var(--text-xs)',
              color: 'var(--text-dim)',
              wordBreak: 'break-all',
            }}
          >
            {error}
          </span>
        </div>
      ) : !data ? (
        <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)', lineHeight: 'var(--leading-normal)' }}>
          {t('sessions.contextNoTranscript')}
        </div>
      ) : (
        <ContextBody data={data} t={t} childLabel={childLabel} />
      )}
    </Dialog>
  );
};

const ContextBody: React.FC<{
  data: SessionContextBreakdown;
  t: (key: string, params?: Record<string, string | number>) => string;
  childLabel: (categoryKey: ContextCategoryKey, child: ContextBreakdownRow) => string;
}> = ({ data, t, childLabel }) => {
  const windowTokens = data.windowTokens;
  const usageColor =
    data.usedPercent === null
      ? 'var(--accent)'
      : data.usedPercent >= 90
        ? 'var(--accent-rose)'
        : data.usedPercent >= 75
          ? 'var(--accent-amber)'
          : 'var(--accent)';
  const usedWidth = data.usedPercent === null ? 0 : Math.max(0, Math.min(100, data.usedPercent));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          padding: '14px 16px',
          border: '1px solid var(--divider)',
          borderRadius: 10,
          background: 'var(--bg-elev)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
            <span
              title={
                data.turnIndex !== null
                  ? t('sessions.contextTurnTip', { n: data.turnIndex })
                  : t('sessions.contextTurnNoneTip')
              }
              style={{
                fontFamily: FONT_MONO,
                fontSize: 'var(--text-xs)',
                color: 'var(--text-muted)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {data.model} · #{data.turnIndex ?? '—'}
            </span>
            <span style={{ fontSize: 'var(--text-lg)', fontWeight: 600, color: 'var(--text-main)', lineHeight: 1.25 }}>
              {data.usedTokens !== null && windowTokens !== null
                ? t('sessions.contextUsedOf', {
                    used: COUNT_FMT.format(data.usedTokens),
                    window: COUNT_FMT.format(windowTokens),
                  })
                : data.usedTokens !== null
                  ? t('sessions.contextUsedOnly', { used: COUNT_FMT.format(data.usedTokens) })
                  : t('sessions.contextNoUsage')}
            </span>
          </div>
          {data.usedPercent !== null && (
            <span
              style={{
                flex: 'none',
                padding: '4px 10px',
                borderRadius: 999,
                border: `1px solid color-mix(in srgb, ${usageColor} 35%, transparent)`,
                background: `color-mix(in srgb, ${usageColor} 14%, transparent)`,
                color: usageColor,
                fontFamily: FONT_MONO,
                fontSize: 'var(--text-md)',
                fontWeight: 600,
                lineHeight: 1.2,
              }}
            >
              {Number.isInteger(data.usedPercent) ? data.usedPercent : data.usedPercent.toFixed(1)}%
            </span>
          )}
        </div>
        {data.usedPercent !== null && (
          <div style={{ height: 8, borderRadius: 4, background: 'var(--divider)', overflow: 'hidden' }}>
            <div style={{ width: `${usedWidth}%`, height: '100%', background: usageColor }} />
          </div>
        )}
        {data.freeTokens !== null && (
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            {t('sessions.contextFree', { free: COUNT_FMT.format(data.freeTokens) })}
          </span>
        )}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
        <StatTile
          label={t('sessions.contextCompactions')}
          value={COUNT_FMT.format(data.compactionCount)}
          tip={t('sessions.contextCompactionsTip')}
        />
        <StatTile
          label={t('sessions.contextCompressions')}
          value={COUNT_FMT.format(data.gatewayCompression.compressedTurns)}
          tip={t('sessions.contextCompressionsTip')}
          sub={
            data.gatewayCompression.compressedTurns > 0
              ? t('sessions.contextCompressionStages', {
                  rtk: data.gatewayCompression.rtkTurns,
                  headroom: data.gatewayCompression.headroomTurns,
                  caveman: data.gatewayCompression.cavemanTurns,
                })
              : undefined
          }
        />
      </div>

      <div
        style={{
          border: '1px solid var(--divider)',
          borderRadius: 10,
          overflow: 'hidden',
          background: 'var(--well-bg)',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: '12px 14px',
            borderBottom: '1px solid var(--divider)',
          }}
        >
          <div
            style={{
              display: 'flex',
              height: 10,
              borderRadius: 5,
              overflow: 'hidden',
              background: 'var(--divider)',
            }}
          >
            {data.categories
              .filter((cat) => cat.tokens > 0)
              .map((cat) => (
                <div
                  key={cat.key}
                  title={`${t(CATEGORY_LABEL_KEY[cat.key])} · ≈ ${COUNT_FMT.format(cat.tokens)}`}
                  style={{
                    flexGrow: cat.tokens,
                    flexBasis: 0,
                    background: CATEGORY_COLOR[cat.key],
                  }}
                />
              ))}
          </div>
          <span
            title={t('sessions.contextEstimatedNote', { ratio: PROMPT_BYTES_PER_TOKEN })}
            style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', cursor: 'help' }}
          >
            {t('sessions.contextEstimatedTotal', { tokens: COUNT_FMT.format(data.estimatedTokens) })}
          </span>
        </div>

        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--text-sm)' }}>
          <thead>
            <tr>
              <th style={HEAD_CELL}>{t('sessions.contextColSection')}</th>
              <th style={{ ...HEAD_CELL, ...NUM_HEAD_CELL }}>{t('sessions.contextColTokens')}</th>
              <th style={{ ...HEAD_CELL, ...NUM_HEAD_CELL }}>{t('sessions.contextColShare')}</th>
              {windowTokens !== null && (
                <th style={{ ...HEAD_CELL, ...NUM_HEAD_CELL }}>{t('sessions.contextColWindow')}</th>
              )}
            </tr>
          </thead>
          <tbody>
            {data.categories.map((cat) => (
              <React.Fragment key={cat.key}>
                <tr style={{ borderTop: '1px solid var(--divider)' }}>
                  <td style={LABEL_CELL}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: CATEGORY_COLOR[cat.key],
                          opacity: cat.tokens > 0 ? 1 : 0.3,
                          flex: 'none',
                        }}
                      />
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          color: cat.tokens > 0 ? 'var(--text-main)' : 'var(--text-dim)',
                        }}
                      >
                        {t(CATEGORY_LABEL_KEY[cat.key])}
                      </span>
                    </span>
                  </td>
                  <td style={NUM_CELL}>{cat.tokens > 0 ? `≈ ${COUNT_FMT.format(cat.tokens)}` : '0'}</td>
                  <td style={{ ...NUM_CELL, color: 'var(--text-muted)' }}>
                    {percentOf(cat.tokens, data.estimatedTokens)}
                  </td>
                  {windowTokens !== null && (
                    <td style={{ ...NUM_CELL, color: 'var(--text-dim)' }}>
                      {percentOf(cat.tokens, windowTokens)}
                    </td>
                  )}
                </tr>
                {cat.children?.map((child) => (
                  <tr key={`${cat.key}.${child.key}`} style={{ borderTop: '1px solid var(--divider)' }}>
                    <td style={{ ...LABEL_CELL, paddingLeft: 36 }}>
                      <span
                        style={{
                          color: 'var(--text-muted)',
                          fontSize: 'var(--text-xs)',
                          fontFamily: cat.key === 'toolResults' ? FONT_MONO : undefined,
                        }}
                      >
                        {childLabel(cat.key, child)}
                      </span>
                    </td>
                    <td style={{ ...NUM_CELL, fontSize: 'var(--text-xs)' }}>
                      {child.tokens > 0 ? `≈ ${COUNT_FMT.format(child.tokens)}` : '0'}
                    </td>
                    <td style={{ ...NUM_CELL, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                      {percentOf(child.tokens, data.estimatedTokens)}
                    </td>
                    {windowTokens !== null && (
                      <td style={{ ...NUM_CELL, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                        {percentOf(child.tokens, windowTokens)}
                      </td>
                    )}
                  </tr>
                ))}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

const HEAD_CELL: React.CSSProperties = {
  padding: '8px 14px',
  textAlign: 'left',
  fontSize: 'var(--text-2xs)',
  fontWeight: 500,
  color: 'var(--text-muted)',
  whiteSpace: 'nowrap',
};

const NUM_HEAD_CELL: React.CSSProperties = {
  textAlign: 'right',
  width: '1%',
};

const LABEL_CELL: React.CSSProperties = {
  padding: '7px 14px',
  maxWidth: 0,
};

const NUM_CELL: React.CSSProperties = {
  padding: '7px 14px',
  textAlign: 'right',
  fontFamily: FONT_MONO,
  fontSize: 'var(--text-xs)',
  whiteSpace: 'nowrap',
  color: 'var(--text-main)',
};

const StatTile: React.FC<{
  label: string;
  value: string;
  tip: string;
  sub?: string;
}> = ({ label, value, tip, sub }) => (
  <div
    title={tip}
    style={{
      display: 'flex',
      flexDirection: 'column',
      gap: 2,
      minWidth: 0,
      padding: '10px 14px',
      border: '1px solid var(--divider)',
      borderRadius: 10,
      background: 'var(--well-bg)',
    }}
  >
    <span
      style={{
        fontSize: 'var(--text-2xs)',
        color: 'var(--text-muted)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      }}
    >
      {label}
    </span>
    <span
      style={{
        fontFamily: FONT_MONO,
        fontSize: 'var(--text-lg)',
        fontWeight: 600,
        color: 'var(--text-main)',
        lineHeight: 1.15,
      }}
    >
      {value}
    </span>
    {sub && (
      <span
        style={{
          fontFamily: FONT_MONO,
          fontSize: 'var(--text-2xs)',
          color: 'var(--text-dim)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {sub}
      </span>
    )}
  </div>
);
