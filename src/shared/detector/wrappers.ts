// Wrapper grammars (data plus the small helpers that read it): where the command a wrapper
// runs starts in its arguments. `sudo -u www rm -rf x` runs `rm -rf x`; `ssh host "cmd"` runs
// a command string; package-manager built-ins (`npm install`) run no other program.
import type { NormalCall, ShellKind } from './types';

export interface WrapperSpec {
  /** Options that take the next word as their value. */
  values?: readonly string[];
  /** Options whose value is a command string, read as Bash. */
  stringCommand?: readonly string[];
  /** Options after which the command starts (`wsl -e`, `nix shell -c`). */
  commandAfter?: readonly string[];
  /** `--` starts the command. */
  dashDash?: boolean;
  /** `NAME=value` words before the command. */
  assignments?: boolean;
  /** Positional words before the command (a duration, a host, a lock file). */
  positionals?: number;
  /** Sub-commands that run a program, with the positional words they take first. */
  sub?: Readonly<Record<string, number>>;
  /** Without one of `sub`, nothing is run. */
  subRequired?: boolean;
  /** The command is the rest of the words as one string, read by `restShell`. */
  restShell?: ShellKind;
  /** Only the string options run a command; positional words are not one. */
  stringOnly?: boolean;
  /** Options that mean nothing is run (`command -v`). */
  noRun?: readonly string[];
  /** cmd.exe-style switches (`/user:x`). */
  slashOptions?: boolean;
}

const DOCKER_VALUES = [
  '-e',
  '--env',
  '--env-file',
  '-v',
  '--volume',
  '--mount',
  '-w',
  '--workdir',
  '-u',
  '--user',
  '--name',
  '-p',
  '--publish',
  '--network',
  '--entrypoint',
  '-l',
  '--label',
  '--platform',
  '--pull',
  '--cpus',
  '-m',
  '--memory',
  '-h',
  '--hostname',
  '--add-host',
  '--device',
  '--gpus',
  '--restart',
  '--cap-add',
  '--cap-drop',
  '--tmpfs',
  '--detach-keys',
];

export const WRAPPERS: Readonly<Record<string, WrapperSpec>> = {
  env: {
    values: ['-u', '--unset', '-C', '--chdir'],
    stringCommand: ['-S', '--split-string'],
    assignments: true,
  },
  sudo: {
    values: ['-u', '-g', '-C', '-h', '-p', '-U', '-r', '-t', '-T', '-D', '--user', '--group'],
    assignments: true,
  },
  doas: { values: ['-u', '-C'] },
  timeout: { values: ['-s', '-k', '--signal', '--kill-after'], positionals: 1 },
  gtimeout: { values: ['-s', '-k', '--signal', '--kill-after'], positionals: 1 },
  nice: { values: ['-n', '--adjustment'] },
  nohup: {},
  time: { values: ['-f', '--format', '-o', '--output'] },
  stdbuf: { values: ['-i', '-o', '-e'] },
  command: { noRun: ['-v', '-V'] },
  builtin: {},
  exec: { values: ['-a'] },
  noglob: {},
  setsid: {},
  ionice: { values: ['-c', '-n', '-p', '-P', '-u', '--class', '--classdata'] },
  flock: {
    values: ['-w', '--timeout', '-E', '--conflict-exit-code'],
    stringCommand: ['-c', '--command'],
    positionals: 1,
  },
  chronic: {},
  unbuffer: {},
  caffeinate: { values: ['-t', '-w'] },
  xargs: {
    values: [
      '-I',
      '-n',
      '-L',
      '-P',
      '-d',
      '-a',
      '-E',
      '-s',
      '--max-args',
      '--max-procs',
      '--delimiter',
      '--arg-file',
      '--replace',
      '--max-lines',
      '--eof',
      '--max-chars',
      '--process-slot-var',
    ],
  },
  npx: { values: ['-p', '--package'], stringCommand: ['-c', '--call'] },
  pnpx: { values: ['-p', '--package'], stringCommand: ['-c', '--call'] },
  bunx: { values: ['-p', '--package'] },
  wsl: {
    values: ['-d', '--distribution', '-u', '--user', '--cd', '--shell-type'],
    commandAfter: ['-e', '--exec', '--'],
  },
  start: { values: ['/d'], slashOptions: true },
  call: {},
  'cross-env': { assignments: true },
  dotenv: { values: ['-e', '-v', '-c'], dashDash: true },
  direnv: { sub: { exec: 1 }, subRequired: true },
  devbox: { sub: { run: 0 }, subRequired: true },
  mise: { sub: { exec: 0, x: 0 }, subRequired: true, dashDash: true },
  uv: {
    sub: { run: 0 },
    subRequired: true,
    values: ['--with', '--python', '-p', '--directory', '--project', '--package', '--from'],
  },
  poetry: { sub: { run: 0 }, subRequired: true },
  pipenv: { sub: { run: 0 }, subRequired: true },
  bundle: { sub: { exec: 0 }, subRequired: true },
  npm: { sub: { exec: 0, x: 0 }, subRequired: true, values: ['-w', '--workspace'] },
  pnpm: { sub: { exec: 0, dlx: 0 }, values: ['-C', '--dir', '-F', '--filter'] },
  yarn: { sub: { exec: 0, dlx: 0 }, values: ['--cwd'] },
  bun: { sub: { x: 0 }, values: ['--cwd'] },
  docker: { sub: { run: 1, exec: 1 }, subRequired: true, values: DOCKER_VALUES },
  podman: { sub: { run: 1, exec: 1 }, subRequired: true, values: DOCKER_VALUES },
  kubectl: { dashDash: true, stringOnly: true },
  nix: { commandAfter: ['-c', '--command'], stringOnly: true },
  runas: { slashOptions: true, restShell: 'cmd' },
  watch: { values: ['-n', '--interval'], restShell: 'bash' },
  ssh: {
    values: [
      ...['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m'],
      ...['-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w'],
    ],
    positionals: 1,
    restShell: 'bash',
  },
  su: {
    values: ['-s', '--shell', '-g', '--group', '-G'],
    stringCommand: ['-c', '--command'],
    stringOnly: true,
  },
  runuser: {
    values: ['-u', '--user', '-g', '--group', '-G', '-s', '--shell'],
    stringCommand: ['-c', '--command'],
    dashDash: true,
    stringOnly: true,
  },
  script: {
    values: ['-t', '-T', '-I', '-O', '-B', '-E', '-m', '--timing', '--log-in', '--log-out'],
    stringCommand: ['-c', '--command'],
    stringOnly: true,
  },
  strace: { values: ['-e', '-o', '-p', '-s', '-u', '-E', '-O', '-S', '-a', '-b', '-I', '-P'] },
  busybox: {},
};

