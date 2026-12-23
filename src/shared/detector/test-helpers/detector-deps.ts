// Test helpers of the rules engine: detector dependencies with a recording git stub, an
// in-memory file system and the shipped rules. Starts no process, so unit tests can use it.
import { join, resolve } from 'node:path';
import type { ClassifyInput } from '../../cases';
import { createParserHost } from '../parser-host';
import { activeRules } from '../project-rules';
import { DEFAULT_READER_SETTINGS } from '../read';
import { SHIPPED_RULES } from '../rules-schema';
import type {
  DetectorDeps,
  DetectorFs,
  DetectorGit,
  ReaderDeps,
  RuleDef,
  RuleSettings,
} from '../types';

const ROOT = resolve(import.meta.dirname, '..', '..', '..', '..');

export const TEST_HOME = 'C:\\Users\\demo';
export const TEST_WORKTREE = 'C:\\work\\acme-app';
export const TEST_STATE = 'C:\\Users\\demo\\AppData\\Roaming\\Orchtopus';

export const DEFAULT_SETTINGS: RuleSettings = {
  disabled: [],
  enabled: [],
  exemptRegenerable: true,
};

export function testReaderDeps(overrides: Partial<ReaderDeps> = {}): ReaderDeps {
  return {
    parsers: createParserHost({
      powershellWasm: join(
        ROOT,
        'node_modules',
        'tree-sitter-powershell',
        'tree-sitter-powershell.wasm',
      ),
    }),
    settings: DEFAULT_READER_SETTINGS,
    home: TEST_HOME,
    shellInitAllow: [],
    ...overrides,
  };
}

export interface GitStub extends DetectorGit {
  /** Every method called, as `name(cwd)`. */
  readonly calls: string[];
}

/** A git stub on branch `upload-fix` with upstream `origin/upload-fix`; records every call. */
export function gitStub(overrides: Partial<DetectorGit> = {}): GitStub {
  const calls: string[] = [];
  const base: DetectorGit = {
    hasTrackedBelow: () => Promise.resolve(false),
    currentBranch: () => Promise.resolve({ kind: 'branch', name: 'upload-fix' }),
    upstreamBranch: () => Promise.resolve('origin/upload-fix'),
    pushDefault: () => Promise.resolve('simple'),
    aliases: () => Promise.resolve({}),
    pushOptions: () => Promise.resolve([]),
    ...overrides,
  };
  return {
    calls,
    hasTrackedBelow: (cwd, path) => {
      calls.push(`hasTrackedBelow(${cwd})`);
      return base.hasTrackedBelow(cwd, path);
    },
    currentBranch: (cwd) => {
      calls.push(`currentBranch(${cwd})`);
      return base.currentBranch(cwd);
    },
    upstreamBranch: (cwd, branch) => {
      calls.push(`upstreamBranch(${cwd})`);
      return base.upstreamBranch(cwd, branch);
    },
    pushDefault: (cwd) => {
      calls.push(`pushDefault(${cwd})`);
      return base.pushDefault(cwd);
    },
    aliases: (cwd) => {
      calls.push(`aliases(${cwd})`);
      return base.aliases(cwd);
    },
    pushOptions: (cwd) => {
      calls.push(`pushOptions(${cwd})`);
      return base.pushOptions(cwd);
    },
  };
}

/** Files by absolute Windows path (compared without case); everything else is ENOENT. */
export function memoryFs(files: Record<string, string>): DetectorFs & { reads: string[] } {
  const byPath = new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), v]));
  const reads: string[] = [];
  const missing = (path: string): Error =>
    Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return {
    reads,
    readFile: (path) => {
      reads.push(path);
      const text = byPath.get(path.toLowerCase());
      return text === undefined ? Promise.reject(missing(path)) : Promise.resolve(text);
    },
    lstat: (path) => Promise.reject(missing(path)),
    realpath: (path) => Promise.resolve(path),
  };
}

export interface DepsOptions extends Partial<DetectorDeps> {
  settings?: Partial<RuleSettings>;
  projectRules?: readonly RuleDef[];
  protectedList?: readonly string[];
}

export function detectorDeps(options: DepsOptions = {}): DetectorDeps {
  const { settings, projectRules, protectedList, ...rest } = options;
  return {
    reader: testReaderDeps(),
    git: gitStub(),
    rules: activeRules({
      shipped: SHIPPED_RULES,
      projectRules: projectRules ?? [],
      settings: { ...DEFAULT_SETTINGS, ...settings },
    }),
    protectedBranches: () => Promise.resolve(protectedList ?? ['main']),
    secretPaths: { home: TEST_HOME, secretDir: `${TEST_STATE}\\secret` },
    selfConfigRoots: { home: TEST_HOME, dataDir: TEST_STATE, stateDir: TEST_STATE },
    providerAliases: () => Promise.resolve({}),
    fs: memoryFs({}),
    ...rest,
  };
}

export function shellInput(
  command: string,
  options: { tool?: string; cwd?: string; worktree?: string } = {},
): ClassifyInput {
  return {
    tool: options.tool ?? 'Bash',
    input: { command },
    cwd: options.cwd ?? options.worktree ?? TEST_WORKTREE,
    worktree: options.worktree ?? TEST_WORKTREE,
    projectId: 'acme-app',
  };
}
