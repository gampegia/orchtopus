// The app's one warm detector (spec 3, Task 20a): holds the one warm PowerShell parser host
// and one git runner (`createDetectorGit`), caches loaded project danger rules, classifies
// tool calls for both `POST /v1/danger/classify` and `CaseService`, computes async blast
// radius, and verifies "always allow" permission rules.
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClassifyInput, Verdict } from '../../shared/cases';
import { analyze } from '../../shared/detector/analyze';
import { fillPlaceholders, type CorpusCase } from '../../shared/detector/corpus-schema';
import { createParserHost } from '../../shared/detector/parser-host';
import { readProviderAliases, type AliasEnv } from '../../shared/detector/provider-aliases';
import {
  activeRules,
  loadRules as loadProjectRulesFile,
  projectRulesOf,
  type Refusal,
} from '../../shared/detector/project-rules';
import { DEFAULT_READER_SETTINGS } from '../../shared/detector/read';
import { SHIPPED_RULES } from '../../shared/detector/rules-schema';
import type {
  ActiveRules,
  Analysis,
  DetectorDeps,
  DetectorGit,
  RuleDef,
  RuleSettings,
} from '../../shared/detector/types';
import type { RuleStoreDeps } from '../cases/rules';
import { projectRulesFile, type DataPaths } from '../data-folder';
import { createDetectorGit } from '../git/detector-git';
import { findGitOnPath } from '../git/git';
import { createGitRunner, type GitRunner } from '../git/runner';
import { spawnGitExec } from '../git/spawn-exec';
import type { Store } from '../store/event-log';
import { listProjects } from '../store/projections';
import { checkAlwaysAllowAsync } from './always-allow';
import { computeBlast, type BlastResult } from './blast';

export const DEFAULT_RULE_SETTINGS: RuleSettings = {
  disabled: [],
  enabled: [],
  exemptRegenerable: true,
};

export interface AppDetectorOptions {
  paths: DataPaths;
  store?: Store;
  home?: string;
  gitExe?: string | null;
  gitRunner?: GitRunner;
  wasm?: { treeSitterWasm: string; powershellWasm: string };
  /** Overrides protected branches lookup for a project and optional session. */
  protectedBranches?: (
    projectId: string,
    sessionId?: string,
  ) => Promise<readonly string[]> | readonly string[];
  /** Optional lookup for a session's open PR target branch. */
  prTarget?: (sessionId: string) => Promise<string | null> | string | null;
  /** Overrides user RuleSettings for a project. */
  ruleSettings?: (projectId: string) => Promise<Partial<RuleSettings>> | Partial<RuleSettings>;
  /** The environment the gh and glab alias files are found from (M3 wave 1, C1); `process.env` by default. */
  env?: AliasEnv;
}

export interface LoadedProjectRules {
  rules: ActiveRules;
  refused: Refusal[];
  /** True when active rules, settings or refusals changed since the prior load for this project. */
  changed: boolean;
  rulesVersion: string;
  projectRules: RuleDef[];
  ruleSettings: RuleSettings;
}

export interface AppDetector {
  loadRules(projectId: string): Promise<LoadedProjectRules>;
  rulesVersion(projectId: string): string;
  analyze(call: ClassifyInput & { sessionId?: string }): Promise<Analysis>;
  classify(call: ClassifyInput & { sessionId?: string }): Promise<Verdict>;
  blast(call: ClassifyInput & { sessionId?: string }): Promise<BlastResult>;
  checkRule: RuleStoreDeps['checkRule'];
}

const NULL_GIT: DetectorGit = {
  hasTrackedBelow: () => Promise.resolve(null),
  currentBranch: () => Promise.resolve(null),
  upstreamBranch: () => Promise.resolve(null),
  pushDefault: () => Promise.resolve(null),
  aliases: () => Promise.resolve(null),
  pushOptions: () => Promise.resolve('unreadable'),
};

const NULL_RUNNER: GitRunner = {
  exe: '',
  run: () =>
    Promise.resolve({ code: -1, stdout: '', stderr: 'Git was not found.', timedOut: false }),
};

