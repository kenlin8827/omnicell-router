/**
 * Locate or download the mihomo binary (ADR-0022).
 *
 * Search order when `binaryPath` is empty:
 *   1. `<ocrHome>/bin/mihomo` (`.exe` on Windows) — where the installer writes
 *   2. PATH
 * A configured `binaryPath` that does not exist is a miss: the operator named
 * a file, so a different binary must not be substituted.
 *
 * The downloader fetches a MetaCubeX/mihomo GitHub release asset that matches
 * OS/arch, unpacks gzip (unix) or zip (windows), and installs it under
 * `<ocrHome>/bin`. The asset streams into a sidecar-backed `.part` file, so an
 * interrupted transfer continues where it stopped instead of starting over, and
 * a published `sha256` is verified before anything is unpacked
 * (see `proxy/asset-download.ts`). `fetchImpl` is injectable so tests never
 * touch the network.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { unzipSync } from 'fflate';
import { githubHeaders } from '../harness/common/github.js';
import { getOcrHomeDir } from '../cli/paths.js';
import { githubFetch, githubSourcesFor } from '../utils/github.js';
import type { GitHubTransport } from '../utils/github.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import {
  assetPartPaths,
  cleanupAssetPart,
  downloadAssetToFile,
  parseAssetDigest,
  withAssetLock,
} from './asset-download.js';

export type MihomoBinarySource = 'configured' | 'home' | 'path';

const RELEASE_API = 'https://api.github.com/repos/MetaCubeX/mihomo/releases';
/** Unauthenticated api.github.com is capped at 60 requests/hour (403 past the cap).
 * The release page redirect carries the same tag without the API quota, so it is
 * the fallback when the API refuses us. */
const LATEST_RELEASE_PAGE = 'https://github.com/MetaCubeX/mihomo/releases/latest';
const DOWNLOAD_BASE = 'https://github.com/MetaCubeX/mihomo/releases/download';
const MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024;
const USER_AGENT = 'omnicell-router';

/** Test seam: the route installer uses this when a suite must not touch GitHub. */
let fetchOverride: typeof fetch | undefined;

export function setMihomoDownloadFetchForTests(impl?: typeof fetch): void {
  fetchOverride = impl;
}

export function mihomoExecutableName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'mihomo.exe' : 'mihomo';
}

export function defaultMihomoBinaryPath(platform: NodeJS.Platform = process.platform): string {
  return path.join(getOcrHomeDir(), 'bin', mihomoExecutableName(platform));
}

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** First PATH entry that contains `name` (Windows also tries `name.exe`). */
export function findOnPath(name: string, pathEnv: string = process.env.PATH || ''): string | null {
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const dir of pathEnv.split(sep)) {
    if (!dir.trim()) continue;
    const candidate = path.join(dir, name);
    if (isFile(candidate)) return candidate;
    if (process.platform === 'win32' && !name.toLowerCase().endsWith('.exe')) {
      const exe = `${candidate}.exe`;
      if (isFile(exe)) return exe;
    }
  }
  return null;
}

export function resolveMihomoBinary(
  binaryPath?: string,
  pathEnv?: string,
): { path: string | null; source: MihomoBinarySource | null } {
  const configured = (binaryPath || '').trim();
  if (configured) {
    const abs = path.resolve(configured);
    return isFile(abs) ? { path: abs, source: 'configured' } : { path: null, source: null };
  }
  const home = defaultMihomoBinaryPath();
  if (isFile(home)) return { path: home, source: 'home' };
  const found = findOnPath(mihomoExecutableName(), pathEnv);
  return found ? { path: found, source: 'path' } : { path: null, source: null };
}

export interface MihomoAsset {
  name: string;
  gzip: boolean;
}

/**
 * Release asset filename for this OS/arch. `tag` is the GitHub tag
 * (`v1.19.15`). Null when mihomo publishes no build for the pair.
 */
