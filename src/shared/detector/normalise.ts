// The one normaliser (spec 3.1): every simple command a reader finds becomes a NormalCall with
// a lower-case program name, its cwd, and one extra call per wrapper for the program it runs.
// Shells and evaluators are in shells.ts; wrappers in wrappers.ts.
import { gitCwd, resolveCwd, trackCwd, unknownCwd, type CwdState } from './cwd';
import type { ReadContext } from './read';
import {
  cmdExe,
  evaluate,
  gitRuns,
  isComputed,
  posixShell,
  pwshExe,
  PWSH,
  SHELLS,
  source,
  startProcess,
  trap,
} from './shells';
import { findInners, innerOf, WRAPPERS, type WrapperSpec } from './wrappers';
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
  '%': 'foreach-object',
  foreach: 'foreach-object',
  // Writers (code review M3).
  ni: 'new-item',
  cpi: 'copy-item',
  mi: 'move-item',
  rni: 'rename-item',
  clc: 'clear-content',
  ac: 'add-content',
  sc: 'set-content',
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

const GIT_ENV_REASON = 'GIT_DIR or GIT_WORK_TREE points git at another repository';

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
    cwd: program === 'git' && ctx.gitEnv ? unknownCwd(GIT_ENV_REASON) : cwd,
    text: raw.text,
    fromPipe: raw.fromPipe,
    stdinText: raw.stdinText,
    stdinDynamic: raw.stdinDynamic,
    redirects: raw.redirects,
    depth: raw.depth,
    wrappers: [...scope.wrappers],
  };
  ctx.calls.push(call);
  follow(ctx, call, scope);
  return call;
}

// ---------- what a call runs ----------

function follow(ctx: ReadContext, call: NormalCall, scope: Scope): void {
  const p = call.program;
  if (p === 'git') {
    checkGitAlias(ctx, call);
    followGit(ctx, call, scope);
  }
  if (SHELLS.has(p)) posixShell(ctx, call);
  else if (PWSH.has(p)) pwshExe(ctx, call);
  else if (p === 'cmd') cmdExe(ctx, call);
  else if (p === 'eval' || p === 'invoke-expression') evaluate(ctx, call, scope.cwd);
  else if ((p === 'source' || p === '.') && call.shell === 'bash') source(ctx, call, scope.cwd);
  else if (p === 'trap' && call.shell === 'bash') trap(ctx, call);
  else if (p === 'start-process') startProcess(ctx, call);
  else unwrap(ctx, call, scope);
}

/** Git config keys whose value git runs as a command (or as a hooks folder). */
const RUNS_COMMAND =
  /^(alias\..+|core\.(fsmonitor|sshcommand|pager|hookspath|editor|askpass|gitproxy)|sequence\.editor|diff\.external|diff\..+\.(textconv|command)|difftool\..+\.cmd|mergetool\..+\.cmd|merge\..+\.driver|filter\..+\.(clean|smudge|process)|credential\.(.+\.)?helper|pager\..+|gpg\.(.+\.)?program|uploadpack\.packobjectshook|remote\..+\.(uploadpack|receivepack))$/i;

/** The `key=value` words git's global `-c` and `--config-env` options set. */
function gitConfigWords(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (!a.startsWith('-')) break; // the sub-command: later `-c` words are its own
    if (a === '-c' || a === '--config-env') out.push(args[++i] ?? '');
    else if (a.startsWith('--config-env=')) out.push(a.slice('--config-env='.length));
    else if (a.startsWith('-c')) out.push(a.slice(2));
    else if (['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix'].includes(a)) i++;
  }
  return out;
}

/**
 * `git -c alias.x='reset --hard' x`, `git -c core.fsmonitor=cmd status`: a config key set on
 * the command line that makes git run a command runs anything.
 */
function checkGitAlias(ctx: ReadContext, call: NormalCall): void {
  const keys = gitConfigWords(call.args).map((w) => w.split('=')[0] ?? '');
  const alias = keys.some((k) => /^alias\./i.test(k));
  if (alias) ctx.report('inline-git-alias', 'defines a git alias inline', call.text);
  else if (keys.some((k) => RUNS_COMMAND.test(k))) {
    ctx.report('inline-git-alias', 'sets a git config key that runs a command', call.text);
  }
}

