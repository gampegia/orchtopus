// cwd tracking for the readers (spec 3.3). `cd`, `pushd`, `popd`, `Set-Location`,
// `Push-Location`, `Pop-Location` and cmd.exe `cd /d` move the cwd of later calls; `git -C`
// and `--work-tree` set the cwd of their own call. A computed target, `cd -`, an empty `popd`
// or a move in a branch that may not run makes the cwd unknown for everything after it.
// Unknown is the worst case downstream: no exemption, label "location unknown".
import { win32 } from 'node:path';
import { toWindowsPath } from './paths';
import type { Cwd, ShellKind, Wild } from './types';

export interface CwdState {
  cwd: Cwd;
  /** The pushd / Push-Location stack, most recent last. */
  stack: Cwd[];
  /** How many location moves were tracked in this state (to see whether a step moved). */
  moves: number;
}

export interface CwdStep {
  shell: ShellKind;
  /** The normalised program name (lower case, PowerShell aliases resolved). */
  program: string;
  args: readonly string[];
  wild: readonly Wild[];
}

export interface CwdOptions {
  home: string;
  /** Why this call may not run (`a cd right of ||`); null when it always runs in order. */
  conditional: string | null;
  /** CDPATH is set: Bash looks for a bare folder name in its folders first (round 3). */
  cdPath?: boolean;
}

export function newCwdState(path: string): CwdState {
  return { cwd: { kind: 'known', path: win32.resolve(path) }, stack: [], moves: 0 };
}

/** A copy for a scope whose moves do not leak out (`$(...)`, `( ... )`, nested shells). */
export function forkCwd(state: CwdState): CwdState {
  return { cwd: state.cwd, stack: [...state.stack], moves: state.moves };
}

export function unknownCwd(reason: string): Cwd {
  return { kind: 'unknown', reason };
}

/** Everything after this point runs in an unknown cwd. */
export function loseCwd(state: CwdState, reason: string): void {
  state.cwd = unknownCwd(reason);
  state.stack = [];
}

/** The cwd after moving from `base` to `target` as `shell` reads the word. */
export function resolveCwd(base: Cwd, target: string, shell: ShellKind, home: string): Cwd {
  let word = target;
  if (shell !== 'cmd' && (word === '~' || /^~[\\/]/.test(word))) {
    word = home + word.slice(1);
  } else if (word.startsWith('~')) {
    return unknownCwd('a home folder of another user');
  }
  if (shell === 'pwsh' && /^[a-z][a-z0-9.]+:/i.test(word)) {
    return unknownCwd('a PowerShell provider path');
  }
  const win = toWindowsPath(word);
  if (/^[a-z]:\\/i.test(win)) return { kind: 'known', path: win32.resolve(win) };
  if (/^[a-z]:/i.test(win)) return unknownCwd('a path relative to the cwd of another drive');
  if (win.startsWith('\\')) {
    // Git Bash maps /tmp, /usr and the like through its own mount table.
    if (shell === 'bash') return unknownCwd('a POSIX path with no known Windows place');
    if (win.startsWith('\\\\')) return { kind: 'known', path: win32.resolve(win) };
  }
  if (base.kind === 'unknown') return base;
  return { kind: 'known', path: win32.resolve(base.path, win) };
}

const LOCATION: Record<ShellKind, ReadonlySet<string>> = {
  bash: new Set(['cd', 'pushd', 'popd']),
  pwsh: new Set(['set-location', 'push-location', 'pop-location']),
  cmd: new Set(['cd', 'chdir', 'pushd', 'popd']),
};

export function isLocationCommand(step: CwdStep): boolean {
  if (step.shell === 'cmd' && /^[a-z]:$/i.test(step.program)) return true;
  return LOCATION[step.shell].has(step.program);
}

type Move =
  { kind: 'set'; target: Cwd } | { kind: 'push'; target: Cwd } | { kind: 'pop' } | { kind: 'none' };

/** The target word at `i`: computed words give an unknown cwd. */
function targetAt(step: CwdStep, i: number, state: CwdState, home: string): Cwd {
  if (step.wild[i] != null) return unknownCwd('a cd to a computed folder');
  const word = step.args[i] ?? '';
  if (word === '-' || word === '+') return unknownCwd('a cd to the previous folder');
  return resolveCwd(state.cwd, word, step.shell, home);
}

function bashMove(step: CwdStep, state: CwdState, home: string, cdPath: boolean): Move {
  let i = 0;
  while (i < step.args.length && /^-[LPe@n]+$/.test(step.args[i] ?? '')) i++;
  if (step.args[i] === '--') i++;
  const has = i < step.args.length;
  if (step.program === 'popd') {
    return has ? { kind: 'set', target: unknownCwd('a popd with an index') } : { kind: 'pop' };
  }
  if (step.program === 'pushd') {
    if (!has || /^[+-]\d+$/.test(step.args[i] ?? '')) {
      return { kind: 'set', target: unknownCwd('a pushd that rotates the stack') };
    }
    return { kind: 'push', target: targetAt(step, i, state, home) };
  }
  if (!has) return { kind: 'set', target: { kind: 'known', path: win32.resolve(home) } };
  const word = step.args[i] ?? '';
  if (cdPath && step.program === 'cd' && !/^(\.\.?([\\/]|$)|[\\/~]|[a-z]:)/i.test(word)) {
    return { kind: 'set', target: unknownCwd('CDPATH may choose another folder') };
  }
  return { kind: 'set', target: targetAt(step, i, state, home) };
}

