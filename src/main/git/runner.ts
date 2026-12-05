// The one git runner (spec 5.3): every own git call of the app and the hook helper goes through
// it. It adds the posture (no repository hooks, no fsmonitor, no untracked cache, no ext::
// transport, no optional locks, no prompts), turns off external diff and textconv programs, and
// empties every filter driver the repository's own config names. It starts no process itself:
// the injected GitExec does (Task 20 builds it from the spawn registry, which also builds the
// environment with gitEnv; the runner passes only extraEnv).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { findExeOnPath } from '../exe-on-path';
import {
  DEFAULT_GIT_TIMEOUT_MS,
  FolderMissingError,
  GIT_CONFIG_ARGS,
  GitMissingError,
} from './git';

export interface GitExecRequest {
  file: string;
  args: readonly string[];
  cwd: string;
  extraEnv: Readonly<Record<string, string>>;
  timeoutMs: number;
  maxBuffer: number;
  label: string;
}

export interface GitExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The exec ended the whole process tree after `timeoutMs`. */
  timedOut: boolean;
  notFound: boolean;
}

export type GitExec = (req: GitExecRequest) => Promise<GitExecResult>;

export interface GitRunnerConfig {
  exe: string;
  hooksDir: string;
  exec: GitExec;
}

export interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface GitRunner {
  readonly exe: string;
  run(
    args: readonly string[],
    opts: { cwd: string; timeoutMs?: number; label: string },
  ): Promise<GitRunResult>;
}

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/** Subcommands that take `--no-ext-diff --no-textconv`. */
const DIFF_COMMANDS: ReadonlySet<string> = new Set(['diff', 'log', 'show']);

/** Git global options that take the next word as their value. */
const GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
  '--config-env',
]);

/**
 * The flags and environment of every own git call (pure). The prefix starts with GIT_CONFIG_ARGS
 * and, with the hooks folder value left out, equals the spawn registry's GIT_REQUIRED_ARGS.
 */
export function gitPosture(config: { hooksDir: string }): {
  prefix: string[];
  extraEnv: Record<string, string>;
} {
  return {
    prefix: [
      ...GIT_CONFIG_ARGS,
      '-c',
      `core.hooksPath=${config.hooksDir}`,
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.untrackedCache=false',
      '-c',
      'protocol.ext.allow=never',
      '--no-optional-locks',
    ],
    extraEnv: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  };
}

/** Lower-cased Windows path without a trailing separator, for prefix tests. */
function folderKey(path: string): string {
  return win32
    .resolve(path)
    .toLowerCase()
    .replace(/[\\/]+$/, '');
}

function isInsideAny(dir: string, avoid: readonly string[]): boolean {
  const key = folderKey(dir);
  return avoid.some((a) => {
    const base = folderKey(a);
    return key === base || key.startsWith(`${base}\\`);
  });
}

/**
 * The absolute git.exe to use, looked up once at app start: the first `git.exe` in an absolute
 * PATH entry that lies outside every folder in `avoid` (project folders).
 */
export function resolveGitExe(input: {
  pathValue: string;
  exists(file: string): boolean;
  avoid?: readonly string[];
}): string | null {
  const avoid = input.avoid ?? [];
  const kept = input.pathValue.split(win32.delimiter).filter((raw) => {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    return !(win32.isAbsolute(dir) && isInsideAny(dir, avoid));
  });
  return findExeOnPath('git', kept.join(win32.delimiter), (file) => input.exists(file));
}

/** Creates `dir` (the no-hooks folder) and deletes anything inside it. */
export async function ensureEmptyDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const name of await readdir(dir)) {
    await rm(join(dir, name), { recursive: true, force: true });
  }
}

/** The working folder git uses: `cwd` changed by leading `-C` options. */
function effectiveCwd(args: readonly string[], cwd: string): string {
  let dir = cwd;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (!arg.startsWith('-')) break;
    if (arg === '-C' && args[i + 1] !== undefined) dir = resolve(dir, args[i + 1] ?? '');
    if (GLOBAL_VALUE_OPTIONS.has(arg)) i++;
  }
  return dir;
}

/** `args` with `--no-ext-diff --no-textconv` right after a diff, log or show subcommand. */
function withDiffFlags(args: readonly string[]): string[] {
  let i = 0;
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    i += GLOBAL_VALUE_OPTIONS.has(args[i] ?? '') ? 2 : 1;
  }
  const sub = args[i];
  // `stash show` prints a diff too and takes the same flags.
  if (sub === 'stash' && args[i + 1] === 'show') i++;
  else if (sub === undefined || !DIFF_COMMANDS.has(sub)) return [...args];
  return [...args.slice(0, i + 1), '--no-ext-diff', '--no-textconv', ...args.slice(i + 1)];
}

