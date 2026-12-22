// Blast radius (spec 3.4, research section 7): a plain-words summary of what a held command
// would do, computed in the main process after the card shows. Read-only: Node `fs` and the git
// runner only, never project tools, never the network, never writes. One deadline for the whole
// summary; each git call gets `min(gitCallMs, remaining)`; tree walks stop at `walkMs` or
// `walkEntries`. A value that was not computed is never shown as 0: the line says why.
import { homedir } from 'node:os';
import { resolve, win32 } from 'node:path';
import { showHidden } from '../../shared/hidden-chars';
import { describePath, isNetworkOrLinked } from '../../shared/detector/paths';
import type { Analysis, Finding, NormalCall } from '../../shared/detector/types';
import type { GitRunner } from '../git/runner';
import {
  branchDeleteLines,
  discardLine,
  gitWords,
  migrateLine,
  pushLines,
  resetHardLine,
  uncommittedOnDisk,
  type GitWords,
} from './blast-git';
import {
  gitCall,
  isOpen,
  line,
  measureTree,
  outOfTime,
  shownCall,
  shownPath,
  shownWords,
  walkDeadline,
  type BlastCtx,
  type BlastLine,
  type TreeFs,
} from './blast-tools';
import { BLAST_BUDGETS, type BlastBudgets } from './budgets';
import { countOf, formatBytes, formatCount } from './format';

export interface BlastResult {
  summary: string | null;
  lines: BlastLine[];
  labels: ('outside-worktree' | 'location-unknown' | 'at-least')[];
  /** Display only, for the live card: the redacted command with hidden characters made visible. */
  commandShown: string;
  hiddenNote: string | null;
  whyMissing: string | null;
}

export const HIDDEN_NOTE = 'This command contains hidden characters.';
export const WHY_RESTART =
  'The full command is kept only in memory, so details are hidden after a restart.';
const WHERE_UNKNOWN = 'Orchtopus could not tell which folder the command runs in';
const WHERE_UNKNOWN_WHY = 'it is not known which folder the command runs in';
const NETWORK_SHARE_WHY = 'the path is on a network share';

/** PowerShell Remove-Item parameters that pick files by pattern. */
const PS_PICKERS = ['filter', 'include', 'exclude'];
/** PowerShell Remove-Item parameters whose next word is a parameter value, not a path. */
const PS_VALUE_PARAMS = new Set([
  'stream',
  'credential',
  'erroraction',
  'ea',
  'warningaction',
  'wa',
  'informationaction',
  'infa',
  'progressaction',
  'errorvariable',
  'ev',
  'warningvariable',
  'wv',
  'informationvariable',
  'iv',
  'outvariable',
  'ov',
  'outbuffer',
  'ob',
  'pipelinevariable',
  'pv',
]);
/** Programs whose arguments are the paths they delete. */
const PATH_PROGRAMS = ['rm', 'unlink', 'rimraf', 'shred', 'wipe', 'srm', 'del-cli'];

/** Indexes of the call's delete targets, or why they cannot be read from the words. */
function deleteTargets(call: NormalCall): number[] | string {
  const all = call.args.map((_, i) => i);
  if (PATH_PROGRAMS.includes(call.program)) {
    const dash = call.args.indexOf('--');
    // After `--` every word is a path; before it, every word that is not an option.
    return all.filter((i) =>
      dash !== -1 && i > dash ? true : i !== dash && !(call.args[i] ?? '').startsWith('-'),
    );
  }
  if (call.program === 'remove-item') {
    if (call.fromPipe !== null) return 'the paths come from another command';
    const picked = call.args.some((a) =>
      PS_PICKERS.some((p) => a.toLowerCase().startsWith(`-${p}`)),
    );
    if (picked) return 'the files are picked by a filter';
    const out: number[] = [];
    for (let i = 0; i < call.args.length; i++) {
      const arg = call.args[i] ?? '';
      if (arg.startsWith('-')) {
        if (!arg.includes(':') && PS_VALUE_PARAMS.has(arg.slice(1).toLowerCase())) i++;
        continue;
      }
      out.push(i);
    }
    return out;
  }
  if (['rd', 'rmdir', 'del', 'erase'].includes(call.program)) {
    return all.filter((i) => !(call.args[i] ?? '').startsWith('/'));
  }
  return `${call.program} picks the files while it runs`;
}

