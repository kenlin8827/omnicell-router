import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { watch } from 'node:fs';
import { resolve } from 'node:path';
import net from 'node:net';
import { DEFAULT_DEV_CONSOLE_PORT, DEFAULT_DEV_PORT } from '../backend/src/config/defaults.js';

// ONE resolved port for the whole dev stack — the backend child and the Vite
// proxy both receive it, so they can never target different ports. `PORT`
// passed by the caller wins; the fallback is DEFAULT_DEV_PORT (4000 is the
// installed gateway's port, so the dev stack must not squat it).
const devPort = Number(process.env.PORT?.trim() || DEFAULT_DEV_PORT);

// The console port is NOT env-tunable: frontend/vite.config.ts binds
// DEFAULT_DEV_CONSOLE_PORT under `strictPort`, so a second stack cannot
// drift to 5174. A probe asking for any other number would therefore answer
// the wrong question, so both sides read the same constant.
const consolePort = DEFAULT_DEV_CONSOLE_PORT;
const consoleUrl = `http://localhost:${consolePort}/admin/`;

/**
 * Whether `port` is free for BOTH children — every local address must bind.
 *
 * Asking one address is not enough on Windows: a listener on 127.0.0.1 leaves
 * `0.0.0.0`/`::` bindable and a listener on `::` leaves 127.0.0.1 bindable, so a
 * single probe reports "free" for a port that is very much taken (that gap is
 * how a second stack used to land on 5174). Requiring all three costs a rare
 * over-refusal — an unrelated IPv6-loopback listener blocks a port the gateway
 * would not have used — and buys a verdict that never lies about a taken port.
 *
 * The probe is not a lock: every port is released again before its child
 * spawns, and the child's own bind is what reports a race (Vite under
 * `strictPort`, the gateway as EADDRINUSE).
 */
const BIND_ADDRESSES = ['127.0.0.1', '0.0.0.0', '::'] as const;

function portIsFree(port: number): Promise<boolean> {
  const canBind = (address: string): Promise<boolean> =>
    new Promise((done) => {
      const probe = net.createServer();
      probe.once('error', () => {
        try { probe.close(); } catch {}
        done(false);
      });
      probe.once('listening', () => probe.close(() => done(true)));
      probe.listen(port, address);
    });
  return Promise.all(BIND_ADDRESSES.map(canBind)).then((verdicts) => verdicts.every(Boolean));
}

function refusePort(label: string, port: number, hint: string): never {
  console.error(
    `\n✖ ${label} port ${port} is already in use — refusing to start the dev stack.\n` +
      `  A previous dev session (or another program) still owns it.\n` +
      `  ${hint}\n`
  );
  process.exit(1);
}

/**
 * Kill the whole child tree. `shell: true` wraps each child in cmd.exe and
 * `bun --watch` adds a grandchild of its own, so signalling the direct child
 * leaves the actual listener orphaned — that is how a closed dev session keeps
 * squatting its port. Windows needs taskkill /T to walk the tree; elsewhere
 * SIGINT on the process group is enough.
 */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
    return;
  }
  try { child.kill('SIGINT'); } catch {}
}

/** Children of the RUNNING stack. One of them dying ends the stack, so this is
 *  also the reap list — a launcher that outlives its children is how a closed
 *  session keeps squatting both ports. */
const stackChildren = new Set<ChildProcess>();
let shuttingDown = false;

/**
 * Tear the whole stack down. `reason` marks a FAILURE (one child died and the
 * surviving half would otherwise serve a console whose API is gone); absent
 * means the operator asked for it.
 */
function shutdown(reason?: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(
    reason
      ? `\n🛑 ${reason} — shutting down OCR development services...`
      : '\n🛑 Shutting down OCR development services...'
  );
  for (const child of stackChildren) killTree(child);
  process.exit(reason ? 1 : 0);
}

