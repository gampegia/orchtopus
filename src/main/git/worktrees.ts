// Worktrees under `<repo>/.claude/worktrees/<task>`: name checks, the local
// exclude line, base resolution, create, copy of ignored files, clean check
// and remove. Outside the worktree folder this changes nothing in the
// repository except `.git/info/exclude` and the metadata `git worktree add`
// writes.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import {
  appendFile,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { validateTaskName } from '../../shared/task-name';
import { NetworkLinkError, realpathLocal } from '../paths/links';
import { gitFailure, gitOut, isAuthFailure, runGit } from './git';
import { refNameProblem } from './ref-names';
import { redactUrls } from '../../shared/redact';
import { samePath } from './repo-info';

export const WORKTREES_DIR = '.claude/worktrees';
const EXCLUDE_LINE = '/.claude/worktrees/';
export const FETCH_TIMEOUT_MS = 60_000;
/** A checkout of a large repository on a slow disk can pass the 30 s default. */
export const WORKTREE_ADD_TIMEOUT_MS = 120_000;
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
  const refProblem = refNameProblem('branch', branch);
  if (refProblem !== null) return refProblem;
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
  // Both names reach git as plain arguments: refused before any git call, also for a local base.
  const problem =
    (remote === null ? null : refNameProblem('remote', remote)) ??
    refNameProblem('branch', defaultBranch);
  if (problem !== null) return { base: '', fetchFailed: true, message: problem };
  if (useLocal || remote === null) return { base: defaultBranch, fetchFailed: false };
  const fetched = await runGit(
    ['fetch', '--no-tags', '--no-recurse-submodules', '--', remote, defaultBranch],
    {
      cwd: root,
      timeoutMs: FETCH_TIMEOUT_MS,
    },
  );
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

export interface WorktreeEntry {
  path: string;
  branch: string | null;
  /** The lock reason, `''` for a lock without reason, null when not locked. */
  locked: string | null;
  prunable: boolean;
}

/** `git worktree list --porcelain`: path, branch, lock (with its reason) and prunable. */
export async function listWorktrees(root: string): Promise<WorktreeEntry[]> {
  const out = (await gitOut(['worktree', 'list', '--porcelain'], root)) ?? '';
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = {
        path: line.slice('worktree '.length),
        branch: null,
        locked: null,
        prunable: false,
      };
      entries.push(current);
    } else if (current === null) {
      continue;
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length);
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.locked = line.slice('locked'.length).trim();
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.prunable = true;
    }
  }
  return entries;
}

/**
 * Deletes a branch only while it is unused: no worktree has it checked out and its reflog holds
 * one entry, its creation, so its tip is still the commit it was created from (no commit, no
 * reset). The delete is a compare-and-delete on that commit. Anything else, or a repository
 * without a reflog for it, keeps the branch.
 */
export async function deleteUnusedBranch(
  root: string,
  branch: string,
): Promise<'deleted' | 'kept'> {
  const ref = `refs/heads/${branch}`;
  if ((await listWorktrees(root)).some((entry) => entry.branch === ref)) return 'kept';
  const log = await gitOut(['reflog', 'show', '--format=%H', ref, '--'], root);
  const entries = log === null ? [] : log.split(/\r?\n/).filter((line) => line !== '');
  const created = entries[0];
  if (entries.length !== 1 || created === undefined || !/^[0-9a-f]{40,64}$/.test(created)) {
    return 'kept';
  }
  const res = await runGit(['update-ref', '--no-deref', '-d', ref, created], { cwd: root });
  return res.code === 0 ? 'deleted' : 'kept';
}

function lockedText(reason: string, path: string): string {
  const why = reason === '' ? '' : ` (${reason})`;
  return `The worktree is locked${why}. Unlock it with git worktree unlock "${path}", then try again.`;
}

function leadsOutside(path: string): string {
  return `The folder ${path} leads outside .claude/worktrees. Delete it by hand if you no longer need it.`;
}

