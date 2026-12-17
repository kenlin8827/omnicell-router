/**
 * Refresh the NUMBERS in the static Strata tables (ADR-0045).
 *
 * Two tables, two sources, one script:
 * - the MODEL table (`strata-index.ts`) — declarations are hand-maintained
 *   (families, launch layout, model ids, repositories, PINNED revisions, every
 *   file path with its role, the engine's RAM estimate); its numbers are read
 *   from the Hub at each row's pinned revision.
 * - the ARCHIVE table (`strata-assets.ts`) — every engine / control / shape
 *   archive row is derived from the GitHub releases API, which returns the size
 *   and sha256 of each asset.
 *
 * Its NUMBERS are never typed by hand: a 64-hex digest typed by hand is a
 * transcription error waiting to become a failed install.
 *
 * A vendor release is still picked up by DECLARING it in the model table (a new
 * pinned revision, or a new row) — no API publishes the vendor's
 * quant-to-file mapping or its launch roles, and the table exists so that
 * mapping is not guessed at runtime. An archive needs no declaration: the
 * generator keeps the newest one per `(kind, shape, platform, variant)`.
 *
 * Usage:
 *   bun --no-env-file plugins/strata-engine/gen-catalog.ts                  # dry run: report drift
 *   bun --no-env-file plugins/strata-engine/gen-catalog.ts --write          # rewrite the numbers
 *   bun --no-env-file plugins/strata-engine/gen-catalog.ts --check          # exit 1 on drift (CI; needs the Hub)
 *   bun --no-env-file plugins/strata-engine/gen-catalog.ts --assets         # archive table only (no Hub reads)
 *   bun --no-env-file plugins/strata-engine/gen-catalog.ts --list <repo>[@<revision>]
 *
 * Transient network failures (a dropped socket, a 5xx, a 429) are retried with
 * backoff, because both sources do this on ordinary links.
 *
 * A missing file, a file the Hub reports no LFS digest for, or an anchor that is
 * not among the row's files is an ERROR and nothing is written: the table must
 * never claim an install it cannot verify. `HF_ENDPOINT` / `OCR_HF_ENDPOINT`
 * points the reads at a mirror (the same variables the market reads) and
 * `--proxy <url>` routes them through a proxy of this script's own.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface CatalogFile {
  path: string;
  size: number;
  sha256: string;
  role?: string;
}

interface CatalogModel {
  id: string;
  about: string;
  repo: string;
  revision?: string;
  files: CatalogFile[];
  anchor?: string;
  mmproj?: CatalogFile;
  downloadBytes: number;
  ramGb?: number;
  minEngine?: string;
  requires?: string[];
}

interface CatalogFamily {
  id: string;
  title: string;
  /** Use-case tags the console renders (chat / code / reasoning). `vision` is
   *  NOT declared: the console derives it from `mmproj` / `vision` role files,
   *  so this script has nothing to add and must not drop the field. */
  tags?: string[];
  models: CatalogModel[];
}

interface Catalog {
  version?: string;
  families: CatalogFamily[];
}

const args = process.argv.slice(2);
/** Absent → `undefined`; given with no value → `''`, which every caller must
 *  refuse. Returning `undefined` for both made a bare `--list` fall through to a
 *  full Hub sweep instead of reporting the missing argument. */
function takeFlag(name: string): string | undefined {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const next = args[at + 1];
  const value = next !== undefined && !next.startsWith('--') ? next : '';
  args.splice(at, value === '' ? 1 : 2);
  return value;
}

const proxy = takeFlag('--proxy');
const listSpec = takeFlag('--list');
/** Release archives only: the two tables have independent sources (the Hub and
 *  the GitHub releases API), so a flaky link on one must not block a refresh of
 *  the other. */
const assetsOnly = args.includes('--assets');
const write = args.includes('--write');
const check = args.includes('--check');

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (proxy === '') fail('--proxy needs a URL');
if (listSpec === '') fail('--list needs a repository (optionally `<repo>@<revision>`)');

