// `push-protected-branch` (spec 3.2, a hard block): a `git push` whose target is the project's
// default branch or the session's PR target branch. Explicit refspecs are read from the words
// (`main`, `HEAD:main`, `+main`, `refs/heads/main`, `:main`, `--delete main`). An implicit
// target is resolved read-only from HEAD, the upstream and `push.default` in the repository the
// call runs in (`git -C "../acme web"` included, the reader sets that cwd). A target that cannot
// be resolved (`--all`, `--mirror`, a glob refspec outside `refs/tags/`, `push.default=matching`,
// a detached HEAD, a computed word, an unknown folder, a git failure) is `unreadable-command`.
// `--tags` alone pushes no branch.
import { unreadableFinding, specialClauses } from './engine';
import { gitGlobalCount, sliceArgs } from './triggers';
import type { DetectorGit, Finding, NormalCall, RuleDef } from './types';

/** `git push` options that take the next word as their value. */
const VALUE_OPTIONS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);
/** Options that push every branch: the targets are not known from the words. */
const ALL_BRANCHES = new Set(['--all', '--mirror', '--branches']);
/** `--tags` without a refspec pushes tags only, no branch (`--follow-tags` pushes HEAD too). */
const TAGS_ONLY = '--tags';

type Target =
  { kind: 'branch'; name: string } | { kind: 'head' } | { kind: 'unknown'; why: string };

interface PushPlan {
  targets: Target[];
  implicit: boolean;
  pushDefault: string | null;
}

/** The `-c push.default=x` value given on the command line, if any. */
function inlinePushDefault(globals: readonly string[]): string | null {
  let value: string | null = null;
  for (let i = 0; i < globals.length; i++) {
    const a = globals[i] ?? '';
    const pair = a === '-c' ? (globals[++i] ?? '') : a.startsWith('-c') ? a.slice(2) : '';
    const m = /^push\.default=(.*)$/i.exec(pair);
    if (m !== null) value = (m[1] ?? '').toLowerCase();
  }
  return value;
}

/** The branch a refspec writes to on the remote. */
function refspecTarget(spec: string): Target | null {
  const raw = spec.startsWith('+') ? spec.slice(1) : spec;
  const colon = raw.indexOf(':');
  // `main` pushes to `main`, `src:dst` to `dst`, `:dst` deletes `dst`.
  const dst = colon === -1 ? raw : raw.slice(colon + 1);
  if (dst === '') return { kind: 'unknown', why: 'a refspec without a target' };
  if (dst === 'HEAD' || dst === '@') return { kind: 'head' };
  // A glob onto tags writes no branch; any other glob may write the protected branch.
  if (dst.includes('*')) {
    return dst.startsWith('refs/tags/') ? null : { kind: 'unknown', why: 'a glob refspec' };
  }
  if (dst.startsWith('refs/')) {
    return dst.startsWith('refs/heads/') ? { kind: 'branch', name: dst.slice(11) } : null;
  }
  return { kind: 'branch', name: dst };
}

/** What a `git push` call pushes to, from its words only. */
function planOf(call: NormalCall): PushPlan | null {
  const globalCount = gitGlobalCount(call.args);
  if ((call.args[globalCount] ?? '').toLowerCase() !== 'push' || call.wild[globalCount] != null) {
    return null;
  }
  const pushDefault = inlinePushDefault(call.args.slice(0, globalCount));
  const push = sliceArgs(call, globalCount + 1);
  const targets: Target[] = [];
  const words: string[] = [];
  let all = false;
  let tags = false;
  for (let i = 0; i < push.args.length; i++) {
    const a = push.args[i] ?? '';
    if (push.wild[i] != null) {
      targets.push({ kind: 'unknown', why: 'a computed word in git push' });
      continue;
    }
    if (a === '--') {
      words.push(...push.args.slice(i + 1));
      break;
    }
    if (a.startsWith('-') && a !== '-') {
      const name = a.split('=')[0] ?? a;
      if (ALL_BRANCHES.has(name)) all = true;
      if (name === TAGS_ONLY) tags = true;
      if (VALUE_OPTIONS.has(a)) i++;
      continue;
    }
    words.push(a);
  }
  if (all) targets.push({ kind: 'unknown', why: 'pushes every branch' });
  const refspecs = words.slice(1);
  for (const spec of refspecs) {
    const target = refspecTarget(spec);
    if (target !== null) targets.push(target);
  }
  return { targets, implicit: refspecs.length === 0 && !all && !tags, pushDefault };
}

