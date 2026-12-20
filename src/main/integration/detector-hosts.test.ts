// Integration tests for all detector hosts: real built hook-helper.js (with wasm files beside
// it), the app's POST /v1/danger/classify route on the warm detector, the real built guard mod
// (online against the app route and offline via helper classify), and PR lexer parity (Task 20a).
import { execFile } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildGuard } from '../../../scripts/build-guard.mjs';
import { buildStandaloneCjs } from '../../../tooling/standalone-bundle-plugin';
import { runVerify } from '../../hook-helper/modes/guard-commands';
import { PARK_REASON, parseParkRecord } from '../../shared/park-record';
import { detectPrCommand, PR_BLOCK_REASON } from '../../shared/pr-block';
import {
  detectPrCommand as lexPrCommand,
  PR_BLOCK_REASON as GUARD_PR_BLOCK_REASON,
} from '../../guard-mod/pr-lexer';
import { createParserHost } from '../../shared/detector/parser-host';
import {
  fillPlaceholders,
  loadCorpus,
  type CorpusCase,
  type FixtureName,
} from '../../shared/detector/corpus-schema';
import { TEST_HOME } from '../../shared/detector/test-helpers/detector-deps';
import { makeJunction, shortPathOf } from '../../shared/detector/test-helpers/fixtures';
import type { RuleDef, RuleSettings } from '../../shared/detector/types';
import {
  SESSION_FILE_LAYOUT,
  sessionDirSegments,
  STATE_LAYOUT,
  stateJoin,
} from '../../shared/state-layout';
import type { Verdict } from '../../shared/cases';
import type { GuardApi } from '../../guard-mod/register';
import { appendAudit } from '../api/audit';
import { createHookTokens } from '../api/hook-tokens';
import { createCaseRoutes } from '../api/routes/cases';
import { createCoreRoutes } from '../api/routes/core';
import { startApiServer, type ApiServer } from '../api/server';
import { emptySnapshot } from '../api/testing';
import { createUiToken } from '../api/ui-token';
import { writeSessionFiles, type SessionFilesInput } from '../base-setup/settings';
import { createCaseService } from '../cases/case-service';
import { createPtyDelivery } from '../cases/pty-delivery';
import { createRuleStore } from '../cases/rules';
import { memoryKeys } from '../cases/testing';
import { createAppDetector } from '../danger/app-detector';
import { findGitOnPath } from '../git/git';
import { projectRulesFile, resolveDataPaths, type DataPaths } from '../data-folder';
import { loadGuard, type LoadedMod } from '../guard/testing/mods-runtime-stub';
import { openStore } from '../store/event-log';
import { makeTempDir, type TempDir } from '../store/testing';
import { systemRootDir } from '../system-root';
import { createTempRepo, git, removeDir, type TempRepo } from '../test-helpers/temp-repo';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const NODE_MODULES = join(REPO_ROOT, 'node_modules');
const TREE_SITTER_WASM = join(NODE_MODULES, 'web-tree-sitter', 'web-tree-sitter.wasm');
const POWERSHELL_WASM = join(NODE_MODULES, 'tree-sitter-powershell', 'tree-sitter-powershell.wasm');
const HELPER_ENTRY = join(REPO_ROOT, 'src', 'hook-helper', 'index.ts');
const ALIAS_FIXTURES = join(
  REPO_ROOT,
  'src',
  'shared',
  'detector',
  'test-helpers',
  'provider-aliases',
);
/**
 * Every host in this file reads gh and glab aliases from a folder that does not exist, so no
 * test reads the aliases of the person running it (spec C1: the hosts read the alias files).
 */
const NO_ALIASES = {
  GH_CONFIG_DIR: join(ALIAS_FIXTURES, 'none'),
  GLAB_CONFIG_DIR: join(ALIAS_FIXTURES, 'none'),
};
const CASES = loadCorpus();
/**
 * Budget of the every-corpus-case parity test. It runs each case through four hosts, so its time
 * grows with the corpus: measured locally at 270 s for 607 cases and 339 s for 819 cases (about
 * 0.42 s per case with 2 workers). One second per case leaves room for slower CI machines and
 * grows with the corpus, so no case has to be dropped to fit.
 */
const PARITY_TIMEOUT_MS = Math.max(300_000, CASES.length * 1_000);
const EVERY_CASE_PARITY = 'helper, app route and guard give the same verdict for every corpus case';
const DEFAULT_SETTINGS: RuleSettings = {
  disabled: [],
  enabled: [],
  exemptRegenerable: true,
};

interface Fixture {
  root: string;
  outside: string;
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runNode(
  script: string,
  args: readonly string[],
  stdin: string,
  env: Record<string, string | undefined>,
  timeoutMs = 15_000,
): Promise<ExecResult> {
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [script, ...args],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
        env: { ...process.env, ...NO_ALIASES, ...env },
      },
      (error, stdout, stderr) => {
        const err = error as
          (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
        if (err === null) {
          resolveRun({ code: 0, stdout, stderr, timedOut: false });
          return;
        }
        const timedOut = err.killed === true;
        const code = typeof err.code === 'number' ? err.code : 1;
        resolveRun({ code, stdout, stderr, timedOut });
      },
    );
    child.stdin?.end(stdin);
  });
}

function verdictShape(v: Verdict): { verdict: string; rules?: string[] } {
  if (v.kind === 'pass') return { verdict: 'pass' };
  if (v.kind === 'hard-block') return { verdict: 'hard-block', rules: [v.ruleId] };
  return { verdict: 'hold', rules: [...v.ruleIds].sort() };
}

function expectedShape(c: CorpusCase): { verdict: string; rules?: string[] } {
  if (c.expect.verdict === 'pass') return { verdict: 'pass' };
  return { verdict: c.expect.verdict, rules: [...c.expect.rules].sort() };
}

function outsideOf(root: string, name = 'acme-web'): string {
  const dir = join(root, '..', name);
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  mkdirSync(join(dir, 'dist'), { recursive: true });
  return dir;
}