function defaultWasmAssets(): { treeSitterWasm: string; powershellWasm: string } {
  const ownDir =
    typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
  const localTs = join(ownDir, 'web-tree-sitter.wasm');
  const localPs = join(ownDir, 'tree-sitter-powershell.wasm');
  if (existsSync(localTs) && existsSync(localPs)) {
    return { treeSitterWasm: localTs, powershellWasm: localPs };
  }
  const repoRoot = resolve(ownDir, '..', '..', '..');
  return {
    treeSitterWasm: join(repoRoot, 'node_modules', 'web-tree-sitter', 'web-tree-sitter.wasm'),
    powershellWasm: join(
      repoRoot,
      'node_modules',
      'tree-sitter-powershell',
      'tree-sitter-powershell.wasm',
    ),
  };
}

function defaultGitRunner(
  paths: DataPaths,
  explicitExe: string | null | undefined,
): {
  runner: GitRunner;
  detectorGit: DetectorGit;
} {
  const exe = explicitExe !== undefined ? explicitExe : findGitOnPath(process.env['PATH'] ?? '');
  if (exe === null || exe === '') {
    return { runner: NULL_RUNNER, detectorGit: NULL_GIT };
  }
  if (!existsSync(paths.noHooksDir)) {
    mkdirSync(paths.noHooksDir, { recursive: true });
  }
  const runner = createGitRunner({ exe, hooksDir: paths.noHooksDir, exec: spawnGitExec });
  return { runner, detectorGit: createDetectorGit(runner) };
}

function defaultProtectedFromStore(
  store: Store | undefined,
  projectId: string,
  prTarget: AppDetectorOptions['prTarget'],
  sessionId: string | undefined,
): Promise<readonly string[]> {
  return (async () => {
    const branches: string[] = [];
    if (store !== undefined && projectId !== '') {
      const project = listProjects(store.db).find((p) => p.id === projectId);
      const cfg =
        typeof project?.config === 'object' && project.config !== null
          ? (project.config as Record<string, unknown>)
          : null;
      const def = typeof cfg?.['defaultBranch'] === 'string' ? cfg['defaultBranch'] : '';
      if (def !== '') branches.push(def);
    }
    if (sessionId !== undefined && prTarget !== undefined) {
      const pr = await prTarget(sessionId);
      if (typeof pr === 'string' && pr !== '') branches.push(pr);
    }
    if (branches.length === 0) return ['main'];
    return [...new Set(branches)];
  })();
}

function corpusToolInput(tool: string, cmd: string): Record<string, unknown> {
  if (tool === 'Bash' || tool === 'PowerShell') return { command: cmd };
  if (tool === 'NotebookEdit') return { notebook_path: cmd };
  if (tool.startsWith('mcp__')) return {};
  return { file_path: cmd };
}

