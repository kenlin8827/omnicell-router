import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useLocation, useSearchParams, useNavigate, useNavigationType } from 'react-router-dom';
import {
  X,
  ArrowLeft,
  Download,
  Search,
  Calendar,
  ChevronDown,
  Check,
  Cpu,
  Plug,
  MonitorSmartphone,
  KeyRound,
  Layers,
  Gauge,
  Cable,
  Send,
} from 'lucide-react';
import {
  api,
  type UsageStatsResponse,
  type UsageHeatmapResponse,
  type UsageHeatmapDay,
  type UsageBucketRow,
  type UsageGroupBy,
  type UsageFilters,
  type UsageRow,
  type TraceRecord,
} from '../lib/api';
import { formatCost, formatCostCompact, formatCompactTokens, formatTzLabel, shortId, decodeRate, formatRate, fmtLatency } from '../lib/format';
import { Combobox } from '../components/Combobox';
import { modelIdentityMark } from '../lib/model-options';
import { RefreshControl } from '../components/RefreshControl';
import { UsageStackedBarChart, type StackedChartMetric } from '../components/UsageStackedBarChart';
import { ActivityHeatmap } from '../components/ActivityHeatmap';
import { DimensionMatrixHeatmap } from '../components/DimensionMatrixHeatmap';
import { useI18n } from '../i18n/I18nContext';
import { FONT_MONO } from '../lib/fonts';
import { ICON_SIZE } from '../lib/icon-size';

const REFRESH_INTERVAL_MS = 30_000;
const AUTO_REFRESH_KEY = 'ocr.usage.autoRefresh';
const MODEL_TRACE_LIMIT = 500;
const USAGE_ANONYMOUS_FILTER = '__anonymous__';
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const HEATMAP_SPAN_DAYS = 150;

/** Second entry point for the usage dashboard under Observability. The page
 * component is shared with `/usage`; only the route, nav label and title differ. */
export const USAGE_OBSERVATION_PATH = '/observability/usage';

type RangePreset = '5' | '24' | 'today' | '168' | '720';
type HeatmapMode = 'calendar' | 'matrix';
type DetailTab = 'summary' | 'timeline';

const TIME_RANGE_OPTIONS: { value: RangePreset; labelKey: string; shortKey: string }[] = [
  { value: '5', labelKey: 'overview.range.5h', shortKey: 'usage.rangeShort5h' },
  { value: '24', labelKey: 'overview.range.24h', shortKey: 'usage.rangeShort24h' },
  { value: 'today', labelKey: 'usage.rangeToday', shortKey: 'usage.rangeToday' },
  { value: '168', labelKey: 'overview.range.7d', shortKey: 'usage.rangeShort7d' },
  { value: '720', labelKey: 'usage.range30d', shortKey: 'usage.rangeShort30d' },
];

const DIMENSIONS: { value: UsageGroupBy; labelKey: string; mono: boolean; icon: React.ReactNode }[] = [
  { value: 'model', labelKey: 'usage.dimModel', mono: true, icon: <Cpu size={ICON_SIZE['sm']} /> },
  { value: 'provider', labelKey: 'usage.dimProvider', mono: true, icon: <Plug size={ICON_SIZE['sm']} /> },
  { value: 'client', labelKey: 'usage.dimClient', mono: false, icon: <MonitorSmartphone size={ICON_SIZE['sm']} /> },
  { value: 'key', labelKey: 'usage.dimKey', mono: false, icon: <KeyRound size={ICON_SIZE['sm']} /> },
  { value: 'tier', labelKey: 'usage.dimTier', mono: true, icon: <Layers size={ICON_SIZE['sm']} /> },
  { value: 'effort', labelKey: 'usage.dimEffort', mono: true, icon: <Gauge size={ICON_SIZE['sm']} /> },
  { value: 'wire', labelKey: 'usage.dimWire', mono: true, icon: <Cable size={ICON_SIZE['sm']} /> },
  { value: 'egress', labelKey: 'usage.dimEgress', mono: false, icon: <Send size={ICON_SIZE['sm']} /> },
];
const PRIMARY_DIMS = DIMENSIONS.slice(0, 4);
const EXTRA_DIMS = DIMENSIONS.slice(4);
const DIMENSION_BY_ID = Object.fromEntries(DIMENSIONS.map((d) => [d.value, d])) as Record<
  UsageGroupBy,
  { value: UsageGroupBy; labelKey: string; mono: boolean; icon: React.ReactNode }
>;
const FILTER_DIMS = DIMENSIONS.map((d) => d.value);

const SCOPED_GRID = '64px 64px 30px minmax(90px, 1fr) 56px 56px 60px 86px 52px 44px';
const TH_STYLE: React.CSSProperties = { padding: '10px 14px', whiteSpace: 'normal', overflowWrap: 'break-word' };
const NUM_TH: React.CSSProperties = { ...TH_STYLE, textAlign: 'right' };
const NUM_TD: React.CSSProperties = { padding: '10px 14px', fontFamily: FONT_MONO, textAlign: 'right' };

const isUsageGroupBy = (value: string): value is UsageGroupBy =>
  (FILTER_DIMS as string[]).includes(value);

const isRangePreset = (value: string): value is RangePreset =>
  value === '5' || value === '24' || value === 'today' || value === '168' || value === '720';

const readFilters = (sp: URLSearchParams): UsageFilters => {
  const filters: UsageFilters = {};
  for (const dim of FILTER_DIMS) {
    const value = sp.get(dim);
    if (value) filters[dim] = value;
  }
  return filters;
};

const rowFilterValue = (dim: UsageGroupBy, id: string): string =>
  dim === 'key' && id === '' ? USAGE_ANONYMOUS_FILTER : id;

/** Local calendar midnight epoch-ms for a YYYY-MM-DD date string. */
function parseLocalDayBounds(dateStr: string): { sinceMs: number; untilMs: number } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  const start = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  if (!Number.isFinite(start)) return null;
  return { sinceMs: start, untilMs: new Date(y, m - 1, d + 1).getTime() };
}

