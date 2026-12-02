import path from 'node:path';
import { runCommand } from '../utils/run-command.js';

/**
 * Worktrees are DERIVED, never stored: `git worktree list --porcelain` is the
 * only truth, and `projects.json` keeps listing projects only. A worktree can
 * be created/removed behind the console's back (`git` CLI, an IDE), so a stored
 * copy would go stale the moment it exists.
 */

/** One checkout git reports for a repository. */
export interface WorktreeEntry {
  /** Absolute checkout path, normalized for the host platform. */
  path: string;
  /** Last path segment — the display name rows use. */
  name: string;
  /** Local branch short name (`refs/heads/` stripped); absent when detached. */
  branch?: string;
  head?: string;
  /** The repository's primary checkout (git always lists it first). */
  main: boolean;
  bare?: boolean;
  detached?: boolean;
  locked?: boolean;
  /** Git reports the checkout's gitdir is gone — `worktree prune` clears it. */
  prunable?: boolean;
}

export interface WorktreeList {
  isGitRepo: boolean;
  /** Why the read failed when `isGitRepo` is false but the dir exists (git missing, corrupt repo). */
  error?: string;
  /** The repository root (main checkout path), when known. */
  root?: string;
  worktrees: WorktreeEntry[];
}

export type WorktreeMutation =
  | { ok: true; worktrees: WorktreeEntry[] }
  | { ok: false; message: string; code?: 'dirty' };

export interface BranchEntry {
  name: string;
  current: boolean;
}

export type BranchList = { ok: true; branches: BranchEntry[] } | { ok: false; message: string };

/**
 * Windows paths compare case-insensitively (and git may spell them with either
 * separator); everything else compares verbatim. Inputs are already resolved.
 */
function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function displayName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

/** Trim git's chatter down to the actionable line(s) the console shows. */
function gitDetail(res: { stdout: string; stderr: string }, fallback: string): string {
  return (res.stderr || res.stdout).trim() || fallback;
}

/**
 * Parse `git worktree list --porcelain` output.
 *
 * The format is blank-line-separated blocks; each starts with `worktree <path>`
 * and carries bare attribute lines (`HEAD <sha>`, `branch <ref>`, `detached`,
 * `bare`, `locked [reason]`, `prunable [reason]`). The FIRST block is the main
 * working tree. Split on `\n` and trim `\r` — git for Windows may emit CRLF.
 */
export function parseWorktreesPorcelain(stdout: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;

  const push = (): void => {
    if (current) entries.push(current);
    current = null;
  };

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim()) {
      push();
      continue;
    }
    if (line.startsWith('worktree ')) {
      push();
      const wtPath = path.normalize(line.slice('worktree '.length).trim());
      current = {
        path: wtPath,
        name: displayName(wtPath),
        main: entries.length === 0,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim();
    } else if (line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (line === 'bare') {
      current.bare = true;
    } else if (line === 'detached') {
      current.detached = true;
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.locked = true;
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.prunable = true;
    }
  }
  push();
  return entries;
}

/** List the checkouts of `projectPath`, or report that it is not a git repository. */
export async function listWorktrees(projectPath: string): Promise<WorktreeList> {
  const res = await runCommand('git', ['-C', projectPath, 'worktree', 'list', '--porcelain'], 20000);
  if (!res.ok) {
    const detail = gitDetail(res, 'git worktree list failed');
    if (/not a git repository/i.test(detail)) {
      return { isGitRepo: false, worktrees: [] };
    }
    // A missing `git` binary or an unreadable repo: say WHY, because the console
    // otherwise shows an empty workspace list that reads as "no worktrees".
    return { isGitRepo: false, error: detail, worktrees: [] };
  }
  const worktrees = parseWorktreesPorcelain(res.stdout);
  return { isGitRepo: true, root: worktrees[0]?.path, worktrees };
}

/** Local branches, most recently committed first — the create-form order. */
export async function listBranches(projectPath: string): Promise<BranchList> {
  const res = await runCommand(
    'git',
    ['-C', projectPath, 'for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%09%(HEAD)', 'refs/heads'],
    20000
  );
  if (!res.ok) {
    return { ok: false, message: gitDetail(res, 'git for-each-ref failed') };
  }
  const branches: BranchEntry[] = [];
  for (const rawLine of res.stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim()) continue;
    const [name, head] = line.split('\t');
    if (!name) continue;
    branches.push({ name, current: (head ?? '').trim() === '*' });
  }
  return { ok: true, branches };
}

/**
 * A branch/ref passes through a shell on Windows (`runCommand` spawns via
 * cmd.exe, where `%` still expands inside quotes) and is positional to git, so
 * leading `-` (option lookalike) and whitespace/shell metacharacters refuse here
 * rather than surfacing git's own inconsistent complaints.
 */
