/**
 * Isolated test runner — the trustworthy `bun test` entry point.
 *
 * WHY THIS EXISTS: running `bun test backend/tests` from the repo root in ONE
 * process produces ~26 phantom failures. Two independent causes:
 *   1. config leakage — without OCR_HOME every child resolves the operator's
 *      real ~/.omnicell-router environment (its config.yaml carries the
 *      webAuth login gate), so /api/admin console endpoints 401 in
 *      trace/variants/... and test writes land on real data.
 *   2. describe-cascade — one process means one shared module registry; the
 *      chdir-based sandboxes some suites install leak into later files.
 * Running each file as its own process against a sandbox OCR_HOME holding one
 * placeholder environment (a minimal config.yaml: port/host/apiKeys/models)
 * fixes both — this is how the suite is verified to reach 0 fail.
 *
 * Files run CONCURRENTLY (a bounded pool, default 8 workers): every file gets
 * its own pristine per-file sandbox directory, so concurrent runs share
 * nothing but the OS. Real listeners inside tests bind port 0; the fixed
 * `port: 3000` hits are config values, never binds — concurrency is safe.
 * Override the pool size with OCR_TEST_JOBS (1 = fully serial).
 *
 * Usage: bun scripts/test-isolated.ts [substring-filter ...]
 * A file runs only when its path contains one of the filter substrings
 * (no filters = every file). Exit code 0 iff every run had 0 failures.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Subprocess } from 'bun';

/** Per-file wall clock. A hang guard, not a performance budget — generous by design. */
const FILE_TIMEOUT_MS = 120_000;

/**
 * Worker-pool width. Cold start (~0.7s of I/O wait per child) dominates most
 * files, so a width beyond CPU count still pays off; beyond ~12 the spawn
 * storm costs more than it saves on Windows.
 */
const JOBS = Math.max(
  1,
  Math.min(16, Number(process.env.OCR_TEST_JOBS ?? Math.min(8, Math.max(2, os.cpus().length))) || 8),
);

const repoRoot = path.resolve(import.meta.dir, '..');
const testsDir = path.join(repoRoot, 'backend', 'tests');

const SKIP_DIRS = new Set(['helpers', 'fixtures', 'node_modules']);

function collectTestFiles(dir: string, relBase = ''): { abs: string; rel: string }[] {
  const out: { abs: string; rel: string }[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const subRel = relBase ? `${relBase}/${entry.name}` : entry.name;
      out.push(...collectTestFiles(path.join(dir, entry.name), subRel));
    } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      out.push({ abs: path.join(dir, entry.name), rel });
    }
  }
  return out;
}

// Plugin trees ship their own suites beside the package (`plugins/<id>/tests/`)
// — the same isolation contract, one scan (ADR-0049 §5: a package is verified
// with its own files, not by the core reaching into it).
const pluginTestFiles = (() => {
  const out: { abs: string; rel: string }[] = [];
  const pluginsDir = path.join(repoRoot, 'plugins');
  if (!fs.existsSync(pluginsDir)) return out;
  for (const id of fs.readdirSync(pluginsDir)) {
    const pkg = path.join(pluginsDir, id);
    if (fs.existsSync(path.join(pkg, 'tests'))) {
      out.push(...collectTestFiles(path.join(pkg, 'tests'), `plugins/${id}/tests`));
    }
    // Top-level package suites (e.g. magnitude.test.ts, releases.test.ts) —
    // a package keeps its release-table spellings beside its entry module.
    for (const name of fs.statSync(pkg, { throwIfNoEntry: false })?.isDirectory() ? fs.readdirSync(pkg) : []) {
      if (!name.endsWith('.test.ts')) continue;
      out.push({ abs: path.join(pkg, name), rel: `plugins/${id}/${name}` });
    }
  }
  return out;
})();

const filters = process.argv.slice(2).map((s) => s.replace(/\\/g, '/'));
const files = [...collectTestFiles(testsDir), ...pluginTestFiles]
  .filter((f) => filters.length === 0 || filters.some((s) => f.rel.includes(s)))
  .sort((a, b) => a.rel.localeCompare(b.rel));

if (files.length === 0) {
  console.error(`No test files match: ${filters.join(' ') || '(all)'}`);
  process.exit(2);
}

