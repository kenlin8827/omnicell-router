/**
 * Identity material every console-originated gateway call carries — the
 * playground page and its replay sidecar share ONE spelling, because the
 * backend classifies both as the `playground` client family
 * (`backend/src/utils/client-families.ts`).
 */

/** Self-declared client id on every gateway call these surfaces make.
 *
 *  Sent BOTH as `User-Agent` and as the `X-Ocr-Client` hint, because a browser
 *  webview SILENTLY DROPS a script-set `User-Agent` on `fetch` (the browser
 *  sends its own, which the console classifies as `unknown` / `Mozilla/5.0`) —
 *  verified empirically. The custom header survives, and the backend prefers
 *  it over the UA for family classification. The `<product>/<version>` shape is
 *  what `clientFamilyOf` matches in both channels, and the copied cURL samples
 *  carry the same value so a pasted sample reproduces the request that was
 *  actually sent. Display-only, exactly like every other UA (ADR-0002): never
 *  an identity or routing input. */
export const PG_CLIENT_ID = `OmniCellRouter-Playground/${__APP_VERSION__}`;

/** Custom header carrying `PG_CLIENT_ID` (the browser drops a script-set
 *  `User-Agent` on `fetch`, so the custom header is the reliable channel the
 *  backend prefers for family classification). Sent alongside that UA. */
export const HDR_CLIENT_HINT = 'X-Ocr-Client';

const pgUid = (): string =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

/** A fresh `pg_`-prefixed gateway session id for one playground conversation
 *  (or one replay run — a replay is its own session, never the replayed one). */
export const mintPlaygroundSessionId = (): string => `pg_${pgUid().replace(/-/g, '').slice(0, 16)}`;