function branchError(branch: string): string | null {
  if (!branch) return 'branch name is required';
  if (branch.startsWith('-')) return `invalid branch name: ${branch}`;
  if (/[\s%"]/.test(branch)) return `invalid branch name: ${branch}`;
  return null;
}

async function withFreshList(projectPath: string): Promise<WorktreeMutation> {
  const listed = await listWorktrees(projectPath);
  if (!listed.isGitRepo) {
    return { ok: false, message: listed.error || 'project is not a git repository' };
  }
  return { ok: true, worktrees: listed.worktrees };
}

export interface AddWorktreeInput {
  path: string;
  branch: string;
  /** true = create the branch at `baseRef` (default HEAD) and check it out. */
  createBranch?: boolean;
  baseRef?: string;
}

/**
 * Add a worktree: from an EXISTING branch (`git worktree add <path> <branch>`)
 * or a NEW branch off `baseRef` (`git worktree add -b <branch> <path> <base>`).
 * The checkout can touch a large tree, so the deadline is generous.
 */
export async function addWorktree(projectPath: string, input: AddWorktreeInput): Promise<WorktreeMutation> {
  if (!path.isAbsolute(input.path)) {
    return { ok: false, message: 'worktree path must be absolute' };
  }
  const branch = input.branch.trim();
  const bad = branchError(branch);
  if (bad) return { ok: false, message: bad };
  const target = path.resolve(input.path);

  const args = ['-C', projectPath, 'worktree', 'add'];
  if (input.createBranch) {
    const base = input.baseRef?.trim() || 'HEAD';
    if (base.startsWith('-')) return { ok: false, message: `invalid base ref: ${base}` };
    args.push('-b', branch, target, base);
  } else {
    args.push(target, branch);
  }

  const res = await runCommand('git', args, 120000);
  if (!res.ok) {
    return { ok: false, message: gitDetail(res, 'git worktree add failed') };
  }
  return await withFreshList(projectPath);
}

/**
 * Remove a LINKED worktree (the main checkout is refused — its directory is the
 * project itself). The target is resolved against a fresh listing instead of
 * trusting the request: `git worktree remove <anything>` would happily delete
 * a directory the operator never saw in this console. A dirty checkout answers
 * `code: 'dirty'` so the console can offer the explicit `--force` retry.
 */
export async function removeWorktree(projectPath: string, rawPath: string, force?: boolean): Promise<WorktreeMutation> {
  if (!rawPath || !path.isAbsolute(rawPath)) {
    return { ok: false, message: 'worktree path must be absolute' };
  }
  const target = path.resolve(rawPath);
  const listed = await listWorktrees(projectPath);
  if (!listed.isGitRepo) {
    return { ok: false, message: listed.error || 'project is not a git repository' };
  }
  const entry = listed.worktrees.find((w) => !w.main && samePath(w.path, target));
  if (!entry) {
    return { ok: false, message: `not a linked worktree of this project: ${target}` };
  }

  const args = ['-C', projectPath, 'worktree', 'remove'];
  if (force) args.push('--force');
  args.push(entry.path);
  const res = await runCommand('git', args, 120000);
  if (!res.ok) {
    const detail = gitDetail(res, 'git worktree remove failed');
    if (/contains modified or untracked files|is dirty|use --force/i.test(detail)) {
      return { ok: false, message: detail, code: 'dirty' };
    }
    return { ok: false, message: detail };
  }
  return await withFreshList(projectPath);
}

/** Clear stale administrative entries for checkouts that no longer exist. */
export async function pruneWorktrees(projectPath: string): Promise<WorktreeMutation> {
  const res = await runCommand('git', ['-C', projectPath, 'worktree', 'prune'], 20000);
  if (!res.ok) {
    return { ok: false, message: gitDetail(res, 'git worktree prune failed') };
  }
  return await withFreshList(projectPath);
}

/** Lock or unlock a linked worktree, protecting it from prune/remove accidents. */
export async function setWorktreeLock(projectPath: string, rawPath: string, locked: boolean): Promise<WorktreeMutation> {
  if (!rawPath || !path.isAbsolute(rawPath)) {
    return { ok: false, message: 'worktree path must be absolute' };
  }
  const target = path.resolve(rawPath);
  const listed = await listWorktrees(projectPath);
  if (!listed.isGitRepo) {
    return { ok: false, message: listed.error || 'project is not a git repository' };
  }
  const entry = listed.worktrees.find((w) => !w.main && samePath(w.path, target));
  if (!entry) {
    return { ok: false, message: `not a linked worktree of this project: ${target}` };
  }
  const res = await runCommand('git', ['-C', projectPath, 'worktree', locked ? 'lock' : 'unlock', entry.path], 20000);
  if (!res.ok) {
    return { ok: false, message: gitDetail(res, `git worktree ${locked ? 'lock' : 'unlock'} failed`) };
  }
  return await withFreshList(projectPath);
}
