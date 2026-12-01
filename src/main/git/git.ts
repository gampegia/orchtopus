// Runs git with an argument array (never a shell), the clean child
// environment and a fixed posture: no prompts, no askpass helpers, no optional
// locks, long paths on, English messages. A non-zero exit is a result, not an
// error; only a missing git or a missing working folder rejects.
import {
  execFile,
  type ExecFileException,
  type ExecFileOptionsWithStringEncoding,
} from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import { cleanEnv } from '../child-env';
import { findExeOnPath } from '../exe-on-path';
import { systemRootDir } from '../system-root';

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

/** Starts git; `execFile` in production, replaced in tests. */
export type GitSpawn = (
  file: string,
  args: string[],
  options: ExecFileOptionsWithStringEncoding,
  done: (error: ExecFileException | null, stdout: string, stderr: string) => void,
) => {
  pid?: number | undefined;
  /** Set once the process exited (ChildProcess reads them live). */
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  kill(): boolean;
};

/** Seams of runGit for tests: the spawner, the tree kill and the platform. */
export interface GitIo {
  spawn?: GitSpawn;
  killTree?: (pid: number) => Promise<void>;
  platform?: NodeJS.Platform;
}

const TASKKILL_TIMEOUT_MS = 10_000;

/** taskkill.exe from System32 of the checked %SystemRoot%, ending a process and its children. */
export function taskkillCommand(
  pid: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { file: string; args: string[] } {
  return {
    file: win32.join(systemRootDir(env), 'System32', 'taskkill.exe'),
    args: ['/T', '/F', '/PID', String(pid)],
  };
}

/** Runs taskkill /T /F; resolves whatever its result (the caller kills the parent anyway). */
function killTreeWithTaskkill(pid: number): Promise<void> {
  return new Promise((done) => {
    let command: { file: string; args: string[] };
    try {
      command = taskkillCommand(pid);
    } catch {
      done();
      return;
    }
    execFile(
      command.file,
      command.args,
      { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS, env: cleanEnv() },
      () => {
        done();
      },
    );
  });
}

const defaultSpawn: GitSpawn = (file, args, options, done) => execFile(file, args, options, done);

export function runGit(
  args: readonly string[],
  opts: { cwd: string; timeoutMs?: number },
  io: GitIo = {},
): Promise<GitResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const file = gitExecutable();
  if (file === null) return Promise.reject(new GitMissingError());
  const spawn = io.spawn ?? defaultSpawn;
  const platform = io.platform ?? process.platform;
  const killTree = io.killTree ?? killTreeWithTaskkill;
  return new Promise((resolve, reject) => {
    let timedOut = false;
    // A property, so the check after the spawn is not narrowed away (the callback sets it).
    const state = { finished: false };
    // Declared before the spawn, so a callback that runs at once finds it.
    let timer: NodeJS.Timeout | undefined = undefined;
    // Not execFile's `timeout`: it ends only the direct child, and git runs the checkout of
    // `worktree add` in a child of its own, which would keep writing into the folder.
    const child = spawn(
      file,
      [...GIT_CONFIG_ARGS, ...args],
      {
        cwd: opts.cwd,
        env: gitEnv(),
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        state.finished = true;
        clearTimeout(timer);
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        if (error.code === 'ENOENT') {
          reject(existsSync(opts.cwd) ? new GitMissingError() : new FolderMissingError(opts.cwd));
          return;
        }
        if (timedOut || error.killed === true) {
          const seconds = String(Math.round(timeoutMs / 1000));
          resolve({
            code: -1,
            stdout,
            stderr: `${stderr}\ngit timed out after ${seconds} s`.trim(),
          });
          return;
        }
        if (typeof error.code === 'number') {
          resolve({ code: error.code, stdout, stderr });
          return;
        }
        reject(error instanceof Error ? error : new Error('git could not be started.'));
      },
    );
    if (state.finished) return;
    timer = setTimeout(() => {
      timedOut = true;
      const pid = child.pid;
      // A child that already exited may have handed its pid to another process: no taskkill.
      const exited =
        (child.exitCode !== undefined && child.exitCode !== null) ||
        (child.signalCode !== undefined && child.signalCode !== null);
      if (platform !== 'win32' || pid === undefined || exited) {
        child.kill();
        return;
      }
      // While the parent still runs, /T finds its children; once it is gone they are orphans.
      void killTree(pid)
        .catch(() => undefined)
        .finally(() => child.kill());
    }, timeoutMs);
  });
}

/** Runs git and returns trimmed stdout, or null on a non-zero exit. */
export async function gitOut(args: readonly string[], cwd: string): Promise<string | null> {
  const res = await runGit(args, { cwd });
  return res.code === 0 ? res.stdout.trim() : null;
}
