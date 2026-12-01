// The one normaliser (spec 3.1): every simple command a reader finds becomes a NormalCall with
// a lower-case program name, its cwd, and one extra call per wrapper for the program it runs.
// Shells and evaluators (`bash -c`, `pwsh -Command`, `cmd /c`, `eval`, `iex`) queue their text
// for the right reader. Text that is built at run time is reported, never guessed.
import { Buffer } from 'node:buffer';
import { resolveCwd, trackCwd, unknownCwd, type CwdState } from './cwd';
import type { ReadContext } from './read';
import type { Cwd, NormalCall, ShellKind, Wild } from './types';

// ---------- names ----------

const PS_ALIASES: Readonly<Record<string, string>> = {
  ri: 'remove-item',
  rm: 'remove-item',
  del: 'remove-item',
  erase: 'remove-item',
  rd: 'remove-item',
  rmdir: 'remove-item',
  iex: 'invoke-expression',
  iwr: 'invoke-webrequest',
  irm: 'invoke-restmethod',
  curl: 'invoke-webrequest',
  wget: 'invoke-webrequest',
  saps: 'start-process',
  start: 'start-process',
  icm: 'invoke-command',
  cd: 'set-location',
  chdir: 'set-location',
  sl: 'set-location',
  pushd: 'push-location',
  popd: 'pop-location',
  gc: 'get-content',
  cat: 'get-content',
  type: 'get-content',
  echo: 'write-output',
  write: 'write-output',
};

