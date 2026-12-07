// The one git runner (spec 5.3): every own git call of the app and the hook helper goes through
// it. The posture covers local reads and checkouts (no repository file or config hooks, no
// fsmonitor, no untracked cache, no ext:: transport, no signature checks, no lazy fetch, no
// optional locks, no prompts), turns off external diff, textconv and submodule checks where
// supported, empties every filter driver and disables every hook in local/worktree config, and
// probes network config keys before network calls (`fetch`, `push`, `pull`, `ls-remote`, `clone`,
// and partial-clone `worktree add`) while opting those calls out of `--no-lazy-fetch`. It starts
// no process itself: the injected GitExec does (git.ts builds it from the spawn registry, which
// also builds the environment with gitEnv; the runner passes only extraEnv).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { isNetworkPath } from '../../shared/detector/paths';
import { findExeOnPath } from '../exe-on-path';
import { GITHOOK_EVENTS } from '../process/spawn';
import {
  DEFAULT_GIT_TIMEOUT_MS,
  FolderMissingError,
  GIT_CONFIG_ARGS,
  GitMissingError,
} from './git-constants';

export interface GitExecRequest {
  file: string;
  args: readonly string[];
  cwd: string;
  extraEnv: Readonly<Record<string, string>>;
  timeoutMs: number;
  maxBuffer: number;
  label: string;
  /** When true, `--no-lazy-fetch` was omitted for an allowed network call. */
  allowLazyFetch?: boolean;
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

/** Subcommands that take `--no-ext-diff --no-textconv --ignore-submodules=all`. */
const DIFF_COMMANDS: ReadonlySet<string> = new Set(['diff', 'log', 'show']);

/** Subcommands that contact a remote repository and need network-config probing. */
const NETWORK_COMMANDS: ReadonlySet<string> = new Set([
  'fetch',
  'push',
  'pull',
  'ls-remote',
  'clone',
]);

// POSIX ERE (no `(?:...)`) passed to `git config --get-regexp`.
const PROBE_PATTERN =
  '^((filter|hook|include|includeif)\\.|core\\.(sshcommand|gitproxy)$|credential\\.(.+\\.)?helper$|remote\\..+\\.(uploadpack|receivepack|vcs|promisor)$|extensions\\.partialclone$|url\\..+\\.(insteadof|pushinsteadof)$)';

const DISALLOWED_NETWORK_KEY =
  /^(?:core\.(?:sshcommand|gitproxy)|credential\.(?:.+\.)?helper|remote\..+\.(?:uploadpack|receivepack|vcs)|url\..+\.(?:insteadof|pushinsteadof))$/i;
const PARTIAL_CLONE_KEY = /^(?:remote\..+\.promisor|extensions\.partialclone)$/i;

/**
 * The flags and environment of every own local git call (pure). The prefix starts with
 * GIT_CONFIG_ARGS and contains every entry of the spawn registry's GIT_REQUIRED_ARGS (with the
 * hooks folder value filled in).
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
      '-c',
      'log.showSignature=false',
      ...GITHOOK_EVENTS.flatMap((event) => ['-c', `hook.${event}.enabled=false`]),
      '--no-lazy-fetch',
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

/** Creates `dir` (the no-hooks folder) and deletes anything inside it; replaces links/junctions. */
export async function ensureEmptyDir(dir: string): Promise<void> {
  try {
    const s = await lstat(dir);
    if (s.isSymbolicLink() || !s.isDirectory()) {
      await rm(dir, { recursive: true, force: true });
    }
  } catch {
    // Does not exist yet; mkdir below creates it.
  }
  await mkdir(dir, { recursive: true });
  for (const name of await readdir(dir)) {
    await rm(join(dir, name), { recursive: true, force: true });
  }
}

/**
 * Parses leading global options before the subcommand: only `-c <k=v>` and `-C <dir>` are
 * allowed so the config probe always inspects the same repository the command uses.
 */
function parseLeadingOptions(
  args: readonly string[],
  cwd: string,
): { effectiveDir: string; subIndex: number } {
  let dir = cwd;
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? '';
    if (!arg.startsWith('-') || arg === '--version') break;
    if ((arg === '-c' || arg === '-C') && args[i + 1] !== undefined) {
      if (arg === '-C') dir = resolve(dir, args[i + 1] ?? '');
      i += 2;
      continue;
    }
    throw new Error(`disallowed git global option: ${arg}`);
  }
  return { effectiveDir: dir, subIndex: i };
}

/** Adds `--no-ext-diff --no-textconv --ignore-submodules=all` where supported by the subcommand. */
function withDiffFlags(args: readonly string[], subIndex: number): string[] {
  const sub = args[subIndex];
  if (sub === 'status') {
    return [...args.slice(0, subIndex + 1), '--ignore-submodules=all', ...args.slice(subIndex + 1)];
  }
  let target = subIndex;
  if (sub === 'stash' && args[subIndex + 1] === 'show') target++;
  else if (sub === undefined || !DIFF_COMMANDS.has(sub)) return [...args];
  return [
    ...args.slice(0, target + 1),
    '--no-ext-diff',
    '--no-textconv',
    '--ignore-submodules=all',
    ...args.slice(target + 1),
  ];
}

