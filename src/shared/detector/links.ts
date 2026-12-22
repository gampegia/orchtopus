// Network-path link walk (spec 5.3). `realpath` opens its target, and opening a link that leads to a
// UNC share already contacts the host. So before any realpath the path is walked from the drive
// root down with `lstat` and `readlink`, and a link whose target is not a drive path is refused.
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { win32 } from 'node:path';

export interface LinkFs {
  /**
   * Null when the path does not exist (`ENOENT`, or `ENOTDIR` below a file). Any other failure
   * throws: a part that cannot be looked at is not shown to be missing.
   */
  lstat(path: string): { isSymbolicLink(): boolean } | null;
  readlink(path: string): string;
}

/**
 * Why the walk stopped: `network` when a link (or the path itself) leads off the drive,
 * `unreadable` when a part could not be looked at or a link not followed (an access-denied part,
 * an unreadable link, a chain too long or a cycle). Both hold; only the reason differs.
 */
export type LinkProblemKind = 'network' | 'unreadable';

export interface LinkProblem {
  /** The part where the walk stopped. */
  path: string;
  kind: LinkProblemKind;
}

/** A path that leads to a network location or a device over a link, or that cannot be read. */
export class NetworkLinkError extends Error {
  constructor(
    readonly link: string,
    readonly kind: LinkProblemKind = 'network',
  ) {
    super(
      kind === 'network'
        ? 'The path leads to a network location over a link.'
        : 'A part of the path could not be read.',
    );
    this.name = 'NetworkLinkError';
  }
}

const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
// `\\?\` (Win32 file namespace) and `\??\` (NT namespace; junction targets read back this way).
const NT_PREFIX = /^(?:\\\\\?\\|\\\?\?\\)/;
/** A link chain longer than this is refused, which also ends a cycle. */
const MAX_HOPS = 40;

const realFs: LinkFs = {
  lstat(path) {
    try {
      return lstatSync(path, { throwIfNoEntry: false }) ?? null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw error;
    }
  },
  readlink: (path) => readlinkSync(path),
};

/** True for `X:\...` and `X:/...`, also behind `\\?\` or `\??\`; false for UNC, device and relative paths. */
export function isLocalDrivePath(path: string): boolean {
  return DRIVE_PATH.test(path.replace(NT_PREFIX, ''));
}

/** True when the path itself is a symbolic link or a junction; false when it cannot be read. */
export function isLinkLike(path: string, fs: LinkFs = realFs): boolean {
  try {
    return fs.lstat(path)?.isSymbolicLink() ?? false;
  } catch {
    return false;
  }
}

/** Where a link at `link` leads, or null when that is not a drive path. */
function localTarget(link: string, raw: string): string | null {
  const prefixed = NT_PREFIX.test(raw);
  const text = raw.replace(NT_PREFIX, '');
  // `\\?\UNC\host\share` and `\\?\Volume{...}` are not drive paths, whatever follows the prefix.
  if (prefixed && !DRIVE_PATH.test(text)) return null;
  const target = win32.resolve(win32.dirname(link), text);
  return isLocalDrivePath(target) ? target : null;
}

/**
 * The first link on the way to `path` whose target is not a drive path, or null. Links to drive
 * paths are followed (a relative target is read against the link's folder), so a chain that
 * ends on the drive passes. A missing path has nothing to resolve and passes. A path that is
 * not a drive path itself is returned as it is.
 */
export function findNetworkLink(path: string, fs: LinkFs = realFs): string | null {
  return findLinkProblem(path, fs)?.path ?? null;
}

/** Where and why the walk of `findNetworkLink` stopped, or null when the path stays on the drive. */
export function findLinkProblem(path: string, fs: LinkFs = realFs): LinkProblem | null {
  const network = (at: string): LinkProblem => ({ path: at, kind: 'network' });
  const unreadable = (at: string): LinkProblem => ({ path: at, kind: 'unreadable' });
  // Without its prefix, `\\?\UNC\host\share` would read as a relative path and resolve under the
  // working folder. So a prefixed input that is not a drive path is returned as it is.
  if (NT_PREFIX.test(path) && !isLocalDrivePath(path)) return network(path);
  let current = win32.resolve(path.replace(NT_PREFIX, ''));
  if (!isLocalDrivePath(current)) return network(current);
  let hops = 0;
  for (;;) {
    const { root } = win32.parse(current);
    const segments = current
      .slice(root.length)
      .split('\\')
      .filter((s) => s !== '');
    let prefix = root;
    let next: string | null = null;
    for (const [i, segment] of segments.entries()) {
      prefix = win32.join(prefix, segment);
      let stat: ReturnType<LinkFs['lstat']>;
      try {
        stat = fs.lstat(prefix);
      } catch {
        // A part that cannot be looked at cannot be shown to stay on the drive.
        return unreadable(prefix);
      }
      if (stat === null) return null;
      if (!stat.isSymbolicLink()) continue;
      hops += 1;
      if (hops > MAX_HOPS) return unreadable(prefix);
      let target: string | null;
      try {
        target = localTarget(prefix, fs.readlink(prefix));
      } catch {
        // A link that cannot be read cannot be shown to stay on the drive.
        return unreadable(prefix);
      }
      if (target === null) return network(prefix);
      next = win32.join(target, ...segments.slice(i + 1));
      break;
    }
    if (next === null) return null;
    current = next;
  }
}

/** Seams for tests: the file system the walk reads and the realpath that runs after it. */
export interface RealpathDeps {
  fs?: LinkFs;
  realpath?: (path: string) => string;
}

/**
 * `realpath` for a local path: throws NetworkLinkError, without calling realpath, for a network
 * link or a part that cannot be read (its `kind` says which).
 */
export function realpathLocal(path: string, deps: RealpathDeps = {}): string {
  const problem = findLinkProblem(path, deps.fs);
  if (problem !== null) throw new NetworkLinkError(problem.path, problem.kind);
  const real = (deps.realpath ?? realpathSync.native)(path);
  if (!isLocalDrivePath(real)) throw new NetworkLinkError(real);
  return real;
}
