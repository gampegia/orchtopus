// `analyze` (spec 3.1): one tool call in, one verdict out, for the app, the hook helper and the
// guard alike. Order: read, expand package scripts and git aliases, match, regenerable
// exemption (delete-recursive findings only), protected-branch check, verdict. A hard block
// wins over a hold. Only the hash and the redacted text of the command leave this module in
// text form; `Finding.call` stays in memory.
import type { Classify, ClassifyInput } from '../cases';
import { sha256Hex } from '../hash';
import { matchesPrTool, parseErrorPrKind, setsFetcherConfig } from '../pr-block';
import { redact } from '../redact';
import { applyExemption } from './exempt';
import {
  matchCall,
  matchText,
  readerFindings,
  specialClauses,
  unreadableFinding,
  type EngineContext,
} from './engine';
import {
  ghAliasDefinition,
  gitAliasDefinition,
  gitSubcommand,
  MAX_ALIAS_DEPTH,
  mayBeAlias,
  resolveAlias,
  resolveGhAlias,
  type InlineAlias,
} from './git-alias';
import { guardNetwork } from './network-guard';
import { readScripts, scriptCallOf, scriptNameFindings } from './package-scripts';
import { aliasCandidate } from './provider-aliases';
import { pushFindings } from './push-target';
import { readCommand, type UnreadableReason } from './read';
import { selfConfigEditWhy, type ProtectedPaths } from './self-config';
import type { Analysis, DetectorDeps, Finding, NormalCall, ReaderDeps } from './types';

const SHELL_TOOLS: Readonly<Record<string, 'bash' | 'pwsh'>> = { Bash: 'bash', PowerShell: 'pwsh' };
const EDIT_TOOLS: Readonly<Record<string, string>> = {
  Edit: 'file_path',
  Write: 'file_path',
  MultiEdit: 'file_path',
  NotebookEdit: 'notebook_path',
};
/** A bound on the calls one command may expand to through scripts and aliases. */
const MAX_CALLS = 500;

function field(input: unknown, name: string): unknown {
  return typeof input === 'object' && input !== null
    ? (input as Record<string, unknown>)[name]
    : undefined;
}

function pathsOf(input: ClassifyInput, deps: DetectorDeps): ProtectedPaths {
  return {
    worktree: input.worktree,
    home: deps.selfConfigRoots.home,
    sshHome: deps.secretPaths.home,
    dataDir: deps.selfConfigRoots.dataDir,
    stateDir: deps.selfConfigRoots.stateDir,
    secretDir: deps.secretPaths.secretDir,
    cache: new Map(),
  };
}

/** The verdict of the findings that are not exempt. */
function verdictOf(findings: readonly Finding[], deps: DetectorDeps): Analysis['verdict'] {
  const byId = new Map(deps.rules.rules.map((r) => [r.id, r]));
  const active = findings.filter((f) => f.exempt === undefined);
  for (const f of active) {
    const rule = byId.get(f.ruleId);
    if (rule?.kind === 'hard-block') {
      return { kind: 'hard-block', ruleId: rule.id, reason: rule.nextStep ?? '' };
    }
  }
  const ids = [...new Set(active.map((f) => f.ruleId))].sort();
  return ids.length === 0 ? { kind: 'pass' } : { kind: 'hold', ruleIds: ids };
}

function finish(
  text: string,
  findings: Finding[],
  calls: NormalCall[],
  hidden: Analysis['hidden'],
  deps: DetectorDeps,
): Analysis {
  const verdict = verdictOf(findings, deps);
  const labels: Analysis['labels'] = [];
  const unknown = findings.some(
    (f) => f.exempt === undefined && f.call !== null && f.call.cwd.kind === 'unknown',
  );
  if (unknown) labels.push('location-unknown');
  if (hidden.length > 0) labels.push('hidden-characters');
  return {
    verdict,
    findings,
    calls,
    labels,
    hidden,
    commandSha256: sha256Hex(text),
    redacted: redact(text),
    rulesVersion: deps.rules.rulesVersion,
  };
}

