// Blast radius of the git rules (research section 7): reset, discard, branch delete, force push
// and migrations. Read-only git calls only: status, diff, rev-parse, rev-list, symbolic-ref,
// config and stash show/list. Never fetch, never ls-remote, never anything that writes.
import { stat } from 'node:fs/promises';
import { resolve, win32 } from 'node:path';
import { describePath, isNetworkOrLinked } from '../../shared/detector/paths';
import { gitGlobalCount } from '../../shared/detector/triggers';
import type { NormalCall } from '../../shared/detector/types';
import {
  gitCall,
  line,
  shownPath,
  shownWords,
  type BlastCtx,
  type BlastLine,
  type GitOut,
} from './blast-tools';
import { countOf, formatCount } from './format';

/** The words after a git subcommand, with their `wild` flags, and the folder git runs in. */
export interface GitWords {
  sub: string;
  rest: string[];
  wild: boolean[];
  cwd: string;
}

/** Global options that point git at another repository than the folder it runs in. */
const REPOSITORY_OPTIONS = /^--(?:git-dir|work-tree|namespace)(?:=|$)/;

/** Null when the call is not git, or names its repository with `--git-dir` or `--work-tree`. */
export function gitWords(call: NormalCall, cwd: string): GitWords | null {
  if (call.program !== 'git') return null;
  const i = gitGlobalCount(call.args);
  const sub = call.args[i];
  if (sub === undefined) return null;
  if (call.args.slice(0, i).some((a) => REPOSITORY_OPTIONS.test(a))) return null;
  return {
    sub: sub.toLowerCase(),
    rest: call.args.slice(i + 1),
    wild: call.wild.slice(i + 1).map((w) => w != null),
    cwd,
  };
}

/** Entries of `git status --porcelain=v1 -z` (renames carry a second path). */
function porcelain(stdout: string): { xy: string; path: string }[] {
  const out: { xy: string; path: string }[] = [];
  const parts = stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] ?? '';
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    out.push({ xy, path: entry.slice(3) });
    if (xy.startsWith('R') || xy.startsWith('C')) i++;
  }
  return out;
}

/** Files that exist on disk and are not committed as they are (modified, untracked, ignored). */
export function uncommittedOnDisk(stdout: string): number {
  return porcelain(stdout).filter(({ xy }) => xy[1] !== 'D' && xy !== 'D ').length;
}

function numstat(stdout: string): { files: number; lines: number } {
  let files = 0;
  let lines = 0;
  for (const row of stdout.split(/\r?\n/)) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(row);
    if (m === null) continue;
    files++;
    lines += (m[1] === '-' ? 0 : Number(m[1])) + (m[2] === '-' ? 0 : Number(m[2]));
  }
  return { files, lines };
}

function count(out: GitOut): number | null {
  if (!out.ok) return null;
  const n = Number(out.stdout.trim());
  return Number.isFinite(n) ? n : null;
}

const whyOf = (out: GitOut): string => (out.ok ? '' : out.why);

/** The first word that is not an option, or null; `wild` when it is computed. */
function firstPositional(g: GitWords): { word: string; wild: boolean } | null {
  for (let i = 0; i < g.rest.length; i++) {
    const word = g.rest[i] ?? '';
    if (word === '--') return null;
    if (!word.startsWith('-')) return { word, wild: g.wild[i] === true };
  }
  return null;
}

