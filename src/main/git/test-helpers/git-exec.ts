// Test helper: a GitExec that runs the real git for the runner, detector-git and blast tests.
// The product builds its GitExec from the spawn registry (Task 20); this one spawns directly, with
// the registry's git environment plus the runner's extraEnv and an own global config file, so a
// test never reads the shared file of git-isolation.global-setup.ts that parallel workers use.
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitEnv } from '../../child-env';
import type { GitExec } from '../runner';

/** A fresh global git config file in its own temp folder. */
export function ownGlobalConfig(text = '[user]\n\tname = Demo\n\temail = demo@example.test\n'): {
  dir: string;
  file: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'orchtopus-gitglobal-'));
  const file = join(dir, 'gitconfig');
  writeFileSync(file, text);
  return { dir, file };
}

export interface RecordedCall {
  args: readonly string[];
  cwd: string;
  extraEnv: Readonly<Record<string, string>>;
  timeoutMs: number;
  label: string;
}

/** A GitExec on the real git; every request is recorded in `calls`. */
export function realGitExec(globalConfig: string): GitExec & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const exec: GitExec = (req) => {
    calls.push({
      args: req.args,
      cwd: req.cwd,
      extraEnv: req.extraEnv,
      timeoutMs: req.timeoutMs,
      label: req.label,
    });
    return new Promise((resolve) => {
      execFile(
        req.file,
        [...req.args],
        {
          cwd: req.cwd,
          env: { ...gitEnv(), ...req.extraEnv, GIT_CONFIG_GLOBAL: globalConfig },
          windowsHide: true,
          timeout: req.timeoutMs,
          maxBuffer: req.maxBuffer,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ code: 0, stdout, stderr, timedOut: false, notFound: false });
            return;
          }
          const err = error as NodeJS.ErrnoException & { killed?: boolean; code?: unknown };
          if (err.code === 'ENOENT') {
            resolve({ code: null, stdout: '', stderr: '', timedOut: false, notFound: true });
            return;
          }
          const code = typeof err.code === 'number' ? err.code : null;
          resolve({ code, stdout, stderr, timedOut: err.killed === true, notFound: false });
        },
      );
    });
  };
  return Object.assign(exec, { calls });
}