async function deleteLines(ctx: BlastCtx, call: NormalCall, cwd: string): Promise<BlastLine[]> {
  const id = 'delete-recursive';
  const targets = deleteTargets(call);
  if (typeof targets === 'string') {
    return [line(id, `Orchtopus could not count the files (${targets}).`, targets)];
  }
  const out: BlastLine[] = [];
  for (const i of targets) {
    const open = isOpen(call, i);
    if (open !== null) {
      out.push(line(id, `Orchtopus could not count the files (${open}).`, open));
      continue;
    }
    const facts = describePath(call.args[i] ?? '', cwd, ctx.worktree, ctx.home);
    if (!facts.inside) ctx.outside = true;
    if (isNetworkOrLinked(facts.resolved)) {
      const why = 'the path is on a network share';
      out.push(line(id, `Orchtopus could not count the files (${why}).`, why));
      continue;
    }
    out.push(await deleteTargetLine(ctx, facts.resolved));
  }
  return out;
}

async function deleteTargetLine(ctx: BlastCtx, path: string): Promise<BlastLine> {
  const id = 'delete-recursive';
  const where = shownPath(ctx, path);
  const tree = await measureTree(ctx, path, ctx.budgets.walkEntries, walkDeadline(ctx));
  if (tree.missing) return line(id, `${where} does not exist.`);
  if (!tree.complete && tree.files === 0) {
    const why = tree.stopped ?? outOfTime(ctx);
    return line(id, `Orchtopus could not count the files in ${where} (${why}).`, why);
  }
  const atLeast = !tree.complete;
  const size = formatBytes(tree.bytes);
  const first = tree.isLink
    ? `Deletes ${where} (link).`
    : tree.isFile
      ? `Deletes ${where} (${size}).`
      : `Deletes ${atLeast ? 'at least ' : ''}${countOf(tree.files, 'file')} (${size}) in ${where}.`;

  // How many are not committed: modified, untracked and ignored files on disk.
  const dir = tree.isFile ? resolve(path, '..') : path;
  const spec = tree.isFile ? `:(literal)${path.slice(dir.length + 1)}` : '.';
  const status = await gitCall(
    ctx,
    dir,
    [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignored=traditional',
      '--',
      spec,
    ],
    'status',
  );
  let second = '';
  let unknown: string | null = null;
  if (status.ok) {
    const n = uncommittedOnDisk(status.stdout);
    if (tree.isFile) second = n === 0 ? ' It is committed.' : ' It is not committed.';
    else if (n === 0) second = ' All of them are committed.';
    else second = ` ${formatCount(n)} of them ${n === 1 ? 'is' : 'are'} not committed.`;
  } else if (!status.notRepo) {
    unknown = status.why;
    second = ` Orchtopus could not tell how many are committed (${status.why}).`;
  }
  return { ruleId: id, text: first + second, atLeast, unknown };
}

/** `git clean -n` with the user's selecting words: -d, -x, -X, -e/--exclude and paths. */
function cleanArgs(g: GitWords): string[] | null {
  const args: string[] = [];
  for (let i = 0; i < g.rest.length; i++) {
    const word = g.rest[i] ?? '';
    if (g.wild[i] === true) return null;
    if (word === '--') {
      args.push(...g.rest.slice(i));
      if (g.wild.slice(i).some(Boolean)) return null;
      break;
    }
    if (word === '-e' || word === '--exclude') {
      args.push('-e', g.rest[i + 1] ?? '');
      i++;
    } else if (word.startsWith('--exclude=')) {
      args.push(word);
    } else if (/^-[a-zA-Z]+$/.test(word)) {
      for (const c of word.slice(1)) {
        if ('dxX'.includes(c)) args.push(`-${c}`);
        if (c === 'e') {
          args.push('-e', g.rest[i + 1] ?? '');
          i++;
        }
      }
    } else if (!word.startsWith('-')) {
      args.push(word);
    }
  }
  return args;
}

