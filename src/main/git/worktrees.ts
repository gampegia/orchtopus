// Worktrees under `<repo>/.claude/worktrees/<task>`: name checks, the local
// exclude line, base resolution, create, copy of ignored files, clean check
// and remove. Outside the worktree folder this changes nothing in the
// repository except `.git/info/exclude` and the metadata `git worktree add`
// writes.
import { existsSync, realpathSync } from 'node:fs';
import { appendFile, cp, mkdir, readdir, readFile, rmdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { validateTaskName } from '../../shared/task-name';
import { gitFailure, gitOut, isAuthFailure, runGit } from './git';
import { redactUrls } from './remote-url';
import { samePath } from './repo-info';

export const WORKTREES_DIR = '.claude/worktrees';
const EXCLUDE_LINE = '/.claude/worktrees/';
export const FETCH_TIMEOUT_MS = 60_000;
/** Added to a fetch failure when git could not log in without a prompt (GCM_INTERACTIVE=never). */
export const SIGN_IN_HINT = 'Sign in with git in a terminal, then try again.';

export function worktreePath(root: string, task: string): string {
  return join(root, '.claude', 'worktrees', task);
}

/** Returns an error text when the task or branch cannot be used, else null. */
export async function checkNewWorktree(
  root: string,
  task: string,
  branch: string,
): Promise<string | null> {
  const nameError = validateTaskName(task);
  if (nameError !== null) return nameError;
  if (existsSync(worktreePath(root, task))) {
    return `A worktree named ${task} already exists. Pick another task name.`;
  }
  const format = await runGit(['check-ref-format', '--branch', branch], { cwd: root });
  if (format.code !== 0) return `${branch} is not a valid branch name.`;
  const local = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    cwd: root,
  });
  if (local.code === 0) return `The branch ${branch} already exists. Pick another task name.`;
  const remoteRefs =
    (await gitOut(['for-each-ref', '--format=%(refname)', 'refs/remotes'], root)) ?? '';
  const onRemote = remoteRefs
    .split(/\r?\n/)
    .some(
      (ref) =>
        /^refs\/remotes\/[^/]+\//.test(ref) &&
        ref.replace(/^refs\/remotes\/[^/]+\//, '') === branch,
    );
  if (onRemote) {
    return `A remote already has a branch ${branch}. Pick another task name.`;
  }
  return null;
}

export async function ensureWorktreesExcluded(
  root: string,
): Promise<'already-ignored' | 'added' | { refused: string }> {
  const tracked = await runGit(['ls-files', '--', WORKTREES_DIR], { cwd: root });
  if (tracked.code !== 0) return { refused: 'Git could not list the tracked files.' };
  if (tracked.stdout.trim() !== '') {
    return {
      refused:
        'Files under .claude/worktrees are tracked in this repository. Remove them from Git before starting a session.',
    };
  }
  const ignored = await runGit(['check-ignore', '-q', `${WORKTREES_DIR}/probe`], { cwd: root });
  if (ignored.code === 0) return 'already-ignored';
  if (ignored.code !== 1) return { refused: 'Git could not check the ignore rules.' };

  const rel = await gitOut(['rev-parse', '--git-path', 'info/exclude'], root);
  if (rel === null || rel === '') return { refused: 'Git could not locate .git/info/exclude.' };
  const file = resolve(root, rel);
  await mkdir(dirname(file), { recursive: true });
  const current = existsSync(file) ? await readFile(file, 'utf8') : '';
  if (current.split(/\r?\n/).includes(EXCLUDE_LINE)) {
    // The line is there, yet Git does not ignore the folder: a later rule starting with !
    // (in info/exclude or a .gitignore) un-ignores it. A second line would not help.
    return {
      refused:
        'A rule starting with ! un-ignores .claude/worktrees. Remove that rule from .gitignore or .git/info/exclude.',
    };
  }
  const prefix = current === '' || current.endsWith('\n') ? '' : '\n';
  await appendFile(file, `${prefix}${EXCLUDE_LINE}\n`, 'utf8');
  return 'added';
}

/**
 * Fetches the default branch and returns `<remote>/<branch>` as base. When
 * the fetch fails it returns `fetchFailed: true` with an empty base; the
 * caller asks the user and calls again with `useLocal: true`.
 */
