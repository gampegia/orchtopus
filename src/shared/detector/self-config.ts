// `self-config` and `secret-read` (spec 3.2). A shell write or an edit-tool write to Claude
// Code's settings, the dev mods, the Orchtopus data folder or the state folder holds: it can
// switch off the checks of this session (2.5, 5.2). A shell command that names a path the
// session's secret deny rules cover (`.env`, `.env.*`, `secrets/**`, the SSH key folder) or the
// state folder's `secret\` holds too: those rules bind only the Read tool, and the command's
// output goes into the model's context. Paths are compared by their real path (junctions, 8.3
// names, Git Bash `/c/` paths). A recursive search that does not name the path passes (known
// limit, in the corpus).
import { win32 } from 'node:path';
import { describePath, isInside, realPathOf, toWindowsPath } from './paths';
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

/** The path words a call names: literal args, the value of `--x=value` / `-X:value`, redirects. */
function pathWords(call: NormalCall, withRedirects: boolean): string[] {
  const out: string[] = [];
  call.args.forEach((arg, i) => {
    if (call.wild[i] != null || arg === '') return;
    out.push(arg);
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      if (eq > 0) out.push(arg.slice(eq + 1));
      const colon = arg.indexOf(':');
      if (call.shell === 'pwsh' && colon > 1) out.push(arg.slice(colon + 1));
    }
  });
  if (withRedirects) {
    for (const r of call.redirects) if (!r.wild && r.target !== '') out.push(r.target);
  }
  return out.filter((w) => w !== '' && !/^\d+$/.test(w));
}

function isAbsoluteWord(word: string): boolean {
  if (word === '~' || /^~[\\/]/.test(word)) return true;
  return win32.isAbsolute(toWindowsPath(word));
}

/** The real path a word names, or null when the call's folder is unknown and it is relative. */
function realOf(
  word: string,
  call: NormalCall,
  paths: ProtectedPaths,
  cwd?: string,
): string | null {
  const base = cwd ?? (call.cwd.kind === 'known' ? call.cwd.path : null);
  if (base === null && !isAbsoluteWord(word)) return null;
  return describePath(word, base ?? paths.worktree, paths.worktree, paths.home).real;
}

const SETTINGS_FILE = /^settings.*\.json$/i;

/** The real path is a protected settings, mod, data or state path. */
function isSelfConfigPath(real: string, paths: ProtectedPaths): boolean {
  for (const root of [paths.worktree, paths.home]) {
    const claude = win32.join(realPathOf(root), '.claude');
    if (real.toLowerCase() === claude.toLowerCase()) return true;
    const dir = win32.dirname(real);
    if (dir.toLowerCase() === claude.toLowerCase() && SETTINGS_FILE.test(win32.basename(real))) {
      return true;
    }
  }
  const devMods = win32.join(realPathOf(paths.home), '.claude', 'dev-mods');
  return [devMods, realPathOf(paths.dataDir), realPathOf(paths.stateDir)].some((root) =>
    isInside(real, root),
  );
}

/** A relative word under an unknown cwd that still plainly names a settings file. */
const SETTINGS_WORD = /(^|[\\/])\.claude([\\/](settings[^\\/]*\.json|dev-mods([\\/]|$))|[\\/]?$)/i;

function writes(call: NormalCall): boolean {
  if (WRITERS.has(call.program)) return true;
  if (IN_PLACE.has(call.program)) return call.args.some((a) => /^-[a-zA-Z]*i/.test(a));
  return false;
}

/** Why a shell call writes to a protected path; null when it does not. */
export function selfConfigShellWhy(call: NormalCall, paths: ProtectedPaths): string | null {
  const isWriter = writes(call);
  const words = isWriter ? pathWords(call, true) : redirectTargets(call);
  for (const word of words) {
    const real = realOf(word, call, paths);
    if (real === null ? SETTINGS_WORD.test(word) : isSelfConfigPath(real, paths)) {
      return `${call.program} writes to Claude Code or Orchtopus settings`;
    }
  }
  return null;
}

function redirectTargets(call: NormalCall): string[] {
  return call.redirects
    .filter((r) => !r.wild && r.target !== '' && !r.op.includes('<') && !/&$/.test(r.op))
    .map((r) => r.target);
}

/** Why an edit tool's file is protected; null when it is not. */
export function selfConfigEditWhy(file: string, cwd: string, paths: ProtectedPaths): string | null {
  const real = describePath(file, cwd, paths.worktree, paths.home).real;
  return isSelfConfigPath(real, paths) ? 'edits Claude Code or Orchtopus settings' : null;
}

/** `.env` or `.env.<anything>`, the names the session's secret deny rules cover. */
const ENV_NAME = /^\.env(\..*)?$/i;

function isSecretPath(real: string, paths: ProtectedPaths): boolean {
  if (ENV_NAME.test(win32.basename(real))) return true;
  const worktree = realPathOf(paths.worktree);
  return [
    win32.join(worktree, 'secrets'),
    win32.join(realPathOf(paths.sshHome), '.ssh'),
    realPathOf(paths.secretDir),
  ].some((root) => isInside(real, root));
}

/** Why a shell call names a secret path; null when it does not. */
export function secretReadWhy(call: NormalCall, paths: ProtectedPaths): string | null {
  for (const word of pathWords(call, true)) {
    const name = toWindowsPath(word).replace(/\\+$/, '').split('\\').pop() ?? '';
    const real = realOf(word, call, paths);
    const secret =
      ENV_NAME.test(name) ||
      (real === null ? /^(\.[\\/])?secrets([\\/]|$)/i.test(word) : isSecretPath(real, paths));
    if (secret) return `${call.program} names a file with secrets`;
  }
  return null;
}
