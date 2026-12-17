/**
 * Cross-platform storage media detector for local model paths.
 *
 * Identifies whether a model resides on an SSD/NVMe drive, a spinning HDD, or a
 * network share so run planning, engine launch policy, and Auto-Tune can adapt
 * and warn the operator before suffering silent multi-minute seek penalties.
 *
 * All OS probes degrade softly to `{ media: 'unknown' }`, cache per volume/drive
 * for 10 minutes, and deduplicate concurrent calls.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { EngineStorageInfo, EngineStorageMedia } from './engine-runtime.js';

const STORAGE_CACHE_TTL_MS = 10 * 60 * 1000;
const PROBE_TIMEOUT_MS = 3500;

const NETWORK_FS_TYPES = new Set([
  'nfs',
  'nfs4',
  'cifs',
  'smb',
  'smb3',
  'fuse.sshfs',
  'fuse.rclone',
  'glusterfs',
  'ceph',
  '9p',
]);

const WINDOWS_PROBE_SCRIPT = [
  '$pd=@{}',
  'Get-PhysicalDisk -ErrorAction SilentlyContinue | ForEach-Object { $pd["$($_.DeviceId)"] = "$($_.MediaType)|$($_.BusType)|$($_.SpindleSpeed)|$($_.FriendlyName)" }',
  'Get-Partition -ErrorAction SilentlyContinue | Where-Object DriveLetter | ForEach-Object { $k="$($_.DiskNumber)"; if ($pd.ContainsKey($k)) { "$($_.DriveLetter)|$($pd[$k])" } }',
  'Get-CimInstance Win32_LogicalDisk -Filter "DriveType=4" -ErrorAction SilentlyContinue | ForEach-Object { "$($_.DeviceID.TrimEnd(\':\'))|NETWORK|network||$($_.ProviderName)" }',
].join('; ');

interface CacheEntry {
  info: EngineStorageInfo;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<EngineStorageInfo>>();
let testProbe: ((targetPath: string) => EngineStorageInfo | Promise<EngineStorageInfo>) | null = null;

function runExecFile(cmd: string, args: string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout ?? '');
    });
  });
}

function unescapeMountField(raw: string): string {
  return raw
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');
}

function normalizeBus(raw: string | undefined): string | undefined {
  const clean = raw?.trim().toLowerCase();
  if (!clean || clean === 'unspecified' || clean === 'unknown' || clean === 'none') return undefined;
  return clean;
}

/** Parse batched Windows PowerShell physical disk + logical network drive rows. */
export function parseWindowsStorageOutput(stdout: string): Map<string, EngineStorageInfo> {
  const out = new Map<string, EngineStorageInfo>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('|');
    if (parts.length < 2) continue;
    const letter = parts[0]?.trim().replace(/:$/, '').toUpperCase() ?? '';
    if (!/^[A-Z]$/.test(letter)) continue;
    const mount = `${letter}:`;
    const mediaRaw = (parts[1] ?? '').trim().toLowerCase();
    const busRaw = (parts[2] ?? '').trim().toLowerCase();
    const spindleRaw = (parts[3] ?? '').trim();
    const device = parts.slice(4).join('|').trim() || undefined;
    const spindle = Number(spindleRaw);

    let media: EngineStorageMedia = 'unknown';
    if (mediaRaw === 'network') media = 'network';
    else if (mediaRaw === 'hdd') media = 'hdd';
    else if (mediaRaw === 'ssd' || mediaRaw === 'scm') media = 'ssd';
    else if (Number.isFinite(spindle) && spindle > 0) media = 'hdd';
    else if (busRaw === 'nvme') media = 'ssd';

    const bus = media === 'network' ? 'network' : normalizeBus(busRaw);
    out.set(mount, {
      media,
      ...(bus ? { bus } : {}),
      mount,
      ...(device ? { device } : {}),
    });
  }
  return out;
}

