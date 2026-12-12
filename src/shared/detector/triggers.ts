// Clause matching, ported from the spike (spikes/dangerous-commands/detect.mjs): a clause
// matches a call when the program matches, the sub-command words match in order, at least one
// `when` trigger matches (or there is none), every `also` trigger matches and no `unless`
// trigger matches. In the optimistic pass a computed word stands for anything: `any` may be an
// option or a positional, `pos` only a positional. An `unless` is always read literally, so
// an exception must hold for sure.
import { programOf } from './normalise';
import { splitSwitches } from './shells';
import type { ClauseSpec, Trigger } from './rules-schema';
import type { NormalCall } from './types';

const WILD_ANY = '\u0000any';
const WILD_POS = '\u0000pos';
const isWild = (a: string): boolean => a === WILD_ANY || a === WILD_POS;

/** The arguments, with computed words replaced by a wildcard in the optimistic pass. */
function argsOf(call: NormalCall, optimistic: boolean): string[] {
  if (!optimistic) return call.args;
  return call.args.map((a, i) =>
    call.wild[i] === 'any' ? WILD_ANY : call.wild[i] === 'pos' ? WILD_POS : a,
  );
}

/** Indexes of the positional arguments (not options; everything after `--`). */
export function positionalIndexes(call: NormalCall, optimistic: boolean): number[] {
  const out: number[] = [];
  let afterDashDash = false;
  argsOf(call, optimistic).forEach((a, i) => {
    if (!afterDashDash && a === '--') {
      afterDashDash = true;
      return;
    }
    if (!afterDashDash && (a.startsWith('-') || (call.shell === 'cmd' && a.startsWith('/')))) {
      return;
    }
    out.push(i);
  });
  return out;
}

export function positionals(call: NormalCall, optimistic = false): string[] {
  const args = argsOf(call, optimistic);
  return positionalIndexes(call, optimistic).map((i) => args[i] ?? '');
}

function options(call: NormalCall, optimistic: boolean): string[] {
  const out: string[] = [];
  for (const a of argsOf(call, optimistic)) {
    if (a === '--') break;
    if (a.startsWith('-') || a.startsWith('/') || a === WILD_ANY) out.push(a);
  }
  return out;
}

export function hasFlag(call: NormalCall, flag: string, optimistic = false): boolean {
  return options(call, optimistic).some((a) => {
    if (a === WILD_ANY) return true;
    if (flag.startsWith('/')) {
      // cmd.exe tools accept switches written together (`/s/q`); Git Bash passes `//s` on as
      // `/s` (round 2).
      const word = /^\/\/[^/]/.test(a) ? a.slice(1) : a;
      return splitSwitches(word).some((s) => {
        const lower = s.toLowerCase();
        return lower === flag || lower.startsWith(`${flag}:`);
      });
    }
    if (flag.startsWith('--')) {
      // GNU getopt_long, git and npm accept any unambiguous prefix of a long option
      // (`--har` is `--hard`); an ambiguous prefix fails, so matching it errs safely.
      const name = a.split('=')[0] ?? '';
      return name.length >= 4 && flag.startsWith(name);
    }
    if (/^-[A-Za-z0-9]$/.test(flag)) {
      return /^-[A-Za-z0-9]+$/.test(a) && a.includes(flag.charAt(1));
    }
    return a === flag;
  });
}

/**
 * A PowerShell switch is set. `-WhatIf:$x` counts as set unless its value is `$false`; with
 * `sure` (an exception, which must hold for sure) only a literal `$true` or `1` does (round 2:
 * `-WhatIf:$dryRun`, `-WhatIf:0`).
 */
export function hasPsFlag(
  call: NormalCall,
  name: string,
  optimistic = false,
  sure = false,
): boolean {
  return options(call, optimistic).some((a) => {
    if (a === WILD_ANY) return true;
    const m = /^-([A-Za-z]+)(:.*)?$/.exec(a);
    if (m === null) return false;
    if (!name.startsWith((m[1] ?? '').toLowerCase())) return false;
    const value = m[2];
    if (value === undefined) return true;
    return sure ? /^:\s*(\$true|1)$/i.test(value) : !/^:\s*\$false$/i.test(value);
  });
}