/** Lower case, no folder, no `.exe`/`.cmd`/`.bat`/`.com`, no quotes, backticks or carets. */
function baseName(word: string, shell: ShellKind): string {
  let w = word.trim();
  if (shell === 'pwsh') w = w.replace(/`/g, '');
  if (shell === 'cmd') w = w.replace(/\^/g, '').replace(/^@/, '');
  w = w.replace(/^["']|["']$/g, '');
  const base = (w.split(/[\\/]/).pop() ?? '').toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com)$/, '');
}

export function programOf(word: string, shell: ShellKind): string {
  const name = baseName(word, shell);
  if (shell === 'pwsh') return PS_ALIASES[name] ?? name;
  return name;
}

// ---------- raw calls from the readers ----------

/** A simple command as a reader found it, before normalising. */
export interface RawCall {
  shell: ShellKind;
  /** The program word with quotes removed. */
  name: string;
  /** The program word is built at run time (`$X`, `{rm,-rf}`, `r?`, `%X%`). */
  computedName: boolean;
  args: string[];
  wild: Wild[];
  globs: boolean[];
  text: string;
  fromPipe: NormalCall['fromPipe'];
  stdinText: string | null;
  stdinDynamic: boolean;
  redirects: NormalCall['redirects'];
  depth: number;
}

export interface Scope {
  cwd: CwdState;
  /** Why the calls here may not run (`a cd right of ||`); null when they always run in order. */
  conditional: string | null;
  wrappers: string[];
}

/** Normalises one raw call, tracks the cwd, unwraps wrappers and queues nested text. */
export function emitCall(ctx: ReadContext, raw: RawCall, scope: Scope): NormalCall | null {
  if (raw.computedName) {
    ctx.report('computed-program', 'the program name is computed at run time', raw.text);
    return null;
  }
  const program = programOf(raw.name, raw.shell);
  const cwd = trackCwd(
    scope.cwd,
    { shell: raw.shell, program, args: raw.args, wild: raw.wild },
    { home: ctx.deps.home, conditional: scope.conditional },
  );
  const call: NormalCall = {
    shell: raw.shell,
    program,
    args: raw.args,
    wild: raw.wild,
    globs: raw.globs,
    cwd,
    text: raw.text,
    fromPipe: raw.fromPipe,
    stdinText: raw.stdinText,
    stdinDynamic: raw.stdinDynamic,
    redirects: raw.redirects,
    depth: raw.depth,
    wrappers: [...scope.wrappers],
  };
  ctx.calls.push(call);
  follow(ctx, call);
  return call;
}

// ---------- what a call runs ----------

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
const PWSH = new Set(['pwsh', 'powershell', 'pwsh-preview']);
const PIPE_SOURCES = new Set(['echo', 'printf', 'write-output', 'write-host']);
const SCRIPT_FILE_SOURCES = new Set(['cat', 'type', 'get-content']);

function isComputed(call: NormalCall, from: number): boolean {
  return call.wild.slice(from).some((w) => w !== null);
}

function follow(ctx: ReadContext, call: NormalCall): void {
  const p = call.program;
  if (p === 'git') checkGitAlias(ctx, call);
  if (SHELLS.has(p)) posixShell(ctx, call);
  else if (PWSH.has(p)) pwshExe(ctx, call);
  else if (p === 'cmd') cmdExe(ctx, call);
  else if (p === 'eval' || p === 'invoke-expression') evaluate(ctx, call);
  else if ((p === 'source' || p === '.') && call.args.some(isProcessSubst)) {
    ctx.report('computed-text', 'runs the output of another command', call.text);
  } else if (p === 'start-process') startProcess(ctx, call);
  else unwrap(ctx, call);
}

/** `git -c alias.x='reset --hard' x`: an alias defined on the command line runs anything. */
function checkGitAlias(ctx: ReadContext, call: NormalCall): void {
  const inline = call.args.some(
    (a, i) =>
      /^(-c)?alias\./i.test(a) &&
      (a.startsWith('-c') || /^(-c|--config-env)$/.test(call.args[i - 1] ?? '')),
  );
  if (inline) ctx.report('inline-git-alias', 'defines a git alias inline', call.text);
}

function isProcessSubst(word: string): boolean {
  return word.startsWith('<(');
}

function cwdState(call: NormalCall): CwdState {
  return { cwd: call.cwd, stack: [] };
}

function nested(
  ctx: ReadContext,
  call: NormalCall,
  text: string,
  shell: ShellKind,
  wrappers: string[] = [],
): void {
  ctx.nested(text, shell, call.depth + 1, cwdState(call), wrappers);
}

/** The literal text a pipe feeds into this call, or null when it is not literal. */
function literalPipeText(call: NormalCall): string | null {
  const from = call.fromPipe;
  if (from === null) return null;
  if ('literalText' in from) return from.literalText;
  if (PIPE_SOURCES.has(from.program) && !isComputed(from, 0)) {
    return from.args.filter((a) => !a.startsWith('-')).join(' ');
  }
  return null;
}

/** A shell that reads its commands from stdin: a heredoc, a here-string or a pipe. */
function stdinOfShell(ctx: ReadContext, call: NormalCall, shell: ShellKind): void {
  if (call.stdinText !== null) {
    if (call.stdinDynamic) {
      ctx.report('computed-text', 'feeds a shell text that is built at run time', call.text);
    }
    nested(ctx, call, call.stdinText, shell);
    return;
  }
  const from = call.fromPipe;
  if (from === null) return; // an interactive shell
  const literal = literalPipeText(call);
  if (literal !== null) {
    nested(ctx, call, literal, shell);
    return;
  }
  // A script file piped in reads like `bash file.sh`: its content is not read here.
  if (!('literalText' in from) && SCRIPT_FILE_SOURCES.has(from.program)) return;
  const source = 'literalText' in from ? 'an expression' : from.program;
  ctx.report('computed-text', `pipes the output of ${source} into a shell`, call.text);
}

function posixShell(ctx: ReadContext, call: NormalCall): void {
  const i = call.args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
  if (i !== -1) {
    if (isComputed(call, i + 1)) {
      ctx.report('computed-text', 'runs shell text that is built at run time', call.text);
      return;
    }
    nested(ctx, call, call.args[i + 1] ?? '', 'bash');
    return;
  }
  if (call.args.some(isProcessSubst)) {
    ctx.report('computed-text', 'runs the output of another command', call.text);
    return;
  }
  const firstFile = call.args.find((a) => !a.startsWith('-') || a === '-');
  if (firstFile !== undefined && firstFile !== '-') return; // a script file; not read here
  stdinOfShell(ctx, call, 'bash');
}

function evaluate(ctx: ReadContext, call: NormalCall): void {
  const shell: ShellKind = call.program === 'eval' ? 'bash' : 'pwsh';
  const words = call.args
    .map((a, i) => ({ a, w: call.wild[i] ?? null }))
    .filter(({ a }) => !(shell === 'pwsh' && /^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i.test(a)));
  if (words.length === 0) {
    stdinOfShell(ctx, call, shell);
    return;
  }
  if (words.some(({ w }) => w !== null)) {
    const text = call.text.trim();
    const rest = text.replace(/^\S+\s+/, '');
    const allowed = ctx.deps.shellInitAllow.some((form) => form === text || form === rest);
    if (!allowed) ctx.report('computed-text', 'runs text that is built at run time', call.text);
    return;
  }
  nested(ctx, call, words.map(({ a }) => a).join(' '), shell);
}

function decodeEncodedCommand(b64: string): string | null {
  if (!/^[A-Za-z0-9+/=]+$/.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  if (buf.toString('base64').replace(/=+$/, '') !== b64.replace(/=+$/, '')) return null;
  if (buf.length % 2 !== 0) return null;
  return buf.toString('utf16le');
}

const PWSH_SWITCHES = [
  'nologo',
  'noprofile',
  'nop',
  'noninteractive',
  'noexit',
  'mta',
  'sta',
  'login',
  'l',
  'interactive',
  'i',
  'noprofileloadtime',
];
const PWSH_VALUES = [
  'executionpolicy',
  'ex',
  'ep',
  'workingdirectory',
  'wd',
  'configurationname',
  'settingsfile',
  'windowstyle',
  'w',
  'outputformat',
  'of',
  'inputformat',
  'if',
];

const prefixOf = (names: string[], name: string): boolean =>
  names.some((n) => n === name || (name.length >= 3 && n.startsWith(name)));

function pwshExe(ctx: ReadContext, call: NormalCall): void {
  for (let i = 0; i < call.args.length; i++) {
    const a = (call.args[i] ?? '').toLowerCase().replace(/^\//, '-');
    if (!a.startsWith('-')) {
      if (isComputed(call, i)) {
        ctx.report('computed-text', 'runs PowerShell text built at run time', call.text);
        return;
      }
      // powershell.exe reads a bare argument as -Command; pwsh as -File for a .ps1.
      if (/\.ps1$/i.test(a)) return;
      nested(ctx, call, call.args.slice(i).join(' '), 'pwsh');
      return;
    }
    const name = a.slice(1);
    if (['e', 'ec'].includes(name) || (name.length >= 2 && 'encodedcommand'.startsWith(name))) {
      const decoded = decodeEncodedCommand(call.args[i + 1] ?? '');
      if (decoded === null) {
        ctx.report('undecodable', 'an encoded command that does not decode', call.text);
        return;
      }
      nested(ctx, call, decoded, 'pwsh');
      return;
    }
    if (name === 'c' || (name.length >= 2 && 'command'.startsWith(name))) {
      const rest = call.args.slice(i + 1);
      if (rest[0] === '-') {
        stdinOfShell(ctx, call, 'pwsh');
        return;
      }
      if (isComputed(call, i + 1)) {
        ctx.report('computed-text', 'runs PowerShell text built at run time', call.text);
        return;
      }
      nested(ctx, call, rest.join(' '), 'pwsh');
      return;
    }
    if (name === 'f' || (name.length >= 2 && 'file'.startsWith(name))) return; // a script file
    if (name === 'v' || name === 'version' || name === 'help' || name === '?') return;
    if (prefixOf(PWSH_VALUES, name)) i++;
    else if (!prefixOf(PWSH_SWITCHES, name)) {
      ctx.report('unknown-option', `PowerShell option -${name} is not read`, call.text);
      return;
    }
  }
  stdinOfShell(ctx, call, 'pwsh');
}

/** `/s/q` becomes `/s`, `/q`; any other word is returned as it is. */
export function splitSwitches(word: string): string[] {
  return /^(\/[^/\s]+){2,}$/.test(word) ? word.split(/(?=\/)/) : [word];
}

/** cmd.exe switches that do not take the command; `/c` and `/k` do. */
const CMD_SWITCH = /^\/(s|q|d|a|u|e:(on|off)|f:(on|off)|v:(on|off)|t:[0-9a-f]{1,2})$/i;

function cmdExe(ctx: ReadContext, call: NormalCall): void {
  // Git Bash turns `//c` into `/c`; cmd.exe also takes the command glued on (`/crd /s x`)
  // and switches written together (`/s/c`).
  for (let i = 0; i < call.args.length; i++) {
    const parts = splitSwitches((call.args[i] ?? '').replace(/^\/\//, '/'));
    for (let k = 0; k < parts.length; k++) {
      const m = /^\/([ck])(.*)$/is.exec(parts[k] ?? '');
      if (m !== null) {
        if (isComputed(call, i)) {
          ctx.report('computed-text', 'runs cmd.exe text built at run time', call.text);
          return;
        }
        const rest = [m[2] ?? '', ...parts.slice(k + 1), ...call.args.slice(i + 1)];
        nested(ctx, call, rest.join(' ').trim(), 'cmd');
        return;
      }
      if (!CMD_SWITCH.test(parts[k] ?? '')) {
        ctx.report('unknown-option', 'cmd.exe options the check does not read', call.text);
        return;
      }
    }
  }
  stdinOfShell(ctx, call, 'cmd');
}

function startProcess(ctx: ReadContext, call: NormalCall): void {
  let file: number | null = null;
  let list: number | null = null;
  for (let i = 0; i < call.args.length; i++) {
    const a = (call.args[i] ?? '').toLowerCase();
    if (a.startsWith('-f') && 'filepath'.startsWith(a.slice(1))) file = ++i;
    else if (a.startsWith('-a') && 'argumentlist'.startsWith(a.slice(1))) list = ++i;
    else if (a.startsWith('-')) continue;
    else if (file === null) file = i;
    else list ??= i;
  }
  if (file === null) return;
  if (call.wild[file] != null || (list !== null && call.wild[list] != null)) {
    ctx.report('computed-text', 'starts a process built at run time', call.text);
    return;
  }
  const argList = list === null ? '' : (call.args[list] ?? '').replace(/,/g, ' ');
  nested(ctx, call, `"${call.args[file] ?? ''}" ${argList}`.trim(), 'cmd');
}

// ---------- wrappers ----------

interface WrapperSpec {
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

const WRAPPERS: Readonly<Record<string, WrapperSpec>> = {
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

type Inner =
  | { kind: 'call'; index: number; end: number }
  | { kind: 'text'; index: number; text: string; shell: ShellKind }
  | null;

const isOption = (word: string, spec: WrapperSpec): boolean =>
  (word.startsWith('-') && word !== '-') || (spec.slashOptions === true && word.startsWith('/'));

/** Where the wrapped command starts, by the wrapper's option grammar. */
function innerOf(program: string, spec: WrapperSpec, call: NormalCall): Inner {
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
function findInners(call: NormalCall): Inner[] {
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

/** `env -C dir` runs its command in `dir`. */
function innerCwd(ctx: ReadContext, call: NormalCall): Cwd {
  if (call.program !== 'env') return call.cwd;
  const i = call.args.findIndex((a) => a === '-C' || a === '--chdir');
  if (i === -1) return call.cwd;
  if (call.wild[i + 1] != null) return unknownCwd('env -C with a computed folder');
  return resolveCwd(call.cwd, call.args[i + 1] ?? '', call.shell, ctx.deps.home);
}

function unwrap(ctx: ReadContext, call: NormalCall): void {
  const spec = WRAPPERS[call.program];
  const inners =
    call.program === 'find' ? findInners(call) : spec ? [innerOf(call.program, spec, call)] : [];
  const depth = call.depth + 1;
  for (const inner of inners) {
    if (inner === null) continue;
    if (depth > ctx.deps.settings.maxDepth) {
      ctx.report(
        'too-deep',
        `nested deeper than ${String(ctx.deps.settings.maxDepth)} levels`,
        call.text,
      );
      return;
    }
    const wrappers = [...call.wrappers, call.program];
    if (inner.kind === 'text') {
      if (call.wild[inner.index] != null) {
        ctx.report('computed-text', `${call.program} runs text built at run time`, call.text);
        continue;
      }
      ctx.nested(inner.text, inner.shell, depth, cwdState(call), wrappers);
      continue;
    }
    if (call.wild[inner.index] != null) {
      ctx.report('computed-program', `${call.program} runs a computed command`, call.text);
      continue;
    }
    const innerCall: NormalCall = {
      ...call,
      program: programOf(call.args[inner.index] ?? '', call.shell),
      args: call.args.slice(inner.index + 1, inner.end),
      wild: call.wild.slice(inner.index + 1, inner.end),
      globs: call.globs.slice(inner.index + 1, inner.end),
      cwd: innerCwd(ctx, call),
      fromPipe: call.program === 'find' ? null : call.fromPipe,
      depth,
      wrappers,
    };
    ctx.calls.push(innerCall);
    follow(ctx, innerCall);
  }
}
