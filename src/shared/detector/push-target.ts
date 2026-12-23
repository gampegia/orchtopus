// `push-protected-branch` (spec 3.2, a hard block): a `git push` whose target is the project's
// default branch or the session's PR target branch. Explicit refspecs are read from the words
// (`main`, `HEAD:main`, `+main`, `refs/heads/main`, `:main`, `--delete main`). An implicit
// target is resolved read-only from HEAD, the upstream and `push.default` in the repository the
// call runs in (`git -C "../acme web"` included, the reader sets that cwd). A target that cannot
// be resolved (`--all`, `--mirror`, a glob refspec outside `refs/tags/`, `push.default=matching`,
// a detached HEAD, a computed word, an unknown folder, a git failure) is `unreadable-command`.
// `--tags` alone pushes no branch. A `remote.<name>.push` set with `-c` is the implicit
// refspec. A `git checkout` or `git switch` earlier in the same command moves HEAD before the
// push runs: the branch it names counts too (round 1). M3 wave 1 (C1): every push also reads the
// repository's `push.pushOption`; a `merge_request.*` value there is a PR block (`-o` and `-c
// push.pushOption=` on the command line are read by the PR check itself, src/shared/pr-api.ts).
import { pushOptionKind } from '../pr-api';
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

/** The `key=value` pairs set with `-c` on the command line. */
function inlineConfig(globals: readonly string[]): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (let i = 0; i < globals.length; i++) {
    const a = globals[i] ?? '';
    const pair = a === '-c' ? (globals[++i] ?? '') : a.startsWith('-c') ? a.slice(2) : '';
    const eq = pair.indexOf('=');
    if (eq > 0) out.push({ key: pair.slice(0, eq).toLowerCase(), value: pair.slice(eq + 1) });
  }
  return out;
}

/** The `-c push.default=x` value given on the command line, if any. */
function inlinePushDefault(config: readonly { key: string; value: string }[]): string | null {
  let value: string | null = null;
  for (const c of config) if (c.key === 'push.default') value = c.value.toLowerCase();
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
  // git tries `refs/<dst>` first, so `heads/main` is `refs/heads/main`.
  if (dst.startsWith('heads/')) return { kind: 'branch', name: dst.slice(6) };
  return { kind: 'branch', name: dst };
}

/** What a `git push` call pushes to, from its words only. */
function planOf(call: NormalCall): PushPlan | null {
  const globalCount = gitGlobalCount(call.args);
  if ((call.args[globalCount] ?? '').toLowerCase() !== 'push' || call.wild[globalCount] != null) {
    return null;
  }
  const config = inlineConfig(call.args.slice(0, globalCount));
  const pushDefault = inlinePushDefault(config);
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
  let implicit = refspecs.length === 0 && !all && !tags;
  // `-c remote.origin.push=HEAD:main`: the configured refspec replaces the implicit target.
  for (const c of config) {
    if (!implicit || !/^remote\..+\.(push|mirror)$/.test(c.key)) continue;
    if (c.key.endsWith('.mirror')) {
      targets.push({ kind: 'unknown', why: 'a mirror remote set on the command line' });
    } else {
      const target = refspecTarget(c.value);
      if (target !== null) targets.push(target);
    }
    implicit = false;
  }
  return { targets, implicit, pushDefault };
}

/** What HEAD may be when a push runs: the branch on disk, a branch named earlier, or unknown. */
type Head = { kind: 'disk' } | { kind: 'branch'; name: string } | { kind: 'unknown'; why: string };

const CHECKOUT_NEW = new Set(['-b', '-B', '--orphan']);
const SWITCH_NEW = new Set(['-c', '-C', '--create', '--force-create', '--orphan']);

/**
 * The HEADs after a `git checkout` or `git switch` call, given the HEADs before it; null when
 * the call is not one or does not move HEAD (`git checkout -- file`, `git checkout main x`).
 */
