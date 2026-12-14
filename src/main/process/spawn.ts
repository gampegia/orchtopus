// The one place that starts child processes (spec 5.6). Every call names a registered id; the
// table fixes the executable rule, the environment builder and the working-folder rule, and
// ESLint forbids `node:child_process` everywhere else. Callers pass arguments and `extraEnv`
// only, never a whole environment. A timeout ends the whole process tree, not only the direct
// child.
import {
  execFile as nodeExecFile,
  type ChildProcess,
  type ExecFileException,
} from 'node:child_process';
import { win32 } from 'node:path';
import { claudeEnv, cleanEnv, gitEnv } from '../child-env';
import { systemRootDir } from '../system-root';

export type SpawnId = 'git' | 'claude' | 'where-code' | 'icacls' | 'whoami' | 'reg' | 'taskkill';

export type SpawnOutcome =
  | { kind: 'exit'; code: number; stdout: string; stderr: string }
  | { kind: 'timeout'; stdout: string; stderr: string }
  | { kind: 'not-found' }
  | { kind: 'failed'; error: Error; stdout: string; stderr: string };

export interface SpawnRequest {
  file: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  extraEnv?: Readonly<Record<string, string>>;
  maxBuffer?: number;
  /** Written to the child's stdin, which is then closed. */
  input?: string;
  /** When true for `'git'`, skips the `--no-lazy-fetch` posture requirement (network calls only). */
  allowLazyFetch?: boolean;
}

export interface SpawnTableEntry {
  /** How the executable is found; the caller passes the resolved file. */
  executable: string;
  envBuilder: 'gitEnv' | 'claudeEnv' | 'cleanEnv';
  /** Which working folder the call runs in. */
  cwd: string;
  /** The source file that makes the call (a test checks the call is there). */
  calledFrom: string;
  /** Used inside spawn.ts only; `spawnFile` rejects it. */
  internal?: true;
}

export const SPAWN_TABLE: Readonly<Record<SpawnId, SpawnTableEntry>> = {
  git: {
    executable: 'absolute git.exe from an absolute PATH entry, resolved once',
    envBuilder: 'gitEnv',
    cwd: 'the repository or worktree folder',
    calledFrom: 'src/main/git/git.ts',
  },
  claude: {
    executable: 'claude.exe from an absolute PATH entry (dev override outside packaged builds)',
    envBuilder: 'claudeEnv',
    cwd: 'the worktree or the home folder',
    calledFrom: 'src/main/claude/cli.ts',
  },
  'where-code': {
    executable: 'where.exe by absolute system path (%SystemRoot%\\System32)',
    envBuilder: 'cleanEnv',
    cwd: 'the home folder',
    calledFrom: 'src/main/sessions/session-service.ts',
  },
  icacls: {
    executable: 'icacls.exe by absolute system path (%SystemRoot%\\System32)',
    envBuilder: 'cleanEnv',
    cwd: 'the system folder (%SystemRoot%\\System32)',
    calledFrom: 'src/main/api/acl.ts',
  },
  whoami: {
    executable: 'whoami.exe by absolute system path (%SystemRoot%\\System32)',
    envBuilder: 'cleanEnv',
    cwd: 'the system folder (%SystemRoot%\\System32)',
    calledFrom: 'src/main/api/acl.ts',
  },
  reg: {
    executable: 'reg.exe by absolute system path (%SystemRoot%\\System32)',
    envBuilder: 'cleanEnv',
    cwd: 'the system folder (%SystemRoot%\\System32)',
    calledFrom: 'src/main/notify/registration.ts',
  },
  taskkill: {
    executable: '%SystemRoot%\\System32\\taskkill.exe',
    envBuilder: 'cleanEnv',
    cwd: 'the system folder (%SystemRoot%\\System32)',
    calledFrom: 'src/main/process/spawn.ts',
    internal: true,
  },
};

/** Every hook event in githooks(5), disabled in config so `hook.<name>.command` cannot fire. */
export const GITHOOK_EVENTS: readonly string[] = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'pre-receive',
  'update',
  'proc-receive',
  'post-receive',
  'post-update',
  'reference-transaction',
  'push-to-checkout',
  'pre-auto-gc',
  'post-rewrite',
  'sendemail-validate',
  'fsmonitor-watchman',
  'post-index-change',
  'p4-changelist',
  'p4-prepare-changelist',
  'p4-post-changelist',
  'p4-pre-submit',
];