export function mihomoAssetName(platform: NodeJS.Platform, arch: string, tag: string): MihomoAsset | null {
  const goos = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : null;
  const goarch =
    arch === 'x64' ? 'amd64' :
    arch === 'arm64' ? 'arm64' :
    arch === 'ia32' ? '386' :
    arch === 'arm' ? 'armv7' :
    null;
  if (!goos || !goarch || !tag) return null;
  const gzip = goos !== 'windows';
  return { name: `mihomo-${goos}-${goarch}-${tag}.${gzip ? 'gz' : 'zip'}`, gzip };
}

export interface InstallMihomoOptions {
  /** Install destination. Default `<ocrHome>/bin/mihomo`. */
  destPath?: string;
  /** Tag (`v1.19.15` or `1.19.15`). Absent = the GitHub `latest` release. */
  version?: string;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Download progress in bytes of the WHOLE asset, so a resumed run starts off
   *  the origin. `total` is 0 when the host sends no Content-Length (GitHub's
   *  object host usually does). */
  onProgress?: (downloaded: number, total: number) => void;
  /** Cancels the lookup and the transfer. The downloaded prefix is KEPT, so the
   *  next attempt continues (ADR-0022) — cancelling an install is a pause, not
   *  a restart. */
  signal?: AbortSignal;
  /** Discard any staged partial and download from byte zero. */
  restart?: boolean;
}

export interface InstallMihomoResult {
  ok: boolean;
  path?: string;
  version?: string;
  error?: string;
  code?: string;
  /** Bytes reused from an interrupted transfer instead of refetched. */
  resumedFrom?: number;
  /** True when the published asset digest was checked over the downloaded file. */
  verified?: boolean;
  /** Companion files extracted next to the binary (Windows `wintun.dll`). */
  extras?: string[];
}

interface UnpackedArchive {
  exe: Buffer;
  extras: Array<{ name: string; data: Buffer }>;
}

/**
 * Windows TUN needs `wintun.dll` beside `mihomo.exe`. Official archives that
 * bundle it carry it as a sibling entry — keep it instead of discarding every
 * non-executable entry (which left TUN unable to start after an install).
 */
function unpack(buf: Buffer, gzip: boolean): UnpackedArchive {
  if (gzip) return { exe: zlib.gunzipSync(buf), extras: [] };
  const entries = unzipSync(new Uint8Array(buf));
  const names = Object.keys(entries);
  const preferred = names.find((name) => /(^|\/)mihomo\.exe$/i.test(name))
    ?? names.find((name) => /(^|\/)mihomo$/i.test(name))
    ?? names.find((name) => name.toLowerCase().endsWith('.exe'))
    ?? names.find((name) => !name.endsWith('/'));
  if (!preferred) throw new Error('zip contained no executable');
  const extrasByName = new Map<string, Buffer>();
  for (const name of names) {
    if (name === preferred || name.endsWith('/')) continue;
    const base = name.split(/[\\/]/).pop() || '';
    // Only the wintun driver is needed at runtime; ignore docs/readmes.
    if (/^wintun(?:\.dll|[-._].*\.dll)$/i.test(base)) {
      extrasByName.set('wintun.dll', Buffer.from(entries[name]));
    }
  }
  return {
    exe: Buffer.from(entries[preferred]),
    extras: [...extrasByName].map(([name, data]) => ({ name, data })),
  };
}

/**
 * Resolve the latest tag from the release-page redirect (no api.github.com).
 * `redirect: 'manual'` exposes the 3xx Location; a runtime that followed the
 * redirect anyway leaves the tag in the final page's HTML. The transport's
 * `read` demotes a mirror whose page carries neither and retries the origin.
 */