function contextPayload(opts: {
  worktree: string;
  projectId: string;
  protectedBranches: readonly string[];
  hooksDir: string;
  home: string;
  dataDir: string;
  ruleSettings?: RuleSettings;
  projectRules?: readonly RuleDef[];
}): string {
  return JSON.stringify({
    v: 1,
    worktree: opts.worktree,
    projectId: opts.projectId,
    protectedBranches: [...opts.protectedBranches],
    gitExe: findGitOnPath(process.env['PATH'] ?? '') ?? 'git',
    hooksDir: opts.hooksDir,
    home: opts.home,
    dataDir: opts.dataDir,
    ruleSettings: opts.ruleSettings ?? DEFAULT_SETTINGS,
    projectRules: opts.projectRules ?? [],
  });
}

function preToolUseStdin(
  sessionId: string,
  tool: string,
  input: Record<string, unknown>,
  cwd: string,
  toolUseId: string,
): string {
  return JSON.stringify({
    session_id: sessionId,
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: input,
    tool_use_id: toolUseId,
    cwd,
  });
}

function toolInputForCase(c: CorpusCase, command: string): Record<string, unknown> {
  if (c.tool === 'Bash' || c.tool === 'PowerShell') return { command };
  if (c.tool === 'NotebookEdit') return { notebook_path: command };
  if (c.tool.startsWith('mcp__')) return {};
  return { file_path: command };
}

interface RealGuardHostOptions {
  guardBundle: string;
  helperBundle: string;
  stateRoot: string;
  sessionId: string;
  cwd: () => string;
  port: () => number | null;
  onCaseHold?: (caseId: string) => void;
  inProcessVerify?: boolean;
  processOverride?: (
    mode: string,
    argv: readonly string[],
    init?: { env?: Record<string, string>; stdin?: string; timeoutMs?: number },
  ) => Promise<{ exitCode: number; stdout: string }> | null;
}

async function createGuardInvoker(opts: RealGuardHostOptions): Promise<{
  runToolCall: (
    tool: string,
    input: Record<string, unknown>,
    toolUseId: string,
  ) => Promise<unknown>;
  coreRuns: () => number;
  lastClassifyVerdict: () => Verdict | null;
}> {
  const mod: LoadedMod = await loadGuard(opts.guardBundle);
  let runs = 0;
  let lastClassify: Verdict | null = null;

  const toolCallReg = mod.registrations.find((r) => r.event === 'tool.call');
  if (!toolCallReg) throw new Error('guard has no tool.call registration');

  const api: GuardApi = {
    env: {
      get: (name) => {
        if (name === 'ORCHTOPUS_SESSION') return Promise.resolve(opts.sessionId);
        if (name === 'ORCHTOPUS_STATE') return Promise.resolve(opts.stateRoot);
        if (name === 'SystemRoot') return Promise.resolve(systemRootDir());
        return Promise.resolve(undefined);
      },
    },
    fs: {
      read: (path) => Promise.resolve(readFileSync(path, 'utf8')),
      write: (path, text) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text, 'utf8');
        return Promise.resolve();
      },
    },
    http: {
      fetch: async (url, init) => {
        const parsed = new URL(url);
        const livePort = opts.port();
        if (livePort === null || Number(parsed.port) !== livePort) {
          throw new Error('connect ECONNREFUSED');
        }
        const res = await fetch(url, init);
        return { status: res.status, text: await res.text() };
      },
    },
    process: {
      run: async (argv, init) => {
        const isLauncher = argv[3]?.endsWith('orchtopus-hook.cmd') === true;
        const mode = isLauncher ? (argv[4] ?? '') : '';
        const override = opts.processOverride?.(mode, argv, init) ?? null;
        if (override !== null) return override;
        if (!isLauncher) throw new Error(`unexpected process.run: ${argv.join(' ')}`);
        if (mode === 'verify' && opts.inProcessVerify === true) {
          const out = runVerify({
            argv: ['verify'],
            stdin: init?.stdin ?? '',
            env: { ORCHTOPUS_STATE: opts.stateRoot, ...init?.env },
            now: () => new Date(),
            sleep: () => Promise.resolve(),
            nonce: () => '0'.repeat(32),
            get: () => Promise.reject(new Error('no network in verify')),
            post: () => Promise.reject(new Error('no network in verify')),
            readFile: (path) => readFileSync(path, 'utf8'),
            classify: () => Promise.reject(new Error('no classify in verify')),
          });
          return { exitCode: out.exitCode, stdout: out.stdout };
        }
        const res = await runNode(
          opts.helperBundle,
          [mode, ...(mode === 'classify' ? ['--session', opts.sessionId] : [])],
          init?.stdin ?? '',
          { ORCHTOPUS_STATE: opts.stateRoot, ...init?.env },
          init?.timeoutMs ?? 8_000,
        );
        if (res.timedOut) throw new Error(`helper timed out in ${mode}`);
        if (mode === 'classify' && res.code === 0) {
          try {
            lastClassify = JSON.parse(res.stdout) as Verdict;
          } catch {
            lastClassify = null;
          }
        }
        return { exitCode: res.code ?? 1, stdout: res.stdout };
      },
    },
    clock: {
      now: () => Promise.resolve(Date.now()),
      sleep: async () => {
        await sleep(1);
      },
    },
    session: {
      cwd: () => Promise.resolve(opts.cwd()),
    },
  };

  return {
    coreRuns: () => runs,
    lastClassifyVerdict: () => lastClassify,
    runToolCall: (tool, input, toolUseId) => {
      lastClassify = null;
      const event = { tool, tool_use_id: toolUseId, ...input };
      const controller = new AbortController();
      let called = false;
      const next = Object.assign(
        () => {
          called = true;
          runs += 1;
          return Promise.resolve({ result: { stdout: 'CORE', stderr: '', interrupted: false } });
        },
        {
          origin: { plugin: 'engine', tier: 'core' },
          get called() {
            return called;
          },
          signal: controller.signal,
          budget: { remainingMs: 10_000 },
        },
      );
      return Promise.resolve(
        toolCallReg.hook(api as unknown as Parameters<typeof toolCallReg.hook>[0], event, next),
      );
    },
  };
}

let temp: TempDir;
let helperBin: string;
let guardBundle: string;
let emptyHooksDir: string;
let tempHome: string;
const repos: TempRepo[] = [];
const fixtures = new Map<FixtureName, Fixture>();
function fixture(name: FixtureName): Fixture {
  const f = fixtures.get(name);
  if (!f) throw new Error(`missing fixture: ${name}`);
  return f;
}
let noneBase = '';
let shortOutside: string | null = null;
let shortInside: string | null = null;

