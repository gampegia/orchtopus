// Where the helper gets its dangerous-command verdict (spec 3, Task 20a).
// The helper never reads <data> directly: gitExe, hooksDir, home, dataDir, ruleSettings and
// projectRules come from <state>\sessions\<id>\context.json. Every failure (loader, detector,
// malformed context or a non-verdict) becomes a hold with `unreadable-command`, so a broken
// detector never lets a call pass unseen.
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { sessionFiles, type StatePaths } from '../main/data-folder';
import { createDetectorGit } from '../main/git/detector-git';
import { createGitRunner } from '../main/git/runner';
import { spawnGitExec } from '../main/git/spawn-exec';
import type { Classify, ClassifyInput, Verdict } from '../shared/cases';
import { createClassify } from '../shared/detector';
import { createParserHost } from '../shared/detector/parser-host';
import { readProviderAliases } from '../shared/detector/provider-aliases';
import { activeRules } from '../shared/detector/project-rules';
import { DEFAULT_READER_SETTINGS } from '../shared/detector/read';
import { asClause, ruleErrors, SHIPPED_RULES } from '../shared/detector/rules-schema';
import type { DetectorGit, ParserHost, RuleDef, RuleSettings } from '../shared/detector/types';
import { isSafeId } from '../shared/state-layout';
import { stateFrom } from './connection';
import { child, parseObject, stringList } from './input';
import type { HelperIo } from './io';

export const UNREADABLE_VERDICT: Verdict = { kind: 'hold', ruleIds: ['unreadable-command'] };

const SAFE_UNSET_DIR = 'Z:\\orchtopus-unset';
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const SHIPPED_IDS = new Set(SHIPPED_RULES.rules.map((r) => r.id));

export interface SessionContext {
  worktree: string;
  projectId: string;
  protectedBranches: string[];
  gitExe: string | null;
  hooksDir: string;
  home: string;
  dataDir: string;
  ruleSettings: RuleSettings;
  projectRules: RuleDef[];
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function isLocalAbsPath(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || /^[\\/]/.test(value)) return false;
  return process.platform === 'win32' ? DRIVE_PATH.test(value) : isAbsolute(value);
}

function parseRuleSettings(value: unknown): RuleSettings | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const disabled = stringList(obj['disabled']);
  const enabled = stringList(obj['enabled']);
  const exemptRegenerable = obj['exemptRegenerable'];
  if (disabled === null || enabled === null || typeof exemptRegenerable !== 'boolean') {
    return null;
  }
  return { disabled, enabled, exemptRegenerable };
}

function parseProjectRules(value: unknown): RuleDef[] | null {
  if (!Array.isArray(value)) return null;
  const accepted: RuleDef[] = [];
  const seen = new Set<string>();
  const entries: readonly unknown[] = value;
  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i];
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const id = (raw as Record<string, unknown>)['id'];
    if (typeof id !== 'string' || SHIPPED_IDS.has(id) || seen.has(id)) return null;
    if (ruleErrors(raw, `projectRules[${String(i)}]`).length > 0) return null;
    const rule = raw as RuleDef;
    if (rule.match.some((c) => asClause(c).special !== undefined)) return null;
    seen.add(id);
    accepted.push(rule);
  }
  return accepted;
}

