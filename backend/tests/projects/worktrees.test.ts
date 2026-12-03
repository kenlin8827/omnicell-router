import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  addWorktree,
  listBranches,
  listWorktrees,
  parseWorktreesPorcelain,
  pruneWorktrees,
  removeWorktree,
  setWorktreeLock,
} from '../../src/projects/worktrees.js';
import { runCommand } from '../../src/utils/run-command.js';

/**
 * Worktree support is thin git VOCABULARY, so a hermetic real repository is the
 * only meaningful fixture: `git init` + one commit runs locally with no network,
 * and the porcelain parsing / add / remove / prune semantics are exactly what a
 * stub would paper over.
 */

let root = '';
let repo = '';

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await runCommand('git', ['-C', cwd, ...args], 30000);
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return res.stdout;
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);
}

function find(entries: { path: string }[], target: string): { path: string } | undefined {
  return entries.find((e) => samePath(e.path, target));
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-worktrees-'));
  repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.email', 'test@ocr.local']);
  await git(repo, ['config', 'user.name', 'OCR Test']);
  // Windows installs default to `core.autocrlf=true`, which rewrites the file on checkout and
  // would make byte-for-byte content assertions fail by line endings alone.
  await git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n', 'utf8');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'init']);
  await git(repo, ['branch', 'feat-existing']);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('parseWorktreesPorcelain', () => {
  it('parses blocks, CRLF, detached, locked and prunable markers', () => {
    const out =
      [
        'worktree C:/work/repo',
        'HEAD aaaa1111',
        'branch refs/heads/main',
        '',
        'worktree C:/work/repo-feat',
        'HEAD bbbb2222',
        'branch refs/heads/feat/x',
        'locked stale',
        '',
        'worktree C:/work/repo-detached',
        'HEAD cccc3333',
        'detached',
        'prunable gitdir file points to non-existent location',
        '',
      ].join('\r\n') + '\r\n';

    const entries = parseWorktreesPorcelain(out);
    expect(entries).toHaveLength(3);

    expect(entries[0]!.main).toBe(true);
    expect(entries[0]!.path).toBe(path.normalize('C:/work/repo'));
    expect(entries[0]!.name).toBe('repo');
    expect(entries[0]!.branch).toBe('main');
    expect(entries[0]!.head).toBe('aaaa1111');

    expect(entries[1]!.main).toBe(false);
    expect(entries[1]!.branch).toBe('feat/x');
    expect(entries[1]!.locked).toBe(true);

    expect(entries[2]!.detached).toBe(true);
    expect(entries[2]!.prunable).toBe(true);
    expect(entries[2]!.branch).toBeUndefined();
  });
});

describe('worktree read', () => {
  it('reports a non-git directory as isGitRepo:false without an error', async () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    const listed = await listWorktrees(plain);
    expect(listed.isGitRepo).toBe(false);
    expect(listed.worktrees).toEqual([]);
    expect(listed.error).toBeUndefined();
  });

  it('lists the main checkout first with its root and current branch', async () => {
    const listed = await listWorktrees(repo);
    expect(listed.isGitRepo).toBe(true);
    expect(listed.root).toBeDefined();
    expect(samePath(listed.root!, repo)).toBe(true);
    expect(listed.worktrees).toHaveLength(1);
    expect(listed.worktrees[0]!.main).toBe(true);
    expect(listed.worktrees[0]!.branch).toBe('main');

    const branches = await listBranches(repo);
    expect(branches.ok).toBe(true);
    if (!branches.ok) return;
    const names = branches.branches.map((b) => b.name);
    expect(names).toContain('main');
    expect(names).toContain('feat-existing');
    expect(branches.branches.find((b) => b.name === 'main')!.current).toBe(true);
  });

  it('reports branches of a non-git directory as a failure with git’s reason', async () => {
    const plain = path.join(root, 'plain');
    const branches = await listBranches(plain);
    expect(branches.ok).toBe(false);
  });
});

describe('worktree mutations', () => {
  it('adds a worktree from an EXISTING branch', async () => {
    const target = path.join(root, 'repo-feat-existing');
    const res = await addWorktree(repo, { path: target, branch: 'feat-existing' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const entry = find(res.worktrees, target) as { branch?: string; main?: boolean } | undefined;
    expect(entry).toBeDefined();
    expect(entry!.branch).toBe('feat-existing');
    expect(entry!.main).toBe(false);
    expect(fs.readFileSync(path.join(target, 'README.md'), 'utf8')).toBe('hello\n');
  });

  it('adds a worktree on a NEW branch based on a given ref', async () => {
    const target = path.join(root, 'repo-feat-new');
    const res = await addWorktree(repo, { path: target, branch: 'feat/new', createBranch: true, baseRef: 'main' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const entry = find(res.worktrees, target) as { branch?: string } | undefined;
    expect(entry?.branch).toBe('feat/new');

    const branches = await listBranches(repo);
    expect(branches.ok).toBe(true);
    if (!branches.ok) return;
    expect(branches.branches.find((b) => b.name === 'feat/new')!.current).toBe(false);
  });

  it('refuses a relative target and a shell-unsafe branch name', async () => {
    const relative = await addWorktree(repo, { path: 'repo-relative', branch: 'main' });
    expect(relative.ok).toBe(false);

    const badBranch = await addWorktree(repo, { path: path.join(root, 'repo-bad'), branch: 'bad name', createBranch: true });
    expect(badBranch.ok).toBe(false);

    const dashBranch = await addWorktree(repo, { path: path.join(root, 'repo-dash'), branch: '-x', createBranch: true });
    expect(dashBranch.ok).toBe(false);
  });

  it('refuses to remove the MAIN checkout', async () => {
    const res = await removeWorktree(repo, repo, true);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.message).toContain('not a linked worktree');
  });

  it('answers dirty:true for a dirty checkout, then force-removes', async () => {
    // The new-branch worktree from the previous test lives at repo-feat-new.
    const target = path.join(root, 'repo-feat-new');
    fs.writeFileSync(path.join(target, 'README.md'), 'dirty\n', 'utf8');

    const refused = await removeWorktree(repo, target, false);
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.code).toBe('dirty');

    const forced = await removeWorktree(repo, target, true);
    expect(forced.ok).toBe(true);
    if (!forced.ok) return;
    expect(find(forced.worktrees, target)).toBeUndefined();
    expect(fs.existsSync(target)).toBe(false);
  });

  it('locks and unlocks a linked worktree', async () => {
    const target = path.join(root, 'repo-feat-existing');
    const locked = await setWorktreeLock(repo, target, true);
    expect(locked.ok).toBe(true);
    if (!locked.ok) return;
    expect(find(locked.worktrees, target) as { locked?: boolean } | undefined).toBeDefined();
    expect((find(locked.worktrees, target) as { locked?: boolean }).locked).toBe(true);

    const unlocked = await setWorktreeLock(repo, target, false);
    expect(unlocked.ok).toBe(true);
    if (!unlocked.ok) return;
    expect((find(unlocked.worktrees, target) as { locked?: boolean }).locked).toBeUndefined();
  });

  it('prunes an entry whose directory disappeared', async () => {
    const target = path.join(root, 'repo-prune');
    const added = await addWorktree(repo, { path: target, branch: 'feat-prune', createBranch: true });
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    fs.rmSync(target, { recursive: true, force: true });
    const pruned = await pruneWorktrees(repo);
    expect(pruned.ok).toBe(true);
    if (!pruned.ok) return;
    expect(find(pruned.worktrees, target)).toBeUndefined();
  });
});
