/**
 * Offline-managed rule-set providers for mihomo (ADR-0022).
 *
 * mihomo's `type: http` rule-providers fetch remote URLs at load time and can
 * stall or break offline starts. OCR downloads each rule-set explicitly into
 * `<workDir>/rulesets/<id>.<ext>` using the shared resumable asset downloader
 * and always renders `type: file` in the generated config. Both rule/config
 * saves and sidecar start refuse any `RULE-SET` row whose provider is missing,
 * disabled, or not yet downloaded.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { MihomoCustomRule, MihomoRuleProvider, MihomoRuleProviderFormat } from '../config/types.js';
import { MIHOMO_RULESET_MAX_BYTES, MIHOMO_RULESET_STALE_DAYS } from '../config/defaults.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import { githubSourcesFor } from '../utils/github.js';
import { assetPartPaths, cleanupAssetPart, downloadAssetToFile, withAssetLock } from './asset-download.js';
import { decodeMrsRuleSet, hasZstdMagic } from './mihomo-ruleset-content.js';

export const MIHOMO_RULESETS_SUBDIR = 'rulesets';
const VALID_RULESET_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const VALIDATE_PREFIX_BYTES = 4096;
const USER_AGENT = 'omnicell-router';

function assertValidRuleSetId(id: string): string {
  if (!VALID_RULESET_ID_RE.test(id)) {
    throw new Error(`invalid rule-set id "${id}"`);
  }
  return id;
}

function readPrefix(filePath: string, maxBytes: number): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const read = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/** Reject HTML error pages, JSON error bodies, and malformed rule-set payloads
 *  before replacing an existing working copy. Returns null when valid. */
function validateDownloadedRuleSet(
  partPath: string,
  format: MihomoRuleProviderFormat,
  expectedBehavior?: MihomoRuleProvider['behavior'],
): string | null {
  const prefixBuf = readPrefix(partPath, VALIDATE_PREFIX_BYTES);
  if (format === 'mrs') {
    if (hasZstdMagic(prefixBuf)) {
      try {
        const decoded = decodeMrsRuleSet(fs.readFileSync(partPath));
        if (expectedBehavior && expectedBehavior !== 'classical' && decoded.behavior !== expectedBehavior) {
          return `expected .mrs behavior "${expectedBehavior}", got "${decoded.behavior}"`;
        }
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : 'invalid .mrs content';
      }
    }
    const headText = prefixBuf.toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
    if (
      headText.startsWith('<!doctype html')
      || headText.startsWith('<html')
      || headText.startsWith('<head')
      || headText.startsWith('<body')
    ) {
      return 'received HTML instead of rule-set data';
    }
    if (headText.startsWith('{')) {
      try {
        const parsed = JSON.parse(prefixBuf.toString('utf8')) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && ('message' in parsed || 'error' in parsed)) {
          return 'received JSON error body instead of .mrs binary';
        }
      } catch {
        // Non-JSON or truncated payload starting with '{' falls through to non-zstd error.
      }
    }
    if (/^404\s*:/.test(headText) || headText.startsWith('not found')) {
      return 'received HTTP error text instead of .mrs binary';
    }
    return 'received non-zstd payload for .mrs rule-set';
  }
  const headText = prefixBuf.toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (
    headText.startsWith('<!doctype html')
    || headText.startsWith('<html')
    || headText.startsWith('<head')
    || headText.startsWith('<body')
  ) {
    return 'received HTML instead of rule-set data';
  }
  if (format === 'yaml') {
    try {
      const doc = parseYaml(fs.readFileSync(partPath, 'utf8'));
      if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray((doc as Record<string, unknown>).payload)) {
        return 'YAML rule-set must define a payload array';
      }
      return null;
    } catch {
      return 'invalid YAML rule-set';
    }
  }
  // `text` format: reject binary NUL bytes and require at least one rule line.
  if (prefixBuf.includes(0)) return 'received binary data for text rule-set';
  const text = fs.readFileSync(partPath, 'utf8').replace(/^\uFEFF/, '');
  const hasRuleLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => line.length > 0 && !line.startsWith('#'));
  return hasRuleLine ? null : 'text rule-set has no rule entries';
}

export function ruleSetExt(format: MihomoRuleProviderFormat): string {
  if (format === 'mrs') return 'mrs';
  if (format === 'text') return 'list';
  return 'yaml';
}

export function ruleSetFileName(provider: Pick<MihomoRuleProvider, 'id' | 'format'>): string {
  return `${assertValidRuleSetId(provider.id)}.${ruleSetExt(provider.format)}`;
}

export function ruleSetRelativePath(provider: Pick<MihomoRuleProvider, 'id' | 'format'>): string {
  return `./${MIHOMO_RULESETS_SUBDIR}/${ruleSetFileName(provider)}`;
}