/** The session's context, or null when the id is unsafe or the file is missing or damaged. */
export function readSessionContext(
  io: Pick<HelperIo, 'readFile'>,
  paths: StatePaths,
  sessionId: string,
): SessionContext | null {
  if (!isSafeId(sessionId)) return null;
  let raw: string;
  try {
    raw = io.readFile(sessionFiles(paths, sessionId).context);
  } catch {
    return null;
  }
  const value = parseObject(raw);
  if (value === null || value['v'] !== 1) return null;

  const worktree = child(value, 'worktree');
  const projectId = text(child(value, 'projectId'));
  const protectedBranches = stringList(child(value, 'protectedBranches'));
  const rawGitExe = child(value, 'gitExe');
  const hooksDir = child(value, 'hooksDir');
  const home = child(value, 'home');
  const dataDir = child(value, 'dataDir');
  const ruleSettings = parseRuleSettings(child(value, 'ruleSettings'));
  const projectRules = parseProjectRules(child(value, 'projectRules'));

  if (
    !isLocalAbsPath(worktree) ||
    projectId === null ||
    !isSafeId(projectId) ||
    protectedBranches === null ||
    protectedBranches.some((b) => b === '') ||
    !isLocalAbsPath(hooksDir) ||
    !isLocalAbsPath(home) ||
    !isLocalAbsPath(dataDir) ||
    ruleSettings === null ||
    projectRules === null
  ) {
    return null;
  }

  let gitExe: string | null = null;
  if (rawGitExe !== null) {
    if (!isLocalAbsPath(rawGitExe)) return null;
    gitExe = rawGitExe;
  }

  return {
    worktree,
    projectId,
    protectedBranches,
    gitExe,
    hooksDir,
    home,
    dataDir,
    ruleSettings,
    projectRules,
  };
}

export function resolveBinDir(
  paths: Pick<StatePaths, 'binDir'> | null,
  argv1: string | undefined = process.argv[1],
): string {
  const candidates = [
    typeof __dirname !== 'undefined' ? __dirname : '',
    paths?.binDir ?? '',
    argv1 ? dirname(argv1) : '',
  ];
  for (const dir of candidates) {
    if (
      dir !== '' &&
      existsSync(join(dir, 'web-tree-sitter.wasm')) &&
      existsSync(join(dir, 'tree-sitter-powershell.wasm'))
    ) {
      return dir;
    }
  }
  return typeof __dirname !== 'undefined'
    ? __dirname
    : resolve(process.cwd(), 'src', 'hook-helper');
}

export function helperParserHost(paths: StatePaths | null = null): ParserHost {
  const binDir = resolveBinDir(paths);
  const localPs = join(binDir, 'tree-sitter-powershell.wasm');
  const localTs = join(binDir, 'web-tree-sitter.wasm');
  if (existsSync(localPs) && existsSync(localTs)) {
    return createParserHost({ powershellWasm: localPs, treeSitterWasm: localTs });
  }
  // Unbundled dev/Vitest runs resolve the grammar straight from node_modules.
  const repoRoot = resolve(binDir, '..', '..');
  return createParserHost({
    treeSitterWasm: join(repoRoot, 'node_modules', 'web-tree-sitter', 'web-tree-sitter.wasm'),
    powershellWasm: join(
      repoRoot,
      'node_modules',
      'tree-sitter-powershell',
      'tree-sitter-powershell.wasm',
    ),
  });
}

const NULL_GIT: DetectorGit = {
  hasTrackedBelow: () => Promise.resolve(null),
  currentBranch: () => Promise.resolve(null),
  upstreamBranch: () => Promise.resolve(null),
  pushDefault: () => Promise.resolve(null),
  aliases: () => Promise.resolve(null),
  pushOptions: () => Promise.resolve('unreadable'),
};

function resolveContextGit(context: SessionContext, paths: StatePaths): DetectorGit {
  const exe = context.gitExe;
  if (exe === null) return NULL_GIT;
  const hooksDir = context.hooksDir !== '' ? context.hooksDir : paths.noHooksDir;
  if (hooksDir !== SAFE_UNSET_DIR && !existsSync(hooksDir)) {
    try {
      mkdirSync(hooksDir, { recursive: true });
    } catch {
      // Git runner passes core.hooksPath anyway; missing directory disables hooks safely.
    }
  }
  return createDetectorGit(createGitRunner({ exe, hooksDir, exec: spawnGitExec }));
}

