import React, { useEffect, useState } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { Layout } from './components/Layout';
import { OverviewPage } from './pages/OverviewPage';
import { TiersPage } from './pages/TiersPage';
import { ProvidersPage } from './pages/ProvidersPage';
import { ModelsPage } from './pages/ModelsPage';
import { CatalogSourcesPage } from './pages/CatalogSourcesPage';
import { EgressPage } from './pages/proxy/EgressPage';
import { GlobalProxyPage } from './pages/proxy/GlobalProxyPage';
import { ModelEgressRulesPage } from './pages/proxy/ModelEgressRulesPage';
import { HostEgressRulesPage } from './pages/proxy/HostEgressRulesPage';
import { IngressPage, IngressRoute } from './pages/proxy/IngressPage';
import { TokenSaverPage } from './pages/TokenSaverPage';
import { ApiKeysPage } from './pages/ApiKeysPage';
import { GuardrailsPage } from './pages/GuardrailsPage';
import { BreakerRulesPage } from './pages/BreakerRulesPage';
import { SessionsPage } from './pages/SessionsPage';
import { UsagePage, USAGE_OBSERVATION_PATH } from './pages/UsagePage';
import { RateLimitPage } from './pages/RateLimitPage';
import { FailuresPage } from './pages/FailuresPage';
import { QuotaPage } from './pages/QuotaPage';
import { LogsPage } from './pages/LogsPage';
import { CapturesPage } from './pages/CapturesPage';
import { ClientsRoute } from './pages/ClientsPage';
import { EnvironmentsPage } from './pages/EnvironmentsPage';
import { SettingsPage } from './pages/SettingsPage';
import { PluginsManagePage } from './pages/PluginsManagePage';
import { PluginsActivityPage } from './pages/PluginsActivityPage';
import { PluginsMarketPage } from './pages/PluginsMarketPage';
import { PluginsUpdatesPage } from './pages/PluginsUpdatesPage';
import { AutoPage } from './pages/AutoPage';
import { CombosPage } from './pages/CombosPage';
import { RouteEntriesPage } from './pages/RouteEntriesPage';
import { YamlPage } from './pages/YamlPage';
import { LocalEnginesPage } from './pages/LocalEnginesPage';
import { LocalMonitorPage } from './pages/LocalMonitorPage';
import { ModelMarketPage } from './pages/ModelMarketPage';
import { InstalledModelsPage } from './pages/InstalledModelsPage';
import { LocalRunPage } from './pages/LocalRunPage';
import { LocalSettingsPage } from './pages/LocalSettingsPage';
import { HarnessPage } from './pages/HarnessPage';
import { McpDebugPage } from './pages/McpDebugPage';
import { ConfirmProvider } from './components/ConfirmProvider';
import { ToastProvider } from './components/ToastProvider';
import { TooltipProvider } from './components/TooltipProvider';
import { LoginPage } from './pages/LoginPage';
import { api } from './lib/api';
import { SESSION_EXPIRED_EVENT } from './lib/sessionGuard';

type AuthGateState = 'checking' | 'ok' | 'locked';

/**
 * `/plugins` — the retired flat address of the plugin family.
 *
 * It redirects to `installed` (the page it always was) and CARRIES THE QUERY
 * STRING: `/plugins?plugin=cursor-gateway` is a real deep link the Client Hub
 * emits, and a bare `<Navigate to="...">` would drop the parameter and land the
 * operator on the list instead of the drawer it named. One hop, any era.
 */
const PluginFamilyRedirect: React.FC = () => {
  const { search } = useLocation();
  return <Navigate to={`/plugins/installed${search}`} replace />;
};

