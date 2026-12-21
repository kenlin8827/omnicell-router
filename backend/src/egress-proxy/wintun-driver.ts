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
/** SHA-256 of each official Wintun 0.14.1 `wintun.dll`, keyed by archive folder. */
export const WINTUN_DLL_SHA256: Record<'amd64' | 'arm' | 'arm64' | 'x86', string> = {
  amd64: 'e5da8447dc2c320edc0fc52fa01885c103de8c118481f683643cacc3220dafce',
  arm: 'daad267411ecdc70a0535e274d2c3e9da3d0084bdac7662cb8424dd4a031b4d9',
  arm64: 'f7ba89005544be9d85231a9e0d5f23b2d15b3311667e2dad0debd344918a3f80',
  x86: 'd694fa46ab4cfebcb2632d094c7aa97278eef2f8052438621766d863ae98a931',
};
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const USER_AGENT = 'omnicell-router';

let fetchOverride: typeof fetch | undefined;
let sha256Override: string | undefined;
let dllSha256Override: string | undefined;

/** Test seam: suites must not reach wintun.net (mirrors the core installer seam). */
export function setWintunDownloadForTests(opts?: { fetchImpl?: typeof fetch; sha256?: string; dllSha256?: string }): void {
  fetchOverride = opts?.fetchImpl;
  sha256Override = opts?.sha256;
  dllSha256Override = opts?.dllSha256;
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
 * beside the core executable first, then System32, then PATH. Every candidate
 * must match the pinned official digest for this architecture. A self-written
 * `.sha256` sidecar is not a trust root.
 */
export function findWintunDll(
  binaryPath: string,
  env: { SystemRoot?: string; windir?: string; PATH?: string; Path?: string } = process.env,
  arch: string = process.arch,
): string | null {
  const beside = wintunDllPath(binaryPath);
  if (verifiedWintunDll(beside, arch)) return beside;
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  const system = path.join(root, 'System32', 'wintun.dll');
  if (verifiedWintunDll(system, arch)) return system;
  const pathValue = env.PATH || env.Path || '';
  for (const entry of pathValue.split(path.delimiter)) {
    const dir = entry.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const candidate = path.join(dir, 'wintun.dll');
    if (verifiedWintunDll(candidate, arch)) return candidate;
  }
  return null;
}

function dllDigest(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function bufferDigest(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function expectedDllSha256(arch: string): string | undefined {
  if (dllSha256Override) return dllSha256Override;
  const dir = wintunArchDir(arch);
  if (dir === 'amd64' || dir === 'arm' || dir === 'arm64' || dir === 'x86') return WINTUN_DLL_SHA256[dir];
  return undefined;
}

/** A candidate counts only when its bytes match the pinned official DLL. */
function verifiedWintunDll(file: string, arch: string): boolean {
  if (!isFile(file)) return false;
  const expected = expectedDllSha256(arch);
  if (!expected) return false;
  try {
    return dllDigest(file) === expected;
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
    if (verifiedWintunDll(dest, arch)) {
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
    const expectedDll = expectedDllSha256(arch);
    if (!expectedDll || bufferDigest(dll) !== expectedDll) {
      return { ok: false, code: 'checksum-failed', error: 'Wintun DLL digest does not match the pinned official build' };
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