/** The names a branch is known by: `origin/main` → `origin/main`, `main`. */
function namesOf(upstream: string): string[] {
  const short = upstream.startsWith('refs/heads/') ? upstream.slice(11) : upstream;
  const slash = short.indexOf('/');
  return slash === -1 ? [short] : [short, short.slice(slash + 1)];
}

/** Resolves the implicit and `HEAD` targets; adds `unknown` when it cannot. */
async function resolve(call: NormalCall, plan: PushPlan, git: DetectorGit): Promise<Target[]> {
  const needsHead = plan.implicit || plan.targets.some((t) => t.kind === 'head');
  if (!needsHead) return plan.targets;
  const fixed = plan.targets.filter((t) => t.kind !== 'head');
  if (call.cwd.kind !== 'known') return [...fixed, { kind: 'unknown', why: 'location unknown' }];
  const cwd = call.cwd.path;
  if (plan.implicit) {
    let mode = plan.pushDefault;
    if (mode === null) {
      const raw = await git.pushDefault(cwd);
      if (raw === null)
        return [...fixed, { kind: 'unknown', why: 'git could not read push.default' }];
      mode = raw.toLowerCase();
    }
    if (mode === 'nothing') return fixed;
    if (mode === 'matching') return [...fixed, { kind: 'unknown', why: 'push.default=matching' }];
  }
  const head = await git.currentBranch(cwd);
  if (head === null) return [...fixed, { kind: 'unknown', why: 'git could not tell the branch' }];
  if (head.kind === 'detached') return [...fixed, { kind: 'unknown', why: 'a detached HEAD' }];
  const out: Target[] = [...fixed, { kind: 'branch', name: head.name }];
  if (plan.implicit) {
    const upstream = await git.upstreamBranch(cwd, head.name);
    if (upstream === null) {
      return [...fixed, { kind: 'unknown', why: 'git could not read the upstream branch' }];
    }
    if (upstream !== '') {
      for (const name of namesOf(upstream)) out.push({ kind: 'branch', name });
    }
  }
  return out;
}

export interface PushContext {
  git: DetectorGit;
  protectedBranches: readonly string[];
  rules: readonly RuleDef[];
}

/** `push-protected-branch` and unresolvable-target findings for every `git push` call. */
export async function pushFindings(
  calls: readonly NormalCall[],
  ctx: PushContext,
): Promise<Finding[]> {
  const clauses = specialClauses(ctx.rules, 'protected-branch');
  if (clauses.length === 0) return [];
  const protectedNames = new Set(ctx.protectedBranches.map((b) => b.toLowerCase()));
  const out: Finding[] = [];
  for (const call of calls) {
    if (call.program !== 'git') continue;
    const plan = planOf(call);
    if (plan === null) continue;
    for (const target of await resolve(call, plan, ctx.git)) {
      if (target.kind === 'unknown') {
        out.push(
          ...unreadableFinding(ctx.rules, `the push target is unknown: ${target.why}`, call),
        );
      } else if (target.kind === 'branch' && protectedNames.has(target.name.toLowerCase())) {
        for (const { rule, index } of clauses) {
          out.push({
            ruleId: rule.id,
            clauseIndex: index,
            why: `pushes to the protected branch ${target.name}`,
            call,
          });
        }
      }
    }
  }
  return out;
}