// Sandbox OCR_HOME for every child, holding a placeholder env config so the
// operator's real ~/.omnicell-router (api keys, per-key policies, webAuth) can
// never leak into a run — and never be written by one. Config resolution is
// env-relative (<home>/envs/<env>/config.yaml), so the child's cwd is
// irrelevant: OCR_HOME + OCR_ENV are the only levers that matter.
// TRIPWIRE: the placeholder book-set is deliberately NOT named `default`.
// `default` is the bootstrap tier, exempt from the resolution fail-fast
// (assertEnvResolvable in backend/src/config/env.ts): if OCR_HOME sandboxing
// ever leaked, OCR_ENV=default would silently resolve to the operator's REAL
// default env and write into it. Naming the sandbox env `itest` — a name that
// exists in no real home — turns any such leak into an immediate boot error.
const SANDBOX_ENV = 'itest';
/** Directory-name prefix of every runner-owned sandbox — the ONLY thing the
 *  failure-retention sweep below is allowed to touch. */
const SANDBOX_PREFIX = 'ocr-test-iso-';
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), SANDBOX_PREFIX));

/** How many FAILED-run sandboxes to keep, this run's included. A kept sandbox
 *  is the only record of what a red file printed, so the newest few survive —
 *  but an uncapped policy leaves one full OCR home per red run in the OS temp
 *  root forever (this repo had accumulated hundreds). Pruning is scoped to
 *  paths that are both inside os.tmpdir() and named with SANDBOX_PREFIX. */
const KEEP_FAILED_SANDBOXES = 5;