type RepoConfigState = { kind: 'none' } | { kind: 'bare' } | { kind: 'files'; files: string[] };

/**
 * The repository's config files a session can write: the common dir's `config` and `gitDir`'s
 * `config.worktree` (for both main and linked worktrees). Detects bare repositories too.
 */
function repoConfigState(cwd: string): RepoConfigState {
  let dir = resolve(cwd);
  for (;;) {
    const dotGit = join(dir, '.git');
    if (existsSync(dotGit)) {
      let gitDir = dotGit;
      try {
        if (!statSync(dotGit).isDirectory()) {
          const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
          if (m?.[1] === undefined) return { kind: 'none' };
          gitDir = isAbsolute(m[1]) ? m[1] : resolve(dir, m[1]);
        }
      } catch {
        return { kind: 'none' };
      }
      let common = gitDir;
      try {
        const rel = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
        if (rel !== '') common = isAbsolute(rel) ? rel : resolve(gitDir, rel);
      } catch {
        // No commondir file: the git dir is the common dir.
      }
      return {
        kind: 'files',
        files: [join(common, 'config'), join(gitDir, 'config.worktree')],
      };
    }
    if (
      existsSync(join(dir, 'HEAD')) &&
      existsSync(join(dir, 'objects')) &&
      existsSync(join(dir, 'config'))
    ) {
      return { kind: 'bare' };
    }
    const parent = dirname(dir);
    if (parent === dir) return { kind: 'none' };
    dir = parent;
  }
}

function mtimeKey(files: readonly string[]): string {
  return files
    .map((f) => {
      try {
        const s = statSync(f);
        return `${String(s.mtimeMs)}:${String(s.size)}`;
      } catch {
        return '-';
      }
    })
    .join('|');
}

/** Scopes whose config a session can write; global and system stay the user's choice. */
const REPOSITORY_SCOPES: ReadonlySet<string> = new Set(['local', 'worktree']);

type ParsedProbe =
  | {
      kind: 'ok';
      filters: string[];
      hooks: string[];
      hasInclude: boolean;
      networkKeys: string[];
      isPartialClone: boolean;
    }
  | { kind: 'refused'; name: string };

/** Parses `git config --show-scope -z --get-regexp <PROBE_PATTERN>` output. */
function parseConfigProbe(stdout: string): ParsedProbe {
  const filters = new Set<string>();
  const hooks = new Set<string>();
  const networkKeys = new Set<string>();
  let hasInclude = false;
  let isPartialClone = false;
  const tokens = stdout.split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const scope = tokens[i] ?? '';
    const entry = tokens[i + 1] ?? '';
    if (!REPOSITORY_SCOPES.has(scope)) continue;
    const nl = entry.indexOf('\n');
    const key = nl === -1 ? entry : entry.slice(0, nl);
    if (/^(?:include|includeif)\./i.test(key)) hasInclude = true;
    const fm = /^filter\.(.+)\.[^.]+$/i.exec(key);
    if (fm?.[1] !== undefined) {
      if (fm[1].includes('=')) return { kind: 'refused', name: `filter.${fm[1]}` };
      filters.add(fm[1]);
    }
    const hm = /^hook\.(.+)\.[^.]+$/i.exec(key);
    if (hm?.[1] !== undefined) {
      if (hm[1].includes('=')) return { kind: 'refused', name: `hook.${hm[1]}` };
      hooks.add(hm[1]);
    }
    if (DISALLOWED_NETWORK_KEY.test(key)) networkKeys.add(key);
    if (PARTIAL_CLONE_KEY.test(key)) isPartialClone = true;
  }
  return {
    kind: 'ok',
    filters: [...filters].sort(),
    hooks: [...hooks].sort(),
    hasInclude,
    networkKeys: [...networkKeys].sort(),
    isPartialClone,
  };
}

function probeExtraArgs(filters: readonly string[], hooks: readonly string[]): string[] {
  return [
    ...filters.flatMap((name) => [
      '-c',
      `filter.${name}.clean=`,
      '-c',
      `filter.${name}.smudge=`,
      '-c',
      `filter.${name}.process=`,
      '-c',
      `filter.${name}.required=false`,
    ]),
    ...hooks.flatMap((name) => ['-c', `hook.${name}.enabled=false`]),
  ];
}