function sessionFromArgvOrEnv(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const at = argv.indexOf('--session');
  const fromArg = at === -1 ? null : text(argv[at + 1]);
  const raw = fromArg ?? text(env['ORCHTOPUS_SESSION']);
  return raw !== null && isSafeId(raw) ? raw : null;
}

/** Builds the real detector backed by the session's `context.json` and the adjacent wasm files. */
export function loadClassify(
  io?: Pick<HelperIo, 'argv' | 'env' | 'readFile' | 'parsers'>,
): Promise<Classify> {
  const runtime = io ?? {
    argv: process.argv.slice(2),
    env: process.env,
    readFile: (path: string) => readFileSync(path, 'utf8'),
  };
  let sharedParsers: ParserHost | undefined;

  const classify: Classify = async (input) => {
    const paths = stateFrom(runtime.env);
    const sessionId = sessionFromArgvOrEnv(runtime.argv, runtime.env);
    const context =
      paths !== null && sessionId !== null ? readSessionContext(runtime, paths, sessionId) : null;
    if (paths === null || sessionId === null || context === null) {
      return UNREADABLE_VERDICT;
    }
    sharedParsers ??= runtime.parsers ?? helperParserHost(paths);

    const extraBranches = (input as Partial<HelperClassifyInput>).protectedBranches;
    const protectedBranches = extraBranches ?? context.protectedBranches;
    const rules = activeRules({
      shipped: SHIPPED_RULES,
      projectRules: context.projectRules,
      settings: context.ruleSettings,
    });
    const { home, dataDir } = context;
    const stateDir = paths.stateRoot;
    const { secretDir } = paths;

    const detector = createClassify({
      reader: {
        parsers: sharedParsers,
        settings: DEFAULT_READER_SETTINGS,
        home,
        shellInitAllow: rules.file.shellInitAllow.forms,
      },
      git: resolveContextGit(context, paths),
      rules,
      protectedBranches: () => Promise.resolve(protectedBranches),
      selfConfigRoots: { home, dataDir, stateDir },
      secretPaths: { home, secretDir },
      // The session's own environment finds the alias files (EV-I26); no `gh alias list` spawn.
      providerAliases: (program) =>
        Promise.resolve(
          readProviderAliases(program, runtime.env, { readFileSync, existsSync, statSync }),
        ),
    });
    return detector(input);
  };

  return Promise.resolve(classify);
}

/** What the helper passes to the detector: `ClassifyInput` plus the protected branches. */
export type HelperClassifyInput = ClassifyInput & { protectedBranches: string[] };

function isVerdict(value: unknown): value is Verdict {
  switch (child(value, 'kind')) {
    case 'pass':
      return true;
    case 'hold':
      return stringList(child(value, 'ruleIds')) !== null;
    case 'hard-block':
      return (
        typeof child(value, 'ruleId') === 'string' && typeof child(value, 'reason') === 'string'
      );
    default:
      return false;
  }
}

/** Runs the detector; any failure or a non-verdict is `UNREADABLE_VERDICT`. */
export async function classifyCall(io: HelperIo, input: HelperClassifyInput): Promise<Verdict> {
  try {
    const classify = await io.classify();
    const verdict: unknown = await classify(input);
    return isVerdict(verdict) ? verdict : UNREADABLE_VERDICT;
  } catch {
    return UNREADABLE_VERDICT;
  }
}

/** Fills the missing fields from the context; without one the worktree is the cwd. */
export function withContext(
  call: { tool: string; input: unknown; cwd: string },
  given: Partial<Pick<HelperClassifyInput, 'worktree' | 'projectId' | 'protectedBranches'>>,
  context: SessionContext | null,
): HelperClassifyInput {
  return {
    tool: call.tool,
    input: call.input,
    cwd: call.cwd,
    worktree: given.worktree ?? context?.worktree ?? call.cwd,
    projectId: given.projectId ?? context?.projectId ?? '',
    protectedBranches: given.protectedBranches ?? context?.protectedBranches ?? [],
  };
}
