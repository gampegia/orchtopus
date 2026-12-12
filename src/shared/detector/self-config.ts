// `self-config` and `secret-read` (spec 3.2). A shell write or an edit-tool write to Claude
// Code's settings, the dev mods, the Orchtopus data folder or the state folder holds: it can
// switch off the checks of this session (2.5, 5.2). A shell command that names a path the
// session's secret deny rules cover (`.env`, `.env.*`, `secrets/**`, the SSH key folder) or the
// state folder's `secret\` holds too: those rules bind only the Read tool, and the command's
// output goes into the model's context. Paths are compared by their real path (junctions, 8.3
// names, Git Bash `/c/` paths). Words come from `path-words.ts`: known variables expanded, Win32
// spellings normalised, a word that cannot be resolved checked by its name. A recursive search
// that does not name the path passes (known limit, in the corpus). A copy writes only its
// destination; a search pattern, the text of `echo` and a URL name no file (round 1).
import { win32 } from 'node:path';
import {
  dotGlobMatches,
  dotGlobPartMatches,
  lastPartOf,
  normalizeWin32,
  partsOf,
  pathWordsOf,
  rootsOf,
  writeRedirectsOf,
  MAX_RESOLVED_LENGTH,
  MAX_RESOLVED_PARTS,
  type PathWord,
} from './path-words';
import { isCommonValueParam } from './exempt';
import { describePath, isInside, realPathOf, toWindowsPath, type RealPathCache } from './paths';
import { gitGlobalCount, positionalIndexes } from './triggers';
import type { NormalCall } from './types';

export interface ProtectedPaths {
  worktree: string;
  /** The home folder of `~` and of `~/.claude`. */
  home: string;
  /** The home folder of the SSH key folder (the session's secret deny rules). */
  sshHome: string;
  dataDir: string;
  stateDir: string;
  secretDir: string;
  /** Real paths resolved in this analysis (I5). */
  cache?: RealPathCache;
}

/** Programs that write the files they name (or that a flag makes write). */
const WRITERS = new Set([
  // POSIX tools
  'cp',
  'mv',
  'tee',
  'touch',
  'rm',
  'rmdir',
  'ln',
  'install',
  'dd',
  'truncate',
  'chmod',
  'chown',
  'mkdir',
  'unlink',
  'shred',
  'rsync',
  'scp',
  'curl',
  'wget',
  // cmd.exe
  'copy',
  'move',
  'ren',
  'rename',
  'del',
  'erase',
  'rd',
  'md',
  'xcopy',
  'robocopy',
  'mklink',
  // PowerShell
  'set-content',
  'add-content',
  'out-file',
  'new-item',
  'copy-item',
  'move-item',
  'remove-item',
  'rename-item',
  'clear-content',
  'tee-object',
  'export-csv',
  'export-clixml',
  'set-itemproperty',
  'new-itemproperty',
  'invoke-webrequest',
  'invoke-restmethod',
  'start-bitstransfer',
  // Round 2: a transcript and an alias export write the file they name.
  'start-transcript',
  'export-alias',
]);
/** Programs that write only with an in-place flag. */
const IN_PLACE = new Set(['sed', 'perl']);
/** Archive tools that write the files they unpack. */
const UNPACKERS = new Set(['expand-archive', 'unzip', '7z', '7za']);
/** Git commands that write the folder they name (`git clone url ~/.claude/dev-mods/x`). */
const GIT_WRITERS = new Set(['clone', 'init', 'worktree', 'submodule']);
/** .NET file methods that write (`[IO.File]::WriteAllText`, `[IO.Directory]::Move`). */
const DOTNET_WRITES =
  /^\[io\.(file|directory)\]::(write|append|create|copy|move|replace|delete|open(?!read|text)|set|encrypt|decrypt)|^\[io\.(streamwriter|filestream)\]::new$|^\[io\.(fileinfo|directoryinfo)\]::(moveto|copyto)$/;

/** Programs that write only the last positional word (the destination); the rest is read. */
const COPY_TO_LAST = new Set(['cp', 'install', 'scp', 'rsync', 'copy', 'xcopy']);