async function main(): Promise<void> {
  // Both ports are checked BEFORE either child spawns. Vite refuses to wander
  // under `strictPort`, so a leftover console listener would otherwise leave a
  // half-started stack (backend owning its port, frontend dead), and a backend
  // EADDRINUSE leaves Vite serving a console whose API calls all fail — the
  // exact confusion this script exists to prevent.
  if (!(await portIsFree(devPort))) {
    refusePort(
      'Gateway',
      devPort,
      `Windows: netstat -ano | findstr :${devPort}   then   taskkill /F /PID <pid>\n` +
        `  Or pick another port: PORT=4800 bun run dev`
    );
  }
  if (!(await portIsFree(consolePort))) {
    refusePort(
      'Console',
      consolePort,
      `Windows: netstat -ano | findstr :${consolePort}   then   taskkill /F /PID <pid>\n` +
        `  The console port is fixed (frontend/vite.config.ts strictPort); shut the other Vite down.`
    );
  }

  console.log(`🚀 Starting OmniCellRouter (OCR) Full-Stack Development Services...`);
  console.log(`   ├─ Backend API:  http://127.0.0.1:${devPort}`);
  console.log(`   └─ Frontend App: ${consoleUrl}\n`);

  // The dev command is the ONE entry point that loads the untracked source tree
  // on its own (ADR-0017 §6): `plugins/` is where a plugin is edited, and `bun run
  // dev` is where that happens. Everything else — `bun run start`, the desktop
  // sidecar, a packaged install — keeps the source tier opt-in, so an installed
  // gateway never lists plugins nobody installed. Opt out here with an empty
  // `OCR_PLUGIN_SRC_DIR=`, or point it at another tree. To load only SOME of the
  // tree, copy `plugins/source-load.example.json` → `plugins/source-load.json`
  // and set `only` / `exclude`. The default is ABSOLUTE: the loader resolves a
  // relative value against the backend child's cwd, which would make the source
  // tier depend on where `bun run dev` was launched from.
  const backendEnv = {
    ...process.env,
    PORT: devPort,
    FORCE_COLOR: '1',
    OCR_PLUGIN_SRC_DIR: process.env.OCR_PLUGIN_SRC_DIR ?? resolve(import.meta.dir, '..', 'plugins'),
  };

  // 1. Start Backend in watch mode. `bun --watch` only watches the backend
  // entry's import graph, and a PLUGIN is loaded through a dynamic specifier
  // (plus a static `./adapter.js` the module cache pins after the first load),
  // so plugin edits never restart this child on their own — the console's
  // `/plugins/reload` re-imports the entry but the cached class stays. Watch
  // the plugin source tree here and recycle the backend child instead.
  //
  // `bun --watch` also RESTARTS a crashed entry on its own, so a banner the
  // entry threw on (EADDRINUSE, a bad config) is a restart, not an exit — only
  // the child going away ends the stack. The generation counter keeps a
  // deliberate recycle (plugin change) from looking like that failure.
  let backend: ChildProcess;
  let backendGeneration = 0;
  const startBackend = (): ChildProcess => {
    const generation = ++backendGeneration;
    const child = spawn('bun', ['--no-env-file', '--watch', 'backend/src/index.ts'], {
      stdio: 'inherit',
      shell: true,
      env: backendEnv,
    });
    stackChildren.add(child);
    child.once('exit', (code, signal) => {
      stackChildren.delete(child);
      if (generation !== backendGeneration) return;
      shutdown(`Gateway child exited (${code ?? signal ?? 'unknown'})`);
    });
    return child;
  };
  /** Replace the backend child on purpose (plugin edit). The generation is
   *  bumped BEFORE the kill so the exit this kill causes is already stale by
   *  the time Node delivers it. */
  const recycleBackend = (): void => {
    backendGeneration++;
    killTree(backend);
    backend = startBackend();
  };
  backend = startBackend();
  let pluginRestart: ReturnType<typeof setTimeout> | undefined;
  const pluginSrc = backendEnv.OCR_PLUGIN_SRC_DIR;
  if (pluginSrc) {
    try {
      watch(pluginSrc, { recursive: true }, (_event, file) => {
        if (!file || !/\.(ts|tsx|js|json)$/.test(String(file))) return;
        clearTimeout(pluginRestart);
        pluginRestart = setTimeout(() => {
          console.log('\n♻️  Plugin source changed — restarting the backend child…');
          recycleBackend();
        }, 300);
      });
    } catch (err) {
      console.warn('  ⚠ plugin source watch unavailable:', err instanceof Error ? err.message : err);
    }
  }

  // 2. Start Frontend dev server
  const frontend = spawn('bun', ['run', 'dev'], {
    cwd: './frontend',
    stdio: 'inherit',
    shell: true,
    env: { ...backendEnv, FORCE_COLOR: '1' },
  });
  stackChildren.add(frontend);
  frontend.once('exit', (code, signal) => {
    stackChildren.delete(frontend);
    // A child that WENT AWAY is the failure this file exists to catch: the
    // console dying while the gateway keeps its port is exactly the state that
    // renders as "vite http proxy error: connect ECONNREFUSED". `bun --watch`
    // keeps the BACKEND alive across entry crashes, so a backend exit here is
    // the launcher's own recycle (handled by generation) or a fatal spawn.
    if ((code ?? 0) === 0) {
      console.log('\n🛑 Console dev server stopped.');
      shutdown();
      return;
    }
    shutdown(`Console dev server exited (${code ?? signal ?? 'unknown'})`);
  });

  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());
  process.on('exit', () => {
    // Last-resort reap (a crash of this launcher): never leave a child tree
    // holding its port after the process that owned it is gone.
    for (const child of stackChildren) killTree(child);
  });
}

void main();