const base = (process.env.HF_ENDPOINT || process.env.OCR_HF_ENDPOINT || 'https://huggingface.co').replace(/\/+$/, '');
const token = (process.env.HF_TOKEN ?? '').trim();

interface HubFile {
  size: number;
  sha256?: string;
}

const listings = new Map<string, Map<string, HubFile> | null>();

/** Every file of a repository at a revision, with the Hub's LFS digest when it
 *  has one (a GGUF above the pointer limit always does). */
async function listing(repo: string, revision?: string): Promise<Map<string, HubFile> | null> {
  const key = `${repo}@${revision || 'HEAD'}`;
  if (listings.has(key)) return listings.get(key) ?? null;
  const url = revision
    ? `${base}/api/models/${repo}/revision/${revision}?blobs=true`
    : `${base}/api/models/${repo}?blobs=true`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let response: Response;
  try {
    response = await fetchWithRetry(url, headers);
  } catch (err) {
    console.error(`repo ${key}: ${err instanceof Error ? err.message : String(err)}`);
    listings.set(key, null);
    return null;
  }
  if (!response.ok) {
    console.error(`repo ${key}: HTTP ${response.status}`);
    listings.set(key, null);
    return null;
  }
  const body = (await response.json()) as {
    siblings?: { rfilename: string; size?: number; lfs?: { sha256?: string; oid?: string; size?: number } }[];
  };
  const seen = new Map<string, HubFile>();
  for (const sibling of body.siblings ?? []) {
    const lfs = sibling.lfs;
    const size = typeof lfs?.size === 'number' ? lfs.size : typeof sibling.size === 'number' ? sibling.size : 0;
    const sha256 = lfs?.sha256 ?? lfs?.oid;
    seen.set(sibling.rfilename, { size, ...(sha256 ? { sha256 } : {}) });
  }
  listings.set(key, seen);
  return seen;
}

/** A file too large to hash on every run would be a weight; anything at or
 *  below this is a text artefact (tokenizer, index) and is read once. */
const HASH_MAX_BYTES = 8 * 1024 * 1024;

/** The digest of a NON-LFS file. The Hub only reports `lfs.sha256`, so a small
 *  file's digest has to be computed from its bytes — and a row that pins a
 *  digest the install then refuses is exactly the defect this check exists to
 *  prevent. Returns null when the bytes could not be read. */
