// Runs git with an argument array (never a shell), the clean child
// environment and a fixed posture: no prompts, no askpass helpers, no optional
// locks, long paths on, English messages. A non-zero exit is a result, not an
// error; only a missing git or a missing working folder rejects.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cleanEnv } from '../child-env';
import { findExeOnPath } from '../exe-on-path';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export const DEFAULT_GIT_TIMEOUT_MS = 30_000;

/** Config passed before every subcommand. An empty core.askPass keeps a configured helper from running. */
export const GIT_CONFIG_ARGS = ['-c', 'core.longpaths=true', '-c', 'core.askPass='] as const;

// LC_ALL=C keeps git's messages in English, which the error regexes (BUSY and others) rely on.
// GCM_INTERACTIVE=never turns an expired HTTPS login into a failure instead of a dialog.
const GIT_POSTURE: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GCM_INTERACTIVE: 'never',
  LC_ALL: 'C',
  SSH_ASKPASS_REQUIRE: 'never',
};

const GIT_REMOVED_VARS = new Set(['GIT_ASKPASS', 'SSH_ASKPASS']);

/** The environment of every git child: cleanEnv, without askpass helpers, plus the posture. */
export function gitEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(cleanEnv({}, base))) {
    const k = key.toUpperCase();
    // Windows env names are case-insensitive: drop every spelling, so no duplicate survives.
    if (GIT_REMOVED_VARS.has(k) || k in GIT_POSTURE) continue;
    env[key] = value;
  }
  return { ...env, ...GIT_POSTURE };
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

export function runGit(
  args: readonly string[],
  opts: { cwd: string; timeoutMs?: number },
): Promise<GitResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const file = gitExecutable();
  if (file === null) return Promise.reject(new GitMissingError());
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...GIT_CONFIG_ARGS, ...args],
      {
        cwd: opts.cwd,
        env: gitEnv(),
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        if (error.code === 'ENOENT') {
          reject(existsSync(opts.cwd) ? new GitMissingError() : new FolderMissingError(opts.cwd));
          return;
        }
        if (typeof error.code === 'number') {
          resolve({ code: error.code, stdout, stderr });
          return;
        }
        if (error.killed) {
          const seconds = String(Math.round(timeoutMs / 1000));
          resolve({
            code: -1,
            stdout,
            stderr: `${stderr}\ngit timed out after ${seconds} s`.trim(),
          });
          return;
        }
        reject(error instanceof Error ? error : new Error('git could not be started.'));
      },
    );
  });
}

/** Runs git and returns trimmed stdout, or null on a non-zero exit. */
export async function gitOut(args: readonly string[], cwd: string): Promise<string | null> {
  const res = await runGit(args, { cwd });
  return res.code === 0 ? res.stdout.trim() : null;
}