/**
 * The flags every own git call carries (spec 5.3, Task 9 & Task 20b). `-c` entries require the
 * preceding `-c` flag; `core.hooksPath=` takes any non-empty value (the app's empty hooks folder),
 * `core.askPass=` must stay empty, and `--no-lazy-fetch` may be omitted only when
 * `allowLazyFetch: true` is set.
 */
export const GIT_REQUIRED_ARGS: readonly string[] = [
  'core.longpaths=true',
  'core.askPass=',
  'core.hooksPath=',
  'core.fsmonitor=false',
  'core.untrackedCache=false',
  'protocol.ext.allow=never',
  'log.showSignature=false',
  ...GITHOOK_EVENTS.map((event) => `hook.${event}.enabled=false`),
  '--no-lazy-fetch',
  '--no-optional-locks',
];

/** Enforces `GIT_REQUIRED_ARGS` on every `spawnFile('git', ...)` call. */
export const ENFORCE_GIT_POSTURE = true;

const TASKKILL_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
/** Entries whose value is any non-empty text; every other entry must match exactly. */
const ANY_VALUE: ReadonlySet<string> = new Set(['core.hooksPath=']);

type ExecFile = typeof nodeExecFile;

interface SpawnDeps {
  execFile: ExecFile;
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  enforceGitPosture?: boolean;
}

function missingGitArgs(args: readonly string[], allowLazyFetch: boolean): string[] {
  return GIT_REQUIRED_ARGS.filter((required) => {
    if (allowLazyFetch && required === '--no-lazy-fetch') return false;
    if (required.startsWith('--')) return !args.includes(required);
    return !args.some(
      (arg, i) =>
        args[i - 1] === '-c' &&
        (ANY_VALUE.has(required)
          ? arg.startsWith(required) && arg.length > required.length
          : arg === required),
    );
  });
}

function buildEnv(
  entry: SpawnTableEntry,
  extra: Readonly<Record<string, string>> | undefined,
  base: NodeJS.ProcessEnv,
): Record<string, string> {
  switch (entry.envBuilder) {
    case 'gitEnv':
      return gitEnv(extra, base);
    case 'claudeEnv':
      return claudeEnv(base);
    case 'cleanEnv':
      return cleanEnv(extra, base);
  }
}

/** System tools that run only from System32 of the checked system root. */
const SYSTEM32_TOOLS: Partial<Record<SpawnId, string>> = {
  icacls: 'icacls.exe',
  whoami: 'whoami.exe',
  reg: 'reg.exe',
};

/** The git subcommand: the first argument after the global options (`-c <k=v>`, `-C <dir>`). */
function gitSubcommand(args: readonly string[]): string | undefined {
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? '';
    if (arg === '-c' || arg === '-C') i += 2;
    else if (arg.startsWith('-')) i += 1;
    else return arg;
  }
  return undefined;
}

function checkRequest(
  id: SpawnId,
  request: SpawnRequest,
  deps: { platform: NodeJS.Platform; enforceGitPosture: boolean; base: NodeJS.ProcessEnv },
): void {
  const entry = SPAWN_TABLE[id];
  if (entry.internal === true) {
    throw new Error(`spawnFile: "${id}" is an internal id that only spawn.ts may start.`);
  }
  if (id === 'claude' && request.extraEnv !== undefined) {
    throw new Error('spawnFile: claude takes no extraEnv; it runs in the session environment.');
  }
  if (deps.platform === 'win32') {
    if (!DRIVE_PATH.test(request.cwd)) {
      throw new Error(`spawnFile: the cwd of "${id}" must be a drive path such as C:\\Users.`);
    }
    if (id !== 'claude' && !DRIVE_PATH.test(request.file)) {
      throw new Error(
        `spawnFile: the file of "${id}" must be an absolute drive path, never a bare name.`,
      );
    }
    const tool = SYSTEM32_TOOLS[id];
    if (tool !== undefined) {
      const expected = win32.join(systemRootDir(deps.base), 'System32', tool);
      if (request.file !== expected) {
        throw new Error(`spawnFile: the file of "${id}" must be ${expected}.`);
      }
    }
  }
  if (
    request.allowLazyFetch === true &&
    (id !== 'git' || gitSubcommand(request.args) !== 'fetch')
  ) {
    throw new Error('spawnFile: allowLazyFetch is only allowed for git fetch.');
  }
  if (id === 'git' && deps.enforceGitPosture) {
    const missing = missingGitArgs(request.args, request.allowLazyFetch === true);
    if (missing.length > 0) {
      throw new Error(`spawnFile: the git call lacks required arguments: ${missing.join(', ')}.`);
    }
  }
}