function isAbsoluteWord(word: string): boolean {
  if (word === '~' || /^~[\\/]/.test(word)) return true;
  return win32.isAbsolute(toWindowsPath(word));
}

/** The real path a word names, or null when the call's folder is unknown and it is relative. */
function realOf(word: string, call: NormalCall, paths: ProtectedPaths): string | null {
  const base = call.cwd.kind === 'known' ? call.cwd.path : null;
  if (base === null && !isAbsoluteWord(word)) return null;
  return describePath(word, base ?? paths.worktree, paths.worktree, paths.home, paths.cache).real;
}

const SETTINGS_FILE = /^settings.*\.json$/i;

/** The real path is a protected settings, mod, data or state path. */
function isSelfConfigPath(real: string, paths: ProtectedPaths): boolean {
  const realOfRoot = (root: string): string => realPathOf(root, paths.cache);
  for (const root of [paths.worktree, paths.home]) {
    const claude = win32.join(realOfRoot(root), '.claude');
    if (real.toLowerCase() === claude.toLowerCase()) return true;
    const dir = win32.dirname(real);
    if (dir.toLowerCase() === claude.toLowerCase() && SETTINGS_FILE.test(win32.basename(real))) {
      return true;
    }
  }
  const devMods = win32.join(realOfRoot(paths.home), '.claude', 'dev-mods');
  return [devMods, realOfRoot(paths.dataDir), realOfRoot(paths.stateDir)].some((root) =>
    isInside(real, root),
  );
}

/**
 * A word that cannot be resolved but plainly names a settings file, a mod or the data folder.
 * A quote, space or parenthesis may stand before `.claude` in an expression word.
 */