export function createGitRunner(config: GitRunnerConfig): GitRunner {
  const posture = gitPosture({ hooksDir: config.hooksDir });
  const networkPrefix = posture.prefix.filter((arg) => arg !== '--no-lazy-fetch');
  // Local/worktree filter drivers, hooks, and network flags per config file set, valid while mtime:size match.
  const drivers = new Map<
    string,
    {
      key: string;
      filters: string[];
      hooks: string[];
      networkKeys: string[];
      isPartialClone: boolean;
    }
  >();

  async function execGit(
    args: readonly string[],
    cwd: string,
    timeoutMs: number,
    label: string,
    allowLazyFetch = false,
  ): Promise<GitRunResult> {
    const res = await config.exec({
      file: config.exe,
      args,
      cwd,
      extraEnv: posture.extraEnv,
      timeoutMs,
      maxBuffer: GIT_MAX_BUFFER,
      label,
      ...(allowLazyFetch ? { allowLazyFetch: true } : {}),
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
   * The `-c` words that empty the repository's own filter drivers and disable local hooks for a
   * call in `dir`, plus local/worktree network posture flags, or a failed/refused result so the
   * target command does not run.
   */
  async function driverArgs(
    dir: string,
    timeoutMs: number,
    label: string,
  ): Promise<
    | {
        ok: true;
        extra: string[];
        networkKeys: string[];
        isPartialClone: boolean;
        elapsedMs: number;
      }
    | { ok: false; result: GitRunResult }
  > {
    const state = repoConfigState(dir);
    if (state.kind === 'none') {
      return { ok: true, extra: [], networkKeys: [], isPartialClone: false, elapsedMs: 0 };
    }
    const cacheKey = state.kind === 'files' ? state.files.join('|').toLowerCase() : null;
    const key = state.kind === 'files' ? mtimeKey(state.files) : null;
    if (cacheKey !== null && key !== null) {
      const cached = drivers.get(cacheKey);
      if (cached?.key === key) {
        return {
          ok: true,
          extra: probeExtraArgs(cached.filters, cached.hooks),
          networkKeys: cached.networkKeys,
          isPartialClone: cached.isPartialClone,
          elapsedMs: 0,
        };
      }
    }
    const started = performance.now();
    const probe = await execGit(
      [...posture.prefix, 'config', '--show-scope', '-z', '--get-regexp', PROBE_PATTERN],
      dir,
      timeoutMs,
      `${label}:filter-probe`,
    );
    const elapsedMs = Math.max(0, Math.floor(performance.now() - started));
    // Exit 1 means no matching entries at all. Any other failure is returned as the call's result.
    if (probe.code !== 0 && probe.code !== 1) return { ok: false, result: probe };
    const parsed: ParsedProbe =
      probe.code === 0
        ? parseConfigProbe(probe.stdout)
        : {
            kind: 'ok',
            filters: [],
            hooks: [],
            hasInclude: false,
            networkKeys: [],
            isPartialClone: false,
          };
    if (parsed.kind === 'refused') {
      return {
        ok: false,
        result: {
          code: -1,
          stdout: '',
          stderr: `git refused: config name ${parsed.name} contains =`,
          timedOut: false,
        },
      };
    }
    if (cacheKey !== null && key !== null) {
      if (parsed.hasInclude) drivers.delete(cacheKey);
      else {
        drivers.set(cacheKey, {
          key,
          filters: parsed.filters,
          hooks: parsed.hooks,
          networkKeys: parsed.networkKeys,
          isPartialClone: parsed.isPartialClone,
        });
      }
    }
    return {
      ok: true,
      extra: probeExtraArgs(parsed.filters, parsed.hooks),
      networkKeys: parsed.networkKeys,
      isPartialClone: parsed.isPartialClone,
      elapsedMs,
    };
  }

  return {
    exe: config.exe,
    async run(args, opts) {
      const { effectiveDir, subIndex } = parseLeadingOptions(args, opts.cwd);
      if (isNetworkPath(win32.resolve(opts.cwd)) || isNetworkPath(win32.resolve(effectiveDir))) {
        return {
          code: -1,
          stdout: '',
          stderr: 'git refused: the path is on a network share',
          timedOut: false,
        };
      }
      const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
      const probed = await driverArgs(effectiveDir, timeoutMs, opts.label);
      if (!probed.ok) return probed.result;
      const sub = args[subIndex];
      const isDirectNetwork = sub !== undefined && NETWORK_COMMANDS.has(sub);
      const isWorktreeAdd = sub === 'worktree' && args[subIndex + 1] === 'add';
      const needsNetwork = isDirectNetwork || (isWorktreeAdd && probed.isPartialClone);
      if (needsNetwork && probed.networkKeys.length > 0) {
        return {
          code: -1,
          stdout: '',
          stderr: `git refused: local config sets disallowed network option ${probed.networkKeys[0] ?? ''}`,
          timedOut: false,
        };
      }
      const remaining = timeoutMs - probed.elapsedMs;
      if (remaining <= 0) {
        const seconds = (timeoutMs / 1000).toFixed(1);
        return {
          code: -1,
          stdout: '',
          stderr: `git timed out after ${seconds} s`,
          timedOut: true,
        };
      }
      const prefix = needsNetwork ? networkPrefix : posture.prefix;
      return execGit(
        [...prefix, ...probed.extra, ...withDiffFlags(args, subIndex)],
        opts.cwd,
        remaining,
        opts.label,
        needsNetwork,
      );
    },
  };
}