function pwshMove(step: CwdStep, state: CwdState, home: string): Move {
  let target: Cwd | null = null;
  for (let i = 0; i < step.args.length; i++) {
    const arg = step.args[i] ?? '';
    const named = /^-([a-z]+)(?::(.*))?$/is.exec(arg);
    if (named === null || step.wild[i] != null) {
      target = targetAt(step, i, state, home);
      continue;
    }
    const name = (named[1] ?? '').toLowerCase();
    const glued = named[2];
    if (name.length >= 5 && 'passthru'.startsWith(name)) continue;
    const valueIndex = glued === undefined ? ++i : -1;
    const isPath =
      ('path'.startsWith(name) && name.length >= 2) ||
      'literalpath'.startsWith(name) ||
      name === 'pspath' ||
      name === 'lp';
    if (isPath) {
      if (glued !== undefined) target = resolveCwd(state.cwd, glued, 'pwsh', home);
      else target = targetAt(step, valueIndex, state, home);
    } else if ('stackname'.startsWith(name)) {
      return { kind: 'set', target: unknownCwd('a named location stack') };
    } else {
      return { kind: 'set', target: unknownCwd(`a location option -${name} that is not read`) };
    }
  }
  if (step.program === 'pop-location') return { kind: 'pop' };
  const to = target ?? { kind: 'known' as const, path: win32.resolve(home) };
  return step.program === 'push-location'
    ? { kind: 'push', target: to }
    : { kind: 'set', target: to };
}

const driveOf = (path: string): string => win32.parse(path).root.toLowerCase();

function cmdMove(step: CwdStep, state: CwdState, home: string): Move {
  if (/^[a-z]:$/i.test(step.program)) return { kind: 'set', target: unknownCwd('a drive change') };
  const rest = step.args.filter((a) => a.toLowerCase() !== '/d');
  const driveSwitch = rest.length !== step.args.length;
  const wild = step.args.some((_a, i) => step.wild[i] != null);
  if (step.program === 'popd') return { kind: 'pop' };
  if (rest.length === 0) return { kind: 'none' };
  // cmd.exe reads the rest of the line as one folder (`cd C:\Program Files`).
  const target = wild
    ? unknownCwd('a cd to a computed folder')
    : resolveCwd(state.cwd, rest.join(' '), 'cmd', home);
  if (step.program === 'pushd') return { kind: 'push', target };
  // `cd` without /d to another drive sets that drive's folder but stays on this drive.
  if (!driveSwitch && target.kind === 'known') {
    if (state.cwd.kind === 'unknown') return { kind: 'set', target: state.cwd };
    if (driveOf(target.path) !== driveOf(state.cwd.path)) return { kind: 'none' };
  }
  return { kind: 'set', target };
}

function moveOf(step: CwdStep, state: CwdState, home: string, cdPath = false): Move {
  if (step.shell === 'bash') return bashMove(step, state, home, cdPath);
  if (step.shell === 'pwsh') return pwshMove(step, state, home);
  return cmdMove(step, state, home);
}

const GIT_VALUE_OPTIONS = new Set([
  '-c',
  '--git-dir',
  '--namespace',
  '--config-env',
  '--super-prefix',
  '--exec-path',
]);

/** The cwd git runs in: `-C` options chain, `--work-tree` wins. */
export function gitCwd(step: CwdStep, base: Cwd, home: string): Cwd {
  let cwd = base;
  let workTree: Cwd | null = null;
  for (let i = 0; i < step.args.length; i++) {
    const arg = step.args[i] ?? '';
    if (!arg.startsWith('-')) break;
    if (arg === '-C') {
      i++;
      cwd =
        step.wild[i] != null
          ? unknownCwd('git -C with a computed folder')
          : resolveCwd(cwd, step.args[i] ?? '', step.shell, home);
    } else if (arg === '--work-tree' || arg.startsWith('--work-tree=')) {
      const glued = arg.startsWith('--work-tree=');
      if (!glued) i++;
      const value = glued ? arg.slice('--work-tree='.length) : (step.args[i] ?? '');
      workTree =
        step.wild[i] != null
          ? unknownCwd('git --work-tree with a computed folder')
          : resolveCwd(cwd, value, step.shell, home);
    } else if (GIT_VALUE_OPTIONS.has(arg)) {
      i++;
    }
  }
  return workTree ?? cwd;
}

/**
 * The cwd of one call, and the move it makes for later calls (applied to `state`).
 * A move under `conditional` makes the cwd unknown for everything after it.
 */
export function trackCwd(state: CwdState, step: CwdStep, opts: CwdOptions): Cwd {
  const before = state.cwd;
  if (step.program === 'git') return gitCwd(step, before, opts.home);
  if (!isLocationCommand(step)) return before;
  state.moves++;
  if (opts.conditional !== null) {
    state.cwd = unknownCwd(opts.conditional);
    state.stack = [];
    return before;
  }
  const move = moveOf(step, state, opts.home, opts.cdPath === true);
  if (move.kind === 'set') state.cwd = move.target;
  else if (move.kind === 'push') {
    state.stack.push(state.cwd);
    state.cwd = move.target;
  } else if (move.kind === 'pop') {
    const top = state.stack.pop();
    state.cwd = top ?? unknownCwd('a popd with an empty stack');
  }
  return before;
}
