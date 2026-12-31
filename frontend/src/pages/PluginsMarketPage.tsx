import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  BadgeCheck,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  Github,
  Puzzle,
  RefreshCw,
  Search,
  FolderGit2,
  ScrollText,
  Sparkles,
  Star,
  TriangleAlert,
} from 'lucide-react';
import { Link } from 'react-router-dom';

import { opencodeApi, type PluginMarketEgress, type PluginMarketRegistrySync, type PluginMarketRow, type PluginMarketSnapshot } from '../lib/api';
import { openExternal } from '../lib/openExternal';
import { pickLocaleText } from '../lib/plugin-config';
import { formatTimestamp } from '../lib/format';
import { logoPlateStyle } from '../lib/logo-plate';
import { FONT_MONO } from '../lib/fonts';
import { PLUGIN_AUTHORING_GUIDE_URL } from '../lib/links';
import { PluginSourceDrawer } from '../components/PluginSourceDrawer';
import { PluginChangelogDrawer } from '../components/PluginChangelogDrawer';
import { SegGroup } from '../components/SegGroup';
import { Combobox } from '../components/Combobox';
import { useSwr, primeSwr } from '../lib/swr-store';
import { PluginFamilyNav, usePendingPluginUpdates } from '../components/PluginFamilyNav';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { ICON_SIZE } from '../lib/icon-size';

/**
 * /plugins/market — the plugin MARKETPLACE (ADR-0037).
 *
 * A registry (`plugins/registry.json`) names GitHub repositories; the backend
 * reads each one's `plugin.json` and logo, caches them under the plugins root,
 * and this page renders one card per repository. Install downloads the package
 * the repository publishes and lands it through the SAME pipeline an upload
 * takes, so a market install and a hand-uploaded `.zip` are one operation.
 *
 * The page is a VIEW: it never edits the registry (that file is the operator's
 * to curate in the checkout or in `<ocrHome>`) and it never writes routing
 * state except through the install verb.
 */

const TITLE: React.CSSProperties = {
  fontSize: 'var(--text-xl)',
  fontWeight: 'var(--font-semibold)',
  lineHeight: 'var(--leading-24)',
  letterSpacing: 'var(--tracking-tight)',
  display: 'flex',
  alignItems: 'center',
  gap: 8,
};
/** Header row: title on the left, actions on the right. The actions are the
 *  widest part of this page (an egress switch plus four buttons), so they get
 *  their own wrapping band — `justifyContent: flex-end` keeps them grouped
 *  when the row wraps, instead of stranding one button under the title. */
const HEADER: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  margin: '0 0 4px',
  flexWrap: 'wrap',
};
const HEADER_ACTIONS: React.CSSProperties = {
  display: 'flex',
  gap: 8,
  alignItems: 'stretch',
  flexWrap: 'wrap',
  justifyContent: 'flex-end',
  // Shrink-to-fit so a wrapped row stacks under the TITLE's left edge rather
  // than spreading across the whole band.
  rowGap: 8,
};
/** The page root: a full-height column whose FIXED chrome (tab strip, title row,
 *  description, filter bar) never scrolls, and whose card area owns the scroll.
 *
 *  Why not let `.app-main` scroll the whole page: on a long market the operator
 *  narrows the list by typing in the search box and flipping filters, and those
 *  controls would ride off the top after the first screenful. Pinning them is
 *  the difference between "scroll back up to filter" and "filter in place".
 *  `.page-canvas`'s two height shortcuts (`> :only-child`,
 *  `> :only-child > .card:last-child`) need a single element child, and this
 *  page is a fragment — so the growth is declared here instead. */
const PAGE_COLUMN: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  // `flex: 1` + `minHeight: 0` is what lets the child below compute a real
  // scroll range; without the zero floor the child would grow to its content
  // and the page would scroll instead.
  flex: 1,
  minHeight: 0,
};
/** The scrolling region: ONLY the cards. `flex: 1; min-height: 0` bounds it to
 *  the leftover height, `overflow-y: auto` scrolls inside that bound, and the
 *  negative/compensating padding pair keeps the scrollbar OUT of the cards'
 *  gutter so a scrollbar appearing never re-widths the grid tracks. */
const CARD_SCROLL: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  // `scrollbar-gutter: stable` reserves the rail even when content fits, so the
  // grid never shifts sideways the first time the list grows past one screen.
  scrollbarGutter: 'stable',
  paddingRight: 2,
};
const SUBTLE: React.CSSProperties = { fontSize: 'var(--text-sm)', color: 'var(--text-dim)' };
/** Card grid. `min(100%, …)` on the track floor, so a narrow window gets ONE
 *  full-width card instead of a `max()`-floored track that overflows sideways. */
const GRID: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, max(280px, calc((100% - 28px) / 3))), 1fr))',
  gap: 14,
  // Cards stretch to their row's tallest, so the footers line up. Without this
  // every card is its own height and the grid reads as a ragged wall.
  alignItems: 'stretch',
};
/** Card shell. ONE column, three zones: identity (logo + name + meta), the body
 *  (description + facts), and a footer pinned to the bottom. The hairline above
 *  the footer is what stops the action row from floating in the middle of a
 *  short card and floating in a tall one at a different height. */
const CARD: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 0,
  padding: 0,
  overflow: 'hidden',
  height: '100%',
};
const CARD_HEAD: React.CSSProperties = {
  display: 'flex',
  // CENTER, not `flex-start`: the logo (48px) and the name/meta stack are
  // different heights, so top-aligning them left the pair hanging below the
  // header's own centre line. Centering puts the mark and the text on one
  // optical line, which is what a card header is read as.
  alignItems: 'center',
  gap: 10,
  padding: '14px 14px 10px',
};
const CARD_BODY: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: '0 14px 12px',
  flex: 1,
  minHeight: 0,
};
const CARD_FOOT: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '10px 14px',
  borderTop: '1px solid var(--divider)',
  marginTop: 'auto',
};
/** Description: two lines, then ellipsis. Three was a paragraph in a card whose
 *  real content is the version and the action; two keeps the rows scannable. */
