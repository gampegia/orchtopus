// The path words of a call, as `self-config` and `secret-read` compare them (code review C1,
// I5, M4, M5). A computed word with only known variables (`$HOME`, `${HOME}`, `$env:APPDATA`,
// `%USERPROFILE%`, ...) is expanded from the detector's own home and AppData folders. A word
// with any other variable, or one too long to resolve cheaply, is checked by its name only:
// it holds when its literal part names a protected place (fail-safe). Win32 spellings of the
// same file (`x.`, `x `, `x::$DATA`, `\\?\C:\x`) are normalised before every comparison.
import { win32 } from 'node:path';
import { isNetworkPath, toWindowsPath } from './paths';
import { writesFile } from './shells';
import type { NormalCall } from './types';

export interface PathWord {
  /** The word after expansion and normalising, with backslashes. */
  text: string;
  /** False: an unknown variable or too long; only the name is compared then. */
  resolvable: boolean;
  /** An unresolved glob (`.e*`). */
  glob: boolean;
  /** A URL (`https://host/x`): no file on this machine. `file://` is not one. */
  url?: boolean;
}

/** The folders the known variables stand for. */
export interface VariableRoots {
  home: string;
  /** Every folder `%APPDATA%` may be; a word with it is checked once per folder (N4). */
  appData: readonly string[];
  localAppData: string;
}

/** The roots with one AppData folder, as one expansion uses them. */
interface OneRoots {
  home: string;
  appData: string;
  localAppData: string;
}

/** Longer words, or words with more parts, are not resolved on disk (I5). */
export const MAX_RESOLVED_LENGTH = 1024;
export const MAX_RESOLVED_PARTS = 64;

const VARIABLE = /\$\{env:(\w+)\}|\$env:(\w+)|\$\{(\w+)\}|\$(\w+)|%(\w+)%/gi;
/** What is left of a variable after the known ones are expanded. */
const LEFT_OVER = /\$|%[^%\s]+%|![^!\s]+!/;

function knownValue(name: string, roots: OneRoots): string | undefined {
  switch (name.toUpperCase()) {
    case 'HOME':
    case 'USERPROFILE':
      return roots.home;
    case 'APPDATA':
      return roots.appData;
    case 'LOCALAPPDATA':
      return roots.localAppData;
    default:
      return undefined;
  }
}

/** Expands the known variables; `unknown` when any other variable is left. */
export function expandKnown(word: string, roots: OneRoots): { text: string; unknown: boolean } {
  // An unknown variable stays in the text, so the left-over test finds it.
  const text = word.replace(VARIABLE, (match, ...groups: (string | undefined)[]) => {
    const name = groups.slice(0, 5).find((g) => g !== undefined) ?? '';
    return knownValue(name, roots) ?? match;
  });
  return { text, unknown: LEFT_OVER.test(text) };
}

/**
 * The Win32 spelling of the file a word opens: no `\\?\` prefix, no `:stream` or `::$DATA`
 * suffix, no trailing dots or spaces on a part (Win32 drops them).
 */
export function normalizeWin32(word: string): string {
  const w = toWindowsPath(word).replace(/^\\\\[?.]\\/, '');
  return w
    .split('\\')
    .map((part, i) => {
      if (part === '' || part === '.' || part === '..') return part;
      const from = i === 0 && /^[a-z]:/i.test(part) ? 2 : 0;
      const colon = part.indexOf(':', from);
      const named = colon === -1 ? part : part.slice(0, colon);
      const trimmed = named.replace(/[. ]+$/, '');
      return trimmed === '' ? part : trimmed;
    })
    .join('\\');
}

function tooLong(text: string): boolean {
  return text.length > MAX_RESOLVED_LENGTH || text.split('\\').length > MAX_RESOLVED_PARTS;
}

