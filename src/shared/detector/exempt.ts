// The regenerable-folder exemption (spec 3.2, user pick 2). A `delete-recursive` finding is
// exempt only when every condition holds for every target of the call:
// - the target word is literal, has no `..`, and its last part names a regenerable folder;
// - its real path is strictly inside the session's worktree, with no junction or symlink at the
//   target or above it inside the worktree (Review Focus 4);
// - `git ls-files` lists nothing below it;
// - no other call in the same command names the same path (stops `mv src dist && rm -rf dist`);
//   a read-only test (`[ -d dist ]`, `test`, `Test-Path`) does not count, nor does a call that
//   runs strictly after the delete in a plain sequence (`rm -rf dist && mkdir dist`), nor the
//   shell call whose nested text holds the delete (`cmd /c rmdir /s /q dist`) (round 2);
//   listings and sizes (`ls`, `du`, `Get-ChildItem`) do not count either, the stages of a
//   later pipeline run after the delete, and a computed word counts by its last part (round 3);
// - no call in the same command creates a link (`ln -s`, `mklink`, `New-Item -ItemType
//   Junction`): a folder made a link before the delete runs is not a folder on disk yet;
// - the word is no PowerShell provider path (`FileSystem::x`, `Temp:\x`).
// A project can turn it off, never extend the list. `find -delete`, `rsync --delete` and the
// other clauses are never exempt: only plain deletes of named folders are.
import { describePath, realPathOf, toWindowsPath } from './paths';
import { LISTING_PROGRAMS, METADATA_PROGRAMS, TEST_PROGRAMS } from './program-names';
import { positionalIndexes } from './triggers';
import type { DetectorGit, Finding, NormalCall } from './types';

/** Programs whose positional words are exactly the folders they delete. */
const PLAIN_DELETES = new Set(['rm', 'remove-item', 'rd', 'rmdir', 'rimraf']);

/** PowerShell parameters of Remove-Item that take a value which is not a target. */
const PS_VALUE_PARAMS = /^-(filter|include|exclude|stream|credential)/i;

/** PowerShell common parameters with a value (`-ErrorAction SilentlyContinue`, `-EA 0`). */
const PS_COMMON_VALUES = [
  'erroraction',
  'warningaction',
  'informationaction',
  'progressaction',
  'errorvariable',
  'warningvariable',
  'informationvariable',
  'outvariable',
  'outbuffer',
  'pipelinevariable',
];
const PS_COMMON_ALIASES = new Set(['ea', 'wa', 'ia', 'ev', 'wv', 'iv', 'ov', 'ob', 'pv', 'proga']);

export function isCommonValueParam(word: string): boolean {
  const m = /^-([a-z]+)$/i.exec(word);
  if (m === null) return false;
  const name = (m[1] ?? '').toLowerCase();
  return (
    PS_COMMON_ALIASES.has(name) ||
    (name.length >= 3 && PS_COMMON_VALUES.some((p) => p.startsWith(name)))
  );
}

/**
 * Programs that only test or inspect a path; naming the target does not change it (round 3,
 * lead decision 1: listings and sizes too, before or after the delete).
 */
const TESTS = new Set([
  ...TEST_PROGRAMS,
  ...LISTING_PROGRAMS,
  ...METADATA_PROGRAMS,
  'du',
  '[io.directory]::exists',
  '[io.file]::exists',
]);

/** `FileSystem::x`, `Microsoft.PowerShell.Core\FileSystem::x`, `Temp:\x`: a provider path. */
const PROVIDER_PATH = /::|^[a-z][\w.-]+:/i;

/** The call makes a symbolic link, junction or hard link (also .NET's, round 2). */
function createsLink(call: NormalCall): boolean {
  if (call.program === 'ln' || call.program === 'mklink' || call.program === 'fsutil') return true;
  if (/^\[io\.(file|directory)(info)?\]::create(symbolic|hard)link$/.test(call.program))
    return true;
  if (call.program !== 'new-item') return false;
  return call.args.some((a) => /^(sym|junc|hard)/i.test(a) || /:(sym|junc|hard)/i.test(a));
}

export interface ExemptContext {
  worktree: string;
  home: string;
  regenerable: readonly string[];
  git: DetectorGit;
  calls: readonly NormalCall[];
}

/** The target word indexes of a plain delete; null when some word cannot be a plain target. */
function targetIndexes(call: NormalCall): number[] | null {
  if (call.program === 'remove-item' && call.args.some((a) => PS_VALUE_PARAMS.test(a))) {
    return null;
  }
  const values = new Set<number>();
  if (call.program === 'remove-item') {
    call.args.forEach((a, i) => {
      if (isCommonValueParam(a)) values.add(i + 1);
    });
  }
  const indexes = positionalIndexes(call, false).filter((i) => !values.has(i));
  return indexes.length === 0 ? null : indexes;
}

function hasDotDot(word: string): boolean {
  return toWindowsPath(word)
    .split('\\')
    .some((part) => part === '..');
}