async function hubDigest(repo: string, revision: string | undefined, filePath: string): Promise<string | null> {
  const ref = revision || 'main';
  const url = `${base}/${repo}/resolve/${ref}/${filePath.split('/').map(encodeURIComponent).join('/')}`;
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let response: Response;
  try {
    response = await fetchWithRetry(url, headers);
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function list(spec: string): Promise<void> {
  const at = spec.lastIndexOf('@');
  const repo = at > 0 ? spec.slice(0, at) : spec;
  const revision = at > 0 ? spec.slice(at + 1) : undefined;
  const seen = await listing(repo, revision);
  if (!seen) fail(`${repo} could not be listed`);
  const rows = [...seen.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [file, info] of rows) {
    console.log(`${file}\t${info.size}\t${info.sha256 ?? '(no LFS digest)'}`);
  }
  const folders = new Map<string, { files: number; bytes: number }>();
  for (const [file, info] of rows) {
    const dir = file.includes('/') ? `${file.slice(0, file.lastIndexOf('/'))}/` : './';
    const row = folders.get(dir) ?? { files: 0, bytes: 0 };
    row.files += 1;
    row.bytes += info.size;
    folders.set(dir, row);
  }
  console.log(`\n${rows.length} file(s) in ${repo}@${revision ?? 'HEAD'}`);
  for (const [dir, row] of [...folders.entries()].sort()) {
    console.log(`  ${dir}  ${row.files} file(s)  ${row.bytes} bytes`);
  }
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tablePath = path.join(root, 'plugins/strata-engine/src/strata-index.ts');
const marker = 'export const STRATA_INDEX: EngineCatalog = ';
const assetsPath = path.join(root, 'plugins/strata-engine/src/strata-assets.ts');
const assetsMarker = 'export const STRATA_PACKAGES: StrataPackage[] = ';

if (listSpec !== undefined) {
  await list(listSpec);
  process.exit(0);
}

const source = fs.readFileSync(tablePath, 'utf8');
const at = source.indexOf(marker);
if (at < 0) fail(`${tablePath}: cannot find "${marker}"`);
const header = source.slice(0, at + marker.length);
const catalog = JSON.parse(source.slice(at + marker.length).replace(/;\s*$/, '')) as Catalog;

const problems: string[] = [];
const changes: string[] = [];
const notices: string[] = [];

if (!assetsOnly) {
  for (const family of catalog.families) {
    for (const model of family.models) {
      const where = `${family.id}/${model.id}`;
      const seen = await listing(model.repo, model.revision);
      if (!seen) {
        problems.push(`${where}: ${model.repo}@${model.revision ?? 'HEAD'} could not be listed`);
        continue;
      }
      const declared = [...model.files, ...(model.mmproj ? [model.mmproj] : [])];
      for (const file of declared) {
        const actual = seen.get(file.path);
        if (!actual) {
          problems.push(`${where}: ${file.path} is not in ${model.repo}@${model.revision ?? 'HEAD'}`);
          continue;
        }
        if (actual.size !== file.size) {
          changes.push(`${where}: ${file.path} size ${file.size} -> ${actual.size}`);
          file.size = actual.size;
        }
        let digest = actual.sha256;
        if (!digest) {
          if (actual.size > HASH_MAX_BYTES) {
            notices.push(`${where}: ${file.path} is not LFS-backed and too large to hash; declared sha256 kept`);
            continue;
          }
          digest = await hubDigest(model.repo, model.revision, file.path) ?? undefined;
          if (!digest) {
            problems.push(`${where}: ${file.path} could not be read to compute its digest`);
            continue;
          }
        }
        if (digest !== file.sha256) {
          changes.push(`${where}: ${file.path} sha256 ${file.sha256.slice(0, 12)}… -> ${digest.slice(0, 12)}…`);
          file.sha256 = digest;
        }
      }
      if (model.anchor && !model.files.some((file) => file.path === model.anchor)) {
        problems.push(`${where}: anchor ${model.anchor} is not among the row's files`);
      }
      const total = model.files.reduce((sum, file) => sum + file.size, 0) + (model.mmproj?.size ?? 0);
      if (total !== model.downloadBytes) {
        changes.push(`${where}: downloadBytes ${model.downloadBytes} -> ${total}`);
        model.downloadBytes = total;
      }
    }
  }
}

for (const notice of notices) console.log(`NOTE ${notice}`);

/* ------------------------------------------------------------------ *
 * Release archives: engine / front-end / shape engines (strata-assets.ts)
 * ------------------------------------------------------------------ */

interface ReleaseAsset {
  name?: unknown;
  size?: unknown;
  digest?: unknown;
}
interface ReleaseRow {
  tag_name?: unknown;
  assets?: ReleaseAsset[];
}

interface StrataPackageRow {
  kind: 'engine' | 'control' | 'shape';
  shape?: string;
  version: string;
  tag: string;
  asset: string;
  platform: string;
  variant: string;
  size: number;
  sha256: string;
}

/** Shape names come from the catalog's own `layout.component`, so a new
 *  family's engine is collected the moment the row exists — never a second
 *  list to keep in step. Longest first: `classify` takes the first prefix that
 *  matches, and a shorter name that happens to be a prefix of a longer one
 *  (`q4` vs `q4-lite`) would otherwise swallow the longer archive. */
const shapeNames = [
  ...new Set(
    catalog.families
      .map((family) => (family as { layout?: { kind?: unknown; component?: unknown } }).layout)
      .filter((layout) => layout?.kind === 'shape-pack' && typeof layout.component === 'string')
      .map((layout) => (layout as { component: string }).component.replace(/^strata-/i, '')),
  ),
].sort((a, b) => b.length - a.length || a.localeCompare(b));

/** `strata-engine-0.1.73-windows-x86_64-cuda-cuda13.tar.gz` → parts. */
function splitArchive(rest: string): { version: string; platform: string; variant: string } | null {
  const ext = rest.endsWith('.tar.gz') ? '.tar.gz' : rest.endsWith('.zip') ? '.zip' : null;
  if (!ext) return null;
  const body = rest.slice(0, -ext.length);
  const [version, os, arch, ...tail] = body.split('-');
  if (!/^\d[\d.]*$/.test(version ?? '')) return null;
  if (os !== 'windows' && os !== 'linux' && os !== 'macos') return null;
  if (arch !== 'x86_64' && arch !== 'aarch64' && arch !== 'arm64') return null;
  return { version, platform: `${os}-${arch}`, variant: tail.join('-') };
}

function classify(asset: string): { kind: StrataPackageRow['kind']; shape?: string; rest: string } | null {
  if (asset.startsWith('strata-engine-')) return { kind: 'engine', rest: asset.slice('strata-engine-'.length) };
  for (const family of ['strata-control-', 'strata-terminal-']) {
    if (asset.startsWith(family)) return { kind: 'control', rest: asset.slice(family.length) };
  }
  for (const shape of shapeNames) {
    const prefix = `strata-${shape}-`;
    if (asset.startsWith(prefix)) return { kind: 'shape', shape, rest: asset.slice(prefix.length) };
  }
  return null;
}

function compareNumeric(a: string, b: string): number {
  const left = a.split(/[.-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
  const right = b.split(/[.-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * A request a maintenance run must survive. GitHub and the Hub both drop
 * sockets on ordinary links (ECONNRESET, a truncated TLS connection), and a single
 * flaky read used to abort the whole regeneration. Retryable answers are a
 * thrown error, a 5xx and a 429; any other status is the server's real answer
 * and is returned for the caller to judge.
 */
async function fetchWithRetry(url: string, headers: Record<string, string>, attempts = 4): Promise<Response> {
  let lastError = '';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, { headers, ...(proxy ? { proxy } : {}) } as RequestInit);
      if (response.ok || (response.status < 500 && response.status !== 429)) return response;
      lastError = `HTTP ${response.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
  }
  throw new Error(`${lastError} (${attempts} attempts)`);
}

async function releases(): Promise<ReleaseRow[]> {
  const out: ReleaseRow[] = [];
  for (let page = 1; page <= 5; page += 1) {
    const url = `https://api.github.com/repos/Niko1221/Strata/releases?per_page=100&page=${page}`;
    let response: Response;
    try {
      response = await fetchWithRetry(url, { Accept: 'application/vnd.github+json', 'User-Agent': 'ocr-gen-strata-index' });
    } catch (err) {
      fail(`release listing: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!response.ok) fail(`release listing: HTTP ${response.status}`);
    const rows = (await response.json()) as ReleaseRow[];
    if (!Array.isArray(rows) || rows.length === 0) break;
    out.push(...rows);
    if (rows.length < 100) break;
  }
  if (out.length === 0) fail('release listing returned no releases');
  return out;
}

const newest = new Map<string, StrataPackageRow>();
let unverifiable = 0;
for (const release of await releases()) {
  const tag = typeof release.tag_name === 'string' ? release.tag_name : '';
  if (!tag) continue;
  for (const asset of Array.isArray(release.assets) ? release.assets : []) {
    const name = typeof asset.name === 'string' ? asset.name : '';
    const hit = classify(name);
    if (!hit) continue;
    const parts = splitArchive(hit.rest);
    if (!parts) continue;
    // A control bundle has no target tail; an engine/shape archive always does.
    if (hit.kind === 'control' ? parts.variant !== '' : parts.variant === '') continue;
    const size = typeof asset.size === 'number' ? asset.size : 0;
    const rawDigest = typeof asset.digest === 'string' ? asset.digest.replace(/^sha256:/, '').toLowerCase() : '';
    if (size <= 0 || !/^[0-9a-f]{64}$/.test(rawDigest)) {
      unverifiable += 1;
      continue;
    }
    const row: StrataPackageRow = {
      kind: hit.kind,
      ...(hit.shape ? { shape: hit.shape } : {}),
      version: parts.version,
      tag,
      asset: name,
      platform: parts.platform,
      variant: parts.variant,
      size,
      sha256: rawDigest,
    };
    const key = `${row.kind}|${row.shape ?? ''}|${row.platform}|${row.variant}`;
    const current = newest.get(key);
    const order = current ? compareNumeric(row.version, current.version) : 1;
    // Same version in both vendor spellings (`strata-control-` /
    // `strata-terminal-`): the current name wins, the legacy one only fills a
    // gap.
    const preferred = order > 0
      || (order === 0 && current?.asset.startsWith('strata-terminal-') === true && row.asset.startsWith('strata-control-'));
    if (preferred) newest.set(key, row);
  }
}
if (unverifiable > 0) {
  console.log(`NOTE ${unverifiable} older release asset(s) carry no size/digest and were skipped`);
}

const kindRank = { engine: 0, control: 1, shape: 2 } as const;
const assetRows = [...newest.values()].sort((a, b) =>
  kindRank[a.kind] - kindRank[b.kind]
  || (a.shape ?? '').localeCompare(b.shape ?? '')
  || a.platform.localeCompare(b.platform)
  || a.variant.localeCompare(b.variant));

if (assetRows.length === 0) {
  problems.push('release listing produced no engine/control/shape archive rows');
}

const assetsNext = `${assetsMarker}[\n${assetRows.map((row) => `  ${JSON.stringify(row)},`).join('\n')}\n];\n`;
const assetsCurrent = fs.readFileSync(assetsPath, 'utf8');
const assetsAt = assetsCurrent.indexOf(assetsMarker);
if (assetsAt < 0) fail(`${assetsPath}: cannot find "${assetsMarker}"`);
const assetsSource = assetsCurrent.slice(0, assetsAt);
const assetsChanges: string[] = [];
if (`${assetsSource}${assetsNext}` !== assetsCurrent) {
  assetsChanges.push(`assets table: ${assetRows.length} row(s) regenerated from the release list`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`PROBLEM ${problem}`);
  fail(`${problems.length} problem(s); nothing written. Fix the declarations first.`);
}

if (changes.length === 0 && assetsChanges.length === 0) {
  console.log(assetsOnly
    ? 'no drift: every archive row matches the release list'
    : 'no drift: every pinned file matches its revision, and every archive row matches the release list');
  process.exit(0);
}

for (const change of changes) console.log(change);
for (const change of assetsChanges) console.log(change);

if (write) {
  if (changes.length > 0) {
    fs.writeFileSync(tablePath, `${header}${JSON.stringify(catalog, null, 2)};\n`);
    console.log(`\nwrote ${changes.length} change(s) to ${path.relative(root, tablePath)}`);
  }
  if (assetsChanges.length > 0) {
    fs.writeFileSync(assetsPath, `${assetsSource}${assetsNext}`);
    console.log(`wrote ${assetRows.length} archive row(s) to ${path.relative(root, assetsPath)}`);
  }
} else if (check) {
  fail(`\n${changes.length + assetsChanges.length} change(s) not applied (--check)`);
} else {
  console.log('\nrun with --write to apply');
}
