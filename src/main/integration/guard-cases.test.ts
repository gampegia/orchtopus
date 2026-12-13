// Integration tests for the guard joining the case service (Task 20a): shared keys across guard
// and hook-helper check, one hold covering both lines (RELEASE_CLAIM_GRACE_ON respected),
// offline park records on next start, and integrity.changed notices surfacing in inbox().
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
import type { GuardApi } from '../../guard-mod/register';
import type { StreamMessage } from '../../shared/api-types';
import { PARK_REASON, parseParkRecord } from '../../shared/park-record';
import { SESSION_FILE_LAYOUT, sessionDirSegments, stateJoin } from '../../shared/state-layout';
import { appendAudit } from '../api/audit';
import { createHookTokens } from '../api/hook-tokens';
import { createCaseRoutes } from '../api/routes/cases';
import { createCoreRoutes } from '../api/routes/core';
import { startApiServer, type ApiServer } from '../api/server';
import { emptySnapshot } from '../api/testing';
import { createUiToken } from '../api/ui-token';
import { BUILDING_BLOCKS_DIR } from '../base-setup/building-blocks';
import { createCaseService } from '../cases/case-service';
import { createPtyDelivery } from '../cases/pty-delivery';
import { createRuleStore } from '../cases/rules';
import { memoryKeys } from '../cases/testing';
import { createAppDetector } from '../danger/app-detector';
import { findGitOnPath } from '../git/git';
import { resolveDataPaths, type DataPaths } from '../data-folder';
import { writeBundle } from '../guard/install';
import { readGuardBundle } from '../guard/manifest';
import { createIntegrityNoticeSink } from '../guard/notice-sink';
import { loadGuard, type LoadedMod } from '../guard/testing/mods-runtime-stub';
import { watchIntegrity, type WatchFn } from '../guard/watch';
import { installHookFiles } from '../hooks/install';
import { preToolUseAllow } from '../../hook-helper/modes/common';
import { importParkedDir } from '../spool/parked';
import { openStore, readEvents } from '../store/event-log';
import { makeTempDir, type TempDir } from '../store/testing';
import { systemRootDir } from '../system-root';
import { createTempRepo, git, type TempRepo } from '../test-helpers/temp-repo';
import { HOLD_MS, RELEASE_CLAIM_GRACE_ON } from '../timings';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const NODE_MODULES = join(REPO_ROOT, 'node_modules');
const TREE_SITTER_WASM = join(NODE_MODULES, 'web-tree-sitter', 'web-tree-sitter.wasm');
const POWERSHELL_WASM = join(NODE_MODULES, 'tree-sitter-powershell', 'tree-sitter-powershell.wasm');
const HELPER_ENTRY = join(REPO_ROOT, 'src', 'hook-helper', 'index.ts');

const BLOCKS_DIR = join(REPO_ROOT, BUILDING_BLOCKS_DIR);
const SESSION = 'upload-fix';
const PROJECT = 'acme-app';

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runHelper(
  script: string,
  args: readonly string[],
  stdin: string,
  env: Record<string, string | undefined>,
): Promise<ExecResult> {
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [script, ...args],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
        env: { ...process.env, ...env },
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
        resolveRun({ code, stdout, stderr });
      },
    );
    child.stdin?.end(stdin);
  });
}

let buildDir: TempDir;
let helperBin: string;
let guardDir: string;
let guardBundle: string;
let emptyHooksDir: string;
let tempHome: string;
let repo: TempRepo;

beforeAll(async () => {
  buildDir = makeTempDir();
  helperBin = join(buildDir.dir, 'bin', 'hook-helper.js');
  await buildStandaloneCjs({ entry: HELPER_ENTRY, outFile: helperBin });
  copyFileSync(TREE_SITTER_WASM, join(dirname(helperBin), 'web-tree-sitter.wasm'));
  copyFileSync(POWERSHELL_WASM, join(dirname(helperBin), 'tree-sitter-powershell.wasm'));
  guardDir = join(buildDir.dir, 'guard');
  guardBundle = await buildGuard(guardDir);
  emptyHooksDir = join(buildDir.dir, 'no-hooks');
  mkdirSync(emptyHooksDir, { recursive: true });
  tempHome = join(buildDir.dir, 'home');
  mkdirSync(join(tempHome, '.claude'), { recursive: true });
  mkdirSync(join(tempHome, '.ssh'), { recursive: true });
  repo = await createTempRepo({ withRemote: true });
  git(repo.root, ['switch', '--quiet', '-c', 'upload-fix']);
  git(repo.root, ['push', '--quiet', '-u', 'origin', 'upload-fix']);
}, 120_000);

