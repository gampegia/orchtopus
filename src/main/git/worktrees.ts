// Worktrees under `<repo>/.claude/worktrees/<task>`: name checks, the local
// exclude line, base resolution, create, copy of ignored files, clean check
// and remove. Outside the worktree folder this changes nothing in the
// repository except `.git/info/exclude` and the metadata `git worktree add`
// writes.
import { existsSync, realpathSync } from 'node:fs';
import {
  appendFile,
  cp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { validateTaskName } from '../../shared/task-name';
import { gitFailure, gitOut, isAuthFailure, runGit } from './git';
import { redactUrls } from './remote-url';
import { samePath } from './repo-info';

export const WORKTREES_DIR = '.claude/worktrees';
const EXCLUDE_LINE = '/.claude/worktrees/';
export const FETCH_TIMEOUT_MS = 60_000;
/** Added to a fetch failure when git could not log in without a prompt (GCM_INTERACTIVE=never). */
const SIGN_IN_HINT = 'Sign in with git in a terminal, then try again.';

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
      message: isAuthFailure(fetched.stderr) ? `${failure} ${SIGN_IN_HINT}` : failure,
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
    // Registered and present: nothing to add. A marker cannot match a registered entry.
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
  // A marker left from an earlier remove must never authorize deleting the new folder.
  await rm(await removalMarker(input.root, input.task), { force: true });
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
const DIRTY =
  'The worktree has uncommitted changes or untracked files. Commit or remove them first.';
const OUTSIDE = 'Orchtopus only removes worktrees under .claude/worktrees.';
const FOLDER_TRIES = 5;

function notAWorktree(path: string): string {
  return `The folder ${path} is not a worktree of the repository. Delete it by hand if you no longer need it.`;
}

/** What `session-service.remove` checks, read-only, before it stops the session. */
export type Removable =
  | { kind: 'ok' }
  | { kind: 'refused'; message: string }
  | { kind: 'ignored'; entries: string[]; more: number; digest: string }
  | { kind: 'resume-marked' }
  | { kind: 'never-started' };

/** The identity of a folder: NTFS file index and creation time. */
export interface FolderIdentity {
  ino: bigint;
  birthtimeMs: bigint;
}

export interface RemoveWorktreeOptions {
  /** Deletes a folder (recursive for a stuck folder); replaced in tests. */
  removeDir?: (path: string) => Promise<void>;
  retryMs?: number;
  /** Reads a folder's identity; replaced in tests. */
  stat?: (path: string) => Promise<FolderIdentity>;
}

/** Written before `git worktree remove`: proves which folder Orchtopus was removing. */
interface RemovalMarker {
  adminId: string;
  /** For diagnosis when a user reads the marker; not part of the match (an unregistered folder has no readable HEAD). */
  head: string;
  folder: { ino: string; birthtimeMs: string };
}

function isRemovalMarker(value: unknown): value is RemovalMarker {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as { adminId?: unknown; folder?: unknown };
  if (typeof v.adminId !== 'string') return false;
  if (typeof v.folder !== 'object' || v.folder === null) return false;
  const f = v.folder as { ino?: unknown; birthtimeMs?: unknown };
  return typeof f.ino === 'string' && typeof f.birthtimeMs === 'string';
}

async function folderIdentity(path: string): Promise<FolderIdentity> {
  const s = await stat(path, { bigint: true });
  return { ino: s.ino, birthtimeMs: s.birthtimeMs };
}

async function commonDir(root: string): Promise<string> {
  const dir = await gitOut(['rev-parse', '--git-common-dir'], root);
  if (dir === null || dir === '') throw new Error('Git could not locate the .git folder.');
  return resolve(root, dir);
}

/** Path of the marker for `task`: `<git-common-dir>/orchtopus-removing/<task>`. */
export async function removalMarker(root: string, task: string): Promise<string> {
  return join(await commonDir(root), 'orchtopus-removing', task);
}

/** The admin id a worktree's `.git` file names (`gitdir: <common>/worktrees/<id>`), else null. */
async function adminIdOf(worktree: string): Promise<{ id: string; gitdir: string } | null> {
  let text: string;
  try {
    text = await readFile(join(worktree, '.git'), 'utf8');
  } catch {
    return null;
  }
  const match = /^gitdir: (.+)$/m.exec(text);
  if (match === null) return null;
  const gitdir = resolve(worktree, (match[1] ?? '').trim());
  return { id: basename(gitdir), gitdir };
}

/** Records the folder about to be removed, before git runs (decision logged before it runs). */
export async function writeRemovalMarker(
  root: string,
  path: string,
  options: Pick<RemoveWorktreeOptions, 'stat'> = {},
): Promise<void> {
  const admin = await adminIdOf(path);
  if (admin === null) throw new Error(`${path} has no .git file.`);
  const head = (await gitOut(['rev-parse', '--verify', '--quiet', 'HEAD'], path)) ?? '';
  const id = await (options.stat ?? folderIdentity)(path);
  const marker: RemovalMarker = {
    adminId: admin.id,
    head,
    folder: { ino: id.ino.toString(), birthtimeMs: id.birthtimeMs.toString() },
  };
  const file = await removalMarker(root, basename(path));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(marker), 'utf8');
}