const CLAMP: React.CSSProperties = {
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
  fontSize: 'var(--text-sm)',
  color: 'var(--text-dim)',
  lineHeight: 'var(--leading-normal)',
};
const TYPE_LABEL_KEY: Record<string, string> = {
  'model-service': 'pluginPage.typeModelService',
  'client-gateway': 'pluginPage.typeClientGateway',
  'client-adapter': 'pluginPage.typeClientAdapter',
  'local-engine': 'pluginPage.typeLocalEngine',
};

/** The registry shape shown when none is found. A copy-paste snippet (not UI
 *  chrome), so it is not translated — the words in it are code. */
const REGISTRY_SAMPLE = `export const plugins = [
  'omnicell-router-plugins/qoder-cli-models',
];`;

/** A card's brand plate: the cached upstream logo, or the package's initial. */
const MarketLogo: React.FC<{ row: PluginMarketRow; size?: number }> = ({ row, size = 48 }) => {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [row.key, row.logo]);
  const chip = logoPlateStyle(size);
  const initial = (row.name ?? row.id ?? row.repo).trim().charAt(0).toUpperCase();
  if (!row.logo || failed) {
    return (
      <div style={{ ...chip, background: 'var(--logo-letter-bg)' }}>
        <span style={{ fontSize: Math.round(size * 0.5), fontWeight: 'var(--font-bold)', color: 'var(--logo-letter-ink)' }}>
          {initial}
        </span>
      </div>
    );
  }
  return (
    <div style={chip}>
      <img
        src={opencodeApi.pluginMarketLogoUrl(row.key)}
        width={Math.round(size * 0.78)}
        height={Math.round(size * 0.78)}
        alt=""
        loading="lazy"
        style={{ objectFit: 'contain' }}
        onError={() => setFailed(true)}
      />
    </div>
  );
};

/** One card's install state → the button it gets. */
function formatMarketApiVersion(row: PluginMarketRow): string {
  const vals = row.apiVersions ? Object.values(row.apiVersions).filter((v): v is number => typeof v === 'number') : [];
  if (vals.length > 0) {
    const unique = [...new Set(vals)];
    return unique.length === 1 ? String(unique[0]) : vals.join('/');
  }
  return String(row.apiVersion ?? '');
}

const InstallAction: React.FC<{
  row: PluginMarketRow;
  busy: boolean;
  onInstall: () => void;
}> = ({ row, busy, onInstall }) => {
  const { t } = useI18n();
  const state = row.installed;
  // A same-id collision outranks every other verdict: the row is not installable
  // at all, and the reason is a repository conflict rather than a package
  // problem — so it must not read as "incompatible" or "no package".
  if (row.conflict) {
    const peers = row.conflict.repos.filter((repo) => repo !== row.repo);
    return (
      <button className="btn btn-sm" disabled title={t('pluginMarket.conflictHint', { id: row.conflict.id, repos: peers.join(', ') })}>
        <TriangleAlert size={ICON_SIZE['xs']} aria-hidden />
        {t('pluginMarket.conflictBadge')}
      </button>
    );
  }
  if (row.error) {
    return (
      <button className="btn btn-sm" disabled title={row.error}>
        <TriangleAlert size={ICON_SIZE['xs']} aria-hidden />
        {t('pluginMarket.unreadable')}
      </button>
    );
  }
  if (row.compatible === false) {
    return (
      <button
        className="btn btn-sm"
        disabled
        title={row.incompatibleReason ?? t('pluginMarket.incompatibleHint', { apiVersion: formatMarketApiVersion(row) })}
      >
        {t('pluginMarket.incompatible')}
      </button>
    );
  }
  if (state?.incompatible) {
    return (
      <button
        className="btn btn-sm"
        disabled
        title={row.incompatibleReason ?? t('pluginMarket.incompatibleHint', { apiVersion: formatMarketApiVersion(row) })}
      >
        {t('pluginMarket.incompatible')}
      </button>
    );
  }
  // A `code` row needs a working toolchain on THIS machine; say so on the card
  // rather than letting the operator discover it after a clone.
  if (row.method === 'code' && row.buildReady === false) {
    return (
      <button className="btn btn-sm" disabled title={t('pluginMarket.buildToolsMissing')}>
        {t('pluginMarket.buildToolsMissingShort')}
      </button>
    );
  }
  const installable = row.method === 'code' || Boolean(row.package);
  if (state?.updateAvailable) {
    return (
      <button
        className="btn btn-sm btn-primary"
        onClick={onInstall}
        disabled={busy || !installable}
        title={row.packageError}
      >
        <Download size={ICON_SIZE['xs']} aria-hidden />
        {busy ? t('pluginPage.installing') : t('pluginMarket.update', { version: row.version ?? '' })}
      </button>
    );
  }
  if (state) {
    return (
      <button className="btn btn-sm btn-success" disabled title={t('pluginMarket.installedDetail', { version: state.version })}>
        <BadgeCheck size={ICON_SIZE['xs']} aria-hidden />
        {t('pluginMarket.installed')}
      </button>
    );
  }
  return (
    <button
      className="btn btn-sm btn-primary"
      onClick={onInstall}
      disabled={busy || !installable}
      title={row.packageError}
    >
      <Download size={ICON_SIZE['xs']} aria-hidden />
      {busy ? t('pluginPage.installing') : t('pluginMarket.install')}
    </button>
  );
};

