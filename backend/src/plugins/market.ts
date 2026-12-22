import fs from 'node:fs';
import path from 'node:path';
import JSON5 from 'json5';

import { safeWriteJson } from '../cli/clients/base.js';
import { writeFileAtomic } from '../utils/atomic-write.js';
import { openJsonStore } from '../kv/json-store.js';
import { compiledSnapshotExe } from '../cli/paths.js';
import { resolveGithubToken } from '../integrations/github.js';
import { githubHeaders } from '../harness/common/github.js';
import { DEFAULT_REGISTRY_SYNC_INTERVAL_MS, PLUGIN_REGISTRY_MAX_BYTES, REGISTRY_SYNC_RETRY_MS } from '../config/defaults.js';
import {
  filterSourceIndex,
  sourceEntriesOf,
  readSourceIndex,
  writeSourceIndex,
  type SourceIndex,
  type SourceIndexEntry,
  type SourceScanOutcome,
} from './source-index.js';
import { githubFetch, type GitHubTransport } from '../utils/github.js';
import { directFetch, egressEndpointUrl, fetchViaProxy } from '../utils/proxy.js';
import { compareVersions } from '../utils/semver.js';
import { PLUGIN_PACKAGE_MAX_BYTES } from '../config/defaults.js';
import { listInstalledPlugins, pluginsRoot } from './host.js';
import {
  normalizePluginParts,
  pluginApiVersions,
  pluginEngineCompatibility,
  pluginEngineRefusal,
  primaryPluginApiVersion,
  validatePluginManifest,
} from './manifest.js';
import type { PluginManifest, PluginType, PluginView } from './types.js';

/**
 * The plugin MARKETPLACE (ADR-0037).
 *
 * A registry names GitHub repositories. This module is the ONE reader of that
 * registry and the ONE fetcher of what a marketplace card shows: the
 * repository's `plugin.json` (validated with the SAME validator the loader and
 * the packager use, so a market row can never describe a package the host would
 * refuse), its logo asset, and the installable package it publishes.
 *
 * Nothing here installs. It resolves, caches and reports; the console's install
 * verb hands the resolved bytes to the SAME install path an upload takes
 * (`installPluginPackage` + reload + rollback), so a market install and a
 * hand-uploaded `.zip` cannot diverge.
 *
 * Caching is on disk, under the plugins root, because a marketplace card is
 * re-read on every console visit while the upstream answer only moves over
 * days. A failed fetch keeps the LAST GOOD answer and says how old it is — an
 * offline gateway still shows the market it saw yesterday instead of an empty
 * grid that reads as "there are no plugins".
 */

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * How a package is obtained from its repository (ADR-0037 §4).
 *
 * - `release` — download the packaged zip the repository PUBLISHES (a release
 *   asset named `<manifest.id>.zip`). The default: nothing is built here, so
 *   an install cannot be held hostage by a toolchain on the gateway machine.
 * - `code` — build from the repository SOURCE, the way `bun run plugins:build`
 *   does: shallow-clone at a ref (default branch for the latest version, a
 *   `v*` tag for an older one), install dependencies, run the shared packager
 *   (`bundlePluginDir`, ADR-0017 §6), and hand the resulting zip to the SAME
 *   install pipeline. This is the only method that can install a repository
 *   that publishes no release at all — at the cost of needing `git` and `bun`
 *   on the machine, which is exactly why it is opt-in per entry.
 */
export type PluginInstallMethod = 'code' | 'release';

const DEFAULT_INSTALL_METHOD: PluginInstallMethod = 'release';

/**
 * One registry entry. A bare string is the shorthand for `{ repo }` — the
 * spelling the operator writes in `registry.json`.
 */
export type PluginRegistryEntry =
  | string
  | {
      /** `owner/repo` on GitHub. */
      repo: string;
      /** Branch, tag or commit. Absent = the repository's default branch (`HEAD`). */
      ref?: string;
      /** Repo-relative directory holding `plugin.json` (a monorepo of plugins). */
      subdir?: string;
      /** Source build or published release; absent = `release`. */
      method?: PluginInstallMethod;
    };

/** A normalized entry: one repository, one plugin location, one method. */
export interface NormalizedRegistryEntry {
  repo: string;
  ref?: string;
  subdir?: string;
  /**
   * How this entry installs.
   *
   * `release` / `code` — DECLARED by a registry entry, and taken literally: the
   * operator wrote it down, so the market must not second-guess it.
   *
   * `auto` — a SCANNED entry, which nobody declared. A scan only learns that a
   * repository carries a `plugin.json`; it cannot know whether the author also
   * publishes a release zip without a second read. Hard-coding `code` there made
   * a scanned plugin need git + bun even when a ready-made asset existed, and
   * made one repository install differently depending on whether it came from
   * the registry or a source. A scanned entry therefore resolves at CARD-READ
   * time (`resolvePackage`): a published asset wins, `code` is the fallback.
   */
  method: PluginInstallMethod | 'auto';
  /** Which registry this entry came from — `official` is the committed list,
   *  `source` is what a scan found. */
  origin?: RegistryOrigin;
  /** For a `source` entry: the label (else target) of the source that found it.
   *  Rendered on the card so an operator sees WHICH source, not just "a source". */
  originLabel?: string;
}

/** `official` = the committed/checked-in registry; `source` = discovered by
 *  scanning a configured source. There is no third category: a source may point
 *  at public or private repositories, and the product does not label that. */
export type RegistryOrigin = 'official' | 'source';

/** Where the market's registry came from, so the console can say it. */
export interface RegistrySource {
  /** Absolute path of the file that was read. */
  file: string;
  /** `env` / `home` / `repo` — the precedence tier that answered. */
  origin: 'env' | 'home' | 'repo';
}

/** Why the OFFICIAL half of the market could not be read. With scanned rows
 *  present this is advisory and rides beside them; with none it is fatal
 *  (ADR-0037 §9: the two halves are independent inputs). */
export interface RegistryProblem {
  code: 'no-registry' | 'malformed-registry' | 'empty-registry' | 'egress-unavailable';
  message: string;
  /** Every path that was tried, in precedence order (empty for a transport problem). */
  tried: string[];
}

/** Test seam: every upstream read goes through the resolved transport, so a
 *  market test is a stubbed fetch and never a network call. */
export interface MarketDeps {
  fetchImpl?: typeof fetch;
}

const GITHUB_REPO_RE = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?$/;

/**
 * `owner/repo`, from what an operator would reasonably paste. Full URLs, clone
 * lines and `github:` prefixes are accepted; a path below the repo is NOT — a
 * registry entry names a repository, and the directory inside it is `subdir`.
 * This is the market's own narrow reader: the harness marketplace's parser
 * tolerates deeper links because it also names an extension directory, and
 * borrowing it here would silently accept a spelling this registry cannot use.
 */
export function normalizeRepo(value: string): string | undefined {
  const trimmed = value.trim().replace(/\/+$/, '');
  const stripped = trimmed
    .replace(/^git@github\.com:/i, '')
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/^github:/i, '');
  const match = GITHUB_REPO_RE.exec(stripped);
  return match ? `${match[1]}/${match[2]}` : undefined;
}