async function deleteMarker(root: string, path: string): Promise<void> {
  await rm(await removalMarker(root, basename(path)), { force: true });
}

/** True when the folder's realpath is still inside `<root>/.claude/worktrees` (no junction). */
async function realInsideWorktrees(root: string, path: string): Promise<boolean> {
  try {
    return isInside(await realpath(resolve(root, WORKTREES_DIR)), await realpath(path));
  } catch {
    return false;
  }
}

/**
 * True when an unregistered, non-empty folder is the one Orchtopus was removing. Git deletes
 * the folder before the admin dir and stops at the first busy entry, so a stuck remove
 * leaves neither HEAD nor, usually, the `.git` file: on git for Windows, a busy working
 * directory or a locked file made `git worktree remove` exit 255 after it had deleted the
 * `.git` file (it sorts first) and the admin dir. The folder's identity is the proof instead.
 * Measured on NTFS only: a recreated folder gets a new ino and its birthtime is not
 * tunnelled. Other file systems are unmeasured. An ino or birthtime of 0 never matches.
 */
async function markerMatches(
  root: string,
  path: string,
  options: Pick<RemoveWorktreeOptions, 'stat'>,
): Promise<boolean> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(await removalMarker(root, basename(path)), 'utf8'));
  } catch {
    return false;
  }
  if (!isRemovalMarker(parsed)) return false;
  const marker = parsed;
  if (marker.adminId === '' || marker.adminId !== basename(marker.adminId)) return false;
  const adminDir = join(await commonDir(root), 'worktrees', marker.adminId);
  if (existsSync(adminDir)) return false;
  if (!(await realInsideWorktrees(root, path))) return false;
  let id: FolderIdentity;
  try {
    id = await (options.stat ?? folderIdentity)(path);
  } catch {
    return false;
  }
  // Measured on NTFS: a folder deleted and made again under the same name gets a new ino (the
  // MFT sequence number is bumped), and its birthtime is not tunnelled. FAT, exFAT, ReFS and
  // network drives are not measured (backlog); a 0 there never matches, and `createWorktree`
  // deleting a stale marker before `add` is the second guard.
  if (id.ino === 0n || id.birthtimeMs === 0n) return false;
  if (marker.folder.ino !== id.ino.toString()) return false;
  if (marker.folder.birthtimeMs !== id.birthtimeMs.toString()) return false;
  if (existsSync(join(path, '.git'))) {
    const admin = await adminIdOf(path);
    if (admin === null || !samePath(admin.gitdir, adminDir)) return false;
  }
  return true;
}

/** True for an existing folder without any entry. */
export async function isEmptyFolder(path: string): Promise<boolean> {
  try {
    return (await readdir(path)).length === 0;
  } catch {
    return false;
  }
}

/**
 * Deletes a folder Windows left behind after git unregistered the worktree, retrying
 * briefly while it stays busy. `recursive` only for a folder proven by the marker.
 */