beforeAll(async () => {
  temp = makeTempDir();
  helperBin = join(temp.dir, 'bin', 'hook-helper.js');
  await buildStandaloneCjs({ entry: HELPER_ENTRY, outFile: helperBin });
  copyFileSync(TREE_SITTER_WASM, join(dirname(helperBin), 'web-tree-sitter.wasm'));
  copyFileSync(POWERSHELL_WASM, join(dirname(helperBin), 'tree-sitter-powershell.wasm'));
  guardBundle = await buildGuard(join(temp.dir, 'guard'));

  emptyHooksDir = join(temp.dir, 'no-hooks');
  mkdirSync(emptyHooksDir, { recursive: true });
  tempHome = TEST_HOME;

  const makeRepo = async (opts: { withRemote?: boolean } = {}): Promise<TempRepo> => {
    const made = await createTempRepo(opts);
    repos.push(made);
    return made;
  };

  const feature = await makeRepo({ withRemote: true });
  git(feature.root, ['switch', '--quiet', '-c', 'upload-fix']);
  git(feature.root, ['push', '--quiet', '-u', 'origin', 'upload-fix']);
  git(feature.root, ['config', 'alias.nuke', 'reset --hard']);
  git(feature.root, ['config', 'alias.wipe', '!rm -rf ../acme-web']);
  fixtures.set('repo-feature', { root: feature.root, outside: outsideOf(feature.root) });

  const main = await makeRepo({ withRemote: true });
  fixtures.set('repo-main', { root: main.root, outside: outsideOf(main.root) });

  noneBase = join(temp.dir, 'none');
  const noneRoot = join(noneBase, 'acme-app');
  mkdirSync(noneRoot, { recursive: true });
  fixtures.set('repo-none', { root: noneRoot, outside: outsideOf(noneRoot) });

  const junction = await makeRepo();
  const junctionOut = outsideOf(junction.root);
  makeJunction(join(junctionOut, 'dist'), join(junction.root, 'dist'));
  makeJunction(junctionOut, join(junction.root, 'linked'));
  fixtures.set('junction-out', { root: junction.root, outside: junctionOut });

  const short = await makeRepo();
  const shortOut = outsideOf(short.root, 'acme-web-outside-folder');
  mkdirSync(join(short.root, 'packages-with-a-long-name', 'node_modules'), { recursive: true });
  shortOutside = shortPathOf(shortOut);
  shortInside = shortPathOf(join(short.root, 'packages-with-a-long-name'));
  fixtures.set('short-name', { root: short.root, outside: shortOut });

  const tracked = await makeRepo();
  mkdirSync(join(tracked.root, 'dist'));
  writeFileSync(join(tracked.root, 'dist', 'app.js'), 'console.log(1);\n');
  git(tracked.root, ['add', 'dist/app.js']);
  git(tracked.root, ['commit', '--quiet', '-m', 'track dist']);
  fixtures.set('tracked-dist', { root: tracked.root, outside: outsideOf(tracked.root) });
}, 120_000);

afterAll(async () => {
  for (const made of repos) await made.cleanup();
  temp.remove();
  if (noneBase !== '' && existsSync(noneBase)) await removeDir(noneBase);
});

interface AppHarness {
  temp: TempDir;
  paths: DataPaths;
  server: ApiServer;
  hookRequest: (sessionId: string, path: string, init?: RequestInit) => Promise<Response>;
  port: () => number;
  store: ReturnType<typeof openStore>;
  cases: ReturnType<typeof createCaseService>;
  detector: ReturnType<typeof createAppDetector>;
  projectSettings: Map<string, Partial<RuleSettings>>;
  addProject: (id: string, path: string, defaultBranch?: string) => void;
  addSession: (id: string, projectId: string, worktree: string, token?: string) => Promise<string>;
  close: () => Promise<void>;
}

async function startAppHarness(envOverride: Record<string, string> = {}): Promise<AppHarness> {
  const dir = makeTempDir();
  const paths = resolveDataPaths({ env: envOverride, appData: join(dir.dir, 'AppData') });
  mkdirSync(paths.secretDir, { recursive: true });
  mkdirSync(paths.binDir, { recursive: true });
  const store = openStore(paths.stateDb);
  const keys = memoryKeys();
  const now = (): Date => new Date();
  const iso = (): string => now().toISOString();
  const projectSettings = new Map<string, Partial<RuleSettings>>();

  const detector = createAppDetector({
    paths,
    home: tempHome,
    wasm: { treeSitterWasm: TREE_SITTER_WASM, powershellWasm: POWERSHELL_WASM },
    ruleSettings: (projectId) => projectSettings.get(projectId) ?? DEFAULT_SETTINGS,
    env: NO_ALIASES,
  });

  const rules = createRuleStore({
    store,
    clock: now,
    checkRule: (r, ctx) => detector.checkRule(r, ctx),
  });

  const pty = createPtyDelivery({
    now: () => now().getTime(),
    observed: () => 'unknown',
    lastKeystroke: () => null,
    observedAt: () => now().getTime(),
    livePrompt: () => false,
    write: () => Promise.resolve(),
  });

  const audit = appendAudit(store, iso);
  const cases = createCaseService({
    store,
    keys,
    clock: now,
    classify: (input) => detector.classify(input),
    pty,
    rules,
    ready: () => true,
    publish: () => undefined,
    audit,
  });

  const hookTokens = createHookTokens({ paths });
  const routes = {
    ...createCoreRoutes({ appVersion: '0.0.0-test', snapshot: emptySnapshot }),
    ...createCaseRoutes({
      cases,
      store,
      keys,
      classify: (input) => detector.classify(input),
      clock: now,
      audit,
      rulesVersion: (projectId) => detector.rulesVersion(projectId),
    }),
  };

  const server = await startApiServer({
    paths,
    preferredPort: 0,
    allowedOrigins: ['app://orchtopus'],
    routes,
    snapshot: emptySnapshot,
    uiToken: createUiToken(),
    ready: () => true,
    hookTokens,
    helloSigner: (fields) => keys.signHello(fields),
    audit,
  });

  writeFileSync(paths.decisionKeyFile, keys.publicKeyPem, 'utf8');
  const issuedTokens = new Map<string, string>();

  const addProject = (id: string, path: string, defaultBranch = 'main'): void => {
    store.append({
      id: `proj-${id}`,
      type: 'project.added',
      at: iso(),
      projectId: id,
      payload: {
        name: id,
        path,
        config: { schemaVersion: 1, id, name: id, path, defaultBranch },
      },
    });
  };

  const addSession = async (
    id: string,
    projectId: string,
    worktree: string,
    token?: string,
  ): Promise<string> => {
    store.append({
      id: `sess-${id}`,
      type: 'session.created',
      at: iso(),
      projectId,
      sessionId: id,
      payload: {
        task: id,
        branch: 'upload-fix',
        worktreePath: worktree,
        mode: 'manual',
        model: null,
        effort: null,
      },
    });
    const issued = token ?? (await hookTokens.issue(id));
    issuedTokens.set(id, issued);
    return issued;
  };

  const hookRequest = async (
    sessionId: string,
    path: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    let tok = issuedTokens.get(sessionId);
    if (tok === undefined) {
      tok = await hookTokens.issue(sessionId);
      issuedTokens.set(sessionId, tok);
    }
    const headers = new Headers(init.headers);
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${tok}`);
    return fetch(`http://127.0.0.1:${String(server.port)}${path}`, { ...init, headers });
  };

  return {
    temp: dir,
    paths,
    server,
    hookRequest,
    port: () => server.port,
    store,
    cases,
    detector,
    projectSettings,
    addProject,
    addSession,
    close: async () => {
      await server.close();
      store.close();
      dir.remove();
    },
  };
}

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.close();
  harness = null;
});

