// Adapter from the central spawn registry (`spawnFile('git', ...)`) to `GitRunner`'s `GitExec`.
import { spawnFile } from '../process/spawn';
import type { GitExec } from './runner';

/** Executes git through the central spawn registry, mapping outcomes to `GitExecResult`. */
export const spawnGitExec: GitExec = async (req) => {
  const outcome = await spawnFile('git', {
    file: req.file,
    args: req.args,
    cwd: req.cwd,
    extraEnv: req.extraEnv,
    timeoutMs: req.timeoutMs,
    maxBuffer: req.maxBuffer,
  });
  switch (outcome.kind) {
    case 'exit':
      return {
        code: outcome.code,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        timedOut: false,
        notFound: false,
      };
    case 'timeout':
      return {
        code: null,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        timedOut: true,
        notFound: false,
      };
    case 'not-found':
      return { code: null, stdout: '', stderr: '', timedOut: false, notFound: true };
    case 'failed':
      return {
        code: null,
        stdout: outcome.stdout,
        stderr: outcome.stderr || outcome.error.message,
        timedOut: false,
        notFound: false,
      };
  }
};
