// Runs git with an argument array (never a shell), the clean child
// environment and a fixed posture: no prompts, no askpass helpers, no optional
// locks, long paths on, English messages. A non-zero exit is a result, not an
// error; only a missing git or a missing working folder rejects.
import { existsSync } from 'node:fs';
import { findExeOnPath } from '../exe-on-path';
import { spawnFile } from '../process/spawn';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export const DEFAULT_GIT_TIMEOUT_MS = 30_000;

/** Config passed before every subcommand. An empty core.askPass keeps a configured helper from running. */
export const GIT_CONFIG_ARGS = ['-c', 'core.longpaths=true', '-c', 'core.askPass='] as const;

// The environment of every git child is built by the spawn registry: gitEnv in child-env.ts.
// Kept as a re-export until Task 20b changes the last importer.
export { gitEnv } from '../child-env';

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

export class GitMissingError extends Error {
  constructor() {
    super('Git was not found. Install Git for Windows and make sure `git` is on the PATH.');
    this.name = 'GitMissingError';
  }
}

export class FolderMissingError extends Error {
  constructor(readonly folder: string) {
    super('The folder does not exist.');
    this.name = 'FolderMissingError';
  }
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

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export async function runGit(
  args: readonly string[],
  opts: { cwd: string; timeoutMs?: number },
): Promise<GitResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const file = gitExecutable();
  if (file === null) throw new GitMissingError();
  const outcome = await spawnFile('git', {
    file,
    args: [...GIT_CONFIG_ARGS, ...args],
    cwd: opts.cwd,
    timeoutMs,
    maxBuffer: GIT_MAX_BUFFER,
  });
  switch (outcome.kind) {
    case 'exit':
      return { code: outcome.code, stdout: outcome.stdout, stderr: outcome.stderr };
    case 'timeout': {
      const seconds = String(Math.round(timeoutMs / 1000));
      return {
        code: -1,
        stdout: outcome.stdout,
        stderr: `${outcome.stderr}\ngit timed out after ${seconds} s`.trim(),
      };
    }
    case 'not-found':
      throw existsSync(opts.cwd) ? new GitMissingError() : new FolderMissingError(opts.cwd);
    case 'failed':
      throw outcome.error;
  }
}

/** Runs git and returns trimmed stdout, or null on a non-zero exit. */
export async function gitOut(args: readonly string[], cwd: string): Promise<string | null> {
  const res = await runGit(args, { cwd });
  return res.code === 0 ? res.stdout.trim() : null;
}
