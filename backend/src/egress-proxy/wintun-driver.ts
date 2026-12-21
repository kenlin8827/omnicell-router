/**
 * Windows Wintun driver installer (ADR-0060).
 *
 * The MetaCubeX release archives carry only `mihomo.exe`; TUN needs
 * `wintun.dll` beside it. The console offers a download action for that
 * `driver-missing` refusal, so the official Wintun archive is fetched from
 * wintun.net, checked against a pinned SHA-256 and unpacked for the host
 * architecture into the same directory as the core executable.
 *
 * Download state rides the shared resumable asset downloader
 * (`proxy/asset-download.ts`): an interrupted fetch keeps its `.part`, and a
 * retry continues from the recorded bytes. The installer writes the DLL
 * atomically and serialises per destination.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { renameWithRetry } from '../utils/atomic-write.js';
import {
  assetPartPaths,
  cleanupAssetPart,
  downloadAssetToFile,
  withAssetLock,
} from './asset-download.js';

export const WINTUN_VERSION = '0.14.1';
export const WINTUN_URL = `https://www.wintun.net/builds/wintun-${WINTUN_VERSION}.zip`;
/** SHA-256 of the official `wintun-0.14.1.zip` from wintun.net. */
export const WINTUN_SHA256 = '07c256185d6ee3652e09fa55c0b673e2624b565e02c4b9091c79ca7d2f24ef51';
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const USER_AGENT = 'omnicell-router';

let fetchOverride: typeof fetch | undefined;
let sha256Override: string | undefined;

/** Test seam: suites must not reach wintun.net (mirrors the core installer seam). */
export function setWintunDownloadForTests(opts?: { fetchImpl?: typeof fetch; sha256?: string }): void {
  fetchOverride = opts?.fetchImpl;
  sha256Override = opts?.sha256;
}

export interface InstallWintunOptions {
  /** The installed core executable; `wintun.dll` lands in its directory. */
  binaryPath: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (downloaded: number, total: number) => void;
  /** Discard a staged partial and fetch from byte zero. */
  restart?: boolean;
}

export interface InstallWintunResult {
  ok: boolean;
  path?: string;
  version?: string;
  error?: string;
  code?: string;
  resumedFrom?: number;
  verified?: boolean;
  /** A copy was already present at the destination; no request was made. */
  alreadyInstalled?: boolean;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function wintunArchDir(arch: string): string | null {
  if (arch === 'x64') return 'amd64';
  if (arch === 'arm64') return 'arm64';
  if (arch === 'ia32') return 'x86';
  if (arch === 'arm') return 'arm';
  return null;
}

export function wintunDllPath(binaryPath: string): string {
  return path.join(path.dirname(binaryPath), 'wintun.dll');
}

/**
 * Locate a loadable `wintun.dll` the same way the TUN capability probe does:
 * beside the core executable first, then System32, then PATH. A copy beside
 * the core counts only when `wintun.dll.sha256` matches that file. System32
 * and PATH copies remain accepted for mihomo's LoadLibrary lookup.
 */
export function findWintunDll(
  binaryPath: string,
  env: { SystemRoot?: string; windir?: string; PATH?: string; Path?: string } = process.env,
): string | null {
  const beside = wintunDllPath(binaryPath);
  if (verifiedWintunDll(beside)) return beside;
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  const system = path.join(root, 'System32', 'wintun.dll');
  if (isFile(system)) return system;
  const pathValue = env.PATH || env.Path || '';
  for (const entry of pathValue.split(path.delimiter)) {
    const dir = entry.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const candidate = path.join(dir, 'wintun.dll');
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function dllDigest(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** A beside-the-core copy counts only when this installer recorded its digest. */
function verifiedWintunDll(file: string): boolean {
  if (!isFile(file)) return false;
  try {
    return fs.readFileSync(`${file}.sha256`, 'utf8').trim() === dllDigest(file);
  } catch {
    return false;
  }
}

function unpackWintun(archive: Buffer, arch: string): Buffer | null {
  const dir = wintunArchDir(arch);
  if (!dir) return null;
  const entries = unzipSync(new Uint8Array(archive));
  const wanted = new RegExp(`(^|/)bin/${dir}/wintun\\.dll$`, 'i');
  const name = Object.keys(entries).find((entry) => wanted.test(entry));
  return name ? Buffer.from(entries[name]) : null;
}

export async function installWintunDriver(opts: InstallWintunOptions): Promise<InstallWintunResult> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return { ok: false, code: 'unsupported-platform', error: 'the Wintun driver is only used on Windows' };
  }
  const arch = opts.arch ?? process.arch;
  if (!wintunArchDir(arch)) {
    return { ok: false, code: 'unsupported-arch', error: `no Wintun build for ${arch}` };
  }
  const dest = wintunDllPath(opts.binaryPath);
  return withAssetLock(dest, async () => {
    if (verifiedWintunDll(dest)) {
      return { ok: true, path: dest, version: WINTUN_VERSION, verified: true, alreadyInstalled: true };
    }
    const transport = opts.fetchImpl ?? fetchOverride ?? fetch;
    const { partPath } = assetPartPaths(dest);
    const downloaded = await downloadAssetToFile({
      url: WINTUN_URL,
      partPath,
      fetchImpl: transport,
      maxBytes: MAX_ARCHIVE_BYTES,
      sha256: sha256Override ?? WINTUN_SHA256,
      headers: { 'User-Agent': USER_AGENT },
      ...(opts.restart ? { discardPartial: true } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
    });
    if (!downloaded.ok) {
      const error = downloaded.code === 'download-too-large'
        ? `Wintun driver download exceeded ${MAX_ARCHIVE_BYTES / 1048576}MB`
        : `Wintun driver ${downloaded.error}`;
      return { ok: false, code: downloaded.code, error };
    }
    let packed: Buffer;
    try {
      packed = fs.readFileSync(partPath);
    } catch (err) {
      cleanupAssetPart(partPath);
      const message = err instanceof Error ? err.message : 'read failed';
      return { ok: false, code: 'download-failed', error: `could not read the Wintun driver archive (${message})` };
    }
    let dll: Buffer | null;
    try {
      dll = unpackWintun(packed, arch);
    } catch {
      cleanupAssetPart(partPath);
      return { ok: false, code: 'unpack-failed', error: 'Wintun driver archive could not be unpacked' };
    }
    cleanupAssetPart(partPath);
    if (!dll) {
      return { ok: false, code: 'asset-missing', error: `Wintun archive has no ${wintunArchDir(arch)} wintun.dll` };
    }
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.download`;
      fs.writeFileSync(tmp, dll);
      renameWithRetry(tmp, dest);
      fs.writeFileSync(`${dest}.sha256`, `${dllDigest(dest)}\n`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'write failed';
      return { ok: false, code: 'install-failed', error: `could not install wintun.dll (${message})` };
    }
    return {
      ok: true,
      path: dest,
      version: WINTUN_VERSION,
      resumedFrom: downloaded.resumedFrom,
      verified: downloaded.verified,
    };
  });
}
