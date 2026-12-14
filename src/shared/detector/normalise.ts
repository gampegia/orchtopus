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
  recordScript,
  runWrittenScript,
  writesFile,
  pwshExe,
  PWSH,
  SHELLS,
  source,
  startProcess,
  trap,
} from './shells';
import { REMOVE_ITEM_ALIASES } from './program-names';
import { gitGlobalCount } from './triggers';
import { findInners, innerOf, readOption, slashWord, WRAPPERS, type WrapperSpec } from './wrappers';
import type { Cwd, NormalCall, ShellKind, Wild } from './types';

// ---------- names ----------

const PS_ALIASES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(REMOVE_ITEM_ALIASES.map((a) => [a, 'remove-item'])),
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
  /**
   * The place every stage of a pipeline shares: the stages run at the same time, after the
   * calls before the pipeline and before the calls after it (round 3, lead decision 3).
   */
  seqGroup?: number;
  /** Another command uses the output of the calls here (see `NormalCall.captured`). */
  captured?: boolean;
}

/**
 * `Set-Item Alias:g git`, `New-Item -Path Alias:\g -Value git`: an alias defined through the
 * Alias: drive (round 4).
 */
function aliasDriveDefinition(
  call: NormalCall,
): { name: string | null; value: string | null } | null {
  if (call.program !== 'set-item' && call.program !== 'new-item' && call.program !== 'si') {
    return null;
  }
  let path: number | null = null;
  let value: number | null = null;
  const positionals: number[] = [];
  for (let i = 0; i < call.args.length; i++) {
    const m = /^-([a-z]+)$/i.exec(call.args[i] ?? '');
    if (m === null || call.wild[i] === 'pos') {
      positionals.push(i);
      continue;
    }
    const param = (m[1] ?? '').toLowerCase();
    if (param.length >= 2 && ['path', 'literalpath', 'name'].some((p) => p.startsWith(param))) {
      path = i + 1;
      i++;
    } else if (param.length >= 2 && 'value'.startsWith(param)) {
      value = i + 1;
      i++;
    } else if (param === 'itemtype' || param === 'type') i++;
  }
  path ??= positionals.shift() ?? null;
  value ??= positionals.shift() ?? null;
  const target = path === null ? null : /^alias:\\?(.+)$/i.exec(call.args[path] ?? '');
  if (target == null || value === null) return null;
  const name = call.wild[path ?? -1] != null ? null : (target[1] ?? '').toLowerCase();
  return { name, value: call.wild[value] != null ? null : (call.args[value] ?? null) };
}

/** `Set-Alias g git` / `New-Alias -Name g -Value git`: the alias name and its command. */
function psAliasDefinition(call: NormalCall): { name: string | null; value: string | null } | null {
  const drive = aliasDriveDefinition(call);
  if (drive !== null) return drive;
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

/** printf's escapes in a format or a `%b` argument. */
const PRINTF_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  t: '\t',
  r: '\r',
  '\\': '\\',
  '"': '"',
  "'": "'",
  a: '\u0007',
  b: '\b',
  f: '\f',
  v: '\v',
  e: '\u001b',
};

function printfEscapes(text: string): string {
  return text.replace(/\\(.)/gs, (match, ch: string) => PRINTF_ESCAPES[ch] ?? match);
}

/**
 * What `printf FORMAT ARGS...` prints when the format has only `%s`, `%b` and `%%`; the format
 * is used again until the arguments are used up (round 3: `printf '#!/bin/sh\nnpm test\n'`).
 */
function printfOutput(args: readonly string[]): string | null {
  const format = args[0];
  if (format === undefined) return null;
  const specs = format.match(/%./g) ?? [];
  if (specs.some((m) => !['%s', '%b', '%%'].includes(m))) return null;
  const slots = specs.filter((m) => m !== '%%').length;
  const rest = args.slice(1);
  let out = '';
  let at = 0;
  do {
    out += printfEscapes(format).replace(/%[sb%]/g, (m) => {
      if (m === '%%') return '%';
      const value = rest[at++] ?? '';
      return m === '%b' ? printfEscapes(value) : value;
    });
  } while (slots > 0 && at < rest.length);
  return out;
}