export async function resetHardLine(ctx: BlastCtx, g: GitWords): Promise<BlastLine> {
  const id = 'git-reset-hard';
  const parts: string[] = [];
  let unknown: string | null = null;
  const status = await gitCall(
    ctx,
    g.cwd,
    ['status', '--porcelain=v1', '-z', '--untracked-files=no'],
    'status',
  );
  const short = status.ok
    ? await gitCall(ctx, g.cwd, ['diff', '--shortstat', 'HEAD'], 'diff')
    : status;
  if (status.ok && short.ok) {
    const files = porcelain(status.stdout).length;
    const added = Number(/(\d+) insertion/.exec(short.stdout)?.[1] ?? 0);
    const removed = Number(/(\d+) deletion/.exec(short.stdout)?.[1] ?? 0);
    parts.push(
      files === 0
        ? 'There are no uncommitted changes to throw away.'
        : `Throws away uncommitted changes to ${countOf(files, 'file')} (${countOf(added, 'line')} added, ${formatCount(removed)} removed).`,
    );
  } else {
    unknown = whyOf(status.ok ? short : status);
    parts.push(`Orchtopus could not tell which uncommitted changes would be lost (${unknown}).`);
  }
  const target = firstPositional(g);
  if (target !== null && target.word.toUpperCase() !== 'HEAD') {
    if (target.wild) {
      unknown ??= 'the target is built while the command runs';
      parts.push(
        'Orchtopus could not tell how many commits drop off this branch (the target is built while the command runs).',
      );
    } else {
      const out = await gitCall(
        ctx,
        g.cwd,
        ['rev-list', '--count', `${target.word}..HEAD`, '--'],
        'rev-list',
      );
      const n = count(out);
      if (n === null) {
        unknown ??= whyOf(out);
        parts.push(
          `Orchtopus could not tell how many commits drop off this branch (${whyOf(out)}).`,
        );
      } else if (n === 0) parts.push('No commits drop off this branch.');
      else parts.push(`${countOf(n, 'commit')} ${n === 1 ? 'drops' : 'drop'} off this branch.`);
    }
  }
  return line(id, parts.join(' '), unknown);
}

/** Paths after `--`, or every positional when there is no `--`; null when one is computed. */
function pathspecs(g: GitWords, skipValueOf: readonly string[] = []): string[] | null {
  const dash = g.rest.indexOf('--');
  const out: string[] = [];
  for (let i = 0; i < g.rest.length; i++) {
    const word = g.rest[i] ?? '';
    if (dash !== -1 && i <= dash) continue;
    if (dash === -1 && word.startsWith('-')) {
      if (skipValueOf.includes(word)) i++;
      continue;
    }
    if (g.wild[i] === true) return null;
    out.push(word);
  }
  return out;
}

async function numstatLine(
  ctx: BlastCtx,
  g: GitWords,
  base: string | null,
  paths: string[] | null,
): Promise<BlastLine> {
  const id = 'git-discard-changes';
  if (paths === null) {
    const why = 'a path is built while the command runs';
    return line(id, `Orchtopus could not count the edits that would be lost (${why}).`, why);
  }
  const args = ['diff', '--numstat', ...(base === null ? [] : [base]), '--', ...paths];
  const out = await gitCall(ctx, g.cwd, args, 'diff');
  if (!out.ok) {
    return line(
      id,
      `Orchtopus could not count the edits that would be lost (${out.why}).`,
      out.why,
    );
  }
  const { files, lines } = numstat(out.stdout);
  if (files === 0) return line(id, 'There are no edits to discard.');
  return line(
    id,
    `Discards edits to ${countOf(files, 'file')} (${countOf(lines, 'line')} changed).`,
  );
}