/** taskkill /T /F from System32 of the checked system root; resolves whatever its result. */
function killTree(exec: ExecFile, pid: number, base: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((done) => {
    let system32: string;
    try {
      system32 = win32.join(systemRootDir(base), 'System32');
    } catch {
      done();
      return;
    }
    try {
      // The raw execFile, never spawnFile: its own timeout ends only its own child, so a stuck
      // taskkill cannot start another tree kill.
      exec(
        win32.join(system32, 'taskkill.exe'),
        ['/T', '/F', '/PID', String(pid)],
        {
          cwd: system32,
          env: cleanEnv({}, base),
          windowsHide: true,
          shell: false,
          timeout: TASKKILL_TIMEOUT_MS,
          encoding: 'utf8',
        },
        () => {
          done();
        },
      );
    } catch {
      done();
    }
  });
}

function hasExited(child: Pick<ChildProcess, 'exitCode' | 'signalCode'>): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** What `spawnFile` is: start the registered call `id` and report how it ended. */
export type Spawner = (id: SpawnId, request: SpawnRequest) => Promise<SpawnOutcome>;

export function createSpawner(deps: SpawnDeps): Spawner {
  return (id, request) => {
    const platform = deps.platform ?? process.platform;
    const base = deps.baseEnv ?? process.env;
    try {
      checkRequest(id, request, {
        platform,
        enforceGitPosture: deps.enforceGitPosture ?? false,
        base,
      });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }

    const env = buildEnv(SPAWN_TABLE[id], request.extraEnv, base);
    return new Promise<SpawnOutcome>((resolve) => {
      let timedOut = false;
      // A property, so the check after the spawn is not narrowed away (the callback sets it).
      const state = { finished: false };
      // Declared before the spawn, so a callback that runs at once finds it.
      let timer: NodeJS.Timeout | undefined = undefined;
      let child: ChildProcess;
      try {
        child = deps.execFile(
          request.file,
          [...request.args],
          {
            cwd: request.cwd,
            env,
            windowsHide: true,
            shell: false,
            maxBuffer: request.maxBuffer ?? DEFAULT_MAX_BUFFER,
            encoding: 'utf8',
          },
          (error, stdout, stderr) => {
            state.finished = true;
            clearTimeout(timer);
            resolve(toOutcome(error, stdout, stderr, timedOut));
          },
        );
      } catch (error) {
        state.finished = true;
        resolve({
          kind: 'failed',
          error: error instanceof Error ? error : new Error(String(error)),
          stdout: '',
          stderr: '',
        });
        return;
      }
      if (request.input !== undefined) {
        // The child may exit before it reads its input; the write then fails with EPIPE, which
        // must not become an uncaught exception. The outcome comes from the exit.
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(request.input);
      }
      if (state.finished) return;
      // Not execFile's `timeout`: it ends only the direct child, and git runs the checkout of
      // `worktree add` in a child of its own, which would keep writing into the folder.
      timer = setTimeout(() => {
        timedOut = true;
        const pid = child.pid;
        // A child that already exited may have handed its pid to another process: no taskkill.
        if (platform !== 'win32' || pid === undefined || hasExited(child)) {
          child.kill();
          return;
        }
        // While the parent still runs, /T finds its children; once it is gone they are orphans.
        void killTree(deps.execFile, pid, base).finally(() => child.kill());
      }, request.timeoutMs);
    });
  };
}

function toOutcome(
  error: ExecFileException | null,
  stdout: string,
  stderr: string,
  timedOut: boolean,
): SpawnOutcome {
  if (error === null) return { kind: 'exit', code: 0, stdout, stderr };
  if (timedOut) return { kind: 'timeout', stdout, stderr };
  if (error.code === 'ENOENT') return { kind: 'not-found' };
  if (typeof error.code === 'number' && error.killed !== true) {
    return { kind: 'exit', code: error.code, stdout, stderr };
  }
  if (typeof error.code !== 'string' && (error.killed === true || error.signal != null)) {
    return { kind: 'timeout', stdout, stderr };
  }
  return { kind: 'failed', error, stdout, stderr };
}

/**
 * Starts `request.file` with the environment and folder rules of table entry `id`. Resolves with
 * the outcome (a non-zero exit is a result); rejects for a request that breaks a rule of the table.
 */
export const spawnFile: Spawner = createSpawner({
  execFile: nodeExecFile,
  enforceGitPosture: ENFORCE_GIT_POSTURE,
});