export function ruleSetFilePath(workDir: string, provider: Pick<MihomoRuleProvider, 'id' | 'format'>): string {
  const baseDir = path.resolve(workDir, MIHOMO_RULESETS_SUBDIR);
  const resolved = path.resolve(baseDir, ruleSetFileName(provider));
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error(`rule-set path escapes rulesets directory (${provider.id})`);
  }
  return resolved;
}

/** Unique provider IDs referenced by `RULE-SET` rows in order. */
export function referencedRuleSetIds(rules: readonly MihomoCustomRule[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rule of rules ?? []) {
    if (rule.type !== 'RULE-SET') continue;
    const id = rule.payload.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export interface MihomoRuleProviderFileInfo extends MihomoRuleProvider {
  enabled: boolean;
  file: string;
  exists: boolean;
  size: number;
  updatedAt?: number;
  stale: boolean;
}

export interface MihomoRuleSetReport {
  present: boolean;
  providers: MihomoRuleProviderFileInfo[];
}

export function ruleSetFileInfo(workDir: string, provider: MihomoRuleProvider): MihomoRuleProviderFileInfo {
  const file = ruleSetFileName(provider);
  const fullPath = ruleSetFilePath(workDir, provider);
  try {
    const stat = fs.statSync(fullPath);
    const exists = stat.isFile() && stat.size > 0;
    const stale = exists && Date.now() - stat.mtimeMs > MIHOMO_RULESET_STALE_DAYS * 86_400_000;
    return {
      ...provider,
      enabled: provider.enabled !== false,
      file,
      exists,
      size: stat.size,
      ...(exists ? { updatedAt: stat.mtimeMs } : {}),
      stale,
    };
  } catch {
    return {
      ...provider,
      enabled: provider.enabled !== false,
      file,
      exists: false,
      size: 0,
      stale: false,
    };
  }
}

export function ruleSetReport(
  workDir: string,
  providers: readonly MihomoRuleProvider[] | undefined,
): MihomoRuleSetReport {
  const list = (providers ?? []).map((provider) => ruleSetFileInfo(workDir, provider));
  const enabledList = list.filter((item) => item.enabled);
  return {
    present: enabledList.every((item) => item.exists),
    providers: list,
  };
}

/** Return every `RULE-SET` payload whose provider is missing, disabled, or has no local file. */
export function missingRuleSets(
  workDir: string,
  providers: readonly MihomoRuleProvider[] | undefined,
  rules: readonly MihomoCustomRule[] | undefined,
): string[] {
  const needed = referencedRuleSetIds(rules);
  if (needed.length === 0) return [];
  const byId = new Map((providers ?? []).map((provider) => [provider.id, provider]));
  const missing: string[] = [];
  for (const id of needed) {
    const provider = byId.get(id);
    if (!provider || provider.enabled === false) {
      missing.push(id);
      continue;
    }
    if (!ruleSetFileInfo(workDir, provider).exists) {
      missing.push(id);
    }
  }
  return missing;
}

export interface DownloadMihomoRuleSetOptions {
  fetchImpl?: typeof fetch;
  refresh?: boolean;
  onProgress?: (id: string, downloaded: number, total: number) => void;
  signal?: AbortSignal;
  restart?: boolean;
  routeKey?: 'direct' | 'node';
}

export interface RuleSetDownloadFailure {
  id: string;
  code: string;
  error: string;
}

export interface DownloadMihomoRuleSetsResult {
  ok: boolean;
  providers: MihomoRuleProviderFileInfo[];
  updatedIds: string[];
  failures?: RuleSetDownloadFailure[];
  error?: string;
  code?: string;
  failedId?: string;
}

async function fetchOneRuleSet(
  workDir: string,
  provider: MihomoRuleProvider,
  fetchImpl: typeof fetch,
  onProgress?: DownloadMihomoRuleSetOptions['onProgress'],
  signal?: AbortSignal,
  restart?: boolean,
  routeKey: 'direct' | 'node' = 'direct',
): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
  const dest = ruleSetFilePath(workDir, provider);
  const { partPath } = assetPartPaths(dest);
  const downloaded = await downloadAssetToFile({
    url: provider.url,
    sources: githubSourcesFor(provider.url, routeKey),
    partPath,
    fetchImpl,
    maxBytes: MIHOMO_RULESET_MAX_BYTES,
    ...(restart ? { discardPartial: true } : {}),
    headers: { 'User-Agent': USER_AGENT },
    ...(signal ? { signal } : {}),
    ...(onProgress ? { onProgress: (bytes, total) => onProgress(provider.id, bytes, total) } : {}),
  });
  if (!downloaded.ok) {
    if (downloaded.code === 'download-too-large') {
      return { ok: false, code: 'ruleset-download-too-large', error: `rule-set ${provider.id} exceeded 32MB` };
    }
    if (downloaded.code === 'write-failed') {
      const message = downloaded.error.includes('(') ? downloaded.error : `(${downloaded.error})`;
      return { ok: false, code: 'ruleset-download-failed', error: `could not write ${ruleSetFileName(provider)} ${message}` };
    }
    return { ok: false, code: 'ruleset-download-failed', error: downloaded.error };
  }
  try {
    if (fs.statSync(partPath).size === 0) {
      cleanupAssetPart(partPath);
      return { ok: false, code: 'ruleset-download-failed', error: `rule-set download was empty (${provider.id})` };
    }
    const validationError = validateDownloadedRuleSet(partPath, provider.format, provider.behavior);
    if (validationError) {
      cleanupAssetPart(partPath);
      return { ok: false, code: 'ruleset-invalid-content', error: `rule-set ${provider.id} content is invalid (${validationError})` };
    }
    renameWithRetry(partPath, dest);
  } catch (err) {
    cleanupAssetPart(partPath);
    const message = err instanceof Error ? err.message : 'write failed';
    return { ok: false, code: 'ruleset-download-failed', error: `could not install ${ruleSetFileName(provider)} (${message})` };
  }
  cleanupAssetPart(partPath);
  removeOtherFormatRuleSetFiles(workDir, provider);
  return { ok: true };
}

/** Download one rule-set provider atomically into `<workDir>/rulesets/`. */
export async function downloadMihomoRuleSet(
  workDir: string,
  provider: MihomoRuleProvider,
  opts: DownloadMihomoRuleSetOptions = {},
): Promise<DownloadMihomoRuleSetsResult> {
  return downloadMihomoRuleSets(workDir, [provider], opts);
}

let testFetchImpl: typeof fetch | undefined;

/** Test seam — keeps route tests deterministic and immune to env proxy caching. */
export function setMihomoRuleSetFetchForTests(fn?: typeof fetch): void {
  testFetchImpl = fn;
}

/** Download a list of rule-set providers sequentially with per-file locking
 *  and per-provider fault isolation: one broken URL never blocks the rest. */
export async function downloadMihomoRuleSets(
  workDir: string,
  providers: readonly MihomoRuleProvider[],
  opts: DownloadMihomoRuleSetOptions = {},
): Promise<DownloadMihomoRuleSetsResult> {
  const fetchImpl = testFetchImpl ?? opts.fetchImpl ?? fetch;
  const dir = path.join(workDir, MIHOMO_RULESETS_SUBDIR);
  fs.mkdirSync(dir, { recursive: true });
  const updatedIds: string[] = [];
  const failures: RuleSetDownloadFailure[] = [];
  for (const provider of providers) {
    if (opts.signal?.aborted) {
      failures.push({ id: provider.id, code: 'download-aborted', error: 'download cancelled' });
      break;
    }
    if (!opts.refresh && ruleSetFileInfo(workDir, provider).exists) continue;
    // Key the lock by provider id (not extension) so cross-format switches
    // never race with removeOtherFormatRuleSetFiles().
    const lockKey = path.join(dir, assertValidRuleSetId(provider.id));
    const outcome = await withAssetLock(lockKey, () =>
      fetchOneRuleSet(workDir, provider, fetchImpl, opts.onProgress, opts.signal, opts.restart === true, opts.routeKey ?? 'direct'),
    );
    if (!outcome.ok) {
      failures.push({ id: provider.id, code: outcome.code, error: outcome.error });
      if (opts.signal?.aborted) break;
      continue;
    }
    updatedIds.push(provider.id);
  }
  return {
    ok: failures.length === 0,
    providers: providers.map((item) => ruleSetFileInfo(workDir, item)),
    updatedIds,
    ...(failures.length > 0 ? {
      failures,
      failedId: failures[0].id,
      code: failures[0].code,
      error: failures.length === 1
        ? failures[0].error
        : `${failures.length} rule-sets failed (${failures.map((item) => item.id).join(', ')})`,
    } : {}),
  };
}

const ALL_RULESET_FORMATS: readonly MihomoRuleProviderFormat[] = ['mrs', 'yaml', 'text'];

/** Remove stale files belonging to other formats for the same provider ID after
 *  a new format has been downloaded and validated cleanly. */
export function removeOtherFormatRuleSetFiles(
  workDir: string,
  provider: Pick<MihomoRuleProvider, 'id' | 'format'>,
): void {
  for (const format of ALL_RULESET_FORMATS) {
    if (format === provider.format) continue;
    const dest = ruleSetFilePath(workDir, { id: provider.id, format });
    const { partPath } = assetPartPaths(dest);
    try {
      fs.rmSync(dest, { force: true });
    } catch {
      // Best-effort cleanup.
    }
    cleanupAssetPart(partPath);
  }
}

/** Remove all cached format files and partial staging artifacts for one provider. */
export function removeMihomoRuleSetFile(
  workDir: string,
  provider: Pick<MihomoRuleProvider, 'id' | 'format'>,
): void {
  for (const format of ALL_RULESET_FORMATS) {
    const dest = ruleSetFilePath(workDir, { id: provider.id, format });
    const { partPath } = assetPartPaths(dest);
    try {
      fs.rmSync(dest, { force: true });
    } catch {
      // Best-effort cleanup.
    }
    cleanupAssetPart(partPath);
  }
}
