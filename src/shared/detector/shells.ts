// Shells and evaluators (spec 3.1): `bash -c`, a heredoc or pipe into a shell, `pwsh -Command`
// and `-EncodedCommand`, `cmd /c`, `eval`, `iex` and `Start-Process` queue their text for the
// right reader. Text that is built at run time is reported, never guessed.
import { Buffer } from 'node:buffer';
import { loseCwd, resolveCwd, unknownCwd, type CwdState } from './cwd';
import type { ReadContext } from './read';
import type { NormalCall, ShellKind } from './types';

export const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'ash']);
export const PWSH = new Set(['pwsh', 'powershell', 'pwsh-preview']);
const ECHO = new Set(['echo', 'write-output', 'write-host']);
const FILE_READERS = new Set(['cat', 'type', 'get-content']);
const STDIN_FILES = new Set(['/dev/stdin', '/proc/self/fd/0', '/dev/fd/0', '-']);

/** A word that moves the cwd when the text runs in this shell (cheap and broad on purpose). */
export const LOCATION_WORD =
  /(^|[^\w-])(cd|chdir|pushd|popd|sl|set-location|push-location|pop-location)\b/i;

/** Redirect operators that write a file (`>`, `>>`, `&>`, `>&` to a file, `<>`). */
export function writesFile(op: string, target: string): boolean {
  if (!op.includes('>')) return false;
  return !(op.endsWith('&') && /^(\d+-?|-)$/.test(target));
}

/** A script path as the key of `ReadContext.scripts`. */
export function scriptKey(word: string): string {
  return word
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .toLowerCase();
}

/** Runs a script file written earlier in the same command; false when none was. */
export function runWrittenScript(
  ctx: ReadContext,
  word: string,
  call: NormalCall,
  cwd: CwdState,
): boolean {
  const key = scriptKey(word);
  if (!ctx.scripts.has(key)) return false;
  const text = ctx.scripts.get(key) ?? null;
  if (text === null) {
    ctx.report('computed-text', 'runs a script written earlier in this command', call.text);
  } else ctx.nested(text, 'bash', call.depth + 1, cwd);
  return true;
}

export function isComputed(call: NormalCall, from: number, to?: number): boolean {
  return call.wild.slice(from, to).some((w) => w !== null);
}

export function isProcessSubst(word: string): boolean {
  return word.startsWith('<(');
}

export function cwdState(call: NormalCall): CwdState {
  return { cwd: call.cwd, stack: [], moves: 0 };
}

function nested(ctx: ReadContext, call: NormalCall, text: string, shell: ShellKind): void {
  ctx.nested(text, shell, call.depth + 1, cwdState(call));
}

type PipeText =
  | { kind: 'text'; text: string; dynamic: boolean }
  | { kind: 'file' }
  | { kind: 'computed'; source: string };

const positionalsOf = (call: NormalCall): string[] =>
  call.args.filter((a) => !a.startsWith('-') || a === '-');

/** What a pipe feeds into this call: literal text, a script file, or text built at run time. */
function pipeText(from: NonNullable<NormalCall['fromPipe']>): PipeText {
  if ('literalText' in from) {
    return from.literalText === null
      ? { kind: 'computed', source: 'an expression' }
      : { kind: 'text', text: from.literalText, dynamic: false };
  }
  if (FILE_READERS.has(from.program)) {
    // `cat <<EOF | sh` pipes the heredoc; `cat file | sh` is like `sh file`; bare `cat` is stdin.
    if (from.stdinText !== null) {
      return { kind: 'text', text: from.stdinText, dynamic: from.stdinDynamic };
    }
    if (positionalsOf(from).some((a) => a !== '-')) return { kind: 'file' };
    return { kind: 'computed', source: `${from.program} of its own input` };
  }
  if (isComputed(from, 0)) return { kind: 'computed', source: from.program };
  if (from.program === 'echo' && from.shell !== 'pwsh') {
    // echo takes only a leading group of -n, -e and -E as options.
    let i = 0;
    while (i < from.args.length && /^-[neE]+$/.test(from.args[i] ?? '')) i++;
    return { kind: 'text', text: from.args.slice(i).join(' '), dynamic: false };
  }
  if (ECHO.has(from.program)) {
    return {
      kind: 'text',
      text: from.args.filter((a) => !a.startsWith('-')).join(' '),
      dynamic: false,
    };
  }
  if (from.program === 'printf') {
    const format = from.args[0] ?? '';
    if (/[%\\]/.test(format) || from.args.length !== 1) {
      return { kind: 'computed', source: 'printf with a format' };
    }
    return { kind: 'text', text: format, dynamic: false };
  }
  return { kind: 'computed', source: from.program };
}