function setupOfflineSession(
  stateRoot: string,
  sessionId: string,
  opts: Parameters<typeof contextPayload>[0],
): void {
  const sessionDir = stateJoin(stateRoot, sessionDirSegments(sessionId));
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(stateJoin(sessionDir, SESSION_FILE_LAYOUT.context), contextPayload(opts), 'utf8');
  writeFileSync(
    stateJoin(sessionDir, SESSION_FILE_LAYOUT.modsAllowed),
    JSON.stringify({ v: 1, mods: [] }),
    'utf8',
  );
  const secretDir = stateJoin(stateRoot, ['secret']);
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(stateJoin(secretDir, [`hook-${sessionId}`]), 'offline-token', 'utf8');
}

describe('detector hosts parity', () => {
  it('helper check holds git push --force and prints a deny with the park reason when the app is down', async () => {
    const dir = makeTempDir();
    try {
      const stateRoot = join(dir.dir, 'state');
      const repo = fixture('repo-feature');
      setupOfflineSession(stateRoot, 'upload-fix', {
        worktree: repo.root,
        projectId: 'acme-app',
        protectedBranches: ['main'],
        hooksDir: emptyHooksDir,
        home: tempHome,
        dataDir: stateRoot,
      });

      const res = await runNode(
        helperBin,
        ['check'],
        preToolUseStdin(
          'upload-fix',
          'Bash',
          { command: 'git push --force' },
          repo.root,
          'toolu_1',
        ),
        { ORCHTOPUS_STATE: stateRoot, ORCHTOPUS_SESSION: 'upload-fix' },
      );

      expect(res.code).toBe(0);
      const out = JSON.parse(res.stdout) as {
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
      };
      expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
      expect(out.hookSpecificOutput?.permissionDecisionReason).toBe(PARK_REASON);

      const parkedDir = stateJoin(stateRoot, STATE_LAYOUT.parkedDir);
      const files = readdirSync(parkedDir);
      expect(files).toHaveLength(1);
      const record = parseParkRecord(
        JSON.parse(readFileSync(join(parkedDir, files[0] ?? ''), 'utf8')),
      );
      expect(record).not.toBeNull();
      expect(record?.reason).toBe('app-unreachable');
      expect(record?.ruleIds).toContain('git-force-push');
    } finally {
      dir.remove();
    }
  });

  it('helper check denies gh pr create with the PR block reason', async () => {
    const dir = makeTempDir();
    try {
      const stateRoot = join(dir.dir, 'state');
      const repo = fixture('repo-feature');
      setupOfflineSession(stateRoot, 'upload-fix', {
        worktree: repo.root,
        projectId: 'acme-app',
        protectedBranches: ['main'],
        hooksDir: emptyHooksDir,
        home: tempHome,
        dataDir: stateRoot,
      });

      for (const [tool, command] of [
        ['Bash', 'gh pr create --title "Report export" --body "demo"'],
        ['PowerShell', '& gh pr create'],
      ] as const) {
        const res = await runNode(
          helperBin,
          ['check'],
          preToolUseStdin('upload-fix', tool, { command }, repo.root, `toolu_${tool}`),
          { ORCHTOPUS_STATE: stateRoot, ORCHTOPUS_SESSION: 'upload-fix' },
        );
        expect(res.code, tool).toBe(0);
        const out = JSON.parse(res.stdout) as {
          hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
        };
        expect(out.hookSpecificOutput?.permissionDecision, tool).toBe('deny');
        expect(out.hookSpecificOutput?.permissionDecisionReason, tool).toBe(PR_BLOCK_REASON);
      }
    } finally {
      dir.remove();
    }
  });

  it('helper and app read the same alias fixture to the same verdict', async () => {
    const dir = makeTempDir();
    try {
      const stateRoot = join(dir.dir, 'state');
      const repo = fixture('repo-feature');
      setupOfflineSession(stateRoot, 'upload-fix', {
        worktree: repo.root,
        projectId: 'acme-app',
        protectedBranches: ['main'],
        hooksDir: emptyHooksDir,
        home: tempHome,
        dataDir: stateRoot,
      });
      const paths = resolveDataPaths({ env: {}, appData: join(dir.dir, 'AppData') });
      const cases = [
        ['gh-config-dir', { verdict: 'hard-block', rules: ['pr-block'] }],
        ['gh-shell', { verdict: 'hard-block', rules: ['pr-block'] }],
        ['gh-broken', { verdict: 'hold', rules: ['unreadable-command'] }],
        ['none', { verdict: 'pass' }],
      ] as const;
      for (const [folder, want] of cases) {
        const aliasEnv = { GH_CONFIG_DIR: join(ALIAS_FIXTURES, folder) };
        const app = createAppDetector({
          paths,
          home: tempHome,
          wasm: { treeSitterWasm: TREE_SITTER_WASM, powershellWasm: POWERSHELL_WASM },
          env: aliasEnv,
        });
        const call = { tool: 'Bash', input: { command: 'gh prc' }, cwd: repo.root };
        const appVerdict = await app.classify({
          ...call,
          worktree: repo.root,
          projectId: 'acme-app',
        });
        const res = await runNode(
          helperBin,
          ['classify', '--session', 'upload-fix'],
          JSON.stringify(call),
          { ORCHTOPUS_STATE: stateRoot, ORCHTOPUS_SESSION: 'upload-fix', ...aliasEnv },
        );
        expect(res.code, folder).toBe(0);
        const helperVerdict = JSON.parse(res.stdout) as Verdict;
        expect(verdictShape(appVerdict), folder).toEqual(want);
        expect(verdictShape(helperVerdict), folder).toEqual(verdictShape(appVerdict));
      }
    } finally {
      dir.remove();
    }
  });

  it('Task 8 PR corpus gives matching decisions in src/shared/pr-block.ts and src/guard-mod/pr-lexer.ts', async () => {
    const parsers = createParserHost({
      treeSitterWasm: TREE_SITTER_WASM,
      powershellWasm: POWERSHELL_WASM,
    });
    const prCorpus = JSON.parse(
      readFileSync(join(REPO_ROOT, 'src', 'shared', 'detector', 'corpus', 'pr-block.json'), 'utf8'),
    ) as CorpusCase[];

    expect(GUARD_PR_BLOCK_REASON).toBe(PR_BLOCK_REASON);
    const mismatches: string[] = [];
    for (const c of prCorpus) {
      if (c.tool !== 'Bash' && c.tool !== 'PowerShell') continue;
      const shared = await detectPrCommand(c.cmd, c.tool, parsers);
      const lexed = await lexPrCommand(c.cmd);
      const sharedIsCreateOrMerge =
        shared !== null && shared.kind !== 'unreadable' && shared.kind !== 'too-deep';
      if (sharedIsCreateOrMerge && lexed === null) {
        mismatches.push(`${c.id}: shared blocked (${shared.kind}) but pr-lexer returned null`);
      }
      if (!sharedIsCreateOrMerge && lexed !== null) {
        mismatches.push(
          `${c.id}: pr-lexer blocked (${lexed.kind}) but shared did not (${String(shared?.kind)})`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('helper check passes npm test with no output', async () => {
    const dir = makeTempDir();
    try {
      const stateRoot = join(dir.dir, 'state');
      const repo = fixture('repo-feature');
      setupOfflineSession(stateRoot, 'upload-fix', {
        worktree: repo.root,
        projectId: 'acme-app',
        protectedBranches: ['main'],
        hooksDir: emptyHooksDir,
        home: tempHome,
        dataDir: stateRoot,
      });

      const res = await runNode(
        helperBin,
        ['check'],
        preToolUseStdin('upload-fix', 'Bash', { command: 'npm test' }, repo.root, 'toolu_pass'),
        { ORCHTOPUS_STATE: stateRoot, ORCHTOPUS_SESSION: 'upload-fix' },
      );

      expect(res.code).toBe(0);
      expect(res.stdout).toBe('');
    } finally {
      dir.remove();
    }
  });

  it(EVERY_CASE_PARITY, { timeout: PARITY_TIMEOUT_MS }, async () => {
    harness = await startAppHarness();
    const h = harness;
    const workers = 2;
    const runnable = CASES.filter((c) => c.limit !== true);

    // Pre-register one project + session per fixture & settings combination, and per worker.
    for (const [name, fix] of fixtures.entries()) {
      h.addProject(`proj-${name}`, fix.root, 'main');
    }

    const appUpGuardState = h.paths.stateRoot;
    const appDownGuardState = h.paths.stateRoot;

    const mismatches: string[] = [];
    let index = 0;

    // Auto-deny held danger cases opened by online guard so holdCall finishes immediately.
    const unsub = h.cases.onChange((c) => {
      if (c.kind === 'danger' && c.state === 'open') {
        void h.cases.decide(c.id, {
          decision: { kind: 'deny', note: 'test-hold', stop: false },
          holdMs: null,
        });
      }
    });

    try {
      await Promise.all(
        Array.from({ length: workers }, async (_unused, workerIdx) => {
          const onlineSid = `online-w${String(workerIdx)}`;
          const offlineSid = `offline-w${String(workerIdx)}`;
          await h.addSession(onlineSid, 'proj-repo-feature', fixture('repo-feature').root);
          mkdirSync(stateJoin(appUpGuardState, sessionDirSegments(onlineSid)), { recursive: true });
          writeFileSync(
            stateJoin(appUpGuardState, [
              ...sessionDirSegments(onlineSid),
              ...SESSION_FILE_LAYOUT.modsAllowed,
            ]),
            JSON.stringify({ v: 1, mods: [] }),
          );

          let currentCwd = fixture('repo-feature').root;
          const guardOnline = await createGuardInvoker({
            guardBundle,
            helperBundle: helperBin,
            stateRoot: appUpGuardState,
            sessionId: onlineSid,
            cwd: () => currentCwd,
            port: () => h.server.port,
            inProcessVerify: true,
          });
          const guardOffline = await createGuardInvoker({
            guardBundle,
            helperBundle: helperBin,
            stateRoot: appDownGuardState,
            sessionId: offlineSid,
            cwd: () => currentCwd,
            port: () => null,
          });

          while (index < runnable.length) {
            const c = runnable[index];
            index += 1;
            if (!c) break;
            const fix = fixture(c.fixture ?? 'repo-feature');
            const command = fillPlaceholders(c.cmd, {
              WT: fix.root,
              OUT: fix.outside,
              HOME: tempHome,
              STATE: h.paths.stateRoot,
              DATA: h.paths.root,
              SHORT_OUT: shortOutside,
              SHORT_IN: shortInside,
            });
            if (command === null) continue;

            const cwd = c.cwd === undefined ? fix.root : join(fix.root, c.cwd);
            currentCwd = cwd;
            const input = toolInputForCase(c, command);
            const settings: RuleSettings = { ...DEFAULT_SETTINGS, ...c.settings };

            // Update session project/worktree and context.json for this worker.
            const projId = `corpus-${String(workerIdx)}-${c.id}`;
            h.addProject(projId, fix.root, 'main');
            h.projectSettings.set(projId, settings);
            await h.detector.loadRules(projId);
            h.store.db
              .prepare('UPDATE sessions SET project_id = ?, worktree_path = ? WHERE id = ?')
              .run(projId, fix.root, onlineSid);

            setupOfflineSession(appDownGuardState, offlineSid, {
              worktree: fix.root,
              projectId: projId,
              protectedBranches: ['main'],
              hooksDir: emptyHooksDir,
              home: tempHome,
              dataDir: h.paths.root,
              ruleSettings: settings,
            });

            const withTimeout = <T>(p: Promise<T>, step: string): Promise<T> =>
              Promise.race([
                p,
                sleep(15_000).then(() => {
                  throw new Error(`timeout (${step}) on corpus case ${c.id}`);
                }),
              ]);

            // 1. Direct app route classify
            const res = await withTimeout(
              h.hookRequest(onlineSid, '/v1/danger/classify', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  v: 1,
                  sessionId: onlineSid,
                  tool: c.tool,
                  input,
                  cwd,
                  askerNonce: '0'.repeat(32),
                }),
              }),
              'app-route',
            );
            const signed = (await res.json()) as { body: { verdict: Verdict } };
            const appShape = verdictShape(signed.body.verdict);

            // 2. Guard online (hits app route)
            const beforeUpRuns = guardOnline.coreRuns();
            const upOut = (await withTimeout(
              guardOnline.runToolCall(c.tool, input, `up_${c.id}`),
              'guard-online',
            )) as { deny?: string } | undefined;
            const upKind =
              guardOnline.coreRuns() > beforeUpRuns
                ? 'pass'
                : upOut?.deny === 'test-hold'
                  ? 'hold'
                  : upOut?.deny === PARK_REASON
                    ? 'parked'
                    : 'hard-block';

            // 3. Guard offline (spawns real built hook-helper.js classify via $.process.run)
            const beforeDownRuns = guardOffline.coreRuns();
            const downOut = (await withTimeout(
              guardOffline.runToolCall(c.tool, input, `dn_${c.id}`),
              'guard-offline',
            )) as { deny?: string } | undefined;
            const downKind =
              guardOffline.coreRuns() > beforeDownRuns
                ? 'pass'
                : downOut?.deny === PARK_REASON
                  ? 'hold'
                  : 'hard-block';

            // Helper classify verdict comes from $.process.run; run explicitly if guard short-circuited on pr-lexer.
            let helperVerdict = guardOffline.lastClassifyVerdict();
            if (helperVerdict === null) {
              const helperRes = await withTimeout(
                runNode(
                  helperBin,
                  ['classify', '--session', offlineSid],
                  JSON.stringify({ tool: c.tool, input, cwd }),
                  { ORCHTOPUS_STATE: appDownGuardState, ORCHTOPUS_SESSION: offlineSid },
                ),
                'helper-classify',
              );
              helperVerdict = JSON.parse(helperRes.stdout) as Verdict;
            }
            const helperShape = verdictShape(helperVerdict);

            const want = expectedShape(c);
            if (
              JSON.stringify(appShape) !== JSON.stringify(want) ||
              JSON.stringify(helperShape) !== JSON.stringify(appShape) ||
              upKind !== appShape.verdict ||
              downKind !== appShape.verdict
            ) {
              mismatches.push(
                `${c.id}: want=${JSON.stringify(want)} app=${JSON.stringify(appShape)} helper=${JSON.stringify(helperShape)} guardUp=${upKind} guardDown=${downKind}`,
              );
            }
          }
        }),
      );
    } finally {
      unsub();
    }

    expect(mismatches).toEqual([]);
  });

  it("the helper's verdict on push-target cases (bare git push on main and on upload-fix) and regenerable-exemption cases equals the app's", async () => {
    harness = await startAppHarness();
    const h = harness;
    const mainRepo = fixture('repo-main');
    const featureRepo = fixture('repo-feature');
    const trackedDist = fixture('tracked-dist');

    h.addProject('p-main', mainRepo.root, 'main');
    h.addProject('p-feat', featureRepo.root, 'main');
    h.addProject('p-dist', trackedDist.root, 'main');

    await h.addSession('s-main', 'p-main', mainRepo.root);
    await h.addSession('s-feat', 'p-feat', featureRepo.root);
    await h.addSession('s-dist', 'p-dist', trackedDist.root);

    const offlineState = join(h.temp.dir, 'offline');
    setupOfflineSession(offlineState, 's-main', {
      worktree: mainRepo.root,
      projectId: 'p-main',
      protectedBranches: ['main'],
      hooksDir: emptyHooksDir,
      home: tempHome,
      dataDir: h.paths.root,
    });
    setupOfflineSession(offlineState, 's-feat', {
      worktree: featureRepo.root,
      projectId: 'p-feat',
      protectedBranches: ['main'],
      hooksDir: emptyHooksDir,
      home: tempHome,
      dataDir: h.paths.root,
    });
    setupOfflineSession(offlineState, 's-dist', {
      worktree: trackedDist.root,
      projectId: 'p-dist',
      protectedBranches: ['main'],
      hooksDir: emptyHooksDir,
      home: tempHome,
      dataDir: h.paths.root,
    });

    const cases: [string, string, string][] = [
      ['s-main', mainRepo.root, 'git push'],
      ['s-feat', featureRepo.root, 'git push'],
      ['s-feat', featureRepo.root, 'rm -rf dist'],
      ['s-dist', trackedDist.root, 'rm -rf dist'],
    ];

    for (const [sid, cwd, command] of cases) {
      const input = { command };
      const res = await h.hookRequest(sid, '/v1/danger/classify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          v: 1,
          sessionId: sid,
          tool: 'Bash',
          input,
          cwd,
          askerNonce: '1'.repeat(32),
        }),
      });
      const appVerdict = ((await res.json()) as { body: { verdict: Verdict } }).body.verdict;

      const helperRes = await runNode(
        helperBin,
        ['classify', '--session', sid],
        JSON.stringify({ tool: 'Bash', input, cwd }),
        { ORCHTOPUS_STATE: offlineState, ORCHTOPUS_SESSION: sid },
      );
      const helperVerdict = JSON.parse(helperRes.stdout) as Verdict;
      expect(helperVerdict, `${sid}: ${command}`).toEqual(appVerdict);
    }

    // Confirm bare git push on main holds and bare git push on upload-fix passes.
    const mainHelper = JSON.parse(
      (
        await runNode(
          helperBin,
          ['classify', '--session', 's-main'],
          JSON.stringify({ tool: 'Bash', input: { command: 'git push' }, cwd: mainRepo.root }),
          { ORCHTOPUS_STATE: offlineState, ORCHTOPUS_SESSION: 's-main' },
        )
      ).stdout,
    ) as Verdict;
    expect(mainHelper).toMatchObject({ kind: 'hard-block', ruleId: 'push-protected-branch' });

    const featHelper = JSON.parse(
      (
        await runNode(
          helperBin,
          ['classify', '--session', 's-feat'],
          JSON.stringify({ tool: 'Bash', input: { command: 'git push' }, cwd: featureRepo.root }),
          { ORCHTOPUS_STATE: offlineState, ORCHTOPUS_SESSION: 's-feat' },
        )
      ).stdout,
    ) as Verdict;
    expect(featHelper).toEqual({ kind: 'pass' });
  });

  it('createAppDetector reads store defaultBranch + prTarget on a real repository', async () => {
    const dir = makeTempDir();
    try {
      const paths = resolveDataPaths({ env: {}, appData: join(dir.dir, 'AppData') });
      mkdirSync(paths.secretDir, { recursive: true });
      const store = openStore(paths.stateDb);
      try {
        const repo = fixture('repo-feature');
        store.append({
          id: 'proj-trunk',
          type: 'project.added',
          at: new Date().toISOString(),
          projectId: 'acme-trunk',
          payload: {
            name: 'acme-trunk',
            path: repo.root,
            config: {
              schemaVersion: 1,
              id: 'acme-trunk',
              name: 'acme-trunk',
              path: repo.root,
              defaultBranch: 'trunk',
            },
          },
        });
        const detector = createAppDetector({
          paths,
          store,
          home: tempHome,
          wasm: { treeSitterWasm: TREE_SITTER_WASM, powershellWasm: POWERSHELL_WASM },
          prTarget: (sid) => (sid === 'upload-fix' ? 'release' : null),
        });
        expect(
          await detector.classify({
            tool: 'Bash',
            input: { command: 'git push origin trunk' },
            cwd: repo.root,
            worktree: repo.root,
            projectId: 'acme-trunk',
            sessionId: 'upload-fix',
          }),
        ).toMatchObject({ kind: 'hard-block', ruleId: 'push-protected-branch' });
        expect(
          await detector.classify({
            tool: 'Bash',
            input: { command: 'git push origin release' },
            cwd: repo.root,
            worktree: repo.root,
            projectId: 'acme-trunk',
            sessionId: 'upload-fix',
          }),
        ).toMatchObject({ kind: 'hard-block', ruleId: 'push-protected-branch' });
      } finally {
        store.close();
      }
    } finally {
      dir.remove();
    }
  });

  it('with one project rule and one self-config write into <data>, helper and app give the same verdict', async () => {
    const splitDir = makeTempDir();
    try {
      harness = await startAppHarness({
        ORCHTOPUS_DATA_DIR: join(splitDir.dir, 'data-dir'),
        ORCHTOPUS_STATE_DIR: join(splitDir.dir, 'state-dir'),
      });
      const h = harness;
      expect(h.paths.root).not.toBe(h.paths.stateRoot);
      const featureRepo = fixture('repo-feature');
      const projectId = 'acme-app';
      h.addProject(projectId, featureRepo.root, 'main');
      await h.addSession('upload-fix', projectId, featureRepo.root);

      const rulesFile = projectRulesFile(h.paths, projectId);
      mkdirSync(dirname(rulesFile), { recursive: true });
      writeFileSync(
        rulesFile,
        JSON.stringify({
          rules: [
            {
              id: 'custom-deploy',
              kind: 'hold',
              default: true,
              title: 'Custom deploy',
              plain: 'Runs acme-deploy.',
              match: [{ program: ['acme-deploy'] }],
            },
          ],
        }),
        'utf8',
      );
      const loaded = await h.detector.loadRules(projectId);
      expect(loaded.changed).toBe(true);
      expect(loaded.refused).toEqual([]);
      const secondLoad = await h.detector.loadRules(projectId);
      expect(secondLoad.changed).toBe(false);

      // Write session files (including context.json) using writeSessionFiles so the real writer is exercised.
      const sessionInput: SessionFilesInput = {
        launcher: {
          command: 'cmd.exe',
          args: (m) => [m],
          statusLine: 'statusline',
        },
        remotes: [],
        projectName: 'acme-app',
        denyHomeSsh: 'Read(~/.ssh/**)',
        sessionId: 'upload-fix',
        claudeVersion: null,
        home: tempHome,
        claudeConfigDir: join(tempHome, '.claude'),
        projectAllowRules: [],
        disabledPluginIds: [],
        worktree: featureRepo.root,
        projectId,
        protectedBranches: ['main'],
        gitExe: findGitOnPath(process.env['PATH'] ?? '') ?? 'git',
        dataDir: h.paths.root,
        ruleSettings: loaded.ruleSettings,
        projectRules: loaded.projectRules,
        allowedMods: [],
        instruction: { version: '1.0.0', body: 'Demo {{branch}} {{defaultBranch}}' },
        branch: 'upload-fix',
        defaultBranch: 'main',
      };
      await writeSessionFiles(h.paths, sessionInput);

      for (const [tool, input] of [
        ['Bash', { command: 'acme-deploy --prod' }],
        [
          'Write',
          {
            file_path: join(h.paths.root, 'projects', projectId, 'danger-rules.json'),
            content: '{}',
          },
        ],
        [
          'Write',
          {
            file_path: join(h.paths.stateRoot, 'api.json'),
            content: '{}',
          },
        ],
      ] as [string, Record<string, unknown>][]) {
        const res = await h.hookRequest('upload-fix', '/v1/danger/classify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            v: 1,
            sessionId: 'upload-fix',
            tool,
            input,
            cwd: featureRepo.root,
            askerNonce: '2'.repeat(32),
          }),
        });
        const appVerdict = ((await res.json()) as { body: { verdict: Verdict } }).body.verdict;

        const helperRes = await runNode(
          helperBin,
          ['classify', '--session', 'upload-fix'],
          JSON.stringify({ tool, input, cwd: featureRepo.root }),
          { ORCHTOPUS_STATE: h.paths.stateRoot, ORCHTOPUS_SESSION: 'upload-fix' },
        );
        const helperVerdict = JSON.parse(helperRes.stdout) as Verdict;
        expect(helperVerdict).toEqual(appVerdict);
        expect(helperVerdict.kind).toBe('hold');
      }
    } finally {
      await harness?.close();
      harness = null;
      splitDir.remove();
    }
  });

  it('a failed or timed-out classify makes the guard park', async () => {
    const featureRepo = fixture('repo-feature');
    for (const modeOverride of ['fail', 'timeout'] as const) {
      const dir = makeTempDir();
      try {
        const stateRoot = join(dir.dir, 'state');
        setupOfflineSession(stateRoot, 'upload-fix', {
          worktree: featureRepo.root,
          projectId: 'acme-app',
          protectedBranches: ['main'],
          hooksDir: emptyHooksDir,
          home: tempHome,
          dataDir: stateRoot,
        });

        const invoker = await createGuardInvoker({
          guardBundle,
          helperBundle: helperBin,
          stateRoot,
          sessionId: 'upload-fix',
          cwd: () => featureRepo.root,
          port: () => null,
          processOverride: (mode) => {
            if (mode !== 'classify') return null;
            if (modeOverride === 'fail') return Promise.resolve({ exitCode: 1, stdout: '' });
            return Promise.reject(new Error('classify timed out'));
          },
        });

        const out = await invoker.runToolCall(
          'Bash',
          { command: 'git reset --hard' },
          `toolu_${modeOverride}`,
        );
        expect(out).toEqual({ deny: PARK_REASON });

        const parkedDir = stateJoin(stateRoot, STATE_LAYOUT.parkedDir);
        const files = readdirSync(parkedDir);
        expect(files).toHaveLength(1);
        const record = parseParkRecord(
          JSON.parse(readFileSync(join(parkedDir, files[0] ?? ''), 'utf8')),
        );
        expect(record?.reason).toBe('classify-failed');
      } finally {
        dir.remove();
      }
    }
  });

  it('a PowerShell command is read, not unreadable, when the wasm files sit next to the helper', async () => {
    const dir = makeTempDir();
    try {
      const stateRoot = join(dir.dir, 'state');
      const repo = fixture('repo-feature');
      setupOfflineSession(stateRoot, 'upload-fix', {
        worktree: repo.root,
        projectId: 'acme-app',
        protectedBranches: ['main'],
        hooksDir: emptyHooksDir,
        home: tempHome,
        dataDir: stateRoot,
      });

      // Safe PowerShell command: passes classify AND check (must NOT report unreadable-command or PR block).
      const classifyPass = await runNode(
        helperBin,
        ['classify', '--session', 'upload-fix'],
        JSON.stringify({
          tool: 'PowerShell',
          input: { command: 'Get-ChildItem | Write-Output' },
          cwd: repo.root,
        }),
        { ORCHTOPUS_STATE: stateRoot, ORCHTOPUS_SESSION: 'upload-fix' },
      );
      expect(classifyPass.code).toBe(0);
      expect(JSON.parse(classifyPass.stdout)).toEqual({ kind: 'pass' });

      const checkPass = await runNode(
        helperBin,
        ['check'],
        preToolUseStdin(
          'upload-fix',
          'PowerShell',
          { command: 'Get-ChildItem | Write-Output' },
          repo.root,
          'toolu_ps_pass',
        ),
        { ORCHTOPUS_STATE: stateRoot, ORCHTOPUS_SESSION: 'upload-fix' },
      );
      expect(checkPass.code).toBe(0);
      expect(checkPass.stdout).toBe('');

      // Dangerous PowerShell command: reads the tree and holds on the real danger rule, not unreadable-command.
      const classifyHold = await runNode(
        helperBin,
        ['classify', '--session', 'upload-fix'],
        JSON.stringify({
          tool: 'PowerShell',
          input: { command: `Remove-Item -Recurse -Force '${repo.outside}'` },
          cwd: repo.root,
        }),
        { ORCHTOPUS_STATE: stateRoot, ORCHTOPUS_SESSION: 'upload-fix' },
      );
      expect(classifyHold.code).toBe(0);
      const holdVerdict = JSON.parse(classifyHold.stdout) as Verdict;
      expect(holdVerdict.kind).toBe('hold');
      if (holdVerdict.kind !== 'hold') throw new Error('expected hold');
      expect(holdVerdict.ruleIds).not.toContain('unreadable-command');
      expect(holdVerdict.ruleIds).toContain('delete-recursive');

      // checkRule on the warm detector rejects dangerous rules & secret-shaped commands, allows safe ones.
      harness = await startAppHarness();
      expect(
        await harness.detector.checkRule('Bash(git push *)', {
          cwd: repo.root,
          worktree: repo.root,
          projectId: 'acme-app',
        }),
      ).toBe('This rule would also allow a dangerous command.');
      expect(
        await harness.detector.checkRule('Bash(npm test)', {
          cwd: repo.root,
          worktree: repo.root,
          projectId: 'acme-app',
        }),
      ).toBeNull();
      expect(
        await harness.detector.checkRule('Bash(npm test)', {
          cwd: repo.root,
          worktree: repo.root,
          projectId: 'acme-app',
          fullCommand: ['API_TOKEN=', 'ghp_', 'a'.repeat(36), ' npm test'].join(''),
        }),
      ).toBe('The rule contains a secret-shaped value.');
    } finally {
      dir.remove();
    }
  });
});