/**
 * Repairs our own half-made worktree (a `worktree add` killed while initializing): checks the
 * folder's realpath, deletes the folder and unlocks the entry, so git can reuse or drop it.
 * The folder goes first: a busy folder keeps the lock, so the next attempt resumes here. The
 * caller has checked that the entry is locked, under `.claude/worktrees` and belongs to a
 * session that never started.
 */
async function clearHalfMade(
  root: string,
  path: string,
  options: RemoveWorktreeOptions,
): Promise<'cleared' | { refused: string }> {
  if (existsSync(path)) {
    if (!(await realInsideWorktrees(root, path))) return { refused: leadsOutside(path) };
    const deleted = await removeLeftFolder(path, options, true);
    if (deleted !== 'removed') return deleted;
  }
  const unlocked = await (options.runGit ?? runGit)(['worktree', 'unlock', path], { cwd: root });
  if (unlocked.code !== 0) {
    return { refused: redactUrls(gitFailure('git worktree unlock', unlocked)) };
  }
  return 'cleared';
}

/**
 * Creates the worktree on a new branch without upstream. Idempotent across a crash at any
 * step: `checkNewWorktree` refuses an existing branch before the action starts, so a branch
 * found here was made by an earlier run of this action and is checked out as it is.
 * `createdBranch` is true only when this call made the branch (`worktree add -b`).
 */