/**
 * A shell that reads its commands from stdin: a heredoc, a here-string or a pipe. Returns the
 * literal text it queued, or null.
 */
function stdinOfShell(
  ctx: ReadContext,
  call: NormalCall,
  shell: ShellKind,
  cwd: CwdState = cwdState(call),
): string | null {
  if (call.stdinText !== null) {
    if (call.stdinDynamic) {
      ctx.report('computed-text', 'feeds a shell text that is built at run time', call.text);
    }
    ctx.nested(call.stdinText, shell, call.depth + 1, cwd);
    return call.stdinText;
  }
  // `bash < <(echo 'cmd')`, `sh < <(curl ...)`: the output of a process substitution is the
  // script. It is read as that command piped into the shell (round 2).
  const redirect = call.redirects.find((r) => /^0?<$/.test(r.op));
  const subst = redirect === undefined ? null : /^<\(([\s\S]*)\)$/.exec(redirect.target);
  if (subst !== null && call.shell === 'bash') {
    const into = shell === 'pwsh' ? `${call.program} -Command -` : call.program;
    ctx.nested(`${subst[1] ?? ''} | ${into}`, 'bash', call.depth + 1, cwd);
    return null;
  }
  if (
    redirect !== undefined &&
    !redirect.wild &&
    runWrittenScript(ctx, redirect.target, call, cwd)
  ) {
    return null;
  }
  if (call.fromPipe === null) return null; // an interactive shell
  const piped = pipeText(call.fromPipe);
  if (piped.kind === 'file') return null; // a script file, like `bash file.sh`: not read here
  if (piped.kind === 'computed') {
    ctx.report('computed-text', `pipes the output of ${piped.source} into a shell`, call.text);
    return null;
  }
  if (piped.dynamic) {
    ctx.report('computed-text', 'feeds a shell text that is built at run time', call.text);
  }
  ctx.nested(piped.text, shell, call.depth + 1, cwd);
  return piped.text;
}

export function posixShell(ctx: ReadContext, call: NormalCall): void {
  const i = call.args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
  if (i !== -1) {
    // Options may follow -c (`bash -c -x 'cmd'`, `bash -c -- 'cmd'`); the text is the next word.
    let j = i + 1;
    while (j < call.args.length) {
      const a = call.args[j] ?? '';
      if (a === '--') {
        j++;
        break;
      }
      if (/^[-+][oO]$/.test(a)) j += 2;
      else if (/^[-+][a-zA-Z]+$/.test(a)) j++;
      else break;
    }
    if (j >= call.args.length) {
      ctx.report('computed-text', 'a shell -c whose text comes from elsewhere', call.text);
      return;
    }
    if (isComputed(call, j, j + 1)) {
      ctx.report('computed-text', 'runs shell text that is built at run time', call.text);
      return;
    }
    nested(ctx, call, call.args[j] ?? '', 'bash');
    return;
  }
  if (call.args.some(isProcessSubst)) {
    ctx.report('computed-text', 'runs the output of another command', call.text);
    return;
  }
  const { first, stdin } = shellOperands(call);
  // `bash -s -- a b`: the script comes from stdin, the words after it are $1, $2, ...
  if (stdin) {
    stdinOfShell(ctx, call, 'bash');
    return;
  }
  const firstFile = call.args[first];
  if (firstFile !== undefined && !STDIN_FILES.has(firstFile)) {
    // A script file is not read here, unless this command wrote it (round 2); /dev/stdin is
    // stdin.
    if (call.wild[first] == null) runWrittenScript(ctx, firstFile, call, cwdState(call));
    return;
  }
  stdinOfShell(ctx, call, 'bash');
}

/** POSIX shell options with a value as the next word. */
const SHELL_VALUE_OPTIONS = new Set(['--rcfile', '--init-file']);

/**
 * The index of a shell's first operand (its script file) and whether an option group before it
 * holds `-s`. `-o name`, `+o name`, `-O name` and a group ending in them (`-euo pipefail`) take
 * the next word as a value (round 2).
 */
