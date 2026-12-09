/**
 * Run Monitor — the concurrency board for live local runs (ADR-0046).
 *
 * `/local-run` answers "start this model"; this page answers "what is happening
 * right now" and sits LAST in the Local group for that reason: it observes what
 * the rows above it configured and launched. every run the gateway knows, with
 * the counters counted ON the request path by the `local` provider decorator.
 * Nothing here is scraped from an engine's own `/metrics` (ADR-0046 §1) — the
 * gateway is the only party that sees a local call, so its numbers are the
 * traffic, not an approximation.
 *
 * The page polls one endpoint while anything is live and stops polling when
 * nothing is, so an idle console does not tick forever for an empty board.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Activity, AlertTriangle, ChevronDown, ChevronRight, ChevronUp, Cpu, Gauge, History, Loader2, Play, ScrollText, Server, Trash2 } from 'lucide-react';
import {
  api,
  type LocalEngineCatalogRow,
  type LocalInstalledModel,
  type LocalMachineSnapshot,
  type LocalMonitorResponse,
  type LocalMonitorRow,
  type LocalRateSample,
  type LocalRun,
  type LocalRunLogLine,
  type LocalRunStats,
} from '../lib/api';
import { localModelDisplayName } from '../lib/local-model';
import { localRunErrorMessage, localRunStatusLabel } from '../lib/local-run-error';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { useConfirm } from '../components/ConfirmProvider';
import { ClearRunLogButton, LocalRunLogPane } from '../components/LocalRunLogPane';
import { fmtDur, fmtGiB, fmtLatency, formatSpeed, lastActiveParts } from '../lib/format';
import { LOCAL_MONITOR_POLL_MS } from '../lib/defaults';

/** Spinner keyframes (the launcher's own constant; a delete in flight uses it). */
const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

/** Poll cadence while any run is live — the host sampler's own beat
 *  (`LOCAL_MONITOR_POLL_MS`, mirroring backend `MACHINE_TICK_MS`), so a reading
 *  is never older than one refresh. */
const LIVE_POLL_MS = LOCAL_MONITOR_POLL_MS;
/** Idle cadence: a board with nothing running still notices the first launch. */
const IDLE_POLL_MS = 10_000;

/** Status → the badge class that carries its colour. */
function statusClass(status: LocalRun['status']): string {
  if (status === 'ready') return 'badge badge-success';
  if (status === 'starting' || status === 'stopping') return 'badge badge-warning';
  if (status === 'failed') return 'badge badge-danger';
  return 'badge';
}

/** Status → its dot colour. The dot is what makes a stack of cards scannable:
 *  the badge carries the WORD, the dot carries the state the eye finds first. */
function statusDot(status: LocalRun['status']): string {
  if (status === 'ready') return 'var(--accent-emerald, var(--accent))';
  if (status === 'starting' || status === 'stopping') return 'var(--accent-amber, var(--accent))';
  if (status === 'failed') return 'var(--accent-rose, var(--danger))';
  return 'var(--text-dim)';
}

/** Count label: exact below 10k, compact above (a long-run board must not
 *  widen its columns). */
const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const compactCount = (n: number): string => (n >= 10_000 ? COMPACT.format(n) : n.toLocaleString('en-US'));

/** Segment palette for the VRAM bar — one hue per run, a fixed order so a run
 *  keeps its colour between polls. */
const SEGMENT_COLORS = [
  'var(--accent)',
  'var(--accent-violet, var(--accent))',
  'var(--accent-emerald, var(--accent))',
  'var(--accent-amber, var(--accent))',
  'var(--accent-rose, var(--accent))',
];
const SEGMENT_REST = 'color-mix(in srgb, var(--text-main) 26%, transparent)';

/** The one label style every metric on this page shares: 11px, dim, tight line
 *  box. 11px rather than 10px because these labels are translated — a 10px CJK
 *  caption loses its counters, while the extra pixel costs nothing in Latin.
 *  Line-height is pinned tight: a label is a caption, and inheriting the 1.6
 *  body line box is what pushed numbers away from their own label on some cards
 *  while crowding them on others. */
const FIGURE_LABEL: React.CSSProperties = {
  fontSize: 'var(--text-xs)',
  lineHeight: 'var(--leading-tight)',
  color: 'var(--text-dim)',
  textTransform: 'uppercase',
  letterSpacing: 'var(--tracking-label)',
  whiteSpace: 'nowrap',
};

/** Does the label mix CJK with Latin? */
const CJK = /[\u3000-\u9fff\uff00-\uffef]/;

/**
 * The label style for a GIVEN string.
 *
 * `uppercase` is a no-op for a pure-CJK label and a pure-Latin one, but on a
 * MIXED label it produces a half-shouted, half-sentence word (a Chinese caption
 * with a Latin unit). A translated label that carries a Latin unit therefore
 * keeps its own case; everything else stays uppercase like the rest of the
 * console.
 */
const figureLabel = (text: string): React.CSSProperties =>
  CJK.test(text) ? { ...FIGURE_LABEL, textTransform: 'none' } : FIGURE_LABEL;

/**
 * One metric in a strip: label above, value below, both on the cell's LEFT
 * edge. The page has three scales (the board summary, a run's hero figures,
 * its accounting row) but only one alignment rule — centring each pair inside
 * its own intrinsic width left every number with a different centre, so a row
 * of figures lined up with nothing.
 */
const Stat: React.FC<{
  label: string;
  value: string;
  unit?: string;
  hint?: string;
  tone?: 'accent' | 'danger' | 'quiet';
  size?: 'hero' | 'figure' | 'mini';
}> = ({ label, value, unit, hint, tone, size = 'figure' }) => {
  const color =
    tone === 'accent' ? 'var(--accent-teal, var(--accent))' : tone === 'danger' ? 'var(--accent-rose, var(--danger))' : tone === 'quiet' ? 'var(--text-dim)' : size === 'mini' ? 'var(--text-muted)' : 'var(--text)';
  const fontSize = size === 'hero' ? 'var(--text-3xl)' : size === 'figure' ? 'var(--text-xl)' : 'var(--text-md)';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: size === 'hero' ? 9 : 6, minWidth: 0 }} title={hint}>
      <span style={{ ...figureLabel(label), maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
      <span style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
        <span
          style={{
            fontSize,
            lineHeight: size === 'hero' ? 'var(--leading-metric)' : 'var(--leading-tight)',
            fontWeight: size === 'mini' ? 'var(--font-medium)' : 'var(--font-semibold)',
            fontVariantNumeric: 'tabular-nums',
            color,
            whiteSpace: 'nowrap',
          }}
        >
          {value}
        </span>
        {unit && <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>{unit}</span>}
      </span>
    </div>
  );
};