function headsAfter(call: NormalCall, before: readonly Head[]): Head[] | null {
  const globalCount = gitGlobalCount(call.args);
  const sub = (call.args[globalCount] ?? '').toLowerCase();
  if (sub !== 'checkout' && sub !== 'switch') return null;
  const rest = sliceArgs(call, globalCount + 1);
  const created = sub === 'checkout' ? CHECKOUT_NEW : SWITCH_NEW;
  const positionals: string[] = [];
  for (let i = 0; i < rest.args.length; i++) {
    const a = rest.args[i] ?? '';
    if (rest.wild[i] != null) return [{ kind: 'unknown', why: `a computed word in git ${sub}` }];
    if (a === '--' || a.startsWith('--pathspec-from-file')) return null;
    if (created.has(a)) {
      const name = rest.args[i + 1];
      if (name === undefined || rest.wild[i + 1] != null) {
        return [{ kind: 'unknown', why: `a computed branch in git ${sub}` }];
      }
      return [{ kind: 'branch', name }];
    }
    if (a === '--detach' || (sub === 'switch' && a === '-d')) {
      return [{ kind: 'unknown', why: 'a detached HEAD' }];
    }
    if (a.startsWith('-') && a !== '-') continue;
    positionals.push(a);
  }
  const first = positionals[0];
  if (first === undefined) return null;
  if (first === '-' || first.startsWith('@{')) {
    return [{ kind: 'unknown', why: `git ${sub} to the previous branch` }];
  }
  // `--track origin/main` creates and checks out `main`.
  const track = rest.args.some((a) => a === '-t' || a.startsWith('--track'));
  const name = track ? first.replace(/^[^/]+\//, '') : first;
  if (sub === 'switch') return [{ kind: 'branch', name }];
  // `git checkout <tree-ish> <paths>` restores files; `git checkout x` may be a branch or a file.
  if (positionals.length > 1) return null;
  return [{ kind: 'branch', name }, ...before];
}

/** The names a branch is known by: `origin/main` → `origin/main`, `main`. */
function namesOf(upstream: string): string[] {
  const short = upstream.startsWith('refs/heads/') ? upstream.slice(11) : upstream;
  const slash = short.indexOf('/');
  return slash === -1 ? [short] : [short, short.slice(slash + 1)];
}

/** Resolves the implicit and `HEAD` targets; adds `unknown` when it cannot. */
async function resolve(
  call: NormalCall,
  plan: PushPlan,
  git: DetectorGit,
  heads: readonly Head[],
): Promise<Target[]> {
  const needsHead = plan.implicit || plan.targets.some((t) => t.kind === 'head');
  if (!needsHead) return plan.targets;
  const fixed = plan.targets.filter((t) => t.kind !== 'head');
  if (call.cwd.kind !== 'known') return [...fixed, { kind: 'unknown', why: 'location unknown' }];
  const out: Target[] = [...fixed];
  for (const head of heads) {
    if (head.kind === 'unknown') out.push(head);
    else out.push(...(await resolveHead(call.cwd.path, plan, git, head)));
  }
  return out;
}

/** The targets of one possible HEAD. */
async function resolveHead(
  cwd: string,
  plan: PushPlan,
  git: DetectorGit,
  given: Exclude<Head, { kind: 'unknown' }>,
): Promise<Target[]> {
  const fixed: Target[] = [];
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
  const head = given.kind === 'branch' ? given : await git.currentBranch(cwd);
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

/** A path that is a repository config file (`.git/config`, `.git\\config`). */
const GIT_CONFIG_FILE = /(^|[\\/])\.git[\\/]+config$/i;

/** True for an argument that names a repository config file, also as `--file=...` or `of=...`. */
function namesGitConfig(arg: string): boolean {
  return GIT_CONFIG_FILE.test(arg.replace(/^(-*[a-z][\w-]*=|-f)/i, ''));
}

/** Programs that only read the files they name; any other program may write them. */
const FILE_READERS = new Set(
  (
    'cat bat less more head tail grep egrep fgrep rg wc ls stat file diff cmp nl cut ' +
    'sha256sum md5sum test [ echo printf dir type findstr get-content gc select-string sls ' +
    'get-item gi get-childitem gci test-path resolve-path write-output write-host'
  ).split(' '),
);
/** `git config` options and sub-commands that only read. */
const GIT_CONFIG_READ = /^(--get(-all|-regexp|-urlmatch)?|--list|-l)$/i;

/** `git config` that sets `include.path` or `includeIf.*`, or writes a repository config file. */
function gitWritesConfig(call: NormalCall): boolean {
  const at = call.args.findIndex((a) => a.toLowerCase() === 'config');
  if (at === -1) return false;
  const words = call.args.slice(at + 1);
  if (/^(get|list)$/i.test(words[0] ?? '') || words.some((a) => GIT_CONFIG_READ.test(a))) {
    return false;
  }
  return words.some((a) => /^include(if\.|\.path)/i.test(a) || namesGitConfig(a));
}

/** True when the call writes the repository config, or points it at another file. */
function writesGitConfig(call: NormalCall): boolean {
  if (call.redirects.some((r) => r.op.includes('>') && GIT_CONFIG_FILE.test(r.target))) {
    return true;
  }
  if (call.program === 'git') return gitWritesConfig(call);
  if (FILE_READERS.has(call.program)) return false;
  const named = call.args.some(namesGitConfig);
  // `sed` writes only with `-i`.
  if (call.program === 'sed')
    return named && call.args.some((a) => /^(-[a-z]*i|--in-place)/i.test(a));
  return named;
}

/**
 * True when a call before the push writes the repository config: the stored push options the
 * check reads are then not the ones the push uses (security N1). A read, or a write after the
 * push, does not count (fix round 2, code N2); a write in a loop or another flow whose order the
 * reader does not tell counts. The order is `seq`, not the index: a resolved alias is appended to
 * `calls` but keeps the place where it runs.
 */
function configWrittenBefore(calls: readonly NormalCall[], push: number): boolean {
  const pushSeq = calls[push]?.seq ?? null;
  return calls.some(
    (c, i) => i !== push && writesGitConfig(c) && (pushSeq === null || (c.seq ?? 0) <= pushSeq),
  );
}

/** `git --git-dir=... push` or `--work-tree`: the push uses a repository the read does not. */
function usesOtherRepository(call: NormalCall): boolean {
  for (let i = 0; i < call.args.length; i++) {
    const arg = call.args[i] ?? '';
    if (!arg.startsWith('-')) return false;
    if (/^--(git-dir|work-tree)(=|$)/i.test(arg)) return true;
    if (['-C', '-c', '--namespace', '--config-env', '--super-prefix'].includes(arg)) i++;
  }
  return false;
}

/**
 * M3 wave 1 (C1): the repository's stored `push.pushOption` applies to every push, so one
 * `merge_request.*` value there makes a plain push create a merge request. One read per folder.
 */
async function storedPushOptionFindings(
  call: NormalCall,
  ctx: PushContext,
  cache: Map<string, Promise<string[] | 'unreadable'>>,
  clauses: readonly { rule: RuleDef; index: number }[],
  configRewritten: boolean,
): Promise<Finding[]> {
  // Fix round 1 (security N1): the config the read would see is not the one the push uses.
  if (configRewritten) {
    return unreadableFinding(ctx.rules, 'the command changes the git config before the push', call);
  }
  if (usesOtherRepository(call)) {
    return unreadableFinding(ctx.rules, 'the push names another repository', call);
  }
  if (call.cwd.kind !== 'known') {
    return unreadableFinding(ctx.rules, 'the push options are unknown: location unknown', call);
  }
  const cwd = call.cwd.path;
  let pending = cache.get(cwd.toLowerCase());
  if (pending === undefined) {
    pending = ctx.git.pushOptions(cwd).catch(() => 'unreadable' as const);
    cache.set(cwd.toLowerCase(), pending);
  }
  const options = await pending;
  if (options === 'unreadable') {
    return unreadableFinding(ctx.rules, 'git could not read push.pushOption', call);
  }
  const kind = options.map(pushOptionKind).find((k) => k !== null);
  if (kind === undefined) return [];
  return clauses.map(({ rule, index }) => ({
    ruleId: rule.id,
    clauseIndex: index,
    why: `the stored push option ${kind} creates or merges a merge request`,
    call,
  }));
}

/**
 * `push-protected-branch` and unresolvable-target findings for every `git push` call, and the
 * `pr-command` finding of a stored `merge_request.*` push option.
 */
export async function pushFindings(
  calls: readonly NormalCall[],
  ctx: PushContext,
): Promise<Finding[]> {
  const clauses = specialClauses(ctx.rules, 'protected-branch');
  const prClauses = specialClauses(ctx.rules, 'pr-command');
  if (clauses.length === 0 && prClauses.length === 0) return [];
  const protectedNames = new Set(ctx.protectedBranches.map((b) => b.toLowerCase()));
  const out: Finding[] = [];
  const pushOptions = new Map<string, Promise<string[] | 'unreadable'>>();
  // HEAD per folder, as checkouts earlier in the command leave it.
  const heads = new Map<string, Head[]>();
  for (const [i, call] of calls.entries()) {
    if (call.program !== 'git') continue;
    const key = call.cwd.kind === 'known' ? call.cwd.path.toLowerCase() : '?';
    const before = heads.get(key) ?? [{ kind: 'disk' }];
    const after = headsAfter(call, before);
    if (after !== null) {
      heads.set(key, after);
      continue;
    }
    const plan = planOf(call);
    if (plan === null) continue;
    if (prClauses.length > 0) {
      out.push(
        ...(await storedPushOptionFindings(
          call,
          ctx,
          pushOptions,
          prClauses,
          configWrittenBefore(calls, i),
        )),
      );
    }
    if (clauses.length === 0) continue;
    for (const target of await resolve(call, plan, ctx.git, before)) {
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
