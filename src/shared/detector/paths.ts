// Path facts for the detector (spec 3.3): Git Bash paths become Windows paths, and a target is
// compared by its real path, so a junction, symlink or 8.3 name cannot make a folder outside
// the worktree look like one inside it (Review Focus 4).
import { lstatSync, realpathSync } from 'node:fs';
import { win32 } from 'node:path';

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

/** The real path of `path`, found on its longest existing parent; never throws. */
export function realPathOf(path: string): string {
  const rest: string[] = [];
  let current = win32.resolve(path);
  for (;;) {
    try {
      return win32.join(realpathSync.native(current), ...rest.reverse());
    } catch {
      const parent = win32.dirname(current);
      if (parent === current) return win32.resolve(path);
      rest.push(win32.basename(current));
      current = parent;
    }
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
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
 * `~user`, the place is unknown and the path counts as outside the worktree.
 */
export function describePath(
  word: string,
  cwd: string,
  worktree: string,
  home?: string,
): PathFacts {
  if (word.startsWith('~')) {
    const own = word === '~' || /^~[\\/]/.test(word);
    if (!own || home === undefined) {
      const resolved = win32.resolve(cwd, toWindowsPath(word));
      return { resolved, real: resolved, inside: false, viaLink: false };
    }
    return describePath(home + word.slice(1), cwd, worktree);
  }
  const resolved = win32.resolve(cwd, toWindowsPath(word));
  const real = realPathOf(resolved);
  const realWorktree = realPathOf(worktree);

  // Walk the resolved path from the root; a link counts once its parent is in the worktree.
  let viaLink = false;
  const root = win32.parse(resolved).root;
  const parts = resolved
    .slice(root.length)
    .split('\\')
    .filter((p) => p !== '');
  let current = root;
  for (const part of parts) {
    const next = win32.join(current, part);
    if (isInside(realPathOf(current), realWorktree) && isLink(next)) {
      viaLink = true;
      break;
    }
    current = next;
  }

  return { resolved, real, inside: isInside(real, realWorktree), viaLink };
}