function formatLocalYmd(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatBucketSelection(startMs: number, bucketMs: number): string {
  const s = new Date(startMs);
  const ymd = formatLocalYmd(startMs);
  if (bucketMs >= DAY_MS) return ymd;
  const e = new Date(startMs + bucketMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${ymd} ${pad(s.getHours())}:${pad(s.getMinutes())} ~ ${pad(e.getHours())}:${pad(e.getMinutes())}`;
}

/** Resolve the active chart window `[sinceMs, untilMs)` and bucket granularity. */
function computeWindowBounds(
  preset: RangePreset,
  selectedDay: string | null,
): { sinceMs: number; untilMs: number; bucketMs: number } {
  if (selectedDay) {
    const dayBounds = parseLocalDayBounds(selectedDay);
    if (dayBounds) return { ...dayBounds, bucketMs: HOUR_MS };
  }
  const now = Date.now();
  const nextHour = Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS;
  const today = new Date(now);
  const midnight = (daysFromToday: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + daysFromToday).getTime();
  if (preset === '5') {
    return { sinceMs: nextHour - 5 * HOUR_MS, untilMs: nextHour, bucketMs: HOUR_MS };
  }
  if (preset === '24') {
    return { sinceMs: nextHour - 24 * HOUR_MS, untilMs: nextHour, bucketMs: HOUR_MS };
  }
  if (preset === 'today') {
    return { sinceMs: midnight(0), untilMs: midnight(1), bucketMs: HOUR_MS };
  }
  if (preset === '168') {
    return { sinceMs: midnight(-6), untilMs: midnight(1), bucketMs: DAY_MS };
  }
  return { sinceMs: midnight(-29), untilMs: midnight(1), bucketMs: DAY_MS };
}

function escapeCsvCell(value: string | number): string {
  const str = String(value);
  if (/[",\r\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

interface TimelineDetailRow {
  bucketStartMs: number;
  slotLabel: string;
  id: string;
  name: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

export const UsagePage: React.FC = () => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const isObservationEntry = pathname.startsWith(USAGE_OBSERVATION_PATH);
  const basePath = isObservationEntry ? USAGE_OBSERVATION_PATH : '/usage';
  const pageTitleKey = isObservationEntry ? 'nav.usageObservation' : 'nav.usage';
  const [searchParams, setSearchParams] = useSearchParams();
  const searchKey = searchParams.toString();
  const [autoRefresh, setAutoRefresh] = useState(() => {
    try {
      return localStorage.getItem(AUTO_REFRESH_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const [tabVisible, setTabVisible] = useState(() => !document.hidden);
  const [refreshing, setRefreshing] = useState(false);

  const groupByRaw = searchParams.get('groupBy') || '';
  const groupBy: UsageGroupBy = isUsageGroupBy(groupByRaw) ? groupByRaw : 'model';
  const filters = readFilters(searchParams);
  const sessionFilter = searchParams.get('session') || '';
  const modelFilter = searchParams.get('modelId') || '';
  const selectedDay = searchParams.get('day') || null;
  const rangeParam = searchParams.get('range') || '';
  const [rangePreset, setRangePreset] = useState<RangePreset>(isRangePreset(rangeParam) ? rangeParam : '24');

  // Optional bucket drill-down (clicking a bar or matrix cell narrows the KPI
  // cards and details to `[selectedBucketMs, selectedBucketMs + bucketMs)`).
  const bucketParamRaw = searchParams.get('bucket');
  const initialBucketMs = bucketParamRaw && Number.isFinite(Number(bucketParamRaw)) ? Number(bucketParamRaw) : null;
  const [selectedBucketMs, setSelectedBucketMs] = useState<number | null>(initialBucketMs);
  const [chartMetric, setChartMetric] = useState<StackedChartMetric>('tokens');
  const [heatmapMode, setHeatmapMode] = useState<HeatmapMode>('calendar');
  const [detailTab, setDetailTab] = useState<DetailTab>('summary');
  const [searchQuery, setSearchQuery] = useState('');
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [moreMenuOpen]);

  // Sync bucket/range when URL deep-links arrive (e.g. clicking a bar on Overview).
  useEffect(() => {
    const sp = new URLSearchParams(searchKey);
    const bRaw = sp.get('bucket');
    if (bRaw && Number.isFinite(Number(bRaw))) {
      setSelectedBucketMs(Number(bRaw));
    }
    const r = sp.get('range') || '';
    if (isRangePreset(r)) setRangePreset(r);
  }, [searchKey]);

  const [chartData, setChartData] = useState<UsageStatsResponse | null>(null);
  const [detailData, setDetailData] = useState<UsageStatsResponse | null>(null);
  const [heatmap, setHeatmap] = useState<UsageHeatmapResponse | null>(null);
  const [heatmapLoading, setHeatmapLoading] = useState(true);
  const [loading, setLoading] = useState(true);
  const [scopedTraces, setScopedTraces] = useState<TraceRecord[]>([]);
  const chartSequence = useRef(0);
  const detailSequence = useRef(0);
  const heatmapSequence = useRef(0);
  const tracesSequence = useRef(0);

  const scoped = Boolean(sessionFilter || modelFilter);
  const tzOffsetMin = useMemo(() => new Date().getTimezoneOffset(), []);

  // Unified dimension drives all three elements: stacked bar chart, dimension
  // matrix heatmap, and details tables.
  const seriesBy: UsageGroupBy = groupBy;

  const windowBounds = useMemo(
    () => computeWindowBounds(rangePreset, selectedDay),
    [rangePreset, selectedDay],
  );

  // Scoped per-request traces (session or model deep link).
  const loadScopedTraces = useCallback(async () => {
    const sequence = ++tracesSequence.current;
    if (!sessionFilter && !modelFilter) {
      setScopedTraces([]);
      return;
    }
    try {
      const bounds = computeWindowBounds(rangePreset, selectedDay);
      const tr = sessionFilter
        ? await api.getSessionTraces(sessionFilter)
        : await api.getTracesByModel(modelFilter, bounds.sinceMs, MODEL_TRACE_LIMIT, bounds.untilMs);
      if (sequence === tracesSequence.current) {
        setScopedTraces(tr);
      }
    } catch (err) {
      console.error('[Usage] scoped traces failed:', err);
    }
  }, [sessionFilter, modelFilter, rangePreset, selectedDay]);

  useEffect(() => {
    void loadScopedTraces();
    return () => {
      tracesSequence.current++;
    };
  }, [loadScopedTraces]);

  // Main window fetch (feeds the stacked bar chart, matrix heatmap, timeline
  // detail rows, and — when no single bar is selected — the KPI cards & summary table).
  const loadChartWindow = useCallback(async () => {
    const sequence = ++chartSequence.current;
    const sp = new URLSearchParams(searchKey);
    const activeGroupRaw = sp.get('groupBy') || '';
    const activeGroupBy: UsageGroupBy = isUsageGroupBy(activeGroupRaw) ? activeGroupRaw : 'model';
    const activeFilters = readFilters(sp);
    const sessionId = sp.get('session') || '';
    const modelId = sp.get('modelId') || '';
    if (sessionId) activeFilters.session = sessionId;
    if (modelId) activeFilters.model = modelId;
    const activeDay = sp.get('day') || null;
    const bounds = computeWindowBounds(rangePreset, activeDay);

    try {
      const res = await api.getUsageStats(
        sessionId ? undefined : bounds.sinceMs,
        sessionId ? undefined : bounds.bucketMs,
        {
          untilMs: sessionId ? undefined : bounds.untilMs,
          groupBy: activeGroupBy,
          seriesBy: sessionId ? undefined : activeGroupBy,
          tzOffsetMin,
          filters: activeFilters,
        },
      );
      if (sequence === chartSequence.current) setChartData(res);
    } catch (err) {
      console.error('[Usage] refresh failed:', err);
    } finally {
      if (sequence === chartSequence.current) setLoading(false);
    }
  }, [rangePreset, searchKey, tzOffsetMin]);

  // Narrowed detail fetch when a specific bar/slot is selected.
  const loadBucketDetail = useCallback(async () => {
    const sequence = ++detailSequence.current;
    if (selectedBucketMs === null || scoped) {
      setDetailData(null);
      return;
    }
    const sp = new URLSearchParams(searchKey);
    const activeGroupRaw = sp.get('groupBy') || '';
    const activeGroupBy: UsageGroupBy = isUsageGroupBy(activeGroupRaw) ? activeGroupRaw : 'model';
    const activeFilters = readFilters(sp);
    const activeDay = sp.get('day') || null;
    const bounds = computeWindowBounds(rangePreset, activeDay);
    try {
      const res = await api.getUsageStats(selectedBucketMs, undefined, {
        untilMs: selectedBucketMs + bounds.bucketMs,
        groupBy: activeGroupBy,
        tzOffsetMin,
        filters: activeFilters,
      });
      if (sequence === detailSequence.current) setDetailData(res);
    } catch (err) {
      console.error('[Usage] bucket detail failed:', err);
    }
  }, [selectedBucketMs, scoped, searchKey, rangePreset, tzOffsetMin]);

  // Independent calendar heatmap fetch (ignores date range, respects all dimension filters).
  const loadHeatmap = useCallback(async () => {
    const sequence = ++heatmapSequence.current;
    if (scoped) return;
    const sp = new URLSearchParams(searchKey);
    const activeFilters = readFilters(sp);
    try {
      const res = await api.getUsageHeatmap({
        days: HEATMAP_SPAN_DAYS,
        tzOffsetMin,
        filters: activeFilters,
      });
      if (sequence === heatmapSequence.current) setHeatmap(res);
    } catch (err) {
      console.error('[Usage] heatmap refresh failed:', err);
    } finally {
      if (sequence === heatmapSequence.current) setHeatmapLoading(false);
    }
  }, [scoped, searchKey, tzOffsetMin]);

  useEffect(() => {
    loadChartWindow();
    return () => { chartSequence.current++; };
  }, [loadChartWindow]);

  useEffect(() => {
    loadBucketDetail();
    return () => { detailSequence.current++; };
  }, [loadBucketDetail]);

  useEffect(() => {
    loadHeatmap();
    return () => { heatmapSequence.current++; };
  }, [loadHeatmap]);

  const refreshAll = useCallback(async (silent = false) => {
    if (!silent) setRefreshing(true);
    try {
      await Promise.all([loadChartWindow(), loadBucketDetail(), loadHeatmap(), loadScopedTraces()]);
    } finally {
      if (!silent) setRefreshing(false);
    }
  }, [loadChartWindow, loadBucketDetail, loadHeatmap, loadScopedTraces]);

  useEffect(() => {
    try {
      localStorage.setItem(AUTO_REFRESH_KEY, autoRefresh ? '1' : '0');
    } catch {
      /* storage unavailable — the switch just won't persist */
    }
  }, [autoRefresh]);

  // Polling stops while the tab is hidden and catches up as soon as it is
  // visible again, so a background tab neither wastes requests nor shows a
  // stale dashboard on return.
  useEffect(() => {
    const onVisibility = () => {
      const visible = !document.hidden;
      setTabVisible(visible);
      if (visible && autoRefresh) void refreshAll(true);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [autoRefresh, refreshAll]);

  useEffect(() => {
    if (!autoRefresh || !tabVisible) return;
    const timer = setInterval(() => {
      void loadChartWindow();
      void loadBucketDetail();
      void loadScopedTraces();
    }, REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [autoRefresh, tabVisible, loadChartWindow, loadBucketDetail, loadScopedTraces]);

  useEffect(() => {
    if (!autoRefresh || !tabVisible) return;
    const timer = setInterval(() => void loadHeatmap(), REFRESH_INTERVAL_MS * 2);
    return () => clearInterval(timer);
  }, [autoRefresh, tabVisible, loadHeatmap]);

  // Effective detail dataset: selected slot when active, otherwise the full window.
  const activeData = selectedBucketMs !== null && detailData ? detailData : chartData;
  const rawRows = activeData?.rows ?? [];
  const totals = activeData?.totals;
  const chartBuckets = chartData?.buckets ?? [];
  const chartSeries = chartData?.series ?? [];

  const chartWindowTotal = useMemo(() => {
    if (!chartData) return 0;
    return chartMetric === 'requests'
      ? chartData.totals.requests
      : chartData.totals.inputTokens + chartData.totals.outputTokens;
  }, [chartData, chartMetric]);
  const chartAvg = chartBuckets.length > 0 ? chartWindowTotal / chartBuckets.length : 0;

  const latestActiveDay = useMemo(() => {
    const days = heatmap?.days ?? [];
    for (let i = days.length - 1; i >= 0; i--) {
      if (days[i].totalTokens > 0 || days[i].requests > 0) return days[i];
    }
    return null;
  }, [heatmap]);

  const formatDimName = useCallback(
    (dim: UsageGroupBy, id: string, name: string): string => {
      if (dim === 'key') return id ? name : t('usage.anonymous');
      if (dim === 'client') {
        return id === 'unknown' ? t('sessions.clientOther') : name;
      }
      if (dim === 'egress') {
        if (id === 'direct') return t('usage.egressDirect');
        if (id === 'proxy') return t('usage.egressProxy');
        if (id === 'unknown') return t('usage.unknown');
      }
      return id === 'unknown' ? t('usage.unknown') : name;
    },
    [t],
  );

  const labelForActiveDim = useCallback(
    (id: string, name: string) => formatDimName(groupBy, id, name),
    [formatDimName, groupBy],
  );

  const rowName = useCallback(
    (dim: UsageGroupBy, row: UsageRow): string => formatDimName(dim, row.id, row.name),
    [formatDimName],
  );

  const rows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return rawRows;
    return rawRows.filter((r) => {
      const name = rowName(groupBy, r).toLowerCase();
      return name.includes(q) || r.id.toLowerCase().includes(q);
    });
  }, [rawRows, searchQuery, groupBy, rowName]);

  // Per-time-slot x dimension breakdown rows (reuses `chartBuckets` with zero extra fetch).
  const timelineRows = useMemo<TimelineDetailRow[]>(() => {
    const sourceBuckets =
      selectedBucketMs !== null
        ? chartBuckets.filter((b) => b.bucketStartMs === selectedBucketMs)
        : [...chartBuckets].reverse();
    const q = searchQuery.trim().toLowerCase();
    const out: TimelineDetailRow[] = [];
    for (const b of sourceBuckets) {
      if (!b.breakdown || b.breakdown.length === 0) continue;
      const slotLabel = formatBucketSelection(b.bucketStartMs, windowBounds.bucketMs);
      for (const seg of b.breakdown) {
        if (seg.requests <= 0 && seg.inputTokens <= 0 && seg.outputTokens <= 0) continue;
        const display = formatDimName(groupBy, seg.id, seg.name);
        if (
          q &&
          !display.toLowerCase().includes(q) &&
          !seg.id.toLowerCase().includes(q) &&
          !slotLabel.toLowerCase().includes(q)
        ) {
          continue;
        }
        out.push({
          bucketStartMs: b.bucketStartMs,
          slotLabel,
          id: seg.id,
          name: display,
          requests: seg.requests,
          inputTokens: seg.inputTokens,
          outputTokens: seg.outputTokens,
          cachedTokens: seg.cachedTokens,
        });
      }
    }
    return out;
  }, [chartBuckets, selectedBucketMs, windowBounds.bucketMs, groupBy, formatDimName, searchQuery]);

  const rowSub = (dim: UsageGroupBy, row: UsageRow): string | undefined => {
    if (dim === 'key') return row.id ? shortId(row.id) : undefined;
    if (dim === 'client' || dim === 'egress') return row.id;
    if (dim === 'tier' && totals && totals.requests > 0) {
      return t('usage.shareOfRequests', { pct: ((row.requests / totals.requests) * 100).toFixed(1) });
    }
    return undefined;
  };

  const filterLabel = (dim: UsageGroupBy, value: string): string => {
    if (dim === 'key' && value === USAGE_ANONYMOUS_FILTER) return t('usage.anonymous');
    if (dim === 'key') {
      const keyRow = activeData?.keys.find((r) => r.id === value);
      if (keyRow) return keyRow.id ? keyRow.name : t('usage.anonymous');
    }
    const row = activeData?.rows.find((r) => r.id === value);
    if (row) return rowName(dim, row);
    if (value === 'unknown') return t('usage.unknown');
    if (dim === 'egress' && value === 'direct') return t('usage.egressDirect');
    if (dim === 'egress' && value === 'proxy') return t('usage.egressProxy');
    return value;
  };

  const setGroupBy = (value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value === 'model') next.delete('groupBy');
    else next.set('groupBy', value);
    setSearchParams(next, { replace: true });
  };

  const handleRangeChange = (value: string) => {
    if (!isRangePreset(value)) return;
    setRangePreset(value);
    setSelectedBucketMs(null);
    const next = new URLSearchParams(searchParams);
    next.delete('day');
    next.delete('bucket');
    next.set('range', value);
    setSearchParams(next, { replace: true });
  };

  const handleSelectHeatmapDay = (day: UsageHeatmapDay) => {
    const next = new URLSearchParams(searchParams);
    next.delete('bucket');
    setSelectedBucketMs(null);
    if (selectedDay === day.date) {
      next.delete('day');
    } else {
      next.set('day', day.date);
    }
    setSearchParams(next, { replace: true });
  };

  const handleSelectBar = (bucket: UsageBucketRow) => {
    const next = new URLSearchParams(searchParams);
    if (selectedBucketMs === bucket.bucketStartMs) {
      setSelectedBucketMs(null);
      next.delete('bucket');
    } else {
      setSelectedBucketMs(bucket.bucketStartMs);
      next.set('bucket', String(bucket.bucketStartMs));
    }
    setSearchParams(next, { replace: true });
  };

  const handleSelectMatrixCell = (bucket: UsageBucketRow, itemId: string) => {
    const next = new URLSearchParams(searchParams);
    const value = rowFilterValue(groupBy, itemId);
    const sameBucket = selectedBucketMs === bucket.bucketStartMs;
    const sameItem = next.get(groupBy) === value;
    if (sameBucket && sameItem) {
      setSelectedBucketMs(null);
      next.delete('bucket');
      next.delete(groupBy);
    } else {
      setSelectedBucketMs(bucket.bucketStartMs);
      next.set('bucket', String(bucket.bucketStartMs));
      next.set(groupBy, value);
    }
    setSearchParams(next, { replace: true });
  };

  const handleDrillIntoDayHours = (dayStartMs: number) => {
    const ymd = formatLocalYmd(dayStartMs);
    const next = new URLSearchParams(searchParams);
    next.set('day', ymd);
    next.delete('bucket');
    setSelectedBucketMs(null);
    setSearchParams(next, { replace: true });
  };

  const clearTimeSelection = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('bucket');
    setSelectedBucketMs(null);
    setSearchParams(next, { replace: true });
  };

  const clearDaySelection = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('day');
    next.delete('bucket');
    setSelectedBucketMs(null);
    setSearchParams(next, { replace: true });
  };

  const removeParam = (param: string) => {
    const next = new URLSearchParams(searchParams);
    next.delete(param);
    setSearchParams(next, { replace: true });
  };

  const toggleFilter = (dim: UsageGroupBy, id: string) => {
    const next = new URLSearchParams(searchParams);
    const value = rowFilterValue(dim, id);
    if (next.get(dim) === value) next.delete(dim);
    else next.set(dim, value);
    setSearchParams(next, { replace: true });
  };

  const clearFilter = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('session');
    next.delete('modelId');
    for (const dim of FILTER_DIMS) next.delete(dim);
    setSearchParams(next, { replace: true });
  };

  const handleExportCsv = () => {
    const lines: string[] = [];
    if (detailTab === 'timeline') {
      const header = [
        t('usage.colTimeSlot'),
        t(DIMENSION_BY_ID[groupBy].labelKey),
        'ID',
        t('usage.thRequests'),
        t('sessions.thTokensIn'),
        t('sessions.thTokensOut'),
        t('sessions.thTokensCached'),
        `${t('usage.colCacheHitRate')} (%)`,
      ];
      lines.push(header.map(escapeCsvCell).join(','));
      for (const r of timelineRows) {
        const hitPct = r.inputTokens > 0 ? ((r.cachedTokens / r.inputTokens) * 100).toFixed(1) : '0.0';
        lines.push(
          [
            r.slotLabel,
            r.name,
            r.id,
            r.requests,
            r.inputTokens,
            r.outputTokens,
            r.cachedTokens,
            hitPct,
          ]
            .map(escapeCsvCell)
            .join(','),
        );
      }
    } else {
      const header = [
        t(DIMENSION_BY_ID[groupBy].labelKey),
        'ID',
        t('usage.thRequests'),
        t('sessions.thTokensIn'),
        t('sessions.thTokensOut'),
        t('sessions.thTokensCached'),
        `${t('overview.cacheRate')} (%)`,
        t('sessions.thCost'),
        `${t('usage.thAvgMs')} (ms)`,
        t('usage.thToks'),
        t('usage.thDegraded'),
      ];
      lines.push(header.map(escapeCsvCell).join(','));
      for (const r of rows) {
        const hitPct = r.inputTokens > 0 ? ((r.cachedTokens / r.inputTokens) * 100).toFixed(1) : '0.0';
        const avgMs = r.requests > 0 ? Math.round(r.latencyMsSum / r.requests) : 0;
        const tps = decodeRate(r.genOutputTokens, r.genMsSum);
        lines.push(
          [
            rowName(groupBy, r),
            r.id,
            r.requests,
            r.inputTokens,
            r.outputTokens,
            r.cachedTokens,
            hitPct,
            r.costUsd.toFixed(6),
            avgMs,
            tps !== null ? tps.toFixed(1) : '',
            r.degradedRequests,
          ]
            .map(escapeCsvCell)
            .join(','),
        );
      }
    }
    const blob = new Blob([`\uFEFF${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const tag = selectedDay ?? `${rangePreset}h`;
    a.download = `ocr-usage-${groupBy}-${detailTab}-${tag}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const toksRate = decodeRate(totals?.genOutputTokens ?? 0, totals?.genMsSum ?? 0);
  const activeFilters = DIMENSIONS.filter((d) => typeof filters[d.value] === 'string' && filters[d.value] !== '');
  const hasFilter = Boolean(sessionFilter || modelFilter || activeFilters.length > 0);
  const chipCount = (sessionFilter ? 1 : 0) + (modelFilter ? 1 : 0) + activeFilters.length;
  const activeDimFilterId = filters[groupBy]
    ? filters[groupBy] === USAGE_ANONYMOUS_FILTER
      ? ''
      : filters[groupBy]!
    : null;
  const activeDimLabel = t(DIMENSION_BY_ID[groupBy].labelKey);
  const dimCounts = activeData?.dimensionCounts ?? chartData?.dimensionCounts;
  const activeExtraDim = EXTRA_DIMS.find((d) => d.value === groupBy) ?? null;

  const cards: { label: string; value: string; color: string; tip?: string; sub?: string }[] = totals
    ? [
        {
          label: t('usage.thRequests'),
          value: totals.requests.toLocaleString(),
          color: 'var(--accent-emerald)',
          sub: selectedBucketMs !== null
            ? t('usage.selectedSlotCard')
            : hasFilter
              ? t('usage.filteredCard')
              : t('usage.windowTotalCard'),
        },
        {
          label: t('sessions.thTokensIn'),
          value: totals.inputTokens.toLocaleString(),
          color: 'var(--text-main)',
          sub:
            totals.inputTokens > 0
              ? t('sessions.cacheHitRate', { pct: ((totals.cachedTokens / totals.inputTokens) * 100).toFixed(1) })
              : undefined,
        },
        {
          label: t('sessions.thTokensOut'),
          value: totals.outputTokens.toLocaleString(),
          color: 'var(--text-main)',
          sub: t('usage.outputHint'),
        },
        {
          label: t('sessions.thCost'),
          value: totals.unpricedRequests > 0 ? `≥ ${formatCostCompact(totals.costUsd)}` : formatCostCompact(totals.costUsd),
          color: totals.unpricedRequests > 0 ? 'var(--text-dim)' : 'var(--accent-amber)',
          tip: `${formatCost(totals.costUsd)} · ${totals.unpricedRequests > 0 ? t('sessions.costUnknownTip') : t('usage.costHint')}`,
          sub: t('usage.costHint'),
        },
        {
          label: t('overview.avgLatency'),
          value: totals.requests > 0 ? fmtLatency(totals.avgLatencyMs) : '—',
          tip: totals.requests > 0 ? `${totals.avgLatencyMs} ms` : undefined,
          color: totals.requests > 0 ? 'var(--text-main)' : 'var(--text-dim)',
        },
        {
          label: t('usage.thToks'),
          value: formatRate(toksRate),
          color: 'var(--text-dim)',
          tip: t('usage.toksTip'),
        },
      ]
    : [];

  const navigationType = useNavigationType();
  const canGoBack = hasFilter && (navigationType === 'PUSH' || window.history.length > 1);
  const isHourlyChart = windowBounds.bucketMs < DAY_MS;
  const exportCount = detailTab === 'timeline' ? timelineRows.length : rows.length;

  return (
    <div className="usage-page" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <section className="page-intro">
        <div className="page-intro-copy">
          <div className="page-title-row">
            {canGoBack && (
              <button
                type="button"
                className="app-icon-button"
                onClick={() => navigate(-1)}
                title={t('usage.back')}
                aria-label={t('usage.back')}
              >
                <ArrowLeft size={ICON_SIZE['md']} />
              </button>
            )}
            <h1>{sessionFilter ? t('usage.sessionTitle') : modelFilter ? t('usage.modelTitle') : t(pageTitleKey)}</h1>
            {selectedDay && !sessionFilter && (
              <span className="active-filter">
                <Calendar size={ICON_SIZE['xs']} style={{ color: 'var(--accent)' }} />
                {selectedDay}
                <button
                  type="button"
                  aria-label={t('usage.clearDay')}
                  title={t('usage.clearDay')}
                  onClick={clearDaySelection}
                >
                  <X size={ICON_SIZE['xs']} />
                </button>
              </span>
            )}
            {hasFilter && (
              <>
                {sessionFilter && (
                  <span className="active-filter">
                    {shortId(sessionFilter)}
                    <button
                      type="button"
                      aria-label={t('usage.clearFilter')}
                      title={t('usage.clearFilter')}
                      onClick={() => removeParam('session')}
                    >
                      <X size={ICON_SIZE['xs']} />
                    </button>
                  </span>
                )}
                {modelFilter && (
                  <span className="active-filter">
                    {modelFilter}
                    <button
                      type="button"
                      aria-label={t('usage.clearFilter')}
                      title={t('usage.clearFilter')}
                      onClick={() => removeParam('modelId')}
                    >
                      <X size={ICON_SIZE['xs']} />
                    </button>
                  </span>
                )}
                {activeFilters.map((d) => (
                  <span key={d.value} className="active-filter">
                    <span style={{ color: 'var(--text-dim)' }}>{t(d.labelKey)}</span>
                    {filterLabel(d.value, filters[d.value] ?? '')}
                    <button
                      type="button"
                      aria-label={t('usage.clearFilter')}
                      title={t('usage.clearFilter')}
                      onClick={() => removeParam(d.value)}
                    >
                      <X size={ICON_SIZE['xs']} />
                    </button>
                  </span>
                ))}
                {chipCount > 1 && (
                  <button
                    type="button"
                    className="app-icon-button"
                    onClick={clearFilter}
                    title={t('usage.clearFilter')}
                    aria-label={t('usage.clearFilter')}
                  >
                    <X size={ICON_SIZE['sm']} />
                  </button>
                )}
              </>
            )}
          </div>
          <p>{t('usage.pageSubtitle')}</p>
        </div>
        <div className="page-intro-actions">
          {scoped && !sessionFilter && (
            <>
              <span className="page-control-label" title={t('usage.windowRetentionTip')}>
                {t('overview.rangeLabel')}
              </span>
              <Combobox
                value={rangePreset}
                onChange={handleRangeChange}
                options={TIME_RANGE_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) }))}
                style={{ fontSize: 'var(--text-sm)', padding: '6px 10px', width: '140px' }}
              />
            </>
          )}
          <RefreshControl
            size="md"
            autoRefresh={autoRefresh}
            onAutoRefreshChange={setAutoRefresh}
            autoLabel={t('usage.autoRefresh')}
            autoHint={t('usage.autoHint')}
            refreshLabel={t('usage.refresh')}
            onRefresh={() => { void refreshAll(); }}
            loading={loading || refreshing}
          />
        </div>
      </section>

      {/* Unified toolbar: 4 core dimension tabs + More dropdown (left) + quick time range (right) */}
      {!scoped && (
        <div className="usage-toolbar">
          <div
            className="seg-toggle usage-dim-tabs"
            role="tablist"
            aria-label={t('usage.dimensionBarLabel')}
            onKeyDown={(e) => {
              const idx = PRIMARY_DIMS.findIndex((d) => d.value === groupBy);
              if (idx < 0) return;
              let nextIdx = -1;
              if (e.key === 'ArrowRight') nextIdx = (idx + 1) % PRIMARY_DIMS.length;
              else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + PRIMARY_DIMS.length) % PRIMARY_DIMS.length;
              else if (e.key === 'Home') nextIdx = 0;
              else if (e.key === 'End') nextIdx = PRIMARY_DIMS.length - 1;
              if (nextIdx >= 0) {
                e.preventDefault();
                const nextDim = PRIMARY_DIMS[nextIdx].value;
                setGroupBy(nextDim);
                e.currentTarget.querySelector<HTMLButtonElement>(`[data-dim="${nextDim}"]`)?.focus();
              }
            }}
          >
            {PRIMARY_DIMS.map((d) => {
              const active = groupBy === d.value;
              const count = dimCounts?.[d.value];
              return (
                <button
                  key={d.value}
                  type="button"
                  role="tab"
                  data-dim={d.value}
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  className="usage-dim-tab"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setGroupBy(d.value);
                  }}
                >
                  {d.icon}
                  <span>{t(d.labelKey)}</span>
                  {typeof count === 'number' && count > 0 && (
                    <span className="usage-dim-count">{count}</span>
                  )}
                </button>
              );
            })}

            <div className="usage-more-wrap" ref={moreMenuRef}>
              <button
                type="button"
                role="tab"
                aria-selected={Boolean(activeExtraDim)}
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                className="usage-dim-tab"
                onClick={() => setMoreMenuOpen((open) => !open)}
              >
                {activeExtraDim ? activeExtraDim.icon : null}
                <span>{activeExtraDim ? t(activeExtraDim.labelKey) : t('usage.moreDimensions')}</span>
                {activeExtraDim && typeof dimCounts?.[activeExtraDim.value] === 'number' && dimCounts[activeExtraDim.value] > 0 && (
                  <span className="usage-dim-count">{dimCounts[activeExtraDim.value]}</span>
                )}
                <ChevronDown
                  size={ICON_SIZE['sm']}
                  style={{
                    transition: 'transform 0.14s ease',
                    transform: moreMenuOpen ? 'rotate(180deg)' : undefined,
                  }}
                />
              </button>

              {moreMenuOpen && (
                <div className="usage-more-menu" role="menu" aria-label={t('usage.moreDimensions')}>
                  {EXTRA_DIMS.map((d) => {
                    const selected = groupBy === d.value;
                    const count = dimCounts?.[d.value];
                    return (
                      <button
                        key={d.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        className={`usage-more-item${selected ? ' is-active' : ''}`}
                        onClick={() => {
                          setGroupBy(d.value);
                          setMoreMenuOpen(false);
                        }}
                      >
                        <span className="usage-more-item-main">
                          {d.icon}
                          <span>{t(d.labelKey)}</span>
                        </span>
                        <span className="usage-more-item-meta">
                          {typeof count === 'number' && count > 0 && (
                            <span className="usage-dim-count">{count}</span>
                          )}
                          {selected && <Check size={ICON_SIZE['sm']} />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="usage-toolbar-range" title={t('usage.windowRetentionTip')}>
            <div className="seg-toggle" role="group" aria-label={t('overview.rangeLabel')}>
              {TIME_RANGE_OPTIONS.map((o) => {
                const active = !selectedDay && rangePreset === o.value;
                return (
                  <button
                    key={o.value}
                    type="button"
                    aria-pressed={active}
                    title={t(o.labelKey)}
                    onClick={() => handleRangeChange(o.value)}
                  >
                    {t(o.shortKey)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Top unified analytics card: stacked bar chart (left) | vertical divider | heatmap (right) */}
      {!scoped && (
        <div className="card usage-analytics-panel">
          <div className="usage-analytics-pane">
            <div className="usage-chart-header">
              <div>
                <div className="card-title" style={{ marginBottom: 2 }}>
                  <span>
                    {isHourlyChart ? t('usage.hourlyTitle') : t('usage.dailyTitle')}
                    {selectedDay ? ` · ${selectedDay}` : ''}
                  </span>
                </div>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                  {t('usage.chartStackedBy', { dim: t(DIMENSION_BY_ID[seriesBy].labelKey) })}
                  {' · '}
                  {formatTzLabel(tzOffsetMin)}
                  {' · '}
                  {t('usage.chartClickHint')}
                </div>
              </div>
              <div className="usage-chart-header-right">
                <div className="usage-chart-headline">
                  <span className="usage-chart-stat" title={chartWindowTotal.toLocaleString()}>
                    <strong>{formatCompactTokens(chartWindowTotal)}</strong>{' '}
                    {t('usage.chartTotalLabel')}
                  </span>
                  <span className="usage-chart-stat-sep" aria-hidden="true" />
                  <span className="usage-chart-stat" title={Math.round(chartAvg).toLocaleString()}>
                    <strong>{formatCompactTokens(chartAvg)}</strong>{' '}
                    {isHourlyChart ? t('usage.chartHourlyAvg') : t('usage.chartDailyAvg')}
                  </span>
                </div>
                <div className="usage-chart-controls">
                  <div className="seg-toggle" role="group" aria-label={t('usage.chartMetricLabel')}>
                    <button
                      type="button"
                      aria-pressed={chartMetric === 'tokens'}
                      onClick={() => setChartMetric('tokens')}
                    >
                      {t('usage.metricTokens')}
                    </button>
                    <button
                      type="button"
                      aria-pressed={chartMetric === 'requests'}
                      onClick={() => setChartMetric('requests')}
                    >
                      {t('usage.thRequests')}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {loading && chartBuckets.length === 0 ? (
              <div style={{ padding: '48px 0', textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>
                {t('common.loading')}
              </div>
            ) : (
              <UsageStackedBarChart
                buckets={chartBuckets}
                series={chartSeries}
                bucketMs={windowBounds.bucketMs}
                metric={chartMetric}
                selectedBucketMs={selectedBucketMs}
                onSelectBucket={handleSelectBar}
                labelFor={labelForActiveDim}
                activeSeriesId={activeDimFilterId}
                onSelectSeriesItem={(id) => toggleFilter(groupBy, id)}
                height={208}
                legendPlacement="footer"
                footerHint={null}
                emptyOverlay={
                  <>
                    <span>{t('usage.chartEmptyRange')}</span>
                    {latestActiveDay && latestActiveDay.date !== selectedDay && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => handleSelectHeatmapDay(latestActiveDay)}
                      >
                        {t('usage.jumpLatestActiveDay', { date: latestActiveDay.date })}
                      </button>
                    )}
                  </>
                }
              />
            )}
          </div>

          <div className="usage-analytics-pane usage-analytics-pane--side">
            <div className="usage-heatmap-head">
              <div>
                <div className="card-title" style={{ marginBottom: 2 }}>
                  <span>{t('usage.heatmapTitle')}</span>
                </div>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                  {heatmapMode === 'calendar'
                    ? t('usage.heatmapDesc')
                    : t('usage.matrixDesc', { dim: activeDimLabel })}
                </div>
              </div>
              <div className="seg-toggle" role="group" aria-label={t('usage.heatmapTitle')}>
                <button
                  type="button"
                  aria-pressed={heatmapMode === 'calendar'}
                  onClick={() => setHeatmapMode('calendar')}
                >
                  {t('usage.heatmapModeCalendar')}
                </button>
                <button
                  type="button"
                  aria-pressed={heatmapMode === 'matrix'}
                  onClick={() => setHeatmapMode('matrix')}
                >
                  {t('usage.heatmapModeMatrix', { dim: activeDimLabel })}
                </button>
              </div>
            </div>

            {heatmapMode === 'calendar' ? (
              <ActivityHeatmap
                heatmap={heatmap}
                loading={heatmapLoading}
                selectedDate={selectedDay}
                onSelectDay={handleSelectHeatmapDay}
                hideHeader
              />
            ) : (
              <DimensionMatrixHeatmap
                buckets={chartBuckets}
                series={chartSeries}
                bucketMs={windowBounds.bucketMs}
                metric={chartMetric}
                labelFor={labelForActiveDim}
                selectedBucketMs={selectedBucketMs}
                activeItemId={activeDimFilterId}
                onSelectCell={handleSelectMatrixCell}
                onSelectItem={(id) => toggleFilter(groupBy, id)}
              />
            )}
          </div>
        </div>
      )}

      {/* Active bar/cell-selection banner linking chart & heatmap <-> details */}
      {!scoped && selectedBucketMs !== null && (
        <div className="usage-selection-banner" role="status">
          <span>
            {t('usage.showingSlot', {
              slot: formatBucketSelection(selectedBucketMs, windowBounds.bucketMs),
            })}
          </span>
          <div className="usage-selection-actions">
            {!isHourlyChart && (
              <button
                type="button"
                className="usage-link-btn"
                onClick={() => handleDrillIntoDayHours(selectedBucketMs)}
              >
                {t('usage.inspectHourly')}
              </button>
            )}
            <button type="button" className="usage-link-btn" onClick={clearTimeSelection}>
              {t('usage.useWindowRange')}
            </button>
          </div>
        </div>
      )}

      <div className="usage-metric-grid">
        {cards.map((c) => (
          <div key={c.label} className="card usage-metric" title={c.tip}>
            <div className="usage-metric-label">{c.label}</div>
            <div className="usage-metric-value" style={{ color: c.color }}>
              {c.value}
            </div>
            {c.sub && <div className="usage-metric-sub">{c.sub}</div>}
          </div>
        ))}
      </div>

      {scoped ? (
        <div className="card usage-details-card" style={{ padding: 0, display: 'flex', flexDirection: 'column' }}>
          {modelFilter && scopedTraces.length >= MODEL_TRACE_LIMIT && (
            <div style={{ padding: '10px 20px', borderBottom: '1px solid var(--divider)', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
              {t('usage.scopedTruncated', { n: MODEL_TRACE_LIMIT })}
            </div>
          )}
          {scopedTraces.length === 0 ? (
            <div style={{ padding: '48px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-md)' }}>
              {t('usage.empty')}
            </div>
          ) : (
            <div style={{ padding: '0 20px', flex: '1 1 auto', display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }}>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: SCOPED_GRID,
                  columnGap: '8px',
                  rowGap: '6px',
                  fontSize: 'var(--text-xs)',
                  fontFamily: FONT_MONO,
                  padding: '16px 0 6px',
                  flexShrink: 0,
                }}
              >
                {[
                  t('sessions.colStart'),
                  t('sessions.colEnd'),
                  '#',
                  t('sessions.colModel'),
                  t('sessions.colIn'),
                  t('sessions.colOut'),
                  t('sessions.colCached'),
                  t('sessions.colCost'),
                  t('sessions.colMs'),
                  t('usage.thToks'),
                ].map((label, i) => (
                  <span key={i} style={{ color: 'var(--text-dim)', fontSize: 'var(--text-2xs)', fontWeight: 'var(--font-medium)', textTransform: 'uppercase' }}>
                    {label}
                  </span>
                ))}
              </div>
              <div style={{ overflowY: 'auto', flex: '1 1 auto', minHeight: 0, padding: '6px 0 16px' }}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: SCOPED_GRID,
                    columnGap: '8px',
                    rowGap: '6px',
                    fontSize: 'var(--text-xs)',
                    fontFamily: FONT_MONO,
                  }}
                >
                  {scopedTraces.map((tr) => (
                    <React.Fragment key={tr.requestId}>
                      <span style={{ color: 'var(--text-dim)' }}>{new Date(tr.timestamp).toLocaleTimeString()}</span>
                      <span style={{ color: 'var(--text-dim)' }}>
                        {new Date(tr.timestamp + tr.execution.latencyMs).toLocaleTimeString()}
                      </span>
                      <span style={{ color: 'var(--text-dim)' }}>#{tr.requestNumber}</span>
                      <span
                        role={sessionFilter ? 'button' : undefined}
                        tabIndex={sessionFilter ? 0 : undefined}
                        onKeyDown={
                          sessionFilter
                            ? (e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  navigate(`${basePath}?modelId=${encodeURIComponent(tr.execution.modelUsed)}`);
                                }
                              }
                            : undefined
                        }
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          minWidth: 0,
                          color: 'var(--text-main)',
                          cursor: sessionFilter ? 'pointer' : 'default',
                          textDecoration: sessionFilter ? 'underline' : 'none',
                          textDecorationColor: 'var(--divider)',
                        }}
                        onClick={() =>
                          sessionFilter
                            ? navigate(`${basePath}?modelId=${encodeURIComponent(tr.execution.modelUsed)}`)
                            : undefined
                        }
                      >
                        {modelIdentityMark(tr.execution.modelUsed, tr.execution.provider)}
                        <span style={{ minWidth: 0, wordBreak: 'break-all' }} title={tr.execution.modelUsed}>
                          {tr.execution.modelUsed}
                        </span>
                      </span>
                      <span>{tr.finops.inputTokens.toLocaleString()}</span>
                      <span>{tr.finops.outputTokens.toLocaleString()}</span>
                      <span style={{ color: tr.finops.cachedTokens > 0 ? 'var(--accent-emerald)' : 'var(--text-dim)' }}>
                        {tr.finops.cachedTokens.toLocaleString()}
                      </span>
                      <span style={{ color: 'var(--accent-amber)' }}>{formatCost(tr.finops.costUsd)}</span>
                      <span title={`${tr.execution.latencyMs} ms`}>{fmtLatency(tr.execution.latencyMs)}</span>
                      <span title={t('usage.toksTip')}>{formatRate(decodeRate(tr.finops.outputTokens, tr.execution.genMs))}</span>
                    </React.Fragment>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="card usage-details-card" style={{ padding: 0 }}>
          <div className="usage-panel-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <div className="seg-toggle" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'summary'}
                  aria-pressed={detailTab === 'summary'}
                  onClick={() => setDetailTab('summary')}
                >
                  {t('usage.detailTabSummary', { dim: activeDimLabel })}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'timeline'}
                  aria-pressed={detailTab === 'timeline'}
                  onClick={() => setDetailTab('timeline')}
                >
                  {t('usage.detailTabTimeline')}
                </button>
              </div>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {activeFilters.length === 0 ? t('usage.filterHint') : t('usage.filteredHint')}
              </span>
            </div>
            <div className="usage-table-tools">
              <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
                <Search
                  size={ICON_SIZE['sm']}
                  style={{ position: 'absolute', left: 9, color: 'var(--text-dim)', pointerEvents: 'none' }}
                />
                <input
                  type="text"
                  className="input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('usage.searchPlaceholder')}
                  aria-label={t('usage.searchPlaceholder')}
                  style={{
                    padding: '5px 10px 5px 28px',
                    fontSize: 'var(--text-xs)',
                    width: '180px',
                    height: '30px',
                  }}
                />
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleExportCsv}
                disabled={exportCount === 0}
              >
                <Download size={ICON_SIZE['sm']} />
                <span>{t('usage.exportCsv')}</span>
              </button>
            </div>
          </div>

          {loading ? (
            <div style={{ padding: '48px', textAlign: 'center', color: 'var(--text-muted)' }}>{t('common.loading')}</div>
          ) : detailTab === 'timeline' ? (
            timelineRows.length === 0 ? (
              <div style={{ padding: '48px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-md)' }}>
                {t('usage.empty')}
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', minWidth: '720px', borderCollapse: 'collapse', textAlign: 'left', fontSize: 'var(--text-md)' }}>
                  <thead>
                    <tr
                      style={{
                        background: 'var(--bg-elev)',
                        borderBottom: '1px solid var(--divider)',
                        fontSize: 'var(--text-xs)',
                        fontWeight: 'var(--font-medium)',
                        color: 'var(--text-dim)',
                        textTransform: 'uppercase',
                        letterSpacing: 'var(--tracking-wide)',
                      }}
                    >
                      <th style={TH_STYLE}>{t('usage.colTimeSlot')}</th>
                      <th style={TH_STYLE}>{activeDimLabel}</th>
                      <th style={NUM_TH}>{t('usage.thRequests')}</th>
                      <th style={NUM_TH}>{t('sessions.thTokensIn')}</th>
                      <th style={NUM_TH}>{t('sessions.thTokensOut')}</th>
                      <th style={NUM_TH}>{t('sessions.thTokensCached')}</th>
                      <th style={NUM_TH}>{t('usage.colCacheHitRate')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {timelineRows.map((r) => {
                      const selected = filters[groupBy] === rowFilterValue(groupBy, r.id);
                      const hitPct = r.inputTokens > 0 ? `${((r.cachedTokens / r.inputTokens) * 100).toFixed(1)}%` : '—';
                      const mono = DIMENSION_BY_ID[groupBy].mono;
                      return (
                        <tr
                          key={`${r.bucketStartMs}-${r.id || 'anonymous'}`}
                          style={{
                            borderBottom: '1px solid var(--divider)',
                            background: selected ? 'var(--accent-bg)' : undefined,
                          }}
                        >
                          <td style={{ padding: '10px 14px', fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                            {r.slotLabel}
                          </td>
                          <td style={{ padding: '10px 14px' }}>
                            <button
                              type="button"
                              className="usage-row-button"
                              aria-pressed={selected}
                              onClick={() => toggleFilter(groupBy, r.id)}
                            >
                              <span style={{ display: 'flex', alignItems: 'center', gap: '6px', maxWidth: '320px' }}>
                                {groupBy === 'model' && r.id !== 'unknown' && modelIdentityMark(r.id)}
                                <span
                                  title={r.name}
                                  style={{
                                    fontFamily: mono ? FONT_MONO : undefined,
                                    minWidth: 0,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {r.name}
                                </span>
                                <span aria-hidden="true" className="usage-row-chev">›</span>
                              </span>
                            </button>
                          </td>
                          <td style={NUM_TD}>{r.requests.toLocaleString()}</td>
                          <td style={NUM_TD}>{r.inputTokens.toLocaleString()}</td>
                          <td style={NUM_TD}>{r.outputTokens.toLocaleString()}</td>
                          <td style={{ ...NUM_TD, color: 'var(--accent-emerald)' }}>{r.cachedTokens.toLocaleString()}</td>
                          <td style={{ ...NUM_TD, color: 'var(--text-muted)' }}>{hitPct}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          ) : rows.length === 0 ? (
            <div style={{ padding: '48px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-md)' }}>
              {t('usage.empty')}
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', minWidth: '840px', borderCollapse: 'collapse', textAlign: 'left', fontSize: 'var(--text-md)' }}>
                <thead>
                  <tr
                    style={{
                      background: 'var(--bg-elev)',
                      borderBottom: '1px solid var(--divider)',
                      fontSize: 'var(--text-xs)',
                      fontWeight: 'var(--font-medium)',
                      color: 'var(--text-dim)',
                      textTransform: 'uppercase',
                      letterSpacing: 'var(--tracking-wide)',
                    }}
                  >
                    <th style={TH_STYLE}>{activeDimLabel}</th>
                    <th style={NUM_TH}>{t('usage.thRequests')}</th>
                    <th style={NUM_TH}>{t('sessions.thTokensIn')}</th>
                    <th style={NUM_TH}>{t('sessions.thTokensOut')}</th>
                    <th style={NUM_TH}>{t('sessions.thTokensCached')}</th>
                    <th style={NUM_TH} title={t('usage.costHint')}>{t('sessions.thCost')}</th>
                    <th style={NUM_TH}>{t('usage.thAvgMs')}</th>
                    <th style={NUM_TH} title={t('usage.toksTip')}>{t('usage.thToks')}</th>
                    <th style={NUM_TH} title={t('usage.degradedTip')}>{t('usage.thDegraded')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const selected = filters[groupBy] === rowFilterValue(groupBy, r.id);
                    const sub = rowSub(groupBy, r);
                    const avgLatency = r.requests > 0 ? r.latencyMsSum / r.requests : 0;
                    const degPct = r.requests > 0 ? (r.degradedRequests / r.requests) * 100 : 0;
                    const degColor = degPct >= 2 ? 'var(--accent-rose)' : degPct >= 1 ? 'var(--accent-amber)' : 'var(--text-dim)';
                    const mono = DIMENSION_BY_ID[groupBy].mono;
                    const name = rowName(groupBy, r);
                    return (
                      <tr
                        key={r.id || 'anonymous'}
                        style={{
                          borderBottom: '1px solid var(--divider)',
                          background: selected ? 'var(--accent-bg)' : undefined,
                        }}
                      >
                        <td style={{ padding: '10px 14px', minWidth: '180px' }}>
                          <button
                            type="button"
                            className="usage-row-button"
                            aria-pressed={selected}
                            onClick={() => toggleFilter(groupBy, r.id)}
                          >
                            <span style={{ display: 'flex', alignItems: 'center', gap: '6px', maxWidth: '320px' }}>
                              {groupBy === 'model' && r.id !== 'unknown' && modelIdentityMark(r.id)}
                              <span
                                title={name}
                                style={{
                                  fontFamily: mono ? FONT_MONO : undefined,
                                  minWidth: 0,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {name}
                              </span>
                              <span aria-hidden="true" className="usage-row-chev">›</span>
                            </span>
                            {sub && (
                              <span
                                title={sub}
                                style={{
                                  maxWidth: '320px',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  fontSize: 'var(--text-xs)',
                                  color: 'var(--text-dim)',
                                  fontFamily: FONT_MONO,
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {sub}
                              </span>
                            )}
                          </button>
                        </td>
                        <td style={{ ...NUM_TD, whiteSpace: 'nowrap' }}>{r.requests.toLocaleString()}</td>
                        <td style={{ ...NUM_TD, whiteSpace: 'nowrap' }}>{r.inputTokens.toLocaleString()}</td>
                        <td style={{ ...NUM_TD, whiteSpace: 'nowrap' }}>{r.outputTokens.toLocaleString()}</td>
                        <td style={{ ...NUM_TD, color: 'var(--accent-emerald)', whiteSpace: 'nowrap' }}>
                          {r.cachedTokens.toLocaleString()}
                          {r.inputTokens > 0 && (
                            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontWeight: 'var(--font-regular)', whiteSpace: 'nowrap' }}>
                              {t('sessions.cacheHitRate', { pct: ((r.cachedTokens / r.inputTokens) * 100).toFixed(1) })}
                            </div>
                          )}
                        </td>
                        <td
                          style={{ ...NUM_TD, color: r.unpricedRequests > 0 ? 'var(--text-dim)' : 'var(--accent-amber)', whiteSpace: 'nowrap' }}
                          title={r.unpricedRequests > 0 ? t('sessions.costUnknownTip') : undefined}
                        >
                          {r.unpricedRequests > 0 ? `≥ ${formatCost(r.costUsd)}` : formatCost(r.costUsd)}
                        </td>
                        <td style={{ ...NUM_TD, whiteSpace: 'nowrap' }} title={`${Math.round(avgLatency)} ms`}>
                          {fmtLatency(avgLatency)}
                        </td>
                        <td style={{ ...NUM_TD, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                          {formatRate(decodeRate(r.genOutputTokens, r.genMsSum))}
                        </td>
                        <td style={{ ...NUM_TD, color: degColor, whiteSpace: 'nowrap' }} title={t('usage.degradedTip')}>
                          {r.degradedRequests.toLocaleString()}
                          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontWeight: 'var(--font-regular)', whiteSpace: 'nowrap' }}>
                            {degPct.toFixed(1)}%
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