async function tagFromReleasePage(res: Response): Promise<string | null> {
  const fromLocation = (res.headers.get('location') || '').match(/\/releases\/tag\/([^/?#]+)/);
  if (fromLocation) return decodeURIComponent(fromLocation[1]);
  if (!res.ok) return null;
  const html = await res.text();
  const fromHtml = html.match(/\/releases\/tag\/(v?[0-9][^"'\s/?#]*)/);
  return fromHtml ? decodeURIComponent(fromHtml[1]) : null;
}

async function resolveTagFromReleasePage(fetchImpl: GitHubTransport, signal?: AbortSignal): Promise<string | null> {
  try {
    return await fetchImpl.read(
      LATEST_RELEASE_PAGE,
      {
        headers: { 'User-Agent': USER_AGENT },
        redirect: 'manual',
        ...(signal ? { signal } : {}),
      },
      tagFromReleasePage,
    );
  } catch {
    // No tag: the caller reports the original API failure.
    return null;
  }
}

/**
 * Install the Clash core binary (ADR-0022). Serialised per destination: the
 * release lookup, the download, the unpack and the rename are ONE critical
 * section, so two clicks (or two console tabs) cannot interleave writes into the
 * same staging file and rename a half-written binary into place.
 */
export async function installMihomoBinary(opts: InstallMihomoOptions = {}): Promise<InstallMihomoResult> {
  const dest = opts.destPath ?? defaultMihomoBinaryPath(opts.platform ?? process.platform);
  return withAssetLock(dest, () => installUnlocked(opts, dest));
}

async function installUnlocked(opts: InstallMihomoOptions, dest: string): Promise<InstallMihomoResult> {
  const transport = opts.fetchImpl ?? fetchOverride ?? fetch;
  const fetchImpl = githubFetch(transport, 'direct');
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const requested = (opts.version || '').trim();
  const tag = requested ? (requested.startsWith('v') ? requested : `v${requested}`) : '';
  const api = tag ? `${RELEASE_API}/tags/${encodeURIComponent(tag)}` : `${RELEASE_API}/latest`;
  let release: { tag_name?: unknown; assets?: unknown } | null = null;
  let lookupFailure: InstallMihomoResult = {
    ok: false,
    code: 'release-lookup-failed',
    error: 'Clash core release lookup failed',
  };
  let lookupStatus = 0;
  try {
    const payload = await fetchImpl.read<{ tag_name?: unknown; assets?: unknown }>(
      api,
      { headers: githubHeaders(), ...(opts.signal ? { signal: opts.signal } : {}) },
      async (res) => {
        lookupStatus = res.status;
        return res.ok ? (await res.json()) as { tag_name?: unknown; assets?: unknown } : null;
      },
    );
    if (payload) {
      release = payload;
    } else {
      // 403 is the anonymous hourly cap; 429 is abuse detection. Both mean
      // "retry through the release page, not through the API".
      const hint = lookupStatus === 403 || lookupStatus === 429
        ? ' — GitHub API rate limit; set GITHUB_TOKEN or retry later'
        : '';
      lookupFailure = { ok: false, code: 'release-lookup-failed', error: `Clash core release lookup failed (${lookupStatus})${hint}` };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'network error';
    lookupFailure = { ok: false, code: 'release-lookup-failed', error: `Clash core release lookup failed (${message})` };
  }

  let version = '';
  let wanted: MihomoAsset | null = null;
  let downloadUrl = '';
  let assetDigest: string | undefined;
  if (release) {
    version = typeof release.tag_name === 'string' && release.tag_name.trim() ? release.tag_name.trim() : tag;
    if (!version) return { ok: false, code: 'release-lookup-failed', error: 'Clash core release has no tag' };
    wanted = mihomoAssetName(platform, arch, version);
    if (!wanted) {
      return { ok: false, code: 'unsupported-platform', error: `no Clash core build for ${platform}/${arch}` };
    }
    const assets = Array.isArray(release.assets)
      ? release.assets as Array<{ name?: unknown; browser_download_url?: unknown; digest?: unknown }>
      : [];
    const asset = assets.find((item) => item.name === wanted!.name);
    downloadUrl = asset && typeof asset.browser_download_url === 'string' ? asset.browser_download_url : '';
    // GitHub publishes the asset digest; the page-derived URL below has none.
    assetDigest = parseAssetDigest(asset?.digest);
    if (!downloadUrl) {
      return { ok: false, code: 'asset-missing', error: `release ${version} has no ${wanted.name}` };
    }
  } else {
    // API refused: take the tag from the release page and build the canonical
    // download URL — the asset spelling is derived from the tag, not listed.
    version = tag || (await resolveTagFromReleasePage(fetchImpl, opts.signal)) || '';
    if (!version) return lookupFailure;
    wanted = mihomoAssetName(platform, arch, version);
    if (!wanted) {
      return { ok: false, code: 'unsupported-platform', error: `no Clash core build for ${platform}/${arch}` };
    }
    downloadUrl = `${DOWNLOAD_BASE}/${encodeURIComponent(version)}/${encodeURIComponent(wanted.name)}`;
  }

  // The asset lands in a `.part` file beside the destination: a transfer that
  // dies keeps its progress, the next attempt asks the host for the missing
  // tail, and nothing is unpacked until the digest (when published) matches.
  const { partPath } = assetPartPaths(dest);
  const downloaded = await downloadAssetToFile({
    url: downloadUrl,
    sources: githubSourcesFor(downloadUrl, 'direct'),
    partPath,
    fetchImpl: transport,
    maxBytes: MAX_DOWNLOAD_BYTES,
    ...(opts.restart ? { discardPartial: true } : {}),
    ...(assetDigest ? { sha256: assetDigest } : {}),
    headers: { 'User-Agent': USER_AGENT },
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
  });
  if (!downloaded.ok) {
    if (downloaded.code === 'download-too-large') {
      return { ok: false, code: 'download-too-large', error: 'Clash core download exceeded 80MB' };
    }
    return { ok: false, code: downloaded.code, error: `Clash core ${downloaded.error}` };
  }

  let packed: Buffer;
  try {
    packed = fs.readFileSync(partPath);
  } catch (err) {
    cleanupAssetPart(partPath);
    const message = err instanceof Error ? err.message : 'read failed';
    return { ok: false, code: 'download-failed', error: `could not read the downloaded asset (${message})` };
  }
  let unpacked: UnpackedArchive;
  try {
    unpacked = unpack(packed, wanted.gzip);
  } catch {
    // The asset arrived whole (and digest-verified when the API published one),
    // so a second copy would unpack just as badly — drop the part and let the
    // next attempt refetch rather than replay the same bad bytes.
    cleanupAssetPart(partPath);
    return { ok: false, code: 'unpack-failed', error: 'Clash core archive could not be unpacked' };
  }
  cleanupAssetPart(partPath);
  const bytes = unpacked.exe;
  if (bytes.length === 0) return { ok: false, code: 'unpack-failed', error: 'mihomo archive was empty' };
  const destDir = path.dirname(dest);
  try {
    fs.mkdirSync(destDir, { recursive: true });
    const tmp = `${dest}.download`;
    fs.writeFileSync(tmp, bytes);
    if (platform !== 'win32') fs.chmodSync(tmp, 0o755);
    renameWithRetry(tmp, dest);
    if (platform !== 'win32') fs.chmodSync(dest, 0o755);
    for (const extra of unpacked.extras) {
      // Extracted basename is fixed by `unpack` (wintun.dll); write atomically
      // beside the executable so mihomo's LoadLibrary finds it.
      const target = path.join(destDir, extra.name);
      const tmpExtra = `${target}.download`;
      fs.writeFileSync(tmpExtra, extra.data);
      if (platform !== 'win32') fs.chmodSync(tmpExtra, 0o644);
      renameWithRetry(tmpExtra, target);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'write failed';
    return { ok: false, code: 'install-failed', error: `could not install mihomo (${message})` };
  }
  return {
    ok: true,
    path: dest,
    version,
    resumedFrom: downloaded.resumedFrom,
    verified: downloaded.verified,
    ...(unpacked.extras.length ? { extras: unpacked.extras.map((e) => e.name) } : {}),
  };
}