export function createAppDetector(options: AppDetectorOptions): AppDetector {
  const { paths } = options;
  const home = options.home ?? homedir();
  const parsers = createParserHost(options.wasm ?? defaultWasmAssets());
  const gitPair =
    options.gitRunner !== undefined
      ? { runner: options.gitRunner, detectorGit: createDetectorGit(options.gitRunner) }
      : defaultGitRunner(paths, options.gitExe);

  const cachedRules = new Map<string, ActiveRules>();
  const lastSignatures = new Map<string, string>();
  const loadQueues = new Map<string, Promise<LoadedProjectRules>>();
  const defaultActive = activeRules({
    shipped: SHIPPED_RULES,
    projectRules: [],
    settings: DEFAULT_RULE_SETTINGS,
  });

  async function runLoadRules(projectId: string): Promise<LoadedProjectRules> {
    const rawSettings = await options.ruleSettings?.(projectId);
    const settings: RuleSettings = {
      disabled: rawSettings?.disabled ?? [],
      enabled: rawSettings?.enabled ?? [],
      exemptRegenerable: rawSettings?.exemptRegenerable ?? true,
    };
    const projectFile = projectId === '' ? null : projectRulesFile(paths, projectId);
    const { rules, refused } = await loadProjectRulesFile({
      shipped: SHIPPED_RULES,
      projectFile,
      settings,
    });
    const sig = JSON.stringify({
      rulesVersion: rules.rulesVersion,
      settings: rules.settings,
      refused,
    });
    const prev = lastSignatures.get(projectId);
    const changed = prev !== sig;
    lastSignatures.set(projectId, sig);
    cachedRules.set(projectId, rules);
    return {
      rules,
      refused,
      changed,
      rulesVersion: rules.rulesVersion,
      projectRules: projectRulesOf(rules),
      ruleSettings: rules.settings,
    };
  }

  function loadRules(projectId: string): Promise<LoadedProjectRules> {
    const prev = loadQueues.get(projectId);
    const next = (prev ? prev.catch(() => undefined) : Promise.resolve()).then(() =>
      runLoadRules(projectId),
    );
    loadQueues.set(projectId, next);
    // Both outcomes clean up; `finally` would return a second promise that rejects unhandled.
    const cleanup = (): void => {
      if (loadQueues.get(projectId) === next) loadQueues.delete(projectId);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  function ensureRules(projectId: string): Promise<ActiveRules> {
    const cached = cachedRules.get(projectId);
    if (cached !== undefined) return Promise.resolve(cached);
    const inflight = loadQueues.get(projectId);
    if (inflight !== undefined) return inflight.then((loaded) => loaded.rules);
    return loadRules(projectId).then((loaded) => loaded.rules);
  }

  async function resolveBranches(
    projectId: string,
    sessionId?: string,
  ): Promise<readonly string[]> {
    if (options.protectedBranches !== undefined) {
      return await options.protectedBranches(projectId, sessionId);
    }
    return defaultProtectedFromStore(options.store, projectId, options.prTarget, sessionId);
  }

  async function depsFor(projectId: string, sessionId?: string): Promise<DetectorDeps> {
    const [rules, protectedBranches] = await Promise.all([
      ensureRules(projectId),
      resolveBranches(projectId, sessionId),
    ]);
    return {
      reader: {
        parsers,
        settings: DEFAULT_READER_SETTINGS,
        home,
        shellInitAllow: rules.file.shellInitAllow.forms,
      },
      git: gitPair.detectorGit,
      rules,
      protectedBranches: () => Promise.resolve(protectedBranches),
      selfConfigRoots: {
        home,
        dataDir: paths.root,
        stateDir: paths.stateRoot,
      },
      secretPaths: {
        home,
        secretDir: paths.secretDir,
      },
      // Read fresh on each call, from the files EV-I26 names; no `gh alias list` spawn.
      providerAliases: (program) =>
        Promise.resolve(
          readProviderAliases(program, options.env ?? process.env, {
            readFileSync,
            existsSync,
            statSync,
          }),
        ),
    };
  }

  async function analyzeCall(call: ClassifyInput & { sessionId?: string }): Promise<Analysis> {
    const deps = await depsFor(call.projectId, call.sessionId);
    return analyze(call, deps);
  }

  async function classifyCall(call: ClassifyInput & { sessionId?: string }): Promise<Verdict> {
    const result = await analyzeCall(call);
    return result.verdict;
  }

  async function blastCall(call: ClassifyInput & { sessionId?: string }): Promise<BlastResult> {
    const analysis = await analyzeCall(call);
    return computeBlast(
      { analysis, worktree: call.worktree, fullCommandAvailable: true },
      { git: gitPair.runner, now: () => Date.now() },
    );
  }

  const checkRule: RuleStoreDeps['checkRule'] = async (ruleText, ctx) => {
    const outside = join(dirname(ctx.worktree), 'acme-web');
    const res = await checkAlwaysAllowAsync(ruleText, {
      fullCommand: ctx.fullCommand,
      classifyCase: async (tool, rawCmd, entry?: CorpusCase) => {
        const command = fillPlaceholders(rawCmd, {
          WT: ctx.worktree,
          OUT: outside,
          HOME: home,
          STATE: paths.stateRoot,
          DATA: paths.root,
          SHORT_OUT: outside,
          SHORT_IN: ctx.worktree,
        });
        if (command === null) return false;
        const cwd = entry?.cwd !== undefined ? join(ctx.worktree, entry.cwd) : ctx.cwd;
        const verdict = await classifyCall({
          tool,
          input: corpusToolInput(tool, command),
          cwd,
          worktree: ctx.worktree,
          projectId: ctx.projectId,
        });
        return verdict.kind !== 'pass';
      },
    });
    if (res.ok) return null;
    if (res.reason === 'secret-shaped') return 'The rule contains a secret-shaped value.';
    return 'This rule would also allow a dangerous command.';
  };

  return {
    loadRules,
    rulesVersion: (projectId) =>
      cachedRules.get(projectId)?.rulesVersion ?? defaultActive.rulesVersion,
    analyze: analyzeCall,
    classify: classifyCall,
    blast: blastCall,
    checkRule,
  };
}