function shellOperands(call: NormalCall): { first: number; stdin: boolean } {
  let stdin = false;
  for (let i = 0; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    if (a === '--') return { first: i + 1, stdin };
    if (SHELL_VALUE_OPTIONS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('--')) continue;
    if (!/^[-+][a-zA-Z]+$/.test(a)) return { first: i, stdin };
    if (a.startsWith('-') && a.includes('s')) stdin = true;
    i += (a.slice(1).match(/[oO]/g) ?? []).length;
  }
  return { first: call.args.length, stdin };
}

/** `eval` and `iex` run their text in this shell: its cwd moves leak out. */
export function evaluate(ctx: ReadContext, call: NormalCall, scope: CwdState): void {
  const shell: ShellKind = call.program === 'eval' ? 'bash' : 'pwsh';
  let args = call.args.map((a, i) => ({ a, w: call.wild[i] ?? null }));
  if (shell === 'bash' && args[0]?.a === '--') args = args.slice(1);
  const words = args.filter(
    ({ a }) => !(shell === 'pwsh' && /^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i.test(a)),
  );
  if (words.length === 0) {
    const text = stdinOfShell(ctx, call, shell, scope);
    if (text === null || LOCATION_WORD.test(text)) loseCwd(scope, 'a cd inside eval');
    return;
  }
  if (words.some(({ w }) => w !== null)) {
    const text = call.text.trim();
    const rest = text.replace(/^\S+\s+/, '');
    const allowed = ctx.deps.shellInitAllow.some((form) => form === text || form === rest);
    if (!allowed) {
      ctx.report('computed-text', 'runs text that is built at run time', call.text);
      loseCwd(scope, 'a cd inside eval');
    }
    return;
  }
  const text = words.map(({ a }) => a).join(' ');
  ctx.nested(text, shell, call.depth + 1, scope);
  if (LOCATION_WORD.test(text)) loseCwd(scope, 'a cd inside eval');
}

/** `source file` / `. file` runs a script in this shell; it may move the cwd. */
export function source(ctx: ReadContext, call: NormalCall, scope: CwdState): void {
  if (call.args.some(isProcessSubst)) {
    ctx.report('computed-text', 'runs the output of another command', call.text);
  }
  // `source /dev/stdin <<EOF`: the script is the heredoc, the here-string or the pipe.
  const at = call.args[0] === '--' ? 1 : 0;
  const file = call.args[at];
  if (file !== undefined && STDIN_FILES.has(file) && file !== '-') {
    stdinOfShell(ctx, call, 'bash', scope);
  } else if (file !== undefined && call.wild[at] == null) {
    runWrittenScript(ctx, file, call, scope);
  }
  if (call.args.length > 0) loseCwd(scope, 'a sourced script may change the folder');
}

/** `trap 'cmd' EXIT` runs its text later, from whatever cwd the shell has then. */
export function trap(ctx: ReadContext, call: NormalCall): void {
  const start = call.args[0] === '--' ? 1 : 0;
  const first = call.args[start];
  if (first === undefined || call.args.length - start < 2) return;
  if (first === '-' || /^-[lp]$/.test(first)) return;
  if (isComputed(call, start, start + 1)) {
    ctx.report('computed-text', 'a trap runs text built at run time', call.text);
    return;
  }
  ctx.nested(first, 'bash', call.depth + 1, {
    cwd: unknownCwd('a trap runs later'),
    stack: [],
    moves: 0,
  });
}

const GIT_GLOBAL_VALUES = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--super-prefix',
  '--exec-path',
]);
const FILTER_BRANCH = new Set([
  '--tree-filter',
  '--index-filter',
  '--msg-filter',
  '--env-filter',
  '--commit-filter',
  '--parent-filter',
  '--tag-name-filter',
]);

/** Text or a program git runs: `submodule foreach`, `rebase --exec`, `bisect run`, filters. */
export type GitRun =
  | { kind: 'text'; index: number; end: number; text: string; cwd: 'call' | 'unknown' }
  | { kind: 'call'; index: number };