/** Text and programs git itself runs (`submodule foreach`, `rebase --exec`, `bisect run`). */
function followGit(ctx: ReadContext, call: NormalCall, scope: Scope): void {
  const depth = call.depth + 1;
  for (const run of gitRuns(call)) {
    if (run.kind === 'call') {
      emitInner(ctx, call, scope, run.index, call.args.length, call.cwd);
      continue;
    }
    if (isComputed(call, run.index, run.end)) {
      ctx.report('computed-text', 'git runs text built at run time', call.text);
      continue;
    }
    const cwd = run.cwd === 'call' ? call.cwd : unknownCwd('git runs it in another folder');
    ctx.nested(run.text, 'bash', depth, { cwd, stack: [], moves: 0 }, [...call.wrappers, 'git']);
  }
}

// ---------- wrappers ----------

/** The folder a wrapper runs its command in (`env -C dir`, `pnpm -C dir`, `sudo -D dir`). */
function innerCwd(ctx: ReadContext, call: NormalCall, spec: WrapperSpec, end: number): Cwd {
  if (call.program === 'find') {
    const execdir = call.args.some((a) => a === '-execdir' || a === '-okdir');
    return execdir ? unknownCwd('find -execdir runs in each found folder') : call.cwd;
  }
  let cwd = call.cwd;
  for (let i = 0; i < end; i++) {
    const word = call.args[i] ?? '';
    // cmd.exe switches are not case sensitive (`start /D dir`).
    const a = spec.slashOptions === true && word.startsWith('/') ? word.toLowerCase() : word;
    const option = spec.chdir?.find((o) => a === o || a.startsWith(`${o}=`));
    if (option === undefined) continue;
    if (spec.foreignChdir === true)
      return unknownCwd(`${call.program} runs in a folder of its own`);
    const glued = a !== option;
    const index = glued ? i : i + 1;
    const value = glued ? a.slice(option.length + 1) : (call.args[index] ?? '');
    cwd =
      call.wild[index] != null
        ? unknownCwd(`${call.program} runs in a computed folder`)
        : resolveCwd(call.cwd, value, call.shell, ctx.deps.home);
  }
  return cwd;
}

/** Wrappers that run a shell builtin in this shell, so `command cd x` moves the cwd. */
const IN_SHELL = new Set(['command', 'builtin']);

/** The cwd of a wrapper's inner call; `command cd x` also moves the cwd of later calls. */
function innerCallCwd(
  ctx: ReadContext,
  call: NormalCall,
  inner: NormalCall,
  scope: Scope,
  base: Cwd,
): Cwd {
  const step = { shell: inner.shell, program: inner.program, args: inner.args, wild: inner.wild };
  const opts = { home: ctx.deps.home, conditional: scope.conditional };
  if (IN_SHELL.has(call.program) && call.wrappers.every((w) => IN_SHELL.has(w))) {
    return trackCwd(scope.cwd, step, opts);
  }
  if (inner.program !== 'git') return base;
  return ctx.gitEnv ? unknownCwd(GIT_ENV_REASON) : gitCwd(step, base, ctx.deps.home);
}

/** The replace string of `xargs -I R` / `-i` / `--replace`: words holding it are computed. */
function xargsReplace(call: NormalCall, end: number): string | null {
  let replace: string | null = null;
  for (let i = 0; i < end; i++) {
    const a = call.args[i] ?? '';
    if (a === '-I') replace = call.args[++i] ?? null;
    else if (a.startsWith('-I')) replace = a.slice(2);
    else if (a === '-i' || a === '--replace') replace = '{}';
    else if (a.startsWith('-i')) replace = a.slice(2);
    else if (a.startsWith('--replace=')) replace = a.slice('--replace='.length);
  }
  return replace === '' ? null : replace;
}

