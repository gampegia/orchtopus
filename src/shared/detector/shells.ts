// Shells and evaluators (spec 3.1): `bash -c`, a heredoc or pipe into a shell, `pwsh -Command`
// and `-EncodedCommand`, `cmd /c`, `eval`, `iex` and `Start-Process` queue their text for the
// right reader. Text that is built at run time is reported, never guessed.
import { Buffer } from 'node:buffer';
import type { CwdState } from './cwd';
import type { ReadContext } from './read';
import type { NormalCall, ShellKind } from './types';

export const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
export const PWSH = new Set(['pwsh', 'powershell', 'pwsh-preview']);
const PIPE_SOURCES = new Set(['echo', 'printf', 'write-output', 'write-host']);
const SCRIPT_FILE_SOURCES = new Set(['cat', 'type', 'get-content']);

export function isComputed(call: NormalCall, from: number): boolean {
  return call.wild.slice(from).some((w) => w !== null);
}

export function isProcessSubst(word: string): boolean {
  return word.startsWith('<(');
}

export function cwdState(call: NormalCall): CwdState {
  return { cwd: call.cwd, stack: [], moves: 0 };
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

export function posixShell(ctx: ReadContext, call: NormalCall): void {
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

export function evaluate(ctx: ReadContext, call: NormalCall): void {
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

export function pwshExe(ctx: ReadContext, call: NormalCall): void {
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

export function startProcess(ctx: ReadContext, call: NormalCall): void {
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
