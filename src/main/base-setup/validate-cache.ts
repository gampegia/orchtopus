// An in-memory cache of `claude plugin validate <installPath> --json` (finding F1). A start ran
// the same validates up to three times; each costs about a second. Security rule: the cache can
// never admit a plugin whose content changed. It keys on the resolved install path, the Claude
// Code version and a sha256 of the plugin folder tree (relative paths and file bytes, sorted),
// and it does not cache at all when any of these cannot be pinned down: an unknown version, a
// link, junction or other reparse point anywhere in the tree, a tree over the caps below, or a
// hash that fails. The tree is hashed before and after each run; only a run that saw the same
// tree both times, and whose output `decidingPatterns` accepts, is stored. App lifetime only.
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { decidingPatterns } from './fallback-c';

/** A plugin folder with more files than this is never cached (validated every time). */
export const VALIDATE_CACHE_MAX_FILES = 2000;
/** A plugin folder with more bytes than this is never cached (validated every time). */
export const VALIDATE_CACHE_MAX_BYTES = 20 * 1024 * 1024;

export interface TreeLimits {
  maxFiles: number;
  maxBytes: number;
}

const DEFAULT_LIMITS: TreeLimits = {
  maxFiles: VALIDATE_CACHE_MAX_FILES,
  maxBytes: VALIDATE_CACHE_MAX_BYTES,
};

/** Thrown inside the walk when the tree must not be cached. */
class NotCacheable extends Error {}

function samePath(a: string, b: string): boolean {
  const x = resolve(a);
  const y = resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * The sha256 of a plugin folder tree, or null when it must not be cached: the folder is missing,
 * not a folder or itself a link, any entry inside is a link, a junction or another reparse point
 * (its real path differs from its path under the root's real path), an entry is neither file nor
 * folder, the tree exceeds `limits`, or anything fails while reading.
 */
export async function hashPluginTree(
  root: string,
  limits: TreeLimits = DEFAULT_LIMITS,
): Promise<string | null> {
  try {
    const entries: { rel: string; abs: string; dir: boolean }[] = [];
    let files = 0;
    let bytes = 0;
    const check = async (abs: string): Promise<{ dir: boolean; size: number }> => {
      const stat = await lstat(abs);
      if (stat.isSymbolicLink()) throw new NotCacheable();
      if (!stat.isDirectory() && !stat.isFile()) throw new NotCacheable();
      if (!samePath(await realpath(abs), abs)) throw new NotCacheable();
      return { dir: stat.isDirectory(), size: stat.size };
    };
    const walk = async (dir: string, rel: string): Promise<void> => {
      for (const name of await readdir(dir)) {
        const abs = join(dir, name);
        const path = rel === '' ? name : `${rel}/${name}`;
        const { dir: isDir, size } = await check(abs);
        entries.push({ rel: path, abs, dir: isDir });
        if (isDir) {
          await walk(abs, path);
          continue;
        }
        files += 1;
        bytes += size;
        if (files > limits.maxFiles || bytes > limits.maxBytes) throw new NotCacheable();
      }
    };
    // The root itself must not be a link; its path may still differ from its real path (an 8.3
    // short name, a subst drive or a link in a parent folder), so the walk starts at the real
    // path and each entry is compared with its place under it.
    const rootStat = await lstat(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
    await walk(await realpath(root), '');
    entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    const hash = createHash('sha256');
    for (const entry of entries) {
      if (entry.dir) {
        hash.update(`d\0${entry.rel}\0`);
        continue;
      }
      const data = await readFile(entry.abs);
      hash.update(`f\0${entry.rel}\0${String(data.length)}\0`);
      hash.update(data);
    }
    return hash.digest('hex');
  } catch {
    return null;
  }
}

export interface ValidateCacheDeps {
  /** Runs `claude plugin validate <installPath> --json` in `cwd`; throws on a failed run. */
  run: (installPath: string, cwd: string) => Promise<string>;
  /** Default `hashPluginTree`; null or a throw means: do not cache. */
  hashTree?: (root: string, limits: TreeLimits) => Promise<string | null>;
  limits?: TreeLimits;
}

/** Validate with the cache; `version` is the Claude Code version read for this pass (or null). */
export type CachedValidate = (
  installPath: string,
  cwd: string,
  version: string | null,
) => Promise<string>;

function accepted(output: string): boolean {
  try {
    return decidingPatterns(JSON.parse(output.replace(/^\uFEFF/, '')) as unknown) !== null;
  } catch {
    return false;
  }
}

export function createValidateCache(deps: ValidateCacheDeps): CachedValidate {
  const limits = deps.limits ?? DEFAULT_LIMITS;
  const hashTree = deps.hashTree ?? hashPluginTree;
  /** One entry per resolved install path: the newest stable result. */
  const stored = new Map<string, { key: string; output: string }>();
  const inFlight = new Map<string, Promise<{ output: string; stable: boolean }>>();

  const safeHash = async (path: string): Promise<string | null> => {
    try {
      return await hashTree(path, limits);
    } catch {
      return null;
    }
  };

  return async (installPath, cwd, version) => {
    // A relative path would depend on the process's folder: never cached.
    if (version === null || !isAbsolute(installPath)) return deps.run(installPath, cwd);
    const path = resolve(installPath);
    const before = await safeHash(path);
    if (before === null) return deps.run(installPath, cwd);
    const key = JSON.stringify([version, before]);
    const hit = stored.get(path);
    if (hit?.key === key) return hit.output;
    const fullKey = JSON.stringify([path, version, before]);
    const running = inFlight.get(fullKey);
    if (running !== undefined) {
      // Join only a run that saw this same tree throughout; any doubt validates again.
      const shared = await running.catch(() => null);
      if (shared?.stable === true) return shared.output;
      return deps.run(installPath, cwd);
    }
    const run = (async () => {
      const output = await deps.run(installPath, cwd);
      const stable = (await safeHash(path)) === before;
      if (stable && accepted(output)) stored.set(path, { key, output });
      return { output, stable };
    })();
    inFlight.set(fullKey, run);
    try {
      return (await run).output;
    } finally {
      inFlight.delete(fullKey);
    }
  };
}