export async function resolveBase(
  root: string,
  remote: string | null,
  defaultBranch: string,
  useLocal: boolean,
): Promise<{ base: string; fetchFailed: boolean; message?: string }> {
  if (useLocal || remote === null) return { base: defaultBranch, fetchFailed: false };
  const fetched = await runGit(['fetch', '--no-tags', remote, defaultBranch], {
    cwd: root,
    timeoutMs: FETCH_TIMEOUT_MS,
  });
  if (fetched.code !== 0) {
    const failure = redactUrls(gitFailure(`Fetching ${defaultBranch} from ${remote}`, fetched));
    return {
      base: '',
      fetchFailed: true,
      message: isAuthFailure(fetched.stderr) ? `${failure}\n${SIGN_IN_HINT}` : failure,
    };
  }
  const tracking = `${remote}/${defaultBranch}`;
  const verified = await runGit(
    ['rev-parse', '--verify', '--quiet', `refs/remotes/${tracking}^{commit}`],
    {
      cwd: root,
    },
  );
  if (verified.code === 0) return { base: tracking, fetchFailed: false };
  const head = await gitOut(['rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}'], root);
  if (head === null) {
    return {
      base: '',
      fetchFailed: true,
      message: `Git fetched ${defaultBranch} but found no commit.`,
    };
  }
  return { base: head, fetchFailed: false };
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
}

async function listWorktrees(root: string): Promise<WorktreeEntry[]> {
  const out = (await gitOut(['worktree', 'list', '--porcelain'], root)) ?? '';
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), branch: null };
      entries.push(current);
    } else if (line.startsWith('branch ') && current !== null) {
      current.branch = line.slice('branch '.length);
    }
  }
  return entries;
}

/**
 * Creates the worktree on a new branch without upstream. Idempotent across a crash at any
 * step: `checkNewWorktree` refuses an existing branch before the action starts, so a branch
 * found here was made by an earlier run of this action and is checked out as it is.
 */