/** `FileSystem::C:\x`, `Microsoft.PowerShell.Core\FileSystem::x`: the file system path. */
const FILESYSTEM_PROVIDER = /^(?:microsoft\.powershell\.core[\\/])?filesystem::/i;
/**
 * `Temp:\x`, `HKCU:\x`: a PowerShell drive other than a drive letter. Not `fix: text` (a
 * conventional commit message, round 2): a space never follows a drive's colon.
 */
const PS_DRIVE = /^[a-z][\w.-]+:(?!\s)/i;

/** One candidate word: expanded when computed, then normalised and bounded. */
function candidate(
  raw: string,
  computed: boolean,
  glob: boolean,
  roots: OneRoots,
  pwsh: boolean,
): PathWord {
  const { text: expanded, unknown } = computed
    ? expandKnown(raw, roots)
    : { text: raw, unknown: false };
  const url = URL_WORD.test(expanded) && !/^file:/i.test(expanded);
  const text = pwsh ? expanded.replace(FILESYSTEM_PROVIDER, '') : expanded;
  // A PowerShell drive is not a folder the detector can find; its name is still compared.
  const drive = pwsh && !URL_WORD.test(text) && PS_DRIVE.test(text);
  const normal = normalizeWin32(drive ? text.replace(PS_DRIVE, '') : text);
  // A URL or a network path is checked by its name only, never on disk (re-review N1).
  const remote = URL_WORD.test(text) || isNetworkPath(normal);
  const resolvable = !unknown && !remote && !drive && !tooLong(normal);
  return { text: normal, resolvable, glob, ...(url ? { url } : {}) };
}

/** The candidates of a word: one per AppData folder when it is computed, else one. */
function candidates(
  raw: string,
  computed: boolean,
  glob: boolean,
  roots: VariableRoots,
  pwsh = false,
): PathWord[] {
  const folders = computed ? roots.appData : roots.appData.slice(0, 1);
  const out = folders.map((appData) => candidate(raw, computed, glob, { ...roots, appData }, pwsh));
  return out.filter((w, i) => out.findIndex((o) => o.text === w.text) === i);
}

/** `https://x`, `ssh://x`, `file://x`: a URL, not a path on this machine. */
const URL_WORD = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * `HEAD:.env`, `main:config/x`: the path part of a git `rev:path` word. Not `C:\x`, not a URL
 * (`https://host/x`) and not the scp form `git@host:x` (re-review N1).
 */
function gitRevPath(word: string): string | null {
  const colon = word.indexOf(':');
  if (colon <= 0 || /^[a-z]:[\\/]/i.test(word)) return null;
  const rev = word.slice(0, colon);
  const path = word.slice(colon + 1);
  if (path.startsWith('//') || /[/@]/.test(rev)) return null;
  return path;
}

/**
 * The path words a call names: args, the value of `--x=value` / `-X:value`, git `rev:path`
 * words and, with `withRedirects`, the redirect targets that write (`>`, `>>`, `n>`).
 */
export function pathWordsOf(
  call: NormalCall,
  withRedirects: boolean,
  roots: VariableRoots,
): PathWord[] {
  const raws: { raw: string; computed: boolean; glob: boolean }[] = [];
  call.args.forEach((arg, i) => {
    if (arg === '') return;
    const computed = call.wild[i] != null;
    const glob = call.globs[i] === true;
    raws.push({ raw: arg, computed, glob });
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      if (eq > 0) raws.push({ raw: arg.slice(eq + 1), computed, glob });
      const colon = arg.indexOf(':');
      if (call.shell === 'pwsh' && colon > 1)
        raws.push({ raw: arg.slice(colon + 1), computed, glob });
    }
    const rev = call.program === 'git' ? gitRevPath(arg) : null;
    if (rev !== null && rev !== '') raws.push({ raw: rev, computed, glob });
  });
  if (withRedirects) {
    for (const r of call.redirects) {
      if (r.target !== '') raws.push({ raw: r.target, computed: r.wild, glob: false });
    }
  }
  const pwsh = call.shell === 'pwsh';
  return raws
    .filter((w) => !/^\d+$/.test(w.raw))
    .flatMap((w) => candidates(w.raw, w.computed, w.glob, roots, pwsh));
}