export function PluginsMarketPage(): React.ReactElement {
  const { t, lang } = useI18n();
  const toast = useToast();
  /**
   * The market snapshot comes from the shared SWR store, not from local state.
   *
   * The `:cached` key is the plain read (backend caches per row for 30 min); a
   * mounted page therefore paints instantly on return and revalidates behind it.
   * `refresh` (the button, and an egress change) uses a SEPARATE key so its
   * answer — which forced GitHub re-reads — can be published without waiting on
   * or clobbering the background revalidation of the quiet read.
   */
  const market = useSwr('plugin-market', (signal) => opencodeApi.getPluginMarket({ signal }), {
    /**
     * ZERO, and that is the considered answer rather than the lazy default.
     *
     * A short `staleTime` here saves nothing that matters and costs correctness.
     * The expensive read is the BACKEND's (up to 5 GitHub calls per card), and
     * that is guarded by `MARKET_CACHE_TTL_MS` (30 min) — not by this number. A
     * front-end window only decides whether a remount spends ONE local round trip
     * (<10 ms, answered from the row cache). Paying 10 ms for a board that is
     * correct after an install, an upgrade, or a change made in another tab is
     * the right trade; the 2-minute window this replaced bought a stale "not
     * installed" badge on exactly that path.
     */
    staleTime: 0,
    // Alt-tabbing back re-reads at most once per 30 s. Without the throttle every
    // focus event would be a request for data that moves over days.
    revalidateOnFocus: 'throttled',
  });
  const snapshot = market.data ?? null;
  /** A read is only "loading" before the FIRST answer; a revalidation over data
   *  leaves the grid in place, which is the point of revalidate-on-focus. */
  const loading = market.loading && snapshot === null;
  /** Publish a FORCED answer into the shared cache, so the plain key and the
   *  Refresh button agree instead of fighting over the same rows. Declared
   *  before the callbacks that use it. */
  const joinCached = useCallback(
    (next: PluginMarketSnapshot): void => {
      primeSwr('plugin-market', next);
    },
    []
  );
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState('');
  const [onlyInstalled, setOnlyInstalled] = useState(false);
  const [typeFilter, setTypeFilter] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  /** The market's egress. Held here as well as on the backend so the switch paints
   *  immediately; the PUT is the truth and the response is painted back. */
  const [egress, setEgress] = useState<PluginMarketEgress>('direct');
  const [egressBusy, setEgressBusy] = useState(false);
  /** Per-card version choice for a `code` row. `''` = the repository's default
   *  branch (the latest source); anything else is one of `codeTags` — a source
   *  tree's older versions are TAG-only, so this is the whole choice set. */
  const [codeRefs, setCodeRefs] = useState<Record<string, string>>({});
  /** The family strip's pending count. */
  const pendingUpdates = usePendingPluginUpdates();
  /** Whether the SOURCES drawer is open (ADR-0037 §10). It owns the source
   *  list, each row's token and the sync verb: one subject, one surface. */
  const [sourcesOpen, setSourcesOpen] = useState(false);
  /** How many SOURCES are configured — drives the button's tone. */
  const [sourceCount, setSourceCount] = useState(0);
  /** Scanned cards: how many plugins the source index contributes. */
  const [scannedCount, setScannedCount] = useState(0);
  /** Show ONLY the scanned (non-official) cards — useful once the merged list
   *  is long and the operator wants just what their sources found. */
  const [onlySource, setOnlySource] = useState(false);
  /** The card whose remote manifest declared a release history. */
  const [changelogTarget, setChangelogTarget] = useState<PluginMarketRow | null>(null);
  /** The OFFICIAL registry pull (ADR-0037 §12). The URL is a backend constant,
   *  so this is a read-only display plus one switch; the "synced …" line and a
   *  failure note paint from ONE settings read, which is also where the URL
   *  comes from. */
  const [officialRegistryUrl, setOfficialRegistryUrl] = useState('');
  /** Whether the official-registry panel is expanded. COLLAPSED by default: the
   *  cards are what the page is for, and this block says something the operator
   *  configures once. Collapsing NEVER hides a failure — the closed header still
   *  carries the URL, the last sync AND a failure badge — which is also why the
   *  body is gated on the toggle ALONE (an earlier `open || lastError` gate made
   *  a failed sync permanent, so the panel could not be collapsed at all). */
  const [registryPanelOpen, setRegistryPanelOpen] = useState(false);
  /** Whether the official pull is on. The operator's ONLY lever over the sync. */
  const [registrySyncEnabled, setRegistrySyncEnabled] = useState(true);
  const [registrySaving, setRegistrySaving] = useState(false);
  const [registrySync, setRegistrySync] = useState<PluginMarketRegistrySync | null>(null);
  const [registryFile, setRegistryFile] = useState<string | undefined>(undefined);

  const loadRegistrySettings = useCallback(async (): Promise<void> => {
    try {
      const settings = await opencodeApi.getPluginMarketSettings();
      setOfficialRegistryUrl(settings.officialRegistryUrl ?? '');
      setRegistrySyncEnabled(settings.registrySyncEnabled !== false);
      setRegistrySync(settings.registrySync ?? null);
      setRegistryFile(settings.registryFile);
    } catch {
      // The egress switch and the sources drawer carry their own reads; a failed
      // setting read must not blank the grid.
    }
  }, []);

  useEffect(() => {
    void loadRegistrySettings();
  }, [loadRegistrySettings]);

  /** Flip the pull. Turning it ON makes the BACKEND pull once immediately, so a
   *  successful PUT already answers "is the list there" — the panel then re-reads
   *  the market so the cards land without a second click. */
  const setRegistrySyncOn = async (next: boolean): Promise<void> => {
    if (next === registrySyncEnabled) return;
    const previous = registrySyncEnabled;
    setRegistrySyncEnabled(next);
    setRegistrySaving(true);
    try {
      const saved = await opencodeApi.putPluginMarketSettings({ registrySync: next });
      setOfficialRegistryUrl(saved.officialRegistryUrl ?? '');
      setRegistrySyncEnabled(saved.registrySyncEnabled !== false);
      setRegistrySync(saved.registrySync ?? null);
      setRegistryFile(saved.registryFile);
      if (next) {
        if (saved.registrySync?.lastError) {
          toast.warning(`${t('pluginMarket.registrySyncFailed')}: ${saved.registrySync.lastError}`);
        } else {
          toast.success(t('pluginMarket.registrySynced'));
        }
        // The PUT already pulled the registry, so this is a PLAIN re-read: the
        // rows answer from the backend's row cache over the file that just
        // landed. `refresh: true` would force a SECOND registry fetch and a full
        // re-read of every card for an answer this write already caused.
        await market.refresh();
      }
    } catch (err) {
      setRegistrySyncEnabled(previous);
      toast.error(`${t('pluginMarket.registrySaveFail')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRegistrySaving(false);
    }
  };

  /** The backend owns the egress setting; the snapshot is the ONE read that
   *  carries it, so the switch follows the data instead of a second request. */
  useEffect(() => {
    if (snapshot?.egress) setEgress(snapshot.egress);
  }, [snapshot?.egress]);

  const load = useCallback(
    async (refresh = false): Promise<void> => {
      // `refresh` forces GitHub re-reads on the backend; the plain path lets the
      // backend answer from its row cache. ONE request either way: the forced
      // answer is published straight into the store (the store's own revalidate
      // is skipped — calling both made a cold refresh cost TWO round trips, the
      // second of which the store then treated as a duplicate of the first).
      if (refresh) setRefreshing(true);
      try {
        if (refresh) joinCached(await opencodeApi.getPluginMarket({ refresh: true }));
        else await market.refresh();
      } catch (err) {
        toast.error(`${t('pluginMarket.loadFail')}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setRefreshing(false);
      }
    },
    // `joinCached` and `market.refresh` are stable for the lifetime of the page.
    [t, toast, market.refresh] // eslint-disable-line react-hooks/exhaustive-deps
  );

  /** Read once how many SOURCES are configured; the drawer refreshes this on
   *  change so the button's tone flips without a page reload. Guarded on the
   *  value it actually sets: the first version depended on `sourcesOpen`, so
   *  CLOSING the drawer fired the request a second time for an answer it already
   *  had. */
  const [sourcesVersion, setSourcesVersion] = useState(0);
  useEffect(() => {
    opencodeApi
      .getPluginMarketSources()
      .then((res) => setSourceCount((res.sources ?? []).length))
      .catch(() => setSourceCount(0));
  }, [sourcesVersion]);

  /** Read the source index size so the button badge and the "scanned only"
   *  filter can show it, and so a configured-but-empty index reads differently
   *  from "not built". */
  const loadSourceIndex = useCallback(async (): Promise<void> => {
    try {
      const state = await opencodeApi.getPluginMarketSourceIndex();
      setScannedCount(state.state === 'ready' ? (state.count ?? 0) : 0);
    } catch {
      setScannedCount(0);
    }
  }, []);

  useEffect(() => {
    void loadSourceIndex();
  }, [loadSourceIndex]);

  const changeEgress = async (next: PluginMarketEgress): Promise<void> => {
    if (next === egress) return;
    const previous = egress;
    setEgress(next);
    setEgressBusy(true);
    try {
      await opencodeApi.putPluginMarketSettings({ egress: next });
      toast.success(t('pluginMarket.egressSaved'));
      // The rows that are shown were read over the OLD egress, so a change means
      // "read again over the new one". Forced (`refresh: true`) because the
      // backend's 30-minute row cache would otherwise answer the same bytes and
      // the switch would appear to do nothing.
      primeSwr('plugin-market', await opencodeApi.getPluginMarket({ refresh: true }));
    } catch (err) {
      setEgress(previous);
      toast.error(`${t('pluginMarket.egressSaveFail')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setEgressBusy(false);
    }
  };

  /**
   * Re-read the market WITHOUT forcing upstream: the installed half is composed
   * live from the plugin list, so the backend's cached manifests already reflect
   * what just landed. Declared BEFORE its users so the file reads top-down.
   */
  const refreshMarket = useCallback(async (): Promise<void> => {
    await market.refresh();
  }, [market.refresh]); // eslint-disable-line react-hooks/exhaustive-deps

  const install = async (row: PluginMarketRow): Promise<void> => {
    if (!row.id) return;
    setBusyKey(row.key);
    try {
      // A `code` build can be pinned to an older TAG; a `release` row installs
      // the published (or committed) zip as-is.
      const ref = row.method === 'code' ? codeRefs[row.key] || undefined : undefined;
      const res = await opencodeApi.installPluginFromMarket(row.repo, ref ? { ref } : {});
      if (res.incompatible) {
        // PARKED, not failed (ADR-0036 §5) — honest wording, never a green toast.
        toast.warning(t('pluginPage.installParked', { name: res.id, reason: res.error ?? '' }));
      } else {
        toast.success(t('pluginPage.installOk').replace('{name}', res.id));
      }
      // Re-read even on success: a LANDED plugin changes this row's own
      // `installed` state, which the backend composes live.
      await refreshMarket();
    } catch (err) {
      // A refusal (409 conflict, 422 bad package) means nothing landed — but the
      // INSTALLED half may still have moved if the pipeline rolled back, so the
      // board is re-read either way and the error is said ONCE, in the toast.
      toast.error(`${t('pluginPage.installFail')}: ${err instanceof Error ? err.message : String(err)}`);
      await refreshMarket();
    } finally {
      setBusyKey(null);
    }
  };

  const rows = useMemo(() => {
    const list = snapshot?.rows ?? [];
    const q = query.trim().toLowerCase();
    return list
      .filter((row) => {
        // "Scanned only" = cards that are NOT from the official registry.
        if (onlySource && row.origin !== 'source') return false;
        if (onlyInstalled && !row.installed) return false;
        if (typeFilter && !(row.types ?? []).includes(typeFilter)) return false;
        if (!q) return true;
        const desc = typeof row.description === 'string' ? row.description : Object.values(row.description ?? {}).join(' ');
        return `${row.id ?? ''} ${row.name ?? ''} ${row.repo} ${desc}`.toLowerCase().includes(q);
      })
      // Newest update first, then star count; a repository that states no stars
      // sorts after every repository that does (never as "zero stars").
      .sort((a, b) => {
        const ua = a.installed?.updateAvailable ? 1 : 0;
        const ub = b.installed?.updateAvailable ? 1 : 0;
        if (ua !== ub) return ub - ua;
        return (b.stars ?? -1) - (a.stars ?? -1);
      });
    // `onlySource` MUST be listed: the filter reads it, so omitting it left the
    // toggle painting as pressed while the grid kept every card.
  }, [snapshot, query, onlyInstalled, onlySource, typeFilter]);

  const problem = snapshot?.problem;
  const registry = snapshot?.registry;

  return (
    <>
      {/* The page root takes the canvas' leftover height, so a short card list
          does not end in a dead band — and the CARD AREA, not the page, owns the
          scrollbar (see `CARD_SCROLL`). */}
      <div style={PAGE_COLUMN}>
        <PluginFamilyNav pendingUpdates={pendingUpdates} />
        <div style={HEADER}>
          <div style={TITLE}>
            <Puzzle size={ICON_SIZE['md']} aria-hidden />
            {t('pluginMarket.title')}
          </div>
          {/* ONE band for the whole action row. `stretch`, not a per-control
              `height`: a `.btn` derives its height from its own padding and
              line-height (12px × 1.6 + 7px × 2 + 2px border), so any height pinned
              on the switch is a number that drifts the moment type metrics change —
              and a pinned 30px switch sat 2.6px short and 2.6px high against
              35.19px buttons, which read as a switch that is not on the same line
              as its neighbours. Stretching makes the tallest control set the band
              and every other control match it, edges flush, by construction. */}
          <div style={HEADER_ACTIONS}>
          <SegGroup
            value={egress}
            onChange={(v) => void changeEgress(v as PluginMarketEgress)}
            size="sm"
            options={[
              { value: 'direct', label: t('pluginMarket.egressDirect'), title: t('pluginMarket.egressDirectHint') },
              { value: 'proxy', label: t('pluginMarket.egressProxy'), title: t('pluginMarket.egressProxyHint') },
            ]}
          />
          {/* ONE entry for the whole source half: the source list, its optional
              tokens, and the sync verb all live in the drawer — they are
              one subject, and the scan is meaningless without the list. */}
          <button
            className={sourceCount > 0 ? 'btn btn-success' : 'btn'}
            onClick={() => setSourcesOpen(true)}
            title={t(sourceCount > 0 ? 'pluginMarket.sourceHintOn' : 'pluginMarket.sourceHintOff')}
          >
            <FolderGit2 size={ICON_SIZE['sm']} aria-hidden />
            {t('pluginMarket.sourceButton')}
            {scannedCount > 0 ? <span className="badge badge-info">{scannedCount}</span> : null}
          </button>
          <button
            className="btn"
            onClick={() => openExternal(PLUGIN_AUTHORING_GUIDE_URL)}
            title={t('pluginMarket.authorGuideHint')}
          >
            <BookOpen size={ICON_SIZE['sm']} aria-hidden />
            {t('pluginMarket.authorGuide')}
          </button>
          <button
            className="btn"
            onClick={() => void load(true)}
            disabled={loading || refreshing || egressBusy}
            aria-busy={loading || refreshing}
            title={t('pluginMarket.refreshHint')}
          >
            <RefreshCw size={ICON_SIZE['sm']} aria-hidden style={loading || refreshing ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
            {t('pluginMarket.refresh')}
          </button>
          <Link className="btn" to="/plugins/installed">
            <ArrowLeft size={ICON_SIZE['sm']} aria-hidden />
            {t('pluginMarket.backToInstalled')}
          </Link>
        </div>
        </div>
      <p style={{ margin: '0 0 12px', ...SUBTLE }}>{t('pluginMarket.desc')}</p>

      {/*
        The OFFICIAL registry pull (ADR-0037 §12). It sits with the "Registry: …"
        line because it describes the SAME subject — where the list comes from.
        The body is a PANEL, not a form: the URL is a constant, so there is
        nothing to type. COLLAPSED by default — the grid below is what the page
        is for — and the closed header still shows the URL, the last sync and a
        failure badge, so folding never hides a broken sync. The body is gated on
        the toggle ALONE: an earlier `open || lastError` gate made a failed sync
        permanent, so the panel could not be collapsed at all.
      */}
      <div
        className="sub-card"
        style={{ margin: '0 0 14px', padding: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
      >
        <button
          type="button"
          aria-expanded={registryPanelOpen}
          onClick={() => setRegistryPanelOpen((open) => !open)}
          title={t(registryPanelOpen ? 'pluginMarket.registryPanelCollapse' : 'pluginMarket.registryPanelExpand')}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            width: '100%',
            padding: '10px 12px',
            background: 'none',
            border: 'none',
            borderRadius: 9,
            cursor: 'pointer',
            textAlign: 'left',
            color: 'inherit',
          }}
        >
          {registryPanelOpen ? <ChevronUp size={ICON_SIZE['sm']} aria-hidden /> : <ChevronDown size={ICON_SIZE['sm']} aria-hidden />}
          <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)', flexShrink: 0 }}>
            {t('pluginMarket.registryUrlTitle')}
          </span>
          {/* The two things worth reading without expanding: where the list is
              pulled from, and how fresh the local snapshot is. */}
          <code
            style={{
              flex: 1,
              minWidth: 0,
              fontFamily: FONT_MONO,
              fontSize: 'var(--text-xs)',
              color: 'var(--text-dim)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={officialRegistryUrl}
          >
            {officialRegistryUrl || '—'}
          </code>
          {registrySync?.lastError ? (
            <span className="badge" title={registrySync.lastError} style={{ color: 'var(--accent-amber)', flexShrink: 0 }}>
              <TriangleAlert size={ICON_SIZE['2xs']} aria-hidden />
              {t('pluginMarket.registrySyncFailed')}
            </span>
          ) : registrySync?.syncedAt ? (
            <span className="badge badge-info" title={registryFile ?? registrySync.file} style={{ flexShrink: 0 }}>
              {t('pluginMarket.registrySyncedAt', { time: formatTimestamp(Date.parse(registrySync.syncedAt)) })}
            </span>
          ) : null}
        </button>

        {registryPanelOpen ? (
          <div style={{ padding: '0 12px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ ...SUBTLE }}>{t('pluginMarket.registryUrlDesc')}</div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <SegGroup
                value={registrySyncEnabled ? 'on' : 'off'}
                onChange={(v) => void setRegistrySyncOn(v === 'on')}
                size="sm"
                options={[
                  { value: 'on', label: t('pluginMarket.registrySyncOn'), title: t('pluginMarket.registrySyncOnHint') },
                  { value: 'off', label: t('pluginMarket.registrySyncOff'), title: t('pluginMarket.registrySyncOffHint') },
                ]}
              />
              {registrySaving ? (
                <RefreshCw size={ICON_SIZE['sm']} aria-hidden style={{ animation: 'ocr-spin 0.8s linear infinite' }} />
              ) : null}
            </div>
            {registrySync?.lastError ? (
              <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
                <TriangleAlert size={ICON_SIZE['xs']} aria-hidden style={{ flexShrink: 0, marginTop: 2 }} />
                <span>
                  {t('pluginMarket.registrySyncFailed')}: {registrySync.lastError}
                  {registrySync.lastErrorAt
                    ? ` · ${t('pluginMarket.registrySyncedAt', { time: formatTimestamp(Date.parse(registrySync.lastErrorAt)) })}`
                    : ''}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {registry ? (
        <p style={{ margin: '0 0 14px', ...SUBTLE, fontFamily: FONT_MONO, fontSize: 'var(--text-xs)' }}>
          {t('pluginMarket.registryFrom', {
            origin: t(`pluginMarket.registryOrigin.${registry.origin}`),
            file: registry.file,
          })}
          {snapshot?.stale ? ` · ${t('pluginMarket.stale')}` : ''}
          {snapshot?.fetchedAt ? ` · ${t('pluginMarket.fetchedAt', { time: formatTimestamp(snapshot.fetchedAt) })}` : ''}
        </p>
      ) : null}

      {/*
        A TRANSPORT failure (the request itself never answered) is not the same
        as `problem` (a structured registry problem the backend reported). Before
        this strip, a failed background revalidation left the page blank with no
        explanation — the error only surfaced as a toast if the operator happened
        to press Refresh.
      */}
      {market.error && !snapshot ? (
        <div className="sub-card" style={{ borderColor: 'color-mix(in srgb, var(--accent-rose) 45%, transparent)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 'var(--font-semibold)'}}>
            <TriangleAlert size={ICON_SIZE['sm']} aria-hidden />
            {t('pluginMarket.loadFail')}
          </div>
          <p style={{ margin: '8px 0 0', ...SUBTLE }}>{market.error.message}</p>
          <div style={{ marginTop: 10 }}>
            <button className="btn btn-sm" onClick={() => void load(true)} disabled={refreshing}>
              <RefreshCw size={ICON_SIZE['xs']} aria-hidden style={refreshing ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
              {t('pluginMarket.refresh')}
            </button>
          </div>
        </div>
      ) : null}

      {problem && (snapshot?.rows.length ?? 0) === 0 ? (
        // The registry-error card can be tall (tried paths + a sample), so it
        // scrolls in the SAME region the grid does — one scroll owner per page.
        <div style={CARD_SCROLL}>
        <div className="sub-card" style={{ borderColor: 'color-mix(in srgb, var(--accent-amber) 45%, transparent)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 'var(--font-semibold)'}}>
            <TriangleAlert size={ICON_SIZE['sm']} aria-hidden />
            {t(`pluginMarket.problem.${problem.code}.title`)}
          </div>
          <p style={{ margin: '8px 0 6px', ...SUBTLE }}>{t(`pluginMarket.problem.${problem.code}.desc`)}</p>
          <div style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{problem.message}</div>
          <ul style={{ margin: '8px 0 0', paddingLeft: 18, fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            {problem.tried.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
          <p style={{ margin: '10px 0 0', ...SUBTLE }}>{t('pluginMarket.problem.sample')}</p>
          <pre
            style={{
              margin: '6px 0 0',
              padding: '10px 12px',
              fontFamily: FONT_MONO,
              fontSize: 'var(--text-xs)',
              background: 'var(--bg-elev)',
              borderRadius: 8,
              overflowX: 'auto',
            }}
          >
{REGISTRY_SAMPLE}
          </pre>
          {/* The moment an author most needs the guide: no registry at all.
              It points at the GITHUB copy, because a packaged install ships no
              `docs/` tree — see `PLUGIN_AUTHORING_GUIDE_URL`. */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--divider)' }}>
            <span style={SUBTLE}>{t('pluginMarket.authorGuideLead')}</span>
            <button className="btn btn-sm" onClick={() => openExternal(PLUGIN_AUTHORING_GUIDE_URL)}>
              <BookOpen size={ICON_SIZE['xs']} aria-hidden />
              {t('pluginMarket.authorGuide')}
              <ExternalLink size={ICON_SIZE['xs']} aria-hidden />
            </button>
          </div>
        </div>
        </div>
      ) : (
        <>
          {/* A broken OFFICIAL registry does not silence the scanned half
              (ADR-0037 §9): the cards below came from the operator's own
              sources, so the problem is a note above them — not a replacement
              for the whole page. */}
          {problem ? (
            <div
              className="sub-card"
              style={{ borderColor: 'color-mix(in srgb, var(--accent-amber) 45%, transparent)', margin: '0 0 14px' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 'var(--font-semibold)'}}>
                <TriangleAlert size={ICON_SIZE['sm']} aria-hidden />
                {t(`pluginMarket.problem.${problem.code}.title`)}
              </div>
              <p style={{ margin: '8px 0 0', ...SUBTLE }}>{t('pluginMarket.problem.sourceOnly')}</p>
              <div style={{ marginTop: 4, fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {problem.message}
              </div>
            </div>
          ) : null}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '0 0 14px', flexWrap: 'wrap' }}>
            <div style={{ position: 'relative', flex: 1, minWidth: 220 }}>
              <Search
                size={ICON_SIZE['sm']}
                style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)', pointerEvents: 'none' }}
              />
              <input
                className="input"
                style={{ paddingLeft: 30, width: '100%' }}
                placeholder={t('pluginMarket.searchPlaceholder')}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div style={{ width: 160 }}>
              <Combobox
                value={typeFilter}
                onChange={setTypeFilter}
                clearable
                options={[
                  { value: '', label: t('pluginPage.typeAll') },
                  { value: 'model-service', label: t('pluginPage.typeModelService') },
                  { value: 'client-gateway', label: t('pluginPage.typeClientGateway') },
                  { value: 'client-adapter', label: t('pluginPage.typeClientAdapter') },
                  { value: 'local-engine', label: t('pluginPage.typeLocalEngine') },
                ]}
              />
            </div>
            <button
              className={`btn btn-sm${onlyInstalled ? ' btn-primary' : ''}`}
              aria-pressed={onlyInstalled}
              onClick={() => setOnlyInstalled((v) => !v)}
            >
              <BadgeCheck size={ICON_SIZE['xs']} aria-hidden />
              {t('pluginMarket.filterInstalled')}
            </button>
            {scannedCount > 0 ? (
              <button
                className={`btn btn-sm${onlySource ? ' btn-primary' : ''}`}
                aria-pressed={onlySource}
                onClick={() => setOnlySource((v) => !v)}
                title={t('pluginMarket.filterScannedHint')}
              >
                <Sparkles size={ICON_SIZE['xs']} aria-hidden />
                {t('pluginMarket.filterScanned', { n: scannedCount })}
              </button>
            ) : null}
            <span style={SUBTLE}>
              {rows.length === 1 ? t('pluginMarket.countOne') : t('pluginMarket.count', { n: rows.length })}
            </span>
          </div>

          {/* The ONLY scrolling region on this page. The filter bar above and the
              chrome above it stay put while the cards move — that is what makes
              "type to narrow, keep scrolling" work on a long list. */}
          <div style={CARD_SCROLL}>
            {loading ? (
              <p style={SUBTLE}>{t('common.loading')}</p>
            ) : rows.length === 0 ? (
              <p style={SUBTLE}>{query || onlyInstalled || typeFilter ? t('pluginMarket.noMatch') : t('pluginMarket.empty')}</p>
            ) : (
              <div style={GRID}>
              {rows.map((row) => {
                const description = pickLocaleText(row.description, lang);
                const types = row.types ?? [];
                const wires = row.wires ?? [];
                return (
                  <article key={row.key} className="sub-card provider-card" style={CARD}>
                    {/* IDENTITY — logo, name + status pill, then ONE meta line
                        (id · version · stars · repository). The repository used
                        to appear twice, once beside the stars and once in the
                        id line, in two different formats. */}
                    <div style={CARD_HEAD}>
                      <MarketLogo row={row} size={48} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <span style={{ fontWeight: 'var(--font-semibold)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {row.name ?? row.id ?? row.repo}
                          </span>
                          {/* WHERE this card came from. `official` is the
                              committed registry — worth marking, because it is
                              the curated list. A scanned card instead names the
                              SOURCE that found it, which is the question an
                              operator actually has ("which of my sources?"). */}
                          {row.origin === 'official' ? (
                            <span className="badge badge-info" title={t('pluginMarket.officialHint')}>
                              {t('pluginMarket.official')}
                            </span>
                          ) : row.origin === 'source' ? (
                            <span className="badge" title={t('pluginMarket.fromSourceHint', { source: row.originLabel ?? '' })}>
                              {row.originLabel ?? t('pluginMarket.fromSource')}
                            </span>
                          ) : null}
                          {row.installed?.updateAvailable ? (
                            <span className="badge badge-info">{t('pluginMarket.updateBadge')}</span>
                          ) : row.installed ? (
                            <span className="badge badge-success">{t('pluginMarket.installed')}</span>
                          ) : null}
                        </div>
                        <div
                          title={row.id ? `${row.repo} · v${row.version}` : row.repo}
                          style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 3, minWidth: 0, fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}
                        >
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {row.id ?? row.repo}
                          </span>
                          {row.version ? <span style={{ flexShrink: 0 }}>v{row.version}</span> : null}
                          {row.stars !== null ? (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }} title={t('pluginMarket.stars', { n: row.stars })}>
                              <Star size={ICON_SIZE['2xs']} aria-hidden />
                              {row.stars}
                            </span>
                          ) : null}
                          {/* A same-id collision is stated ON the id line, where
                              the duplicate actually is — before the operator looks
                              for a button. Names the peer repository so the fix
                              ("remove one of them") is actionable from the card. */}
                          {row.conflict ? (
                            <span
                              className="badge"
                              style={{ flexShrink: 0, color: 'var(--accent-amber)', borderColor: 'color-mix(in srgb, var(--accent-amber) 45%, transparent)' }}
                              title={t('pluginMarket.conflictHint', {
                                id: row.conflict.id,
                                repos: row.conflict.repos.filter((repo) => repo !== row.repo).join(', '),
                              })}
                            >
                              {t('pluginMarket.conflictBadge')}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>

                    <div style={CARD_BODY}>
                      <div style={CLAMP} title={row.error ?? row.packageError ?? description ?? undefined}>
                        {row.error ? (
                          <span style={{ color: 'var(--accent-rose)' }}>{row.error}</span>
                        ) : (
                          description ?? t('pluginMarket.noDescription')
                        )}
                      </div>

                      {/* FACTS, not controls: the declared axes and wires. An
                          inert chip (`.chip--inert`) keeps them aligned with the
                          rest of the console without promising a toggle. */}
                      {types.length > 0 || wires.length > 0 ? (
                        <div className="chip-row" style={{ rowGap: 4 }}>
                          {types.map((type) => (
                            <span key={type} className="chip chip--inert">
                              {TYPE_LABEL_KEY[type] ? t(TYPE_LABEL_KEY[type]) : type}
                            </span>
                          ))}
                          {wires.map((wire) => (
                            <span key={`w:${wire}`} className="chip chip--inert" title={wire}>
                              {wire}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {/* ONE provenance line: how this row installs, and what
                          that means here. A source build owns both halves of the
                          sentence; a release names the channel. */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                        <span className="badge" title={t(`pluginMarket.methodHint.${row.method}`)}>
                          {t(`pluginMarket.method.${row.method}`)}
                        </span>
                        {row.method === 'code' ? (
                          row.buildReady ? (
                            <span title={t('pluginMarket.buildToolsReady')}>
                              {t('pluginMarket.buildFromSource', { branch: row.codeBranch ?? 'main' })}
                            </span>
                          ) : (
                            <span style={{ color: 'var(--accent-rose)' }} title={t('pluginMarket.buildToolsMissing')}>
                              {t('pluginMarket.buildToolsMissingShort')}
                            </span>
                          )
                        ) : row.package?.kind === 'release' ? (
                          <span title={row.package.url}>{t('pluginMarket.fromRelease')}</span>
                        ) : row.package?.kind === 'repo' ? (
                          <span title={row.package.url}>{t('pluginMarket.fromRepo')}</span>
                        ) : row.packageError ? (
                          <span style={{ color: 'var(--accent-amber)' }} title={row.packageError}>
                            {t('pluginMarket.noPackage')}
                          </span>
                        ) : null}
                      </div>

                      {/* A source build's LATEST is the default branch; older
                          versions are TAG-only, so this is the whole choice set.
                          Full width: a version id is long, and a half-width
                          combobox truncates the very thing being chosen. */}
                      {row.method === 'code' && (row.codeTags?.length ?? 0) > 0 ? (
                        <Combobox
                          value={codeRefs[row.key] ?? ''}
                          onChange={(v) => setCodeRefs((prev) => ({ ...prev, [row.key]: v }))}
                          options={[
                            { value: '', label: t('pluginMarket.versionLatest', { branch: row.codeBranch ?? 'main' }) },
                            ...row.codeTags!.map((tag) => ({ value: tag, label: tag, meta: t('pluginMarket.versionTag') })),
                          ]}
                        />
                      ) : null}
                    </div>

                    {/* ACTION BAR — pinned to the bottom edge of every card, so a
                        row of cards lines up whatever their description length. */}
                    <div style={CARD_FOOT}>
                      <InstallAction row={row} busy={busyKey === row.key} onInstall={() => void install(row)} />
                      {/* The remote manifest's release history, readable before
                          installing: the row already carries `changelog` from the
                          repository read, so no extra request is needed. */}
                      {row.changelog?.length ? (
                        <button
                          className="btn btn-sm"
                          onClick={() => setChangelogTarget(row)}
                          title={t('pluginPage.changelog')}
                          style={{ marginLeft: 'auto' }}
                        >
                          <ScrollText size={ICON_SIZE['xs']} aria-hidden />
                          {t('pluginPage.changelog')}
                        </button>
                      ) : null}
                      <button
                        className="btn btn-sm"
                        onClick={() => openExternal(row.url)}
                        title={row.url}
                        style={row.changelog?.length ? undefined : { marginLeft: 'auto' }}
                      >
                        <Github size={ICON_SIZE['xs']} aria-hidden />
                        {t('pluginMarket.source')}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
            )}
          </div>
        </>
      )}
      {changelogTarget ? (
        <PluginChangelogDrawer
          name={changelogTarget.name ?? changelogTarget.id ?? changelogTarget.repo}
          version={changelogTarget.version ?? ''}
          changelog={changelogTarget.changelog ?? []}
          currentVersion={changelogTarget.installed?.version}
          onClose={() => setChangelogTarget(null)}
        />
      ) : null}
      {sourcesOpen ? (
        <PluginSourceDrawer
          onClose={() => setSourcesOpen(false)}
          onChanged={() => {
            // A source edit/sync changed the index, so the merged list and both
            // counts are stale. `sourcesVersion` re-runs the ONE source-count
            // read instead of duplicating it inline, and `loadSourceIndex`
            // covers the scanned badge.
            void load();
            void loadSourceIndex();
            setSourcesVersion((v) => v + 1);
          }}
        />
      ) : null}
      </div>
    </>
  );
}
