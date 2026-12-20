// The detector's git facts (Task 8's DetectorGit) on the one git runner. Read-only calls only:
// `ls-files`, `symbolic-ref`, `config --get`, `config --get-all` and `config --get-regexp`. Any failure (not a
// repository, a timeout) is null, which the detector reads as "not known" and holds.
import type { DetectorGit } from '../../shared/detector/types';
import type { GitRunner } from './runner';

/** O: one git call, research section 7 "1.5 s per git call". */
const TIMEOUT_MS = 1500;

export function createDetectorGit(runner: GitRunner): DetectorGit {
  const run = async (cwd: string, args: readonly string[], what: string) => {
    try {
      return await runner.run(args, { cwd, timeoutMs: TIMEOUT_MS, label: `detector:${what}` });
    } catch {
      return { code: -1, stdout: '', stderr: '', timedOut: false };
    }
  };

  /** A single config value: the text, null when unset (exit 1); undefined when git failed. */
  async function configValue(cwd: string, key: string): Promise<string | null | undefined> {
    const res = await run(cwd, ['config', '-z', '--get', key], 'config');
    if (res.code === 1) return null;
    if (res.code !== 0) return undefined;
    return res.stdout.replace(/\0$/, '');
  }

  return {
    async hasTrackedBelow(cwd, path) {
      const res = await run(cwd, ['ls-files', '-z', '--', `:(literal)${path}`], 'ls-files');
      return res.code === 0 ? res.stdout !== '' : null;
    },

    async currentBranch(cwd) {
      const res = await run(cwd, ['symbolic-ref', '-q', '--short', 'HEAD'], 'symbolic-ref');
      if (res.code === 0) return { kind: 'branch', name: res.stdout.trim() };
      if (res.code === 1) return { kind: 'detached' };
      return null;
    },

    async upstreamBranch(cwd, branch) {
      const remote = await configValue(cwd, `branch.${branch}.remote`);
      const merge = await configValue(cwd, `branch.${branch}.merge`);
      if (remote === undefined || merge === undefined) return null;
      if (remote === null || merge === null) return '';
      const name = merge.replace(/^refs\/heads\//, '');
      return remote === '.' ? name : `${remote}/${name}`;
    },

    async pushDefault(cwd) {
      const val = await configValue(cwd, 'push.default');
      if (val === undefined) return null;
      return val ?? 'simple';
    },

    async aliases(cwd) {
      const res = await run(cwd, ['config', '-z', '--get-regexp', '^alias\\.'], 'aliases');
      if (res.code === 1) return {};
      if (res.code !== 0) return null;
      const out: Record<string, string> = {};
      // -z: each entry is `<key>\n<value>\0`; a key without a value has no newline.
      for (const entry of res.stdout.split('\0')) {
        if (entry === '') continue;
        const nl = entry.indexOf('\n');
        const key = nl === -1 ? entry : entry.slice(0, nl);
        if (!key.toLowerCase().startsWith('alias.')) continue;
        out[key.slice('alias.'.length)] = nl === -1 ? '' : entry.slice(nl + 1);
      }
      return out;
    },

    async pushOptions(cwd) {
      // M3 wave 1 (C1): read within the M2 spec 3.7 git budget; any failure is `unreadable`.
      const res = await run(cwd, ['config', '-z', '--get-all', 'push.pushOption'], 'push-option');
      if (res.code === 1) return [];
      if (res.code !== 0) return 'unreadable';
      return res.stdout.split('\0').filter((v) => v !== '');
    },
  };
}