export const App: React.FC = () => {
  // Console-auth gate: on boot, ask the gateway whether the webAuth console
  // login is active and whether this browser already holds a session cookie.
  const [authState, setAuthState] = useState<AuthGateState>('checking');
  /** Set when the gate was reached by an EXPIRY, not by a fresh boot: the
   *  login form then says why it reappeared instead of looking like a reload
   *  dropped the session for no reason. */
  const [sessionExpired, setSessionExpired] = useState(false);

  useEffect(() => {
    let alive = true;
    api
      .getAuthSession()
      .then((s) => {
        if (alive) setAuthState(s.authenticated ? 'ok' : 'locked');
      })
      .catch(() => {
        // Gateway unreachable (or older backend without the auth probe):
        // render the console as before instead of bricking the UI.
        if (alive) setAuthState('ok');
      });
    return () => {
      alive = false;
    };
  }, []);

  /** Any 401 from the admin surface re-locks the console (lib/sessionGuard
   *  patches fetch and fires this event). Deduplicated by the state itself:
   *  a burst of parallel requests all failing produces one lock. */
  useEffect(() => {
    const onExpired = () => {
      setSessionExpired(true);
      setAuthState((s) => (s === 'locked' ? s : 'locked'));
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  if (authState === 'checking') {
    return <div style={{ minHeight: '100vh' }} />;
  }
  if (authState === 'locked') {
    return (
      <LoginPage
        expired={sessionExpired}
        onSuccess={() => {
          setSessionExpired(false);
          setAuthState('ok');
        }}
      />
    );
  }

  return (
    <ToastProvider>
      <TooltipProvider>
      <ConfirmProvider>
        <Routes>
      <Route path="/" element={<Layout />}>
        <Route index element={<OverviewPage />} />
        <Route path="tiers" element={<TiersPage />} />
        <Route path="route-entries" element={<RouteEntriesPage />} />
        <Route path="auto" element={<AutoPage />} />
        <Route path="combos" element={<CombosPage />} />
        <Route path="api-keys" element={<ApiKeysPage />} />
        {/* The playground is rendered by Layout OUTSIDE this outlet so it stays
            mounted across navigation (a running stream, the transcript and the
            form state must survive leaving the page). The route only claims the
            path; see Layout's persistent host. */}
        <Route path="playground" element={null} />
        <Route path="providers" element={<ProvidersPage />} />
        <Route path="models" element={<ModelsPage />} />
        <Route path="catalog" element={<CatalogSourcesPage />} />
        <Route path="local-engines" element={<LocalEnginesPage />} />
        {/* The market's views are ROUTES, not view state: each keeps its
            own bookmark, Back entry and deep link, and the page (egress switch,
            transfer strip, caches) stays mounted across a tab change because it
            is one element. A view's segment names WHAT it reads (`catalog` =
            an engine's own table, `huggingface` = the Hub); the bare path and
            an unknown segment normalize to `recommended` inside the page. */}
        <Route path="model-market/catalog/:engine" element={<ModelMarketPage />} />
        <Route path="model-market/:tab?" element={<ModelMarketPage />} />
        {/* The catalog tab is PER ENGINE (`catalog/<engine>`): the registry may
            report several engines with `catalog: true`, and the page renders
            one official tab per engine. The engine segment is REQUIRED — an
            optional one would swallow the bare `catalog` URL (which must keep
            carrying `tab=catalog` so the page can normalize it to the first
            engine) — and a bare `catalog` normalizes inside the page. */}
        {/* Segments this page shipped under while the views were being split,
            one hop each: `official` named the catalog view by its authority and
            `search` named the mechanism instead of the source. An engine-named
            bookmark from that era falls through to `:tab?`, which normalizes an
            unknown segment inside the page. */}
        <Route path="model-market/official" element={<Navigate to="/model-market/catalog" replace />} />
        <Route path="model-market/search" element={<Navigate to="/model-market/huggingface" replace />} />
        <Route path="installed-models" element={<InstalledModelsPage />} />
        <Route path="local-run" element={<LocalRunPage />} />
        <Route path="local-monitor" element={<LocalMonitorPage />} />
        <Route path="local-settings" element={<LocalSettingsPage />} />
        {/*
         * ONE proxy family, nested by the direction traffic faces:
         *   global  = the machine-wide OS proxy entry (fixed to ingress)
         *   ingress = the listener this gateway OPENS and its rule table
         *   egress  = where outbound calls LEAVE (mode selector + its panel,
         *             with the embedded proxy core panel rendered below in `mihomo`)
         * Page file/component names derive from the path with the `proxy/`
         * directory carrying the parent: pages/proxy/IngressPage.tsx renders
         * IngressPage for /proxy/ingress, and so on (AGENTS.md console naming).
         */}
        <Route path="proxy">
          <Route path="global" element={<GlobalProxyPage />} />
          {/* Inbound proxy family: `/proxy/ingress` is the settings tab and
              `ingress/:tab` carries the log / hosts tabs. The retired flat
              `/proxy/ingress-log` and `/proxy/ingress-hosts` addresses redirect
              into the family. */}
          <Route path="ingress" element={<IngressPage />} />
          <Route path="ingress/:tab" element={<IngressRoute />} />
          <Route path="ingress-log" element={<Navigate to="/proxy/ingress/log" replace />} />
          <Route path="ingress-hosts" element={<Navigate to="/proxy/ingress/hosts" replace />} />
          {/* The proxy core panel's sections are sub-routes of the outbound
              page, nested under `mihomo` so the address says which surface owns
              them. One `*` route covers bare `/proxy/egress` and every proxy
              core section, so the page and its controller stay mounted across
              mode and section changes. `/proxy/egress/clash/*` is the retired
              spelling, canonicalised to `/mihomo/*` by EgressPage. */}
          <Route path="egress/*" element={<EgressPage />} />
          <Route path="model-egress-rules" element={<ModelEgressRulesPage />} />
          <Route path="host-egress-rules" element={<HostEgressRulesPage />} />
          {/* Retired spelling of the same page (it said "egress" while the rows
              are model-scoped); one hop, kept forever per the naming rule. */}
          <Route path="egress-patterns" element={<Navigate to="/proxy/model-egress-rules" replace />} />
          <Route path="mihomo" element={<Navigate to="/proxy/egress/mihomo/dashboard" replace />} />
          <Route path="clash" element={<Navigate to="/proxy/egress/mihomo/dashboard" replace />} />
          <Route path="system" element={<Navigate to="/proxy/global" replace />} />
          <Route index element={<Navigate to="/proxy/global" replace />} />
        </Route>
        {/*
         * Retired addresses, oldest last. Each hop is one rename, so a bookmark
         * saved at ANY point in this history resolves in a single redirect:
         *   /proxy-access      -> /ingress-proxy        -> /proxy/ingress
         *   /proxy-log         -> /ingress-proxy-log    -> /proxy/ingress/log
         *   /proxy-upstream    -> /egress-proxy         -> /proxy/egress
         *   /proxy-patterns    -> /proxy/egress-patterns  -> /proxy/model-egress-rules
         *   /proxy-clash                                -> /proxy/egress/mihomo/dashboard
         *   /proxy-system                               -> /proxy/global
         */}
        <Route path="proxy-access" element={<Navigate to="/proxy/ingress" replace />} />
        <Route path="proxy-log" element={<Navigate to="/proxy/ingress/log" replace />} />
        <Route path="proxy-upstream" element={<Navigate to="/proxy/egress" replace />} />
        <Route path="proxy-patterns" element={<Navigate to="/proxy/model-egress-rules" replace />} />
        <Route path="proxy-clash" element={<Navigate to="/proxy/egress/mihomo/dashboard" replace />} />
        <Route path="proxy-system" element={<Navigate to="/proxy/global" replace />} />
        <Route path="proxy-global" element={<Navigate to="/proxy/global" replace />} />
        <Route path="ingress-proxy" element={<Navigate to="/proxy/ingress" replace />} />
        <Route path="ingress-proxy-log" element={<Navigate to="/proxy/ingress/log" replace />} />
        <Route path="egress-proxy" element={<Navigate to="/proxy/egress" replace />} />
        <Route path="proxy-mihomo" element={<Navigate to="/proxy/egress/mihomo/dashboard" replace />} />
        {/* /local-models was the engine-management page's address before the
            local-model registry moved to /installed-models; the path still
            described the old contents, so it became /local-engines. */}
        <Route path="local-models" element={<Navigate to="/local-engines" replace />} />
        <Route path="token-saver" element={<TokenSaverPage />} />
        <Route path="clients" element={<Navigate to="/clients/config" replace />} />
        <Route path="clients/:tab/:clientId?" element={<ClientsRoute />} />
        <Route path="guardrails" element={<GuardrailsPage />} />
        <Route path="breaker-rules" element={<BreakerRulesPage />} />
        <Route path="sessions" element={<SessionsPage />} />
        <Route path="usage" element={<UsagePage />} />
        <Route path={USAGE_OBSERVATION_PATH.slice(1)} element={<UsagePage />} />
        <Route path="rate-limit" element={<RateLimitPage />} />
        <Route path="failures" element={<FailuresPage />} />
        <Route path="quota" element={<QuotaPage />} />
        <Route path="logs" element={<LogsPage />} />
        <Route path="captures" element={<CapturesPage />} />
        <Route path="environments" element={<EnvironmentsPage />} />
        <Route path="settings" element={<SettingsPage />} />
        {/*
         * ONE plugin family, four VIEWS of it, nested by what each one does:
         *   installed = this machine's state (upload / enable / uninstall / settings)
         *   market    = remote repositories the registry names (read + install)
         *   updates   = installed × repositories (compare + upgrade)
         *   activity  = job-level day JSONL each package wrote (check-in, …)
         * The page header carries the tab strip (`PluginFamilyNav`), so the nav
         * lists the family ONCE instead of peer entries; the paths stay
         * distinct so each view keeps its own bookmark, back-button entry and
         * deep link. `/plugins` itself is the retired flat address — one hop to
         * `installed`, which is the page it always was.
         */}
        <Route path="plugins">
          <Route index element={<PluginFamilyRedirect />} />
          <Route path="installed" element={<PluginsManagePage />} />
          <Route path="market" element={<PluginsMarketPage />} />
          <Route path="updates" element={<PluginsUpdatesPage />} />
          <Route path="activity" element={<PluginsActivityPage />} />
        </Route>
        <Route path="yaml" element={<YamlPage />} />
        <Route path="harness/plugins" element={<HarnessPage kind="plugin" />} />
        <Route path="harness/skills" element={<HarnessPage kind="skill" />} />
        <Route path="harness/mcp" element={<HarnessPage kind="mcp" />} />
        <Route path="harness/mcp-debug" element={<McpDebugPage />} />
        <Route path="harness/mcp-browser" element={<Navigate to="/harness/mcp-debug" replace />} />
        {/* Same page, landing harness in the URL: for a kind that WRITES into a client (a
            plugin package, an MCP server config) the runtime is part of the artifact's identity,
            so it must survive reload, bookmark and Back/Forward. The bare routes above redirect
            into the first harness that has a verified landing. A skill's rail selects a READER
            (fifteen runtimes load one `.agents/skills` tree), and it is in the URL for the same
            reason: which runtime you are looking at is a location, not view state. */}
        <Route path="harness/plugins/:harness" element={<HarnessPage kind="plugin" />} />
        <Route path="harness/skills/:harness" element={<HarnessPage kind="skill" />} />
        <Route path="harness/mcp/:harness" element={<HarnessPage kind="mcp" />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
        </Routes>
      </ConfirmProvider>
      </TooltipProvider>
    </ToastProvider>
  );
};