export async function createWorktree(
  input: {
    root: string;
    task: string;
    branch: string;
    base: string;
  },
  options: { runGit?: typeof runGit } = {},
): Promise<{ path: string; createdBranch: boolean }> {
  const nameError = validateTaskName(input.task);
  if (nameError !== null) throw new Error(nameError);
  const path = worktreePath(input.root, input.task);
  const run = options.runGit ?? runGit;

  const existing = (await listWorktrees(input.root)).find((w) => samePath(w.path, path));
  if (existing !== undefined && existing.locked !== null) {
    // A start runs only for a session that never started, so a locked entry at our own path
    // is an add killed while initializing (any reason: a localized git translates it). Checked
    // before the branch: the killed add may not have set HEAD yet. Afterwards the folder is
    // gone and the entry is handled like any registered entry without a folder.
    const cleared = await clearHalfMade(input.root, path, { runGit: run });
    if (cleared !== 'cleared') throw new Error(cleared.refused);
  }
  if (existing !== undefined && existsSync(path)) {
    if (existing.branch !== `refs/heads/${input.branch}`) {
      throw new Error(`The worktree ${input.task} exists on another branch.`);
    }
    // Registered and present: nothing to add. A marker cannot match a registered entry.
    return { path, createdBranch: false };
  }
  // A registered entry without a folder (crash, a repaired half-made add, or deleted by
  // hand): its HEAD means nothing, and `add --force` reuses the entry. Never
  // `git worktree prune`. `worktree add -b` writes the branch before the checkout, so after
  // a crash only the branch may exist, or not even that.
  const branchExists = await run(
    ['show-ref', '--verify', '--quiet', `refs/heads/${input.branch}`],
    { cwd: input.root },
  );
  const force = existing !== undefined ? ['--force'] : [];
  const args =
    branchExists.code === 0
      ? ['worktree', 'add', '--quiet', ...force, path, input.branch]
      : [
          'worktree',
          'add',
          '--quiet',
          ...force,
          '--no-track',
          '-b',
          input.branch,
          path,
          input.base,
        ];
  // A marker left from an earlier remove must never authorize deleting the new folder.
  await rm(await removalMarker(input.root, input.task), { force: true });
  const res = await run(args, { cwd: input.root, timeoutMs: WORKTREE_ADD_TIMEOUT_MS });
  if (res.code !== 0) {
    throw new Error(redactUrls(gitFailure('git worktree add', res)));
  }
  // True only when this call ran `worktree add -b`: a cancelled start may delete only that.
  return { path, createdBranch: branchExists.code !== 0 };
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
  let realRoot: string;
  try {
    realRoot = realpathLocal(root);
  } catch (error) {
    if (!(error instanceof NetworkLinkError)) throw error;
    throw new Error(
      error.kind === 'network'
        ? 'The project folder leads to a network location over a link, so no files were copied.'
        : 'A folder on the way to the project folder could not be read, so no files were copied.',
      { cause: error },
    );
  }
  for (const entry of list) {
    const source = resolve(root, entry);
    if (!isSafeCopyEntry(entry) || !isInside(resolve(root), source)) {
      refused.push(entry);
      continue;
    }
    // One call: it refuses a network link before anything opens its target and reports a
    // missing entry.
    let realSource: string;
    try {
      realSource = realpathLocal(source);
    } catch (error) {
      if (error instanceof NetworkLinkError) {
        refused.push(entry);
        continue;
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        missing.push(entry);
        continue;
      }
      throw error;
    }
    if (!isInside(realRoot, realSource)) {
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

/** At most this many ignored entries go into a refusal; the rest are only counted. */
export const IGNORED_LIST_LIMIT = 20;

/** The ignored entries a remove would delete: first entries, the count of the rest, a digest. */
export interface IgnoredList {
  entries: string[];
  more: number;
  digest: string;
}

/** sha256 hex of the sorted list joined by `\n`: what the user confirmed, compared at remove. */
export function ignoredDigest(entries: readonly string[]): string {
  return createHash('sha256')
    .update([...entries].sort().join('\n'))
    .digest('hex');
}

function ignoredList(sorted: readonly string[]): IgnoredList {
  return {
    entries: sorted.slice(0, IGNORED_LIST_LIMIT),
    more: Math.max(0, sorted.length - IGNORED_LIST_LIMIT),
    digest: ignoredDigest(sorted),
  };
}

/** A copy-list entry or a git path as a comparable key: `/` separated, no `.`, lower case. */
function pathKey(entry: string): string {
  return entry
    .split(/[\\/]/)
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/')
    .toLowerCase();
}

const COMPARE_CHUNK = 64 * 1024;

/** Git could not list the ignored files; the message says so and carries git's text. */
export class IgnoredListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IgnoredListError';
  }
}

/** The ignored list, or a refusal when git cannot produce it (never a throw to the route). */
async function ignoredOrRefusal(
  root: string,
  worktree: string,
  copyList: readonly string[],
  run: typeof runGit,
): Promise<string[] | { refused: string }> {
  try {
    return await listIgnoredForRemove(root, worktree, copyList, run);
  } catch (error) {
    if (error instanceof IgnoredListError) return { refused: error.message };
    throw error;
  }
}

/** Byte compare of two files of `size` bytes. The files are opened one after the other, and
 * whatever was opened is closed, so a failed open leaks no handle. Errors reach the caller. */
async function sameFileContent(a: string, b: string, size: number): Promise<boolean> {
  let fa: FileHandle | undefined;
  let fb: FileHandle | undefined;
  try {
    fa = await open(a, 'r');
    fb = await open(b, 'r');
    const ba = Buffer.alloc(COMPARE_CHUNK);
    const bb = Buffer.alloc(COMPARE_CHUNK);
    for (let position = 0; position < size; position += COMPARE_CHUNK) {
      const ra = await fa.read(ba, 0, COMPARE_CHUNK, position);
      const rb = await fb.read(bb, 0, COMPARE_CHUNK, position);
      if (ra.bytesRead !== rb.bytesRead) return false;
      if (!ba.subarray(0, ra.bytesRead).equals(bb.subarray(0, rb.bytesRead))) return false;
      if (ra.bytesRead === 0) return true;
    }
    return true;
  } finally {
    await fa?.close();
    await fb?.close();
  }
}

/**
 * True when `copy` has the same files, folders, links and bytes as `source`. Fails closed:
 * anything that cannot be read (a locked file, a denied folder, an entry gone mid-walk)
 * counts as changed, so the entry is listed and kept.
 */
async function sameTree(copy: string, source: string): Promise<boolean> {
  try {
    return await sameTreeOrThrow(copy, source);
  } catch {
    return false;
  }
}

async function sameTreeOrThrow(copy: string, source: string): Promise<boolean> {
  const [a, b] = await Promise.all([lstat(copy), lstat(source)]);
  if (a.isSymbolicLink() || b.isSymbolicLink()) {
    if (!a.isSymbolicLink() || !b.isSymbolicLink()) return false;
    return (await readlink(copy)) === (await readlink(source));
  }
  if (a.isFile() && b.isFile()) {
    return a.size === b.size && (await sameFileContent(copy, source, a.size));
  }
  if (a.isDirectory() && b.isDirectory()) {
    const [na, nb] = await Promise.all([readdir(copy), readdir(source)]);
    na.sort();
    nb.sort();
    if (na.length !== nb.length || na.some((name, i) => name !== nb[i])) return false;
    for (const name of na) {
      if (!(await sameTreeOrThrow(join(copy, name), join(source, name)))) return false;
    }
    return true;
  }
  return false;
}

/**
 * The ignored entries `git worktree remove` would delete, sorted, as git prints them (a folder
 * git shows as one line ends in `/`). Left out: entries that are, or lie under, a copy-list
 * entry and still equal the main folder's copy (Orchtopus made them). An ignored folder that
 * only holds a copy-list entry is listed as the folder. Throws `IgnoredListError` when git
 * cannot list them.
 */
export async function listIgnoredForRemove(
  root: string,
  worktree: string,
  copyList: readonly string[],
  run: typeof runGit = runGit,
): Promise<string[]> {
  // -z: paths are not quoted, so non-ASCII names come through as they are.
  const res = await run(
    ['status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=normal'],
    { cwd: worktree },
  );
  if (res.code !== 0) {
    throw new IgnoredListError(
      `Git could not list the ignored files in the worktree, so nothing was removed. ${redactUrls(gitFailure('git status', res))}`,
    );
  }
  const ignored: string[] = [];
  const fields = res.stdout.split('\0');
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i] ?? '';
    if (field.length < 4) continue;
    const x = field[0];
    const y = field[1];
    if (x === '!' && y === '!') ignored.push(field.slice(3));
    // Porcelain -z: a rename or copy in the index (X) or in the worktree (Y, an intent-to-add
    // file) is followed by one field with its source path, which has no status letters.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i += 1;
  }
  const copies = copyList.filter(isSafeCopyEntry).map(pathKey);
  const listed: string[] = [];
  for (const entry of ignored) {
    const key = pathKey(entry);
    const covered = copies.some((copy) => key === copy || key.startsWith(`${copy}/`));
    if (covered && (await sameTree(join(worktree, entry), join(root, entry)))) continue;
    listed.push(entry);
  }
  return listed.sort();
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
  | ({ kind: 'ignored' } & IgnoredList)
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
  /**
   * False only for a session that never started and whose worktree step never finished: its
   * locked entry is a killed add that the remove repairs. Default true, so any lock is refused.
   */
  started?: boolean;
  /** Runs the unlock and the `worktree remove`; replaced in tests. */
  runGit?: typeof runGit;
  /** The project's copy list: unchanged copies are not counted as ignored files. Default none. */
  copyList?: readonly string[];
  /**
   * The digest of the ignored list the user confirmed. The remove goes on only when the list
   * found now has this digest; default null, so any ignored file refuses the remove.
   */
  deleteIgnored?: { digest: string } | null;
}