function lastPart(word: string): string {
  const parts = toWindowsPath(word)
    .replace(/\\+$/, '')
    .split('\\')
    .filter((p) => p !== '' && p !== '.');
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

/**
 * The calls a wrapper chain made around `call` (`timeout 60 rm -rf x` → `timeout`), and the
 * shell calls whose nested text holds it (`cmd /c rmdir /s /q x` → `cmd`, round 2).
 */
function isWrapperOf(other: NormalCall, call: NormalCall): boolean {
  if (
    other.text === call.text &&
    other.depth < call.depth &&
    call.wrappers.includes(other.program)
  ) {
    return true;
  }
  return (call.outers ?? []).some((o) => o === other || isWrapperOf(other, o));
}

/** `other` runs strictly after `call` in the plain sequence of the top-level text. */
function runsAfter(other: NormalCall, call: NormalCall): boolean {
  const a = call.seq ?? null;
  const b = other.seq ?? null;
  return a !== null && b !== null && b > a;
}

/** A word that starts with the cwd variable (`$PWD\dist`, `${PWD}/dist`). */
const PWD_WORD = /^\$(?:\{pwd\}|pwd)(?![\w}])/i;

/**
 * Every path word another call names, with the folder it is relative to. A computed word
 * counts by its last part (`"$OUT/dist"` may be `dist`), or as a path when only `$PWD` makes
 * it computed (round 3: `Move-Item src -Destination "$PWD\dist"`).
 */
function namedPaths(call: NormalCall): { word: string; byName: boolean }[] {
  const words: { word: string; byName: boolean }[] = [];
  const add = (word: string, wild: boolean): void => {
    if (!wild) {
      words.push({ word, byName: false });
      return;
    }
    const rest = word.replace(PWD_WORD, '.');
    const plain = rest !== word && !/[$`%]/.test(rest);
    words.push({ word: plain ? rest : word, byName: !plain });
  };
  call.args.forEach((a, i) => {
    const wild = call.wild[i] != null;
    add(a, wild);
    const eq = a.indexOf('=');
    if (a.startsWith('-') && eq > 0) add(a.slice(eq + 1), wild);
  });
  for (const r of call.redirects) add(r.target, r.wild);
  return words.filter((w) => w.word !== '' && !w.word.startsWith('-'));
}

function namesSamePath(
  other: NormalCall,
  target: { real: string; name: string },
  ctx: ExemptContext,
): boolean {
  for (const { word, byName } of namedPaths(other)) {
    if (byName) {
      if (lastPart(word.replace(/^["']|["']$/g, '')) === target.name) return true;
      continue;
    }
    if (other.cwd.kind !== 'known') {
      // The other call's folder is unknown: the same last part might be the same folder.
      if (lastPart(word) === target.name) return true;
      continue;
    }
    const real = describePath(word, other.cwd.path, ctx.worktree, ctx.home).real;
    if (real.toLowerCase() === target.real.toLowerCase()) return true;
  }
  return false;
}

/** Why the finding's call is not exempt; null when it is. */
async function notExemptWhy(call: NormalCall, ctx: ExemptContext): Promise<string | null> {
  if (!PLAIN_DELETES.has(call.program)) return 'not a plain folder delete';
  if (call.fromPipe !== null && call.program === 'remove-item') return 'deletes piped items';
  if (call.cwd.kind !== 'known') return 'location unknown';
  if (ctx.calls.some(createsLink)) return 'the command creates a link';
  const indexes = targetIndexes(call);
  if (indexes === null) return 'no plain target';
  const worktree = realPathOf(ctx.worktree);
  const names = new Set(ctx.regenerable.map((n) => n.toLowerCase()));
  const targets: { real: string; name: string }[] = [];
  for (const i of indexes) {
    const word = call.args[i] ?? '';
    if (call.wild[i] != null || call.globs[i] === true) return 'a computed or wildcard target';
    if (hasDotDot(word)) return 'a target with ..';
    if (PROVIDER_PATH.test(word)) return 'a PowerShell provider path';
    const name = lastPart(word);
    if (!names.has(name)) return 'not a regenerable folder';
    const facts = describePath(word, call.cwd.path, ctx.worktree, ctx.home);
    if (!facts.inside || facts.viaLink) return 'outside the worktree or through a link';
    if (facts.real.toLowerCase() === worktree.toLowerCase()) return 'the worktree itself';
    targets.push({ real: facts.real, name });
  }
  for (const target of targets) {
    for (const other of ctx.calls) {
      if (other === call || isWrapperOf(other, call) || TESTS.has(other.program)) continue;
      if (runsAfter(other, call)) continue;
      if (namesSamePath(other, target, ctx)) return 'another call names the same path';
    }
  }
  for (const target of targets) {
    // Asked in the worktree: the call's own folder may not exist yet (`cd x && rm -rf dist`).
    const tracked = await ctx.git.hasTrackedBelow(ctx.worktree, target.real);
    if (tracked !== false) return tracked === null ? 'git could not list files' : 'tracked files';
  }
  return null;
}

/** Marks exempt `delete-recursive` findings; every other finding is returned unchanged. */
export async function applyExemption(
  findings: readonly Finding[],
  ctx: ExemptContext,
): Promise<Finding[]> {
  const verdicts = new Map<NormalCall, Promise<string | null>>();
  const out: Finding[] = [];
  for (const finding of findings) {
    const call = finding.call;
    if (finding.ruleId !== 'delete-recursive' || call === null) {
      out.push(finding);
      continue;
    }
    let pending = verdicts.get(call);
    if (pending === undefined) {
      pending = notExemptWhy(call, ctx);
      verdicts.set(call, pending);
    }
    out.push((await pending) === null ? { ...finding, exempt: 'regenerable' } : finding);
  }
  return out;
}
