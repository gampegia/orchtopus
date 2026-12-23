// A DetectorGit for tests that runs the real git (Task 9 builds the product one on the git
// runner). Node-only and starts processes, so every test that imports it is a process test.
import { spawnSync } from 'node:child_process';
import type { DetectorGit } from '../types';

interface Run {
  code: number | null;
  stdout: string;
}

function git(cwd: string, args: readonly string[]): Run {
  const result = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  if (result.error !== undefined) return { code: null, stdout: '' };
  return { code: result.status, stdout: result.stdout };
}

export interface RecordingGit extends DetectorGit {
  readonly calls: string[];
}

export function realGit(): RecordingGit {
  const calls: string[] = [];
  return {
    calls,
    hasTrackedBelow(cwd, path) {
      calls.push('hasTrackedBelow');
      const run = git(cwd, ['ls-files', '--', path]);
      return Promise.resolve(run.code === 0 ? run.stdout.trim() !== '' : null);
    },
    currentBranch(cwd) {
      calls.push('currentBranch');
      const run = git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD']);
      if (run.code === 0) return Promise.resolve({ kind: 'branch', name: run.stdout.trim() });
      if (run.code === 1) return Promise.resolve({ kind: 'detached' });
      return Promise.resolve(null);
    },
    upstreamBranch(cwd, branch) {
      calls.push('upstreamBranch');
      const remote = git(cwd, ['config', '--get', `branch.${branch}.remote`]);
      const merge = git(cwd, ['config', '--get', `branch.${branch}.merge`]);
      if (remote.code !== 0 && remote.code !== 1) return Promise.resolve(null);
      if (merge.code !== 0 && merge.code !== 1) return Promise.resolve(null);
      if (remote.code === 1 || merge.code === 1) return Promise.resolve('');
      const name = merge.stdout.trim().replace(/^refs\/heads\//, '');
      const r = remote.stdout.trim();
      return Promise.resolve(r === '.' ? name : `${r}/${name}`);
    },
    pushDefault(cwd) {
      calls.push('pushDefault');
      const run = git(cwd, ['config', '--get', 'push.default']);
      if (run.code === 0) return Promise.resolve(run.stdout.trim());
      if (run.code === 1) return Promise.resolve('simple');
      return Promise.resolve(null);
    },
    aliases(cwd) {
      calls.push('aliases');
      const run = git(cwd, ['config', '--get-regexp', '^alias\\.']);
      if (run.code === 1) return Promise.resolve({});
      if (run.code !== 0) return Promise.resolve(null);
      const out: Record<string, string> = {};
      for (const line of run.stdout.split(/\r?\n/)) {
        const m = /^alias\.(\S+) ?(.*)$/.exec(line);
        if (m !== null) out[m[1] ?? ''] = m[2] ?? '';
      }
      return Promise.resolve(out);
    },
    pushOptions(cwd) {
      calls.push('pushOptions');
      const run = git(cwd, ['config', '-z', '--get-all', 'push.pushOption']);
      if (run.code === 1) return Promise.resolve([]);
      if (run.code !== 0) return Promise.resolve('unreadable');
      return Promise.resolve(run.stdout.split('\0').filter((v) => v !== ''));
    },
  };
}