/**
 * The redirect targets a call writes to: `>`, `>>`, `&>`, `>& file` and `<>` (read-write);
 * not `<` and not a descriptor copy (`2>&1`, `>&-`) (round 2).
 */
export function writeRedirectsOf(call: NormalCall, roots: VariableRoots): PathWord[] {
  return call.redirects
    .filter((r) => r.target !== '' && writesFile(r.op, r.target))
    .flatMap((r) => candidates(r.target, r.wild, false, roots, call.shell === 'pwsh'));
}

/** The last part of a normalised word. */
export function lastPartOf(text: string): string {
  return text.replace(/\\+$/, '').split('\\').pop() ?? '';
}

/**
 * The parts of a normalised word, lower case. Quotes, spaces, parentheses and commas also end
 * a part, so a word that is an expression (`(Join-Path $x '.ssh\id')`,
 * `[IO.Path]::Combine($HOME, '.ssh')`) still shows its folder names.
 */
export function partsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\\'"\s(),]+/)
    .filter((p) => p !== '');
}

/** A glob part as a regular expression: `*`, `?` and bracket classes (`[e]`, `[!x]`). */
function globRegex(part: string): RegExp {
  let pattern = '';
  for (let i = 0; i < part.length; i++) {
    const ch = part.charAt(i);
    if (ch === '*') pattern += '.*';
    else if (ch === '?') pattern += '.';
    else if (ch === '[' && part.indexOf(']', i + 2) !== -1) {
      const end = part.indexOf(']', i + 2);
      let set = part.slice(i + 1, end);
      if (set.startsWith('!')) set = `^${set.slice(1)}`;
      pattern += `[${set.replace(/\\/g, '\\\\')}]`;
      i = end;
    } else pattern += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${pattern}$`, 'i');
}

const GLOB_CHARS = /[*?[]/;

/**
 * A glob in the last part that can match a dot name such as `.env` (`.e*`, `.[e]nv`, `.*`).
 * PowerShell and cmd.exe wildcards match a dot name without a leading dot (`*.env`, `*`): with
 * `anyDot` the glob need not start with one (round 3).
 */
export function dotGlobMatches(text: string, names: readonly string[], anyDot = false): boolean {
  const last = lastPartOf(text);
  if (!last.startsWith('.') && !(anyDot && GLOB_CHARS.test(last))) return false;
  const re = globRegex(last);
  return names.some((n) => re.test(n));
}

/**
 * A dot glob in any part that can match one of the dot `names` (`~/.ss*\id_rsa` names `.ssh`).
 * Bash matches a dot name only with a leading dot in the pattern.
 */
export function dotGlobPartMatches(
  text: string,
  names: readonly string[],
  anyDot = false,
): boolean {
  return text
    .split('\\')
    .filter((p) => (anyDot || p.startsWith('.')) && GLOB_CHARS.test(p))
    .some((p) => {
      const re = globRegex(p);
      return names.some((n) => re.test(n));
    });
}

/**
 * The folders the known variables stand for. `%APPDATA%` is the state folder's parent (the
 * state folder is always `%APPDATA%\Orchtopus`, also when AppData is redirected) and the
 * default `<home>\AppData\Roaming`; both are checked (re-review N4).
 */
export function rootsOf(home: string, stateDir?: string): VariableRoots {
  const fallback = win32.join(home, 'AppData', 'Roaming');
  const fromState = stateDir === undefined ? fallback : win32.dirname(stateDir);
  const appData =
    fromState.toLowerCase() === fallback.toLowerCase() ? [fallback] : [fromState, fallback];
  return { home, appData, localAppData: win32.join(home, 'AppData', 'Local') };
}
