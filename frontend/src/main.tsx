import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
import { I18nProvider, resolveInitialLang } from './i18n/I18nContext';
import { loadLocale } from './i18n/locales';
import { resolveStoredTheme, THEME_STORAGE_KEY } from './lib/theme';
import { installExternalOpenInterceptor } from './lib/openExternal';
import { installSessionGuard } from './lib/sessionGuard';
import { GlobalContextMenu } from './components/GlobalContextMenu';
// Self-hosted fonts (no external CDN dependency: works offline / intranet / mainland China)

import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/600.css';
import '@fontsource/jetbrains-mono/700.css';
import '@fontsource/noto-sans-sc/400.css';
import '@fontsource/noto-sans-sc/500.css';
import '@fontsource/noto-sans-sc/600.css';
import '@fontsource/noto-sans-sc/700.css';
import './styles/typography.css';
import './styles/index.css';
import './styles/shell.css';
import './styles/clients.css';
import './styles/tiers.css';

// Apply the persisted theme before first paint: the auth gate renders
// LoginPage without mounting Layout (which owns the theme picker), so
// otherwise the pre-login views always show the default theme. A stored value
// outside the current light/dark/system set resolves to 'system'.
document.documentElement.setAttribute(
  'data-theme',
  resolveStoredTheme(localStorage.getItem(THEME_STORAGE_KEY)),
);
installExternalOpenInterceptor();
// Below the API client and above the first request: every 401 from
// /api/admin/* (dead session) then re-locks the console instead of each page
// rendering its own "HTTP 401" failure.
installSessionGuard();
// Boot: the active language is known synchronously (stored preference → browser
// locale), so await exactly ONE locale chunk and only then mount. Every locale
// table is a dynamic chunk (i18n/locales/index.ts) — the entry bundle carries
// no translation copy — and mounting after the await keeps `t()` and the raw
// dictionary synchronous with zero first-frame flash.
const bootstrap = async (): Promise<void> => {
  const { lang, dict } = await loadLocale(resolveInitialLang());
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <I18nProvider initialLang={lang} initialDict={dict}>
        <BrowserRouter basename={import.meta.env.BASE_URL}>
          <App />
          <GlobalContextMenu />
        </BrowserRouter>
      </I18nProvider>
    </React.StrictMode>
  );
};

void bootstrap().catch((err) => {
  // Only reachable when even the English fallback chunk cannot load — the
  // built assets are broken (stale hash, missing dist). Log loudly.
  console.error('[boot] failed to load the console locale bundle', err);
});