async function removeLeftFolder(
  path: string,
  options: RemoveWorktreeOptions,
  recursive: boolean,
): Promise<'removed' | { refused: string }> {
  const removeDir =
    options.removeDir ??
    ((p: string) => (recursive ? rm(p, { recursive: true, force: false }) : rmdir(p)));
  const retryMs = options.retryMs ?? 100;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await removeDir(path);
      return 'removed';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return 'removed';
      const busy = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
      // Only a busy folder is retried; any other error has an unknown cause.
      if (!busy)
        return {
          refused: `Could not delete ${path} (${code ?? 'unknown error'}). Delete it by hand.`,
        };
      if (attempt >= FOLDER_TRIES) return { refused: WINDOWS_BUSY };
      await new Promise((done) => setTimeout(done, retryMs));
    }
  }
}

async function isRegistered(root: string, path: string): Promise<boolean> {
  return (await listWorktrees(root)).some((w) => samePath(w.path, path));
}

/**
 * The read-only check before a session stops: refuses what `removeWorktree` would refuse,
 * and reports a stuck remove (`resume-marked`) that `removeWorktree` will finish.
 */
export async function checkRemovable(
  root: string,
  path: string,
  // Read by the never-started and ignored-files checks.
  _input: { copyList: readonly string[]; started: boolean },
  options: Pick<RemoveWorktreeOptions, 'stat'> = {},
): Promise<Removable> {
  if (!isInside(resolve(root, WORKTREES_DIR), resolve(path))) {
    return { kind: 'refused', message: OUTSIDE };
  }
  if (!(await isRegistered(root, path))) {
    if (!existsSync(path) || (await isEmptyFolder(path))) return { kind: 'ok' };
    if (await markerMatches(root, path, options)) return { kind: 'resume-marked' };
    return { kind: 'refused', message: notAWorktree(path) };
  }
  if (!existsSync(path)) return { kind: 'ok' };
  if (!(await worktreeIsClean(path))) return { kind: 'refused', message: DIRTY };
  return { kind: 'ok' };
}

/**
 * Removes a clean worktree; never forces and never deletes the branch. Idempotent across a
 * crash at any point: before git runs, a marker records the folder; a folder git already
 * unregistered is finished only when the marker proves it; the marker goes on `'removed'`.
 */
export async function removeWorktree(
  root: string,
  path: string,
  options: RemoveWorktreeOptions = {},
): Promise<'removed' | { refused: string }> {
  if (!isInside(resolve(root, WORKTREES_DIR), resolve(path))) {
    return { refused: OUTSIDE };
  }
  const done = async (
    result: 'removed' | { refused: string },
  ): Promise<'removed' | { refused: string }> => {
    if (result === 'removed') await deleteMarker(root, path);
    return result;
  };
  if (!(await isRegistered(root, path))) {
    if (!existsSync(path)) return done('removed');
    // A remove that git finished but Windows could not complete: only the empty folder is left.
    if (await isEmptyFolder(path)) return done(await removeLeftFolder(path, options, false));
    if (await markerMatches(root, path, options)) {
      return done(await removeLeftFolder(path, options, true));
    }
    return { refused: notAWorktree(path) };
  }
  if (!existsSync(path)) {
    // Partial remove (crash, or the folder was deleted by hand): drop only this entry's
    // metadata. Never `git worktree prune`, which would drop every stale worktree of the user.
    const res = await runGit(['worktree', 'remove', path], { cwd: root });
    if (res.code === 0) return done('removed');
    return { refused: redactUrls(gitFailure('git worktree remove', res)) };
  }
  if (!(await worktreeIsClean(path))) return { refused: DIRTY };
  await writeRemovalMarker(root, path, options);
  const res = await runGit(['worktree', 'remove', path], { cwd: root });
  if (res.code === 0) return done('removed');
  // A busy folder keeps the marker: the next attempt finishes a folder git already
  // unregistered.
  if (BUSY.test(res.stderr)) {
    return { refused: WINDOWS_BUSY };
  }
  // Any other failure: while the entry is still registered git removed nothing, so the marker
  // goes and cannot authorize a later delete of files added since.
  if (await isRegistered(root, path)) await deleteMarker(root, path);
  return { refused: redactUrls(gitFailure('git worktree remove', res)) };
}