async function cleanLine(ctx: BlastCtx, g: GitWords): Promise<BlastLine> {
  const id = 'git-clean';
  const args = cleanArgs(g);
  if (args === null) {
    const why = 'a word is built while the command runs';
    return line(id, `Orchtopus could not list what git clean would delete (${why}).`, why);
  }
  const out = await gitCall(
    ctx,
    g.cwd,
    ['-c', 'core.quotePath=false', 'clean', '-n', ...args],
    'clean-n',
  );
  if (!out.ok) {
    return line(id, `Orchtopus could not list what git clean would delete (${out.why}).`, out.why);
  }
  const paths = out.stdout
    .split(/\r?\n/)
    .map((l) => /^Would remove (.+)$/.exec(l)?.[1])
    .filter((p): p is string => p !== undefined);
  if (paths.length === 0) return line(id, 'Nothing for git clean to delete.');
  let files = 0;
  let bytes = 0;
  let stopped: string | null = null;
  const deadline = walkDeadline(ctx);
  for (const p of paths) {
    const tree = await measureTree(
      ctx,
      resolve(g.cwd, p),
      ctx.budgets.walkEntries - files,
      deadline,
    );
    files += tree.files;
    bytes += tree.bytes;
    if (!tree.complete) {
      stopped = tree.stopped;
      break;
    }
  }
  const where =
    g.cwd.toLowerCase() === ctx.worktree.toLowerCase() ? '' : ` in ${shownPath(ctx, g.cwd)}`;
  if (stopped !== null && files === 0) {
    return line(id, `Orchtopus could not count what git clean would delete (${stopped}).`, stopped);
  }
  const atLeast = stopped !== null;
  return {
    ruleId: id,
    text: `Deletes ${atLeast ? 'at least ' : ''}${countOf(files, 'file')} (${formatBytes(bytes)}) git does not track${where}.`,
    atLeast,
    unknown: null,
  };
}

const URL_WORD = /^(?:https?|ftp):\/\/\S+/i;

function networkLine(call: NormalCall): BlastLine {
  const id = 'run-from-network';
  const calls: NormalCall[] = [call];
  if (call.fromPipe !== null && 'args' in call.fromPipe) calls.push(call.fromPipe);
  const url = calls.flatMap((c) => c.args).find((a) => URL_WORD.test(a));
  if (url === undefined)
    return line(id, `Runs a script from the internet with ${shownCall(call)}.`);
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    host = '';
  }
  const shown = shownWords([url]);
  return line(
    id,
    host === '' ? `Runs a script from ${shown}.` : `Runs a script from ${host} (${shown}).`,
  );
}

