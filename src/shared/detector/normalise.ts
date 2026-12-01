// The one normaliser (spec 3.1): every simple command a reader finds becomes a NormalCall with
// a lower-case program name, its cwd, and one extra call per wrapper for the program it runs.
// Shells and evaluators are in shells.ts; wrappers in wrappers.ts.
import { gitCwd, resolveCwd, trackCwd, unknownCwd, type CwdState } from './cwd';
import type { ReadContext } from './read';
import {
  cmdExe,
  cwdState,
  evaluate,
  isProcessSubst,
  posixShell,
  pwshExe,
  PWSH,
  SHELLS,
  startProcess,
} from './shells';
import { findInners, innerOf, WRAPPERS, type Inner } from './wrappers';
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
  follow(ctx, call, scope);
  return call;
}

// ---------- what a call runs ----------

function follow(ctx: ReadContext, call: NormalCall, scope: Scope): void {
  const p = call.program;
  if (p === 'git') checkGitAlias(ctx, call);
  if (SHELLS.has(p)) posixShell(ctx, call);
  else if (PWSH.has(p)) pwshExe(ctx, call);
  else if (p === 'cmd') cmdExe(ctx, call);
  else if (p === 'eval' || p === 'invoke-expression') evaluate(ctx, call);
  else if ((p === 'source' || p === '.') && call.args.some(isProcessSubst)) {
    ctx.report('computed-text', 'runs the output of another command', call.text);
  } else if (p === 'start-process') startProcess(ctx, call);
  else unwrap(ctx, call, scope);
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

// ---------- wrappers ----------

/** `env -C dir` runs its command in `dir`. */
function innerCwd(ctx: ReadContext, call: NormalCall): Cwd {
  if (call.program !== 'env') return call.cwd;
  const i = call.args.findIndex((a) => a === '-C' || a === '--chdir');
  if (i === -1) return call.cwd;
  if (call.wild[i + 1] != null) return unknownCwd('env -C with a computed folder');
  return resolveCwd(call.cwd, call.args[i + 1] ?? '', call.shell, ctx.deps.home);
}

/** Wrappers that run a shell builtin in this shell, so `command cd x` moves the cwd. */
const IN_SHELL = new Set(['command', 'builtin']);

/** The cwd of a wrapper's inner call; `command cd x` also moves the cwd of later calls. */
function innerCallCwd(ctx: ReadContext, call: NormalCall, inner: NormalCall, scope: Scope): Cwd {
  const step = { shell: inner.shell, program: inner.program, args: inner.args, wild: inner.wild };
  const opts = { home: ctx.deps.home, conditional: scope.conditional };
  if (IN_SHELL.has(call.program) && call.wrappers.every((w) => IN_SHELL.has(w))) {
    return trackCwd(scope.cwd, step, opts);
  }
  const base = innerCwd(ctx, call);
  return inner.program === 'git' ? gitCwd(step, base, ctx.deps.home) : base;
}

function unwrap(ctx: ReadContext, call: NormalCall, scope: Scope): void {
  const spec = WRAPPERS[call.program];
  let inners: Inner[] = [];
  if (call.program === 'find') inners = findInners(call);
  else if (spec !== undefined) {
    const read = innerOf(call.program, spec, call);
    inners = [read.inner];
    // A local wrapper with an option it does not know may run a different program.
    if (spec.local === true && read.inner !== null && read.unknownOptions.length > 0) {
      ctx.report(
        'unknown-option',
        `${call.program} options the check does not read: ${read.unknownOptions.join(' ')}`,
        call.text,
      );
    }
  }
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
      fromPipe: call.program === 'find' ? null : call.fromPipe,
      depth,
      wrappers,
    };
    innerCall.cwd = innerCallCwd(ctx, call, innerCall, scope);
    ctx.calls.push(innerCall);
    follow(ctx, innerCall, scope);
  }
}