interface BarSegment {
  /** Stable identity (run id). Labels are display text and can repeat (two
   *  runs of the same model), so they are not React keys. */
  key: string;
  label: string;
  bytes: number;
  color: string;
}

/** One host gauge: a label with its utilisation on one line, the absolute
 *  reading beneath it, then the bar. Three gauges share that shape, so the
 *  labels, the percentages and the bars each line up in a row — the bar is the
 *  point (a length reads faster than a pair of numbers, and three aligned
 *  lengths compare where three dial angles cannot), but the numbers above it
 *  still have to read as one block. The track stays unmarked: the fill's colour
 *  already states the 80% / 92% boundaries, and tick lines on a track this
 *  short read as a grid rather than a scale. Extra weight (10px) is what gives
 *  it presence; marks were tried and only added noise. */
const HostBar: React.FC<{
  label: string;
  value: string;
  pct?: number;
  hint?: string;
  segments?: BarSegment[];
}> = ({ label, value, pct, hint, segments }) => {
  const clamped = Math.max(0, Math.min(100, pct ?? 0));
  const fillTone = clamped >= 92 ? 'var(--accent-rose, var(--danger))' : clamped >= 80 ? 'var(--accent-amber, var(--accent))' : 'var(--accent)';
  // The percentage is READ, the bar is SEEN: at normal load the reading stays
  // in the body colour while the bar keeps the accent, so three bars compare as
  // lengths instead of three coloured blocks shouting for attention.
  const readTone = clamped >= 92 ? 'var(--accent-rose, var(--danger))' : clamped >= 80 ? 'var(--accent-amber, var(--accent))' : 'var(--text)';
  const total = segments?.reduce((sum, seg) => sum + seg.bytes, 0) ?? 0;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
        <span style={{ ...figureLabel(label), minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
        {pct != null && (
          <span
            style={{
              marginLeft: 'auto',
              fontSize: 'var(--text-sm)',
              fontWeight: clamped >= 80 ? 'var(--font-semibold)' : 'var(--font-medium)',
              fontVariantNumeric: 'tabular-nums',
              color: readTone,
              whiteSpace: 'nowrap',
            }}
          >
            {Math.round(clamped)}%
          </span>
        )}
      </div>
      <span
        style={{
          fontSize: 'var(--text-md)',
          fontWeight: 'var(--font-semibold)',
          lineHeight: 'var(--leading-tight)',
          fontVariantNumeric: 'tabular-nums',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
        title={hint ?? value}
      >
        {value}
      </span>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={Math.round(clamped)}
        aria-valuemin={0}
        aria-valuemax={100}
        style={{ display: 'flex', height: 10, borderRadius: 999, background: 'var(--divider)', overflow: 'hidden' }}
      >
        {segments && total > 0 ? (
          segments.map((seg) => (
            <div key={seg.key} title={`${seg.label} · ${fmtGiB(seg.bytes)}`} style={{ width: `${(seg.bytes / total) * 100}%`, background: seg.color }} />
          ))
        ) : (
          <div style={{ width: `${clamped}%`, background: fillTone }} />
        )}
      </div>
    </div>
  );
};

/** The host card: RAM/CPU/VRAM as the GATEWAY host reports them.
 *
 * Counters answer "how fast"; this answers "why". Three gauges stay visible at
 * all times (a bar length is the fastest read there is); when a resource nears
 * its ceiling the card adds one sentence naming the cause. Per-run VRAM
 * attribution is permanent card content rather than an expandable drawer: the
 * legend explains the stacked bar, and when the driver cannot attribute
 * processes the card says so in place. A reading older than three samples is
 * dimmed and dated — a stale number must never read as a live one. */
const MachineCard: React.FC<{
  machine: LocalMachineSnapshot;
  /** Age of the reading at render, measured against the GATEWAY's clock so a
   *  remote console with clock skew never reads a fresh sample as stale. */
  ageMs: number;
  /** Per-run VRAM shares, for the stacked bar and the legend. */
  segments: BarSegment[];
  /** Whether any run is live. The "driver does not attribute processes"
   *  sentence only makes sense when there is something to attribute. */
  hasLiveRuns: boolean;
}> = ({ machine, ageMs, segments, hasLiveRuns }) => {
  const { t } = useI18n();

  const ramPct = machine.ramTotalBytes > 0 ? (machine.ramUsedBytes / machine.ramTotalBytes) * 100 : 0;
  const vram = machine.vram;
  const vramPct = vram && vram.totalBytes > 0 ? (vram.usedBytes / vram.totalBytes) * 100 : null;
  // VRAM is effectively binary for an LLM: at 95% the next allocation spills.
  const pressureVram = vramPct !== null && vramPct >= 95;
  const pressureRam = ramPct >= 92;
  const pressureCpu = machine.cpuPct >= 95;
  const pressure = pressureVram || pressureRam || pressureCpu;

  const age = ageMs;
  // Three missed beats is the point where a number stops describing "now".
  const stale = age > 3 * LIVE_POLL_MS;
  const cpuValue = t('localMonitor.hostCores', {
    busy: String(Math.round(machine.cpuBusyCores)),
    total: String(machine.cores),
  });

  const topHolder = segments.reduce<BarSegment | null>((best, seg) => (seg.bytes > (best?.bytes ?? 0) ? seg : best), null);
  const reason = pressureVram
    ? topHolder
      ? t('localMonitor.hostPressureVram', { name: topHolder.label, size: fmtGiB(topHolder.bytes) })
      // No gateway run owns the VRAM — something else on the host does.
      : t('localMonitor.hostPressureVramGeneric', { used: fmtGiB(vram?.usedBytes ?? 0), total: fmtGiB(vram?.totalBytes ?? 0) })
    : pressureRam
      ? t('localMonitor.hostPressureRam', { used: fmtGiB(machine.ramUsedBytes), total: fmtGiB(machine.ramTotalBytes) })
      : pressureCpu
        ? t('localMonitor.hostPressureCpu')
        : null;

  const gpuName = vram?.gpus.length ? vram.gpus.join(' · ') : null;
  const vramReadout = [
    vram?.utilizationPct != null ? `${Math.round(vram.utilizationPct)}% ${t('localMonitor.hostUtil')}` : null,
    vram?.temperatureC != null ? `${Math.round(vram.temperatureC)}°C` : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ');
  /** The attribution foot is permanent card content: a legend when the driver
   *  attributes process VRAM, the explanatory sentence when it cannot. */
  const showAttribution = segments.length > 0 || (hasLiveRuns && vram != null) || Boolean(vramReadout);

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
        <Cpu size={13} style={{ color: 'var(--text-dim)' }} />
        {/* A SECTION title, not a figure caption: the three gauges below are the
            card's figures, and styling this label like them made the title read
            as a fourth measurement. */}
        <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)' }}>{t('localMonitor.hostTitle')}</span>
        {/* Identity, not a detail: the platform and CPU are what the gauges
            below are readings OF, so they sit beside the title instead of
            behind the Details toggle. A driver-reported CPU name keeps its
            own capitalisation (no uppercase transform), and an over-long
            model string truncates with the full text in the tooltip. */}
        <span
          style={{
            fontSize: 'var(--text-2xs)',
            color: 'var(--text-dim)',
            minWidth: 0,
            maxWidth: 320,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={`${machine.platform} ${machine.arch}${machine.cpuModel ? ` · ${machine.cpuModel}` : ''}`}
        >
          {machine.platform} {machine.arch}
          {machine.cpuModel ? ` · ${machine.cpuModel}` : ''}
        </span>
        {gpuName && (
          <span
            className="badge"
            style={{
              fontSize: 'var(--text-2xs)',
              // A driver-reported product name keeps its own capitalisation:
              // `.badge` uppercases, which turns "NVIDIA GeForce RTX 3060" into
              // a different string than the driver printed.
              textTransform: 'none',
              letterSpacing: 'var(--tracking-normal)',
              maxWidth: 260,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={gpuName}
          >
            {gpuName}
          </span>
        )}
        {pressure && <AlertTriangle size={12} style={{ color: 'var(--accent-rose, var(--danger))' }} />}
        <span
          style={{
            marginLeft: 'auto',
            fontSize: 'var(--text-2xs)',
            fontVariantNumeric: 'tabular-nums',
            color: stale ? 'var(--accent-amber, var(--danger))' : 'var(--text-dim)',
          }}
        >
          {t('localMonitor.hostSampled', { age: fmtDur(age) })}
        </span>
      </div>

      {/* Three equal gauges, never a 2+1 grid: `minmax(210px, 1fr)` gave two
          columns plus an orphan at this pane's width, which read as a layout
          bug. `min(100%, 132px)` keeps three abreast down to ~450px and falls
          to a single column on a phone, where a lone third row is expected. */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 132px), 1fr))', gap: '22px 24px' }}>
        <HostBar
          label={t('localMonitor.hostRam')}
          value={`${fmtGiB(machine.ramUsedBytes)} / ${fmtGiB(machine.ramTotalBytes)}`}
          pct={ramPct}
        />
        <HostBar
          label={t('localMonitor.hostCpu')}
          value={cpuValue}
          pct={machine.cpuPct}
          hint={machine.cpuModel || undefined}
        />
        {vramPct !== null && vram ? (
          <HostBar
            label={t('localMonitor.hostVram')}
            value={`${fmtGiB(vram.usedBytes)} / ${fmtGiB(vram.totalBytes)}`}
            pct={vramPct}
            hint={vramReadout || gpuName || undefined}
            segments={segments.length > 0 ? segments : undefined}
          />
        ) : (
          <HostBar
            label={t('localMonitor.hostVram')}
            value={machine.vramProbed ? t('localMonitor.hostNoGpu') : t('localMonitor.hostSampling')}
          />
        )}
      </div>

      {reason && (
        <div
          style={{
            display: 'flex',
            gap: 7,
            alignItems: 'flex-start',
            fontSize: 'var(--text-xs)',
            color: 'var(--text-muted)',
            borderTop: '1px solid var(--divider)',
            paddingTop: 10,
          }}
        >
          <AlertTriangle size={13} style={{ marginTop: 2, flexShrink: 0, color: 'var(--accent-rose, var(--danger))' }} />
          <span style={{ wordBreak: 'break-word' }}>{reason}</span>
        </div>
      )}

      {showAttribution && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid var(--divider)', paddingTop: 10 }}>
          {segments.length > 0 ? (
            segments.map((seg) => (
              <div key={seg.key} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', minWidth: 0 }}>
                <span style={{ width: 8, height: 8, borderRadius: 2, background: seg.color, flexShrink: 0 }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{seg.label}</span>
                <span style={{ marginLeft: 'auto', fontVariantNumeric: 'tabular-nums', color: 'var(--text-muted)' }}>{fmtGiB(seg.bytes)}</span>
              </div>
            ))
          ) : hasLiveRuns && vram != null ? (
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localMonitor.hostNoAttribution')}</span>
          ) : null}
          {vramReadout && (
            <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
              {gpuName ? `${gpuName} · ` : ''}
              {vramReadout}
            </span>
          )}
        </div>
      )}
    </div>
  );
};

/** A rolling rate: the latest sample is the headline, its confidence rides the
 *  tooltip (ADR-0046 §3 — one number cannot answer both "right now" and "in
 *  general"). A single sample still gets a hint: presenting one request's rate
 *  as if it were a trend is how an outlier reads as the model's speed. */
function rateHint(t: (k: string, vars?: Record<string, string | number>) => string, sample: LocalRateSample | null, unit: 'rate' | 'latency'): string | undefined {
  if (!sample || sample.samples < 1) return undefined;
  if (sample.samples === 1) return t('localMonitor.rateOneSample');
  const avg = unit === 'rate' ? `${formatSpeed(sample.avg)} tok/s` : fmtLatency(sample.avg);
  return t('localMonitor.rateHint', { avg, n: sample.samples });
}

/** Counters for a LIVE row that has not served its first request yet. The
 *  process IS counting it and it has served nothing, so zeros are the truth
 *  here. A history row never falls back to this: its counters are either real
 *  or unknown (`null`), and printing 0 for unknown is a lie. */
const ZERO_STATS: LocalRunStats = {
  runId: '',
  inFlight: 0,
  requests: 0,
  errors: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  ttftMs: null,
  decodeTps: null,
  bufferedOnly: false,
  lastRequestAt: 0,
  since: 0,
};

/** A run that can still answer: what it is serving right now and how fast.
 *  Ended records live in `HistoryRow` — they answer a different question, and
 *  making one component be both is what stacked full cards inside a card. */
const RunCard: React.FC<{
  row: LocalMonitorRow;
  modelName: string | null;
  engineName: string;
  /** VRAM this run (plus its aux sidecars) holds, from the host snapshot. 0 or
   *  absent means the driver did not attribute it — render nothing, never 0. */
  vramBytes?: number;
  onStop: (run: LocalRun) => void;
  stopping: boolean;
}> = ({ row, modelName, engineName, vramBytes, onStop, stopping }) => {
  const { t } = useI18n();
  const { run } = row;
  const stats = row.stats ?? ZERO_STATS;
  const live = run.status === 'ready' || run.status === 'starting';
  // uptime is a LIVE figure: a stopped/failed run reports the span it actually
  // ran (`stoppedAt`), never `now - startedAt` — the latter kept ticking on the
  // board for a run that had been down for hours (ADR-0046: an observation must
  // not describe a process that is gone as if it were still serving).
  const endAt = live ? Date.now() : (run.stoppedAt ?? run.startedAt);
  const uptime = Math.max(0, endAt - (run.readyAt ?? run.startedAt));
  const errorCount = stats.errors;
  // Ready only: an engine that binds after READY; a stopped port is already dead.
  // Root is the engine's own page (llama.cpp serves its UI there). Loopback
  // debug for this machine; clients still call the gateway.
  const enginePage = run.status === 'ready'
    ? `http://${run.host && run.host !== '0.0.0.0' ? run.host : '127.0.0.1'}:${run.port}/`
    : '';

  const decodeValue = stats.decodeTps ? formatSpeed(stats.decodeTps.last) : '—';
  const ttftValue = stats.ttftMs ? fmtLatency(stats.ttftMs.last) : '—';

  return (
    <div
      className="card"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        // A failed run is the one state an operator must find without reading:
        // the badge says it, the border reinforces it.
        ...(run.status === 'failed' ? { borderColor: 'color-mix(in srgb, var(--accent-rose, var(--danger)) 42%, transparent)' } : {}),
      }}
    >
      {/* Identity row: state dot, model, engine·target, status, endpoint, actions. */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 }}>
        <span
          aria-hidden
          style={{
            width: 7,
            height: 7,
            borderRadius: '50%',
            background: statusDot(run.status),
            boxShadow: run.status === 'ready' ? '0 0 0 3px color-mix(in srgb, var(--accent-emerald, var(--accent)) 18%, transparent)' : undefined,
            flexShrink: 0,
          }}
        />
        <span
          style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title={modelName ?? run.modelId}
        >
          {modelName ?? run.modelId}
        </span>
        <span className="badge" style={{ fontSize: 'var(--text-2xs)' }}>
          {engineName} · {run.target}
        </span>
        <span className={statusClass(run.status)} style={{ fontSize: 'var(--text-2xs)' }} title={run.status}>
          {localRunStatusLabel(run.status, t)}
        </span>
        {/* Endpoint and actions travel as ONE right-hand cluster: when the row
            wraps, the port must not end up on the line above its own buttons. */}
        <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          {enginePage ? (
            <a
              href={enginePage}
              target="_blank"
              rel="noreferrer"
              title={t('localMonitor.openEngine')}
              style={{ fontSize: 'var(--text-xs)', color: 'var(--accent)', fontVariantNumeric: 'tabular-nums', textDecoration: 'none' }}
            >
              :{run.port}
            </a>
          ) : (
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
              :{run.port}
            </span>
          )}
          {(run.status === 'ready' || run.status === 'starting') && (
            <button className="btn btn-sm" onClick={() => onStop(run)} disabled={stopping}>
              {stopping ? t('localMonitor.stopping') : t('localModels.runStop')}
            </button>
          )}
        </span>
      </div>

      {/* Lifecycle line: uptime, restarts, aux sidecars, VRAM share. */}
      <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap', alignItems: 'center', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
        <span>
          {live ? t('localMonitor.uptime') : t('localMonitor.ranFor')} {fmtLatency(uptime)}
        </span>
        <span aria-hidden>·</span>
        <span>{t('localMonitor.restarts')} {run.restarts}</span>
        {run.ctx > 0 && (
          <>
            <span aria-hidden>·</span>
            <span>ctx {run.ctx >= 1024 ? `${Math.round(run.ctx / 1024)}K` : run.ctx}</span>
          </>
        )}
        {run.ngl >= 0 && (
          <>
            <span aria-hidden>·</span>
            <span>ngl {run.ngl}</span>
          </>
        )}
        {vramBytes != null && vramBytes > 0 && (
          <>
            <span aria-hidden>·</span>
            <span style={{ fontVariantNumeric: 'tabular-nums' }}>
              {t('localMonitor.hostVram')} {fmtGiB(vramBytes)}
            </span>
          </>
        )}
        {(run.aux ?? []).length > 0 && (
          <>
            <span aria-hidden>·</span>
            <span>
              {run.aux!.map((aux) => `${aux.name} ${aux.pid != null ? '✓' : '✗'}`).join(' · ')}
            </span>
          </>
        )}
      </div>

      {localRunErrorMessage(run, t) && (
        <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 'var(--text-xs)', color: 'var(--accent-rose, var(--danger))' }}>
          <AlertTriangle size={13} style={{ marginTop: 2, flexShrink: 0 }} />
          <span style={{ wordBreak: 'break-word' }}>{localRunErrorMessage(run, t)}</span>
        </div>
      )}

      {/* The three numbers that answer "is it serving, and how fast" — the
          reason anyone opens this page. One grid with equal cells: the labels
          share a top edge, the values share a baseline, and the gaps are wide
          enough that the three do not read as one continuous strip. */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 108px), 1fr))',
          gap: '20px 24px',
          paddingTop: 14,
          borderTop: '1px solid var(--divider)',
        }}
      >
        <Stat
          size="hero"
          label={t('localMonitor.inFlight')}
          value={String(stats.inFlight)}
          tone={stats.inFlight > 0 ? 'accent' : 'quiet'}
          hint={t('localMonitor.inFlightHint')}
        />
        <Stat
          size="hero"
          label={t('localMonitor.decode')}
          value={decodeValue}
          unit="tok/s"
          tone={stats.decodeTps ? undefined : 'quiet'}
          hint={rateHint(t, stats.decodeTps, 'rate')}
        />
        <Stat
          size="hero"
          label={t('localMonitor.ttft')}
          value={ttftValue}
          tone={stats.ttftMs ? undefined : 'quiet'}
          hint={stats.ttftMs ? (stats.bufferedOnly ? t('localMonitor.ttftBuffered') : rateHint(t, stats.ttftMs, 'latency')) : undefined}
        />
      </div>

      {/* Accounting: cumulative since this gateway process started counting.
          Its own grid — four even columns beat a wrapped flex row whose gaps
          depended on how long each label happened to be. The hairline keeps the
          two blocks apart: they answer different questions. The window caveat is
          stated ONCE at the page foot, not per card. */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 132px), 1fr))',
          gap: '14px 20px',
          paddingTop: 12,
          borderTop: '1px solid var(--divider)',
        }}
      >
        <Stat size="mini" label={t('localMonitor.requests')} value={compactCount(stats.requests)} />
        <Stat size="mini" label={t('localMonitor.errors')} value={compactCount(errorCount)} tone={errorCount > 0 ? 'danger' : undefined} />
        <Stat size="mini" label={t('localMonitor.outputTokens')} value={compactCount(stats.outputTokens)} />
        <Stat size="mini" label={t('localMonitor.inputTokens')} value={compactCount(stats.inputTokens)} />
      </div>

      {stats.requests === 0 && run.status === 'ready' && (
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localMonitor.noTraffic')}</div>
      )}
    </div>
  );
};

