import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Result of a one-shot command run: exit status plus captured output. */
export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /**
   * Exit status; `null` when the process never started (spawn error) or was
   * killed on our deadline. OPTIONAL so a hand-written `CommandRunner` (the CA
   * trust probes' test doubles) keeps compiling.
   */
  code?: number | null;
  /**
   * The command itself does not exist on this machine (POSIX `ENOENT`, or the
   * Windows shell's "not recognized" answer). Deliberately distinct from "it
   * ran and failed": only this one may be reported to an operator as NOT
   * INSTALLED — a broken install, a timeout or a non-zero exit must never
   * masquerade as an absent client.
   */
  notFound?: boolean;
}

/** Options for one {@link runCommand} call. */
export interface RunCommandOptions {
  /**
   * Directories prepended to the child's `PATH` for THIS run. The client
   * version probes pass {@link probePathDirs}: a gateway launched by the
   * desktop shell or a daemon inherits a minimal GUI PATH, and without these
   * the probe reports an installed CLI as `missing`.
   */
  pathDirs?: readonly string[];
}

/** Spellings of "there is no such command", in the shells we spawn through.
 *  Best-effort only: cmd.exe writes its message in the console OEM codepage, so
 *  on a non-UTF-8 Windows it arrives here as mojibake and can never match. The
 *  authoritative signal is {@link commandResolves}. */
const COMMAND_NOT_FOUND_RE =
  /not recognized as an internal or external command|不是内部或外部命令|command not found|No such file or directory/i;

const isWin = process.platform === 'win32';