/**
 * The text a call writes to its output when it is literal (`cat <<EOF`, `echo x`, `printf`).
 * A heredoc with `$VAR` in it is its text as written: the variables stay variables, which the
 * reader of the script sees as computed words (round 3).
 */
function literalOutput(call: NormalCall): string | null {
  if (call.wild.some((w) => w !== null)) return null;
  if (['cat', 'tee'].includes(call.program) && call.stdinText !== null) return call.stdinText;
  if (call.program === 'echo') {
    let i = 0;
    let escapes = false;
    for (; i < call.args.length && /^-[neE]+$/.test(call.args[i] ?? ''); i++) {
      const flags = call.args[i] ?? '';
      const on = flags.lastIndexOf('e');
      const off = flags.lastIndexOf('E');
      if (on !== off) escapes = on > off;
    }
    const text = call.args.slice(i).join(' ');
    // `echo -e 'a\n.env'` prints two lines (review); `\c` ends the output early.
    if (!escapes) return text;
    return text.includes('\\c') ? null : printfEscapes(text);
  }
  if (call.program === 'printf') return printfOutput(call.args);
  return null;
}

/**
 * Records the script files a Bash call writes (`cat > x.sh <<EOF`, `tee x.sh <<EOF`, `echo x
 * >> x.sh`). An append adds its text to what an earlier call wrote; a file this command did not
 * write before counts with the appended text only, like any script it did not write (round 3).
 */
function recordScripts(ctx: ReadContext, call: NormalCall): void {
  if (call.shell !== 'bash') return;
  const text = literalOutput(call);
  for (const r of call.redirects) {
    if (!writesFile(r.op, r.target)) continue;
    const append = r.op.endsWith('>>');
    recordScript(ctx, r.target, r.wild, call.cwd, text, append);
  }
  if (call.program === 'tee') {
    const append = call.args.some((o) => o === '-a' || o === '--append');
    call.args.forEach((a, i) => {
      if (a.startsWith('-')) return;
      recordScript(ctx, a, call.wild[i] != null, call.cwd, text, append);
    });
  }
}

/** Normalises one raw call, tracks the cwd, unwraps wrappers and queues nested text. */
export function emitCall(ctx: ReadContext, given: RawCall, scope: Scope): NormalCall | null {
  let raw = currentBranchWords(given);
  // `& "$PWD\node_modules\.bin\vitest.cmd"`: a known folder in front of a literal program
  // name; the program is that name (round 3).
  if (raw.computedName && KNOWN_FOLDER_PROGRAM.test(raw.name))
    raw = { ...raw, computedName: false };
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
    { home: ctx.deps.home, conditional: scope.conditional, cdPath: ctx.cdPath },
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
    seq: scope.sequential === true && ctx.atRoot ? (scope.seqGroup ?? ctx.nextSeq()) : null,
    ...(ctx.outers.length > 0 ? { outers: [...ctx.outers] } : {}),
    ...(scope.captured === true ? { captured: true } : {}),
  };
  // The previous stage of a pipe gives this call its output (security review).
  if (raw.fromPipe !== null && 'program' in raw.fromPipe) raw.fromPipe.captured = true;
  ctx.calls.push(call);
  const expanding = scope.wrappers.includes(`alias ${raw.name}`);
  if (raw.shell === 'bash' && ctx.aliases.bash.has(raw.name) && !expanding) {
    withFollowing(ctx, call, () => {
      runBashAlias(ctx, raw, ctx.aliases.bash.get(raw.name) ?? null, scope);
    });
  }
  if (raw.shell === 'bash' && /[\\/]/.test(raw.name)) {
    // `./clean.sh` after `cat > clean.sh <<EOF`: the script is in the text.
    withFollowing(ctx, call, () => runWrittenScript(ctx, raw.name, call, scope.cwd, false));
  }
  for (const [name, value] of bashAliasDefinitions(call)) ctx.aliases.bash.set(name, value);
  const psAlias = psAliasDefinition(call);
  if (psAlias !== null) {
    if (psAlias.name === null) {
      ctx.report('computed-text', 'defines an alias with a computed name', call.text);
    } else ctx.aliases.pwsh.set(psAlias.name, psAlias.value);
  }
  follow(ctx, call, scope);
  withFollowing(ctx, call, () => {
    outputSubstitution(ctx, call, scope);
  });
  recordScripts(ctx, call);
  return call;
}