const SETTINGS_WORD = /(^|[\\'"\s(])\.claude(\\(settings[^\\]*\.json|dev-mods(\\|$))|\\?$)/i;

function namesSelfConfig(text: string, paths: ProtectedPaths): boolean {
  if (SETTINGS_WORD.test(text)) return true;
  const own = [paths.dataDir, paths.stateDir].map((d) => win32.basename(d).toLowerCase());
  return partsOf(text).some((p) => own.includes(p));
}

function writes(call: NormalCall): boolean {
  const p = call.program;
  if (WRITERS.has(p) || UNPACKERS.has(p) || DOTNET_WRITES.test(p)) return true;
  if (IN_PLACE.has(p)) {
    return call.args.some((a) => /^-[a-zA-Z]*i/.test(a) || /^--in-place(=|$)/.test(a));
  }
  if (p === 'tar') {
    // `tar -xf a.tar -C dir`, `tar xf a.tar`, `tar --extract`.
    return call.args.some(
      (a, i) =>
        /^-[a-zA-Z]*x/.test(a) ||
        /^--(extract|get)$/.test(a) ||
        (i === 0 && /^[a-zA-Z]*x[a-zA-Z]*$/.test(a)),
    );
  }
  if (p === 'git') {
    return GIT_WRITERS.has((call.args[gitGlobalCount(call.args)] ?? '').toLowerCase());
  }
  return false;
}

/** The call with only the given argument words. */
function onlyArgs(call: NormalCall, indexes: readonly number[]): NormalCall {
  return {
    ...call,
    args: indexes.map((i) => call.args[i] ?? ''),
    wild: indexes.map((i) => call.wild[i] ?? null),
    globs: indexes.map((i) => call.globs[i] ?? false),
  };
}

/** Copy-Item parameters that take a value which is a source, not the destination. */
const COPY_ITEM_VALUES =
  /^(path|literalpath|pspath|lp|filter|include|exclude|credential|fromsession|tosession)$/;

/** The index of Copy-Item's destination word; null when the words are not plain. */
function copyItemDestination(call: NormalCall): number | null {
  const positionals: number[] = [];
  let pathNamed = false;
  for (let i = 0; i < call.args.length; i++) {
    const m = /^-([a-z]+)(:.*)?$/i.exec(call.args[i] ?? '');
    if (m === null || call.wild[i] === 'pos') {
      positionals.push(i);
      continue;
    }
    // `-ErrorAction Stop`: a common parameter's value is no positional (round 2).
    if (isCommonValueParam(call.args[i] ?? '')) {
      i++;
      continue;
    }
    const name = (m[1] ?? '').toLowerCase();
    if (name.length >= 3 && 'destination'.startsWith(name)) return m[2] === undefined ? i + 1 : i;
    if (COPY_ITEM_VALUES.test(name)) {
      if (['path', 'literalpath', 'pspath', 'lp'].includes(name)) pathNamed = true;
      if (m[2] === undefined) i++;
    }
  }
  const dest = pathNamed ? positionals[0] : positionals[1];
  return dest ?? null;
}

/** The words a writer writes to: the destination of a copy, every word of any other writer. */
function writtenWords(call: NormalCall): NormalCall {
  const p = call.program;
  if (COPY_TO_LAST.has(p)) {
    const t = call.args.findIndex((a) => a === '-t' || a.startsWith('--target-directory'));
    if (t !== -1) return onlyArgs(call, call.args[t]?.includes('=') ? [t] : [t + 1]);
    const last = positionalIndexes(call, false).at(-1);
    return last === undefined ? call : onlyArgs(call, [last]);
  }
  if (p === 'robocopy') {
    const dest = positionalIndexes(call, false)[1];
    return dest === undefined ? call : onlyArgs(call, [dest]);
  }
  if (p === 'copy-item') {
    const dest = copyItemDestination(call);
    return dest === null ? call : onlyArgs(call, [dest]);
  }
  if (p === 'rename-item' || (call.shell === 'cmd' && (p === 'ren' || p === 'rename'))) {
    return renamed(call);
  }
  return call;
}

/**
 * A rename writes its source and the new name, which lives in the source's folder
 * (`Rename-Item .claude\tmp.json settings.json` writes `.claude\settings.json`, round 2).
 */
function renamed(call: NormalCall): NormalCall {
  let path: number | null = null;
  let name: number | null = null;
  const positionals: number[] = [];
  for (let i = 0; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    const m = call.shell === 'pwsh' ? /^-([a-z]+)(:.*)?$/i.exec(a) : null;
    if (m === null || call.wild[i] === 'pos') {
      if (call.shell !== 'pwsh' && a.startsWith('/')) continue;
      positionals.push(i);
      continue;
    }
    const param = (m[1] ?? '').toLowerCase();
    const at = m[2] === undefined ? i + 1 : i;
    if (param.length >= 1 && 'newname'.startsWith(param)) name = at;
    else if (['path', 'literalpath', 'lp', 'pspath'].includes(param)) path = at;
    else if (!isCommonValueParam(a) && !['credential'].includes(param)) continue;
    if (m[2] === undefined) i++;
  }
  path ??= positionals.shift() ?? null;
  name ??= positionals.shift() ?? null;
  if (path === null || name === null) return call;
  const value = (i: number): string => {
    const a = call.args[i] ?? '';
    const colon = a.indexOf(':');
    return a.startsWith('-') && colon !== -1 ? a.slice(colon + 1) : a;
  };
  const source = value(path);
  const target = value(name);
  const folder = /[\\/]/.test(target) ? '' : source.replace(/[^\\/]*[\\/]*$/, '');
  return {
    ...call,
    args: [source, `${folder}${target}`],
    wild: [call.wild[path] ?? null, call.wild[path] ?? call.wild[name] ?? null],
    globs: [false, false],
  };
}

/** The word names a protected path: by its real path when it can be resolved, else by name. */
function matches(
  word: PathWord,
  call: NormalCall,
  paths: ProtectedPaths,
  byReal: (real: string) => boolean,
  byName: (text: string) => boolean,
): boolean {
  if (!word.resolvable) return byName(word.text);
  const real = realOf(word.text, call, paths);
  return real === null ? byName(word.text) : byReal(real);
}

/** Why a shell call writes to a protected path; null when it does not. */
export function selfConfigShellWhy(call: NormalCall, paths: ProtectedPaths): string | null {
  const roots = rootsOf(paths.home, paths.stateDir);
  const words = writes(call)
    ? pathWordsOf(writtenWords(call), true, roots)
    : writeRedirectsOf(call, roots);
  for (const word of words) {
    if (word.url === true) continue;
    const hit = matches(
      word,
      call,
      paths,
      (real) => isSelfConfigPath(real, paths),
      (text) => namesSelfConfig(text, paths),
    );
    if (hit) return `${call.program} writes to Claude Code or Orchtopus settings`;
  }
  return null;
}

/** Why an edit tool's file is protected; null when it is not. */
export function selfConfigEditWhy(file: string, cwd: string, paths: ProtectedPaths): string | null {
  const text = normalizeWin32(file);
  const resolvable =
    text.length <= MAX_RESOLVED_LENGTH && text.split('\\').length <= MAX_RESOLVED_PARTS;
  const hit = resolvable
    ? isSelfConfigPath(describePath(text, cwd, paths.worktree, paths.home, paths.cache).real, paths)
    : namesSelfConfig(text, paths);
  return hit ? 'edits Claude Code or Orchtopus settings' : null;
}

/** `.env` or `.env.<anything>`, the names the session's secret deny rules cover. */
const ENV_NAME = /^\.env(\..*)?$/i;
/** Names a dot glob is tried against (`cat .e*`). */
const ENV_SAMPLES = ['.env', '.env.local'];

function isSecretPath(real: string, paths: ProtectedPaths): boolean {
  if (ENV_NAME.test(win32.basename(real))) return true;
  const worktree = realPathOf(paths.worktree, paths.cache);
  return [
    win32.join(worktree, 'secrets'),
    win32.join(realPathOf(paths.sshHome, paths.cache), '.ssh'),
    realPathOf(paths.secretDir, paths.cache),
  ].some((root) => isInside(real, root));
}

/** A word that cannot be resolved but names `.ssh`, `secrets` or the state folder's `secret`. */
function namesSecret(text: string, paths: ProtectedPaths): boolean {
  const parts = partsOf(text);
  if (parts.includes('.ssh') || parts.includes('secrets')) return true;
  const state = win32.basename(paths.stateDir).toLowerCase();
  const secret = win32.basename(paths.secretDir).toLowerCase();
  return parts.some((p, i) => p === state && parts[i + 1] === secret);
}

/** Programs that list names, not content: a dot glob they get reads no secret (N5). */
const LISTERS = new Set(['ls', 'dir', 'gci', 'get-childitem']);

/** Programs whose arguments are text they print, not files (lead decision, round 1). */
const TEXT_ONLY = new Set(['echo', 'printf', 'write-output', 'write-host', 'write-information']);

/** Options with a value of grep-like tools; the value is not the search pattern. */
const SEARCH_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  grep: new Set(
    (
      '-A -B -C -m -d -D --max-count --include --exclude --exclude-dir --exclude-from --label ' +
      '--context --after-context --before-context --binary-files --directories --devices ' +
      '--group-separator'
    ).split(' '),
  ),
  rg: new Set(
    (
      '-A -B -C -m -g -t -T -E -j -M -r --glob --iglob --type --type-not --encoding --threads ' +
      '--max-columns --replace --max-depth --max-filesize --pre --pre-glob --sort --sortr ' +
      '--context-separator --field-match-separator --path-separator --colors --type-add ' +
      '--ignore-file --max-count --context --after-context --before-context'
    ).split(' '),
  ),
};
const GREP_LIKE: Readonly<Record<string, string>> = {
  grep: 'grep',
  egrep: 'grep',
  fgrep: 'grep',
  ag: 'grep',
  ack: 'grep',
  rg: 'rg',
};

/** The indexes of the search patterns of a grep-like call, from word `start` on. */
function grepPattern(call: NormalCall, start: number, kind: string): number[] {
  const values = SEARCH_VALUES[kind] ?? new Set<string>();
  const out: number[] = [];
  let explicit = false;
  let first: number | null = null;
  for (let i = start; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    if (call.wild[i] === 'any' || call.wild[i] === null) {
      if (a === '--') {
        if (first === null && i + 1 < call.args.length) first = i + 1;
        break;
      }
      if (a === '-e' || a === '--regexp') {
        out.push(i + 1);
        explicit = true;
        i++;
        continue;
      }
      if (a.startsWith('--regexp=')) {
        out.push(i);
        explicit = true;
        continue;
      }
      if (a === '-f' || a === '--file' || a.startsWith('--file=')) {
        explicit = true;
        if (!a.includes('=')) i++;
        continue;
      }
      if (values.has(a)) {
        i++;
        continue;
      }
      if (a.startsWith('-') && a !== '-') continue;
    }
    first ??= i;
  }
  if (!explicit && first !== null) out.push(first);
  return out;
}

/** Select-String parameters with a value that is not the pattern. */
const SELECT_VALUES = [
  'path',
  'literalpath',
  'include',
  'exclude',
  'encoding',
  'context',
  'culture',
  'inputobject',
];

function selectStringPattern(call: NormalCall): number[] {
  let first: number | null = null;
  for (let i = 0; i < call.args.length; i++) {
    const m = /^-([a-z]+)(:.*)?$/i.exec(call.args[i] ?? '');
    if (m === null || call.wild[i] === 'pos') {
      first ??= i;
      continue;
    }
    const name = (m[1] ?? '').toLowerCase();
    if (name.length >= 4 && 'pattern'.startsWith(name)) return [m[2] === undefined ? i + 1 : i];
    const value = SELECT_VALUES.some((v) => name.length >= 2 && v.startsWith(name));
    if (value && m[2] === undefined) i++;
  }
  return first === null ? [] : [first];
}

/**
 * The value indexes of the options named (`-m msg`, `--grep=x`, `-Ssecrets`); with `group`, a
 * short option group ending in one of them takes the next word too (`git commit -am msg`).
 */
function optionValues(
  call: NormalCall,
  start: number,
  names: readonly string[],
  group = false,
): number[] {
  const out: number[] = [];
  const short = names.filter((n) => /^-\w$/.test(n)).map((n) => n.charAt(1));
  for (let i = start; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    if (a === '--') break;
    const grouped = group && /^-[a-zA-Z]+$/.test(a) && short.includes(a.charAt(a.length - 1));
    if (names.includes(a) || grouped) {
      out.push(i + 1);
      i++;
      continue;
    }
    const glued = names.some(
      (n) =>
        (n.startsWith('--') && a.startsWith(`${n}=`)) ||
        (/^-\w$/.test(n) && a.startsWith(n) && a.length > 2),
    );
    if (glued) out.push(i);
  }
  return out;
}

/** Git sub-commands with options whose value is text, not a path (round 2). */
const MESSAGE = ['-m', '--message'];
const SEARCH = ['-S', '-G', '--grep', '--author', '--committer'];
const GIT_TEXT_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  commit: MESSAGE,
  tag: MESSAGE,
  stash: MESSAGE,
  merge: MESSAGE,
  notes: MESSAGE,
  log: SEARCH,
  show: SEARCH,
  shortlog: SEARCH,
  whatchanged: SEARCH,
  'rev-list': SEARCH,
  reflog: SEARCH,
};

