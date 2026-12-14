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
import { LISTING_PROGRAMS, METADATA_PROGRAMS, TEST_PROGRAMS } from './program-names';
import { writesFile } from './shells';
import { innerWords } from './wrappers';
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
  // Round 3: moreutils' sponge writes its file after reading all input (`jq ... | sponge f`).
  'sponge',
]);
/** Programs that write only with an in-place flag. */
const IN_PLACE = new Set(['sed', 'perl']);
/** Archive tools that write the files they unpack. */
const UNPACKERS = new Set(['expand-archive', 'unzip', '7z', '7za']);
/** Git commands that write the folder they name (`git clone url ~/.claude/dev-mods/x`). */
const GIT_WRITERS = new Set(['clone', 'init', 'worktree', 'submodule']);
/** .NET file methods that write (`[IO.File]::WriteAllText`, `[IO.Directory]::Move`). */
const DOTNET_WRITES =
  /^\[io\.(file|directory)\]::(write|append|create|copy|move|replace|delete|open(?!read|text)|set|encrypt|decrypt)|^\[io\.(streamwriter|filestream)\]::new$|^\[io\.(fileinfo|directoryinfo)\]::(moveto|copyto)$|^\[io\.zipfile\]::(extracttodirectory|createfromdirectory)$/;

/**
 * Git commands that write the folder they run in (`git -C ~/.claude/dev-mods/x pull`), and
 * package-manager commands that do (`npm install` there): a call in a protected folder writes
 * it without naming a file (round 3).
 */
const GIT_CWD_WRITERS = new Set(
  (
    'pull checkout switch reset restore apply am stash merge rebase cherry-pick revert rm mv ' +
    'clean fetch commit init clone submodule worktree'
  ).split(' '),
);
const PM_CWD_WRITERS = new Set(
  'install i ci add update up upgrade remove rm uninstall un link rebuild dedupe prune'.split(' '),
);
const PACKAGE_TOOLS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

/** The call writes the folder it runs in. */
function writesCwd(call: NormalCall): boolean {
  if (call.program === 'git') {
    return GIT_CWD_WRITERS.has((call.args[gitGlobalCount(call.args)] ?? '').toLowerCase());
  }
  if (!PACKAGE_TOOLS.has(call.program)) return false;
  const first = call.args.find((a) => !a.startsWith('-'));
  if (first === undefined) return call.program === 'yarn' || call.program === 'bun';
  return PM_CWD_WRITERS.has(first.toLowerCase());
}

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

/** The call with these words in place of its arguments (`dd of=x` writes `x`). */
function withWords(call: NormalCall, words: { word: string; at: number }[]): NormalCall {
  return {
    ...call,
    args: words.map((w) => w.word),
    wild: words.map((w) => call.wild[w.at] ?? null),
    globs: words.map(() => false),
  };
}

/** Short options whose value a download tool writes to, glued or not (`curl -oPATH`). */
const OUTPUT_OPTIONS: Readonly<Record<string, string>> = { curl: 'oDc', wget: 'OPoa' };

/** `-oPATH`: the glued values of the output options, added to the call's words (round 3). */
function withGluedOutputs(call: NormalCall, letters: string): NormalCall {
  const extra: { word: string; at: number }[] = [];
  call.args.forEach((a, i) => {
    const m = /^-([A-Za-z])(.+)$/.exec(a);
    if (m !== null && letters.includes(m[1] ?? '')) extra.push({ word: m[2] ?? '', at: i });
  });
  if (extra.length === 0) return call;
  const all = [...call.args.map((word, at) => ({ word, at })), ...extra];
  return { ...withWords(call, all), globs: all.map((w) => call.globs[w.at] ?? false) };
}