/** What tee reads when it is literal: a heredoc, a here-string or a literal pipe. */
function teeInput(call: NormalCall): string | null {
  if (call.stdinText !== null) return call.stdinDynamic ? null : call.stdinText;
  const from = call.fromPipe;
  if (from === null) return null;
  return 'literalText' in from ? from.literalText : literalOutput(from);
}

/** A POSIX shell with only option switches, as a process substitution's whole command. */
const BARE_SHELL = /^\s*(?:\S*[\\/])?(bash|sh|zsh|dash|ksh|ash)(?:\.exe)?(\s+-[A-Za-z]+)*\s*$/;

/**
 * `echo 'cmd' > >(bash)`: the shell in an output process substitution reads the call's output
 * as its script (round 4). The substitution's own call is read where it stands.
 */
function outputSubstitution(ctx: ReadContext, call: NormalCall, scope: Scope): void {
  if (call.shell !== 'bash') return;
  const targets = call.redirects.filter((r) => /^\d*>>?$|^&>>?$/.test(r.op)).map((r) => r.target);
  // `tee >(bash) <<< 'cmd'`: tee writes its input to the substitution too.
  if (call.program === 'tee') targets.push(...call.args.filter((_a, i) => call.wild[i] != null));
  for (const target of targets) {
    const m = /^>\(([\s\S]*)\)$/.exec(target);
    if (m === null || !BARE_SHELL.test(m[1] ?? '')) continue;
    const text = call.program === 'tee' ? teeInput(call) : literalOutput(call);
    if (text === null) {
      ctx.report('computed-text', 'feeds a shell the output of a command', call.text);
      continue;
    }
    ctx.nested(text, 'bash', call.depth + 1, scope.cwd, scope.wrappers);
  }
}

/** A program path that starts with a folder variable and ends in a literal name. */
const KNOWN_FOLDER_PROGRAM =
  /^\$(?:\{(?:pwd|home|psscriptroot)\}|pwd|home|psscriptroot|env:\w+)[\\/](?:[^$`]*[\\/])?[^$`\\/]+$/i;

/** `$(git branch --show-current)`, `(git rev-parse --abbrev-ref HEAD)`: the current branch. */
const CURRENT_BRANCH =
  /^\$?\(\s*git\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+(?:HEAD|@)|symbolic-ref\s+--short\s+HEAD)\s*\)$/i;

/**
 * `git push origin "$(git branch --show-current)"` pushes the current branch, like `git push
 * origin HEAD`: the word is read as `HEAD` (round 3). The substitution is still read as a call.
 */
function currentBranchWords(raw: RawCall): RawCall {
  if (programOf(raw.name, raw.shell) !== 'git' || !raw.args.includes('push')) return raw;
  if (!raw.args.some((a, i) => raw.wild[i] != null && CURRENT_BRANCH.test(a.trim()))) return raw;
  return {
    ...raw,
    args: raw.args.map((a, i) =>
      raw.wild[i] != null && CURRENT_BRANCH.test(a.trim()) ? 'HEAD' : a,
    ),
    wild: raw.wild.map((w, i) =>
      w != null && CURRENT_BRANCH.test((raw.args[i] ?? '').trim()) ? null : w,
    ),
  };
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
    storedGitCommand(ctx, call, scope);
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

/** A plain literal pager: `cat`, `less` or `more` with option switches only. */
export const PLAIN_PAGER_VALUE = /^\s*(cat|less|more)(\s+-[A-Za-z]+)*\s*$/;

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
  const words = gitConfigWords(call.args);
  const keys = words.map((w) => w.split('=')[0] ?? '');
  const alias = keys.some((k) => /^alias\./i.test(k));
  // A plain pager (`core.pager=cat`, `less -R`) is not a command (round 4, lead decision 2).
  const runs = words.some((w, i) => {
    const key = keys[i] ?? '';
    if (!RUNS_COMMAND.test(key)) return false;
    const pager = /^(core\.pager|pager\..+)$/i.test(key);
    return !(pager && PLAIN_PAGER_VALUE.test(w.slice(key.length + 1)));
  });
  if (alias) ctx.report('inline-git-alias', 'defines a git alias inline', call.text);
  else if (runs) {
    ctx.report('inline-git-alias', 'sets a git config key that runs a command', call.text);
  }
}

