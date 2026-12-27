import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SUPERVISOR_HEARTBEAT_STALE_MS,
  SUPERVISOR_POLL_MS,
  SUPERVISOR_STATUS_STALE_MS,
  SUPERVISOR_WAITING_TIMEOUT_MS,
  clearSupervisorStop,
  heartbeatIsLive,
  newSupervisorToken,
  parseSupervisorSpec,
  parseSupervisorStatus,
  requestSupervisorStop,
  sha256File,
  stopIsRequested,
  supervisorFilesFor,
  supervisorIsRunning,
  supervisorStatusIsFresh,
  touchSupervisorHeartbeat,
  writeSupervisorSpec,
  writeSupervisorStatus,
  type SupervisorSpec,
  type SupervisorStatus,
} from '../../src/egress-proxy/core-supervisor-spec.js';
import {
  SUPERVISOR_EXIT_ABANDONED,
  SUPERVISOR_EXIT_BAD_SPEC,
  SUPERVISOR_EXIT_OK,
  SUPERVISOR_EXIT_SPAWN_FAILED,
  SUPERVISOR_EXIT_STOP_FAILED,
  coreBinariesMatchSpec,
  resolvesInsideRoot,
  runProxyCoreSupervisor,
  type CoreSupervisorDeps,
} from '../../src/egress-proxy/core-supervisor.js';

/** Run the role the way the gateway launches it: with the digest of the spec
 *  as it sits on disk — the argument that crossed the consent. An unreadable
 *  spec gets no digest, and the role refuses it for that reason too. */
function runRole(specPath: string, deps: CoreSupervisorDeps = {}): Promise<number> {
  let expected = '';
  try { expected = sha256File(specPath); } catch { /* unreadable: nothing to vouch for it */ }
  return runProxyCoreSupervisor(specPath, expected, deps);
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-core-supervisor-'));
}

function specFor(dir: string): SupervisorSpec {
  const binary = path.join(dir, 'mihomo-fake');
  fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n');
  return {
    v: 1,
    token: newSupervisorToken(),
    binary: { path: binary, sha256: sha256File(binary) },
    args: ['-d', dir, '-f', path.join(dir, 'config.yaml')],
    cwd: dir,
    coreLog: supervisorFilesFor(dir).coreLog,
    ownerUid: 1000,
    ownerGid: 1000,
  };
}

function statusFor(spec: SupervisorSpec, state: SupervisorStatus['state'], corePid: number | null = null): SupervisorStatus {
  return { token: spec.token, state, corePid, supervisorPid: 4242, updatedAt: new Date().toISOString() };
}

/** Virtual clock anchored at the real time, so file timestamps and `now()` agree. */
function clock() {
  const hooks: { tick?: (t: number) => void } = {};
  let t = Date.now();
  return {
    hooks,
    now: () => t,
    advance: (ms: number) => { t += ms; },
    sleep: async (ms: number) => {
      t += ms;
      hooks.tick?.(t);
    },
  };
}

class FakeChild extends EventEmitter {
  pid = 7777;
  killSignals: string[] = [];
  kill(signal: NodeJS.Signals): boolean {
    this.killSignals.push(signal);
    return true;
  }
  exitWith(code: number | null): void {
    this.emit('exit', code, null);
  }
}