function pruneOldSandboxes(current: string): void {
  const root = os.tmpdir();
  let siblings: { dir: string; mtime: number }[];
  try {
    siblings = fs
      .readdirSync(root)
      .filter((name) => name.startsWith(SANDBOX_PREFIX))
      .flatMap((name) => {
        const dir = path.join(root, name);
        if (dir === current) return [];
        try {
          return [{ dir, mtime: fs.statSync(dir).mtimeMs }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    return;
  }
  for (const stale of siblings.slice(KEEP_FAILED_SANDBOXES - 1)) {
    try {
      fs.rmSync(stale.dir, { recursive: true, force: true });
    } catch {
      /* best effort — a locked sandbox is still better than an aborted prune */
    }
  }
}

/**
 * One PRISTINE sandbox per test file.
 *
 * A single shared sandbox looked isolated because each file runs in its own
 * process — it is not: files still share <home>/credentials*.json,
 * providers.json, catalog/, breaker state and XDG dirs on DISK. A suite that
 * leaves a credential behind makes a later suite treat that provider as
 * connected and hit the network for real (auto-pull / source sync), which is
 * a silent multi-minute stall in the middle of the run. Re-seeding the few
 * tiny files per file is cheap and removes the whole contamination class.
 * This stays true under concurrency: each worker gets its own `file-<name>`
 * tree, so parallel runs never touch the same path either.
 */
function sandboxEnvFor(tag: string): Record<string, string | undefined> {
  const dir = path.join(sandbox, `file-${tag}`);
  const ocrHome = path.join(dir, 'home');
  const sandboxEnvDir = path.join(ocrHome, 'envs', SANDBOX_ENV);
  fs.mkdirSync(sandboxEnvDir, { recursive: true });
  fs.writeFileSync(
    path.join(sandboxEnvDir, 'config.yaml'),
    'port: 3000\nhost: 127.0.0.1\napiKeys: []\nmodels: []\n'
  );
  fs.writeFileSync(
    path.join(sandboxEnvDir, 'env.json'),
    JSON.stringify({ name: SANDBOX_ENV, type: 'regular', createdAt: new Date().toISOString(), schemaVersion: 1 })
  );
  // opencode paths are sandboxed too: user-config.ts (auth.json/opencode.jsonc)
  // and credentials/paths.ts (auth.json, opencode.db, installed.version)
  // resolve from XDG_CONFIG_HOME / XDG_DATA_HOME, falling back to os.homedir().
  // Without these a test reads — and worse, can WRITE — the OPERATOR's real
  // opencode files. A test that starts failing here was accidentally consuming
  // operator state: that is a bug; fix it with injection/fixtures (per-file
  // XDG overrides still work — this is only the default).
  const xdgConfig = path.join(dir, 'xdg-config');
  const xdgData = path.join(dir, 'xdg-data');
  // The catalog's per-source disk cache is XDG_CACHE_HOME-relative
  // (opencode/catalog/cache.ts), NOT OCR_HOME-relative — production keeps one
  // cache across envs by design. Unpinned, every suite that boots the repository
  // shares the OPERATOR's `~/.cache/omnicell-router/catalog/*.json`: a loopback
  // mock source then reads whichever payload was cached last instead of its own
  // fixture, and a suite writes test payloads into the live cache.
  const xdgCache = path.join(dir, 'xdg-cache');
  fs.mkdirSync(xdgConfig, { recursive: true });
  fs.mkdirSync(xdgData, { recursive: true });
  fs.mkdirSync(xdgCache, { recursive: true });
  // OpenClaw resolves its config/state from the vendor's own env vars (the host adapter and the
  // takeover client share `cli/paths.ts`), so both are pinned into the per-file sandbox — a test
  // must never read or rewrite the operator's `~/.openclaw`.
  const openclawState = path.join(dir, 'openclaw');
  fs.mkdirSync(openclawState, { recursive: true });
  // The MITM CA is machine-wide by default (ingress-proxy/ca.ts defaultCaDir),
  // so it would otherwise be minted into the OPERATOR's data root and leak into
  // every run. OCR_CA_DIR pins the default into this file's sandbox.
  const caDir = path.join(dir, 'ingress-proxy');
  fs.mkdirSync(caDir, { recursive: true });
  // OCR_CA_DIR covers resolveCaDir(), but suites that assert on the machine-wide
  // root itself (data-dir migration, legacy-CA adoption) call
  // getSharedDataRootDir() and rmSync its children — paths where OCR_CA_DIR is
  // not consulted. Pin that root too, or such a suite deletes the operator's
  // live CA and the next boot mints a new one (a stale trust anchor).
  const sharedRoot = path.join(dir, 'shared');
  fs.mkdirSync(sharedRoot, { recursive: true });
  // Temp is the one machine-wide knob every suite was still leaking through:
  // tests — and two production helpers (`kimi-web` staging, `pack` outdir) —
  // mint `ocr-*` dirs with mkdtempSync under os.tmpdir(), and essentially none
  // of them removes one. Pinned here, that debris lands inside this file's
  // sandbox, so the runner's existing teardown (delete on green, keep on red)
  // IS the cleanup. Node resolves os.tmpdir() from TEMP/TMP on Windows and
  // TMPDIR elsewhere, so all three are set.
  const tmpDir = path.join(dir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  // The app-owned plugin tier is staged only when `OCR_BUNDLED_PLUGIN_SRC`
  // names a directory (ADR-0029 / ADR-0032: no release ships packages, so there
  // is no default source). Pinned to a path that does not exist anyway: a test
  // that has just set this var must not leak artifacts into the next one, and a
  // future default can never make the suite pass or fail by machine.
  const bundledSrc = path.join(dir, 'plugin-artifacts');
  const env: Record<string, string | undefined> = {
    ...process.env,
    OCR_HOME: ocrHome,
    OCR_ENV: SANDBOX_ENV,
    OCR_CA_DIR: caDir,
    OCR_SHARED_DATA_ROOT: sharedRoot,
    OCR_BUNDLED_PLUGIN_SRC: bundledSrc,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    OPENCLAW_STATE_DIR: openclawState,
    OPENCLAW_CONFIG_PATH: path.join(openclawState, 'openclaw.json'),
    TMP: tmpDir,
    TEMP: tmpDir,
    TMPDIR: tmpDir,
  };
  // opencode v2 service discovery (connector/OpencodeV2Store) must be inert in
  // the sandbox: DELIBERATELY UNSET (not ''), or a test hitting the connector
  // would talk to the operator's live opencode service.
  delete env.OPENCODE_SERVER_URL;
  delete env.OPENCODE_SERVER_PASSWORD;
  return env;
}

interface FileResult {
  name: string;
  pass: number;
  fail: number;
  exitCode: number | null;
  timedOut: boolean;
  spawnError?: string;
  readError?: string;
  failureBlock: string;
  ms: number;
}

/**
 * Run one file in its own bun process against its own sandbox.
 *
 * Output goes to a FILE, never a pipe. A piped child that prints more than the
 * OS buffer holds blocks on write while the parent blocks on wait — a silent
 * deadlock that looked like "the suite hung". File redirection has no limit.
 * The timeout is enforced by killing the child (Bun.spawn has no built-in
 * deadline); a killed child reports exitCode null, which the classifier below
 * surfaces as TIMEOUT.
 */
async function runFile(entry: { abs: string; rel: string }): Promise<FileResult> {
  const name = entry.rel.replace(/\.test\.ts$/, '');
  const safeTag = name.replace(/\//g, '__');
  const started = Date.now();
  const result: FileResult = {
    name,
    pass: 0,
    fail: 0,
    exitCode: null,
    timedOut: false,
    failureBlock: '',
    ms: 0,
  };
  let out = '';
  try {
    const childEnv = sandboxEnvFor(safeTag);
    const logFile = path.join(sandbox, `run-${safeTag}.log`);
    const fd = fs.openSync(logFile, 'w');
    let child: Subprocess;
    try {
      // The per-FILE kill below is the real budget. `--timeout` only lifts Bun's 5 s PER-TEST
      // default, which a server boot cannot reliably meet while eight files share the CPU — one
      // slow boot then reports as a permanent failure in a file that is otherwise green. The
      // assertion is about the answer, never about startup latency.
      child = Bun.spawn(['bun', 'test', '--no-env-file', '--timeout', '20000', entry.abs], {
        cwd: sandbox,
        env: childEnv,
        stdout: fd,
        stderr: fd,
      });
    } finally {
      fs.closeSync(fd);
    }
    const killer = setTimeout(() => {
      result.timedOut = true;
      child.kill();
    }, FILE_TIMEOUT_MS);
    try {
      await child.exited;
    } finally {
      clearTimeout(killer);
    }
    result.exitCode = child.exitCode;
    try {
      out = fs.readFileSync(logFile, 'utf8');
    } catch (err) {
      result.readError = err instanceof Error ? err.message : String(err);
    }
    result.pass = Number(out.match(/\b(\d+) pass\b/)?.[1] ?? 0);
    result.fail = Number(out.match(/\b(\d+) fail\b/)?.[1] ?? 0);
    result.failureBlock = out
      .split('\n')
      .filter((l) => /\(fail\)|error:|AssertionError|Expected|Received|TypeError/.test(l))
      .slice(0, 40)
      .join('\n');
  } catch (err) {
    result.spawnError = err instanceof Error ? err.message : String(err);
  }
  result.ms = Date.now() - started;
  return result;
}

let totalPass = 0;
let totalFail = 0;
const failedFiles: string[] = [];

try {
  const results: FileResult[] = new Array(files.length);
  let next = 0;
  // Bounded worker pool: each worker pulls the next file until the list is
  // drained. Results land in sorted order regardless of completion order.
  await Promise.all(
    Array.from({ length: Math.min(JOBS, files.length) }, async () => {
      // Claim the index BEFORE awaiting: `next++` must happen synchronously,
      // or two workers awaiting on the same tick both pick up the same file
      // (observed: admin-logs-clear ran twice in one sandbox, EBUSY/ENOENT).
      while (next < files.length) {
        const i = next++;
        results[i] = await runFile(files[i]);
      }
    }),
  );

  for (const r of results) {
    totalPass += r.pass;
    totalFail += r.fail;
    const secs = (r.ms / 1000).toFixed(1).padStart(5);
    if (r.readError) {
      failedFiles.push(r.name);
      console.log(`✗ ${r.name.padEnd(42)} INFRA FAIL  (unreadable run log: ${r.readError})`);
    } else if (r.spawnError && !r.timedOut) {
      failedFiles.push(r.name);
      console.log(`✗ ${r.name.padEnd(42)} INFRA FAIL  (${r.spawnError})`);
    } else if (r.timedOut || r.fail > 0 || r.exitCode !== 0) {
      failedFiles.push(r.name);
      console.log(
        `✗ ${r.name.padEnd(42)} ${r.pass} pass  ${r.fail} FAIL  (${r.timedOut ? `TIMEOUT ${FILE_TIMEOUT_MS / 1000}s` : `exit ${r.exitCode}`})  ${secs}s`,
      );
      if (r.failureBlock) console.log(r.failureBlock + '\n');
    } else {
      console.log(`✓ ${r.name.padEnd(42)} ${String(r.pass).padStart(4)} pass  ${secs}s`);
    }
  }
} finally {
  // Keep the sandbox on a failure: the run logs are the only record of what
  // that file actually printed. A green run is disposable.
  if (failedFiles.length === 0) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  } else {
    pruneOldSandboxes(sandbox);
  }
}

console.log('----');
console.log(`TOTAL: ${totalPass} pass, ${totalFail} fail across ${files.length} files (${JOBS} workers)`);
if (failedFiles.length > 0) {
  console.log(`FAILED FILES: ${failedFiles.join(', ')}`);
  console.log(`RUN LOGS KEPT: ${sandbox}`);
  process.exit(1);
}