export async function createWorktree(input: {
  root: string;
  task: string;
  branch: string;
  base: string;
}): Promise<{ path: string }> {
  const nameError = validateTaskName(input.task);
  if (nameError !== null) throw new Error(nameError);
  const path = worktreePath(input.root, input.task);

  const existing = (await listWorktrees(input.root)).find((w) => samePath(w.path, path));
  let args: string[];
  if (existing !== undefined) {
    if (existing.branch !== `refs/heads/${input.branch}`) {
      throw new Error(`The worktree ${input.task} exists on another branch.`);
    }
    if (existsSync(path)) return { path };
    // Registered but the folder is gone (crash, or deleted by hand): one `add --force`
    // reuses this entry and checks the branch out again. Never `git worktree prune`.
    args = ['worktree', 'add', '--quiet', '--force', path, input.branch];
  } else {
    const branchExists = await runGit(
      ['show-ref', '--verify', '--quiet', `refs/heads/${input.branch}`],
      { cwd: input.root },
    );
    // `worktree add -b` writes the branch before the checkout, so after a crash only the
    // branch may exist.
    args =
      branchExists.code === 0
        ? ['worktree', 'add', '--quiet', path, input.branch]
        : ['worktree', 'add', '--quiet', '--no-track', '-b', input.branch, path, input.base];
  }
  const res = await runGit(args, { cwd: input.root });
  if (res.code !== 0) {
    throw new Error(redactUrls(gitFailure('git worktree add', res)));
  }
  return { path };
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * True for a copy-list entry that may be copied from the main folder into a worktree: a
 * relative path without `..`, without `:` (a drive or an NTFS stream), not `.git` (it would
 * overwrite the worktree's `.git` link file) and not `.claude` or anything under
 * `.claude/worktrees` (a worktree inside a worktree).
 */
export function isSafeCopyEntry(entry: string): boolean {
  if (entry.trim() === '' || entry.includes(':')) return false;
  if (/^[\\/]/.test(entry) || isAbsolute(entry) || win32.isAbsolute(entry)) return false;
  const names: string[] = [];
  for (const segment of entry.split(/[\\/]/)) {
    if (segment === '' || segment === '.') continue;
    // Windows drops trailing dots and spaces, so `.git.` names `.git` and `.. ` names `..`.
    const name = segment.replace(/[. ]+$/, '').toLowerCase();
    if (name === '') return false;
    names.push(name);
  }
  if (names.length === 0 || names[0] === '.git') return false;
  if (names[0] === '.claude' && (names.length === 1 || names[1] === 'worktrees')) return false;
  return true;
}

/** Copies the project's list of ignored files from the main folder into a worktree. */
export async function copyIntoWorktree(
  root: string,
  worktree: string,
  list: readonly string[],
): Promise<{ copied: string[]; missing: string[]; refused: string[] }> {
  const copied: string[] = [];
  const missing: string[] = [];
  const refused: string[] = [];
  const realRoot = realpathSync.native(root);
  for (const entry of list) {
    const source = resolve(root, entry);
    if (!isSafeCopyEntry(entry) || !isInside(resolve(root), source)) {
      refused.push(entry);
      continue;
    }
    try {
      await stat(source);
    } catch {
      missing.push(entry);
      continue;
    }
    if (!isInside(realRoot, realpathSync.native(source))) {
      refused.push(entry);
      continue;
    }
    const target = resolve(worktree, entry);
    await mkdir(dirname(target), { recursive: true });
    await cp(source, target, { recursive: true, force: true, dereference: false });
    copied.push(entry);
  }
  return { copied, missing, refused };
}

export async function worktreeIsClean(path: string): Promise<boolean> {
  const res = await runGit(['status', '--porcelain', '--untracked-files=normal'], { cwd: path });
  return res.code === 0 && res.stdout.trim() === '';
}

const BUSY =
  /permission denied|ebusy|resource busy|being used by another process|invalid argument|directory not empty/i;

const WINDOWS_BUSY =
  'Windows could not delete the worktree folder. Close programs that have it open (an editor, a terminal or Explorer) and try again.';
const EMPTY_DIR_TRIES = 5;

/** True for an existing folder without any entry. */
export async function isEmptyFolder(path: string): Promise<boolean> {
  try {
    return (await readdir(path)).length === 0;
  } catch {
    return false;
  }
}

export interface RemoveWorktreeOptions {
  /** Deletes an empty folder; replaced in tests. */
  removeDir?: (path: string) => Promise<void>;
  retryMs?: number;
}

/**
 * Deletes the empty folder Windows can leave behind after `git worktree remove` (a process
 * still had it as its working directory), retrying briefly while it stays busy.
 */
async function removeEmptyFolder(
  path: string,
  options: RemoveWorktreeOptions,
): Promise<'removed' | { refused: string }> {
  const removeDir = options.removeDir ?? ((p: string) => rmdir(p));
  const retryMs = options.retryMs ?? 100;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await removeDir(path);
      return 'removed';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return 'removed';
      const busy = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
      if (!busy || attempt >= EMPTY_DIR_TRIES) return { refused: WINDOWS_BUSY };
      await new Promise((done) => setTimeout(done, retryMs));
    }
  }
}

/** Removes a clean worktree; never forces and never deletes the branch. Idempotent. */
export async function removeWorktree(
  root: string,
  path: string,
  options: RemoveWorktreeOptions = {},
): Promise<'removed' | { refused: string }> {
  if (!isInside(resolve(root, WORKTREES_DIR), resolve(path))) {
    return { refused: 'Orchtopus only removes worktrees under .claude/worktrees.' };
  }
  const registered = (await listWorktrees(root)).some((w) => samePath(w.path, path));
  if (!registered) {
    if (!existsSync(path)) return 'removed';
    // A remove that git finished but Windows could not complete: only the empty folder is left.
    if (await isEmptyFolder(path)) return removeEmptyFolder(path, options);
    return { refused: 'This folder is not a worktree of the repository.' };
  }
  if (!existsSync(path)) {
    // Partial remove (crash, or the folder was deleted by hand): drop only this entry's
    // metadata. Never `git worktree prune`, which would drop every stale worktree of the user.
    const res = await runGit(['worktree', 'remove', path], { cwd: root });
    if (res.code === 0) return 'removed';
    return { refused: redactUrls(gitFailure('git worktree remove', res)) };
  }
  if (!(await worktreeIsClean(path))) {
    return {
      refused:
        'The worktree has uncommitted changes or untracked files. Commit or remove them first.',
    };
  }
  const res = await runGit(['worktree', 'remove', path], { cwd: root });
  if (res.code === 0) return 'removed';
  const detail = redactUrls(res.stderr.trim());
  if (BUSY.test(detail)) {
    return { refused: WINDOWS_BUSY };
  }
  return { refused: redactUrls(gitFailure('git worktree remove', res)) };
}