/** The file `New-Item -Path dir -Name x` writes: `dir\x` (round 3); null when not that. */
function newItemTarget(call: NormalCall): NormalCall | null {
  let path: number | null = null;
  let name: number | null = null;
  const positionals: number[] = [];
  for (let i = 0; i < call.args.length; i++) {
    const m = /^-([a-z]+)(:.*)?$/i.exec(call.args[i] ?? '');
    if (m === null || call.wild[i] === 'pos') {
      positionals.push(i);
      continue;
    }
    const param = (m[1] ?? '').toLowerCase();
    const at = m[2] === undefined ? i + 1 : i;
    if (param === 'name' || param === 'n') name = at;
    else if (['path', 'p', 'literalpath', 'lp', 'pspath'].includes(param)) path = at;
    else if (
      !isCommonValueParam(call.args[i] ?? '') &&
      !['itemtype', 'type', 'value', 'credential'].includes(param)
    ) {
      continue;
    }
    if (m[2] === undefined) i++;
  }
  path ??= positionals[0] ?? null;
  if (name === null) return null;
  const value = (i: number): string => {
    const a = call.args[i] ?? '';
    const colon = a.indexOf(':');
    return a.startsWith('-') && colon !== -1 ? a.slice(colon + 1) : a;
  };
  const folder = path === null ? '.' : value(path);
  return withWords(call, [{ word: `${folder.replace(/[\\/]+$/, '')}\\${value(name)}`, at: name }]);
}