describe('proxy-core supervisor protocol', () => {
  test('the spec reader accepts exactly what the gateway writes and refuses everything else', () => {
    const dir = tempDir();
    const spec = specFor(dir);
    const written = writeSupervisorSpec(dir, spec);
    expect(parseSupervisorSpec(JSON.parse(fs.readFileSync(written.path, 'utf8')))).toEqual(spec);
    // The digest is of the exact bytes written, and is what the role will be
    // asked to hold the file against.
    expect(written.sha256).toBe(sha256File(written.path));
    const base = spec as unknown as Record<string, unknown>;
    expect(parseSupervisorSpec({ ...base, v: 2 })).toBeNull();
    expect(parseSupervisorSpec({ ...base, token: 'not-a-token' })).toBeNull();
    expect(parseSupervisorSpec({ ...base, binary: { path: 'mihomo.exe', sha256: spec.binary.sha256 } })).toBeNull();
    expect(parseSupervisorSpec({ ...base, binary: { path: spec.binary.path, sha256: 'abc' } })).toBeNull();
    expect(parseSupervisorSpec({ ...base, args: [] })).toBeNull();
    expect(parseSupervisorSpec({ ...base, args: ['-d', 'x\0y'] })).toBeNull();
    expect(parseSupervisorSpec({ ...base, args: Array.from({ length: 33 }, (_, i) => `a${i}`) })).toBeNull();
    expect(parseSupervisorSpec({ ...base, cwd: 'relative' })).toBeNull();
    expect(parseSupervisorSpec({ ...base, ownerUid: 'root' })).toBeNull();
    expect(parseSupervisorSpec(null)).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('stop, heartbeat and status are bound to one session token and to freshness', () => {
    const dir = tempDir();
    const spec = specFor(dir);
    const other = newSupervisorToken();
    const now = Date.now();

    requestSupervisorStop(dir, spec.token);
    expect(stopIsRequested(dir, spec.token)).toBe(true);
    expect(stopIsRequested(dir, other)).toBe(false);
    clearSupervisorStop(dir);
    expect(stopIsRequested(dir, spec.token)).toBe(false);

    touchSupervisorHeartbeat(dir, spec.token);
    expect(heartbeatIsLive(dir, spec.token, now + 1_000)).toBe(true);
    expect(heartbeatIsLive(dir, other, now + 1_000)).toBe(false);
    expect(heartbeatIsLive(dir, spec.token, now + SUPERVISOR_HEARTBEAT_STALE_MS + 1_000)).toBe(false);
    fs.unlinkSync(supervisorFilesFor(dir).heartbeat);
    expect(heartbeatIsLive(dir, spec.token, now)).toBe(false);

    writeSupervisorStatus(dir, statusFor(spec, 'running', 7777));
    const status = parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).status, 'utf8')));
    expect(supervisorIsRunning(status, spec.token, now + 1_000)).toBe(true);
    expect(supervisorIsRunning(status, other, now + 1_000)).toBe(false);
    expect(supervisorIsRunning(status, spec.token, now + SUPERVISOR_STATUS_STALE_MS + 1_000)).toBe(false);
    writeSupervisorStatus(dir, statusFor(spec, 'stopped'));
    const stopped = parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).status, 'utf8')));
    expect(supervisorStatusIsFresh(stopped!, now)).toBe(true);
    expect(supervisorIsRunning(stopped, spec.token, now)).toBe(false);
    expect(parseSupervisorStatus({ ...statusFor(spec, 'running', 7777), corePid: -1 })).toBeNull();
    expect(parseSupervisorStatus({ ...statusFor(spec, 'running', 7777), updatedAt: 'yesterday' })).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the binary check compares the core on disk with the digest the gateway resolved', () => {
    const dir = tempDir();
    const spec = specFor(dir);
    expect(coreBinariesMatchSpec(spec, 'linux')).toBe(true);
    fs.appendFileSync(spec.binary.path, '# swapped after consent\n');
    expect(coreBinariesMatchSpec(spec, 'linux')).toBe(false);
    expect(coreBinariesMatchSpec({ ...spec, binary: { path: path.join(dir, 'gone'), sha256: spec.binary.sha256 } }, 'linux')).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('proxy-core supervisor role', () => {
  const roleDeps = (tick?: (t: number) => void, spawnImpl?: (cmd: string, args: string[], opts: Record<string, unknown>) => FakeChild) => {
    const c = clock();
    c.hooks.tick = tick;
    const killed: number[] = [];
    const spawned: Array<{ cmd: string; args: string[]; cwd: unknown }> = [];
    let child: FakeChild | null = null;
    return {
      killed,
      spawned,
      child: () => child,
      deps: {
        // No wintun.dll exists beside the fake core: the role must not look
        // for one outside Windows.
        platform: 'linux' as NodeJS.Platform,
        now: c.now,
        sleep: c.sleep,
        logFdOpen: () => 999,
        logFdClose: () => {},
        killTreeImpl: (pid: number) => {
          killed.push(pid);
          child?.exitWith(null);
          return true;
        },
        spawnImpl: (cmd: string, args: string[], opts: Record<string, unknown>) => {
          spawned.push({ cmd, args, cwd: opts.cwd });
          child = spawnImpl ? spawnImpl(cmd, args, opts) : new FakeChild();
          return child;
        },
      },
    };
  };

  test('a spec it cannot read as exactly the gateway shape runs nothing', async () => {
    const dir = tempDir();
    const harness = roleDeps();
    expect(await runRole(path.join(dir, 'missing.json'), harness.deps)).toBe(SUPERVISOR_EXIT_BAD_SPEC);
    fs.writeFileSync(path.join(dir, 'spec.json'), '{"v":1,"token":"x"}', 'utf8');
    expect(await runRole(path.join(dir, 'spec.json'), harness.deps)).toBe(SUPERVISOR_EXIT_BAD_SPEC);
    expect(harness.spawned).toHaveLength(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a spec rewritten while the consent dialog was up is refused before anything runs, and named in the status', async () => {
    const dir = tempDir();
    const spec = specFor(dir);
    const written = writeSupervisorSpec(dir, spec);
    const harness = roleDeps();
    // The file sits user-writable for as long as the dialog is up: everything
    // in it can be swapped, including the core digest, which is spelled in the
    // same file as the path. Only the digest on the command line is still the
    // gateway's — so the role holds the bytes against that, not against the
    // spec's own say-so.
    const swapped = path.join(dir, 'mihomo-swapped');
    fs.writeFileSync(swapped, '#!/bin/sh\nexit 0\n');
    writeSupervisorSpec(dir, { ...spec, binary: { path: swapped, sha256: sha256File(swapped) } });
    const code = await runProxyCoreSupervisor(written.path, written.sha256, harness.deps);
    expect(code).toBe(SUPERVISOR_EXIT_BAD_SPEC);
    expect(harness.spawned).toHaveLength(0);
    const status = parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).status, 'utf8')));
    expect(status).toMatchObject({ token: spec.token, state: 'spec-mismatch', corePid: null });
    // A missing digest vouches for nothing either.
    expect(await runProxyCoreSupervisor(written.path, '', harness.deps)).toBe(SUPERVISOR_EXIT_BAD_SPEC);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a core binary that no longer matches the resolved digest is refused and named in the status', async () => {
    const dir = tempDir();
    const spec = specFor(dir);
    fs.appendFileSync(spec.binary.path, '# tampered\n');
    const harness = roleDeps();
    const code = await runRole(writeSupervisorSpec(dir, spec).path, harness.deps);
    expect(code).toBe(SUPERVISOR_EXIT_BAD_SPEC);
    expect(harness.spawned).toHaveLength(0);
    const status = parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).status, 'utf8')));
    expect(status?.state).toBe('binary-mismatch');
    expect(status?.token).toBe(spec.token);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('consent alone starts nothing: without a heartbeat the role gives up untouched', async () => {
    const dir = tempDir();
    const spec = specFor(dir);
    const harness = roleDeps();
    const code = await runRole(writeSupervisorSpec(dir, spec).path, harness.deps);
    expect(code).toBe(SUPERVISOR_EXIT_ABANDONED);
    expect(harness.spawned).toHaveLength(0);
    const status = parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).status, 'utf8')));
    expect(status?.state).toBe('stopped');
    // It waited the full patience window, not one poll.
    expect(harness.deps.now()).toBeGreaterThanOrEqual(Date.parse(status!.updatedAt) + SUPERVISOR_WAITING_TIMEOUT_MS - SUPERVISOR_POLL_MS * 4);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a stop flag while waiting ends the role without ever spawning', async () => {
    const dir = tempDir();
    const spec = specFor(dir);
    let ticks = 0;
    const harness = roleDeps(() => {
      ticks += 1;
      if (ticks === 3) requestSupervisorStop(dir, spec.token);
    });
    const code = await runRole(writeSupervisorSpec(dir, spec).path, harness.deps);
    expect(code).toBe(SUPERVISOR_EXIT_OK);
    expect(harness.spawned).toHaveLength(0);
    expect(stopIsRequested(dir, spec.token)).toBe(false);
    const status = parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).status, 'utf8')));
    expect(status?.state).toBe('stopped');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the heartbeat hands over: the core runs as the role\'s child with the spec arguments, a stop tears it down', async () => {
    const dir = tempDir();
    const spec = specFor(dir);
    let ticks = 0;
    const harness = roleDeps(() => {
      ticks += 1;
      // Keep the gateway alive for a few ticks, then ask for a stop.
      if (ticks <= 5) touchSupervisorHeartbeat(dir, spec.token);
      if (ticks === 5) requestSupervisorStop(dir, spec.token);
    });
    const code = await runRole(writeSupervisorSpec(dir, spec).path, harness.deps);
    expect(code).toBe(SUPERVISOR_EXIT_OK);
    expect(harness.spawned).toHaveLength(1);
    expect(harness.spawned[0]).toMatchObject({ cmd: spec.binary.path, args: spec.args, cwd: dir });
    expect(harness.child()?.pid).toBe(7777);
    expect(harness.killed).toEqual([7777]);
    const status = parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).status, 'utf8')));
    expect(status).toMatchObject({ token: spec.token, state: 'stopped', corePid: null });
    expect(stopIsRequested(dir, spec.token)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a gateway that stops heartbeating (crash, hard kill) gets its core torn down', async () => {
    const dir = tempDir();
    const spec = specFor(dir);
    let ticks = 0;
    const harness = roleDeps(() => {
      ticks += 1;
      // Exactly one heartbeat: the hand-over, then silence.
      if (ticks === 1) touchSupervisorHeartbeat(dir, spec.token);
    });
    const code = await runRole(writeSupervisorSpec(dir, spec).path, harness.deps);
    expect(code).toBe(SUPERVISOR_EXIT_OK);
    expect(harness.killed).toEqual([7777]);
    const status = parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).status, 'utf8')));
    expect(status?.state).toBe('stopped');
    // The stale bound, not the patience window, decided: well under the waiting timeout.
    expect(ticks * SUPERVISOR_POLL_MS).toBeLessThan(SUPERVISOR_WAITING_TIMEOUT_MS);
    expect(ticks * SUPERVISOR_POLL_MS).toBeGreaterThanOrEqual(SUPERVISOR_HEARTBEAT_STALE_MS);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a core that exits on its own is reported with its exit code and never killed', async () => {
    const dir = tempDir();
    const spec = specFor(dir);
    let ticks = 0;
    let harness: ReturnType<typeof roleDeps>;
    harness = roleDeps(() => {
      ticks += 1;
      if (ticks <= 4) touchSupervisorHeartbeat(dir, spec.token);
      if (ticks === 4) harness.child()?.exitWith(3);
    });
    const code = await runRole(writeSupervisorSpec(dir, spec).path, harness.deps);
    expect(code).toBe(SUPERVISOR_EXIT_OK);
    expect(harness.killed).toEqual([]);
    const status = parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).status, 'utf8')));
    expect(status).toMatchObject({ state: 'exited', exitCode: 3 });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a core that cannot be spawned is reported, not retried', async () => {
    const dir = tempDir();
    const spec = specFor(dir);
    let ticks = 0;
    const harness = roleDeps(() => {
      ticks += 1;
      if (ticks === 1) touchSupervisorHeartbeat(dir, spec.token);
    }, () => {
      throw new Error('EACCES');
    });
    const code = await runRole(writeSupervisorSpec(dir, spec).path, harness.deps);
    expect(code).toBe(SUPERVISOR_EXIT_SPAWN_FAILED);
    const status = parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).status, 'utf8')));
    expect(status?.state).toBe('exited');
    expect(status?.detail).toContain('EACCES');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Whether this host lets the test user create a file symlink. Windows
   *  refuses it (`EPERM`) without Developer Mode or an elevated shell; there the
   *  link-specific test below is reported as skipped rather than passing
   *  unasserted, while the hand-back itself is still exercised. */
  const canSymlink = (() => {
    const probe = tempDir();
    const file = path.join(probe, 'file');
    fs.writeFileSync(file, 'x');
    try {
      fs.symlinkSync(file, path.join(probe, 'link'), 'file');
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
      return false;
    } finally {
      fs.rmSync(probe, { recursive: true, force: true });
    }
  })();

  /**
   * A full hand-over → stop, answered as root, over a work dir that holds a
   * regular file, a real subdirectory with a file inside and — where the host
   * allows the call — a symlink to a file OUTSIDE the work dir. The gateway
   * stays alive for a few ticks and then asks for a stop, so the teardown and
   * the hand-back both run for real. Resolves with the planted paths and
   * everything `chownImpl` was given. With `detourTo`, the real subdirectory
   * is replaced by a link to that directory — the race the resolution guards
   * against, frozen in place.
   */
  async function handBackRun(detourTo?: string): Promise<{
    spec: SupervisorSpec;
    dirs: string[];
    regular: string;
    sub: string;
    nested: string;
    link: string;
    target: string;
    chowned: Array<[string, number, number]>;
    code: number;
  }> {
    const dir = tempDir();
    const outside = tempDir();
    const spec = specFor(dir);
    // The link's target is a file the operator's account must never be given.
    const target = path.join(outside, 'outside-target');
    fs.writeFileSync(target, 'not ours\n');
    const link = path.join(dir, 'planted-link');
    if (canSymlink) fs.symlinkSync(target, link, 'file');
    const regular = path.join(dir, 'provider-cache.json');
    fs.writeFileSync(regular, '{}\n');
    const sub = path.join(dir, 'cache');
    fs.mkdirSync(sub);
    const nested = path.join(sub, 'nested.db');
    fs.writeFileSync(nested, 'data\n');
    if (detourTo) {
      // A junction needs no privilege on Windows; elsewhere the type is ignored.
      fs.rmSync(sub, { recursive: true, force: true });
      fs.symlinkSync(detourTo, sub, 'junction');
    }

    let ticks = 0;
    const harness = roleDeps(() => {
      ticks += 1;
      if (ticks <= 5) touchSupervisorHeartbeat(dir, spec.token);
      if (ticks === 5) requestSupervisorStop(dir, spec.token);
    });
    const chowned: Array<[string, number, number]> = [];
    const code = await runRole(writeSupervisorSpec(dir, spec).path, {
      ...harness.deps,
      isRoot: () => true,
      chownImpl: (target, uid, gid) => {
        chowned.push([target, uid, gid]);
      },
    });
    return { spec, dirs: [dir, outside], regular, sub, nested, link, target, chowned, code };
  }

  test('handing the work dir back covers the real files and directories and names nothing else', async () => {
    const run = await handBackRun();
    expect(run.code).toBe(SUPERVISOR_EXIT_OK);
    const handed = run.chowned.map(([target]) => target);
    for (const ours of [run.spec.cwd, run.regular, run.sub, run.nested]) expect(handed).toContain(ours);
    expect(run.chowned.every(([, uid, gid]) => uid === run.spec.ownerUid && gid === run.spec.ownerGid)).toBe(true);
    // Only a real file or a real directory is ever named. On a host that took
    // the planted link this alone already refuses it, because a link is
    // neither — which is exactly what keeps the walk off it.
    for (const target of handed) expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
    for (const dir of run.dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  test.skipIf(!canSymlink)('a symlink planted in the user-writable work dir is never followed or handed back', async () => {
    const run = await handBackRun();
    expect(run.code).toBe(SUPERVISOR_EXIT_OK);
    // Still a link: nothing resolved it away, and its path never reached the
    // one call that changes an owner.
    expect(fs.lstatSync(run.link).isSymbolicLink()).toBe(true);
    const handed = run.chowned.map(([target]) => target);
    expect(handed).not.toContain(run.link);
    expect(handed).not.toContain(run.target);
    for (const dir of run.dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('only what still RESOLVES inside the work dir is handed back: a subdirectory swapped for a link elsewhere is not walked into', async () => {
    const outside = tempDir();
    const theirs = path.join(outside, 'theirs');
    fs.mkdirSync(theirs);
    const keep = path.join(theirs, 'not-ours-to-give');
    fs.writeFileSync(keep, 'root owned\n');
    // `readdir` lists an entry as of the moment it was listed; a directory
    // swapped for a link afterwards would be walked into, since `readdir`
    // follows a link. Every target is resolved first, and one that resolves
    // outside the work dir is a detour, not ours.
    const run = await handBackRun(theirs);
    expect(run.code).toBe(SUPERVISOR_EXIT_OK);
    const handed = run.chowned.map(([target]) => target);
    expect(handed).toContain(run.spec.cwd);
    expect(handed).toContain(run.regular);
    expect(handed).not.toContain(run.sub);
    expect(handed).not.toContain(run.nested);
    // The rule on its own, spelled both ways.
    const realRoot = fs.realpathSync(run.spec.cwd) + path.sep;
    expect(resolvesInsideRoot(realRoot, run.spec.cwd)).toBe(true);
    expect(resolvesInsideRoot(realRoot, run.regular)).toBe(true);
    expect(resolvesInsideRoot(realRoot, run.sub)).toBe(false);
    expect(resolvesInsideRoot(realRoot, path.join(run.spec.cwd, 'never-existed'))).toBe(false);
    for (const dir of [...run.dirs, outside]) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a role that is not root hands nothing back', async () => {
    const dir = tempDir();
    const spec = specFor(dir);
    let ticks = 0;
    const harness = roleDeps(() => {
      ticks += 1;
      if (ticks <= 5) touchSupervisorHeartbeat(dir, spec.token);
      if (ticks === 5) requestSupervisorStop(dir, spec.token);
    });
    const chowned: string[] = [];
    // No `isRoot` injected: the default answers from the real uid, which is
    // not root wherever the suite runs. Only the recorder is asserted, so a
    // root shell running the suite would change nothing on disk either.
    const code = await runRole(writeSupervisorSpec(dir, spec).path, {
      ...harness.deps,
      chownImpl: (target) => {
        chowned.push(target);
      },
    });
    expect(code).toBe(SUPERVISOR_EXIT_OK);
    if (process.getuid?.() !== 0) expect(chowned).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a core that survives its teardown is reported as stop-failed with its pid kept, never as stopped', async () => {
    const dir = tempDir();
    const spec = specFor(dir);
    let ticks = 0;
    const harness = roleDeps(() => {
      ticks += 1;
      if (ticks <= 5) touchSupervisorHeartbeat(dir, spec.token);
      if (ticks === 5) requestSupervisorStop(dir, spec.token);
    });
    // The fake core ignores SIGTERM, the tree kill fails, and no exit ever
    // lands: an elevated core is still running when the role has to let go.
    const treeKills: number[] = [];
    const chowned: string[] = [];
    const code = await runRole(writeSupervisorSpec(dir, spec).path, {
      ...harness.deps,
      killTreeImpl: (pid: number) => {
        treeKills.push(pid);
        return false;
      },
      isRoot: () => true,
      chownImpl: (target: string) => {
        chowned.push(target);
      },
    });
    expect(code).toBe(SUPERVISOR_EXIT_STOP_FAILED);
    // Both steps of the teardown were really attempted before the verdict.
    expect(harness.child()?.killSignals).toEqual(['SIGTERM']);
    expect(treeKills).toEqual([7777]);
    const status = parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).status, 'utf8')));
    expect(status).toMatchObject({ token: spec.token, state: 'stop-failed', corePid: 7777, detail: 'the core did not terminate' });
    expect(status?.exitCode).toBeUndefined();
    // Whatever the verdict, the role still clears the flag and hands the work
    // dir back before it exits.
    expect(stopIsRequested(dir, spec.token)).toBe(false);
    expect(chowned).toContain(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a tree kill that reports success confirms nothing without the core\'s exit event', async () => {
    const dir = tempDir();
    const spec = specFor(dir);
    let ticks = 0;
    const harness = roleDeps(() => {
      ticks += 1;
      if (ticks <= 5) touchSupervisorHeartbeat(dir, spec.token);
      if (ticks === 5) requestSupervisorStop(dir, spec.token);
    });
    // The kill CLAIMS success, but the core never reports an exit.
    const code = await runRole(writeSupervisorSpec(dir, spec).path, { ...harness.deps, killTreeImpl: () => true });
    expect(code).toBe(SUPERVISOR_EXIT_STOP_FAILED);
    const status = parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).status, 'utf8')));
    expect(status).toMatchObject({ token: spec.token, state: 'stop-failed', corePid: 7777 });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