/** `git config` options whose next word is their value, not the key. */
const GIT_CONFIG_VALUE_OPTIONS = new Set(['-f', '--file', '--blob', '--type', '--default']);

/**
 * `git config core.pager 'rm -rf x'`: a stored key whose value git runs as a command later
 * (security review). The value is read as a command; alias keys have their own check, and a
 * plain pager is no command.
 */
function storedGitCommand(ctx: ReadContext, call: NormalCall, scope: Scope): void {
  const at = gitGlobalCount(call.args);
  if ((call.args[at] ?? '').toLowerCase() !== 'config') return;
  const words: number[] = [];
  for (let i = at + 1; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    if (GIT_CONFIG_VALUE_OPTIONS.has(a)) i++;
    else if (!a.startsWith('-') || call.wild[i] != null) words.push(i);
  }
  // `git config set key value` (git 2.46) names its action first.
  if (call.args[words[0] ?? -1] === 'set') words.shift();
  const [key, value] = words;
  if (key === undefined || value === undefined) return;
  const name = call.args[key] ?? '';
  if (!RUNS_COMMAND.test(name) || /^alias\./i.test(name)) return;
  const text = call.args[value] ?? '';
  if (call.wild[key] != null || call.wild[value] != null) {
    ctx.report('computed-text', 'stores a command git runs, built at run time', call.text);
    return;
  }
  if (/^(core\.pager|pager\..+)$/i.test(name) && PLAIN_PAGER_VALUE.test(text)) return;
  if (/^core\.hookspath$/i.test(name)) {
    ctx.report('inline-git-alias', 'sets a git config key that runs a command', call.text);
    return;
  }
  const cwd: CwdState = { cwd: unknownCwd('git runs it later'), stack: [], moves: 0 };
  ctx.nested(text, 'bash', call.depth + 1, cwd, [...scope.wrappers, 'git']);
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
  const opts = { home: ctx.deps.home, conditional: scope.conditional, cdPath: ctx.cdPath };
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
const PACKAGE_RUNNERS = new Set([
  'npx',
  'pnpx',
  'bunx',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'uv',
  'uvx',
  'pipx',
]);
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
  // `rimraf@5`; Python specs too (`twine==5.0`, `twine[keyring]>=5`, round 3).
  const spec = unquoted
    .replace(/^(@?[^@]+)@[^/\\]*$/, '$1')
    .replace(/^([\w.-]+)(?:\[[^\]]*\])?(?:[=<>!~]=?.*)?$/, '$1');
  return PACKAGE_BINS[spec.toLowerCase()] ?? programOf(spec, shell);
}

/** fd's placeholders (`{}`, `{/}`, `{//}`, `{.}`, `{/.}`): the found path, computed. */
const FD_PLACEHOLDER = /\{\/{0,2}\.?\}/;

/** Words xargs or fd append to the command they run. */
interface Tail {
  args: string[];
  wild: Wild[];
}

/** Words read at run time: one computed positional word stands for them. */
const UNKNOWN_TAIL: Tail = { args: [''], wild: ['pos'] };

/**
 * Wrapper calls that get the words xargs or fd append at run time from their inner call: a
 * wrapper with a literal program passes them on (`xargs npx prettier` appends to prettier).
 */
const PENDING_TAIL = new WeakMap<NormalCall, Tail>();

/** xargs options that read the items another way than blank-separated stdin. */
const XARGS_SPLIT = /^(-0|--null|-d|--delimiter|-a|--arg-file|-E|--eof|-e)/;
const MAX_XARGS_ITEMS = 64;