/** Parse macOS `diskutil info <path>` output into storage media metadata. */
export function parseMacDiskutilOutput(stdout: string, mountFallback?: string): EngineStorageInfo {
  let solidState: boolean | undefined;
  let protocol: string | undefined;
  let device: string | undefined;
  let mount = mountFallback;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!val) continue;
    if (key === 'solid state') {
      if (/^yes$/i.test(val)) solidState = true;
      else if (/^no$/i.test(val)) solidState = false;
    } else if (key === 'protocol') {
      protocol = val.toLowerCase();
    } else if (key === 'device / media name') {
      device = val;
    } else if (key === 'mount point') {
      mount = val;
    }
  }

  let bus: string | undefined;
  if (protocol) {
    if (protocol.includes('nvme')) bus = 'nvme';
    else if (protocol.includes('apple')) bus = 'apple';
    else if (protocol.includes('sata')) bus = 'sata';
    else if (protocol.includes('usb')) bus = 'usb';
    else if (protocol.includes('sas')) bus = 'sas';
    else if (protocol.includes('scsi')) bus = 'scsi';
    else bus = normalizeBus(protocol);
  }

  let media: EngineStorageMedia = 'unknown';
  if (solidState === true) media = 'ssd';
  else if (solidState === false) media = 'hdd';
  else if (protocol && (protocol.includes('nvme') || protocol.includes('apple fabric'))) media = 'ssd';

  return {
    media,
    ...(bus ? { bus } : {}),
    ...(mount ? { mount } : {}),
    ...(device ? { device } : {}),
  };
}

/** Match the longest mount entry in `/proc/self/mountinfo` for a target path. */
export function parseLinuxMountFsType(
  mountinfo: string,
  targetPath: string,
): { mount?: string; fsType?: string; source?: string } {
  const normalizedTarget = targetPath.replace(/\/+$/, '') || '/';
  let bestLen = -1;
  let best: { mount?: string; fsType?: string; source?: string } = {};

  for (const rawLine of mountinfo.split(/\r?\n/)) {
    const sep = rawLine.indexOf(' - ');
    if (sep <= 0) continue;
    const left = rawLine.slice(0, sep).trim().split(/\s+/);
    const right = rawLine.slice(sep + 3).trim().split(/\s+/);
    if (left.length < 5 || right.length < 1) continue;
    const mount = unescapeMountField(left[4]);
    const fsType = right[0]?.toLowerCase();
    const source = right[1];
    const cleanMount = mount.replace(/\/+$/, '') || '/';
    const matches = cleanMount === '/'
      || normalizedTarget === cleanMount
      || normalizedTarget.startsWith(`${cleanMount}/`);
    if (matches && cleanMount.length > bestLen) {
      bestLen = cleanMount.length;
      best = { mount, ...(fsType ? { fsType } : {}), ...(source ? { source } : {}) };
    }
  }
  return best;
}

export function isNetworkFsType(fsType: string | undefined): boolean {
  if (!fsType) return false;
  return NETWORK_FS_TYPES.has(fsType.trim().toLowerCase());
}

/** Classify Linux sysfs `queue/rotational` flags and underlying block names. */
export function classifyLinuxRotational(
  rotationalValues: readonly string[],
  blockNames: readonly string[] = [],
  opts?: { mount?: string; device?: string },
): EngineStorageInfo {
  const cleaned = rotationalValues.map((v) => v.trim()).filter((v) => v === '0' || v === '1');
  const hasNvme = blockNames.some((name) => /^nvme/i.test(name.trim()));
  let media: EngineStorageMedia = 'unknown';
  if (cleaned.includes('1')) media = 'hdd';
  else if (cleaned.includes('0')) media = 'ssd';
  else if (hasNvme) media = 'ssd';

  return {
    media,
    ...(hasNvme ? { bus: 'nvme' } : {}),
    ...(opts?.mount ? { mount: opts.mount } : {}),
    ...(opts?.device ? { device: opts.device } : {}),
  };
}

