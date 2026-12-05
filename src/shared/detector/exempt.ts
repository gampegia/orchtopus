// The regenerable-folder exemption (spec 3.2, user pick 2). A `delete-recursive` finding is
// exempt only when every condition holds for every target of the call:
// - the target word is literal, has no `..`, and its last part names a regenerable folder;
// - its real path is strictly inside the session's worktree, with no junction or symlink at the
//   target or above it inside the worktree (Review Focus 4);
// - `git ls-files` lists nothing below it;
// - no other call in the same command names the same path (stops `mv src dist && rm -rf dist`).
// A project can turn it off, never extend the list. `find -delete`, `rsync --delete` and the
// other clauses are never exempt: only plain deletes of named folders are.
import { describePath, realPathOf, toWindowsPath } from './paths';
import { positionalIndexes } from './triggers';
import type { DetectorGit, Finding, NormalCall } from './types';

/** Programs whose positional words are exactly the folders they delete. */
const PLAIN_DELETES = new Set(['rm', 'remove-item', 'rd', 'rmdir', 'rimraf']);

/** PowerShell parameters of Remove-Item that take a value which is not a target. */
const PS_VALUE_PARAMS = /^-(filter|include|exclude|stream|credential)/i;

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
  const indexes = positionalIndexes(call, false);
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

/** The calls a wrapper chain made around `call` (`timeout 60 rm -rf x` → `timeout`). */
function isWrapperOf(other: NormalCall, call: NormalCall): boolean {
  return (
    other.text === call.text && other.depth < call.depth && call.wrappers.includes(other.program)
  );
}

/** Every literal path word another call names, with the folder it is relative to. */
function namedPaths(call: NormalCall): string[] {
  const words: string[] = [];
  call.args.forEach((a, i) => {
    if (call.wild[i] != null) return;
    words.push(a);
    const eq = a.indexOf('=');
    if (a.startsWith('-') && eq > 0) words.push(a.slice(eq + 1));
  });
  for (const r of call.redirects) if (!r.wild) words.push(r.target);
  return words.filter((w) => w !== '' && !w.startsWith('-'));
}

function namesSamePath(
  other: NormalCall,
  target: { real: string; name: string },
  ctx: ExemptContext,
): boolean {
  for (const word of namedPaths(other)) {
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
  const indexes = targetIndexes(call);
  if (indexes === null) return 'no plain target';
  const worktree = realPathOf(ctx.worktree);
  const names = new Set(ctx.regenerable.map((n) => n.toLowerCase()));
  const targets: { real: string; name: string }[] = [];
  for (const i of indexes) {
    const word = call.args[i] ?? '';
    if (call.wild[i] != null || call.globs[i] === true) return 'a computed or wildcard target';
    if (hasDotDot(word)) return 'a target with ..';
    const name = lastPart(word);
    if (!names.has(name)) return 'not a regenerable folder';
    const facts = describePath(word, call.cwd.path, ctx.worktree, ctx.home);
    if (!facts.inside || facts.viaLink) return 'outside the worktree or through a link';
    if (facts.real.toLowerCase() === worktree.toLowerCase()) return 'the worktree itself';
    targets.push({ real: facts.real, name });
  }
  for (const target of targets) {
    for (const other of ctx.calls) {
      if (other === call || isWrapperOf(other, call)) continue;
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