/** One inline label/value pair on a history row, where volume matters more than
 *  a grid: the label leads, the figure follows on the same baseline. */
const Counter: React.FC<{ label: string; value: string; danger?: boolean }> = ({ label, value, danger }) => (
  <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 5 }}>
    <span style={figureLabel(label)}>{label}</span>
    <strong
      style={{
        fontWeight: 'var(--font-semibold)',
        color: danger ? 'var(--accent-rose, var(--danger))' : 'var(--text)',
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      {value}
    </strong>
  </span>
);

/** A date/time pair from `lastActiveParts` as one stamp ("08-12 14:03",
 *  "14:03" today). */
const stamp = (parts: { date: string | null; time: string } | null): string | null =>
  parts ? (parts.date ? `${parts.date} ${parts.time}` : parts.time) : null;

/**
 * One ENDED run, as a compact row inside the history card.
 *
 * History asks a different question than the live board — "what just ended, and
 * did it fail" — so it does not repeat the live card's hero figures and grid.
 * Three lines: identity, the span it ran, and what it served. Counters that this
 * process never saw are stated as unknown (with the window they would have been
 * counted in), never printed as zeros.
 */
const HistoryRow: React.FC<{
  row: LocalMonitorRow;
  modelName: string | null;
  engineName: string;
  /** Epoch ms the current gateway process began counting — the window a missing
   *  counter row has to be dated against. */
  countersSince?: number;
  onDelete: (run: LocalRun) => void;
  deleting: boolean;
}> = ({ row, modelName, engineName, countersSince, onDelete, deleting }) => {
  const { t } = useI18n();
  const { run, stats } = row;
  // An ended run keeps its in-memory log ring until a prune, so history can
  // still show WHY it ended. Fetched on expand, never polled — the ring of an
  // ended run is final.
  const [showLogs, setShowLogs] = useState(false);
  const [logLines, setLogLines] = useState<LocalRunLogLine[]>([]);
  const ranFor = Math.max(0, (run.stoppedAt ?? run.startedAt) - (run.readyAt ?? run.startedAt));
  const ended = stamp(lastActiveParts(run.stoppedAt ?? 0));
  const windowStart = stamp(countersSince != null ? lastActiveParts(countersSince) : null);
  const reason = localRunErrorMessage(run, t);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 7, padding: '12px 0', borderTop: '1px solid var(--divider)', minWidth: 0 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 }}>
        <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', background: statusDot(run.status), flexShrink: 0 }} />
        <span
          style={{ fontWeight: 'var(--font-semibold)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title={modelName ?? run.modelId}
        >
          {modelName ?? run.modelId}
        </span>
        <span className="badge" style={{ fontSize: 'var(--text-2xs)' }}>
          {engineName} · {run.target}
        </span>
        <span className={statusClass(run.status)} style={{ fontSize: 'var(--text-2xs)' }} title={run.status}>
          {localRunStatusLabel(run.status, t)}
        </span>
        <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <button
            type="button"
            onClick={() => {
              setShowLogs((v) => !v);
              if (!showLogs) {
                void api.getLocalRunLogs(run.id).then((res) => setLogLines(res.lines)).catch(() => undefined);
              }
            }}
            title={t('localModels.runLogs')}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5, background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-dim)', fontSize: 'var(--text-xs)' }}
          >
            {showLogs ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <ScrollText size={12} />
            <span>{t('localModels.runLogs')}</span>
          </button>
          {showLogs && logLines.length > 0 && (
            <ClearRunLogButton
              onClear={async () => {
                await api.clearLocalRunLogs(run.id);
                setLogLines([]);
              }}
            />
          )}
          <button
            className="btn btn-sm"
            style={{ color: 'var(--accent-rose, var(--danger))' }}
            onClick={() => onDelete(run)}
            disabled={deleting}
            title={t('localMonitor.deleteHint')}
          >
            {deleting ? <Loader2 size={12} style={SPIN} /> : <Trash2 size={12} />}
            <span>{t('localMonitor.delete')}</span>
          </button>
        </span>
      </div>

      <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap', alignItems: 'center', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
        {ended && (
          <>
            <span>{t('localMonitor.endedAt')} {ended}</span>
            <span aria-hidden>·</span>
          </>
        )}
        <span>{t('localMonitor.ranFor')} {fmtDur(ranFor)}</span>
        <span aria-hidden>·</span>
        <span>{t('localMonitor.restarts')} {run.restarts}</span>
        <span aria-hidden>·</span>
        <span style={{ fontVariantNumeric: 'tabular-nums' }}>:{run.port}</span>
        {run.ctx > 0 && (
          <>
            <span aria-hidden>·</span>
            <span>ctx {run.ctx >= 1024 ? `${Math.round(run.ctx / 1024)}K` : run.ctx}</span>
          </>
        )}
      </div>

      {reason && (
        <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 'var(--text-xs)', color: 'var(--accent-rose, var(--danger))' }}>
          <AlertTriangle size={13} style={{ marginTop: 2, flexShrink: 0 }} />
          <span style={{ wordBreak: 'break-word' }}>{reason}</span>
        </div>
      )}

      {stats === null ? (
        // Null is NOT zero (ADR-0046 §4): this record may have served plenty
        // under a previous process, and the counters are process-local.
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
          {windowStart ? t('localMonitor.uncounted', { since: windowStart }) : t('localMonitor.windowHint')}
        </div>
      ) : (
        <div style={{ display: 'flex', gap: '6px 18px', flexWrap: 'wrap', alignItems: 'baseline', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
          <Counter label={t('localMonitor.requests')} value={compactCount(stats.requests)} />
          <Counter label={t('localMonitor.errors')} value={compactCount(stats.errors)} danger={stats.errors > 0} />
          <Counter label={t('localMonitor.inputTokens')} value={compactCount(stats.inputTokens)} />
          <Counter label={t('localMonitor.outputTokens')} value={compactCount(stats.outputTokens)} />
          {stats.decodeTps && <Counter label={t('localMonitor.decode')} value={`${formatSpeed(stats.decodeTps.last)} tok/s`} />}
        </div>
      )}

      {showLogs && (
        <LocalRunLogPane
          lines={logLines}
          title={t('localModels.runLogs')}
          onClear={async () => {
            await api.clearLocalRunLogs(run.id);
            setLogLines([]);
          }}
        />
      )}
    </div>
  );
};