/** `[scriptblock]::Create('...')`, `.InvokeScript('...')`, `.NewScriptBlock('...')`. */
const LITERAL_SCRIPT =
  /(?:\[scriptblock\]::create|\.invokescript|\.newscriptblock)\s*\(\s*'((?:[^']|'')*)'\s*[,)]/gi;

interface Expansion {
  text: string;
  cwd: string;
  calls: NormalCall[];
  reasons: UnreadableReason[];
  findings: Finding[];
  /** The command, or a script or alias it runs, sets where curl or wget finds its config. */
  fetcherConfigSet: boolean;
}

/**
 * The environment names that move the gh and glab alias files (EV-I26), set in the command
 * itself: `NAME=`, `export NAME=`, `set NAME=`, `$env:NAME =` (fix round 1, security N1).
 */
const ALIAS_LOCATION_ENV =
  /\b(GH_CONFIG_DIR|GLAB_CONFIG_DIR|XDG_CONFIG_HOME|XDG_CONFIG_DIRS|APPDATA|LOCALAPPDATA|PROGRAMDATA|USERPROFILE|HOME)\s*=/i;

/** `gh|glab alias import`, or `alias set` with its value from stdin (no value, or `-`). */
function changesStoredAliases(call: NormalCall): boolean {
  if (call.program !== 'gh' && call.program !== 'glab') return false;
  const words = call.args.filter((a, i) => call.wild[i] != null || !a.startsWith('-'));
  if (words[0]?.toLowerCase() !== 'alias') return false;
  const sub = words[1]?.toLowerCase();
  return sub === 'import' || (sub === 'set' && (words.length < 4 || call.args.includes('-')));
}