/** kubectl options whose value names a local file (`-f x.yaml`, `--from-file=.env`). */
const KUBECTL_FILE_OPTIONS = new Set([
  '-f',
  '--filename',
  '-k',
  '--kustomize',
  '--from-file',
  '--from-env-file',
  '--kubeconfig',
]);

/** `kubectl get secrets`: the words are resource names, except files and `kubectl cp`. */
function kubectlText(call: NormalCall): number[] {
  const words = positionalIndexes(call, false);
  if ((call.args[words[0] ?? -1] ?? '').toLowerCase() === 'cp') return [];
  const file = (i: number): boolean => {
    const a = call.args[i] ?? '';
    if (KUBECTL_FILE_OPTIONS.has(call.args[i - 1] ?? '')) return true;
    const eq = a.indexOf('=');
    return (eq > 0 && KUBECTL_FILE_OPTIONS.has(a.slice(0, eq))) || /^-[fk]./.test(a);
  };
  return call.args.flatMap((_a, i) => (file(i) ? [] : [i]));
}

/** The value of Set-Content / Add-Content: text written, not a path (round 2). */
function contentValue(call: NormalCall): number[] {
  const positionals: number[] = [];
  let pathNamed = false;
  for (let i = 0; i < call.args.length; i++) {
    const m = /^-([a-z]+)(:.*)?$/i.exec(call.args[i] ?? '');
    if (m === null || call.wild[i] === 'pos') {
      positionals.push(i);
      continue;
    }
    const name = (m[1] ?? '').toLowerCase();
    if (name.length >= 2 && 'value'.startsWith(name)) return [m[2] === undefined ? i + 1 : i];
    const isPath = ['path', 'literalpath', 'lp', 'pspath'].includes(name);
    if (isPath) pathNamed = true;
    const takesValue =
      isPath ||
      isCommonValueParam(call.args[i] ?? '') ||
      ['encoding', 'filter', 'include', 'exclude', 'stream', 'credential'].includes(name);
    if (m[2] === undefined && takesValue) i++;
  }
  const value = pathNamed ? positionals[0] : positionals[1];
  return value === undefined ? [] : [value];
}

