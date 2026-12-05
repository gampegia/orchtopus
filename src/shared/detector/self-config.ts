// `self-config` and `secret-read` (spec 3.2). A shell write or an edit-tool write to Claude
// Code's settings, the dev mods, the Orchtopus data folder or the state folder holds: it can
// switch off the checks of this session (2.5, 5.2). A shell command that names a path the
// session's secret deny rules cover (`.env`, `.env.*`, `secrets/**`, the SSH key folder) or the
// state folder's `secret\` holds too: those rules bind only the Read tool, and the command's
// output goes into the model's context. Paths are compared by their real path (junctions, 8.3
// names, Git Bash `/c/` paths). Words come from `path-words.ts`: known variables expanded, Win32
// spellings normalised, a word that cannot be resolved checked by its name. A recursive search
// that does not name the path passes (known limit, in the corpus).
import { win32 } from 'node:path';
import {
  dotGlobMatches,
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
import { describePath, isInside, realPathOf, toWindowsPath, type RealPathCache } from './paths';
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
]);
/** Programs that write only with an in-place flag. */
const IN_PLACE = new Set(['sed', 'perl']);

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

/** A word that cannot be resolved but plainly names a settings file, a mod or the data folder. */
const SETTINGS_WORD = /(^|\\)\.claude(\\(settings[^\\]*\.json|dev-mods(\\|$))|\\?$)/i;

function namesSelfConfig(text: string, paths: ProtectedPaths): boolean {
  if (SETTINGS_WORD.test(text)) return true;
  const own = [paths.dataDir, paths.stateDir].map((d) => win32.basename(d).toLowerCase());
  return partsOf(text).some((p) => own.includes(p));
}

function writes(call: NormalCall): boolean {
  if (WRITERS.has(call.program)) return true;
  if (IN_PLACE.has(call.program)) {
    return call.args.some((a) => /^-[a-zA-Z]*i/.test(a) || /^--in-place(=|$)/.test(a));
  }
  return false;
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
  const words = writes(call) ? pathWordsOf(call, true, roots) : writeRedirectsOf(call, roots);
  for (const word of words) {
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

/** Why a shell call names a secret path; null when it does not. */
export function secretReadWhy(call: NormalCall, paths: ProtectedPaths): string | null {
  const lists = LISTERS.has(call.program);
  for (const word of pathWordsOf(call, true, rootsOf(paths.home, paths.stateDir))) {
    const secret =
      ENV_NAME.test(lastPartOf(word.text)) ||
      (word.glob && !lists && dotGlobMatches(word.text, ENV_SAMPLES)) ||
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