/** Blank-separated items with xargs' quotes and backslashes; null when a quote is open. */
function xargsItems(text: string): string[] | null {
  const items: string[] = [];
  const re = /\s*((?:[^\s'"\\]|\\[\s\S]|'[^']*'|"[^"]*")+)/gy;
  let m: RegExpExecArray | null;
  let at = 0;
  while ((m = re.exec(text)) !== null) {
    at = re.lastIndex;
    items.push((m[1] ?? '').replace(/'([^']*)'|"([^"]*)"|\\([\s\S])/g, '$1$2$3'));
  }
  return text.slice(at).trim() === '' ? items : null;
}

/**
 * The items xargs appends: the literal words piped or fed into it (`echo --hard | xargs git
 * reset`, `xargs cat <<< .env`, round 4); one computed word when they are not known.
 */
function xargsTail(call: NormalCall, index: number): Tail {
  if (call.args.slice(0, index).some((a) => XARGS_SPLIT.test(a))) return UNKNOWN_TAIL;
  const from = call.fromPipe;
  const text =
    from === null
      ? call.stdinDynamic
        ? null
        : call.stdinText
      : 'literalText' in from
        ? from.literalText
        : literalOutput(from);
  if (text === null) return UNKNOWN_TAIL;
  const items = xargsItems(text);
  if (items === null || items.length > MAX_XARGS_ITEMS) return UNKNOWN_TAIL;
  return { args: items, wild: items.map(() => null) };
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
    // A wrapper that detaches returns at once: what it runs has no place in the sequence.
    seq: detaches(call) ? null : (call.seq ?? null),
  };
  // xargs (and fd without a placeholder) append the words they read after the command's own
  // (`xargs git checkout --`); a wrapper with a literal program passes them on (round 2).
  const tail =
    PENDING_TAIL.get(call) ??
    (call.program === 'xargs' && replace === null
      ? xargsTail(call, index)
      : fd && !args.some(placeholder)
        ? UNKNOWN_TAIL
        : null);
  if (tail !== null) {
    const withTail: NormalCall = {
      ...innerCall,
      args: [...args, ...tail.args],
      wild: [...wild, ...tail.wild],
      globs: [...globs, ...tail.args.map(() => false)],
    };
    const spec = WRAPPERS[program];
    const read = spec === undefined ? null : innerOf(program, spec, withTail).inner;
    if (read?.kind === 'call' && read.index < args.length) PENDING_TAIL.set(innerCall, tail);
    else
      Object.assign(innerCall, { args: withTail.args, wild: withTail.wild, globs: withTail.globs });
  }
  innerCall.cwd = innerCallCwd(ctx, call, innerCall, scope, base);
  ctx.calls.push(innerCall);
  follow(ctx, innerCall, scope);
}

/**
 * The wrapper starts its command and returns without waiting (`setsid -f`, `sudo -b`, `start`
 * without `/wait`), so a later call of the text may run before it (round 3).
 */
function detaches(call: NormalCall): boolean {
  const p = call.program;
  // The wrapper's own words: options, and `start`'s window title (`start "" /wait x`).
  const first = call.args.findIndex((a) => !/^[-/]/.test(a) && !(p === 'start' && /^$|\s/.test(a)));
  const words = call.args.slice(0, first === -1 ? undefined : first).map((a) => a.toLowerCase());
  if (p === 'setsid') return !words.some((a) => a === '-w' || a === '--wait' || /^-[cf]*w/.test(a));
  if (p === 'sudo') return words.some((a) => a === '--background' || /^-[a-z]*b/i.test(a));
  if (p === 'start') return !words.some((a) => a === '/wait' || a === '//wait');
  return p === 'daemonize';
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

/** A runner whose options (or positional words) are command lines it runs (round 3). */
interface StringRunner {
  /** Options with a value that is not a command, and how many words that value is. */
  values: Readonly<Record<string, number>>;
  /** Options whose value is a command line. */
  commands: readonly string[];
  /** Every positional word is a command line too. */
  positional: boolean;
  shell: ShellKind;
}

const one = (words: string): Record<string, number> =>
  Object.fromEntries(words.split(' ').map((o) => [o, 1]));

const STRING_RUNNERS: Readonly<Record<string, StringRunner>> = {
  // hyperfine runs each command line, and its prepare, setup and cleanup commands, through
  // the shell (cmd.exe on Windows).
  hyperfine: {
    values: {
      ...one(
        '-w --warmup -m --min-runs -M --max-runs -r --runs -S --shell -u --time-unit --style ' +
          '--sort --export-asciidoc --export-csv --export-json --export-markdown ' +
          '--export-orgmode --output --input -n --command-name -D --parameter-step-size',
      ),
      '-P': 3,
      '--parameter-scan': 3,
      '-L': 2,
      '--parameter-list': 2,
    },
    commands: ['-p', '--prepare', '-s', '--setup', '-c', '--cleanup', '--conclude', '--reference'],
    positional: true,
    shell: 'cmd',
  },
  // nodemon runs its script file with node, or the `--exec` command line.
  nodemon: {
    values: one('-w --watch -e --ext -i --ignore -d --delay --signal --config --cwd -V'),
    commands: ['-x', '--exec'],
    positional: false,
    shell: 'cmd',
  },
};

/** Reads the command lines a string runner runs. */
function stringRunner(ctx: ReadContext, call: NormalCall, spec: StringRunner): void {
  const depth = call.depth + 1;
  const wrappers = [...call.wrappers, call.program];
  const run = (i: number, text: string): void => {
    if (call.wild[i] != null) {
      ctx.report('computed-text', `${call.program} runs text built at run time`, call.text);
      return;
    }
    ctx.nested(text, spec.shell, depth, { cwd: call.cwd, stack: [], moves: 0 }, wrappers);
  };
  for (let i = 0; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    if (a === '--') break;
    const eq = a.indexOf('=');
    const name = a.startsWith('--') && eq !== -1 ? a.slice(0, eq) : a;
    if (spec.commands.includes(name)) {
      if (name !== a) run(i, a.slice(eq + 1));
      else run(++i, call.args[i] ?? '');
      continue;
    }
    if (a.startsWith('-')) {
      if (name === a) i += spec.values[a] ?? 0;
      continue;
    }
    if (spec.positional) run(i, a);
  }
}

/** GNU parallel options with a value. */
const PARALLEL_VALUES = new Set(
  (
    '-j --jobs -P --max-procs -S --sshlogin --sshloginfile --slf -a --arg-file --joblog ' +
    '--results --res -N -n -L -l --max-args --max-lines -d --delimiter -E --eof -I --replace ' +
    '--colsep -C --env --tmpdir --workdir --wd --timeout --delay --halt --memfree --load ' +
    '--retries --basefile --bf --return --transfer-file --tf --tagstring --block --blocksize ' +
    '--header --rpl --limit --sshdelay --termseq --arg-sep --arg-file-sep --semaphorename ' +
    '--id --nice --shebang-wrap --compress-program --decompress-program'
  ).split(' '),
);
/** GNU parallel's replacement strings: `{}`, `{.}`, `{/}`, `{//}`, `{/.}`, `{#}`, `{%}`, `{2}`. */
const PARALLEL_PLACEHOLDER = /\{\d*(?:\/\/|\/\.|\/|\.|#|%)?\}/g;
const PARALLEL_SEPARATOR = /^:{3,4}\+?$/;
/** A value parallel reads at run time (stdin, a file): a computed word in the command. */
const PARALLEL_UNKNOWN = '"$PARALLEL_ARG"';
const MAX_PARALLEL_RUNS = 16;

/**
 * GNU parallel: the command words (joined, as parallel runs them through the shell) with each
 * argument of the `:::` lists put in place of `{}`, or appended (round 3).
 */
function parallel(ctx: ReadContext, call: NormalCall): void {
  const args = call.args;
  let i = 0;
  while (i < args.length && (args[i] ?? '').startsWith('-') && args[i] !== '--') {
    i += PARALLEL_VALUES.has(args[i] ?? '') ? 2 : 1;
  }
  if (args[i] === '--') i++;
  let sep = i;
  while (sep < args.length && !PARALLEL_SEPARATOR.test(args[sep] ?? '')) sep++;
  if (call.wild.slice(i, sep).some((w) => w != null)) {
    ctx.report('computed-text', 'parallel runs text built at run time', call.text);
    return;
  }
  // The `:::` lists; `::::` reads its arguments from files: their words are not known.
  const groups: string[][] = [];
  for (let k = sep; k < args.length;) {
    const fromFiles = (args[k] ?? '').startsWith('::::');
    const items: string[] = [];
    k++;
    while (k < args.length && !PARALLEL_SEPARATOR.test(args[k] ?? '')) {
      items.push(fromFiles || call.wild[k] != null ? PARALLEL_UNKNOWN : bashQuote(args[k] ?? ''));
      k++;
    }
    groups.push(items.length === 0 ? [PARALLEL_UNKNOWN] : items);
  }
  if (groups.length === 0) groups.push([PARALLEL_UNKNOWN]); // stdin, like xargs
  let combos: string[][] = [[]];
  for (const g of groups) combos = combos.flatMap((c) => g.map((v) => [...c, v]));
  if (combos.length > MAX_PARALLEL_RUNS) combos = [groups.map(() => PARALLEL_UNKNOWN)];
  const command = args.slice(i, sep).join(' ');
  const depth = call.depth + 1;
  const wrappers = [...call.wrappers, call.program];
  const placed = command.search(PARALLEL_PLACEHOLDER) !== -1;
  for (const combo of combos) {
    const filled = command.replace(PARALLEL_PLACEHOLDER, (m) => {
      if (m === '{}') return combo.join(' ');
      const n = /^\{(\d+)\}$/.exec(m);
      return n === null ? PARALLEL_UNKNOWN : (combo[Number(n[1]) - 1] ?? PARALLEL_UNKNOWN);
    });
    // Without a command the arguments are the command lines (`parallel ::: 'a' 'b'`).
    const text =
      command === ''
        ? combo.map((v) => (v === PARALLEL_UNKNOWN ? v : unquoteBash(v))).join(' ')
        : placed
          ? filled
          : `${filled} ${combo.join(' ')}`;
    ctx.nested(text, 'bash', depth, { cwd: call.cwd, stack: [], moves: 0 }, wrappers);
  }
}

/** The word a `bashQuote` made, as it was. */
function unquoteBash(quoted: string): string {
  return quoted.slice(1, -1).replace(/'\\''/g, "'");
}

/** `uv tool run x`, the long form of `uvx x`: the index where uvx's own words start. */
function uvToolRun(call: NormalCall): number | null {
  const spec = WRAPPERS.uv;
  if (call.program !== 'uv' || spec === undefined) return null;
  const words: number[] = [];
  for (let i = 0; i < call.args.length && words.length < 2; i++) {
    const a = call.args[i] ?? '';
    if (a.startsWith('-')) {
      if (readOption(a, spec).takesNext) i++;
      continue;
    }
    words.push(i);
  }
  const [tool, run] = words;
  if (tool === undefined || run === undefined) return null;
  if (call.args[tool] !== 'tool' || call.args[run] !== 'run') return null;
  return run + 1;
}

/** docker's global options with a value (`docker --context x compose ...`). */
const DOCKER_GLOBAL_VALUES = new Set([
  '-H',
  '--host',
  '-c',
  '--context',
  '--config',
  '-l',
  '--log-level',
]);

/** `docker compose ...`: the index where the compose words start; null when not that (round 4). */
function composeStart(call: NormalCall): number | null {
  if (call.program !== 'docker' && call.program !== 'podman') return null;
  for (let i = 0; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    if (a.startsWith('-')) {
      if (DOCKER_GLOBAL_VALUES.has(a)) i++;
      continue;
    }
    return a === 'compose' && call.wild[i] == null ? i + 1 : null;
  }
  return null;
}

/** Emits what a wrapper runs when its grammar starts at `from` (`uv tool run`, `docker compose`). */
function unwrapFrom(
  ctx: ReadContext,
  call: NormalCall,
  scope: Scope,
  from: number,
  spec: WrapperSpec,
  name: string,
): void {
  const rest = { ...call, args: call.args.slice(from), wild: call.wild.slice(from) };
  const read = innerOf(name, spec, rest).inner;
  if (read?.kind === 'call') {
    emitInner(ctx, call, scope, from + read.index, call.args.length, call.cwd);
  }
}

function unwrap(ctx: ReadContext, call: NormalCall, scope: Scope): void {
  if (call.program === 'concurrently') {
    concurrently(ctx, call);
    return;
  }
  const runner = STRING_RUNNERS[call.program];
  if (runner !== undefined) {
    stringRunner(ctx, call, runner);
    return;
  }
  if (call.program === 'parallel') {
    parallel(ctx, call);
    return;
  }
  const toolRun = uvToolRun(call);
  if (toolRun !== null && WRAPPERS.uvx !== undefined) {
    unwrapFrom(ctx, call, scope, toolRun, WRAPPERS.uvx, 'uvx');
    return;
  }
  const compose = composeStart(call);
  const composeSpec = WRAPPERS['docker-compose'];
  if (compose !== null && composeSpec !== undefined) {
    unwrapFrom(ctx, call, scope, compose, composeSpec, 'docker-compose');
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
