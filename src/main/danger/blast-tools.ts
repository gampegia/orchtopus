// Shared parts of the blast radius (spec 3.4): the budget-aware git call, the tree walk and the
// helpers that turn paths and command words into summary text. Read-only throughout.
import { lstat, opendir, stat } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { showHidden } from '../../shared/hidden-chars';
import { redact } from '../../shared/redact';
import type { NormalCall } from '../../shared/detector/types';
import type { GitRunner } from '../git/runner';
import type { BlastBudgets } from './budgets';

export interface BlastLine {
  ruleId: string;
  text: string;
  /** A budget stopped the count: the numbers are lower bounds. */
  atLeast: boolean;
  /** Why a value was not computed; null when everything in the line was computed. */
  unknown: string | null;
}

export interface BlastCtx {
  git: GitRunner;
  now(): number;
  /** End of the summary budget on the `now` clock. */
  deadline: number;
  budgets: BlastBudgets;
  worktree: string;
  home: string;
  /** Set when a target or a `git -C` repository lies outside the worktree. */
  outside: boolean;
}

export type GitOut = { ok: true; stdout: string } | { ok: false; why: string; notRepo: boolean };

export function outOfTime(ctx: BlastCtx): string {
  return `the ${String(ctx.budgets.summaryMs / 1000)} s budget for the summary ran out`;
}

/** One read-only git call with `min(gitCallMs, remaining)` as its timeout. */
export async function gitCall(
  ctx: BlastCtx,
  cwd: string,
  args: readonly string[],
  what: string,
): Promise<GitOut> {
  const remaining = ctx.deadline - ctx.now();
  if (remaining <= 0) return { ok: false, why: outOfTime(ctx), notRepo: false };
  const timeoutMs = Math.min(ctx.budgets.gitCallMs, remaining);
  try {
    const res = await ctx.git.run(args, { cwd, timeoutMs, label: `blast:${what}` });
    if (res.timedOut) {
      return {
        ok: false,
        why: `git took longer than ${(timeoutMs / 1000).toFixed(1)} s`,
        notRepo: false,
      };
    }
    if (res.code === 0) return { ok: true, stdout: res.stdout };
    const notRepo = /not a git repository/i.test(res.stderr);
    const first = res.stderr.trim().split(/\r?\n/)[0] ?? '';
    return {
      ok: false,
      why: first === '' ? `git exited with code ${String(res.code)}` : redact(first),
      notRepo,
    };
  } catch (error) {
    return { ok: false, why: redact((error as Error).message), notRepo: false };
  }
}

export interface Tree {
  files: number;
  bytes: number;
  complete: boolean;
  missing: boolean;
  isFile: boolean;
  /** Why the walk stopped early; null when complete. */
  stopped: string | null;
}

/**
 * Counts files and bytes under `path` (the spike's measureTree): symlinks and junctions count as
 * one entry and are not followed, since a delete removes the link, not its target. Stops at
 * `deadline` (on the ctx clock) or after `maxEntries` directory entries.
 */
export async function measureTree(
  ctx: BlastCtx,
  path: string,
  maxEntries: number,
  deadline: number,
): Promise<Tree> {
  let files = 0;
  let bytes = 0;
  let entries = 0;
  try {
    // lstat: a link or junction named as the target is one entry; the delete removes the link.
    const s = await lstat(path);
    if (!s.isDirectory()) {
      return {
        files: 1,
        bytes: s.size,
        complete: true,
        missing: false,
        isFile: true,
        stopped: null,
      };
    }
  } catch {
    return { files: 0, bytes: 0, complete: true, missing: true, isFile: false, stopped: null };
  }
  const stack = [path];
  const stop = (why: string): Tree => ({
    files,
    bytes,
    complete: false,
    missing: false,
    isFile: false,
    stopped: why,
  });
  const tooLate = (): boolean => ctx.now() > deadline;
  const lateWhy = (): string =>
    deadline >= ctx.deadline
      ? outOfTime(ctx)
      : `counting stopped after ${String(ctx.budgets.walkMs / 1000)} s`;
  const fullWhy = `counting stopped after ${String(maxEntries)} entries`;
  while (stack.length > 0) {
    if (tooLate()) return stop(lateWhy());
    const dir = stack.pop() ?? path;
    let handle;
    try {
      handle = await opendir(dir);
    } catch {
      continue;
    }
    for await (const entry of handle) {
      if (entries >= maxEntries) {
        return stop(fullWhy);
      }
      entries++;
      if (entries % 1000 === 0 && tooLate()) {
        return stop(lateWhy());
      }
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        files++;
        continue;
      }
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      files++;
      try {
        bytes += (await stat(full)).size;
      } catch {
        // Gone or locked: counted, size unknown.
      }
    }
  }
  return { files, bytes, complete: true, missing: false, isFile: false, stopped: null };
}

/** The walk's own deadline: `walkMs` from now, never past the summary deadline. */
export function walkDeadline(ctx: BlastCtx): number {
  return Math.min(ctx.deadline, ctx.now() + ctx.budgets.walkMs);
}

/** `path` as the card shows it: relative to the worktree with `/`, or absolute elsewhere. */
export function shownPath(ctx: BlastCtx, path: string): string {
  const rel = win32.relative(ctx.worktree, path);
  if (rel === '') return 'the worktree';
  if (win32.isAbsolute(rel)) return path;
  return rel.split('\\').join('/');
}

/** Words from the command for a summary: redacted, hidden characters visible, cut at 120. */
export function shownWords(words: readonly string[]): string {
  const text = showHidden(redact(words.join(' '))).text;
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

/** The call's program and arguments as the summary shows them. */
export function shownCall(call: NormalCall): string {
  return shownWords([call.program, ...call.args]);
}

/** True when a word is computed or a glob: its value is not known before the command runs. */
export function isOpen(call: NormalCall, i: number): string | null {
  if (call.wild[i] != null) return 'the folder path is built while the command runs';
  if (call.globs[i] === true) return 'the path has a wildcard';
  return null;
}