afterAll(async () => {
  await repo.cleanup();
  buildDir.remove();
});

interface LiveRig {
  temp: TempDir;
  paths: DataPaths;
  store: ReturnType<typeof openStore>;
  cases: ReturnType<typeof createCaseService>;
  server: ApiServer;
  published: StreamMessage[];
  nowMs: () => number;
  advance: (seconds: number) => void;
  setAppDown: (down: boolean) => void;
  guardCall: (
    tool: string,
    input: Record<string, unknown>,
    toolUseId: string,
  ) => Promise<{ out: unknown; ranCore: boolean }>;
  helperCheck: (
    tool: string,
    input: Record<string, unknown>,
    toolUseId: string,
  ) => Promise<ExecResult>;
  close: () => Promise<void>;
}

async function createRig(): Promise<LiveRig> {
  const dir = makeTempDir();
  const paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: dir.dir }, appData: dir.dir });
  mkdirSync(paths.secretDir, { recursive: true });
  mkdirSync(paths.binDir, { recursive: true });
  const store = openStore(paths.stateDb);
  const keys = memoryKeys();
  let ms = Date.now();
  const now = (): Date => new Date(ms);
  const iso = (): string => now().toISOString();
  const published: StreamMessage[] = [];
  const audit = appendAudit(store, iso);

  const detector = createAppDetector({
    paths,
    home: tempHome,
    wasm: { treeSitterWasm: TREE_SITTER_WASM, powershellWasm: POWERSHELL_WASM },
  });
  const rules = createRuleStore({
    store,
    clock: now,
    checkRule: (ruleText, ctx) => detector.checkRule(ruleText, ctx),
  });
  const pty = createPtyDelivery({
    now: () => ms,
    observed: () => 'unknown',
    lastKeystroke: () => null,
    observedAt: () => ms,
    livePrompt: () => false,
    write: () => Promise.resolve(),
  });
  const cases = createCaseService({
    store,
    keys,
    clock: now,
    classify: (input) => detector.classify(input),
    computeBlast: (input) => detector.blast(input),
    pty,
    rules,
    ready: () => true,
    publish: (m) => published.push(m),
    audit,
  });

  const hookTokens = createHookTokens({ paths });
  const server = await startApiServer({
    paths,
    preferredPort: 0,
    allowedOrigins: ['app://orchtopus'],
    routes: {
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
    },
    snapshot: emptySnapshot,
    uiToken: createUiToken(),
    ready: () => true,
    hookTokens,
    helloSigner: (fields) => keys.signHello(fields),
    audit,
  });

  store.append({
    id: 'proj-init',
    type: 'project.added',
    at: iso(),
    projectId: PROJECT,
    payload: {
      name: PROJECT,
      path: repo.root,
      config: {
        schemaVersion: 1,
        id: PROJECT,
        name: PROJECT,
        path: repo.root,
        defaultBranch: 'main',
      },
    },
  });
  store.append({
    id: 'sess-init',
    type: 'session.created',
    at: iso(),
    projectId: PROJECT,
    sessionId: SESSION,
    payload: {
      task: 'upload-fix',
      branch: 'upload-fix',
      worktreePath: repo.root,
      mode: 'manual',
      model: null,
      effort: null,
    },
  });

  await hookTokens.issue(SESSION);
  writeFileSync(paths.decisionKeyFile, keys.publicKeyPem, 'utf8');

  const sessDir = stateJoin(paths.stateRoot, sessionDirSegments(SESSION));
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(
    stateJoin(sessDir, SESSION_FILE_LAYOUT.context),
    JSON.stringify({
      v: 1,
      worktree: repo.root,
      projectId: PROJECT,
      protectedBranches: ['main'],
      gitExe: findGitOnPath(process.env['PATH'] ?? '') ?? 'git',
      hooksDir: emptyHooksDir,
      home: tempHome,
      dataDir: paths.root,
      ruleSettings: { disabled: [], enabled: [], exemptRegenerable: true },
      projectRules: [],
    }),
    'utf8',
  );
  writeFileSync(
    stateJoin(sessDir, SESSION_FILE_LAYOUT.modsAllowed),
    JSON.stringify({ v: 1, mods: [] }),
    'utf8',
  );

  let appDown = false;
  const mod: LoadedMod = await loadGuard(guardBundle);
  const toolCallReg = mod.registrations.find((r) => r.event === 'tool.call');
  if (!toolCallReg) throw new Error('missing tool.call in guard');

  const guardApi: GuardApi = {
    env: {
      get: (name) => {
        if (name === 'ORCHTOPUS_SESSION') return Promise.resolve(SESSION);
        if (name === 'ORCHTOPUS_STATE') return Promise.resolve(paths.stateRoot);
        if (name === 'SystemRoot') return Promise.resolve(systemRootDir());
        return Promise.resolve(undefined);
      },
    },
    fs: {
      read: (p) => Promise.resolve(readFileSync(p, 'utf8')),
      write: (p, text) => {
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, text, 'utf8');
        return Promise.resolve();
      },
    },
    http: {
      fetch: async (url, init) => {
        if (appDown) throw new Error('connect ECONNREFUSED');
        const res = await fetch(url, init);
        return { status: res.status, text: await res.text() };
      },
    },
    process: {
      run: async (argv, init) => {
        const isLauncher = argv[3]?.endsWith('orchtopus-hook.cmd') === true;
        if (!isLauncher) throw new Error(`unexpected process.run: ${argv.join(' ')}`);
        const res = await runHelper(helperBin, argv.slice(4), init?.stdin ?? '', {
          ORCHTOPUS_STATE: paths.stateRoot,
          ...init?.env,
        });
        return { exitCode: res.code ?? 1, stdout: res.stdout };
      },
    },
    clock: {
      now: () => Promise.resolve(ms),
      sleep: async (waitMs) => {
        ms += waitMs;
        await sleep(5);
      },
    },
    session: { cwd: () => Promise.resolve(repo.root) },
  };

  return {
    temp: dir,
    paths,
    store,
    cases,
    server,
    published,
    nowMs: () => ms,
    advance: (seconds) => {
      ms += seconds * 1000;
    },
    setAppDown: (down) => {
      appDown = down;
    },
    guardCall: async (tool, input, toolUseId) => {
      let ranCore = false;
      const controller = new AbortController();
      const next = Object.assign(
        () => {
          ranCore = true;
          return Promise.resolve({ result: { stdout: 'OK', stderr: '', interrupted: false } });
        },
        {
          origin: { plugin: 'engine', tier: 'core' },
          get called() {
            return ranCore;
          },
          signal: controller.signal,
          budget: { remainingMs: 10_000 },
        },
      );
      const out = await toolCallReg.hook(
        guardApi as unknown as Parameters<typeof toolCallReg.hook>[0],
        { tool, tool_use_id: toolUseId, ...input },
        next,
      );
      return { out, ranCore };
    },
    helperCheck: (tool, input, toolUseId) =>
      runHelper(
        helperBin,
        ['check'],
        JSON.stringify({
          session_id: SESSION,
          hook_event_name: 'PreToolUse',
          tool_name: tool,
          tool_input: input,
          tool_use_id: toolUseId,
          cwd: repo.root,
        }),
        { ORCHTOPUS_STATE: paths.stateRoot, ORCHTOPUS_SESSION: SESSION },
      ),
    close: async () => {
      await server.close();
      store.close();
      dir.remove();
    },
  };
}

