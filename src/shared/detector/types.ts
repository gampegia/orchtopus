// Types of the dangerous-command detector (spec section 3). Lane B implements them; this file
// holds the types only. The detector folder is Node-only (it reads files and runs git), so it
// is excluded from the web project.
import type { ClassifyInput, Verdict } from '../cases';
import type { HiddenChar } from '../hidden-chars';

export type ShellKind = 'bash' | 'pwsh' | 'cmd';

export type Cwd = { kind: 'known'; path: string } | { kind: 'unknown'; reason: string };

/** A computed word: `any` may become an option, `pos` only a positional; null when literal. */
export type Wild = 'any' | 'pos' | null;

/** One program call as the readers normalise it. `args`, `wild` and `globs` are parallel. */
export interface NormalCall {
  shell: ShellKind;
  program: string;
  args: string[];
  wild: Wild[];
  globs: boolean[];
  cwd: Cwd;
  text: string;
  fromPipe: NormalCall | { literalText: string | null } | null;
  stdinText: string | null;
  stdinDynamic: boolean;
  redirects: { op: string; target: string; wild: boolean }[];
  depth: number;
  wrappers: string[];
  /**
   * The place of the call in the plain sequential flow of the top-level text (`;`, `&&`, `||`,
   * new lines; not a pipeline, a loop, a function, background or a substitution); null or
   * absent when it has none (round 2).
   */
  seq?: number | null;
  /** The calls whose nested text this call came from, outermost first (`cmd /c ...`). */
  outers?: NormalCall[];
  /**
   * Another command uses the call's output: a later pipe stage, a substitution (`$(...)`,
   * `(...)`), an assignment (`$f = ...`). Set by the readers (security review).
   */
  captured?: boolean;
}

export interface ReaderSettings {
  maxDepth: number;
  maxTextLength: number;
}

/** The loaded PowerShell grammar; opaque outside the readers, which cast it to their own type. */
export interface PowerShellParser {
  readonly __brand: 'PowerShellParser';
}

export interface ParserHost {
  loadPowerShell(): Promise<PowerShellParser>;
}

export interface ReaderDeps {
  parsers: ParserHost;
  settings: ReaderSettings;
  home: string;
  shellInitAllow: readonly string[];
}

/** One match clause in the spike format; Task 8's rules-schema.ts validates it. */
export type Clause = Record<string, unknown>;

export interface RuleDef {
  id: string;
  kind: 'hold' | 'hard-block';
  default: boolean;
  title: string;
  plain: string;
  nextStep?: string;
  match: Clause[];
}

/** rules.json. The park reason is `PARK_REASON` (park-record.ts), not part of this file. */
export interface RuleFile {
  rulesVersion: string;
  rules: RuleDef[];
  regenerableFolders: string[];
  shellInitAllow: { version: 1; forms: string[] };
  prToolNames: string[];
  /** GraphQL mutations that create or merge a PR or MR or turn on auto-merge (M3 wave 1, C1). */
  prApiMutations: { version: 1; names: string[] };
  reasons: { protectedBranch: string; pr: string; perRule: Record<string, string> };
}

/** A program the user trusts in a project (M3 wave 1, C3c). */
export interface TrustedProgram {
  /** Lowercase, extension stripped. */
  name: string;
  /** The resolved absolute path. */
  path: string;
}

export interface RuleSettings {
  disabled: string[];
  enabled: string[];
  exemptRegenerable: boolean;
  /** M3 wave 1 (C3c), not yet written or read: hold a command whose program is unknown. */
  holdUnknownPrograms?: boolean;
  /** M3 wave 1 (C3c), not yet written or read: programs the user trusts in this project. */
  trustedPrograms?: TrustedProgram[];
}

export interface ActiveRules {
  rulesVersion: string;
  rules: readonly RuleDef[];
  file: RuleFile;
  settings: RuleSettings;
}

export interface Finding {
  ruleId: string;
  clauseIndex: number;
  why: string;
  call: NormalCall | null;
  exempt?: 'regenerable';
}

export interface Analysis {
  verdict: Verdict;
  findings: Finding[];
  calls: NormalCall[];
  labels: ('location-unknown' | 'hidden-characters')[];
  hidden: HiddenChar[];
  commandSha256: string;
  redacted: string;
  rulesVersion: string;
}

/** Git facts the detector asks for; null means git failed. */
export interface DetectorGit {
  hasTrackedBelow(cwd: string, path: string): Promise<boolean | null>;
  currentBranch(
    cwd: string,
  ): Promise<{ kind: 'branch'; name: string } | { kind: 'detached' } | null>;
  upstreamBranch(cwd: string, branch: string): Promise<string | null>;
  pushDefault(cwd: string): Promise<string | null>;
  aliases(cwd: string): Promise<Record<string, string> | null>;
  /**
   * The repository's `push.pushOption` values (one read-only `git config --get-all`, M3 wave 1
   * C1); `unreadable` when git failed or timed out.
   */
  pushOptions(cwd: string): Promise<string[] | 'unreadable'>;
}

/** The file system calls the detector makes; Node's `fs/promises` by default. */
export interface DetectorFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }>;
  realpath(path: string): Promise<string>;
}

export interface DetectorDeps {
  reader: ReaderDeps;
  git: DetectorGit;
  rules: ActiveRules;
  /** The app: project default branch and the session's PR target; the helper: context.json. */
  protectedBranches(input: ClassifyInput): Promise<readonly string[]>;
  secretPaths: { home: string; secretDir: string };
  selfConfigRoots: { home: string; dataDir: string; stateDir: string };
  /**
   * The stored `gh` or `glab` aliases, read from their files (`readProviderAliases`, M3 wave 1
   * C1); `unreadable` when a file exists but cannot be read or parsed, is on a network path or
   * takes too long.
   */
  providerAliases(program: 'gh' | 'glab'): Promise<Record<string, string> | 'unreadable'>;
  fs?: DetectorFs;
}