/** The words a writer writes to: the destination of a copy, every word of any other writer. */
function writtenWords(call: NormalCall): NormalCall {
  const p = call.program;
  if (p === 'dd') {
    const out = call.args.flatMap((a, at) =>
      a.startsWith('of=') ? [{ word: a.slice(3), at }] : [],
    );
    return withWords(call, out);
  }
  const letters = OUTPUT_OPTIONS[p];
  if (letters !== undefined) return withGluedOutputs(call, letters);
  if (p === 'new-item') return newItemTarget(call) ?? call;
  if (COPY_TO_LAST.has(p)) {
    // `-t dir`, `--target-directory=dir`, and for cp and install a group that ends in `t`
    // (`cp -rt dir`) or holds the value glued (`-tdir`, round 3).
    const group = p === 'cp' || p === 'install' ? /^-[a-zA-Z]*t/ : /^-t$/;
    const t = call.args.findIndex((a) => group.test(a) || a.startsWith('--target-directory'));
    if (t !== -1) {
      const a = call.args[t] ?? '';
      if (a.startsWith('--target-directory=')) {
        return withWords(call, [{ word: a.slice('--target-directory='.length), at: t }]);
      }
      const glued = a.startsWith('--') ? '' : a.slice(a.indexOf('t') + 1);
      if (glued !== '') return withWords(call, [{ word: glued, at: t }]);
      return onlyArgs(call, [t + 1]);
    }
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
  if (writesCwd(call) && call.cwd.kind === 'known') {
    const real = realPathOf(call.cwd.path, paths.cache);
    if (isSelfConfigPath(real, paths)) {
      return `${call.program} writes into a Claude Code or Orchtopus folder`;
    }
  }
  // A sed or perl script is code, not a file it writes (round 3).
  const code = IN_PLACE.has(call.program) ? new Set(programTextWords(call)) : new Set<number>();
  const written = onlyArgs(
    call,
    call.args.flatMap((_a, i) => (code.has(i) ? [] : [i])),
  );
  const words = writes(call)
    ? pathWordsOf(writtenWords(written), true, roots)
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
const LISTERS = new Set(LISTING_PROGRAMS);

/** Programs whose arguments are text they print, not files (lead decision, round 1). */
const TEXT_ONLY = new Set(['echo', 'printf', 'write-output', 'write-host', 'write-information']);
/** The TEXT_ONLY programs that print to the output another command can read. */
const OUTPUT_TEXT = new Set(['echo', 'printf', 'write-output']);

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

/** Options of grep-like tools whose value is a glob of files to search or skip, not a file. */
const FILTER_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  grep: ['--include', '--exclude', '--exclude-dir'],
  rg: ['-g', '--glob', '--iglob'],
};

/** The indexes of the file filter values (`--exclude=.env`, `-g '!.env'`, round 3). */
function filterValues(call: NormalCall, kind: string): number[] {
  const names = FILTER_OPTIONS[kind] ?? [];
  const out: number[] = [];
  for (let i = 0; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    if (a === '--') break;
    if (names.includes(a)) out.push(++i);
    else if (names.some((n) => n.startsWith('--') && a.startsWith(`${n}=`))) out.push(i);
  }
  return out;
}

/** The script words of sed (`sed -i 's/x/y/' f`, `-e script`): code, not files (round 3). */
function sedScript(call: NormalCall): number[] {
  const out: number[] = [];
  let file = false;
  let first: number | null = null;
  for (let i = 0; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    if (a === '--') {
      first ??= i + 1;
      break;
    }
    if (a === '--expression') out.push(++i);
    else if (a.startsWith('--expression=')) out.push(i);
    else if (a === '--file' || a === '--line-length') {
      if (a === '--file') file = true;
      i++;
    } else if (a.startsWith('--file=')) file = true;
    else if (/^-[^-]/.test(a)) {
      // A cluster of short options (`-ne'/KEY/p'`, security review): `e` and `f` take the
      // rest of the word or the next word, `l` a number, `i` an optional suffix.
      const short = shortOption(a, 'efl', 'i');
      if (short?.option === 'e') out.push(short.glued ? i : ++i);
      else if (short?.option === 'f') file = true;
      if (short !== null && !short.glued && short.option !== 'e') i++;
    } else if (!a.startsWith('-') || a === '-') first ??= i;
  }
  if (out.length === 0 && !file && first !== null) out.push(first);
  return out;
}

/** The program text of awk (`awk '/x/' f`) and the `-v` assignments: not files (round 3). */
function awkProgram(call: NormalCall): number[] {
  const out: number[] = [];
  let file = false;
  for (let i = 0; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    if (a === '-f' || a === '--file') {
      file = true;
      i++;
    } else if (a === '-v' || a === '-F' || a === '--assign' || a === '--field-separator') {
      out.push(++i);
    } else if (/^-[vF]./.test(a)) out.push(i);
    else if (a === '--') {
      if (!file && i + 1 < call.args.length) out.push(i + 1);
      break;
    } else if (!a.startsWith('-')) {
      if (!file) out.push(i);
      break;
    }
  }
  return out;
}

/**
 * The first option of a short-option cluster (`-ne'/KEY/p'`) that takes a value: `withValue`
 * take the rest of the word or else the next word, `optional` only the rest of the word.
 * `glued`: the value is in this word. Null when no option of the cluster takes a value.
 */
function shortOption(
  word: string,
  withValue: string,
  optional: string,
): { option: string; glued: boolean } | null {
  for (let k = 1; k < word.length; k++) {
    const c = word.charAt(k);
    if (optional.includes(c)) return null;
    if (withValue.includes(c)) return { option: c, glued: k + 1 < word.length };
  }
  return null;
}

/** The letters of the one-letter options in `values` (`-A`, `-m`). */
function shortValues(values: ReadonlySet<string>): string {
  return [...values]
    .filter((v) => /^-[A-Za-z]$/.test(v))
    .map((v) => v.charAt(1))
    .join('');
}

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
      // A cluster of short options (`-eKEY`, `-ie KEY`, security review).
      const short = /^-[^-]/.test(a) ? shortOption(a, `ef${shortValues(values)}`, '') : null;
      if (short !== null) {
        if (short.option === 'e' || short.option === 'f') explicit = true;
        if (short.option === 'e') out.push(short.glued ? i : i + 1);
        if (!short.glued) i++;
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
  if (kind !== undefined) return [...grepPattern(call, 0, kind), ...filterValues(call, kind)];
  if (p === 'sed') return sedScript(call);
  if (['awk', 'gawk', 'mawk', 'nawk'].includes(p)) return awkProgram(call);
  if (p === 'perl') return optionValues(call, 0, ['-e', '-E']);
  if (p === 'git') {
    const sub = gitGlobalCount(call.args);
    const name = (call.args[sub] ?? '').toLowerCase();
    if (name === 'grep') {
      return [...grepPattern(call, sub + 1, 'grep'), ...filterValues(call, 'grep')];
    }
    const options = GIT_TEXT_OPTIONS[name];
    return options === undefined ? [] : optionValues(call, sub + 1, options, options === MESSAGE);
  }
  if (p === 'pytest') return optionValues(call, 0, ['-k', '-m']);
  if (p === 'find') return call.args.flatMap((a, i) => (FIND_PATTERNS.has(a) ? [i + 1] : []));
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

/**
 * Programs that test or list a path and read none of its content (round 3, lead decision 2:
 * `test -f .env`, `ls .env`).
 */
const NAME_ONLY = new Set([
  ...TEST_PROGRAMS,
  'ls',
  // Metadata only (round 4): `stat .env`, `Get-Item dist\*`, `Resolve-Path src\*`.
  ...METADATA_PROGRAMS,
]);

/**
 * Git sub-commands that name a path and print no content of it (round 4): `git status --short
 * .env`, `git ls-files --error-unmatch .env`. `git rm --cached .env` still holds (corpus git-036).
 */
const GIT_NAME_ONLY = new Set(['check-ignore', 'check-attr', 'status', 'ls-files']);

/**
 * PowerShell programs that move, pack or delete items without printing their content: a `*`
 * glob there is not taken to match a dot name (round 4: `Copy-Item src\* backup`). A glob that
 * starts with a dot still counts.
 */
const NO_CONTENT = new Set([
  'copy-item',
  'move-item',
  'remove-item',
  'rename-item',
  'compress-archive',
  'new-item',
  'get-filehash',
]);

/** The values of find's name tests (`-name secrets`, `-path './x/*'`): patterns, not paths. */
const FIND_PATTERNS = new Set([
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-wholename',
  '-iwholename',
  '-regex',
  '-iregex',
  '-lname',
  '-ilname',
]);

/** `~\*\id_rsa` in PowerShell: a wildcard right below the home folder can be `.ssh`. */
function homeGlobNamesSsh(text: string, paths: ProtectedPaths): boolean {
  const parts = text.split('\\');
  const homes = ['~', normalizeWin32(paths.sshHome).toLowerCase()];
  return parts.some(
    (p, k) =>
      k > 0 &&
      dotGlobPartMatches(p, ['.ssh'], true) &&
      homes.includes(parts.slice(0, k).join('\\').toLowerCase()),
  );
}

/** Why a shell call names a secret path; null when it does not. */
export function secretReadWhy(call: NormalCall, paths: ProtectedPaths): string | null {
  // A name-only call whose output another command uses can hand that command the secret file
  // (`cat $(ls .env)`, `Get-Item .env | Get-Content`, security review); a test prints no name.
  const captured = call.captured === true;
  if (TEST_PROGRAMS.includes(call.program)) return null;
  if (NAME_ONLY.has(call.program) && !captured) return null;
  const sub = call.program === 'git' ? call.args[gitGlobalCount(call.args)] : undefined;
  if (sub !== undefined && GIT_NAME_ONLY.has(sub) && !captured) return null;
  const lists = LISTERS.has(call.program);
  // Printed text another command reads (`Write-Output .env | Get-Content`) can be a file name.
  const printed = captured && OUTPUT_TEXT.has(call.program);
  const text = new Set([...(printed ? [] : textWords(call)), ...innerWords(call)]);
  const files = onlyArgs(
    call,
    call.args.flatMap((_a, i) => (text.has(i) ? [] : [i])),
  );
  // PowerShell wildcards match dot names too (`Get-Content *.env`, round 3).
  const anyDot = call.shell === 'pwsh' && !NO_CONTENT.has(call.program);
  // An append (`echo x >> .env`) reads nothing and keeps what is there (round 4); `> .env`
  // still holds (it replaces the secrets), and so does `< .env`.
  const reading = {
    ...files,
    redirects: files.redirects.filter((r) => !(writesFile(r.op, r.target) && r.op.endsWith('>>'))),
  };
  for (const word of pathWordsOf(reading, true, rootsOf(paths.home, paths.stateDir))) {
    if (word.url === true) continue;
    const secret =
      ENV_NAME.test(lastPartOf(word.text)) ||
      (word.glob && !lists && dotGlobMatches(word.text, ENV_SAMPLES, anyDot)) ||
      (word.glob && !lists && dotGlobPartMatches(word.text, ['.ssh'])) ||
      (word.glob && !lists && anyDot && homeGlobNamesSsh(word.text, paths)) ||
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
