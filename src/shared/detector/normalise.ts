// The one normaliser (spec 3.1): every simple command a reader finds becomes a NormalCall with
// a lower-case program name, its cwd, and one extra call per wrapper for the program it runs.
// Shells and evaluators are in shells.ts; wrappers in wrappers.ts.
import { gitCwd, loseCwd, resolveCwd, trackCwd, unknownCwd, type CwdState } from './cwd';
import type { ReadContext } from './read';
import {
  cmdExe,
  evaluate,
  gitRuns,
  isComputed,
  LOCATION_WORD,
  posixShell,
  runWrittenScript,
  scriptKey,
  writesFile,
  pwshExe,
  PWSH,
  SHELLS,
  source,
  startProcess,
  trap,
} from './shells';
import { findInners, innerOf, slashWord, WRAPPERS, type WrapperSpec } from './wrappers';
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
  // Copy, move and rename aliases (round 2): `cp -Destination x y` is Copy-Item.
  cp: 'copy-item',
  copy: 'copy-item',
  mv: 'move-item',
  move: 'move-item',
  ren: 'rename-item',
  sal: 'set-alias',
  nal: 'new-alias',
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
  /** The calls here run in the plain sequential flow of their text (see `NormalCall.seq`). */
  sequential?: boolean;
}

/** `Set-Alias g git` / `New-Alias -Name g -Value git`: the alias name and its command. */
function psAliasDefinition(call: NormalCall): { name: string | null; value: string | null } | null {
  if (call.program !== 'set-alias' && call.program !== 'new-alias') return null;
  let name: number | null = null;
  let value: number | null = null;
  const positionals: number[] = [];
  for (let i = 0; i < call.args.length; i++) {
    const m = /^-([a-z]+)(:.*)?$/i.exec(call.args[i] ?? '');
    if (m === null || call.wild[i] === 'pos') {
      positionals.push(i);
      continue;
    }
    const param = (m[1] ?? '').toLowerCase();
    const at = m[2] === undefined ? i + 1 : i;
    if ('name'.startsWith(param)) name = at;
    else if (param.length >= 2 && 'value'.startsWith(param)) value = at;
    else if (['description', 'option', 'scope'].some((p) => p.startsWith(param))) {
      // A parameter with a value that names neither.
    } else continue;
    if (m[2] === undefined) i++;
  }
  name ??= positionals.shift() ?? null;
  value ??= positionals.shift() ?? null;
  if (name === null || value === null) return null;
  const word = (i: number): string | null => {
    if (call.wild[i] != null) return null;
    const text = call.args[i] ?? '';
    const colon = text.indexOf(':');
    return text.startsWith('-') && colon !== -1 ? text.slice(colon + 1) : text;
  };
  return { name: word(name)?.toLowerCase() ?? null, value: word(value) };
}