export const LocalMonitorPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const [data, setData] = useState<LocalMonitorResponse | null>(null);
  /** Client instant the last payload arrived, paired with the gateway's own
   *  `summary.now` to age host readings without trusting the local clock. */
  const [fetchedAt, setFetchedAt] = useState(0);
  const [models, setModels] = useState<LocalInstalledModel[]>([]);
  const [engines, setEngines] = useState<LocalEngineCatalogRow[]>([]);
  const [loading, setLoading] = useState(true);
  /** Set when the gateway predates the monitor route (404) — the page says so
   *  instead of rendering an empty board that looks like "nothing runs". */
  const [unsupported, setUnsupported] = useState(false);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  /** Per-row delete in flight, and the bulk "clear history" flag. */
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [clearingHistory, setClearingHistory] = useState(false);
  /** History is OFF by default: this page answers "what is happening NOW", and
   *  the registry keeps every ended run until it is pruned, so showing them all
   *  buried the one live run under a growing pile of stopped cards. */
  const [showHistory, setShowHistory] = useState(false);
  /** Tick so the uptime line advances between polls. It only runs while
   *  something is live — an idle board has nothing that changes with time. */
  const [, setNow] = useState(Date.now());

  const refresh = useCallback(async () => {
    try {
      const next = await api.getLocalMonitor();
      setData(next);
      setFetchedAt(Date.now());
      setUnsupported(false);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = (err as { status?: number }).status;
      if (status === 404 || /\b404\b/.test(message)) setUnsupported(true);
      // A transient poll failure keeps the previous board (same rule as the
      // launcher's run poll).
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [m, e] = await Promise.all([api.getLocalModels(), api.getLocalEngines()]);
        if (cancelled) return;
        setModels(m.models);
        setEngines(e.engines);
      } catch {
        // Names are cosmetic: the board still renders run ids.
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const hasLive = useMemo(
    () => (data?.runs ?? []).some((row) => row.run.status === 'starting' || row.run.status === 'ready' || row.run.status === 'stopping'),
    [data]
  );

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), hasLive ? LIVE_POLL_MS : IDLE_POLL_MS);
    return () => clearInterval(timer);
  }, [refresh, hasLive]);

  // The uptime tick exists only for LIVE rows; with nothing running there is
  // nothing to advance, and a permanent 1s re-render was just churn.
  useEffect(() => {
    if (!hasLive) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasLive]);

  const modelNameOf = useCallback(
    (modelId: string): string | null => {
      const model = models.find((m) => m.id === modelId);
      return model ? localModelDisplayName(model) : null;
    },
    [models]
  );

  const engineNameOf = useCallback(
    (engineId: string): string => engines.find((e) => e.id === engineId)?.name ?? engineId,
    [engines]
  );

  /** The host reading, plus pid → VRAM so a run card can claim its own share.
   *  Missing pids mean the driver did not attribute the process, which renders
   *  as "not shown" — never as 0 GB. */
  const machine = data?.machine ?? null;
  const vramByPid = useMemo(
    () => new Map((machine?.vram?.procs ?? []).map((proc) => [proc.pid, proc.usedBytes] as const)),
    [machine]
  );
  const vramOfRun = useCallback(
    (run: LocalRun): number => {
      const pids = [run.pid, ...(run.aux ?? []).map((aux) => aux.pid)].filter((pid): pid is number => typeof pid === 'number');
      let total = 0;
      for (const pid of pids) total += vramByPid.get(pid) ?? 0;
      return total;
    },
    [vramByPid]
  );

  const stopRun = useCallback(
    async (run: LocalRun) => {
      const name = modelNameOf(run.modelId) ?? run.modelId;
      const ok = await confirmDialog({
        title: t('localMonitor.stopTitle'),
        description: t('localMonitor.stopDesc', { name }),
        confirmLabel: t('localModels.runStop'),
        danger: true,
      });
      if (!ok) return;
      setStoppingId(run.id);
      try {
        const result = await api.stopLocalRun(run.id);
        if (result.status !== 'ok') toast.error(result.message || t('localModels.runStopFailed'));
        await refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t('localModels.runStopFailed'));
      } finally {
        setStoppingId(null);
      }
    },
    [confirmDialog, modelNameOf, refresh, t, toast]
  );

  /** Delete ONE history record. `not-found` is success in effect: the row is
   *  already gone, so the board just re-reads instead of showing an error. */
  const deleteRun = useCallback(
    async (run: LocalRun) => {
      const name = modelNameOf(run.modelId) ?? run.modelId;
      const ok = await confirmDialog({
        title: t('localMonitor.deleteTitle'),
        description: t('localMonitor.deleteDesc', { name }),
        confirmLabel: t('localMonitor.delete'),
        danger: true,
      });
      if (!ok) return;
      setDeletingId(run.id);
      try {
        const result = await api.deleteLocalRun(run.id);
        if (result.status !== 'ok' && result.code !== 'not-found') {
          // Refusals are CLASSES too: a live run's record cannot be deleted, and
          // that must not surface as an English backend sentence.
          const key = result.code === 'run-live' ? 'localMonitor.deleteErrRunLive'
            : result.code === 'not-found' ? 'localMonitor.deleteErrNotFound'
            : null;
          toast.error(key ? t(key) : result.error || t('localMonitor.deleteFailed'));
        }
        await refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t('localMonitor.deleteFailed'));
      } finally {
        setDeletingId(null);
      }
    },
    [confirmDialog, modelNameOf, refresh, t, toast]
  );

  /** Clear the whole history in one go. */
  const clearHistory = useCallback(async () => {
    const ok = await confirmDialog({
      title: t('localMonitor.historyClearAll'),
      description: t('localMonitor.clearAllDesc'),
      confirmLabel: t('localMonitor.delete'),
      danger: true,
    });
    if (!ok) return;
    setClearingHistory(true);
    try {
      const result = await api.pruneLocalRuns();
      if (result.status !== 'ok') toast.error(t('localMonitor.deleteFailed'));
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('localMonitor.deleteFailed'));
    } finally {
      setClearingHistory(false);
    }
  }, [confirmDialog, refresh, t, toast]);

  if (loading) {
    return <div className="pane-section"><div className="pane-section-scroll"><div className="card">{t('common.loading')}</div></div></div>;
  }

  if (unsupported) {
    return (
      <div className="pane-section">
        <div className="pane-section-scroll">
          <div className="card" style={{ display: 'flex', gap: 8, alignItems: 'center', color: 'var(--text-dim)' }}>
            <AlertTriangle size={14} />
            <span>{t('localMonitor.unsupported')}</span>
          </div>
        </div>
      </div>
    );
  }

  const rows = data?.runs ?? [];
  // Active = the run can still answer (or is on its way). Everything else is
  // history: it keeps its record until pruned, but it is NOT "what is
  // happening now" — that was the bug that left stopped runs on the board.
  const activeRows = rows
    .filter((row) => row.run.status === 'starting' || row.run.status === 'ready' || row.run.status === 'stopping')
    // Busiest first: the run holding requests is the one being watched. A tie
    // falls to the faster decoder, then to the newer launch.
    .sort(
      (a, b) =>
        (b.stats?.inFlight ?? 0) - (a.stats?.inFlight ?? 0) ||
        (b.stats?.decodeTps?.last ?? 0) - (a.stats?.decodeTps?.last ?? 0) ||
        a.run.startedAt - b.run.startedAt
    );
  const historyRows = rows
    .filter((row) => !activeRows.includes(row))
    // Most recently ended first — "what just died" is the question history answers.
    .sort((a, b) => (b.run.stoppedAt ?? b.run.startedAt) - (a.run.stoppedAt ?? a.run.startedAt));
  const summary = data?.summary ?? null;

  /** Per-run VRAM shares for the stacked bar. A run the driver did not
   *  attribute contributes no segment, so the bar degrades to host-wide VRAM
   *  rather than drawing a misleading 0 GB slice. */
  const vramSegments: BarSegment[] = (() => {
    const owned = activeRows
      .map((row) => ({ key: row.run.id, label: modelNameOf(row.run.modelId) ?? row.run.modelId, bytes: vramOfRun(row.run) }))
      .filter((seg) => seg.bytes > 0)
      .sort((a, b) => b.bytes - a.bytes);
    if (owned.length === 0) return [];
    const shown = owned.slice(0, SEGMENT_COLORS.length);
    const rest = owned.slice(SEGMENT_COLORS.length).reduce((sum, seg) => sum + seg.bytes, 0);
    const segments: BarSegment[] = shown.map((seg, index) => ({ ...seg, color: SEGMENT_COLORS[index]! }));
    if (rest > 0) segments.push({ key: 'host-other', label: t('localMonitor.hostOther'), bytes: rest, color: SEGMENT_REST });
    return segments;
  })();

  /** Aggregate decode speed: the single "how fast is this machine serving"
   *  figure, summed from each live run's most recent sample. */
  const decodeTotal = activeRows.reduce((sum, row) => sum + (row.stats?.decodeTps?.last ?? 0), 0);

  return (
    <div className="pane-section">
      <div className="pane-section-scroll">
        {/* Summary strip: the whole-board answer at a glance. A header line
            (title, the gateway's own port as a quiet fact, the launch action),
            then one grid of four figures. The port is NOT a metric — it is the
            address clients point at, so it rides beside the title instead of
            occupying a column whose width the other figures had to share. */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'flex', gap: 9, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 }}>
            <Activity size={15} style={{ color: 'var(--accent)' }} />
            <span style={{ fontWeight: 'var(--font-semibold)' }}>{t('localMonitor.title')}</span>
            {summary && (
              <span
                className="badge"
                style={{ textTransform: 'none', letterSpacing: 'var(--tracking-normal)', fontVariantNumeric: 'tabular-nums' }}
                title={t('localMonitor.gatewayPortHint')}
              >
                <Server size={11} />
                {t('localMonitor.gatewayPort')} {summary.gatewayPort}
              </span>
            )}
            <Link to="/local-run" className="btn btn-sm" style={{ textDecoration: 'none', marginLeft: 'auto' }}>
              <Play size={13} />
              <span>{t('localModels.runAction')}</span>
            </Link>
          </div>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 132px), 1fr))',
              gap: '16px 24px',
              paddingTop: 14,
              borderTop: '1px solid var(--divider)',
            }}
          >
            <Stat label={t('localMonitor.liveRuns')} value={String(summary?.liveRuns ?? 0)} tone={(summary?.liveRuns ?? 0) > 0 ? 'accent' : 'quiet'} />
            <Stat label={t('localMonitor.inFlight')} value={String(summary?.inFlight ?? 0)} tone={(summary?.inFlight ?? 0) > 0 ? 'accent' : 'quiet'} />
            <Stat
              label={t('localMonitor.aggregate')}
              value={decodeTotal > 0 ? formatSpeed(decodeTotal) : '—'}
              unit={decodeTotal > 0 ? 'tok/s' : undefined}
              tone={decodeTotal > 0 ? 'accent' : 'quiet'}
              hint={t('localMonitor.aggregateHint')}
            />
            <Stat label={t('localMonitor.totalRuns')} value={String(summary?.totalRuns ?? 0)} />
          </div>
        </div>

        {/* Host readings: what the runs below are running ON. Absent on a
            gateway that predates host sampling — the board still works. */}
        {machine && (
          <MachineCard
            machine={machine}
            // Age measured on the GATEWAY's clock: a remote console whose clock
            // drifts must not report a fresh sample as stale (or vice versa).
            ageMs={Math.max(
              0,
              fetchedAt > 0
                ? Date.now() - fetchedAt + ((summary?.now ?? fetchedAt) - machine.sampledAt)
                : Date.now() - machine.sampledAt
            )}
            segments={vramSegments}
            hasLiveRuns={activeRows.length > 0}
          />
        )}

        {activeRows.length === 0 ? (
          // An empty board is a sentence, not a hero: the launch action already
          // sits in the summary header, so this only repeats it at the end of
          // the line the eye is already reading, left-aligned like every other
          // row on the page.
          <div className="card" style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--text-dim)', padding: '14px 20px' }}>
            <Gauge size={16} />
            <span style={{ minWidth: 0 }}>{t('localMonitor.empty')}</span>
            <Link to="/local-run" className="btn btn-sm" style={{ textDecoration: 'none', marginLeft: 'auto' }}>
              <Play size={13} />
              <span>{t('localModels.runAction')}</span>
            </Link>
          </div>
        ) : (
          // Several models run at once, and comparing them side by side is the
          // point of the board. `auto-fill` (not `auto-fit`) keeps a single run
          // as ONE column-wide card instead of stretching it across the pane:
          // hero figures separated by a metre of whitespace are harder to read,
          // not easier.
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 460px), 1fr))', gap: 14, alignItems: 'start' }}>
            {activeRows.map((row) => (
              <RunCard
                key={row.run.id}
                row={row}
                modelName={modelNameOf(row.run.modelId)}
                engineName={engineNameOf(row.run.engine)}
                vramBytes={vramOfRun(row.run)}
                onStop={(run) => void stopRun(run)}
                stopping={stoppingId === row.run.id}
              />
            ))}
          </div>
        )}

        {/* History: ended runs stay in the registry until pruned, but they are
            not "what is happening now" — collapsed behind a toggle. ONE header
            line carries the section title (which is the toggle), the count and
            the bulk action; each record below is a compact three-line row, not
            a full live card stacked inside a card. */}
        {historyRows.length > 0 && (
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', gap: 9, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 }}>
              <History size={15} style={{ color: 'var(--text-dim)', flexShrink: 0 }} />
              {/* The title itself toggles, and the chevron is an svg: the `⌃` /
                  `⌄` glyphs inherit the label's baseline and sit visibly
                  off-centre beside CJK. */}
              <button
                type="button"
                onClick={() => setShowHistory((v) => !v)}
                aria-expanded={showHistory}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text)', fontWeight: 'var(--font-semibold)', lineHeight: 1 }}
              >
                <span>{t('localMonitor.history', { n: historyRows.length })}</span>
                {showHistory ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </button>
              {showHistory && historyRows.length > 1 && (
                <button
                  className="btn btn-sm btn-danger"
                  style={{ marginLeft: 'auto' }}
                  disabled={clearingHistory}
                  onClick={() => void clearHistory()}
                >
                  {clearingHistory ? <Loader2 size={12} style={SPIN} /> : <Trash2 size={12} />}
                  <span>{t('localMonitor.historyClearAll')}</span>
                </button>
              )}
            </div>
            {showHistory && (
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {historyRows.map((row) => (
                  <HistoryRow
                    key={row.run.id}
                    row={row}
                    modelName={modelNameOf(row.run.modelId)}
                    engineName={engineNameOf(row.run.engine)}
                    countersSince={summary?.countersSince}
                    onDelete={(run) => void deleteRun(run)}
                    deleting={deletingId === row.run.id}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {/* Page-level caveats, stated once: where clients point, and the window
            the counters describe (they are process-local, so a restart zeroes
            them while an adopted run keeps serving). */}
        {summary && activeRows.some((row) => row.run.status === 'ready') && (
          <div style={{ display: 'flex', gap: 7, alignItems: 'flex-start', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            <Server size={13} style={{ marginTop: 2, flexShrink: 0 }} />
            <span>{t('localMonitor.clientHint', { port: summary.gatewayPort })}</span>
          </div>
        )}
        {rows.some((row) => (row.stats?.requests ?? 0) > 0) && (
          <div style={{ display: 'flex', gap: 7, alignItems: 'flex-start', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
            <Cpu size={12} style={{ marginTop: 2, flexShrink: 0 }} />
            <span>{t('localMonitor.windowHint')}</span>
          </div>
        )}
      </div>
    </div>
  );
};