/** Emits the program a wrapper or git runs, from `index` to `end` of the call's args. */
function emitInner(
  ctx: ReadContext,
  call: NormalCall,
  scope: Scope,
  index: number,
  end: number,
  base: Cwd,
): void {
  const depth = call.depth + 1;
  if (depth > ctx.deps.settings.maxDepth) {
    const max = String(ctx.deps.settings.maxDepth);
    ctx.report('too-deep', `nested deeper than ${max} levels`, call.text);
    return;
  }
  const word = call.args[index] ?? '';
  const replace = call.program === 'xargs' ? xargsReplace(call, index) : null;
  if (call.wild[index] != null || (replace !== null && word.includes(replace))) {
    ctx.report('computed-program', `${call.program} runs a computed command`, call.text);
    return;
  }
  const args = call.args.slice(index + 1, end);
  const wild = call.wild
    .slice(index + 1, end)
    .map((w, k): Wild => (replace !== null && (args[k] ?? '').includes(replace) ? 'any' : w));
  const globs = call.globs.slice(index + 1, end);
  if (call.program === 'xargs' && replace === null) {
    // xargs appends the words it reads after the command's own (`xargs git checkout --`).
    args.push('');
    wild.push('pos');
    globs.push(false);
  }
  const innerCall: NormalCall = {
    ...call,
    program: programOf(word, call.shell),
    args,
    wild,
    globs,
    fromPipe: call.program === 'find' ? null : call.fromPipe,
    depth,
    wrappers: [...call.wrappers, call.program],
  };
  innerCall.cwd = innerCallCwd(ctx, call, innerCall, scope, base);
  ctx.calls.push(innerCall);
  follow(ctx, innerCall, scope);
}

/** `concurrently` options that take the next word as their value. */
const CONCURRENTLY_VALUES = new Set(
  (
    '-n --names -c --prefix-colors -p --prefix -l --prefix-length -t --timestamp-format ' +
    '-s --success --restart-tries --restart-after -m --max-processes --default-input-target ' +
    '--hide --names-separator --kill-signal --handle-input'
  ).split(' '),
);

/** `concurrently "cmd one" "cmd two"`: every positional word is a command line. */
function concurrently(ctx: ReadContext, call: NormalCall): void {
  const depth = call.depth + 1;
  const wrappers = [...call.wrappers, call.program];
  for (let i = 0; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    if (a.startsWith('-')) {
      if (CONCURRENTLY_VALUES.has(a)) i++;
      continue;
    }
    if (call.wild[i] != null) {
      ctx.report('computed-text', 'concurrently runs text built at run time', call.text);
      continue;
    }
    // On Windows concurrently runs each command line through cmd.exe.
    ctx.nested(a, 'cmd', depth, { cwd: call.cwd, stack: [], moves: 0 }, wrappers);
  }
}

function unwrap(ctx: ReadContext, call: NormalCall, scope: Scope): void {
  if (call.program === 'concurrently') {
    concurrently(ctx, call);
    return;
  }
  const spec = WRAPPERS[call.program];
  if (call.program === 'find') {
    for (const inner of findInners(call)) {
      if (inner?.kind === 'call')
        emitInner(ctx, call, scope, inner.index, inner.end, innerCwd(ctx, call, {}, 0));
    }
    return;
  }
  if (spec === undefined) return;
  const read = innerOf(call.program, spec, call);
  const inner = read.inner;
  if (inner === null) return;
  // A local wrapper with an option it does not know may run a different program.
  if (spec.local === true && read.unknownOptions.length > 0) {
    ctx.report(
      'unknown-option',
      `${call.program} options the check does not read: ${read.unknownOptions.join(' ')}`,
      call.text,
    );
  }
  const cwd = innerCwd(ctx, call, spec, inner.index);
  if (inner.kind === 'call') {
    emitInner(ctx, call, scope, inner.index, inner.end, cwd);
    return;
  }
  const depth = call.depth + 1;
  if (depth > ctx.deps.settings.maxDepth) {
    const max = String(ctx.deps.settings.maxDepth);
    ctx.report('too-deep', `nested deeper than ${max} levels`, call.text);
    return;
  }
  if (call.wild[inner.index] != null) {
    ctx.report('computed-text', `${call.program} runs text built at run time`, call.text);
    return;
  }
  const wrappers = [...call.wrappers, call.program];
  ctx.nested(inner.text, inner.shell, depth, { cwd, stack: [], moves: 0 }, wrappers);
}