/** `alias ll='rm -rf x'`: the Bash aliases a call defines; the value is null when computed. */
function bashAliasDefinitions(call: NormalCall): [string, string | null][] {
  if (call.program !== 'alias' || call.shell !== 'bash') return [];
  const out: [string, string | null][] = [];
  call.args.forEach((a, i) => {
    const m = /^([^=\s'"$`]+)=([\s\S]*)$/.exec(a);
    if (m !== null) out.push([m[1] ?? '', call.wild[i] != null ? null : (m[2] ?? '')]);
  });
  return out;
}

/** A Bash word as one quoted word. */
const bashQuote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;

/** `g` after `alias g='git reset --hard'` in the same command runs the alias text (round 2). */
function runBashAlias(ctx: ReadContext, raw: RawCall, value: string | null, scope: Scope): void {
  if (value === null) {
    ctx.report('computed-program', 'runs an alias set from a computed value', raw.text);
    return;
  }
  const at = raw.text.indexOf(raw.name);
  const plain = at === 0 && /^(\s|$)/.test(raw.text.slice(raw.name.length));
  if (!plain && raw.wild.some((w) => w !== null)) {
    ctx.report('computed-text', 'runs an alias with computed words', raw.text);
    return;
  }
  const rest = plain ? raw.text.slice(raw.name.length) : ` ${raw.args.map(bashQuote).join(' ')}`;
  // Bash does not expand an alias again inside its own text (`alias ls='ls -la'`).
  const wrappers = [...scope.wrappers, `alias ${raw.name}`];
  ctx.nested(`${value}${rest}`, 'bash', raw.depth + 1, scope.cwd, wrappers);
  if (LOCATION_WORD.test(value)) loseCwd(scope.cwd, 'a cd inside an alias');
}

/** The text a call writes to its output when it is literal (`cat <<EOF`, `echo x`). */
function literalOutput(call: NormalCall): string | null {
  if (call.wild.some((w) => w !== null)) return null;
  if (['cat', 'tee'].includes(call.program) && call.stdinText !== null && !call.stdinDynamic) {
    return call.stdinText;
  }
  if (call.program === 'echo') {
    let i = 0;
    while (i < call.args.length && /^-[nE]+$/.test(call.args[i] ?? '')) i++;
    return call.args.slice(i).join(' ');
  }
  return null;
}

/** Records the script files a Bash call writes (`cat > x.sh <<EOF`, `tee x.sh <<EOF`). */
function recordScripts(ctx: ReadContext, call: NormalCall): void {
  if (call.shell !== 'bash') return;
  const text = literalOutput(call);
  for (const r of call.redirects) {
    if (r.wild || !writesFile(r.op, r.target)) continue;
    const overwrite = /^1?>\|?$/.test(r.op);
    ctx.scripts.set(scriptKey(r.target), overwrite ? text : null);
  }
  if (call.program === 'tee') {
    call.args.forEach((a, i) => {
      if (a.startsWith('-') || call.wild[i] != null) return;
      const append = call.args.some((o) => o === '-a' || o === '--append');
      ctx.scripts.set(scriptKey(a), append ? null : text);
    });
  }
}

/** Normalises one raw call, tracks the cwd, unwraps wrappers and queues nested text. */
export function emitCall(ctx: ReadContext, given: RawCall, scope: Scope): NormalCall | null {
  let raw = given;
  if (raw.computedName) {
    ctx.report('computed-program', 'the program name is computed at run time', raw.text);
    return null;
  }
  // An alias defined earlier in this command renames the program (round 2).
  for (let hops = 0; raw.shell === 'pwsh' && hops < 5; hops++) {
    const name = baseName(raw.name, 'pwsh');
    if (!ctx.aliases.pwsh.has(name)) break;
    const value = ctx.aliases.pwsh.get(name) ?? null;
    if (value === null) {
      ctx.report('computed-program', 'runs an alias set from a computed value', raw.text);
      return null;
    }
    raw = { ...raw, name: value };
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
    seq: scope.sequential === true && ctx.atRoot ? ctx.nextSeq() : null,
    ...(ctx.outers.length > 0 ? { outers: [...ctx.outers] } : {}),
  };
  ctx.calls.push(call);
  const expanding = scope.wrappers.includes(`alias ${raw.name}`);
  if (raw.shell === 'bash' && ctx.aliases.bash.has(raw.name) && !expanding) {
    withFollowing(ctx, call, () => {
      runBashAlias(ctx, raw, ctx.aliases.bash.get(raw.name) ?? null, scope);
    });
  }
  if (raw.shell === 'bash' && /[\\/]/.test(raw.name)) {
    // `./clean.sh` after `cat > clean.sh <<EOF`: the script is in the text.
    withFollowing(ctx, call, () => runWrittenScript(ctx, raw.name, call, scope.cwd));
  }
  for (const [name, value] of bashAliasDefinitions(call)) ctx.aliases.bash.set(name, value);
  const psAlias = psAliasDefinition(call);
  if (psAlias !== null) {
    if (psAlias.name === null) {
      ctx.report('computed-text', 'defines an alias with a computed name', call.text);
    } else ctx.aliases.pwsh.set(psAlias.name, psAlias.value);
  }
  follow(ctx, call, scope);
  recordScripts(ctx, call);
  return call;
}

/** Runs `fn` with `call` as the call whose nested texts are queued. */
function withFollowing(ctx: ReadContext, call: NormalCall, fn: () => void): void {
  const before = ctx.following;
  ctx.following = call;
  try {
    fn();
  } finally {
    ctx.following = before;
  }
}

// ---------- what a call runs ----------

function follow(ctx: ReadContext, call: NormalCall, scope: Scope): void {
  withFollowing(ctx, call, () => {
    followCall(ctx, call, scope);
  });
}

function followCall(ctx: ReadContext, call: NormalCall, scope: Scope): void {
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
    const a = slashWord(word, spec, call.shell);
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

/** Package runners: the word they run is a package spec (`rimraf@5`, `firebase-tools`). */
const PACKAGE_RUNNERS = new Set(['npx', 'pnpx', 'bunx', 'npm', 'pnpm', 'yarn', 'bun']);
/** Packages whose program has another name than the package (round 2). */
const PACKAGE_BINS: Readonly<Record<string, string>> = {
  'firebase-tools': 'firebase',
  'netlify-cli': 'netlify',
  '@railway/cli': 'railway',
  'aws-cdk': 'cdk',
  '@angular/cli': 'ng',
};

/** The program a package spec runs: no version (`rimraf@5`), the package's own bin name. */
export function packageProgram(word: string, shell: ShellKind): string {
  const unquoted = word.replace(/^["']|["']$/g, '');
  const spec = unquoted.replace(/^(@?[^@]+)@[^/\\]*$/, '$1');
  return PACKAGE_BINS[spec.toLowerCase()] ?? programOf(spec, shell);
}

/** fd's placeholders (`{}`, `{/}`, `{//}`, `{.}`, `{/.}`): the found path, computed. */
const FD_PLACEHOLDER = /\{\/{0,2}\.?\}/;

/**
 * Wrapper calls that get the words xargs or fd append at run time from their inner call: a
 * wrapper with a literal program passes them on (`xargs npx prettier` appends to prettier).
 */
const PENDING_TAIL = new WeakSet<NormalCall>();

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
  const fd = call.program === 'fd' || call.program === 'fdfind';
  const replace = call.program === 'xargs' ? xargsReplace(call, index) : null;
  const placeholder = (w: string): boolean =>
    fd ? FD_PLACEHOLDER.test(w) : replace !== null && w.includes(replace);
  if (call.wild[index] != null || placeholder(word)) {
    ctx.report('computed-program', `${call.program} runs a computed command`, call.text);
    return;
  }
  const args = call.args.slice(index + 1, end);
  const wild = call.wild
    .slice(index + 1, end)
    .map((w, k): Wild => (placeholder(args[k] ?? '') ? 'any' : w));
  const globs = call.globs.slice(index + 1, end);
  const program = PACKAGE_RUNNERS.has(call.program)
    ? packageProgram(word, call.shell)
    : programOf(word, call.shell);
  const innerCall: NormalCall = {
    ...call,
    program,
    args,
    wild,
    globs,
    fromPipe: call.program === 'find' || fd ? null : call.fromPipe,
    depth,
    wrappers: [...call.wrappers, call.program],
  };
  // xargs (and fd without a placeholder) append the words they read after the command's own
  // (`xargs git checkout --`); a wrapper with a literal program passes them on (round 2).
  const tail =
    (call.program === 'xargs' && replace === null) ||
    (fd && !args.some(placeholder)) ||
    PENDING_TAIL.has(call);
  if (tail) {
    const withTail: NormalCall = {
      ...innerCall,
      args: [...args, ''],
      wild: [...wild, 'pos'],
      globs: [...globs, false],
    };
    const spec = WRAPPERS[program];
    const read = spec === undefined ? null : innerOf(program, spec, withTail).inner;
    if (read?.kind === 'call' && read.index < args.length) PENDING_TAIL.add(innerCall);
    else
      Object.assign(innerCall, { args: withTail.args, wild: withTail.wild, globs: withTail.globs });
  }
  innerCall.cwd = innerCallCwd(ctx, call, innerCall, scope, base);
  ctx.calls.push(innerCall);
  follow(ctx, innerCall, scope);
}

/** `fd ... -x rm -rf`, `fd ... --exec-batch cmd`: the command after the option, up to `;`. */
function fdInners(call: NormalCall): { index: number; end: number }[] {
  const out: { index: number; end: number }[] = [];
  for (let i = 0; i < call.args.length; i++) {
    if (!['-x', '--exec', '-X', '--exec-batch'].includes(call.args[i] ?? '')) continue;
    let end = i + 1;
    while (end < call.args.length && call.args[end] !== ';') end++;
    if (end > i + 1) out.push({ index: i + 1, end });
    i = end;
  }
  return out;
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
  if (call.program === 'fd' || call.program === 'fdfind') {
    for (const inner of fdInners(call))
      emitInner(ctx, call, scope, inner.index, inner.end, call.cwd);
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