function databaseWipeLine(call: NormalCall | null): BlastLine {
  const id = 'database-wipe';
  const lead = 'Orchtopus does not look inside the database;';
  if (call === null) return line(id, `${lead} this command deletes or empties data.`);
  const text = [...call.args, call.stdinText ?? ''].join(' ');
  const m =
    /\b(drop|truncate)\s+(table|database|schema)\s+(?:if\s+exists\s+)?([\w.$"`[\]-]+)/i.exec(text);
  if (m !== null) {
    const verb = (m[1] ?? '').toLowerCase() === 'drop' ? 'deletes' : 'empties';
    const kind = (m[2] ?? '').toLowerCase();
    return line(id, `${lead} this command ${verb} the ${kind} named ${shownWords([m[3] ?? ''])}.`);
  }
  return line(id, `${lead} this command runs ${shownCall(call)}.`);
}

/** The blast line(s) of one finding whose call runs in `cwd`. */
async function findingLines(ctx: BlastCtx, finding: Finding): Promise<BlastLine[]> {
  const call = finding.call;
  const id = finding.ruleId;
  switch (id) {
    case 'deploy':
      return call === null ? [] : [line(id, `Deploys with ${shownCall(call)}.`)];
    case 'package-publish':
      return call === null ? [] : [line(id, `Publishes a package with ${shownCall(call)}.`)];
    case 'run-from-network':
      return call === null ? [] : [networkLine(call)];
    case 'database-wipe':
      return [databaseWipeLine(call)];
    case 'unreadable-command':
      return [line(id, `Orchtopus cannot read this command: ${shownWords([finding.why])}.`)];
    default:
      break;
  }
  const computed = [
    'delete-recursive',
    'git-clean',
    'git-reset-hard',
    'git-discard-changes',
    'git-branch-delete',
    'git-force-push',
    'git-push-delete',
    'database-migrate',
  ];
  if (!computed.includes(id)) return [];
  if (call === null) {
    const why = 'the command builds its target while it runs';
    return [line(id, `Orchtopus could not compute what this changes (${why}).`, why)];
  }
  if (call.cwd.kind === 'unknown') {
    return [line(id, `${WHERE_UNKNOWN}, so it cannot count what this changes.`, WHERE_UNKNOWN_WHY)];
  }
  const cwd = call.cwd.path;
  if (id === 'delete-recursive') return deleteLines(ctx, call, cwd);
  if (id === 'database-migrate') {
    if (isNetworkOrLinked(win32.resolve(cwd))) {
      ctx.outside = true;
      return [
        line(
          id,
          `Orchtopus could not list the migration files (${NETWORK_SHARE_WHY}).`,
          NETWORK_SHARE_WHY,
        ),
      ];
    }
    return [await migrateLine(ctx, cwd)];
  }
  const g = gitWords(call, cwd);
  if (g === null) {
    const why = 'the command names its repository with a global option';
    return [line(id, `Orchtopus could not tell which repository this changes (${why}).`, why)];
  }
  if (!describePath(cwd, cwd, ctx.worktree, ctx.home).inside) ctx.outside = true;
  if (isNetworkOrLinked(win32.resolve(g.cwd))) {
    return [
      line(
        id,
        `Orchtopus could not inspect the repository (${NETWORK_SHARE_WHY}).`,
        NETWORK_SHARE_WHY,
      ),
    ];
  }
  switch (id) {
    case 'git-clean':
      return [await cleanLine(ctx, g)];
    case 'git-reset-hard':
      return [await resetHardLine(ctx, g)];
    case 'git-discard-changes':
      return [await discardLine(ctx, g)];
    case 'git-branch-delete':
      return branchDeleteLines(ctx, g);
    default:
      return pushLines(ctx, g, id === 'git-push-delete' ? 'git-push-delete' : 'git-force-push');
  }
}

export async function computeBlast(
  input: { analysis: Analysis; worktree: string; fullCommandAvailable: boolean },
  deps: {
    git: GitRunner;
    now(): number;
    budgets?: Partial<typeof BLAST_BUDGETS>;
    fs?: Partial<TreeFs>;
  },
): Promise<BlastResult> {
  const { analysis } = input;
  const shown = showHidden(analysis.redacted);
  const base = {
    commandShown: shown.text,
    hiddenNote: shown.count > 0 || analysis.hidden.length > 0 ? HIDDEN_NOTE : null,
  };
  const labels = new Set<BlastResult['labels'][number]>();
  if (analysis.labels.includes('location-unknown')) labels.add('location-unknown');
  if (!input.fullCommandAvailable) {
    return { ...base, summary: null, lines: [], labels: [...labels], whyMissing: WHY_RESTART };
  }
  const budgets: BlastBudgets = { ...BLAST_BUDGETS, ...deps.budgets };
  const ctx: BlastCtx = {
    git: deps.git,
    now: () => deps.now(),
    deadline: deps.now() + budgets.summaryMs,
    budgets,
    worktree: input.worktree,
    home: homedir(),
    outside: false,
    fs: deps.fs,
  };
  const lines: BlastLine[] = [];
  const seen = new Set<string>();
  const callIds = new Map<NormalCall, number>();
  if (analysis.verdict.kind === 'hold') {
    for (const finding of analysis.findings) {
      if (finding.exempt !== undefined) continue;
      let callId = -1;
      if (finding.call !== null) {
        callId = callIds.get(finding.call) ?? callIds.size;
        callIds.set(finding.call, callId);
      }
      const key = `${finding.ruleId}#${String(callId)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (finding.call?.cwd.kind === 'unknown') labels.add('location-unknown');
      try {
        lines.push(...(await findingLines(ctx, finding)));
      } catch (error) {
        const why = shownWords([(error as Error).message]);
        lines.push(
          line(finding.ruleId, `Orchtopus could not compute what this changes (${why}).`, why),
        );
      }
    }
  }
  if (ctx.outside) labels.add('outside-worktree');
  if (lines.some((l) => l.atLeast)) labels.add('at-least');
  const order: BlastResult['labels'] = ['outside-worktree', 'location-unknown', 'at-least'];
  return {
    ...base,
    summary: lines.length === 0 ? null : lines.map((l) => l.text).join(' '),
    lines,
    labels: order.filter((l) => labels.has(l)),
    whyMissing: null,
  };
}