function isRunnableFile(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    // Windows has no execute bit — a readable file with a runnable extension is
    // runnable; elsewhere the x bit is the answer.
    return isWin ? true : (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * The environment for an OS-level probe — PowerShell reading the registry or
 * the route table, `route`, `ip`: only what the OS runtime itself needs, never
 * provider tokens or other gateway secrets from `process.env`. The one
 * definition, for every such invocation.
 */
export function osCommandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // The user-session bus variables are how `systemctl --user` (deep cleanup)
  // reaches the user manager; without them the command fails to connect even
  // in a normal desktop session.
  for (const name of [
    'PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'PATHEXT',
    'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  ]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

/**
 * Would the shell resolve this command name? Locale-independent on purpose (see
 * {@link COMMAND_NOT_FOUND_RE}) and consulted ONLY after a run has already
 * failed, so it can never turn a working command into a "missing" one.
 */
export function commandResolves(cmd: string, extraDirs?: readonly string[]): boolean {
  if (!cmd) return false;
  const extensions = isWin
    ? ['', ...(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)]
    : [''];
  // A name carrying a separator is a path, not a PATH lookup.
  if (cmd.includes('/') || cmd.includes('\\')) {
    return extensions.some((ext) => isRunnableFile(cmd + ext));
  }
  // cmd.exe also resolves the CURRENT directory before PATH.
  const dirs = [
    process.cwd(),
    ...(extraDirs ?? []),
    ...(process.env.PATH ?? '').split(isWin ? ';' : ':').filter(Boolean),
  ];
  for (const dir of dirs) {
    for (const ext of extensions) {
      if (isRunnableFile(path.join(dir, cmd + ext))) return true;
    }
  }
  return false;
}

/** Numeric-aware compare for node-version-manager directory names (`v22.11.0`). */
function compareDirVersions(a: string, b: string): number {
  const va = a.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const vb = b.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (va[i] ?? 0) - (vb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The newest version directory's bin of one node version manager layout
 * (nvm: `<root>/<vX.Y.Z>/bin`; fnm: `<root>/<vX.Y.Z>/installation/bin`), or
 * undefined when the manager is not installed there.
 */
function newestNodeVersionBin(root: string, binSuffix: string[]): string | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const versions = entries
    .filter((e) => e.isDirectory() && /^v?\d+(\.\d+)*$/.test(e.name))
    .map((e) => e.name)
    .sort(compareDirVersions);
  const newest = versions[versions.length - 1];
  if (!newest) return undefined;
  const bin = path.join(root, newest, ...binSuffix);
  return fs.existsSync(bin) ? bin : undefined;
}

/**
 * Well-known CLI install directories POSIX version probes search IN ADDITION
 * to the inherited `PATH`. A gateway started by the desktop app (a Tauri
 * sidecar) or a daemon inherits the GUI session's PATH — on macOS
 * `/usr/bin:/bin:/usr/sbin:/sbin` — which misses every user-space install
 * location (`~/.local/bin`, Homebrew, bun, npm prefixes, node version
 * managers), so every `versionCmd` probe would answer `missing` for clients
 * the operator HAS installed — the false "not installed" verdict ADR-0047 §1
 * forbids. Windows needs none of this: a GUI process there inherits the
 * user's PATH from the registry, so the answer is empty. Only EXISTING
 * directories are returned, so an extra dir can never shadow a resolution
 * that already worked; user dirs come first (a newer local install wins over
 * a stale system copy).
 */
export function probePathDirs(home = os.homedir()): string[] {
  if (process.platform === 'win32') return [];
  const candidates = [
    path.join(home, '.local', 'bin'),
    path.join(home, 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.deno', 'bin'),
    path.join(home, '.local', 'share', 'pnpm'),
    path.join(home, 'Library', 'pnpm'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/home/linuxbrew/.linuxbrew/bin',
    newestNodeVersionBin(process.env.NVM_DIR?.trim() || path.join(home, '.nvm', 'versions', 'node'), ['bin']),
    newestNodeVersionBin(
      process.env.FNM_DIR?.trim() || path.join(home, '.local', 'share', 'fnm', 'node-versions'),
      ['installation', 'bin']
    ),
  ];
  const seen = new Set<string>();
  for (const dir of candidates) {
    if (dir && !seen.has(dir)) seen.add(dir);
  }
  return [...seen].filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
}

/**
 * Quote ONE argv element for a cmd.exe command line.
 *
 * Single source for both Windows spawn paths (`runCommand` for CLI shims, the
 * Cursor launcher passthrough) so they cannot drift: an arg carrying spaces or
 * cmd metacharacters gets wrapped in double quotes and an inner quote is
 * doubled. `%` inside double quotes is still cmd-expanded — paths containing
 * `%` are out of scope for both callers.
 */
export function quoteWindowsArg(arg: string): string {
  return /[\s"%^&|<>()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

/** Array form of {@link quoteWindowsArg}. */
export function quoteWindowsArgs(args: string[]): string[] {
  return args.map(quoteWindowsArg);
}

/**
 * Asynchronous one-shot command runner with a HARD deadline; never throws.
 *
 * Windows: CLI commands may be npm `.cmd` shims, so the spawn goes through
 * cmd.exe and args are pre-quoted by {@link quoteWindowsArgs}. Other platforms
 * spawn directly with an argv array.
 *
 * The deadline is OURS, not `spawn`'s: a child's `timeout` only signals the
 * process it started (cmd.exe on Windows), while the real command — a shim, a
 * grandchild — keeps the stdio pipes open, so `close` NEVER fires. A promise
 * that settles only on `close` therefore hangs its caller forever. That is
 * exactly how a Client Hub takeover came back with no response at all: the
 * IDE-running probe (`tasklist`) wedged on one machine, the kill hit cmd.exe,
 * and the adapter's request never answered. So: kill the TREE and settle on
 * the deadline regardless of `close`. The child also gets no stdin — a shim
 * that prompts for input would otherwise wait on a pipe nobody writes.
 *
 * Lives in `utils/` (not a client adapter) because the CA-trust probe in
 * `ingress-proxy/ca-trust.ts` shells out to platform trust tools too; a second
 * runner there would be a drift twin. The packaged JetBrains plugin keeps a
 * local copy of this contract (`plugins/jetbrains-gateway/exec.ts`) because a
 * plugin bundle must not import backend runtime modules.
 */
export async function runCommand(
  cmd: string,
  args: string[],
  timeoutMs = 5000,
  opts?: RunCommandOptions
): Promise<CommandResult> {
  const finalArgs = isWin ? quoteWindowsArgs(args) : args;
  // The command element needs the same quoting on the cmd.exe line: with
  // `shell: true` Node wraps the whole line in ONE outer quote pair and never
  // quotes the file itself, so an absolute path with a space (`C:\Users\First
  // Last\...`) resolved as `C:\Users\First` and exited 9009. Bare names are
  // left verbatim by {@link quoteWindowsArg}; existing runs are unchanged.
  const finalCmd = isWin ? quoteWindowsArg(cmd) : cmd;
  // `new Promise` (not `Promise.withResolvers`): the backend tsconfig targets a
  // pre-ES2024 lib, and this file is the base every probe imports.
  return await new Promise<CommandResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let code: number | null = null;
    let spawnEnoent = false;
    // POSIX: a new process group, so the deadline can kill the whole tree (a
    // shim spawns children that keep the pipes open). Windows has no group
    // kill — `taskkill /T` below.
    const extraDirs = opts?.pathDirs?.filter(Boolean) ?? [];
    // The probe PATH is prepended to the inherited one — the same order
    // `commandResolves` below walks when it decides "no such command".
    const probePath = extraDirs.length ? [...extraDirs, process.env.PATH ?? ''].join(path.delimiter) : undefined;
    const proc = spawn(finalCmd, finalArgs, {
      windowsHide: true,
      shell: isWin,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(isWin ? {} : { detached: true }),
      ...(probePath ? { env: { ...process.env, PATH: probePath } } : {}),
    });
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // "There is no such command" — decided ONLY for a run that already
      // failed, from three independent signals: a spawn-level ENOENT, the
      // shell's own wording (when it survives the codepage), or our own
      // PATH/PATHEXT resolution. A deadline kill leaves `code` null and the
      // command resolvable, so a hung client is never reported as missing.
      const notFound =
        !ok && (spawnEnoent || code === 9009 || COMMAND_NOT_FOUND_RE.test(stderr) || !commandResolves(cmd, extraDirs));
      resolve({ ok, stdout, stderr, code, notFound });
    };
    const timer = setTimeout(() => {
      stderr += `${stderr ? '\n' : ''}${cmd}: timed out after ${timeoutMs}ms`;
      if (proc.pid) {
        if (isWin) {
          spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          try {
            process.kill(-proc.pid, 'SIGKILL');
          } catch {
            proc.kill('SIGKILL');
          }
        }
      }
      // The timeout IS the contract: settle here instead of waiting for a
      // `close` the surviving grandchild may never let happen.
      finish(false);
    }, timeoutMs);
    proc.stdout?.on('data', (c: Buffer) => (stdout += String(c)));
    proc.stderr?.on('data', (c: Buffer) => (stderr += String(c)));
    proc.on('error', (err) => {
      stderr += `${stderr ? '\n' : ''}${String(err)}`;
      // Only a spawn-level ENOENT means "no such command"; every other spawn
      // error (EACCES, EMFILE…) is a failure of a command that DOES exist.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') spawnEnoent = true;
      finish(false);
    });
    proc.on('close', (c) => {
      code = typeof c === 'number' ? c : null;
      finish(code === 0);
    });
  });
}