/**
 * The repository's config files a session can write: the common dir's `config` and, for a linked
 * worktree, its `config.worktree`. Found on disk from `cwd` upwards; null outside a repository.
 */
function localConfigFiles(cwd: string): string[] | null {
  let dir = resolve(cwd);
  for (;;) {
    const dotGit = join(dir, '.git');
    if (existsSync(dotGit)) {
      let gitDir = dotGit;
      try {
        if (!statSync(dotGit).isDirectory()) {
          const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
          if (m?.[1] === undefined) return null;
          gitDir = isAbsolute(m[1]) ? m[1] : resolve(dir, m[1]);
        }
      } catch {
        return null;
      }
      let common = gitDir;
      try {
        const rel = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
        if (rel !== '') common = isAbsolute(rel) ? rel : resolve(gitDir, rel);
      } catch {
        // No commondir file: the git dir is the common dir.
      }
      const files = [join(common, 'config')];
      if (common !== gitDir) files.push(join(gitDir, 'config.worktree'));
      return files;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function mtimeKey(files: readonly string[]): string {
  return files
    .map((f) => {
      try {
        return String(statSync(f).mtimeMs);
      } catch {
        return '-';
      }
    })
    .join('|');
}

/** Scopes whose config a session can write; global and system stay the user's choice. */
const REPOSITORY_SCOPES: ReadonlySet<string> = new Set(['local', 'worktree']);

/** Driver names from `git config --show-scope --get-regexp ^filter\.` output in a local scope. */
function localDriverNames(stdout: string): string[] {
  const names = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    // `<scope>\t<key> <value>`; the key ends at the first space, the value may hold dots.
    const [scope = '', rest = ''] = line.split('\t', 2);
    const key = rest.split(' ', 1)[0] ?? '';
    const m = /^filter\.(.+)\.[^.]+$/.exec(key);
    if (m?.[1] !== undefined && REPOSITORY_SCOPES.has(scope)) names.add(m[1]);
  }
  return [...names].sort();
}

function filterArgs(names: readonly string[]): string[] {
  return names.flatMap((name) => [
    '-c',
    `filter.${name}.clean=`,
    '-c',
    `filter.${name}.smudge=`,
    '-c',
    `filter.${name}.process=`,
    '-c',
    `filter.${name}.required=false`,
  ]);
}

export function createGitRunner(config: GitRunnerConfig): GitRunner {
  const posture = gitPosture({ hooksDir: config.hooksDir });
  // Filter drivers per repository config file set, valid while the files' mtimes are unchanged.
  const drivers = new Map<string, { key: string; names: string[] }>();

  async function execGit(
    args: readonly string[],
    cwd: string,
    timeoutMs: number,
    label: string,
  ): Promise<GitRunResult> {
    const res = await config.exec({
      file: config.exe,
      args,
      cwd,
      extraEnv: posture.extraEnv,
      timeoutMs,
      maxBuffer: GIT_MAX_BUFFER,
      label,
    });
    if (res.notFound) throw existsSync(cwd) ? new GitMissingError() : new FolderMissingError(cwd);
    if (res.timedOut) {
      const seconds = (timeoutMs / 1000).toFixed(1);
      return {
        code: -1,
        stdout: res.stdout,
        stderr: `${res.stderr}\ngit timed out after ${seconds} s`.trim(),
        timedOut: true,
      };
    }
    return { code: res.code ?? -1, stdout: res.stdout, stderr: res.stderr, timedOut: false };
  }

  /**
   * The `-c` words that empty the repository's own filter drivers for a call in `dir`, or the
   * failed probe: then the call does not run, since it could start a driver.
   */
  async function driverArgs(
    dir: string,
    timeoutMs: number,
    label: string,
  ): Promise<string[] | GitRunResult> {
    const files = localConfigFiles(dir);
    if (files === null) return [];
    const cacheKey = files.join('|').toLowerCase();
    const key = mtimeKey(files);
    const cached = drivers.get(cacheKey);
    if (cached?.key === key) return filterArgs(cached.names);
    const probe = await execGit(
      [...posture.prefix, 'config', '--show-scope', '--get-regexp', '^filter\\.'],
      dir,
      timeoutMs,
      `${label}:filter-probe`,
    );
    // Exit 1 means no filter entries at all. Any other failure is returned as the call's result.
    if (probe.code !== 0 && probe.code !== 1) return probe;
    const names = probe.code === 0 ? localDriverNames(probe.stdout) : [];
    drivers.set(cacheKey, { key, names });
    return filterArgs(names);
  }

  return {
    exe: config.exe,
    async run(args, opts) {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
      const extra = await driverArgs(effectiveCwd(args, opts.cwd), timeoutMs, opts.label);
      if (!Array.isArray(extra)) return extra;
      return execGit(
        [...posture.prefix, ...extra, ...withDiffFlags(args)],
        opts.cwd,
        timeoutMs,
        opts.label,
      );
    },
  };
}