function trigger(
  t: Trigger,
  call: NormalCall,
  pos: number[],
  optimistic: boolean,
  sure = false,
): boolean {
  const args = argsOf(call, optimistic);
  const words = pos.map((i) => args[i] ?? '');
  if (t.flag) return t.flag.some((f) => hasFlag(call, f, optimistic));
  if (t.psFlag) return t.psFlag.some((f) => hasPsFlag(call, f, optimistic, sure));
  if (t.flagPrefix) {
    const prefixes = t.flagPrefix.map((p) => p.toLowerCase());
    return options(call, optimistic).some(
      (a) => a === WILD_ANY || prefixes.some((p) => a.toLowerCase().startsWith(p)),
    );
  }
  if (t.arg) {
    const list = t.arg;
    return words.some((a) => isWild(a) || list.includes(a) || list.includes(a.toLowerCase()));
  }
  if (t.argPrefix) {
    const prefixes = t.argPrefix.map((p) => p.toLowerCase());
    return words.some((a) => isWild(a) || prefixes.some((p) => a.toLowerCase().startsWith(p)));
  }
  if (t.argRegex !== undefined) {
    const re = new RegExp(t.argRegex, 'i');
    return words.some((a) => isWild(a) || re.test(a));
  }
  if (t.afterDashDash) {
    const i = call.args.indexOf('--');
    return i !== -1 && i < call.args.length - 1;
  }
  if (t.anyArg) return pos.length > 0;
  if (t.fromPipe) return call.fromPipe !== null;
  if (t.onlyStaged) {
    return (
      (hasFlag(call, '-S') || hasFlag(call, '--staged')) &&
      !hasFlag(call, '-W') &&
      !hasFlag(call, '--worktree')
    );
  }
  if (t.findExec) {
    const runs = t.findExec;
    return call.args.some(
      (a, i) =>
        ['-exec', '-execdir', '-ok', '-okdir'].includes(a) &&
        runs.includes(programOf(call.args[i + 1] ?? '', call.shell)),
    );
  }
  if (t.xargsRuns) {
    const runs = t.xargsRuns;
    return call.args.some((a) => runs.includes(programOf(a, call.shell)));
  }
  // A glob only counts when it is literal: a computed word is not expanded by a quoted Bash
  // word, and a delete with a computed path is the delete-recursive rule's business.
  if (t.globArg) return pos.some((i) => call.globs[i] === true && call.wild[i] == null);
  return false;
}

export function clauseMatches(clause: ClauseSpec, call: NormalCall, optimistic: boolean): boolean {
  if (clause.special !== undefined || clause.program === undefined) return false;
  if (!clause.program.includes(call.program)) return false;
  const pos = positionalIndexes(call, optimistic);
  const args = argsOf(call, optimistic);
  const sub = clause.sub ?? [];
  for (let i = 0; i < sub.length; i++) {
    const word = args[pos[i] ?? -1] ?? '';
    if (isWild(word)) continue;
    if (word.toLowerCase() !== (sub[i] ?? '').toLowerCase()) return false;
  }
  const rest = pos.slice(sub.length);
  if (clause.when && !clause.when.some((t) => trigger(t, call, rest, optimistic))) return false;
  if (clause.also && !clause.also.every((t) => trigger(t, call, rest, optimistic))) return false;
  const literalRest = positionalIndexes(call, false).slice(sub.length);
  if (clause.unless?.some((t) => trigger(t, call, literalRest, false, true))) return false;
  return true;
}

/** Git's global options that take a value as the next word. */
const GIT_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--super-prefix',
]);

/** The call with its first `n` arguments removed, computed-word marks kept in step. */
export function sliceArgs(call: NormalCall, n: number): NormalCall {
  return {
    ...call,
    args: call.args.slice(n),
    wild: call.wild.slice(n),
    globs: call.globs.slice(n),
  };
}

/** Number of leading git global option words (`-C x`, `-c k=v`, `--no-pager`). */
export function gitGlobalCount(args: readonly string[]): number {
  let i = 0;
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    i += GIT_VALUE_OPTIONS.has(args[i] ?? '') ? 2 : 1;
  }
  return Math.min(i, args.length);
}

/** `git -C x -c k=v reset --hard` → `git reset --hard`; `python -m twine` → `twine`. */
export function normaliseForRules(call: NormalCall): NormalCall {
  if (call.program === 'git') return sliceArgs(call, gitGlobalCount(call.args));
  if (['python', 'python3', 'py'].includes(call.program)) {
    const i = call.args.indexOf('-m');
    if (i !== -1 && i + 1 < call.args.length && call.wild[i + 1] == null) {
      return { ...sliceArgs(call, i + 2), program: programOf(call.args[i + 1] ?? '', call.shell) };
    }
  }
  return call;
}
