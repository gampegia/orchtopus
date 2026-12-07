// Runs git with an argument array (never a shell), the spawn registry's clean child
// environment and the hardened git runner posture. A non-zero exit is a result, not an
// error; only a missing git or a missing working folder rejects.
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findExeOnPath } from '../exe-on-path';
import { spawnFile } from '../process/spawn';
import { DEFAULT_GIT_TIMEOUT_MS, GitMissingError } from './git-constants';
import { createGitRunner, ensureEmptyDir, type GitExec, type GitRunner } from './runner';

export {
  DEFAULT_GIT_TIMEOUT_MS,
  FolderMissingError,
  GIT_CONFIG_ARGS,
  GitMissingError,
} from './git-constants';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** An exit code for messages: Windows status codes (0xC0000000 and up) in hex, others in decimal. */
export function describeExit(code: number): string {
  if (code >= 0xc0000000) return `0x${code.toString(16).toUpperCase().padStart(8, '0')}`;
  return String(code);
}

/** "<what> failed: <stderr>", or the exit code when git wrote nothing to stderr. */
export function gitFailure(what: string, res: GitResult): string {
  const detail = res.stderr.trim();
  return `${what} failed: ${detail === '' ? `git exited with code ${describeExit(res.code)}` : detail}`;
}

// Under LC_ALL=C: git's own prompt refusals (GIT_TERMINAL_PROMPT=0), a rejected login, and
// Git Credential Manager refusing a dialog (GCM_INTERACTIVE=never).
const AUTH_FAILURE =
  /could not read (Username|Password) for|terminal prompts disabled|Authentication failed for|user interactivity has been disabled/i;

/** True when git's stderr says the remote needs a login that could not be given without a prompt. */
export function isAuthFailure(stderr: string): boolean {
  return AUTH_FAILURE.test(stderr);
}

/**
 * The first git.exe in an absolute PATH entry. Empty, "." and relative entries are skipped: a
 * bare `git` would let libuv run a git.exe from the repository's own folder (it searches the
 * child's cwd before PATH), and a relative entry would do the same.
 */
export function findGitOnPath(
  pathValue: string,
  exists: (file: string) => boolean = existsSync,
): string | null {
  return findExeOnPath('git', pathValue, exists);
}

let resolvedGit: string | null = null;

/** The absolute git path, looked up once; null (and looked up again next time) when missing. */
function gitExecutable(): string | null {
  if (process.platform !== 'win32') return 'git';
  resolvedGit ??= findGitOnPath(process.env['PATH'] ?? '');
  return resolvedGit;
}

/** Builds a `GitExec` backed by the process spawn registry (`spawnFile('git', ...)`). */
function spawnGitExec(): GitExec {
  return async (req) => {
    const outcome = await spawnFile('git', {
      file: req.file,
      args: req.args,
      cwd: req.cwd,
      timeoutMs: req.timeoutMs,
      maxBuffer: req.maxBuffer,
      extraEnv: req.extraEnv,
      ...(req.allowLazyFetch === true ? { allowLazyFetch: true } : {}),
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
        throw outcome.error;
    }
  };
}

let fallbackHooksDir: string | null = null;
let cachedRunner: { exe: string; hooksDir: string; runner: GitRunner } | null = null;

async function gitRunner(exe: string): Promise<GitRunner> {
  if (fallbackHooksDir === null || !existsSync(fallbackHooksDir)) {
    fallbackHooksDir = mkdtempSync(join(tmpdir(), 'orchtopus-nohooks-'));
  }
  const hooksDir = fallbackHooksDir;
  if (cachedRunner === null || cachedRunner.exe !== exe || cachedRunner.hooksDir !== hooksDir) {
    await ensureEmptyDir(hooksDir);
    cachedRunner = {
      exe,
      hooksDir,
      runner: createGitRunner({ exe, hooksDir, exec: spawnGitExec() }),
    };
  }
  return cachedRunner.runner;
}

export async function runGit(
  args: readonly string[],
  opts: { cwd: string; timeoutMs?: number },
): Promise<GitResult> {
  const exe = gitExecutable();
  if (exe === null) throw new GitMissingError();
  const runner = await gitRunner(exe);
  const res = await runner.run(args, {
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    label: args[0] ?? 'git',
  });
  return { code: res.code, stdout: res.stdout, stderr: res.stderr };
}

/** Runs git and returns trimmed stdout, or null on a non-zero exit. */
export async function gitOut(args: readonly string[], cwd: string): Promise<string | null> {
  const res = await runGit(args, { cwd });
  return res.code === 0 ? res.stdout.trim() : null;
}