function uncMountRoot(targetPath: string): string | null {
  const match = /^(\\\\[^\\/]+[\\/][^\\/]+)/.exec(targetPath.replace(/\//g, '\\'));
  return match ? match[1] : null;
}

function resolveExistingAncestor(targetPath: string): string | null {
  let current = path.resolve(targetPath);
  for (let i = 0; i < 64; i += 1) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function readTrimmed(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

function linuxMajorMinor(dev: bigint): { major: number; minor: number } {
  const major = Number(((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n));
  const minor = Number((dev & 0xffn) | ((dev >> 12n) & 0xffffff00n));
  return { major, minor };
}

function readLinuxBlockInfo(sysBlockDir: string): { rotational: string[]; blockNames: string[]; device?: string } {
  const rotational: string[] = [];
  const blockNames: string[] = [];
  let device: string | undefined;

  const inspectDir = (dir: string, depth: number): void => {
    try {
      const resolved = fs.realpathSync(dir);
      blockNames.push(path.basename(resolved));
      const directRot = readTrimmed(path.join(resolved, 'queue', 'rotational'));
      if (directRot !== undefined) {
        rotational.push(directRot);
        device ??= readTrimmed(path.join(resolved, 'device', 'model'));
      } else {
        const parentDir = path.dirname(resolved);
        const parentRot = readTrimmed(path.join(parentDir, 'queue', 'rotational'));
        if (parentRot !== undefined) {
          rotational.push(parentRot);
          blockNames.push(path.basename(parentDir));
          device ??= readTrimmed(path.join(parentDir, 'device', 'model'));
        }
      }
      if (depth < 2) {
        const slavesDir = path.join(resolved, 'slaves');
        if (fs.existsSync(slavesDir)) {
          for (const entry of fs.readdirSync(slavesDir)) {
            inspectDir(path.join(slavesDir, entry), depth + 1);
          }
        }
      }
    } catch {
      // Unreadable sysfs entry degrades softly.
    }
  };

  inspectDir(sysBlockDir, 0);
  return { rotational, blockNames, ...(device ? { device } : {}) };
}

async function detectWindowsStorage(targetPath: string): Promise<EngineStorageInfo> {
  const unc = uncMountRoot(targetPath);
  if (unc) return { media: 'network', bus: 'network', mount: unc };

  const resolved = path.resolve(targetPath);
  const uncResolved = uncMountRoot(resolved);
  if (uncResolved) return { media: 'network', bus: 'network', mount: uncResolved };

  const driveMatch = /^([A-Za-z]):/.exec(resolved);
  if (!driveMatch) return { media: 'unknown' };
  const driveKey = `${driveMatch[1].toUpperCase()}:`;
  const cacheKey = `win:${driveKey}`;
  const now = Date.now();
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.info;

  const existingTask = inFlight.get('win:all');
  if (existingTask) {
    await existingTask;
    return cache.get(cacheKey)?.info ?? { media: 'unknown', mount: driveKey };
  }

  const probe = (async (): Promise<EngineStorageInfo> => {
    try {
      const stdout = await runExecFile('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        WINDOWS_PROBE_SCRIPT,
      ]);
      const parsed = parseWindowsStorageOutput(stdout);
      const expiresAt = Date.now() + STORAGE_CACHE_TTL_MS;
      for (const [mount, info] of parsed) {
        cache.set(`win:${mount}`, { info, expiresAt });
      }
      if (!parsed.has(driveKey)) {
        const fallback: EngineStorageInfo = { media: 'unknown', mount: driveKey };
        cache.set(cacheKey, { info: fallback, expiresAt });
        return fallback;
      }
      return parsed.get(driveKey)!;
    } catch {
      return { media: 'unknown', mount: driveKey };
    } finally {
      inFlight.delete('win:all');
    }
  })();

  inFlight.set('win:all', probe);
  return probe;
}

async function detectLinuxStorage(targetPath: string): Promise<EngineStorageInfo> {
  const existing = resolveExistingAncestor(targetPath);
  if (!existing) return { media: 'unknown' };

  const mountinfo = readTrimmed('/proc/self/mountinfo');
  const mountMeta = mountinfo ? parseLinuxMountFsType(mountinfo, existing) : {};
  if (isNetworkFsType(mountMeta.fsType)) {
    return {
      media: 'network',
      bus: 'network',
      ...(mountMeta.mount ? { mount: mountMeta.mount } : {}),
      ...(mountMeta.source ? { device: mountMeta.source } : {}),
    };
  }

  let dev: bigint;
  try {
    dev = fs.statSync(existing, { bigint: true }).dev;
  } catch {
    return { media: 'unknown', ...(mountMeta.mount ? { mount: mountMeta.mount } : {}) };
  }

  const cacheKey = `linux:${dev.toString()}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.info;

  const { major, minor } = linuxMajorMinor(dev);
  const sysBlockDir = `/sys/dev/block/${major}:${minor}`;
  if (!fs.existsSync(sysBlockDir)) {
    const info: EngineStorageInfo = { media: 'unknown', ...(mountMeta.mount ? { mount: mountMeta.mount } : {}) };
    cache.set(cacheKey, { info, expiresAt: Date.now() + STORAGE_CACHE_TTL_MS });
    return info;
  }

  const block = readLinuxBlockInfo(sysBlockDir);
  const info = classifyLinuxRotational(block.rotational, block.blockNames, {
    ...(mountMeta.mount ? { mount: mountMeta.mount } : {}),
    ...(block.device ? { device: block.device } : {}),
  });
  cache.set(cacheKey, { info, expiresAt: Date.now() + STORAGE_CACHE_TTL_MS });
  return info;
}

async function detectMacStorage(targetPath: string): Promise<EngineStorageInfo> {
  const existing = resolveExistingAncestor(targetPath);
  if (!existing) return { media: 'unknown' };

  let devKey = `mac:path:${existing}`;
  try {
    const st = fs.statSync(existing, { bigint: true });
    devKey = `mac:${st.dev.toString()}`;
  } catch {
    // Path key fallback.
  }

  const cached = cache.get(devKey);
  if (cached && cached.expiresAt > Date.now()) return cached.info;

  const running = inFlight.get(devKey);
  if (running) return running;

  const task = (async (): Promise<EngineStorageInfo> => {
    try {
      const stdout = await runExecFile('diskutil', ['info', existing]);
      const info = parseMacDiskutilOutput(stdout);
      cache.set(devKey, { info, expiresAt: Date.now() + STORAGE_CACHE_TTL_MS });
      return info;
    } catch {
      return { media: 'unknown' };
    } finally {
      inFlight.delete(devKey);
    }
  })();

  inFlight.set(devKey, task);
  return task;
}

/** Detect the backing storage media (`ssd`, `hdd`, `network`, or `unknown`) for a model path. */
export async function detectStorageForPath(targetPath: string): Promise<EngineStorageInfo> {
  if (!targetPath || !targetPath.trim()) return { media: 'unknown' };
  if (testProbe) {
    try {
      return await testProbe(targetPath);
    } catch {
      return { media: 'unknown' };
    }
  }
  if (process.platform === 'win32') return detectWindowsStorage(targetPath);
  if (process.platform === 'linux') return detectLinuxStorage(targetPath);
  if (process.platform === 'darwin') return detectMacStorage(targetPath);
  return { media: 'unknown' };
}

export function setStorageProbeForTests(
  fn: ((targetPath: string) => EngineStorageInfo | Promise<EngineStorageInfo>) | null,
): void {
  testProbe = fn;
  cache.clear();
  inFlight.clear();
}

export function resetStorageProbeCache(): void {
  cache.clear();
  inFlight.clear();
}