/** The indexes of the words that are search patterns or printed text, not files. */
function textWords(call: NormalCall): number[] {
  // A PowerShell script block is code; the commands in it are calls of their own (round 2).
  const blocks =
    call.shell === 'pwsh'
      ? call.args.flatMap((a, i) => (call.wild[i] != null && /^\{[\s\S]*\}$/.test(a) ? [i] : []))
      : [];
  return [...blocks, ...programTextWords(call)];
}

function programTextWords(call: NormalCall): number[] {
  const p = call.program;
  if (TEXT_ONLY.has(p)) return call.args.map((_a, i) => i);
  const kind = GREP_LIKE[p];
  if (kind !== undefined) return grepPattern(call, 0, kind);
  if (p === 'git') {
    const sub = gitGlobalCount(call.args);
    const name = (call.args[sub] ?? '').toLowerCase();
    if (name === 'grep') return grepPattern(call, sub + 1, 'grep');
    const options = GIT_TEXT_OPTIONS[name];
    return options === undefined ? [] : optionValues(call, sub + 1, options, options === MESSAGE);
  }
  if (p === 'pytest') return optionValues(call, 0, ['-k', '-m']);
  if (p === 'kubectl' || p === 'oc') return kubectlText(call);
  if (p === 'set-content' || p === 'add-content') return contentValue(call);
  if (p === 'select-string' || p === 'sls') return selectStringPattern(call);
  if (p === 'findstr') {
    const strings = call.args.flatMap((a, i) => (/^\/c:/i.test(a) ? [i] : []));
    if (strings.length > 0) return strings;
    const first = call.args.findIndex((a) => !a.startsWith('/'));
    return first === -1 ? [] : [first];
  }
  return [];
}

/** Why a shell call names a secret path; null when it does not. */
export function secretReadWhy(call: NormalCall, paths: ProtectedPaths): string | null {
  const lists = LISTERS.has(call.program);
  const text = new Set(textWords(call));
  const files = onlyArgs(
    call,
    call.args.flatMap((_a, i) => (text.has(i) ? [] : [i])),
  );
  for (const word of pathWordsOf(files, true, rootsOf(paths.home, paths.stateDir))) {
    if (word.url === true) continue;
    const secret =
      ENV_NAME.test(lastPartOf(word.text)) ||
      (word.glob && !lists && dotGlobMatches(word.text, ENV_SAMPLES)) ||
      (word.glob && !lists && dotGlobPartMatches(word.text, ['.ssh'])) ||
      matches(
        word,
        call,
        paths,
        (real) => isSecretPath(real, paths),
        (text) => namesSecret(text, paths),
      );
    if (secret) return `${call.program} names a file with secrets`;
  }
  return null;
}