export function gitRuns(call: NormalCall): GitRun[] {
  const args = call.args;
  let sub = 0;
  while (sub < args.length && (args[sub] ?? '').startsWith('-')) {
    sub += GIT_GLOBAL_VALUES.has(args[sub] ?? '') ? 2 : 1;
  }
  const name = args[sub];
  const out: GitRun[] = [];
  if (name === 'submodule') {
    let i = sub + 1;
    while ((args[i] ?? '').startsWith('-')) i++;
    if (args[i] !== 'foreach') return out;
    i++;
    while ((args[i] ?? '').startsWith('-')) i++;
    if (i < args.length) {
      out.push({
        kind: 'text',
        index: i,
        end: args.length,
        text: args.slice(i).join(' '),
        cwd: 'unknown',
      });
    }
  } else if (name === 'rebase') {
    for (let i = sub + 1; i < args.length; i++) {
      const a = args[i] ?? '';
      if ((a === '-x' || a === '--exec') && i + 1 < args.length) {
        out.push({ kind: 'text', index: i + 1, end: i + 2, text: args[i + 1] ?? '', cwd: 'call' });
        i++;
      } else if (a.startsWith('-x') && a.length > 2) {
        // The glued short form: `-x'rm -rf x'` arrives as `-xrm -rf x`.
        out.push({ kind: 'text', index: i, end: i + 1, text: a.slice(2), cwd: 'call' });
      } else if (a.startsWith('--exec=')) {
        out.push({ kind: 'text', index: i, end: i + 1, text: a.slice(7), cwd: 'call' });
      }
    }
  } else if (name === 'bisect' && args[sub + 1] === 'run' && sub + 2 < args.length) {
    out.push({ kind: 'call', index: sub + 2 });
  } else if (name === 'filter-branch') {
    for (let i = sub + 1; i < args.length; i++) {
      if (FILTER_BRANCH.has(args[i] ?? '') && i + 1 < args.length) {
        out.push({
          kind: 'text',
          index: i + 1,
          end: i + 2,
          text: args[i + 1] ?? '',
          cwd: 'unknown',
        });
        i++;
      }
    }
  }
  return out;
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

export function pwshExe(ctx: ReadContext, call: NormalCall): void {
  // `-WorkingDirectory dir` (`-wd`): the script runs in that folder.
  let cwd: CwdState = cwdState(call);
  const run = (text: string): void => {
    ctx.nested(text, 'pwsh', call.depth + 1, cwd);
  };
  for (let i = 0; i < call.args.length; i++) {
    const a = (call.args[i] ?? '').toLowerCase().replace(/^\//, '-');
    if (!a.startsWith('-')) {
      if (isComputed(call, i)) {
        ctx.report('computed-text', 'runs PowerShell text built at run time', call.text);
        return;
      }
      // powershell.exe reads a bare argument as -Command; pwsh as -File for a .ps1.
      if (/\.ps1$/i.test(a)) return;
      run(call.args.slice(i).join(' '));
      return;
    }
    const name = a.slice(1);
    if (['e', 'ec'].includes(name) || (name.length >= 2 && 'encodedcommand'.startsWith(name))) {
      const decoded = decodeEncodedCommand(call.args[i + 1] ?? '');
      if (decoded === null) {
        ctx.report('undecodable', 'an encoded command that does not decode', call.text);
        return;
      }
      run(decoded);
      return;
    }
    if (name === 'c' || (name.length >= 2 && 'command'.startsWith(name))) {
      const rest = call.args.slice(i + 1);
      if (rest[0] === '-') {
        stdinOfShell(ctx, call, 'pwsh', cwd);
        return;
      }
      if (isComputed(call, i + 1)) {
        ctx.report('computed-text', 'runs PowerShell text built at run time', call.text);
        return;
      }
      run(rest.join(' '));
      return;
    }
    if (name === 'f' || (name.length >= 2 && 'file'.startsWith(name))) {
      // `-File -` reads the script from stdin; any other file is not read here.
      if (call.args[i + 1] === '-') stdinOfShell(ctx, call, 'pwsh', cwd);
      return;
    }
    if (call.program === 'powershell' && name.length >= 1 && 'version'.startsWith(name)) {
      // powershell.exe -Version 5.1 picks the engine and runs the rest (round 2); pwsh -v only
      // prints its version.
      i++;
      continue;
    }
    if (name === 'v' || name === 'version' || name === 'help' || name === '?') return;
    if (name === 'wd' || (name.length >= 3 && 'workingdirectory'.startsWith(name))) {
      i++;
      const folder =
        call.wild[i] != null
          ? unknownCwd('PowerShell in a computed folder')
          : resolveCwd(call.cwd, call.args[i] ?? '', 'pwsh', ctx.deps.home);
      cwd = { cwd: folder, stack: [], moves: 0 };
      continue;
    }
    if (prefixOf(PWSH_VALUES, name)) i++;
    else if (!prefixOf(PWSH_SWITCHES, name)) {
      ctx.report('unknown-option', `PowerShell option -${name} is not read`, call.text);
      return;
    }
  }
  stdinOfShell(ctx, call, 'pwsh', cwd);
}

/** `/s/q` becomes `/s`, `/q`; any other word is returned as it is. */
export function splitSwitches(word: string): string[] {
  return /^(\/[^/\s]+){2,}$/.test(word) ? word.split(/(?=\/)/) : [word];
}

/**
 * An argument as it appears on cmd.exe's line. Git Bash and PowerShell quote a native argument
 * only when it is empty or holds whitespace, so `&&` or `a&rd` arrive unquoted and cmd.exe
 * runs what follows them.
 */
function cmdQuote(arg: string): string {
  return arg === '' || /\s/.test(arg) ? `"${arg}"` : arg;
}

/** cmd.exe switches that do not take the command; `/c` and `/k` do. */
const CMD_SWITCH = /^\/(s|q|d|a|u|e:(on|off)|f:(on|off)|v:(on|off)|t:[0-9a-f]{1,2})$/i;

export function cmdExe(ctx: ReadContext, call: NormalCall): void {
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
        const glued = [m[2] ?? '', ...parts.slice(k + 1)].filter((p) => p !== '');
        const after = call.args.slice(i + 1);
        // One word after /c is the whole command line. Several words are separate arguments:
        // the calling shell quoted each one that needs it when it built cmd.exe's line.
        const words =
          glued.length === 0 && after.length === 1 ? after : [...glued, ...after.map(cmdQuote)];
        nested(ctx, call, words.join(' ').trim(), 'cmd');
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

const START_VALUES = [
  'filepath',
  'path',
  'pspath',
  'argumentlist',
  'args',
  'workingdirectory',
  'verb',
  'windowstyle',
  'redirectstandardinput',
  'redirectstandardoutput',
  'redirectstandarderror',
  'credential',
  'environment',
];
const START_SWITCHES = [
  'wait',
  'passthru',
  'nonewwindow',
  'loaduserprofile',
  'usenewenvironment',
  'whatif',
  'confirm',
  'verbose',
  'debug',
];

/** A PowerShell parameter name from a unique prefix; null when unknown or ambiguous. */
function parameterOf(name: string, names: readonly string[]): string | null {
  if (names.includes(name)) return name;
  const found = names.filter((n) => n.startsWith(name));
  return found.length === 1 ? (found[0] ?? null) : null;
}

/** `Start-Process prog args`: the program and its argument list are read as cmd.exe text. */
export function startProcess(ctx: ReadContext, call: NormalCall): void {
  const values = new Map<string, number>(); // parameter -> index of its value
  const glued = new Map<string, string>();
  const positionals: number[] = [];
  for (let i = 0; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    const m = /^-([a-z]+)(?::(.*))?$/is.exec(a);
    if (m === null || call.wild[i] === 'pos') {
      positionals.push(i);
      continue;
    }
    const name = (m[1] ?? '').toLowerCase();
    const value = parameterOf(name, START_VALUES);
    if (value !== null) {
      if (m[2] === undefined) values.set(value, ++i);
      else {
        values.set(value, i);
        glued.set(value, m[2]);
      }
      continue;
    }
    if (parameterOf(name, START_SWITCHES) !== null) continue;
    ctx.report('unknown-option', `Start-Process parameter -${name} is not read`, call.text);
    return;
  }
  const word = (
    param: string,
    fallback: number | undefined,
  ): { at: number; text: string } | null => {
    const at = values.get(param) ?? fallback;
    if (at === undefined) return null;
    return { at, text: glued.get(param) ?? call.args[at] ?? '' };
  };
  const file =
    word('filepath', undefined) ?? word('path', undefined) ?? word('pspath', positionals[0]);
  if (file === null) return;
  const listFallback =
    values.has('filepath') || values.has('path') || values.has('pspath')
      ? positionals[0]
      : positionals[1];
  const list = word('argumentlist', undefined) ?? word('args', listFallback);
  if (call.wild[file.at] != null || (list !== null && call.wild[list.at] != null)) {
    ctx.report('computed-text', 'starts a process built at run time', call.text);
    return;
  }
  const dir = word('workingdirectory', undefined);
  let cwd = call.cwd;
  if (dir !== null) {
    cwd =
      call.wild[dir.at] != null
        ? unknownCwd('Start-Process in a computed folder')
        : resolveCwd(call.cwd, dir.text, 'pwsh', ctx.deps.home);
  }
  const argList = list === null ? '' : list.text.replace(/,/g, ' ');
  const text = `"${file.text}" ${argList}`.trim();
  ctx.nested(text, 'cmd', call.depth + 1, { cwd, stack: [], moves: 0 });
}