/** A registry entry as the market uses it, or undefined when unusable. */
export function normalizeEntry(raw: PluginRegistryEntry): NormalizedRegistryEntry | undefined {
  if (typeof raw === 'string') {
    const repo = normalizeRepo(raw);
    return repo ? { repo, method: DEFAULT_INSTALL_METHOD } : undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;
  const repo = typeof raw.repo === 'string' ? normalizeRepo(raw.repo) : undefined;
  if (!repo) return undefined;
  const ref = typeof raw.ref === 'string' && raw.ref.trim() ? raw.ref.trim() : undefined;
  const rawSubdir = typeof raw.subdir === 'string' ? raw.subdir.trim() : '';
  // A subdir is joined into a raw.githubusercontent path: refuse anything that
  // could climb out of the repository instead of normalizing it into validity.
  // The absolute-path test runs on the RAW value — trimming the leading slash
  // first would turn `/etc` into the legitimate-looking `etc`.
  if (rawSubdir && (rawSubdir.startsWith('/') || /^[A-Za-z]:/.test(rawSubdir))) return undefined;
  const subdir = rawSubdir.replace(/^\/+|\/+$/g, '');
  if (subdir.split('/').some((s) => s === '.' || s === '..')) return undefined;
  // An unknown method is REFUSED, never defaulted: `method` changes where the
  // bytes come from, and silently treating a typo'd `'source'`/`'tag'` as
  // `release` would build the wrong thing without ever saying so.
  let method: PluginInstallMethod = DEFAULT_INSTALL_METHOD;
  if (raw.method !== undefined) {
    if (raw.method !== 'code' && raw.method !== 'release') return undefined;
    method = raw.method;
  }
  return { repo, method, ...(ref ? { ref } : {}), ...(subdir ? { subdir } : {}) };
}

/**
 * Strip `//` and block comments OUTSIDE string literals. A registry written as
 * a JSON5 document carries prose above the array (and often inline notes beside
 * an entry); searching the raw text for `plugins = [` would happily start on a
 * sentence that mentions a bracket. JSON5 tolerates comments, so this pass is
 * only about making the SEARCH honest — the parsed text keeps them.
 */
function stripComments(text: string): string {
  let out = '';
  let i = 0;
  let quote: string | undefined;
  while (i < text.length) {
    const ch = text[i]!;
    if (quote) {
      out += ch;
      if (ch === '\\') {
        out += text[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (ch === quote) quote = undefined;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      // A newline keeps a stripped block comment from gluing two tokens.
      out += '\n';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** The `[ … ]` literal starting at `start` (a `[`), bracket-matched with string
 *  awareness — a repository name or a comment cannot unbalance it. */
function arrayLiteralAt(text: string, start: number): string | undefined {
  let depth = 0;
  let quote: string | undefined;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

/**
 * Extract the `plugins` array out of a registry document.
 *
 * The registry is `registry.json` — in the checkout, in `<ocrHome>/plugins/`,
 * and at whatever URL a remote pull reads — and it is DATA, never imported: the
 * backend never reaches outside its own `rootDir`, and a packaged host has no
 * checkout to load from. JSON5 does the parsing, so comments, single quotes and
 * trailing commas are still fine; plain JSON is a subset of it.
 *
 * Three shapes are accepted, in order: a JSON object carrying `plugins`, an
 * assigned array (`export const plugins = [ … ]`, or `export default [ … ]`),
 * and a bare array. The ASSIGNMENT match is anchored to the start of a line so
 * a sentence in the header comment can never be mistaken for it.
 *
 * The OBJECT branch parses the raw text, not the trimmed raw text: a `.json`
 * file whose first line is a `//` header comment must still be recognized as a
 * document, and stripping comments before this decision is what makes that
 * work (`whole.startsWith('{')` on the raw text silently sent it down the TS
 * path and threw "no `plugins` array found").
 */
export function parseRegistryText(text: string): PluginRegistryEntry[] {
  if (!text.trim()) return [];
  const code = stripComments(text);
  const whole = code.trim();
  // A JSON document is the whole thing; the two array shapes need a search.
  if (whole.startsWith('{')) {
    const parsed = JSON5.parse(whole) as { plugins?: unknown };
    return Array.isArray(parsed.plugins) ? (parsed.plugins as PluginRegistryEntry[]) : [];
  }
  const assigned = /^[ \t]*(?:export\s+(?:const|let|var)\s+)?(plugins|default)\s*(?::[^=[]*)?=\s*\[/m.exec(code);
  if (assigned) {
    const literal = arrayLiteralAt(code, assigned.index + assigned[0].length - 1);
    if (!literal) throw new Error('the `plugins` array is not closed');
    const parsed = JSON5.parse(literal) as unknown;
    return Array.isArray(parsed) ? (parsed as PluginRegistryEntry[]) : [];
  }
  const bareStart = code.search(/^[ \t]*\[/m);
  if (bareStart >= 0) {
    const literal = arrayLiteralAt(code, code.indexOf('[', bareStart));
    if (literal) {
      const parsed = JSON5.parse(literal) as unknown;
      return Array.isArray(parsed) ? (parsed as PluginRegistryEntry[]) : [];
    }
  }
  throw new Error('no `plugins` array found');
}

/** The registry file candidates, most specific first.
 *
 *  The checkout tier is REPO-relative: this module sits at
 *  `<root>/backend/{src|dist}/plugins/`, so three levels up is the tree the
 *  registry is authored in. Inside a `bun build --compile` snapshot that walk
 *  lands on the virtual embedded FS (`B:\~BUN\root\…` on Windows) and names
 *  paths that cannot exist — two dead entries in the "tried" list that only
 *  teach the operator to hunt on a drive they do not own. A packaged host has
 *  no checkout by definition (ADR-0032: no release ships one), so the tier is
 *  omitted there and the list names exactly what was reachable.
 *
 *  Every candidate is named `registry.json`: the checkout file, the OCR-home
 *  snapshot a remote pull writes, and the remote document itself are ONE format,
 *  so there is no second spelling for an operator to guess at. */
export function registryCandidates(opts: { packaged?: boolean } = {}): string[] {
  const override = process.env.OCR_PLUGIN_REGISTRY?.trim();
  const list: string[] = [];
  if (override) list.push(path.resolve(override));
  list.push(registryFilePath());
  const packaged = opts.packaged ?? compiledSnapshotExe();
  if (!packaged) {
    const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    list.push(path.resolve(here, '../../../plugins/registry.json'));
  }
  return list;
}

/** Read the registry from the first candidate that exists. */
function readRegistry():
  | { source: RegistrySource; entries: NormalizedRegistryEntry[] }
  | { problem: RegistryProblem } {
  const tried = registryCandidates();
  const override = process.env.OCR_PLUGIN_REGISTRY?.trim();
  for (const file of tried) {
    if (!fs.existsSync(file)) continue;
    let entries: NormalizedRegistryEntry[];
    try {
      entries = parseRegistryText(fs.readFileSync(file, 'utf8'))
        .map(normalizeEntry)
        .filter((e): e is NormalizedRegistryEntry => e !== undefined);
    } catch (err) {
      return {
        problem: {
          code: 'malformed-registry',
          message: `cannot read the plugin registry at ${file}: ${err instanceof Error ? err.message : String(err)}`,
          tried,
        },
      };
    }
    const origin: RegistrySource['origin'] =
      override && path.resolve(override) === file
        ? 'env'
        : file.startsWith(pluginsRoot() + path.sep)
          ? 'home'
          : 'repo';
    // One repository may legitimately be listed twice (two plugins in one repo)
    // only when the entries differ; an exact duplicate is one card, not two.
    const seen = new Set<string>();
    entries = entries.filter((e) => {
      const key = `${e.repo}#${e.ref ?? ''}#${e.subdir ?? ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (entries.length === 0) {
      return { problem: { code: 'empty-registry', message: `${file} declares no plugin repositories`, tried } };
    }
    return { source: { file, origin }, entries };
  }
  return {
    problem: {
      code: 'no-registry',
      message:
        'no plugin registry found — create plugins/registry.json in the OmniCellRouter checkout, or <ocrHome>/plugins/registry.json, or point OCR_PLUGIN_REGISTRY at one',
      tried,
    },
  };
}

// ---------------------------------------------------------------------------
// Upstream reads
// ---------------------------------------------------------------------------

/** A marketplace read is idempotent and the console is waiting on it, so the
 *  budget is seconds — not the harness market's 30 s browse policy. */
const FETCH_TIMEOUT_MS = 12_000;
const REPO_META_TIMEOUT_MS = 8_000;
/** How long one card's upstream answer is reused before the next read re-fetches
 *  it.
 *
 *  TEN MINUTES was the first guess and it is too short for what the data is: a
 *  plugin's manifest, release assets and star count move over DAYS. Every cold
 *  console visit inside that window costs one GitHub round trip per card (eight
 *  cards = eight requests against a small anonymous budget), to learn nothing.
 *
 *  THIRTY MINUTES keeps a stale-tolerance an operator can live with — a version
 *  published ten minutes ago is not something this page must know before they
 *  ask — while cutting the steady-state request rate to a third. The console's
 *  Refresh button still forces a re-read at any moment, and `stale` is reported
 *  when a re-read fails, so the answer is never silently old. */
export const MARKET_CACHE_TTL_MS = 30 * 60_000;

/**
 * Bump when a change to HOW a row is composed makes previously cached rows
 * WRONG — not merely old.
 *
 * The first case, and the reason this exists: scanned entries used to hard-code
 * `method: 'code'`, then learned to resolve `auto` → release-or-source. Every
 * row cached before that change states a method the current rule would not
 * produce, so it must be re-read instead of served.
 *
 * Contrast with a TTL-only change (30 → 60 minutes): that makes rows older, not
 * wrong, so it bumps nothing.
 */
export const CACHE_RULE_VERSION = 2;

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

/** The logo MIME for a file name, or undefined when the format is not one the
 *  console renders. ONE table: the installed-plugin logo route serves the same
 *  formats and must answer the same types. */
export function logoMimeFor(filename: string): string | undefined {
  return MIME_BY_EXT[path.extname(filename).replace(/^\./, '').toLowerCase()];
}

/** The git ref a repository read is pinned to. The registry's `ref` when it
 *  names one, else the repository's DEFAULT BRANCH (read from the same API
 *  answer that carries stars/pushed_at — never assumed to be `main`). */
function effectiveRef(entry: NormalizedRegistryEntry, defaultBranch: string | undefined): string {
  return entry.ref ?? defaultBranch ?? 'main';
}

/**
 * `?ref=` for the contents endpoint, or `''` for the repository's default
 * branch.
 *
 * The parameter is NOT optional decoration: without it the contents endpoint
 * ALWAYS answers the default branch, so an entry pinned with `ref: 'v0.8.0'`
 * would describe the tip of `main`. It is appended only when a ref is KNOWN —
 * an entry that pins nothing passes no ref and lets GitHub answer its own
 * default, which is also why an unresolvable `ref` must 404 loudly rather than
 * quietly describe a different tree.
 */
function refQuery(ref: string | undefined): string {
  return ref ? `?ref=${encodeURIComponent(ref)}` : '';
}

/** One file inside a repository, through the GitHub API (base64 `content`).
 *  The API is used instead of raw.githubusercontent because the raw host is
 *  unreachable on some networks while the API answers, and because a market
 *  read then spends the SAME 60/hour budget as the stars/last-push read from
 *  one host instead of splitting it across two.
 *
 *  `ref` selects the TREE the file is read from — the entry's pin, else the
 *  default branch — so a pinned registry entry and a `code` build name the same
 *  source. `limit` bounds the DECODED body: the contents endpoint already
 *  refuses files above 1 MiB with no `content`, and this keeps a hostile/odd
 *  answer to the size a card can actually use. */
async function fetchRepoFile(
  entry: NormalizedRegistryEntry,
  repoPath: string,
  transport: typeof fetch,
  ref?: string,
  limit = 2 * 1024 * 1024,
  /** An EXPLICIT token. `null` = anonymous; omitted = the market's saved one.
   *  The distinction matters: a source with no token must not silently inherit
   *  another source's secret. */
  token?: string | null
): Promise<FetchResult<Uint8Array>> {
  const path = entry.subdir ? `${entry.subdir}/${repoPath}` : repoPath;
  const api = await fetchJsonWithHeaders<{ content?: string }>(
    transport,
    `https://api.github.com/repos/${entry.repo}/contents/${path}${refQuery(ref)}`,
    marketAuthHeaders(token),
    FETCH_TIMEOUT_MS
  );
  if (!api.ok) {
    // API first (ADR-0037): one host, one 60/hour budget. When the API refuses
    // — most often an ANONYMOUS rate limit (60 requests/hour shared per egress
    // IP), or a network that cannot reach api.github.com — fall back to the raw
    // host for THIS file. Raw is not on the API's budget, and it is the same
    // host the registry itself is pulled from, so a gateway that shows cards at
    // all can usually read them. The fallback only runs AFTER an API REFUSAL: a
    // 200 with a malformed body is not a transport problem, and a 401 is an
    // invalid credential that raw would refuse with the same token.
    const refused = api.status === undefined
      || api.status === 403
      || api.status === 404
      || api.status === 429
      || api.status >= 500;
    if (refused) {
      const raw = await fetchRawRepoFile(entry, path, transport, ref, limit, token);
      if (raw.ok) return raw;
    }
    // Raw answering 404 must not overwrite the API's own diagnosis: a 403 rate
    // limit stays a rate limit, a 404 missing-manifest stays the private hint.
    return { ok: false, status: api.status, error: api.error, ...(api.rateLimited ? { rateLimited: true } : {}) };
  }
  if (typeof api.value.content !== 'string') return { ok: false, error: 'no content in the GitHub answer' };
  const bytes = Buffer.from(api.value.content, 'base64');
  if (bytes.byteLength > limit) return { ok: false, error: `the file exceeds the ${Math.round(limit / 1024)} KiB cap` };
  return { ok: true, value: bytes };
}

/** One repository file straight from `raw.githubusercontent.com` — the fallback
 *  when the GitHub API refuses a read (see `fetchRepoFile`). `HEAD` resolves the
 *  repository's default branch without spending an API call to learn its name. */
async function fetchRawRepoFile(
  entry: NormalizedRegistryEntry,
  repoPath: string,
  transport: typeof fetch,
  ref: string | undefined,
  limit: number,
  token?: string | null
): Promise<FetchResult<Uint8Array>> {
  const refSegment = encodeURIComponent(ref ?? 'HEAD').replace(/%2F/g, '/');
  const url = `https://raw.githubusercontent.com/${entry.repo}/${refSegment}/${repoPath}`;
  try {
    const res = await transport(url, {
      headers: { ...marketAuthHeaders(token), 'User-Agent': 'OmniCellRouter/plugin-market' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, status: res.status, ...(await failureInfo(res)) };
    const bytes = await readCapped(res, limit);
    if (!bytes) return { ok: false, error: `the file exceeds the ${Math.round(limit / 1024)} KiB cap` };
    return { ok: true, value: bytes };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Where a market read goes out. `direct` is the default: this console action
 *  is not model traffic, and silently borrowing the model-scoped provider split
 *  would route GitHub through the operator's egress proxy without them asking. */
export type MarketEgress = 'direct' | 'proxy';

/**
 * The operator's market setting (`<ocrHome>/plugins/market.json`).
 *
 * It lives with the plugin ARTIFACTS, not in `config.yaml`: the config schema
 * is versioned and frozen (ADR-0016), and a new knob there would cost a schema
 * migration for one enum owned entirely by this feature. Same precedent as
 * `disabled.json` / `registrations.json`.
 *
 * The REGISTRY is not read from here: the registry is a file the operator edits
 * (checkout or `<ocrHome>/plugins/registry.json`), while this is a setting the
 * console writes.
 */
/**
 * ONE source the scan may look at (ADR-0037 §10).
 *
 * A source is a SCOPE first and a CREDENTIAL second — that is the whole point of
 * the ordering. `target` says WHERE to look; `token` says what identity to look
 * WITH, and it is optional because a public repository needs none.
 *
 *   `omnicell-router-plugins`               every repository in that owner
 *   `omnicell-router-plugins/qoder-*`       matching repositories in that owner
 *   `omnicell-router-plugins/qoder-cli-models`   exactly one repository
 *
 * `owner/*` and a bare `owner` mean the same thing; the console writes the bare
 * form because it reads better.
 */
export interface MarketSource {
  /** `owner`, `owner/repo`, or `owner/glob*`. */
  target: string;
  /** Optional GitHub PAT. Absent = anonymous (public repositories only). */
  token?: string;
  /**
   * The source's DISPLAY NAME — REQUIRED by every write verb (ADR-0037 §9): it
   * is what each card the scan produces prints, and it is the name a later
   * rename matches on. Absent here only on a row written before the rule, or
   * read back from a hand-edited `market.json`; `writeMarketSettings` accepts
   * such a row so a legacy install keeps its scope, and the scan falls back to
   * `target` when printing it. The add/edit verbs refuse a row without one.
   */
  label?: string;
  /** When the row was added (display only). */
  addedAt?: string;
}

export interface MarketSettings {
  egress: MarketEgress;
  /**
   * The SOURCES the scan unions (ADR-0037 §10).
   *
   * Empty = nothing to scan. There is deliberately no "scan everything visible"
   * default: that is what the first release did, and it reported 82 repositories
   * — every fork and every org the account belonged to — when the operator had
   * granted exactly one plugin org.
   */
  sources: MarketSource[];
  /**
   * Whether the gateway pulls the OFFICIAL registry (ADR-0037 §12). Default
   * `true`; `false` is the operator's opt-out.
   *
   * The URL is NOT configurable and lives in this module, not in the settings
   * file: the pulled document is written straight into
   * `<pluginsRoot>/registry.json`, which the market then reads as its own
   * curation, so a writable URL would turn a settings field into a way to hand
   * this gateway an arbitrary plugin list. What the operator CAN say is whether
   * this traffic happens at all — a gateway must be able to refuse to phone
   * anywhere, which is the half of ADR-0037's original constraint that still
   * holds.
   *
   * A successful pull OVERWRITES `<pluginsRoot>/registry.json` — the second
   * precedence tier — so the market reads it exactly as if it had been written
   * by hand. A failed pull is silent and keeps whatever that file already
   * holds: the remote is an UPDATE channel for a file the operator could edit
   * themselves, never a new failure mode on the market page.
   */
  registrySync: boolean;
}

const PLUGIN_MARKET_SETTINGS_FILE = 'market.json';
const DEFAULT_MARKET_SETTINGS: MarketSettings = { egress: 'direct', sources: [], registrySync: true };

/**
 * The TOKEN a row authenticates with, resolved from the row's KEY.
 *
 * The key is `<repo>` or `<repo>@<subdir>` — exactly what a scanned entry carries
 * (`originLabel` names the source only for display, so a renamed label must not
 * break the lookup). A row whose key matches a configured source uses THAT row's
 * token; everything else is a registry entry, whose scope is the env tier.
 *
 * `null` therefore means "a source with no token": anonymous, which is what a
 * public source IS — never "borrow the registry's env token".
 */
function tokenForRowKey(key: string, settings?: MarketSettings): string | null | undefined {
  const sources = (settings ?? readMarketSettings()).sources;
  if (sources.length === 0) return undefined;
  for (const source of sources) {
    for (const repo of reposForSource(source.target)) {
      if (key === repo || key.startsWith(`${repo}@`)) return source.token ?? null;
    }
  }
  // A literal scope did not answer: an OWNER or GLOB may still cover this repo.
  return tokenForOwnerScopedRow(key, settings);
}

/**
 * Whether a source OWNER is a user account or an organization.
 *
 * The answer picks the listing endpoint, and the two are not interchangeable:
 * `/users/{owner}/repos` returns PUBLIC repositories only, while
 * `/orgs/{org}/repos` returns every repository the token can see. Asking the
 * wrong one is silent — a private repository is simply absent from the answer.
 *
 * `GET /users/{owner}` answers for both kinds; on a failed read we fall back to
 * `user`, the endpoint that exists for every account, so an unreachable owner
 * produces a listing error with a message rather than a wrong endpoint choice.
 */
async function ownerKind(
  owner: string,
  transport: typeof fetch,
  token?: string | null
): Promise<'user' | 'org'> {
  const res = await fetchJsonWithHeaders<{ type?: string }>(
    transport,
    `https://api.github.com/users/${owner}`,
    marketAuthHeaders(token),
    REPO_META_TIMEOUT_MS
  );
  return res.ok && res.value.type === 'Organization' ? 'org' : 'user';
}

/** The concrete repository names one source target covers, for a LITERAL scope.
 *  A bare owner or a glob cannot be answered without a listing (that is the
 *  scan's job), so they are matched by the `owner/` prefix below instead. */
function reposForSource(target: string): string[] {
  const [owner, pattern] = target.split('/');
  if (!owner || !pattern || /[*?]/.test(pattern)) return [];
  return [`${owner}/${pattern}`];
}

/** Does `key` belong to a source whose scope is an OWNER or a GLOB? Used only as
 *  a fallback for shapes `reposForSource` cannot enumerate. */
function tokenForOwnerScopedRow(key: string, settings?: MarketSettings): string | null | undefined {
  const sources = (settings ?? readMarketSettings()).sources;
  for (const source of sources) {
    const [owner, pattern] = source.target.split('/');
    if (!owner) continue;
    // Only the shapes `reposForSource` cannot name: a bare owner, `owner/*`, or
    // a glob in the repo half. A literal `owner/repo` was already answered.
    if (pattern && !/[*?]/.test(pattern)) continue;
    if (key.toLowerCase().startsWith(`${owner.toLowerCase()}/`)) return source.token ?? null;
  }
  return undefined;
}

export function marketSettingsPath(): string {
  return path.join(pluginsRoot(), PLUGIN_MARKET_SETTINGS_FILE);
}

/**
 * A handle per operation: `pluginsRoot()` is re-resolved on every call, so a
 * shared handle would freeze the first root it saw.
 */
function marketSettingsStore() {
  return openJsonStore({
    filePath: marketSettingsPath,
    logTag: '[market-settings]',
    throwOnPersistError: true,
  });
}

/** Anything but a JSON object (an array included) is not a settings document. */
function marketSettingsRecord(parsed: unknown): Record<string, unknown> | null {
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/**
 * The ONE remote registry this gateway pulls: the official list in the OCR
 * gateway's own repository (ADR-0037 §12).
 *
 * A constant rather than a setting on purpose — see `MarketSettings.registrySync`
 * for why the URL is not operator-editable. It is the raw file under the default
 * branch, which is also what `plugins/registry.json` is in the checkout, so what
 * a packaged install pulls is the same document a source run reads.
 */
export const OFFICIAL_REGISTRY_URL =
  'https://raw.githubusercontent.com/kenlin8827/omnicell-router/main/plugins/registry.json';

// ---------------------------------------------------------------------------
// Remote registry sync (ADR-0037 §12)
// ---------------------------------------------------------------------------

/** `<pluginsRoot>/registry.json` — the file a successful pull overwrites, and
 *  the registry tier that reads it. ONE definition: the sync writes it and the
 *  candidate list reads it, and a second spelling would let a pull land where
 *  nothing looks. */
export function registryFilePath(): string {
  return path.join(pluginsRoot(), 'registry.json');
}

const REGISTRY_SYNC_STATE_FILE = 'registry-sync.json';

/** What the last pull did, so the console can say "synced 3 hours ago" instead
 *  of leaving the operator to guess whether the sync is doing anything. */
export interface RegistrySyncState {
  /** The URL the last attempt used (always `OFFICIAL_REGISTRY_URL`). */
  url?: string;
  /** ISO time of the last SUCCESSFUL write (or 304 revalidation). */
  syncedAt?: string;
  /** The file the pull writes. */
  file: string;
  /** The last failure, kept until a success clears it. Never surfaced as a
   *  market `problem`: a failed pull leaves the local file in charge. */
  lastError?: string;
  lastErrorAt?: string;
  /** An ETag for `If-None-Match`, so an unchanged upstream costs one 304. */
  etag?: string;
}

function registrySyncStatePath(): string {
  return path.join(pluginsRoot(), REGISTRY_SYNC_STATE_FILE);
}

export function registrySyncState(): RegistrySyncState {
  const file = registryFilePath();
  try {
    const raw = JSON.parse(fs.readFileSync(registrySyncStatePath(), 'utf8')) as RegistrySyncState;
    return { ...raw, file };
  } catch {
    return { file };
  }
}

function writeRegistrySyncState(state: RegistrySyncState): void {
  try {
    safeWriteJson(registrySyncStatePath(), state);
  } catch {
    // A state write failure must never fail a pull that already landed.
  }
}

/**
 * Validate a pulled document WITHOUT touching the local file.
 *
 * The rules that matter are asymmetric with the hand-edited tiers: a MALFORMED
 * local registry is an error the operator must fix, while a malformed REMOTE
 * answer is something they cannot fix and must never cost them the list they
 * already have. So a pull is accepted only when it parses AND yields at least
 * one usable entry; anything else leaves the existing file exactly as it was.
 */
function validateRemoteRegistry(text: string): NormalizedRegistryEntry[] | undefined {
  let entries: NormalizedRegistryEntry[];
  try {
    entries = parseRegistryText(text)
      .map(normalizeEntry)
      .filter((e): e is NormalizedRegistryEntry => e !== undefined);
  } catch {
    return undefined;
  }
  // An empty or unusable document is refused on purpose: a truncated CDN answer,
  // a 200 serving an HTML error page that happens to parse, or a repository that
  // emptied its list mid-edit would otherwise WIPE the operator's curation.
  return entries.length > 0 ? entries : undefined;
}

let registrySyncInFlight: Promise<RegistrySyncState> | undefined;

/**
 * Pull the official registry and, on success, overwrite
 * `<pluginsRoot>/registry.json`.
 *
 * SWR, in the operator's words: a successful fetch REPLACES the local file, and
 * a failed one is swallowed — the previously synced (or hand-written) file keeps
 * serving. The only trace of a failure is `lastError` in the sync state, which
 * the console shows, because a sync that silently stopped working is otherwise
 * indistinguishable from one that works.
 *
 * The URL is `OFFICIAL_REGISTRY_URL`, never an argument: see
 * `MarketSettings.registrySync` for why it is not configurable.
 *
 * Nothing here throws. A pull that fails is not a market failure.
 */
export async function syncRemoteRegistry(
  deps: MarketDeps & { force?: boolean } = {}
): Promise<RegistrySyncState> {
  const settings = readMarketSettings();
  const url = OFFICIAL_REGISTRY_URL;
  const state = registrySyncState();
  // Explicitly turned off: no pull, no timer, no state churn.
  if (!settings.registrySync) return state;
  // An explicit `OCR_PLUGIN_REGISTRY` names the registry the operator wants
  // read; pulling would write a file that tier can never shadow, so the pull is
  // skipped instead of doing invisible work.
  if (process.env.OCR_PLUGIN_REGISTRY?.trim()) return state;
  // One pull at a time: a console refresh racing the boot tick must not spend
  // two requests on the same ETag.
  if (registrySyncInFlight) return registrySyncInFlight;

  const now = Date.now();
  // A verdict recorded for a DIFFERENT URL says nothing about this one (the URL
  // is a constant now, so this only matters after a move): a stale failure must
  // not throttle the first pull of the new document, and a stale ETag must not
  // be revalidated against it.
  const sameUrl = state.url === url;
  const lastError = sameUrl ? state.lastError : undefined;
  const etag = sameUrl ? state.etag : undefined;
  const syncedAt = sameUrl && state.syncedAt ? Date.parse(state.syncedAt) : 0;
  const failedAt = sameUrl && state.lastErrorAt ? Date.parse(state.lastErrorAt) : 0;
  const wait = lastError ? REGISTRY_SYNC_RETRY_MS : registrySyncIntervalMs();
  const lastAttempt = lastError ? failedAt : syncedAt;
  if (!deps.force && lastAttempt && now - lastAttempt < wait) return state;

  registrySyncInFlight = (async (): Promise<RegistrySyncState> => {
    let transport: GitHubTransport;
    try {
      transport = marketTransport(settings, deps.fetchImpl);
    } catch (err) {
      // The operator asked for `proxy` with no endpoint. Nothing to fetch, and
      // nothing the market page should shout about: the file still serves.
      const next: RegistrySyncState = {
        ...state,
        url,
        lastError: err instanceof Error ? err.message : String(err),
        lastErrorAt: new Date(now).toISOString(),
      };
      writeRegistrySyncState(next);
      return { ...next, file: registryFilePath() };
    }
    try {
      type RegistryRead =
        | { kind: 'not-modified' }
        | { kind: 'registry'; text: string; etag?: string };
      let rejection = '';
      let httpStatus = 0;
      const outcome = await transport.read<RegistryRead>(
        url,
        {
          // The registry is a curated list, not a per-repo card: it rides the
          // ENV token tier (a public registry needs none), never a source's PAT.
          headers: {
            ...marketAuthHeaders(undefined),
            'User-Agent': 'OmniCellRouter/plugin-market',
            ...(etag ? { 'If-None-Match': etag } : {}),
          },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        },
        async (res) => {
          if (res.status === 304) return { kind: 'not-modified' };
          if (!res.ok) {
            httpStatus = res.status;
            return null;
          }
          const text = await res.text();
          if (Buffer.byteLength(text, 'utf8') > PLUGIN_REGISTRY_MAX_BYTES) {
            rejection = `the registry document exceeds the ${Math.round(PLUGIN_REGISTRY_MAX_BYTES / 1024)} KiB cap`;
            return null;
          }
          if (!validateRemoteRegistry(text)) {
            rejection = 'the registry document has no usable plugin entry';
            return null;
          }
          return {
            kind: 'registry',
            text,
            ...(res.headers.get('etag') ? { etag: res.headers.get('etag') as string } : {}),
          };
        },
      );
      if (!outcome) throw new Error(rejection || (httpStatus ? `HTTP ${httpStatus}` : 'the registry answer is unusable'));
      if (outcome.kind === 'not-modified') {
        const next: RegistrySyncState = {
          ...state,
          url,
          syncedAt: new Date(now).toISOString(),
          lastError: undefined,
          lastErrorAt: undefined,
        };
        writeRegistrySyncState(next);
        return { ...next, file: registryFilePath() };
      }
      const text = outcome.text;
      const target = registryFilePath();
      writeFileAtomic(target, text);
      const next: RegistrySyncState = {
        url,
        file: target,
        syncedAt: new Date(now).toISOString(),
        ...(outcome.etag ? { etag: outcome.etag } : {}),
      };
      writeRegistrySyncState(next);
      return next;
    } catch (err) {
      // SILENT by contract: keep the file, record why for the console.
      const next: RegistrySyncState = {
        ...state,
        url,
        lastError: err instanceof Error ? err.message : String(err),
        lastErrorAt: new Date(now).toISOString(),
      };
      writeRegistrySyncState(next);
      return { ...next, file: registryFilePath() };
    }
  })().finally(() => {
    registrySyncInFlight = undefined;
  });
  return registrySyncInFlight;
}

/** How often a due pull is re-attempted. One function, so the lazy read path and
 *  the background tick cannot drift into two cadences. */
function registrySyncIntervalMs(): number {
  return DEFAULT_REGISTRY_SYNC_INTERVAL_MS;
}

/** A GitHub owner name: what an org URL and an `owner/repo` share. Refuses
 *  anything that is not ONE path component, because it is joined into an API
 *  URL. */
export function normalizeOrgName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().replace(/^https?:\/\/(?:www\.)?github\.com\//i, '').replace(/\/+$/, '');
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(value) ? value : undefined;
}

/**
 * Normalize a source TARGET, or undefined when it cannot be one.
 *
 * Three accepted shapes, all anchored on one owner:
 *   `owner`                     every repository of that owner
 *   `owner/repo`                one repository
 *   `owner/pattern*`            repositories matching a shell glob
 *
 * The glob lives in the REPO half only — an owner pattern would let one row
 * match another org's repositories, which is never what a single row means.
 */
export function normalizeSourceTarget(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw
    .trim()
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  if (!value) return undefined;
  const parts = value.split('/');
  if (parts.length === 1) return normalizeOrgName(parts[0]);
  if (parts.length !== 2) return undefined;
  const owner = normalizeOrgName(parts[0]);
  if (!owner) return undefined;
  const repo = parts[1]!;
  // A repo half may be a literal name or a glob with `*` / `?`.
  if (!/^[A-Za-z0-9._*-]+$/.test(repo) || repo === '.' || repo === '..') return undefined;
  return `${owner}/${repo}`;
}

/** Whether a concrete repository name matches a normalized target. */
function sourceMatches(target: string, fullName: string): boolean {
  const [owner, pattern] = target.split('/');
  const [repoOwner, repoName] = fullName.split('/');
  if (!owner || owner.toLowerCase() !== (repoOwner ?? '').toLowerCase()) return false;
  // A bare owner (or `owner/*`) is every repository it owns.
  if (!pattern || pattern === '*') return true;
  if (!/[*?]/.test(pattern)) return pattern.toLowerCase() === (repoName ?? '').toLowerCase();
  const re = new RegExp(
    `^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`,
    'i'
  );
  return re.test(repoName ?? '');
}

function normalizeSourceRow(raw: unknown): MarketSource | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const row = raw as Partial<MarketSource>;
  const target = normalizeSourceTarget(row.target);
  if (!target) return undefined;
  const token = typeof row.token === 'string' && row.token.trim() ? row.token.trim() : undefined;
  const label = typeof row.label === 'string' && row.label.trim() ? row.label.trim() : undefined;
  return {
    target,
    ...(token ? { token } : {}),
    ...(label ? { label } : {}),
    ...(typeof row.addedAt === 'string' ? { addedAt: row.addedAt } : {}),
  };
}

/** The operator's setting, defaulting `direct` + no sources when the file is
 *  absent or unreadable. A corrupt value degrades to the default (never throws):
 *  the market is a read surface and a half-written file must not brick it. */
export function readMarketSettings(): MarketSettings {
  const outcome = marketSettingsStore().load(marketSettingsRecord);
  if (outcome.status !== 'ok') return { ...DEFAULT_MARKET_SETTINGS, sources: [] };
  {
    // Retired spellings still honoured on read: `registryUrl` is ignored (the
    // URL is `OFFICIAL_REGISTRY_URL` now, so an old stored value must not keep
    // steering the pull) while `discoveryOrgs` folds into token-less sources so
    // an install that configured the old field keeps its scan scope.
    const raw = outcome.value;
    const fromSources = Array.isArray(raw?.sources)
      ? raw.sources.map(normalizeSourceRow).filter((v): v is MarketSource => v !== undefined)
      : [];
    const legacy = Array.isArray(raw?.discoveryOrgs)
      ? raw.discoveryOrgs
          .map((org) => normalizeSourceRow({ target: org }))
          .filter((v): v is MarketSource => v !== undefined)
      : [];
    // Dedupe by target: a legacy row that already came across as a source must
    // not scan the same owner twice.
    const seen = new Set<string>();
    const sources = [...fromSources, ...legacy].filter((row) => {
      const key = row.target.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return {
      egress: raw?.egress === 'proxy' ? 'proxy' : DEFAULT_MARKET_SETTINGS.egress,
      sources,
      registrySync: raw?.registrySync !== false,
    };
  }
}

/** Persist the market setting and answer the merged value. */
export function writeMarketSettings(next: {
  egress?: unknown;
  sources?: unknown;
  registrySync?: unknown;
}): MarketSettings {
  const current = readMarketSettings();
  // An explicit value wins; omitted keeps what was stored. `egress` has always
  // been a two-state enum with `direct` as its floor, so an unrecognized value
  // degrades to `direct` (the field is never "unset").
  const egress: MarketEgress =
    next.egress === undefined ? current.egress : next.egress === 'proxy' ? 'proxy' : 'direct';
  // `undefined` keeps the stored list; an array REPLACES it (the console sends
  // the whole list, and an empty array is a deliberate "scan nothing").
  const sources = Array.isArray(next.sources)
    ? next.sources.map(normalizeSourceRow).filter((v): v is MarketSource => v !== undefined)
    : current.sources;
  // A switch, not a tri-state: anything but an explicit `false` is the default
  // (ON), so a hand-edited `"no"` cannot silently disable the official list.
  const registrySync = next.registrySync === undefined ? current.registrySync : next.registrySync !== false;
  const stored = { egress, sources, registrySync };
  const store = marketSettingsStore();
  // Load first so a malformed document is moved aside instead of overwritten.
  store.load(marketSettingsRecord);
  store.write(stored);
  return stored;
}

/** Add ONE source. A duplicate target is refused: two rows for the same owner
 *  would scan it twice and report its repositories as duplicates. `label` is
 *  REQUIRED (see `requireSourceLabel`): it is what the source's cards print. */
export function addMarketSource(input: { target: string; token?: string; label: string }): MarketSettings {
  const target = normalizeSourceTarget(input.target);
  if (!target) throw new Error(`'${input.target}' is not owner, owner/repo or owner/pattern*`);
  const label = requireSourceLabel(input.label);
  const current = readMarketSettings();
  if (current.sources.some((source) => source.target.toLowerCase() === target.toLowerCase())) {
    throw new Error(`'${target}' is already a source`);
  }
  const row: MarketSource = {
    target,
    label,
    ...(typeof input.token === 'string' && input.token.trim() ? { token: input.token.trim() } : {}),
    addedAt: new Date().toISOString(),
  };
  return writeMarketSettings({
    egress: current.egress,
    registrySync: current.registrySync,
    sources: [...current.sources, row],
  });
}

/** Remove ONE source by its target (the row's identity, since targets are
 *  unique). Idempotent: removing an unknown target is not an error. */
export function removeMarketSource(target: string): MarketSettings {
  const normalized = normalizeSourceTarget(target) ?? target;
  const current = readMarketSettings();
  return writeMarketSettings({
    egress: current.egress,
    registrySync: current.registrySync,
    sources: current.sources.filter((source) => source.target.toLowerCase() !== normalized.toLowerCase()),
  });
}

/**
 * Drop the index entries a removed source ALONE justified (ADR-0037 §9).
 *
 * `forgetSourceOutcome` forgets the row's VERDICT and keeps its entries on
 * purpose, because one repository can be visible to two overlapping sources —
 * but an entry NO remaining source's scope can reach is a card backed by
 * nothing: it would keep offering a plugin whose only source was deleted,
 * attributed to a row the drawer no longer lists. Only those are dropped. An
 * entry a remaining scope still matches is KEPT, which is why the prune tests
 * SCOPE rather than attribution (`via`): a rename or a shared label cannot be
 * trusted to say which source found an entry.
 *
 * Removing the LAST source clears the index instead of leaving a
 * "ready, zero entries" one. `builtAt` is never re-stamped — no scan ran.
 */
export function pruneSourceIndexForRemovedSource(remaining: readonly MarketSource[]): void {
  // Scope, not attribution: `via` is a display label a rename or a shared label
  // can misstate, while a scope a source still holds is a fact about reach.
  filterSourceIndex((entry) => remaining.some((row) => sourceMatches(row.target, entry.repo)));
}

/**
 * The display name a source row MUST carry (ADR-0037 §9/§11).
 *
 * `label` is REQUIRED: it is what a scanned card prints instead of a generic
 * "source" badge, so a row without one leaves its cards unattributable. The
 * label is ALSO what `relabelSourceEntries` matches on when that display name
 * changes, so a nameless row could not have its cards re-labelled at all.
 * Absent or blank is refused; any other value is the operator's to choose.
 */
export function requireSourceLabel(raw: unknown): string {
  const label = typeof raw === 'string' ? raw.trim() : '';
  if (!label) throw new Error('body.label is required — give this source a name to show on its cards');
  return label;
}

/**
 * Edit ONE source IN PLACE (ADR-0037 §11), including its SCOPE.
 *
 * `target` identifies the row being edited and `nextTarget` is the scope it
 * should carry afterwards. Renaming is a REAL verb rather than "remove + add",
 * because the two differ in what they preserve: `addedAt` and an untouched
 * `token` survive, and a scope typo is one field away from the row it belongs to
 * instead of a delete the operator has to remember to follow with an add
 * (whose token they can no longer see, so they could not retype it).
 *
 * The rules that make the rename safe:
 *
 *  - a new scope is normalized and REFUSED when it is unusable — a typo must
 *    not be silently dropped, since that would leave the operator scanning
 *    something other than what they asked for;
 *  - colliding with ANOTHER row is refused: two rows for one scope scan it
 *    twice and report its repositories as duplicates;
 *  - re-saving the SAME scope is not a collision, so a label-only edit keeps
 *    working.
 *
 * The other fields follow the console's mask rule:
 *
 *  - `label` is REQUIRED on every edit (`requireSourceLabel`), so it is always
 *    sent and can never be cleared — there is no fallback name to fall back to;
 *  - `token` — the VALUE never reaches the console, so a form can only ever say
 *    "keep", "replace" or "clear", never "this is the current one":
 *    `undefined` keeps what is stored, `null` / `''` CLEARS it (anonymous,
 *    public repositories only), a string replaces it.
 */
export function updateMarketSource(input: {
  target: string;
  nextTarget?: string;
  label: string | null;
  token?: string | null;
}): MarketSettings {
  const identity = normalizeSourceTarget(input.target) ?? input.target;
  const current = readMarketSettings();
  const row = current.sources.find((source) => source.target.toLowerCase() === identity.toLowerCase());
  if (!row) throw new Error(`'${identity}' is not a configured source`);

  let nextTarget = row.target;
  if (input.nextTarget !== undefined) {
    const normalized = normalizeSourceTarget(input.nextTarget);
    if (!normalized) {
      throw new Error(`'${input.nextTarget}' is not owner, owner/repo or owner/pattern*`);
    }
    const collides = current.sources.some(
      (source) => source !== row && source.target.toLowerCase() === normalized.toLowerCase()
    );
    if (collides) throw new Error(`'${normalized}' is already a source`);
    nextTarget = normalized;
  }

  // A label is REQUIRED, so `null` / `''` (the old "clear it" spelling) is a
  // refusal here too: there is no fallback name to fall back TO.
  const label = requireSourceLabel(input.label);
  const nextToken =
    input.token === undefined ? row.token : typeof input.token === 'string' && input.token.trim() ? input.token : undefined;
  const updated: MarketSource = {
    target: nextTarget,
    label,
    ...(nextToken ? { token: nextToken.trim() } : {}),
    ...(row.addedAt ? { addedAt: row.addedAt } : {}),
  };
  return writeMarketSettings({
    egress: current.egress,
    registrySync: current.registrySync,
    sources: current.sources.map((source) => (source === row ? updated : source)),
  });
}

/** One source as the CONSOLE may see it: never the token value, only whether
 *  there is one and a matchable hint. Every route that answers with a source
 *  list goes through here — `writeMarketSettings` and `readMarketSettings`
 *  answer the STORED shape, which carries the secret (ADR-0037 §8). */
export interface MarketSourceView {
  target: string;
  label?: string;
  addedAt?: string;
  authenticated: boolean;
  hint?: string;
}

export function describeMarketSources(sources: MarketSource[]): MarketSourceView[] {
  return sources.map((row) => ({
    target: row.target,
    ...(row.label ? { label: row.label } : {}),
    ...(row.addedAt ? { addedAt: row.addedAt } : {}),
    authenticated: Boolean(row.token),
    ...(row.token ? { hint: `${row.token.slice(0, 12)}…${row.token.slice(-4)}` } : {}),
  }));
}

/**
 * The transport for one market read, honouring the OPERATOR'S choice.
 *
 * `direct` dials the runtime's own fetch. `proxy` dials the operator's effective
 * outbound endpoint, resolved by the ONE resolver every other proxied call uses
 * (`utils/proxy.ts` — `proxy.url` in manual mode, the proxy core mixed port in mihomo
 * mode) and dialed through `fetchViaProxy`. There is no third "guess" egress: the
 * model-scoped provider/model split is never consulted, because a market read is
 * console traffic, not a provider call.
 *
 * `proxy` with no usable endpoint REFUSES (`OutboundEgressRefusedError`'s
 * message) rather than falling back to direct — the operator asked to keep this
 * traffic off their real address, and a silent direct dial is the leak that
 * choice was meant to prevent.
 */
function marketTransport(settings: MarketSettings, fetchImpl?: typeof fetch): GitHubTransport {
  if (settings.egress !== 'proxy') return githubFetch(fetchImpl ?? directFetch, 'direct');
  const endpoint = marketEgressProxy(settings);
  const transport = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return fetchViaProxy(url, init ?? {}, endpoint);
  }) as typeof fetch;
  return githubFetch(transport, `proxy:${endpoint}`);
}

/**
 * The outbound endpoint a `proxy` market read dials, resolved the same way
 * `marketTransport` resolves it.
 *
 * A source build is a SEPARATE process (`git clone`), so it cannot ride the
 * `fetch` transport above. It gets this URL instead, through the child's
 * environment — otherwise the card would read through the operator's proxy and
 * the clone would dial direct, which is exactly the leak `egress: 'proxy'`
 * exists to prevent. Refusing here (rather than falling back to direct) keeps
 * that promise for the build too.
 */
function marketEgressProxy(settings: MarketSettings): string {
  if (settings.egress !== 'proxy') {
    throw new Error('market egress endpoint requested for a direct market setting');
  }
  const endpoint = egressEndpointUrl();
  if (!endpoint) {
    throw new Error(
      'the plugin market is set to use the outbound proxy, but no usable proxy endpoint is configured — enable `proxy.enabled` with a valid URL (or a mihomo core), or set the market to direct'
    );
  }
  return endpoint;
}

/**
 * The CONCRETE credential a row's `git clone` must present (ADR-0037 §8).
 *
 * `tokenForRowKey` answers the three scopes the market reads with:
 *
 *  - a string — that SOURCE row's own token;
 *  - `null` — a source that carries NO token: anonymous, and the clone must be
 *    anonymous too (a source row never inherits the env token);
 *  - `undefined` — a registry row, whose scope is the env tier.
 *
 * A clone cannot express the third case as "no credential", so it is resolved
 * to `GITHUB_TOKEN` here — the same token the card's own reads carried.
 */
export function rowAuthToken(key: string, settings?: MarketSettings): string | undefined {
  const resolved = tokenForRowKey(key, settings);
  if (resolved === null) return undefined;
  return resolved ?? envGithubToken();
}

type FetchResult<T> =
  | { ok: true; value: T }
  | { ok: false; status?: number; error: string; rateLimited?: boolean };

/** Turn a non-2xx GitHub answer into a one-line reason AND say whether it is a
 *  RATE LIMIT. GitHub answers 403 for BOTH a permission refusal and an exhausted
 *  request budget, and the fix differs completely (grant Contents: Read-only vs
 *  configure a token / wait). Reading the headers and the JSON `message` is the
 *  only way to tell them apart — the status alone cannot. */
async function failureInfo(res: Response): Promise<{ error: string; rateLimited?: boolean }> {
  let message = '';
  try {
    const raw = (await res.text()).slice(0, 1000);
    try {
      const parsed = JSON.parse(raw) as { message?: unknown };
      if (typeof parsed.message === 'string') message = parsed.message.trim();
    } catch {
      // A plain-text 404 ("missing") carries no message worth surfacing.
    }
  } catch {
    // Body unreadable: the status is still the answer.
  }
  const limited = res.status === 429
    || res.headers.get('x-ratelimit-remaining') === '0'
    || (res.status === 403 && /rate limit|secondary rate|abuse detection/i.test(message));
  const clean = message.replace(/\s+/g, ' ').slice(0, 200);
  return {
    error: clean ? `HTTP ${res.status}: ${clean}` : `HTTP ${res.status}`,
    ...(limited ? { rateLimited: true } : {}),
  };
}

async function readCapped(res: Response, cap: number): Promise<Uint8Array | undefined> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > cap) return undefined;
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Auth headers for ONE market read (ADR-0037 §8).
 *
 * A market read never has "a credential of its own": the TOKEN IS A FIELD OF THE
 * SOURCE a row came from, and the registry itself has none. So the caller always
 * names the scope:
 *
 *  - a string — that SOURCE row's own token;
 *  - `null` — ANONYMOUS, deliberately not "inherits something": a source with no
 *    token scans PUBLIC repositories only, and a row that claims no source must
 *    not silently borrow another row's secret;
 *  - omitted — the committed registry, whose only lever is `GITHUB_TOKEN`
 *    (the env tier that predates the console source list).
 */
function marketAuthHeaders(token?: string | null): Record<string, string> {
  const base = githubHeaders();
  // `githubHeaders()` adds `GITHUB_TOKEN`; an explicit scope replaces it, and an
  // anonymous read must not carry it at all.
  const resolved = token === undefined ? envGithubToken() : (token ?? undefined);
  if (!resolved) {
    delete (base as Record<string, unknown>).Authorization;
    return base;
  }
  return { ...base, Authorization: `Bearer ${resolved}` };
}

/** The ambient tier for the REGISTRY's own reads (a registry entry has no
 *  source to borrow a token from). Resolved through the shared chain so the
 *  Local Settings githubToken field is honored too: console setting →
 *  GITHUB_TOKEN env → anonymous. Source-level tokens still outrank it. */
function envGithubToken(): string | undefined {
  return resolveGithubToken().token || undefined;
}

async function fetchText(
  transport: typeof fetch,
  url: string,
  timeoutMs = FETCH_TIMEOUT_MS,
  /** The scope this read authenticates with: a source row's token, `null` for
   *  anonymous, omitted for the registry (env tier only). */
  token?: string | null
): Promise<FetchResult<string>> {
  try {
    const res = await transport(url, {
      headers: marketAuthHeaders(token),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, status: res.status, ...(await failureInfo(res)) };
    return { ok: true, value: await res.text() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function fetchJson<T>(
  transport: typeof fetch,
  url: string,
  timeoutMs = FETCH_TIMEOUT_MS,
  token?: string | null
): Promise<FetchResult<T>> {
  const text = await fetchText(transport, url, timeoutMs, token);
  if (!text.ok) return text;
  try {
    return { ok: true, value: JSON.parse(text.value) as T };
  } catch {
    return { ok: false, error: 'the answer is not JSON' };
  }
}

/** `fetchJson` with CALLER-CHOSEN headers — the source scan names each row's own
 *  token explicitly (`marketAuthHeaders(token)`), including `null` for one with
 *  no token at all. */
async function fetchJsonWithHeaders<T>(
  transport: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeoutMs = FETCH_TIMEOUT_MS
): Promise<FetchResult<T>> {
  let res: Response;
  try {
    res = await transport(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok) return { ok: false, status: res.status, ...(await failureInfo(res)) };
  try {
    return { ok: true, value: (await res.json()) as T };
  } catch {
    // A 2xx with a non-JSON body is a CONTENT problem, not a transport one — it
    // answers 200 so callers do not mistake it for a failed connection.
    return { ok: false, status: 200, error: 'the answer is not JSON' };
  }
}

/** Every caller of `fetchBytes` in this module expects a ZIP archive. */
function isZip(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  );
}

/**
 * Read a BINARY body (a release asset or a committed zip).
 *
 * Authentication here is not symmetric with the JSON reads, and getting it wrong
 * is silent: GitHub redirects a private release asset to
 * `objects.githubusercontent.com`, and that host REJECTS a request carrying an
 * `Authorization` header. So the token is sent on the FIRST hop only and stripped
 * when the request is re-issued against the redirect target. `fetch(...,
 * {redirect: 'manual'})` is what makes that possible — the default `follow`
 * would replay our headers, token included, onto the storage host.
 */
async function fetchBytes(
  transport: GitHubTransport,
  url: string,
  cap: number,
  timeoutMs = FETCH_TIMEOUT_MS,
  /** The scope this download authenticates with — same three cases as
   *  `marketAuthHeaders`, and the SOURCE's own token here, because the package
   *  lives in that source's repository. */
  token?: string | null
): Promise<FetchResult<Uint8Array>> {
  const auth = marketAuthHeaders(token);
  const hasAuth = typeof auth.Authorization === 'string';
  // A mirror can answer 200 with an HTML challenge instead of the archive; that
  // is a CONTENT failure of the source, so the parser returns null and
  // `githubFetch` demotes that mirror and retries the origin once.
  let rejection = 'the answer is not a zip package';
  let failure: FetchResult<Uint8Array> | undefined;
  try {
    const outcome = await transport.read<FetchResult<Uint8Array>>(
      url,
      {
        headers: { ...auth, 'User-Agent': 'OmniCellRouter/plugin-market' },
        // MANUAL so the redirect can be followed without replaying the token.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      },
      async (first) => {
        let res = first;
        // Follow exactly one redirect chain, dropping the token from the first
        // hop that leaves the GitHub API host.
        let hops = 0;
        while (res.status >= 300 && res.status < 400 && hops < 5) {
          const location = res.headers.get('location');
          if (!location) break;
          const next = new URL(location, url);
          const sameHost = next.hostname === new URL(url).hostname;
          const headers: Record<string, string> = {
            ...(hasAuth && sameHost ? { Authorization: auth.Authorization! } : {}),
            'User-Agent': 'OmniCellRouter/plugin-market',
          };
          res = await transport(next.toString(), {
            headers,
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
          });
          hops += 1;
        }
        if (!res.ok) {
          failure = { ok: false, status: res.status, error: `HTTP ${res.status}` };
          return failure;
        }
        const bytes = await readCapped(res, cap);
        if (!bytes) {
          failure = { ok: false, error: `the answer exceeds the ${Math.round(cap / 1024)} KiB cap` };
          return failure;
        }
        if (!isZip(bytes)) {
          rejection = 'the answer is not a zip package';
          return null;
        }
        return { ok: true, value: bytes };
      }
    );
    return outcome ?? failure ?? { ok: false, error: rejection };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/** Where an installable package lives. */
export interface MarketPackage {
  url: string;
  /** The version a release tag states, when it states one. */
  version?: string;
  /** `release` = a published release asset; `repo` = a zip committed in the tree. */
  kind: 'release' | 'repo';
}

/** The installed package of the same id, as the card needs it. */
export interface MarketInstalledState {
  version: string;
  loaded: boolean;
  disabled: boolean;
  incompatible: boolean;
  /** The market's version is NEWER than the installed one. */
  updateAvailable: boolean;
}

export interface PluginMarketRow {
  /** Stable card key — `<repo>@<subdir>`. */
  key: string;
  repo: string;
  ref?: string;
  subdir?: string;
  /** Repository web page (the card's "open source" link). */
  url: string;
  /** Manifest id. Absent only when the manifest could not be read at all. */
  id?: string;
  name?: string;
  version?: string;
  apiVersion?: number;
  /** Per-axis contract versions declared by this package (ADR-0036 Amendment 6). */
  apiVersions?: Partial<Record<PluginType, number>>;
  description?: string | Record<string, string>;
  types?: string[];
  wires?: string[];
  hosts?: string[];
  /** The package's own release history, newest first. */
  changelog?: PluginManifest['changelog'];
  presets?: PluginManifest['presets'];
  /** A logo asset was fetched and can be served for this card. */
  logo?: boolean;
  /** GitHub popularity; `null` = the source states none (never "zero stars"). */
  stars: number | null;
  /** Last push to the repository, ISO. */
  updatedAt?: string;
  /** False when this host could not run the package even if it were installed. */
  compatible?: boolean;
  /** Core refusal sentence when `compatible === false` (names the failing axis). */
  incompatibleReason?: string;
  /** How this card installs.
   *
   *  `release` = the packaged zip the repository publishes; `code` = a build from
   *  the repository source. An `auto` entry (a SCANNED one, where nobody declared
   *  the method) is RESOLVED into one of the two by `resolvePackage` before the
   *  row is built — the card always states the concrete method it will use. */
  method: PluginInstallMethod;
  /** Which registry this card came from — `official` (committed) or `source`
   *  (found by a scan). The console badges an OFFICIAL card; a source card is
   *  titled by the source it came from instead. */
  origin?: RegistryOrigin;
  /** For a `source` card: the label (or target) of the source that found it.
   *  This is what the console shows — there is no generic "source" badge,
   *  because "which of my sources" is the question an operator actually has. */
  originLabel?: string;
  /** `code` only: whether `git` and `bun` are present, so the card can say a
   *  build will be refused before the operator clicks. Absent for `release`. */
  buildReady?: boolean;
  /** `code` only: the default branch a "latest" build pins to. */
  codeBranch?: string;
  /** `code` only: version-shaped tags, newest first. A source tree's latest is
   *  its default branch; an OLDER version can only be a tag, so this is the
   *  list the console offers as "earlier versions". */
  codeTags?: string[];
  /** The version an UPGRADE would land when the entry pins a `code` ref.
   *  `version` describes the pinned card; an upgrade follows the default branch,
   *  so the two differ and the monitor must compare against THIS one. Absent
   *  when the card's own version is already the upgrade target (every `release`
   *  row, and a `code` row that pins nothing). */
  upgradeVersion?: string;
  /** Where to download the installable package (`release` method only). */
  package?: MarketPackage;
  /** Why no package can be installed from this repository. */
  packageError?: string;
  /**
   * SAME-ID COLLISION: another repository in this market declares the SAME plugin
   * `id`. The id is the install identity, so installing either one would replace
   * the other and rewrite its provenance — the console disables Install and
   * names the peer repository. Absent when this row is the only claim on its id.
   */
  conflict?: { id: string; repos: string[] };
  /** What installing this row would do, from the installed rows of the same id. */
  installed?: MarketInstalledState;
  /** The manifest could not be read; this says why. The card still renders (it
   *  is a repository the operator listed) instead of vanishing. */
  error?: string;
  /** Epoch ms of the upstream answer this row was built from. */
  fetchedAt: number;
}

export interface PluginMarketSnapshot {
  /** The egress this read (and any install that follows it) uses. */
  egress: MarketEgress;
  registry?: RegistrySource;
  /** The OFFICIAL registry's read problem. Fatal only when `rows` is empty —
   *  otherwise the cards came from a scan and the problem is stated above them. */
  problem?: RegistryProblem;
  rows: PluginMarketRow[];
  fetchedAt?: number;
  /** True when at least one row came from the disk cache because upstream failed. */
  stale: boolean;
  /** The OFFICIAL registry the gateway pulls and keeps as a snapshot (ADR-0037
   *  §12) — the constant URL plus what the last attempt did. Absent while the
   *  operator has the pull turned off. */
  registrySync?: RegistrySyncState & { url: string };
}

interface CachedRow {
  fetchedAt: number;
  row: PluginMarketRow;
  /** Logo file name inside the cache dir, when one was fetched. */
  logoFile?: string;
  /**
   * The rule version that produced this row. A row cached under an OLDER rule
   * must not be served: `auto` did not exist before it, so a cached `method:
   * 'code'` for a scanned entry is a WRONG answer under the current rule, and
   * serving it keeps that plugin on the source-build path for the whole TTL.
   *
   * A rule bump is therefore the invalidation mechanism — cheaper and more
   * honest than skipping the cache entirely (which traded zero staleness for a
   * full GitHub re-read on every read; see `CACHE_RULE_VERSION`).
   */
  ruleVersion: number;
}

/**
 * Where an installed package came from (ADR-0037 §7).
 *
 * A market install is the only moment the gateway KNOWS the repository behind a
 * plugin id — `plugin.json` carries no such field, and a package installed from
 * a `.zip` the operator downloaded by hand has no repository at all. Recording
 * it here is what lets the updates panel answer "which installed plugins come
 * from a registry entry, and is one newer?" without guessing, and what lets a
 * `code` upgrade re-select the method the operator originally chose.
 *
 * `<pluginsRoot>/sources.json`, beside `disabled.json` / `registrations.json` /
 * `market.json`: the config schema is frozen (ADR-0016) and this is plugin
 * lifecycle state, so it lives with the plugin artifacts.
 */
export interface PluginSourceRecord {
  repo: string;
  subdir?: string;
  method: PluginInstallMethod;
  /** The ref a `code` build was made from, when it was pinned. */
  ref?: string;
  /** The version the install landed at, for a quick "moved since" read. */
  version: string;
  installedAt: string;
}

const PLUGIN_SOURCES_FILE = 'sources.json';

export function pluginSourcesPath(): string {
  return path.join(pluginsRoot(), PLUGIN_SOURCES_FILE);
}

/** Every recorded source, keyed by plugin id. A corrupt or absent file degrades
 *  to empty (an installed plugin then simply reads as unmonitored) instead of
 *  failing. */
export function readPluginSources(): Record<string, PluginSourceRecord> {
  try {
    const raw = JSON.parse(fs.readFileSync(pluginSourcesPath(), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return raw as Record<string, PluginSourceRecord>;
  } catch {
    return {};
  }
}

/** Record (or refresh) one plugin's provenance. Best effort: a failed write
 *  must never fail the install that just succeeded. */
export function recordPluginSource(id: string, record: PluginSourceRecord): void {
  try {
    const all = readPluginSources();
    all[id] = record;
    fs.mkdirSync(pluginsRoot(), { recursive: true });
    safeWriteJson(pluginSourcesPath(), all);
  } catch {
    // Provenance is an optimisation for the updates panel, not correctness: a
    // market row still matches an installed id by its manifest id without it.
  }
}

/** Forget a plugin's provenance — an uninstall leaves nothing behind. */
export function forgetPluginSource(id: string): void {
  try {
    const all = readPluginSources();
    if (!(id in all)) return;
    delete all[id];
    if (Object.keys(all).length === 0) {
      fs.rmSync(pluginSourcesPath(), { force: true });
      return;
    }
    safeWriteJson(pluginSourcesPath(), all);
  } catch {
    // same best-effort rule as `recordPluginSource`.
  }
}

/**
 * The background pull (ADR-0037 §12).
 *
 * The lazy read path already keeps the official registry fresh, but "lazy" means
 * a gateway can sit idle for a week and serve nothing new to a console that never
 * opens the market page — while the update badge, an upgrade, and an install all
 * read the same row set. One process-level timer closes that gap.
 *
 * It is set only while the operator has NOT opted out (`registrySync`), so a
 * gateway told to phone nowhere opens no connection and sets no timer.
 * `unref()`s so it can never hold the process open, and calls the SAME
 * `syncRemoteRegistry` the read path calls — so a tick, a Refresh and a boot read
 * are one operation, one ETag, one in-flight guard.
 */
export class RegistrySyncScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly tickIntervalMs = DEFAULT_REGISTRY_SYNC_INTERVAL_MS) {}

  /** Start the loop; a no-op while the official pull is opted out. */
  start(): void {
    this.reconcile();
  }

  /** Enable or disable to match the CURRENT setting. Idempotent; call it after the
   *  operator flips the switch so a running gateway reacts without a restart. */
  reconcile(): void {
    const configured = readMarketSettings().registrySync;
    if (configured && !this.timer) {
      this.timer = setInterval(() => {
        // Swallowed on purpose: a failed pull keeps the local file, and
        // `syncRemoteRegistry` records the reason for the console.
        void syncRemoteRegistry();
      }, this.tickIntervalMs);
      this.timer.unref?.();
    } else if (!configured && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

let registrySyncScheduler: RegistrySyncScheduler | null = null;

/** The process-wide scheduler (one timer per gateway, started at boot). */
export function startRegistrySyncScheduler(): RegistrySyncScheduler {
  if (!registrySyncScheduler) registrySyncScheduler = new RegistrySyncScheduler();
  registrySyncScheduler.start();
  return registrySyncScheduler;
}

function cacheDir(): string {
  return path.join(pluginsRoot(), 'market-cache');
}

function cacheKey(entry: NormalizedRegistryEntry): string {
  const id = `${entry.repo}${entry.subdir ? `@${entry.subdir}` : ''}${entry.ref ? `#${entry.ref}` : ''}`;
  return id.replace(/[^A-Za-z0-9_.-]+/g, '__');
}

function readCachedRow(entry: NormalizedRegistryEntry): CachedRow | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(cacheDir(), `${cacheKey(entry)}.json`), 'utf8')) as CachedRow;
    if (!raw || typeof raw.fetchedAt !== 'number' || !raw.row) return undefined;
    // A row written by an OLDER rule states an answer the current rule would not
    // produce. Treating it as a miss costs one re-read; serving it would keep a
    // wrong method on the card until the TTL ran out.
    if (raw.ruleVersion !== CACHE_RULE_VERSION) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

function writeCachedRow(entry: NormalizedRegistryEntry, cached: Omit<CachedRow, 'ruleVersion'>): void {
  try {
    safeWriteJson(path.join(cacheDir(), `${cacheKey(entry)}.json`), { ...cached, ruleVersion: CACHE_RULE_VERSION });
  } catch {
    // A cache write failure must never fail the read: the console still gets a
    // fresh row, it just does not survive the next restart.
  }
}

/** The cached logo of one normalized entry, with its MIME. */
function cachedLogo(entry: NormalizedRegistryEntry): { bytes: Buffer; mime: string } | undefined {
  const cached = readCachedRow(entry);
  if (!cached?.logoFile) return undefined;
  const mime = logoMimeFor(cached.logoFile);
  if (!mime) return undefined;
  try {
    return { bytes: fs.readFileSync(path.join(cacheDir(), cached.logoFile)), mime };
  } catch {
    return undefined;
  }
}

/** The cached logo for a row key (`<repo>@<subdir>`), as the logo route asks.
 *  Cache keys are the repository identity, not the install METHOD, so the method
 *  is irrelevant here — `release` is the neutral filler. */
export function cachedLogoForKey(key: string): { bytes: Buffer; mime: string } | undefined {
  const at = key.indexOf('@');
  const repo = normalizeRepo(at >= 0 ? key.slice(0, at) : key);
  if (!repo) return undefined;
  const subdir = at >= 0 ? key.slice(at + 1) : undefined;
  return cachedLogo({ repo, method: DEFAULT_INSTALL_METHOD, ...(subdir ? { subdir } : {}) });
}

interface ReleaseAsset {
  name?: string;
  browser_download_url?: string;
}

interface ReleasePayload {
  tag_name?: string;
  assets?: ReleaseAsset[];
}

/**
 * Resolve what this repository publishes for installation.
 *
 * A release asset is the distribution channel a plugin repository controls
 * (it survives a source refactor and needs no build step on the gateway), and a
 * committed zip is the low-ceremony alternative. Both are keyed on the manifest
 * id, so a repository holding several plugins publishes one zip per id rather
 * than an ambiguous "the zip".
 *
 * THE VERSION REPORTED HERE IS THE ONE THAT WOULD ACTUALLY BE INSTALLED, not
 * whatever the repository tip happens to say. The two can disagree — a
 * repository whose `main` has moved to 0.9.0 while its newest RELEASE is still
 * the 0.8.0 package — and reporting the tip would offer an "update" that
 * installs 0.8.0 again (an endless prompt). For a release asset the tag is the
 * version (`v0.8.0` → `0.8.0`); a tag that carries no version falls back to the
 * manifest of the ref the asset was built from, then to the default branch.
 */
async function resolvePackage(
  entry: NormalizedRegistryEntry,
  manifest: PluginManifest,
  transport: GitHubTransport,
  defaultBranch: string | undefined,
  token?: string | null
): Promise<{ pkg?: MarketPackage; error?: string }> {
  // `code` publishes nothing: the bytes are BUILT at install time from the
  // repository source, so there is no URL to hand the card and no download to
  // pre-resolve. The card says so instead of pretending a release exists.
  //
  // `auto` (a SCANNED entry) skips this branch on purpose: nobody declared how
  // it installs, so try the published package FIRST and fall through to the
  // `code` sentence only when there is none. That keeps one repository's install
  // identical whether a registry or a scan named it, and keeps git + bun off a
  // plugin that ships a ready-made zip.
  if (entry.method === 'code') {
    const sub = entry.subdir ? `/${entry.subdir}` : '';
    return {
      error: `installs from SOURCE (method: 'code') — ${entry.repo}${sub} is cloned at ${entry.ref ?? defaultBranch ?? 'its default branch'} and built with git + bun on this machine; nothing is downloaded`,
    };
  }
  const wanted = `${manifest.id}.zip`;
  const release = await fetchJson<ReleasePayload>(
    transport,
    `https://api.github.com/repos/${entry.repo}/releases/latest`,
    REPO_META_TIMEOUT_MS,
    token
  );
  if (release.ok) {
    const assets = (release.value.assets ?? []).filter((a) => typeof a.browser_download_url === 'string');
    const picked = assets.find((a) => a.name?.toLowerCase() === wanted)
      ?? assets.find((a) => a.name?.toLowerCase().endsWith('.zip'));
    if (picked?.browser_download_url) {
      const tag = typeof release.value.tag_name === 'string' ? release.value.tag_name : undefined;
      const tagged = tag ? versionFromTag(tag) : undefined;
      // A version-shaped tag IS the truth: it names the tree the asset was
      // built from. Anything else (a rolling `latest` tag, a codename) falls
      // back to what the source at that ref declares.
      const version = tagged ?? (await versionAtRef(entry, transport, tag, token)) ?? manifest.version;
      return { pkg: { url: picked.browser_download_url, version, kind: 'release' } };
    }
  }
  const ref = effectiveRef(entry, defaultBranch);
  const repoZipPath = entry.subdir ? `${entry.subdir}/${wanted}` : wanted;
  const committed = `https://github.com/${entry.repo}/raw/${ref}/${repoZipPath}`;
  const probe = await fetchBytes(transport, committed, 1024, REPO_META_TIMEOUT_MS, token);
  // A committed zip travels with its ref, so the manifest read from that ref IS
  // the version in the zip.
  if (probe.ok) return { pkg: { url: committed, version: manifest.version, kind: 'repo' } };
  // Nothing published: an `auto` row falls back to a source build, which is the
  // honest answer for a repository that ships only a tree (and matches what a
  // registry entry would have had to declare as `method: 'code'`).
  if (entry.method === 'auto') {
    const sub = entry.subdir ? `/${entry.subdir}` : '';
    return {
      error: `installs from SOURCE — ${entry.repo}${sub} publishes no release zip and commits none, so it is cloned at ${entry.ref ?? defaultBranch ?? 'its default branch'} and built with git + bun on this machine`,
    };
  }
  return {
    error:
      `no installable package: ${entry.repo} publishes no release asset named ${wanted} and commits no ${wanted} — ` +
      'the plugin author must attach the packaged zip to a release (or commit it), or install the .zip by hand',
  };
}

/** The version a release TAG states (`v0.8.0` / `0.8.0`), or undefined for a
 *  tag that is not version-shaped (`latest`, `nightly`, a codename). */
function versionFromTag(tag: string): string | undefined {
  const trimmed = tag.trim().replace(/^v/i, '');
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(trimmed) ? trimmed : undefined;
}

/** The `plugin.json` version at ONE ref, or undefined when it cannot be read. */
async function versionAtRef(
  entry: NormalizedRegistryEntry,
  transport: typeof fetch,
  ref: string | undefined,
  token?: string | null
): Promise<string | undefined> {
  const bytes = await fetchRepoFile(entry, 'plugin.json', transport, ref, undefined, token);
  if (!bytes.ok) return undefined;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes.value)) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The 404/403 tail for a repository the market could not read.
 *
 * GitHub does not distinguish "private and you cannot see it" from "does not
 * exist" — both answer 404 to an anonymous request, deliberately. So the hint
 * names BOTH possibilities and, crucially, says what to do when a token is
 * already configured: a token that cannot read the repository is a SCOPE problem
 * (fine-grained tokens list repositories explicitly), not a missing token.
 */
function privateRepoHint(key: string): string {
  const token = tokenForRowKey(key);
  if (token === null) {
    return 'no such repository, or it is PRIVATE and this SOURCE carries no token — add one to the source, or use GITHUB_TOKEN for a registry entry';
  }
  if (token === undefined) {
    return 'no such repository, or it is PRIVATE and no GITHUB_TOKEN is configured — a registry repository has no source of its own, so it reads with the environment token';
  }
  return 'no such repository, or it is private and the source token cannot read it — a fine-grained token must list this repository explicitly';
}

/** The tail for a GitHub read refused by a RATE LIMIT, not by visibility or
 *  permissions. GitHub answers 403 for both, but the fix is different: this one
 *  is a wait-or-configure-a-token answer, never "grant Contents: Read-only". */
function rateLimitHint(key: string): string {
  const token = tokenForRowKey(key);
  if (token === null) {
    return 'GitHub API rate limit reached — this source carries no token, so its reads are anonymous (60 requests/hour per IP); add a token to the source or retry later';
  }
  if (typeof token === 'string') {
    return "GitHub API rate limit reached for this source's token — retry later or use a token with a higher limit";
  }
  if (envGithubToken()) {
    return 'GitHub API rate limit reached for the configured GitHub token — retry later';
  }
  return 'GitHub API rate limit reached — anonymous reads share 60 requests/hour per IP; configure GITHUB_TOKEN (or the local GitHub token) or retry later';
}

/** Read one repository into a market row. Never throws. `staleFallback` is true
 *  when an upstream read failed and the LAST GOOD cached row answered instead —
 *  the caller reports it as `stale`, which is a different sentence from "the
 *  plugin is gone". */
async function fetchRow(
  entry: NormalizedRegistryEntry,
  installed: PluginView[],
  fetchedAt: number,
  transport: GitHubTransport,
  sources: Record<string, PluginSourceRecord>
): Promise<{ row: PluginMarketRow; logoFile?: string; staleFallback?: boolean }> {
  const base: PluginMarketRow = {
    key: `${entry.repo}${entry.subdir ? `@${entry.subdir}` : ''}`,
    repo: entry.repo,
    ...(entry.ref ? { ref: entry.ref } : {}),
    ...(entry.subdir ? { subdir: entry.subdir } : {}),
    url: `https://github.com/${entry.repo}${entry.subdir ? `/tree/${entry.ref ?? 'HEAD'}/${entry.subdir}` : ''}`,
    // The card states the CONCRETE method. An `auto` entry has no declared method,
    // so it reports what `resolvePackage` actually found below: a published asset
    // (`release`), a committed zip (`release`), or a source build (`code`).
    method: entry.method === 'auto' ? 'release' : entry.method,
    ...(entry.origin ? { origin: entry.origin } : {}),
    ...(entry.originLabel ? { originLabel: entry.originLabel } : {}),
    stars: null,
    fetchedAt,
  };

  // Every read for THIS row authenticates as its own scope: a scanned row uses
  // the source's token (or none at all), a registry row uses the env tier. No
  // global credential exists to fall back to.
  const token = tokenForRowKey(base.key);

  // Repository metadata is ENRICHMENT: stars, the last-push date and the
  // default branch a file read is pinned to. A repository whose API read fails
  // is still a valid card.
  const meta = await fetchJson<{ stargazers_count?: number; pushed_at?: string; default_branch?: string }>(
    transport,
    `https://api.github.com/repos/${entry.repo}`,
    REPO_META_TIMEOUT_MS,
    token
  );
  let defaultBranch: string | undefined;
  if (meta.ok) {
    if (typeof meta.value.stargazers_count === 'number') base.stars = meta.value.stargazers_count;
    if (typeof meta.value.pushed_at === 'string') base.updatedAt = meta.value.pushed_at;
    if (typeof meta.value.default_branch === 'string') defaultBranch = meta.value.default_branch;
  }

  // The manifest describes the ref the entry names. `defaultBranch` is not
  // needed for this read: omitting `ref` lets GitHub answer its own default,
  // and a pinned entry must NOT be described by `main`'s file.
  const manifestBytes = await fetchRepoFile(entry, 'plugin.json', transport, entry.ref, undefined, token);
  if (!manifestBytes.ok) {
    const cached = readCachedRow(entry);
    if (cached) {
      return {
        row: { ...cached.row, fetchedAt: cached.fetchedAt },
        ...(cached.logoFile ? { logoFile: cached.logoFile } : {}),
        staleFallback: true,
      };
    }
    return {
      row: {
        ...base,
        error: manifestBytes.rateLimited
          ? // A 403 from GitHub may be a permission refusal OR an exhausted
            // request budget (anonymous: 60/hour shared per IP). Saying
            // "PRIVATE or does not exist" for a rate limit sends the operator
            // hunting for a repo that is public and fine.
            `cannot read ${entry.repo} — ${rateLimitHint(base.key)}`
          : manifestBytes.status === 404 || manifestBytes.status === 403
            ? // GitHub answers 404 (not 403) for a PRIVATE repository the token
              // cannot see, so the two are one sentence with an actionable tail:
              // without this, a customer's mis-scoped token reads as "this plugin
              // does not exist" and there is nothing to fix.
              `cannot read ${entry.repo} — ${privateRepoHint(base.key)}`
            : `cannot read plugin.json: ${manifestBytes.error}`,
      },
    };
  }
  let manifest: PluginManifest;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(manifestBytes.value)) as unknown;
    // The LOADER's validator, so a marketplace card can never offer a package
    // this host would refuse to load (or the packager would refuse to build).
    validatePluginManifest(parsed, 'plugin.json');
    manifest = parsed as PluginManifest;
  } catch (err) {
    return {
      row: { ...base, error: `invalid plugin.json: ${err instanceof Error ? err.message : String(err)}` },
    };
  }

  const row: PluginMarketRow = {
    ...base,
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    apiVersion: primaryPluginApiVersion(manifest),
    apiVersions: pluginApiVersions(manifest),
    ...(manifest.description ? { description: manifest.description } : {}),
    ...(manifest.changelog?.length ? { changelog: manifest.changelog } : {}),
    ...(manifest.presets?.length ? { presets: manifest.presets } : {}),
  };
  const parts = normalizePluginParts(manifest);
  if (parts.length > 0) row.types = parts.map((p) => p.type);
  const wires = parts.flatMap((p) => p.wires ?? []);
  if (wires.length > 0) row.wires = [...new Set(wires)];
  const hosts = parts.flatMap((p) => p.hosts ?? []);
  if (hosts.length > 0) row.hosts = [...new Set(hosts)];
  const compat = pluginEngineCompatibility(manifest);
  row.compatible = compat.compatible;
  if (!compat.compatible) {
    const reason = pluginEngineRefusal(manifest);
    if (reason) row.incompatibleReason = reason;
  }

  // Logo: cached beside the row and served by the market's own route, so a card
  // grid never re-fetches a brand mark from GitHub.
  let logoFile: string | undefined;
  if (typeof manifest.logo === 'string' && manifest.logo.trim()) {
    const rel = manifest.logo.trim().replace(/^\.\//, '');
    const mime = logoMimeFor(rel);
    const safeRel = !rel.startsWith('/')
      && !/^[A-Za-z]:/.test(rel)
      && !rel.split('/').some((s) => s === '..' || s === '.');
    if (mime && safeRel) {
      const fetched = await fetchRepoFile(entry, rel, transport, entry.ref, 1024 * 1024, token);
      if (fetched.ok) {
        logoFile = `${cacheKey(entry)}.logo${path.extname(rel).toLowerCase()}`;
        try {
          fs.mkdirSync(cacheDir(), { recursive: true });
          fs.writeFileSync(path.join(cacheDir(), logoFile), fetched.value);
          row.logo = true;
        } catch {
          logoFile = undefined;
        }
      }
    }
  }
  if (!logoFile) {
    // A failed re-fetch reuses the previous mark rather than dropping it.
    const cached = readCachedRow(entry);
    if (cached?.logoFile && fs.existsSync(path.join(cacheDir(), cached.logoFile))) {
      logoFile = cached.logoFile;
      row.logo = true;
    }
  }

  const pkg = await resolvePackage(entry, manifest, transport, defaultBranch, token);
  if (pkg.pkg) row.package = pkg.pkg;
  else if (pkg.error) row.packageError = pkg.error;
  // The card's version is what an install WOULD LAND, so a `release` row states
  // the release asset's version rather than the repository tip's (see
  // `resolvePackage`). `code` has no pre-resolved package: its latest IS the ref
  // the manifest was read from, which `row.version` already carries.
  if (pkg.pkg?.version) row.version = pkg.pkg.version;
  // A row installs from SOURCE when it declared `code`, or when it is `auto` and
  // nothing was published — `resolvePackage` leaves `package` unset in both
  // cases. That is the ONE predicate the card and the install verb share, so a
  // scanned plugin that ships a zip goes down the release arithmetic and only a
  // tree-only repository is treated as a build.
  const buildsFromSource = entry.method === 'code' || (entry.method === 'auto' && !pkg.pkg);
  if (buildsFromSource) {
    if (entry.method === 'auto') row.method = 'code';
    const { sourceBuildReady, isVersionRef } = await import('./market-source.js');
    row.buildReady = sourceBuildReady();
    row.codeBranch = entry.ref ?? defaultBranch ?? 'main';
    // A PINNED `code` entry describes one fixed release, but its upgrade follows
    // the default branch — read here, once, so the monitor compares against what
    // an upgrade would actually land instead of the pin it already has.
    if (entry.ref && row.codeBranch !== defaultBranch) {
      const tip = defaultBranch ? await versionAtRef(entry, transport, defaultBranch) : undefined;
      if (tip) row.upgradeVersion = tip;
    }
    // Tags whose name is a version (`v0.8.0` / `0.8.0`). A repository that
    // never tagged anything answers an empty list, and the card then offers only
    // "latest source" — which is the honest set of choices it actually has.
    const tags = await fetchJson<Array<{ name?: string }>>(
      transport,
      `https://api.github.com/repos/${entry.repo}/tags?per_page=100`,
      REPO_META_TIMEOUT_MS,
      token
    );
    if (tags.ok && Array.isArray(tags.value)) {
      row.codeTags = tags.value
        .map((tag) => (typeof tag.name === 'string' ? tag.name.trim() : ''))
        .filter((name) => isVersionRef(name))
        .sort((a, b) => compareVersions(b, a));
    }
  }

  const state = installedState(row, installed, sources);
  if (state) row.installed = state;
  return { row, ...(logoFile ? { logoFile } : {}) };
}

/**
 * The installed package a market row describes, or undefined.
 *
 * TWO identities, because a plugin has two:
 *
 *  - the SOURCE LEDGER (`sources.json`) — written at market install time and
 *    keyed by the repository. It is the only evidence that a repository is the
 *    ORIGIN of an installed plugin, and it survives a dev-tree install (which
 *    has no packaged zip to compare bytes against);
 *  - the MANIFEST ID — the plugin's own identity. It is the fallback for an
 *    install that predates the ledger, and the reason a package the operator
 *    uploaded by hand still reads as installed on the matching card.
 *
 * Repository wins when both answer: the ledger says where the bytes came from,
 * while an id match only says the two are the same plugin.
 */
function installedFor(
  repo: string,
  installed: readonly Pick<PluginView, 'id' | 'version' | 'loaded' | 'disabled' | 'incompatible'>[],
  sources: Record<string, PluginSourceRecord>,
  manifestId?: string
): Pick<PluginView, 'id' | 'version' | 'loaded' | 'disabled' | 'incompatible'> | undefined {
  for (const [id, record] of Object.entries(sources)) {
    if (record.repo !== repo) continue;
    const view = installed.find((candidate) => candidate.id === id);
    if (view) return view;
  }
  return manifestId ? installed.find((candidate) => candidate.id === manifestId) : undefined;
}

/** Compose the "is it installed, and is there an update" half of a row from the
 *  LIVE plugin list (never cached: a plugin installed a minute ago must show as
 *  installed on a card whose manifest answer is nine minutes old). */
function installedState(
  row: PluginMarketRow,
  installed: PluginView[],
  sources: Record<string, PluginSourceRecord>
): MarketInstalledState | undefined {
  if (!row.version) return undefined;
  const existing = installedFor(row.repo, installed, sources, row.id);
  if (!existing) return undefined;
  return {
    version: existing.version,
    loaded: existing.loaded,
    disabled: existing.disabled === true,
    incompatible: existing.incompatible === true,
    updateAvailable: compareVersions(row.version, existing.version) > 0,
  };
}

/**
 * The whole market, from cache when fresh.
 *
 * A row is cached for `MARKET_CACHE_TTL_MS`; a FORCED refresh (the console's
 * Refresh verb) re-reads every row. A row whose upstream read failed falls back
 * to its last cached copy and reports `stale`, which is the difference between
 * "this plugin is gone" and "this gateway could not reach GitHub".
 */
export async function loadMarket(deps: MarketDeps & { refresh?: boolean } = {}): Promise<PluginMarketSnapshot> {
  const settings = readMarketSettings();
  // SWR over the OFFICIAL registry (ADR-0037 §12), before anything reads the
  // file: a due pull replaces `<pluginsRoot>/registry.json` and the read below
  // sees it as if it had been authored by hand.
  //
  // AWAITED only when the read would otherwise have nothing: a first install
  // (no local snapshot yet) or an explicit `refresh` (the console's Refresh
  // verb, which promises a re-read). Every other due pull runs BEHIND the read —
  // a gateway that cannot reach GitHub must not make the market page wait for
  // the timeout on every visit, and the snapshot already on disk is exactly what
  // SWR means to serve.
  if (settings.registrySync) {
    const bootstrap = deps.refresh === true || !fs.existsSync(registryFilePath());
    const pull = syncRemoteRegistry({ ...deps, force: deps.refresh === true });
    if (bootstrap) await pull;
    // A background pull still carries a failure to `registry-sync.json`, which
    // the read below picks up. Nothing here rethrows: a pull that fails is not a
    // market failure.
    else void pull;
  }
  const registrySync = settings.registrySync
    ? { ...registrySyncState(), url: OFFICIAL_REGISTRY_URL }
    : undefined;
  // A `proxy` setting with no endpoint refuses the whole read with its own
  // sentence, instead of showing an empty market that reads as "no plugins".
  let transport: GitHubTransport;
  try {
    transport = marketTransport(settings, deps.fetchImpl);
  } catch (err) {
    return {
      egress: settings.egress,
      problem: { code: 'egress-unavailable', message: err instanceof Error ? err.message : String(err), tried: [] },
      rows: [],
      stale: false,
      ...(registrySync ? { registrySync } : {}),
    };
  }
  const registry = readRegistry();
  // THE SCANNED HALF IS INDEPENDENT OF THE OFFICIAL ONE (ADR-0037 §9): a
  // missing, malformed or empty registry file must not erase cards a source
  // scan produced — those cards were read from repositories that have nothing
  // to do with the curated list. The problem stays REPORTED beside the grid;
  // only an empty UNION leaves the page with nothing but the explanation.
  const scannedEntries = sourceEntriesOf(readSourceIndex());
  if ('problem' in registry && scannedEntries.length === 0) {
    return {
      egress: settings.egress,
      problem: registry.problem,
      rows: [],
      stale: false,
      ...(registrySync ? { registrySync } : {}),
    };
  }
  // THE MARKET IS TWO REGISTRIES MERGED (ADR-0037 §9): the committed one (whose
  // rows are OFFICIAL) plus the index a scan produced (whose rows are SOURCES).
  //
  // A repository present in BOTH appears ONCE and reads as `official` — it is in
  // the curated list, which is the stronger fact. The scanned row still exists in
  // the index; it simply does not become a second card.
  const officialEntries =
    'problem' in registry ? [] : registry.entries.map((entry) => ({ ...entry, origin: 'official' as const }));
  const officialKeys = new Set(
    'problem' in registry
      ? []
      : registry.entries.map((entry) => `${entry.repo}${entry.subdir ? `@${entry.subdir}` : ''}`)
  );
  const mergedEntries: NormalizedRegistryEntry[] = [
    ...officialEntries,
    // ...and the ones ONLY a scan found.
    ...scannedEntries.filter(
      (entry) => !officialKeys.has(`${entry.repo}${entry.subdir ? `@${entry.subdir}` : ''}`)
    ),
  ];
  const installed = listInstalledPlugins();
  const sources = readPluginSources();
  const now = Date.now();
  let stale = false;
  // A cached row must NOT pin the state it was cached with: the install half is
  // composed live on every read, or a plugin installed a minute ago would keep
  // reading as "not installed" until the row's cache expired.
  const withLiveState = (row: PluginMarketRow): PluginMarketRow => {
    const { installed: _cached, ...rest } = row;
    const live = installedState(rest, installed, sources);
    return live ? { ...rest, installed: live } : rest;
  };
  // PROVENANCE is a property of the ENTRY, not of the manifest answer it was read
  // with — so it is composed live on every read for the same reason the install
  // state is. A row cached thirty minutes ago carries the `originLabel` of the
  // scan that produced it, and serving that verbatim kept a renamed (or newly
  // labelled) source's OLD name on every card until the TTL ran out, because a
  // cache hit never reaches `fetchRow` and therefore never sees the new entry.
  // The entry is the current truth: it is rebuilt from `market.json` and
  // `source-index.json` on this very read.
  const withEntryProvenance = (row: PluginMarketRow, entry: NormalizedRegistryEntry): PluginMarketRow => {
    const { origin: _origin, originLabel: _originLabel, ...rest } = row;
    return {
      ...rest,
      ...(entry.origin ? { origin: entry.origin } : {}),
      ...(entry.originLabel ? { originLabel: entry.originLabel } : {}),
    };
  };
  const rows = await Promise.all(
    mergedEntries.map(async (entry) => {
      const cached = readCachedRow(entry);
      // An `auto` entry is cached like any other: its resolved method rides in
      // the row (`resolvePackage` rewrites `row.method` to a CONCRETE value), and
      // `CACHE_RULE_VERSION` — not a per-read bypass — is what invalidates a row
      // produced by an older rule. The earlier bypass made every read of a
      // scanned plugin a full GitHub re-read (up to 5 calls per card), which is
      // a far worse trade than a rule-version stamp.
      if (!deps.refresh && cached && now - cached.fetchedAt < MARKET_CACHE_TTL_MS) {
        return { ...withLiveState(withEntryProvenance(cached.row, entry)), fetchedAt: cached.fetchedAt };
      }
      const { row, logoFile, staleFallback } = await fetchRow(entry, installed, now, transport, sources);
      if (staleFallback) {
        stale = true;
        // The live install state still applies: a row served from the last good
        // cache must read as installed if the operator installed it since — and
        // its provenance must read as the entry says it is, for the same reason.
        return withLiveState(withEntryProvenance(row, entry));
      }
      if (!row.error) writeCachedRow(entry, { fetchedAt: now, row, ...(logoFile ? { logoFile } : {}) });
      return row;
    })
  );
  // SAME-ID COLLISION (ADR-0037 §12). Two repositories can declare one plugin
  // `id`, and the id is the INSTALL identity — so the second one to land would
  // silently replace the first, with its provenance rewritten. The market is the
  // only place both are visible at once, so it is where the collision is marked:
  // every row that shares its id with another row names the other repository and
  // exposes `conflict`, which the console renders as a disabled Install.
  const byId = new Map<string, PluginMarketRow[]>();
  for (const row of rows) {
    if (!row.id) continue;
    const bucket = byId.get(row.id);
    if (bucket) bucket.push(row);
    else byId.set(row.id, [row]);
  }
  for (const row of rows) {
    if (!row.id) continue;
    const peers = byId.get(row.id);
    if (!peers || peers.length < 2) continue;
    row.conflict = { id: row.id, repos: peers.map((peer) => peer.repo) };
  }
  return {
    egress: settings.egress,
    ...('source' in registry ? { registry: registry.source } : {}),
    ...('problem' in registry ? { problem: registry.problem } : {}),
    rows,
    fetchedAt: now,
    stale,
    ...(registrySync ? { registrySync } : {}),
  };
}

/** ONE row by repository (the install verb's resolver). */
export async function findMarketRow(
  repo: string,
  deps: MarketDeps & { refresh?: boolean } = {}
): Promise<PluginMarketRow | undefined> {
  const normalized = normalizeRepo(repo);
  if (!normalized) return undefined;
  const snapshot = await loadMarket(deps);
  return snapshot.rows.find((row) => row.repo === normalized);
}

/** ONE row's installable bytes, by either method — what the install verb takes.
 *
 *  `release` downloads the published zip. `code` builds one from the repository
 *  source (ADR-0037 §4a) and answers the version the built manifest declares,
 *  so the console can say what actually landed instead of what the branch held
 *  ten minutes ago. Both answers feed the SAME `installPluginBytes` pipeline.
 *
 *  `upgrade` is the difference between "install what this card describes" and
 *  "move this plugin to the repository's tip": a `code` entry pinned in the
 *  registry rebuilds its PIN for an install, but follows the default branch for
 *  an upgrade (see the `buildRef` note below). */
export async function prepareMarketPackage(
  row: PluginMarketRow,
  deps: MarketDeps & { ref?: string; upgrade?: boolean } = {}
): Promise<{ bytes: Uint8Array; version?: string } | { error: string }> {
  if (row.method === 'code') {
    // Looked up lazily so a `release`-only host never loads the build module
    // (and its `bun`/`git` assumptions) at all.
    const { buildPackageFromSource, gatewayBackendDir } = await import('./market-source.js');
    const settings = readMarketSettings();
    const defaultBranch = await resolveDefaultBranch(row, deps);
    // AN UPGRADE MOVES TO THE REPOSITORY'S TIP, not to the ref the registry
    // happens to name. A `code` entry pinned to `ref: 'v0.8.0'` describes a
    // FIXED release for browsing; an upgrade to that same pin would rebuild the
    // identical version forever. So the caller's explicit ref (the console's
    // version picker) wins, and with no ref the build follows the default
    // branch. The registry pin still decides which version the CARD describes.
    const buildRef = deps.ref ?? (deps.upgrade ? defaultBranch : row.ref);
    // The clone authenticates as the SAME scope that read the card, and leaves
    // on the SAME egress. A private source's token is the only credential any of
    // its reads has (ADR-0037 §8), and a `git` child is a process the market
    // does not otherwise reach — without this it dials anonymously and direct.
    const token = rowAuthToken(row.key, settings);
    let egressProxy: string | undefined;
    if (settings.egress === 'proxy') {
      // A refused endpoint is a refusal, not a silent direct build — unless the
      // clone runs on the test seam, where there is no proxy to resolve.
      try {
        egressProxy = marketEgressProxy(settings);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }
    const built = await buildPackageFromSource(row.repo, {
      ...(buildRef ? { ref: buildRef } : {}),
      ...(row.subdir ? { subdir: row.subdir } : {}),
      ...(token ? { token } : {}),
      ...(egressProxy ? { egressProxy } : {}),
      // A source tree with no release has no "latest release" to name — its
      // default branch IS the latest version.
      defaultBranch,
      backendDir: gatewayBackendDir(),
    });
    if ('error' in built) return { error: built.error };
    return { bytes: built.zip, version: built.version };
  }
  if (!row.package) return { error: row.packageError ?? 'this repository publishes no installable package' };
  // The SAME egress the rows were read over: an install must not leave the machine
  // on a route the operator did not choose for this feature.
  let transport: GitHubTransport;
  try {
    transport = marketTransport(readMarketSettings(), deps.fetchImpl);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  // The package lives in the SOURCE's repository, so the download authenticates
  // as that source — a private source install would otherwise 404 at the last
  // step after the card read successfully.
  const fetched = await fetchBytes(transport, row.package.url, PLUGIN_PACKAGE_MAX_BYTES, 60_000, tokenForRowKey(row.key));
  if (!fetched.ok) return { error: `package download failed: ${fetched.error}` };
  if (fetched.value.byteLength > PLUGIN_PACKAGE_MAX_BYTES) {
    return { error: `package exceeds the ${Math.round(PLUGIN_PACKAGE_MAX_BYTES / 1024 / 1024)} MiB cap` };
  }
  return { bytes: fetched.value };
}

/** The default branch a `code` build pins to. Read through the SAME transport,
 *  because a repository behind the egress proxy is behind it for the build too. */
async function resolveDefaultBranch(row: PluginMarketRow, deps: MarketDeps): Promise<string> {
  try {
    const transport = marketTransport(readMarketSettings(), deps.fetchImpl);
    const meta = await fetchJson<{ default_branch?: string }>(
      transport,
      `https://api.github.com/repos/${row.repo}`,
      REPO_META_TIMEOUT_MS,
      // A private source's repository metadata needs the same scope its card did.
      tokenForRowKey(row.key)
    );
    if (meta.ok && typeof meta.value.default_branch === 'string' && meta.value.default_branch) {
      return meta.value.default_branch;
    }
  } catch {
    // No transport / no answer: `main` is GitHub's own initial default and the
    // build's own error names the ref it tried, so a guess costs one clear
    // sentence rather than a card that cannot say anything.
  }
  return 'main';
}

/**
 * Build the index from what the configured SOURCES can see
 * (ADR-0037 §9).
 *
 * `GET /user/repos` returns REPOSITORY metadata — never file contents — so
 * "is this a plugin?" cannot be answered from the listing. Every candidate gets
 * one `plugin.json` read; that is the N+1 the caller must expect, and the reason
 * the result is an INDEX rather than something recomputed per page load.
 *
 * Failures are counted, never fatal: a repository that cannot be read (rate
 * limit, deleted, network) increments `skipped` and the run continues, because a
 * discovery that dies on one bad repository is worse than an index that reports
 * what it could see.
 */
export async function discoverFromSources(deps: MarketDeps = {}): Promise<{
  index?: SourceIndex;
  error?: string;
  /** Per-SOURCE outcome, so a partial failure is legible instead of silent. */
  perSource?: SourceScanOutcome[];
}> {
  const settings = readMarketSettings();
  if (settings.sources.length === 0) {
    return { error: 'no source is configured — add owner, owner/repo or owner/pattern* under Plugin sources' };
  }

  let transport: typeof fetch;
  try {
    transport = marketTransport(settings, deps.fetchImpl);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }

  interface Aggregate {
    id: string;
    name?: string;
    version?: string;
    description?: string | Record<string, string>;
    /** The source that FIRST found it — a repository visible to two sources is
     *  still one card, titled by whichever claimed it first. */
    via: string;
  }
  const byRepo = new Map<string, Aggregate>();
  const seen = new Set<string>();
  const perSource: SourceScanOutcome[] = [];
  let skipped = 0;

  for (const source of settings.sources) {
    // A source names its OWN token. ABSENT = anonymous, which is the whole
    // point of making the token a field of the source: a public owner needs no
    // secret. `null` is passed so the helper does NOT fall back to the market's
    // primary token — inheriting it would make the scan depend on which other
    // source happened to be configured first.
    const token = source.token ?? null;
    const [owner, pattern] = source.target.split('/');
    const repos: string[] = [];
    let sourceError: string | undefined;

    if (!pattern || /[*?]/.test(pattern)) {
      // OWNER (or owner/pattern*): list the owner's repositories, then filter.
      // A literal owner/repo needs no listing at all — it is one known name, so
      // it costs one manifest read instead of a listing plus a read.
      //
      // WHICH ENDPOINT. An OWNER can be a user or an organization, and the two
      // endpoints are NOT interchangeable:
      //
      //   GET /users/{user}/repos   lists PUBLIC repositories only — its `type`
      //                             accepts all/owner/member and has NO private
      //                             (docs: "Lists public repositories").
      //   GET /orgs/{org}/repos     lists what the token can SEE, private
      //                             included when it is scoped to them.
      //
      // So an organization MUST be listed through `/orgs`, or a fine-grained
      // token scoped to private plugin repositories silently finds nothing but
      // the public ones and reports a "clean" scan. A USER keeps `/users`, which
      // is the correct endpoint for an account and honours the same token.
      const kind = await ownerKind(owner, transport, token);
      const listing = kind === 'org' ? 'orgs' : 'users';
      for (let page = 1; page <= 20; page += 1) {
        const res = await fetchJsonWithHeaders<Array<{ full_name?: string }>>(
          transport,
          `https://api.github.com/${listing}/${owner}/repos?per_page=100&page=${page}&type=all`,
          marketAuthHeaders(token),
          REPO_META_TIMEOUT_MS
        );
        if (!res.ok) {
          if (page === 1) {
            sourceError =
              res.status === 404
                ? `'${owner}' not found, or the token cannot see it`
                : res.status === 401
                  ? 'token rejected by GitHub (401) — expired or revoked'
                  : `cannot list ${owner}: ${res.error}`;
          }
          break;
        }
        const batch = Array.isArray(res.value) ? res.value : [];
        if (batch.length === 0) break;
        for (const repo of batch) {
          const full = typeof repo.full_name === 'string' ? repo.full_name : '';
          if (full && sourceMatches(source.target, full)) repos.push(full);
        }
      }
    } else {
      repos.push(source.target);
    }

    if (sourceError) {
      perSource.push({ target: source.target, ...(source.label ? { label: source.label } : {}), authenticated: Boolean(source.token), scanned: 0, found: 0, notPlugins: 0, error: sourceError });
      continue;
    }

    let found = 0;
    let notPlugins = 0;
    let unauthorized = 0;
    let forbidden = 0;
    const forbiddenRepos: string[] = [];
    const candidates: string[] = [];
    for (const full of repos) {
      if (!full.includes('/')) { skipped += 1; continue; }
      // Already claimed by an earlier source: no second manifest read.
      if (seen.has(full)) continue;
      seen.add(full);
      candidates.push(full);
    }

    // CONCURRENCY: one manifest read per candidate is the whole cost of a sync.
    // Serially, an owner with 80 repositories took 40 s — long enough for the
    // console's request to give up while the backend was still working.
    const CONCURRENCY = 8;
    /** How many 403'd repositories are NAMED on the row. Enough to see the shape
     *  of the problem without turning a 200-repository source into a wall. */
    const FORBIDDEN_LIST_LIMIT = 8;
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        const full = candidates[index];
        if (!full) return;
        const manifest = await fetchRepoFile(
          { repo: full, method: 'release' },
          'plugin.json',
          transport,
          undefined,
          undefined,
          token
        );
        if (!manifest.ok) {
          // THREE different answers, and collapsing them lies:
          //
          //   404 — readable, simply not a plugin (no manifest at the root).
          //   401 — the token itself was rejected (expired / revoked).
          //   403 — the repository is VISIBLE in the listing but the token may not
          //         read its contents. A fine-grained PAT can see a repository's
          //         name while `Contents` sits at No access, so this is a
          //         PERMISSION answer; counting it as "not a plugin" told the
          //         operator a plugin repository had no manifest.
          //   else — rate limit / network / server: genuinely skipped.
          if (manifest.status === 404) notPlugins += 1;
          else if (manifest.status === 401) {
            // The source's credential is unusable for EVERY repository here; keep
            // the manifest-read count honest and let the run continue so the other
            // rows still answer.
            unauthorized += 1;
          } else if (manifest.status === 403) {
            forbidden += 1;
            if (forbiddenRepos.length < FORBIDDEN_LIST_LIMIT) forbiddenRepos.push(full);
          } else skipped += 1;
          continue;
        }
        try {
          const parsed = JSON.parse(new TextDecoder().decode(manifest.value)) as PluginManifest;
          validatePluginManifest(parsed, 'plugin.json');
          found += 1;
          if (!byRepo.has(full)) {
            byRepo.set(full, {
              id: parsed.id,
              ...(parsed.name ? { name: parsed.name } : {}),
              ...(parsed.version ? { version: parsed.version } : {}),
              ...(parsed.description ? { description: parsed.description } : {}),
              via: source.label ?? source.target,
            });
          }
        } catch {
          // A BROKEN manifest is not a plugin anyone can install.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, () => worker()));
    // An unusable credential is a SOURCE-level fact, not a per-repository one:
    // when every read was rejected with 401 the row must say so once, not count
    // repositories that were never readable.
    const credentialRejected = unauthorized > 0 && unauthorized === candidates.length;
    perSource.push({
      target: source.target,
      ...(source.label ? { label: source.label } : {}),
      authenticated: Boolean(source.token),
      scanned: candidates.length,
      found,
      notPlugins,
      ...(forbidden > 0 ? { forbidden } : {}),
      ...(credentialRejected
        ? { error: 'GitHub rejected this source\u2019s token (401) on every read \u2014 it may be expired or revoked' }
        : {}),
      ...(forbiddenRepos.length > 0 ? { forbiddenRepos } : {}),
    });
  }

  // EVERY source failing is a refusal, not an empty index: zero rows would read
  // as "you have no plugins" when the truth is "we could not ask".
  if (perSource.length > 0 && perSource.every((row) => row.error)) {
    return {
      error: `no source could be read — ${perSource.map((row) => `${row.label ?? row.target}: ${row.error}`).join('; ')}`,
      perSource,
    };
  }

  const entries: SourceIndexEntry[] = [...byRepo.entries()].map(([repo, agg]) => ({
    repo,
    id: agg.id,
    ok: true,
    via: agg.via,
    ...(agg.name ? { name: agg.name } : {}),
    ...(agg.version ? { version: agg.version } : {}),
    ...(agg.description ? { description: agg.description } : {}),
  }));

  const scanned = perSource.reduce((sum, row) => sum + row.scanned, 0);
  return {
    index: writeSourceIndex({
      source: settings.sources.some((row) => row.token) ? 'file' : 'env',
      sourceCount: settings.sources.length,
      scanned,
      skipped,
      notPlugins: perSource.reduce((sum, row) => sum + row.notPlugins, 0),
      ...(() => {
        // A 403 is kept OUT of `notPlugins`: those repositories were never read,
        // so the console must not claim they have no manifest.
        const forbidden = perSource.reduce((sum, row) => sum + (row.forbidden ?? 0), 0);
        return forbidden > 0 ? { forbidden } : {};
      })(),
      // The per-source outcome rides WITH the index: a row's reachability is
      // read from the scan that produced the list, so the console needs no
      // second, differently-scoped probe to answer "can this row read?".
      sources: perSource,
      entries,
    }),
    perSource,
  };
}


/** The market cache directory (tests point OCR_HOME at a sandbox). */
export function marketCacheDir(): string {
  return cacheDir();
}