let rig: LiveRig | null = null;

afterEach(async () => {
  await rig?.close();
  rig = null;
});

async function waitFor<T>(fn: () => T | null | undefined, label: string): Promise<T> {
  const until = Date.now() + 5_000;
  for (;;) {
    const val = fn();
    if (val !== null && val !== undefined) return val;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await sleep(15);
  }
}

describe('guard on the case service', () => {
  it('a guard hold and the check that follows open one danger case', async () => {
    rig = await createRig();
    const r = rig;
    const input = { command: 'git push --force' };

    const guardPromise = r.guardCall('Bash', input, 'toolu_same');
    const openedCase = await waitFor(() => r.cases.inbox().needsYou[0], 'opened guard case');
    const checkPromise = r.helperCheck('Bash', input, 'toolu_same');

    await waitFor(
      () => (readEvents(r.store.db).some((e) => e.type === 'case.joined') ? true : null),
      'helper check joined case',
    );
    await waitFor(
      () => (r.cases.get(openedCase.id)?.blastRadius?.status === 'ready' ? true : null),
      'blastRadius computed',
    );
    const readyView = r.cases.get(openedCase.id);
    expect(readyView?.blastRadius).toEqual({
      status: 'ready',
      summary:
        'Orchtopus has no copy of origin/upload-fix from a fetch, so it cannot tell what the push would remove.',
      atLeast: false,
      reason: null,
    });
    expect(readyView?.outsideWorktree).toBe(false);

    await r.cases.decide(openedCase.id, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    const [guardRes, checkRes] = await Promise.all([guardPromise, checkPromise]);

    expect(guardRes.ranCore).toBe(true);
    expect(checkRes.code).toBe(0);
    expect(checkRes.stdout).toBe(preToolUseAllow().stdout);

    const openedEvents = readEvents(r.store.db).filter((e) => e.type === 'case.opened');
    const joinedEvents = readEvents(r.store.db).filter((e) => e.type === 'case.joined');
    expect(openedEvents).toHaveLength(1);
    expect(joinedEvents).toHaveLength(1);
  });

  it('one hold covers both lines', async () => {
    expect(RELEASE_CLAIM_GRACE_ON).toBe(false);
    rig = await createRig();
    const r = rig;
    const input = { command: 'git push --force' };

    const guardPromise = r.guardCall('Bash', input, 'toolu_one');
    const opened = await waitFor(() => r.cases.inbox().needsYou[0], 'opened hold case');
    const checkPromise = r.helperCheck('Bash', input, 'toolu_one');

    await waitFor(
      () => (readEvents(r.store.db).some((e) => e.type === 'case.joined') ? true : null),
      'helper joined',
    );
    await r.cases.decide(opened.id, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    const [guardRes, checkRes] = await Promise.all([guardPromise, checkPromise]);
    expect(guardRes.ranCore).toBe(true);
    expect(checkRes.code).toBe(0);
    expect(checkRes.stdout).toBe(preToolUseAllow().stdout);

    expect(readEvents(r.store.db).filter((e) => e.type === 'release.created')).toHaveLength(1);
    expect(readEvents(r.store.db).filter((e) => e.type === 'release.used')).toHaveLength(1);

    // Same claimed tool_use_id passes again without consuming another release.
    const repeatCheck = await r.helperCheck('Bash', input, 'toolu_one');
    expect(repeatCheck.code).toBe(0);
    expect(repeatCheck.stdout).toBe(preToolUseAllow().stdout);
    expect(readEvents(r.store.db).filter((e) => e.type === 'release.created')).toHaveLength(1);
    expect(readEvents(r.store.db).filter((e) => e.type === 'release.used')).toHaveLength(1);

    // A different tool_use_id (second use / another call) is refused by the used release and opens a new hold.
    const secondGuard = r.guardCall('Bash', input, 'toolu_two');
    const secondCase = await waitFor(
      () => r.cases.inbox().needsYou.find((c) => c.id !== opened.id),
      'second hold case',
    );
    await r.cases.decide(secondCase.id, {
      decision: { kind: 'deny', note: 'second call needs new hold', stop: false },
      holdMs: null,
    });
    const secondRes = await secondGuard;
    expect(secondRes.ranCore).toBe(false);
    expect(readEvents(r.store.db).filter((e) => e.type === 'case.opened')).toHaveLength(2);
  });

  it('the guard denies and writes a park record when the app is down, and the next start shows it parked', async () => {
    rig = await createRig();
    const r = rig;
    r.setAppDown(true);

    const guardRes = await r.guardCall('Bash', { command: 'git reset --hard' }, 'toolu_offline');
    expect(guardRes.ranCore).toBe(false);
    expect(guardRes.out).toEqual({ deny: PARK_REASON });

    const files = existsSync(r.paths.parkedDir) ? readdirSync(r.paths.parkedDir) : [];
    expect(files).toHaveLength(1);
    const parsed = parseParkRecord(
      JSON.parse(readFileSync(join(r.paths.parkedDir, files[0] ?? ''), 'utf8')),
    );
    expect(parsed?.source).toBe('guard');

    // Simulate the next app start on the same data/state folder and store.
    await r.server.close();
    const now = (): Date => new Date(r.nowMs());
    const nextDetector = createAppDetector({
      paths: r.paths,
      home: tempHome,
      wasm: { treeSitterWasm: TREE_SITTER_WASM, powershellWasm: POWERSHELL_WASM },
    });
    const nextCases = createCaseService({
      store: r.store,
      keys: memoryKeys(),
      clock: now,
      classify: (input) => nextDetector.classify(input),
      computeBlast: (input) => nextDetector.blast(input),
      pty: createPtyDelivery({
        now: () => r.nowMs(),
        observed: () => 'unknown',
        lastKeystroke: () => null,
        observedAt: () => r.nowMs(),
        livePrompt: () => false,
        write: () => Promise.resolve(),
      }),
      rules: createRuleStore({
        store: r.store,
        clock: now,
        checkRule: (ruleText, ctx) => nextDetector.checkRule(ruleText, ctx),
      }),
      ready: () => true,
      publish: () => undefined,
      audit: appendAudit(r.store, () => now().toISOString()),
    });

    await importParkedDir(nextCases, r.paths);
    expect(readdirSync(r.paths.parkedDir)).toEqual([]);
    nextCases.reopenAfterRestart();

    const parked = nextCases.inbox().needsYou.filter((c) => c.state === 'parked');
    expect(parked).toHaveLength(1);
    expect(parked[0]?.ruleIds).toEqual(['git-reset-hard']);
  });

  it('an integrity change shows as a notice in the inbox', async () => {
    rig = await createRig();
    const r = rig;
    await installHookFiles(r.paths, {
      exePath: process.execPath,
      helperBundle: helperBin,
    });
    const bundle = await readGuardBundle(
      r.paths,
      BLOCKS_DIR,
      guardDir,
      readFileSync(r.paths.decisionKeyFile, 'utf8'),
      {
        [join('bin', 'orchtopus-hook.cmd').replaceAll('/', '\\')]: readFileSync(r.paths.launcher),
        [join('bin', 'hook-helper.js').replaceAll('/', '\\')]: readFileSync(r.paths.helper),
        [join('bin', 'web-tree-sitter.wasm').replaceAll('/', '\\')]: readFileSync(
          join(r.paths.binDir, 'web-tree-sitter.wasm'),
        ),
        [join('bin', 'tree-sitter-powershell.wasm').replaceAll('/', '\\')]: readFileSync(
          join(r.paths.binDir, 'tree-sitter-powershell.wasm'),
        ),
      },
    );
    await writeBundle(r.paths, bundle);

    const callbacks: ((file: string) => void)[] = [];
    const watch: WatchFn = (_dir, onChange) => {
      callbacks.push(onChange);
      return { close: () => undefined };
    };

    const watcher = watchIntegrity({
      watch,
      paths: r.paths,
      bundle,
      emit: createIntegrityNoticeSink({
        store: r.store,
        publish: (msg) => r.published.push(msg),
        clock: () => new Date(r.nowMs()),
      }),
      debounceMs: 10,
    });

    try {
      // Tamper with the installed helper binary inside bin\.
      writeFileSync(r.paths.helper, '// tampered\n', 'utf8');
      for (const cb of callbacks) cb('hook-helper.js');
      await sleep(30);
      await watcher.idle();

      expect(readFileSync(r.paths.helper)).toEqual(readFileSync(helperBin));
      const notices = r.cases.inbox().notices;
      expect(notices).toHaveLength(1);
      expect(notices[0]?.kind).toBe('integrity');
      expect(notices[0]?.text).toBe('Orchtopus file changed and was restored: bin\\hook-helper.js');
      expect(r.published.some((m) => m.kind === 'notice' && m.notice.id === notices[0]?.id)).toBe(
        true,
      );
    } finally {
      watcher.close();
    }
  });
});