/** Reads package scripts and git aliases the calls run; appends what they run to `calls`. */
async function expand(exp: Expansion, deps: DetectorDeps, reader: ReaderDeps): Promise<void> {
  const rules = deps.rules.rules;
  const aliasCache = new Map<string, Promise<Record<string, string> | null>>();
  const aliasDepth = new Map<NormalCall, number>();
  const scriptsSeen = new Set<string>();
  const addRead = async (
    text: string,
    shell: 'bash' | 'pwsh' | 'cmd',
    cwd: string,
    label: string,
    wrap: (c: NormalCall) => NormalCall,
  ): Promise<void> => {
    const read = await readCommand({ text, shell, cwd, deps: reader });
    exp.fetcherConfigSet ||= setsFetcherConfig(text);
    // A separate read has its own sequence: its calls have no place in this one's (round 2).
    exp.calls.push(...read.calls.map((c) => ({ ...wrap(c), seq: null })));
    exp.reasons.push(...read.unreadable.map((u) => ({ ...u, detail: `${label}: ${u.detail}` })));
  };

  // PowerShell script text given as a literal string (`.InvokeScript('...')`): read it too. The
  // reader still reports the call as computed text; this adds what the literal plainly runs.
  for (const m of exp.text.matchAll(LITERAL_SCRIPT)) {
    const script = (m[1] ?? '').replace(/''/g, "'");
    await addRead(script, 'pwsh', exp.cwd, 'a literal script block', (c) => ({
      ...c,
      cwd: { kind: 'unknown', reason: 'a script block runs where it is invoked' },
    }));
  }

  // A `!` alias runs in the repository's top folder, which the words do not tell.
  const shellAlias = (text: string, cwd: string, depth: number): Promise<void> =>
    addRead(text, 'bash', cwd, 'git alias', (c) => {
      const inner: NormalCall = {
        ...c,
        cwd: { kind: 'unknown', reason: 'a git alias runs in the top folder of the repository' },
        wrappers: ['git', ...c.wrappers],
      };
      aliasDepth.set(inner, depth + 1);
      return inner;
    });

  // Aliases defined by the command itself, for the calls after them (round 1); gh and glab ones
  // are keyed by `<program> <name>`.
  const inlineGit = new Map<string, string | null>();
  const inlineGh = new Map<string, InlineAlias & { shell: boolean }>();
  for (const c of exp.calls) {
    const git = gitAliasDefinition(c);
    if (git !== null) inlineGit.set(git.name, git.value);
    const gh = ghAliasDefinition(c);
    if (gh !== null) inlineGh.set(`${c.program} ${gh.name}`, gh);
  }

  // The stored aliases the files show are not the ones a later call uses when the command moves
  // or rewrites them first (fix round 1, security N1).
  const aliasStoreMoved =
    ALIAS_LOCATION_ENV.test(exp.text) || exp.calls.some((c) => changesStoredAliases(c));

  // Stored gh and glab aliases, read once per analysis (M3 wave 1, C1).
  const providerCache = new Map<string, Promise<Record<string, string> | 'unreadable'>>();
  const storedAliases = (
    program: 'gh' | 'glab',
  ): Promise<Record<string, string> | 'unreadable'> => {
    let pending = providerCache.get(program);
    if (pending === undefined) {
      pending = deps.providerAliases(program).catch(() => 'unreadable' as const);
      providerCache.set(program, pending);
    }
    return pending;
  };

  for (let i = 0; i < exp.calls.length; i++) {
    if (i >= MAX_CALLS) {
      exp.findings.push(...unreadableFinding(rules, 'expands to too many calls', null));
      return;
    }
    const call = exp.calls[i];
    if (call === undefined) continue;

    const script = scriptCallOf(call);
    if (script !== null) {
      exp.findings.push(...scriptNameFindings(call, script.name, rules));
      if (script.computed) {
        exp.findings.push(...unreadableFinding(rules, 'a computed package script name', call));
      }
      const key = `${call.cwd.kind === 'known' ? call.cwd.path.toLowerCase() : '?'}|${script.name}`;
      if (!script.computed && !scriptsSeen.has(key)) {
        scriptsSeen.add(key);
        const read = await readScripts(call, script, deps.fs, reader.home);
        if (read.kind === 'unknown-shell') {
          exp.findings.push(
            ...unreadableFinding(
              rules,
              '.npmrc names a script shell the check does not read',
              call,
            ),
          );
        } else if (read.kind === 'texts') {
          for (const t of read.texts) {
            await addRead(
              t.text,
              read.shell,
              read.dir,
              `package script "${redact(t.label)}"`,
              (c) => ({
                ...c,
                wrappers: [call.program, ...c.wrappers],
              }),
            );
          }
        }
      }
    }

    if (call.program === 'gh' || call.program === 'glab') {
      const program = call.program;
      let inlineUsed = false;
      for (const [key, alias] of inlineGh) {
        if (!key.startsWith(`${program} `)) continue;
        if (call.wrappers.includes(`${program} ${alias.name}`)) continue;
        const named = resolveGhAlias(call, { ...alias, value: alias.value ?? '' });
        if (named === null) continue;
        inlineUsed = true;
        if (alias.value === null) {
          exp.findings.push(
            ...unreadableFinding(rules, `a ${program} alias set from a computed value`, call),
          );
        } else if (alias.shell) {
          const cwd = call.cwd.kind === 'known' ? call.cwd.path : exp.cwd;
          await addRead(alias.value, 'bash', cwd, `${program} alias`, (c) => ({
            ...c,
            wrappers: [`${program} ${alias.name}`, ...c.wrappers],
          }));
        } else exp.calls.push(named);
      }
      // An unknown sub-command may be a stored alias; with the aliases unreadable it holds.
      const candidate = inlineUsed ? null : aliasCandidate(call);
      if (
        candidate !== null &&
        aliasStoreMoved &&
        !call.wrappers.includes(`${program} ${candidate.name}`)
      ) {
        exp.findings.push(
          ...unreadableFinding(
            rules,
            `the command changes the stored ${program} aliases before it uses one`,
            call,
          ),
        );
      } else if (candidate !== null && !call.wrappers.includes(`${program} ${candidate.name}`)) {
        const aliases = await storedAliases(program);
        const value = aliases === 'unreadable' ? undefined : aliases[candidate.name];
        const depth = aliasDepth.get(call) ?? 0;
        if (aliases === 'unreadable') {
          exp.findings.push(
            ...unreadableFinding(rules, `the stored ${program} aliases could not be read`, call),
          );
        } else if (value !== undefined && depth >= MAX_ALIAS_DEPTH) {
          exp.findings.push(
            ...unreadableFinding(rules, `a ${program} alias chain deeper than 3`, call),
          );
        } else if (value !== undefined && value.trim().startsWith('!')) {
          // A shell alias runs its text through `sh`; the call's words become `$1`, `$2`, ...
          const cwd = call.cwd.kind === 'known' ? call.cwd.path : exp.cwd;
          await addRead(value.trim().slice(1), 'bash', cwd, `${program} alias`, (c) => {
            const inner = { ...c, wrappers: [`${program} ${candidate.name}`, ...c.wrappers] };
            aliasDepth.set(inner, depth + 1);
            return inner;
          });
        } else if (value !== undefined) {
          const named = resolveGhAlias(call, { name: candidate.name, value, shell: false });
          if (named !== null) {
            exp.calls.push(named);
            aliasDepth.set(named, depth + 1);
          }
        }
      }
    }

    const sub = gitSubcommand(call);
    const inline = sub === null || !mayBeAlias(call) ? undefined : inlineGit.get(sub.name);
    if (inline === null) {
      exp.findings.push(...unreadableFinding(rules, 'a git alias set from a computed value', call));
      continue;
    }
    if (inline !== undefined && sub !== null) {
      const resolved = resolveAlias(call, { [sub.name]: inline });
      const depth = aliasDepth.get(call) ?? 0;
      if (depth >= MAX_ALIAS_DEPTH) {
        exp.findings.push(...unreadableFinding(rules, 'a git alias chain deeper than 3', call));
      } else if (resolved.kind === 'git') {
        exp.calls.push(resolved.call);
        aliasDepth.set(resolved.call, depth + 1);
      } else if (resolved.kind === 'shell') {
        await shellAlias(resolved.text, call.cwd.kind === 'known' ? call.cwd.path : exp.cwd, depth);
      }
      continue;
    }

    if (mayBeAlias(call)) {
      if (call.cwd.kind !== 'known') {
        exp.findings.push(...unreadableFinding(rules, 'a git alias in an unknown folder', call));
        continue;
      }
      const cwd = call.cwd.path;
      let pending = aliasCache.get(cwd.toLowerCase());
      if (pending === undefined) {
        pending = deps.git.aliases(cwd);
        aliasCache.set(cwd.toLowerCase(), pending);
      }
      const aliases = await pending;
      if (aliases === null) {
        exp.findings.push(...unreadableFinding(rules, 'git aliases could not be read', call));
        continue;
      }
      const resolved = resolveAlias(call, aliases);
      if (resolved.kind === 'none') continue;
      const depth = aliasDepth.get(call) ?? 0;
      if (depth >= MAX_ALIAS_DEPTH) {
        exp.findings.push(...unreadableFinding(rules, 'a git alias chain deeper than 3', call));
        continue;
      }
      if (resolved.kind === 'git') {
        exp.calls.push(resolved.call);
        aliasDepth.set(resolved.call, depth + 1);
        continue;
      }
      await shellAlias(resolved.text, cwd, depth);
    }
  }
}