/** Package-manager commands that run no other program. */
const PM_BUILTINS = new Set([
  'install',
  'i',
  'add',
  'remove',
  'rm',
  'uninstall',
  'un',
  'update',
  'up',
  'upgrade',
  'ci',
  'link',
  'info',
  'view',
  'why',
  'ls',
  'list',
  'outdated',
  'audit',
  'init',
  'create',
  'pack',
  'publish',
  'run',
  'run-script',
  'test',
  't',
  'start',
  'config',
  'set',
  'cache',
]);

const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);

export type Inner =
  | { kind: 'call'; index: number; end: number }
  | { kind: 'text'; index: number; text: string; shell: ShellKind }
  | null;

const isOption = (word: string, spec: WrapperSpec): boolean =>
  (word.startsWith('-') && word !== '-') || (spec.slashOptions === true && word.startsWith('/'));

/** Where the wrapped command starts, by the wrapper's option grammar. */
export function innerOf(program: string, spec: WrapperSpec, call: NormalCall): Inner {
  const args = call.args;
  if (spec.noRun?.some((o) => args.includes(o))) return null;
  let skip = spec.positionals ?? 0;
  let subSeen = spec.sub === undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (spec.dashDash === true && a === '--') {
      return i + 1 < args.length ? { kind: 'call', index: i + 1, end: args.length } : null;
    }
    if (spec.commandAfter?.includes(a)) {
      return i + 1 < args.length ? { kind: 'call', index: i + 1, end: args.length } : null;
    }
    const stringOpt = spec.stringCommand?.find((o) => a === o || a.startsWith(`${o}=`));
    if (stringOpt !== undefined) {
      const glued = a.startsWith(`${stringOpt}=`);
      const index = glued ? i : i + 1;
      const text = glued ? a.slice(stringOpt.length + 1) : (args[i + 1] ?? '');
      return { kind: 'text', index, text, shell: 'bash' };
    }
    if (isOption(a, spec)) {
      if (spec.values?.includes(a)) i++;
      continue;
    }
    if (spec.assignments === true && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) continue;
    if (!subSeen) {
      const lower = a.toLowerCase();
      if (spec.sub !== undefined && lower in spec.sub) {
        subSeen = true;
        skip = spec.sub[lower] ?? 0;
        continue;
      }
      if (['npm', 'pnpm', 'yarn', 'bun'].includes(program) && PM_BUILTINS.has(lower)) return null;
      if (spec.subRequired === true) return null;
      subSeen = true;
    }
    if (skip > 0) {
      skip--;
      continue;
    }
    if (spec.stringOnly === true) return null;
    if (spec.restShell !== undefined) {
      return { kind: 'text', index: i, text: args.slice(i).join(' '), shell: spec.restShell };
    }
    return { kind: 'call', index: i, end: args.length };
  }
  return null;
}

/** `find ... -exec rm {} \;`: one inner call per `-exec`, up to `;` or `+`. */
export function findInners(call: NormalCall): Inner[] {
  const out: Inner[] = [];
  for (let i = 0; i < call.args.length; i++) {
    if (!FIND_EXEC.has(call.args[i] ?? '')) continue;
    let end = i + 1;
    while (end < call.args.length && call.args[end] !== ';' && call.args[end] !== '+') end++;
    if (end > i + 1) out.push({ kind: 'call', index: i + 1, end });
    i = end;
  }
  return out;
}
