// Re-review N1 (spec 5.3 "Network paths"): a call whose folder is a network share must not make
// the detector read files there or run git there. The guard wraps the injected git and file
// system once per analysis: git in a network folder answers null (git failed, so the target is
// unknown and holds), a file read on a network path fails as a missing file would. A folder
// reached over a link to a share counts as a network path too (D2).
import { readFile } from 'node:fs/promises';
import { win32 } from 'node:path';
import { isNetworkOrLinked } from './paths';
import type { DetectorDeps, DetectorFs, DetectorGit } from './types';

const nodeFs: DetectorFs = {
  readFile: (path, encoding) => readFile(path, encoding),
  lstat: () => Promise.reject(new Error('lstat is not used through the guard')),
  realpath: () => Promise.reject(new Error('realpath is not used through the guard')),
};

function networkError(path: string): Error {
  return Object.assign(new Error(`a network path is not read: ${path}`), { code: 'ENOENT' });
}

/** Whether a path is remote, walked once per path (case-folded) for the guard's lifetime. */
type RemoteCheck = (path: string) => boolean;

/**
 * One cache per `guardNetwork`, which `analyze` calls once per classify: the answers live exactly
 * one analysis, during which the detector changes nothing on disk.
 */
function remoteCheck(): RemoteCheck {
  const seen = new Map<string, boolean>();
  return (path) => {
    const key = win32.resolve(path).toLowerCase();
    let remote = seen.get(key);
    if (remote === undefined) {
      remote = isNetworkOrLinked(path);
      seen.set(key, remote);
    }
    return remote;
  };
}

function guardGit(git: DetectorGit, isRemote: RemoteCheck): DetectorGit {
  const local = <T>(cwd: string, run: () => Promise<T>): Promise<T | null> =>
    isRemote(cwd) ? Promise.resolve(null) : run();
  return {
    hasTrackedBelow: (cwd, path) => local(cwd, () => git.hasTrackedBelow(cwd, path)),
    currentBranch: (cwd) => local(cwd, () => git.currentBranch(cwd)),
    upstreamBranch: (cwd, branch) => local(cwd, () => git.upstreamBranch(cwd, branch)),
    pushDefault: (cwd) => local(cwd, () => git.pushDefault(cwd)),
    aliases: (cwd) => local(cwd, () => git.aliases(cwd)),
    pushOptions: (cwd) =>
      isNetworkPath(cwd) ? Promise.resolve('unreadable' as const) : git.pushOptions(cwd),
  };
}

function guardFs(fs: DetectorFs, isRemote: RemoteCheck): DetectorFs {
  return {
    readFile: (path, encoding) =>
      isRemote(path) ? Promise.reject(networkError(path)) : fs.readFile(path, encoding),
    lstat: (path) => (isRemote(path) ? Promise.reject(networkError(path)) : fs.lstat(path)),
    realpath: (path) => (isRemote(path) ? Promise.reject(networkError(path)) : fs.realpath(path)),
  };
}

/** The deps with git and the file system kept off network paths. */
export function guardNetwork(deps: DetectorDeps): DetectorDeps {
  const isRemote = remoteCheck();
  return { ...deps, git: guardGit(deps.git, isRemote), fs: guardFs(deps.fs ?? nodeFs, isRemote) };
}