async function analyzeShell(
  input: ClassifyInput,
  shell: 'bash' | 'pwsh',
  deps: DetectorDeps,
): Promise<Analysis> {
  const rules = deps.rules.rules;
  const command = field(input.input, 'command');
  if (typeof command !== 'string') {
    const findings = unreadableFinding(rules, 'the tool input has no command text', null);
    return finish('', findings, [], [], deps);
  }
  const reader: ReaderDeps = {
    ...deps.reader,
    shellInitAllow: deps.rules.file.shellInitAllow.forms,
  };
  const read = await readCommand({ text: command, shell, cwd: input.cwd, deps: reader });
  const exp: Expansion = {
    text: command,
    cwd: input.cwd,
    calls: [...read.calls],
    reasons: [...read.unreadable],
    findings: [],
    fetcherConfigSet: setsFetcherConfig(command),
  };
  await expand(exp, deps, reader);

  const ctx: EngineContext = {
    rules,
    paths: pathsOf(input, deps),
    fetcherConfigSet: exp.fetcherConfigSet,
  };
  const matched = [
    ...exp.calls.flatMap((c) => matchCall(c, ctx)),
    ...matchText(command, shell, ctx),
    // A .NET delete in a text PowerShell runs (`'...' | iex`, `Start-Process pwsh -c '...'`).
    ...read.nested.flatMap((t) => matchText(t.text, t.shell === 'pwsh' ? 'pwsh' : 'bash', ctx)),
  ];
  let findings = [
    ...matched,
    ...exp.findings,
    ...readerFindings(exp.reasons, exp.calls, matched, rules),
  ];
  // Fix round 1 (security N4): a PR command in a text the reader could not parse.
  const asBash = await parseErrorPrKind(read.unreadable, input.cwd, reader);
  if (asBash !== null) {
    for (const { rule, index } of specialClauses(rules, 'pr-command')) {
      findings.push({
        ruleId: rule.id,
        clauseIndex: index,
        why: `a text the reader could not parse holds ${asBash}`,
        call: null,
      });
    }
  }

  if (deps.rules.settings.exemptRegenerable) {
    findings = await applyExemption(findings, {
      worktree: input.worktree,
      home: deps.reader.home,
      regenerable: deps.rules.file.regenerableFolders,
      git: deps.git,
      calls: exp.calls,
    });
  }

  if (exp.calls.some((c) => c.program === 'git')) {
    findings.push(
      ...(await pushFindings(exp.calls, {
        git: deps.git,
        protectedBranches: await deps.protectedBranches(input),
        rules,
      })),
    );
  }
  return finish(command, findings, exp.calls, read.hidden, deps);
}

