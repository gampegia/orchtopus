// Path facts for the detector (spec 3.3): Git Bash paths become Windows paths, and a target is
// compared by its real path, so a junction, symlink or 8.3 name cannot make a folder outside
// the worktree look like one inside it (Review Focus 4).
import { lstatSync, realpathSync } from 'node:fs';
import { win32 } from 'node:path';
import { findLinkProblem, type LinkFs, type LinkProblemKind } from './links';

export interface PathFacts {
  /** The target joined onto the cwd, without following links. */
  resolved: string;
  /** The real path: links and 8.3 names resolved on the longest existing parent. */
  real: string;
  /** The real path is the worktree or below it (compared without case). */
  inside: boolean;
  /** A part from the worktree down to the target is a symlink or junction. */
  viaLink: boolean;
}

/** `/c/x`, `/cygdrive/c/x` and `C:/x` become `C:\x`; every other slash becomes a backslash. */
export function toWindowsPath(word: string): string {
  const mount = /^\/(?:cygdrive\/)?([a-z])(?=\/|$)(.*)$/i.exec(word);
  if (mount !== null) {
    const rest = (mount[2] ?? '').replace(/\//g, '\\');
    return `${(mount[1] ?? '').toUpperCase()}:${rest === '' ? '\\' : rest}`;
  }
  const drive = /^([a-z]):(.*)$/i.exec(word);
  if (drive !== null) {
    return `${(drive[1] ?? '').toUpperCase()}:${(drive[2] ?? '').replace(/\//g, '\\')}`;
  }
  return word.replace(/\//g, '\\');
}

/**
 * A network path: `\\host\share`, `//host/share` or `\\?\UNC\host\share` (spec 5.3). The
 * detector never touches one: an SMB lookup can stall for seconds and can send credentials.
 * `\\?\C:\` and `\\.\C:\` are local.
 */
export function isNetworkPath(path: string): boolean {
  const w = path.replace(/\//g, '\\');
  if (/^\\\\[?.]\\unc\\/i.test(w)) return true;
  if (/^\\\\[?.]\\/.test(w)) return false;
  return w.startsWith('\\\\');
}

/**
 * A network path, or a path whose way leads off the drive over a link (D2): a worktree link to a
 * share is as remote as the share itself. Only `lstat` and `readlink` run, never a realpath. A
 * relative path is read against the process folder, so callers pass a resolved path.
 */
export function isNetworkOrLinked(path: string, fs?: LinkFs): boolean {
  return linkProblemOf(path, fs) !== null;
}

/**
 * Why `isNetworkOrLinked` holds for `path`: `network` for a network path or a link off the
 * drive, `unreadable` for a part on the way that cannot be read or a link that cannot be
 * followed; null when the path stays on the drive.
 */
export function linkProblemOf(path: string, fs?: LinkFs): LinkProblemKind | null {
  if (isNetworkPath(path)) return 'network';
  return findLinkProblem(path, fs)?.kind ?? null;
}

/** Real paths already resolved in one analysis, by resolved path in lower case. */
export type RealPathCache = Map<string, string>;

/** The real path of `path`, found on its longest existing parent; never throws. */
export function realPathOf(path: string, cache?: RealPathCache): string {
  const start = win32.resolve(path);
  const key = start.toLowerCase();
  const hit = cache?.get(key);
  if (hit !== undefined) return hit;
  if (isNetworkPath(start)) return start;
  const rest: string[] = [];
  let current = start;
  let real = start;
  for (;;) {
    try {
      real = win32.join(realpathSync.native(current), ...rest.reverse());
      break;
    } catch {
      const parent = win32.dirname(current);
      if (parent === current) break;
      rest.push(win32.basename(current));
      current = parent;
    }
  }
  cache?.set(key, real);
  return real;
}

/** Whether the path is a link; null when it does not exist (nothing below it can be one). */
function linkState(path: string): boolean | null {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return null;
  }
}

/** `child` is `parent` or below it; both real paths, compared without case. */
export function isInside(child: string, parent: string): boolean {
  const c = win32.normalize(child).toLowerCase().replace(/\\+$/, '');
  const p = win32.normalize(parent).toLowerCase().replace(/\\+$/, '');
  return c === p || c.startsWith(`${p}\\`);
}

/**
 * Facts about the path a word names. `~` and `~/x` are the home folder; without `home`, or for
 * `~user`, the place is unknown and the path counts as outside the worktree. Links are walked for
 * a network target before any realpath (spec D2): opening such a link already contacts the host.
 */
export function describePath(
  word: string,
  cwd: string,
  worktree: string,
  home?: string,
  cache?: RealPathCache,
  fs?: LinkFs,
): PathFacts {
  if (word.startsWith('~')) {
    const own = word === '~' || /^~[\\/]/.test(word);
    if (!own || home === undefined) {
      const resolved = win32.resolve(cwd, toWindowsPath(word));
      return { resolved, real: resolved, inside: false, viaLink: false };
    }
    return describePath(home + word.slice(1), cwd, worktree, undefined, cache, fs);
  }
  const resolved = win32.resolve(cwd, toWindowsPath(word));
  // A network path is never looked at: it counts as outside the worktree.
  if (isNetworkPath(resolved)) return { resolved, real: resolved, inside: false, viaLink: false };
  // A link on the way that leads off the drive is never opened: it counts as outside, over a link.
  if (findLinkProblem(resolved, fs) !== null) {
    return { resolved, real: resolved, inside: false, viaLink: true };
  }
  const real = realPathOf(resolved, cache);
  const realWorktree = realPathOf(worktree, cache);

  // Walk the resolved path from the root; a link counts once its parent is in the worktree.
  // The walk stops at the first part that does not exist: nothing below it can be a link.
  let viaLink = false;
  const root = win32.parse(resolved).root;
  const parts = resolved
    .slice(root.length)
    .split('\\')
    .filter((p) => p !== '');
  let current = root;
  for (const part of parts) {
    const next = win32.join(current, part);
    const link = linkState(next);
    if (link === null) break;
    if (link && isInside(realPathOf(current, cache), realWorktree)) {
      viaLink = true;
      break;
    }
    current = next;
  }

  return { resolved, real, inside: isInside(real, realWorktree), viaLink };
}