export async function discardLine(ctx: BlastCtx, g: GitWords): Promise<BlastLine> {
  const id = 'git-discard-changes';
  const has = (...flags: string[]): boolean => g.rest.some((w) => flags.includes(w));
  switch (g.sub) {
    case 'checkout': {
      const dash = g.rest.indexOf('--');
      const before = dash === -1 ? [] : g.rest.slice(0, dash).filter((w) => !w.startsWith('-'));
      if (has('-f', '--force') && dash === -1) return numstatLine(ctx, g, 'HEAD', []);
      return numstatLine(ctx, g, before.length > 0 ? 'HEAD' : null, pathspecs(g));
    }
    case 'restore': {
      const head =
        has('-S', '--staged') || g.rest.some((w) => w === '-s' || w.startsWith('--source'));
      return numstatLine(ctx, g, head ? 'HEAD' : null, pathspecs(g, ['-s', '--source']));
    }
    case 'switch':
      return numstatLine(ctx, g, 'HEAD', []);
    case 'rm':
      return numstatLine(ctx, g, 'HEAD', pathspecs(g));
    case 'stash': {
      const action = firstPositional(g);
      if (action?.word === 'clear') {
        const out = await gitCall(ctx, g.cwd, ['stash', 'list'], 'stash-list');
        if (!out.ok)
          return line(id, `Orchtopus could not count the stashes (${out.why}).`, out.why);
        const n = out.stdout.split(/\r?\n/).filter((l) => l !== '').length;
        return line(
          id,
          n === 0
            ? 'There are no stashes to delete.'
            : `Deletes ${n === 1 ? '1 stash' : `${formatCount(n)} stashes`}.`,
        );
      }
      const ref = g.rest.filter((w) => !w.startsWith('-'))[1];
      const out = await gitCall(
        ctx,
        g.cwd,
        ['stash', 'show', '--numstat', ...(ref === undefined ? [] : [ref])],
        'stash-show',
      );
      if (!out.ok) return line(id, `Orchtopus could not read the stash (${out.why}).`, out.why);
      const { files, lines } = numstat(out.stdout);
      return line(
        id,
        `Drops a stash with edits to ${countOf(files, 'file')} (${countOf(lines, 'line')} changed).`,
      );
    }
    case 'worktree': {
      const words = g.rest.filter((w) => !w.startsWith('-'));
      const path = words[1];
      const index = path === undefined ? -1 : g.rest.indexOf(path);
      if (path === undefined || g.wild[index] === true) {
        const why = 'the worktree path is not known before the command runs';
        return line(id, `Orchtopus could not look at that worktree (${why}).`, why);
      }
      const facts = describePath(path, g.cwd, ctx.worktree, ctx.home);
      if (!facts.inside) ctx.outside = true;
      if (isNetworkOrLinked(facts.resolved)) {
        const why = 'the path is on a network share';
        return line(id, `Orchtopus could not look at that worktree (${why}).`, why);
      }
      const out = await gitCall(
        ctx,
        facts.resolved,
        ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
        'status',
      );
      if (!out.ok)
        return line(id, `Orchtopus could not look at that worktree (${out.why}).`, out.why);
      const n = porcelain(out.stdout).length;
      const where = shownPath(ctx, facts.resolved);
      return line(
        id,
        n === 0
          ? `${where} has no uncommitted changes.`
          : `${countOf(n, 'file')} in ${where} ${n === 1 ? 'has' : 'have'} uncommitted changes.`,
      );
    }
    default:
      return line(id, `Discards edits with git ${g.sub}.`);
  }
}

const MOVE_FLAGS = ['-M', '-m', '-C', '-c', '--move', '--copy'];

export async function branchDeleteLines(ctx: BlastCtx, g: GitWords): Promise<BlastLine[]> {
  const id = 'git-branch-delete';
  const names: { word: string; wild: boolean }[] = [];
  g.rest.forEach((word, i) => {
    if (!word.startsWith('-')) names.push({ word, wild: g.wild[i] === true });
  });
  const move = g.rest.some((w) => MOVE_FLAGS.includes(w));
  const targets = move ? names.slice(-1) : names;
  const out: BlastLine[] = [];
  for (const target of targets) {
    const name = shownWords([target.word]);
    if (target.wild) {
      const why = 'the branch name is built while the command runs';
      out.push(line(id, `Orchtopus could not tell which branch this changes (${why}).`, why));
      continue;
    }
    const ref = `refs/heads/${target.word}`;
    const exists = await gitCall(
      ctx,
      g.cwd,
      ['rev-parse', '--verify', '--quiet', '--end-of-options', ref],
      'rev-parse',
    );
    if (!exists.ok) {
      const missingRef =
        exists.kind === 'error' && exists.code === 1 && exists.stderr.trim() === '';
      if (!missingRef) {
        out.push(
          line(id, `Orchtopus could not look at branch ${name} (${exists.why}).`, exists.why),
        );
      } else if (!move) out.push(line(id, `Branch ${name} does not exist.`));
      continue;
    }
    const res = await gitCall(
      ctx,
      g.cwd,
      ['rev-list', '--count', ref, '--not', `--exclude=${target.word}`, '--branches', '--remotes'],
      'rev-list',
    );
    const n = count(res);
    if (n === null) {
      out.push(
        line(
          id,
          `Orchtopus could not count the commits on branch ${name} (${whyOf(res)}).`,
          whyOf(res),
        ),
      );
    } else if (n === 0) {
      out.push(
        line(id, `Every commit on branch ${name} is also on another branch or on a server copy.`),
      );
    } else {
      const that = n === 1 ? 'that is' : 'that are';
      out.push(
        line(
          id,
          `Branch ${name} has ${countOf(n, 'commit')} ${that} on no other branch and on no server copy.`,
        ),
      );
    }
  }
  return out;
}