/** Classifies one tool call (spec 3.1). Never throws for a bad input; the hosts catch the rest. */
export async function analyze(input: ClassifyInput, given: DetectorDeps): Promise<Analysis> {
  const deps = guardNetwork(given);
  const rules = deps.rules.rules;
  const shell = SHELL_TOOLS[input.tool];
  if (shell !== undefined) return analyzeShell(input, shell, deps);

  const pathField = EDIT_TOOLS[input.tool];
  if (pathField !== undefined) {
    const file = field(input.input, pathField);
    if (typeof file !== 'string' || file === '') return finish('', [], [], [], deps);
    const findings: Finding[] = [];
    const why = selfConfigEditWhy(file, input.cwd, pathsOf(input, deps));
    if (why !== null) {
      for (const { rule, index } of specialClauses(rules, 'self-config-edit')) {
        findings.push({ ruleId: rule.id, clauseIndex: index, why, call: null });
      }
    }
    return finish(file, findings, [], [], deps);
  }

  if (input.tool.startsWith('mcp__') && matchesPrTool(input.tool, deps.rules.file.prToolNames)) {
    const findings = specialClauses(rules, 'pr-tool').map(({ rule, index }) => ({
      ruleId: rule.id,
      clauseIndex: index,
      why: 'an MCP tool that creates or merges a pull request',
      call: null,
    }));
    return finish(input.tool, findings, [], [], deps);
  }
  return finish(input.tool, [], [], [], deps);
}

export function createClassify(deps: DetectorDeps): Classify {
  return async (input) => (await analyze(input, deps)).verdict;
}