/** A refusal; `ignored` is set when ignored files the user has not confirmed are in the way. */
export type RemoveRefusal = { refused: string; ignored?: IgnoredList };

export const IGNORED_FILES_MESSAGE =
  'The worktree holds files Git ignores, and removing it deletes them. Confirm the list to remove it with these files.';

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

async function registered(root: string, path: string): Promise<WorktreeEntry | undefined> {
  return (await listWorktrees(root)).find((w) => samePath(w.path, path));
}

async function isRegistered(root: string, path: string): Promise<boolean> {
  return (await registered(root, path)) !== undefined;
}

/**
 * The read-only check before a session stops: refuses what `removeWorktree` would refuse,
 * and reports a stuck remove (`resume-marked`) that `removeWorktree` will finish.
 */
export async function checkRemovable(
  root: string,
  path: string,
  input: { copyList: readonly string[]; started: boolean },
  // `runGit` runs the ignored-files listing; replaced in tests.
  options: Pick<RemoveWorktreeOptions, 'stat' | 'runGit'> = {},
): Promise<Removable> {
  if (!isInside(resolve(root, WORKTREES_DIR), resolve(path))) {
    return { kind: 'refused', message: OUTSIDE };
  }
  const entry = await registered(root, path);
  if (entry === undefined) {
    if (!existsSync(path) || (await isEmptyFolder(path))) return { kind: 'ok' };
    if (await markerMatches(root, path, options)) return { kind: 'resume-marked' };
    return { kind: 'refused', message: notAWorktree(path) };
  }
  if (entry.locked !== null) {
    if (input.started) return { kind: 'refused', message: lockedText(entry.locked, path) };
    if (existsSync(path) && !(await realInsideWorktrees(root, path))) {
      return { kind: 'refused', message: leadsOutside(path) };
    }
    return { kind: 'never-started' };
  }
  if (!existsSync(path)) return { kind: 'ok' };
  if (!(await worktreeIsClean(path))) return { kind: 'refused', message: DIRTY };
  const ignored = await ignoredOrRefusal(root, path, input.copyList, options.runGit ?? runGit);
  if (!Array.isArray(ignored)) return { kind: 'refused', message: ignored.refused };
  if (ignored.length > 0) return { kind: 'ignored', ...ignoredList(ignored) };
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
): Promise<'removed' | RemoveRefusal> {
  if (!isInside(resolve(root, WORKTREES_DIR), resolve(path))) {
    return { refused: OUTSIDE };
  }
  const done = async (
    result: 'removed' | { refused: string },
  ): Promise<'removed' | { refused: string }> => {
    if (result === 'removed') await deleteMarker(root, path);
    return result;
  };
  const entry = await registered(root, path);
  if (entry === undefined) {
    if (!existsSync(path)) return done('removed');
    // A remove that git finished but Windows could not complete: only the empty folder is left.
    if (await isEmptyFolder(path)) return done(await removeLeftFolder(path, options, false));
    if (await markerMatches(root, path, options)) {
      return done(await removeLeftFolder(path, options, true));
    }
    return { refused: notAWorktree(path) };
  }
  if (entry.locked !== null) {
    // Our own half-made worktree (never started): unlock and delete the folder, then the
    // partial-remove branch below drops the entry. Any other lock is the user's.
    if (options.started !== false) return { refused: lockedText(entry.locked, path) };
    const cleared = await clearHalfMade(root, path, options);
    if (cleared !== 'cleared') return cleared;
  }
  const run = options.runGit ?? runGit;
  if (!existsSync(path)) {
    // Partial remove (crash, or the folder was deleted by hand): drop only this entry's
    // metadata. Never `git worktree prune`, which would drop every stale worktree of the user.
    const res = await run(['worktree', 'remove', path], { cwd: root });
    if (res.code === 0) return done('removed');
    return { refused: redactUrls(gitFailure('git worktree remove', res)) };
  }
  if (!(await worktreeIsClean(path))) return { refused: DIRTY };
  // `git worktree remove` deletes ignored files without asking: only a confirmed list goes.
  const ignored = await ignoredOrRefusal(root, path, options.copyList ?? [], run);
  if (!Array.isArray(ignored)) return ignored;
  if (ignored.length > 0 && options.deleteIgnored?.digest !== ignoredDigest(ignored)) {
    return { refused: IGNORED_FILES_MESSAGE, ignored: ignoredList(ignored) };
  }
  await writeRemovalMarker(root, path, options);
  const res = await run(['worktree', 'remove', path], { cwd: root });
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
