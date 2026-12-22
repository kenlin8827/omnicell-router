import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { DEFAULT_DEV_CONSOLE_PORT, DEFAULT_DEV_PORT } from './src/lib/defaults';

// Single source of truth for the app version: the repository root package.json.
// Injected at build time as the global __APP_VERSION__ (declared in src/vite-env.d.ts).
const appVersion =
  (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string })
    .version ?? '0.0.0';

// Console pages live under /admin/ everywhere (dev + build) so dev URLs match
// production exactly; the dev server auto-redirects / → /admin/. The router
// basename in main.tsx follows import.meta.env.BASE_URL. Backend serves the
// dist under /admin/ — see backend/src/routes/console.ts.
export default defineConfig({
  plugins: [react()],
  base: '/admin/',
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  server: {
    // Bind ALL interfaces: the default `localhost` binding can land on ::1
    // only (Windows resolves localhost to IPv4 first in some resolvers),
    // leaving 127.0.0.1 refused and the console blank. The wildcard is also
    // why scripts/dev.ts probes 0.0.0.0 AND :: — on Windows a bind to one
    // address does not reveal a listener on the other.
    host: true,
    port: DEFAULT_DEV_CONSOLE_PORT,
    // Never wander to the next free port. `scripts/dev.ts` announces ONE
    // console URL and refuses to boot a second stack on a busy port; without
    // this, a leftover Vite from an older session keeps the announced port and
    // the new console silently lands on 5174 — so the page an operator is
    // looking at can be polling a backend that already died, while the error
    // names only the port. A busy port must abort the stack, not disguise it.
    strictPort: true,
    proxy: {
      // Dev API target = the gateway the dev stack started. scripts/dev.ts
      // resolves ONE port for both children and injects it as PORT here, so
      // this fallback only matters when the frontend runs alone — it mirrors
      // backend DEFAULT_DEV_PORT (never the installed 4000 gateway, never the
      // crowded 3000 dev range).
      '/api': {
        target: `http://127.0.0.1:${process.env.PORT ?? DEFAULT_DEV_PORT}`,
        changeOrigin: true,
      },
      '/v1': {
        target: `http://127.0.0.1:${process.env.PORT ?? DEFAULT_DEV_PORT}`,
        changeOrigin: true,
      },
      // Path-addressed Gemini inference surface (generateContent / streamGenerateContent).
      '/v1beta': {
        target: `http://127.0.0.1:${process.env.PORT ?? DEFAULT_DEV_PORT}`,
        changeOrigin: true,
      },
      // Proxy auto-config (ADR-0022) lives at the gateway root, not under /api.
      '/proxy.pac': {
        target: `http://127.0.0.1:${process.env.PORT ?? DEFAULT_DEV_PORT}`,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
  },
});
