/**
 * The plugin MARKETPLACE registry (ADR-0037).
 *
 * Every entry names a GitHub repository that publishes an OmniCellRouter
 * plugin: a `plugin.json` at the repository root (or at `subdir`). The console's
 * Plugin Market page (`/plugins/market`) reads this file, fetches each
 * repository's manifest and logo once, caches them under
 * `<ocrHome>/plugins/market-cache/`, and offers an install that lands through
 * the same pipeline an uploaded `.zip` takes.
 *
 * This file is DATA, not a module the backend imports: it is parsed with JSON5
 * (comments, single quotes and trailing commas are fine), so it may live beside
 * the plugin sources in a checkout and still be read by a packaged host — see
 * `backend/src/plugins/market.ts#parseRegistryText`.
 *
 * Precedence (first file that exists wins; a malformed file is an ERROR, never
 * a silent fall-through to the next one):
 *   1. `$OCR_PLUGIN_REGISTRY` — an absolute path (operator/test override)
 *   2. `<ocrHome>/plugins/registry.json` — per-environment, survives a checkout
 *   3. `plugins/registry.ts` — this file, in the repository checkout
 *
 * ENTRY SHAPE. A bare `owner/repo` string is the shorthand for `{ repo }` with
 * `method: 'release'` (it installs the zip the repository publishes). The object
 * form names the two things the shorthand cannot:
 *
 *   {
 *     repo:   'owner/repo',
 *     method: 'code' | 'release',   // default: 'release'
 *     ref?:   'v1.2.0',             // pin a tag/branch/commit instead of the default branch
 *     subdir?: 'plugin-a',          // one plugin inside a monorepo
 *   }
 *
 *   method: 'release' — download the packaged zip the repository publishes (a
 *     release asset named `<manifest.id>.zip`, or the one zip it commits).
 *     Nothing is built here, so an install cannot depend on a toolchain.
 *
 *   method: 'code' — build from the repository SOURCE, the way
 *     `bun run plugins:build` does: clone at the ref, run the plugin's own
 *     `bun install`, bundle with the shared packager, install the result. The
 *     LATEST version is the repository's default branch (a source tree has no
 *     "latest release"); an OLDER version can only be reached by a TAG, so
 *     pass `ref: 'v0.8.0'` for that. It needs `git` and `bun` on the gateway
 *     machine — the card says so before you click — and it runs a third-party
 *     repository's dependency install, which is why it is opt-in per entry and
 *     never the default.
 *
 * Removing a repository here removes its card; it never uninstalls a package an
 * operator already installed from it.
 */
export const plugins = [
  {
    repo: 'omnicell-router-plugins/qoder-cli-models',
    method: 'code',
  },
];