const PUSH_VALUE_OPTIONS = ['-o', '--push-option', '--receive-pack', '--exec', '--repo'];
const PUSH_ALL = ['--all', '--mirror', '--tags', '--branches'];

function utcStamp(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

async function configGet(ctx: BlastCtx, cwd: string, key: string): Promise<string | null> {
  const out = await gitCall(ctx, cwd, ['config', '--get', key], 'config');
  return out.ok ? out.stdout.trim() : null;
}

async function fetchTime(ctx: BlastCtx, cwd: string): Promise<Date | null> {
  const out = await gitCall(ctx, cwd, ['rev-parse', '--git-common-dir'], 'rev-parse');
  if (!out.ok) return null;
  const common = resolve(cwd, out.stdout.trim());
  try {
    return (await stat(win32.join(common, 'FETCH_HEAD'))).mtime;
  } catch {
    return null;
  }
}

/** The remote and the (src, dst) branch pairs a push names, or why they cannot be read. */
async function pushTargets(
  ctx: BlastCtx,
  g: GitWords,
  deletes: boolean,
): Promise<{ remote: string; pairs: { src: string; dst: string }[] } | string> {
  if (g.rest.some((w) => PUSH_ALL.includes(w))) return 'the push names no single branch';
  if (deletes && g.rest.includes('--prune')) return 'a prune removes branches the server picks';
  const deleteFlag = g.rest.some((w) => w === '-d' || w === '--delete');
  const positional: string[] = [];
  for (let i = 0; i < g.rest.length; i++) {
    const word = g.rest[i] ?? '';
    if (word.startsWith('-')) {
      if (PUSH_VALUE_OPTIONS.includes(word)) i++;
      continue;
    }
    if (g.wild[i] === true) return 'a word is built while the command runs';
    positional.push(word);
  }
  const [first, ...refspecs] = positional;
  const pairs: { src: string; dst: string }[] = [];
  if (first === undefined || refspecs.length === 0) {
    if (deletes) return 'the push names no branch to delete';
    const head = await gitCall(
      ctx,
      g.cwd,
      ['symbolic-ref', '-q', '--short', 'HEAD'],
      'symbolic-ref',
    );
    if (!head.ok) return 'the current branch is not known';
    const branch = head.stdout.trim();
    const upstreamRemote = await configGet(ctx, g.cwd, `branch.${branch}.remote`);
    const merge = await configGet(ctx, g.cwd, `branch.${branch}.merge`);
    const remote = first ?? upstreamRemote ?? undefined;
    if (remote === undefined) return 'the push has no remote';
    const dst = remote === upstreamRemote && merge !== null ? merge : branch;
    if (branch.startsWith('-') || dst.startsWith('-')) return 'a branch name starts with -';
    return { remote, pairs: [{ src: branch, dst }] };
  }
  for (const spec of refspecs) {
    const plain = spec.replace(/^\+/, '');
    let src: string;
    let dst: string;
    if (deleteFlag) [src, dst] = ['', plain];
    else if (plain.includes(':')) [src = '', dst = ''] = plain.split(':', 2);
    else [src, dst] = [plain, plain];
    // A force push skips deletes and a delete push skips updates: each rule has its own line.
    if ((src === '') !== deletes) continue;
    if (dst.includes('*')) return 'a glob refspec';
    // A word git would read as an option is never passed on.
    if (src.startsWith('-') || dst.startsWith('-')) return 'a refspec starts with -';
    pairs.push({ src, dst });
  }
  return { remote: first, pairs };
}

/**
 * Force push and push delete (research section 7, one row): what the server branch holds that
 * would be lost, from this copy's last fetch. Never fetches; without a fetched copy it says so.
 */
export async function pushLines(
  ctx: BlastCtx,
  g: GitWords,
  rule: 'git-force-push' | 'git-push-delete',
): Promise<BlastLine[]> {
  const deletes = rule === 'git-push-delete';
  const what = deletes ? 'the delete' : 'the push';
  const targets = await pushTargets(ctx, g, deletes);
  if (typeof targets === 'string') {
    return [
      line(rule, `Orchtopus could not tell what ${what} would remove (${targets}).`, targets),
    ];
  }
  const { remote, pairs } = targets;
  const out: BlastLine[] = [];
  for (const { src, dst } of pairs) {
    const branch = dst.replace(/^refs\/heads\//, '');
    const shown = shownWords([`${remote}/${branch}`]);
    const ref = `refs/remotes/${remote}/${branch}`;
    const exists = await gitCall(
      ctx,
      g.cwd,
      ['rev-parse', '--verify', '--quiet', '--end-of-options', ref],
      'rev-parse',
    );
    const missingRemoteRef =
      !exists.ok && exists.kind === 'error' && exists.code === 1 && exists.stderr.trim() === '';
    if (!exists.ok && !missingRemoteRef) {
      out.push(line(rule, `Orchtopus could not look at ${shown} (${exists.why}).`, exists.why));
      continue;
    }
    const fetched = exists.ok ? await fetchTime(ctx, g.cwd) : null;
    if (fetched === null) {
      out.push(
        line(
          rule,
          `Orchtopus has no copy of ${shown} from a fetch, so it cannot tell what ${what} would remove.`,
          'no copy of the branch from a fetch',
        ),
      );
      continue;
    }
    const asOf = `as of the last fetch (${utcStamp(fetched)})`;
    const args = deletes
      ? ['rev-list', '--count', ref, '--not', '--branches', '--']
      : ['rev-list', '--count', '--end-of-options', `${src}..${ref}`, '--'];
    const res = await gitCall(ctx, g.cwd, args, 'rev-list');
    const n = count(res);
    if (n === null) {
      out.push(
        line(
          rule,
          `Orchtopus could not count what ${what} would remove from ${shown} (${whyOf(res)}).`,
          whyOf(res),
        ),
      );
    } else if (deletes) {
      const tail =
        n === 0
          ? 'every commit on it is also on a local branch'
          : `${formatCount(n)} of its commits ${n === 1 ? 'is' : 'are'} on no local branch`;
      out.push(line(rule, `Deletes ${shown} on the server; ${tail}, ${asOf}.`));
    } else {
      out.push(
        line(
          rule,
          `Removes ${n === 0 ? 'no commits' : countOf(n, 'commit')} from ${shown} on the server, ${asOf}.`,
        ),
      );
    }
  }
  return out;
}

/** Folders that hold migrations in common tools (research section 7). */
const MIGRATION_PATHSPECS = [
  'prisma/migrations',
  'db/migrate',
  'alembic/versions',
  ':(glob)**/migrations/**',
];

export async function migrateLine(ctx: BlastCtx, cwd: string): Promise<BlastLine> {
  const id = 'database-migrate';
  if (isNetworkOrLinked(win32.resolve(cwd))) {
    const why = 'the path is on a network share';
    return line(id, `Orchtopus could not list the migration files (${why}).`, why);
  }
  const head = await gitCall(
    ctx,
    cwd,
    ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'],
    'symbolic-ref',
  );
  if (!head.ok || head.stdout.trim() === '') {
    const why = head.ok ? 'the server copy has no default branch' : head.why;
    return line(id, `Orchtopus could not tell which branch this one started from (${why}).`, why);
  }
  const base = head.stdout.trim();
  if (base.startsWith('-')) {
    const why = 'the default branch name starts with -';
    return line(id, `Orchtopus could not list the migration files (${why}).`, why);
  }
  const out = await gitCall(
    ctx,
    cwd,
    ['diff', '--name-only', '-z', '--end-of-options', `${base}...`, '--', ...MIGRATION_PATHSPECS],
    'diff',
  );
  if (!out.ok)
    return line(id, `Orchtopus could not list the migration files (${out.why}).`, out.why);
  const statusOut = await gitCall(
    ctx,
    cwd,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...MIGRATION_PATHSPECS],
    'status',
  );
  if (!statusOut.ok) {
    return line(
      id,
      `Orchtopus could not list the migration files (${statusOut.why}).`,
      statusOut.why,
    );
  }
  const paths = new Set<string>(out.stdout.split('\0').filter((p) => p !== ''));
  for (const entry of porcelain(statusOut.stdout)) paths.add(entry.path);
  const n = paths.size;
  return line(
    id,
    `This branch adds or changes ${n === 0 ? 'no migration files' : countOf(n, 'migration file')} compared with ${shownWords([base])}.`,
  );
}
