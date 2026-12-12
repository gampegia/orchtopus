// The restart sequence against the fake claude CLI, a temp repository and a temp data folder.
// Each test seeds the store, closes it and lets runStartup open it again, like an app restart.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter } from './adapter/agent-adapter';
import { createBackgroundAdapter } from './adapter/background-adapter';
import { createTerminalRegistry } from './adapter/terminals';
import { createHookTokens } from './api/hook-tokens';
import { setupFakeClaude, sleep, type FakeClaude } from './adapter/testing';
import { createAppContext } from './app-context';
import {
  BUILDING_BLOCKS_DIR,
  loadBuildingBlock,
  WORKFLOW_INSTRUCTION,
} from './base-setup/building-blocks';
import { hookInvocation } from './base-setup/settings';
import { claudeConfigPaths } from './claude/claude-home';
import { hookTokenFile, resolveDataPaths, sessionFiles, type DataPaths } from './data-folder';
import { createProjectService } from './projects/project-service';
import { createSessionService, type StartSessionInput } from './sessions/session-service';
import { createStateTracker } from './sessions/state-tracker';
import { failClosedChecks } from './sessions/testing';
import { createActionRunner } from './store/actions';
import { openStore, readEvents, type Store } from './store/event-log';
import { getSession, getSessionState } from './store/projections';
import { makeTempDir, type TempDir } from './store/testing';
import deciding from './base-setup/fixtures/validate-deciding.json';
import { buildAppAssets, type AppAssets } from './integration/testing';
import { createTempRepo, type TempRepo } from './test-helpers/temp-repo';
import {
  runStartup,
  StartupError,
  STARTUP_STEPS,
  type RunningApp,
  type StartupDeps,
} from './startup';

// Passes through to the real registry and records every closeAll call.
const registryCloses = vi.hoisted(() => ({ count: 0 }));
vi.mock('./adapter/terminals', async (importOriginal) => {
  const original = await importOriginal<typeof import('./adapter/terminals')>();
  return {
    ...original,
    createTerminalRegistry: (...args: Parameters<typeof original.createTerminalRegistry>) => {
      const registry = original.createTerminalRegistry(...args);
      const closeAll = registry.closeAll.bind(registry);
      registry.closeAll = () => {
        registryCloses.count += 1;
        closeAll();
      };
      return registry;
    },
  };
});

const BLOCKS = fileURLToPath(new URL(`../../${BUILDING_BLOCKS_DIR}`, import.meta.url));
const CLI_OK = { found: true, version: '2.1.332', supported: true };

let fake: FakeClaude;
let temp: TempDir;
let paths: DataPaths;
let repo: TempRepo;
let running: RunningApp | null;
// The built guard and a helper with its wasm files: a session start checks the guard (Task 20c).
let assets: AppAssets;

beforeAll(async () => {
  assets = await buildAppAssets();
}, 120_000);

afterAll(() => {
  assets.dir.remove();
});

beforeEach(async () => {
  fake = setupFakeClaude();
  temp = makeTempDir();
  paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
  repo = await createTempRepo({ withRemote: true });
  writeFileSync(
    join(fake.root, 'cfg', '.claude.json'),
    JSON.stringify({
      projects: { [repo.root.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } },
    }),
  );
  running = null;
});

afterEach(async () => {
  await running?.close();
  await fake.cleanup();
  await repo.cleanup();
  temp.remove();
});

const clock = (): string => new Date().toISOString();

function realAdapter(): AgentAdapter {
  return createBackgroundAdapter({ cmd: fake.cmd, now: Date.now, sleep });
}

function startupDeps(overrides: Partial<StartupDeps> = {}): StartupDeps {
  return {
    paths,
    hookSource: { exePath: process.execPath, helperBundle: assets.helperBundle },
    guardBuildDir: assets.guardBuildDir,
    claude: fake.cmd,
    buildingBlocksDir: BLOCKS,
    claudePaths: claudeConfigPaths({ CLAUDE_CONFIG_DIR: join(fake.root, 'cfg') }, fake.root),
    env: {},
    appVersion: '0.0.0-test',
    allowedOrigins: ['app://orchtopus'],
    preferredPort: 0,
    shell: { openPath: () => Promise.resolve(''), openExternal: () => Promise.resolve() },
    whereCode: () => Promise.resolve(false),
    log: () => undefined,
    pollIntervalMs: 60_000,
    ...overrides,
  };
}

async function start(overrides: Partial<StartupDeps> = {}): Promise<RunningApp> {
  running = await runStartup(startupDeps(overrides));
  return running;
}

/** Opens the store of the data folder, runs `seed` and closes it again (the app "quits"). */
async function seed(run: (store: Store) => Promise<void> | void): Promise<void> {
  mkdirSync(paths.root, { recursive: true });
  const store = openStore(paths.stateDb);
  try {
    await run(store);
  } finally {
    store.close();
  }
}

async function addProject(store: Store): Promise<string> {
  const projects = createProjectService({
    paths,
    store,
    actions: createActionRunner(store, clock),
    clock,
    cliStatus: () => CLI_OK,
    claudePaths: claudeConfigPaths({ CLAUDE_CONFIG_DIR: join(fake.root, 'cfg') }, fake.root),
    env: {},
  });
  const project = await projects.add({
    path: repo.root,
    checkCommands: { test: null, lint: null, typecheck: null },
    copyList: [],
    branchPrefix: 'orch/',
  });
  return project.id;
}

/** A stored session with Claude ids, as if it had started in an earlier run. */
function addSession(store: Store, projectId: string, id: string, claudeSessionId: string): void {
  store.append({
    id: `seed-${id}-created`,
    type: 'session.created',
    at: clock(),
    projectId,
    sessionId: id,
    payload: {
      task: id,
      branch: `orch/${id}`,
      worktreePath: join(repo.root, '.claude', 'worktrees', id),
      mode: 'auto',
      model: null,
      effort: null,
    },
  });
  store.append({
    id: `seed-${id}-started`,
    type: 'session.started',
    at: clock(),
    projectId,
    sessionId: id,
    payload: { claudeSessionId, shortId: claudeSessionId.slice(0, 8) },
  });
  store.append({
    id: `seed-${id}-state`,
    type: 'session.state',
    at: clock(),
    projectId,
    sessionId: id,
    payload: { word: 'running', reason: null },
  });
}

/** A session service on `store` whose step `hang` never finishes (a crash in that step). */
function crashingService(
  store: Store,
  hang: 'createWorktree' | 'copyIntoWorktree' | 'adapterStart',
) {
  const ctx = createAppContext({ paths, store });
  const never = (): Promise<never> => new Promise<never>(() => undefined);
  const real = realAdapter();
  const adapter = hang === 'adapterStart' ? { ...real, start: never } : real;
  const tracker = createStateTracker({ store, publish: () => undefined, now: Date.now });
  return createSessionService({
    paths,
    store,
    actions: createActionRunner(store, clock),
    adapter,
    terminals: createTerminalRegistry(adapter),
    tracker,
    rememberStart: () => Promise.resolve(),
    clock,
    now: Date.now,
    instruction: () => loadBuildingBlock(BLOCKS, WORKFLOW_INSTRUCTION),
    launcher: () => hookInvocation(paths),
    cliStatus: () => CLI_OK,
    claudePaths: claudeConfigPaths({ CLAUDE_CONFIG_DIR: join(fake.root, 'cfg') }, fake.root),
    publish: () => undefined,
    sessionView: ctx.sessionView,
    shell: { openPath: () => Promise.resolve(''), openExternal: () => Promise.resolve() },
    whereCode: () => Promise.resolve(false),
    hookTokens: createHookTokens({ paths }),
    checks: failClosedChecks(),
    git:
      hang === 'createWorktree'
        ? { createWorktree: never }
        : hang === 'copyIntoWorktree'
          ? { copyIntoWorktree: never }
          : {},
  });
}

function startInput(projectId: string, requestId: string): StartSessionInput {
  return {
    projectId,
    task: 'upload-fix',
    branch: 'orch/upload-fix',
    base: 'local',
    prompt: null,
    model: null,
    effort: null,
    mode: 'auto',
    requestId,
  };
}

/** Lets a crashing start run until it reaches the step that hangs. */
async function untilStep(store: Store, actionId: string, step: string): Promise<void> {
  const until = Date.now() + 20_000;
  for (;;) {
    const events = readEvents(store.db);
    const created = events.some((e) => e.type === 'session.created');
    const steps = events
      .filter((e) => e.type === 'action.step')
      .map((e) => (e.payload as { actionId: string; name: string }).name);
    if (created && steps.includes(step)) return;
    if (Date.now() > until) throw new Error(`step ${step} of ${actionId} not reached`);
    await sleep(25);
  }
}

function bgCalls(): string[][] {
  return fake.argv().filter((argv) => argv.includes('--bg'));
}

describe('restart sequence', { timeout: 60_000 }, () => {
  it('imports spooled events before the first poll', async () => {
    await seed(async (store) => {
      addSession(store, await addProject(store), 's1', 'c0ffee00-0000-4000-8000-000000000001');
    });
    mkdirSync(paths.spoolDir, { recursive: true });
    const envelope = {
      v: 1,
      id: 'env-spooled-0001',
      at: new Date().toISOString(),
      mode: 'hook',
      hook: 'Stop',
      sessionId: 'c0ffee00-0000-4000-8000-000000000001',
      cwd: null,
      fields: {},
    };
    writeFileSync(paths.spoolFile, `${JSON.stringify(envelope)}\n`);

    let store: Store | null = null;
    let seenAtFirstPoll: boolean | null = null;
    const adapter = realAdapter();
    await start({
      openStore: (file) => (store = openStore(file)),
      adapter: {
        ...adapter,
        list: () => {
          seenAtFirstPoll ??= store?.has('env-spooled-0001') ?? false;
          return adapter.list();
        },
      },
    });
    expect(seenAtFirstPoll).toBe(true);
    expect(existsSync(paths.spoolFile) ? readFileSync(paths.spoolFile, 'utf8') : '').toBe('');
  });

  it('marks sessions missing from agents as stopped', async () => {
    await seed(async (store) => {
      addSession(store, await addProject(store), 's1', 'c0ffee00-0000-4000-8000-000000000002');
    });
    const app = await start();
    expect(app.ctx.sessionView('s1')?.state).toBe('stopped');
    expect(app.ctx.snapshot().status.agentsReachable).toBe(true);
    expect(app.ctx.snapshot().status.cli).toEqual(CLI_OK);
  });

  it('continues a pending start from its next step', async () => {
    const requestId = 'request-continue-01';
    await seed(async (store) => {
      const projectId = await addProject(store);
      void crashingService(store, 'copyIntoWorktree').start(startInput(projectId, requestId));
      await untilStep(store, requestId, 'worktree');
    });
    expect(bgCalls()).toHaveLength(0);

    const app = await start();
    const action = app.actions.get(requestId);
    expect(action?.status).toBe('done');
    expect(action?.attempts).toBe(2);
    expect(action?.steps.filter((s) => s.name === 'worktree')).toHaveLength(1);
    expect(action?.steps.map((s) => s.name)).toContain('copy');
    expect(bgCalls()).toHaveLength(1);
    const sessionId = (action?.result as { sessionId: string }).sessionId;
    expect(getSession(app.store.db, sessionId)?.claudeSessionId).not.toBeNull();
    expect(getSessionState(app.store.db, sessionId)?.starting).toBe(false);
    expect(app.ctx.sessionView(sessionId)?.state).not.toBe('failed');
  });

  it('a continued start that the start checks refuse shows failed with the reason', async () => {
    const requestId = 'request-refused-01';
    await seed(async (store) => {
      const projectId = await addProject(store);
      void crashingService(store, 'copyIntoWorktree').start(startInput(projectId, requestId));
      await untilStep(store, requestId, 'worktree');
    });
    // The guard install fails at this restart, so the continued start is refused.
    const app = await start({ guardBuildDir: join(temp.dir, 'no-guard-build') });
    expect(app.actions.get(requestId)?.status).toBe('failed');
    const [session] = app.ctx.snapshot().sessions;
    expect(session?.state).toBe('failed');
    expect(session?.stateReason).toBe(
      'The Orchtopus guard could not be installed when Orchtopus started, so sessions cannot start safely. Restart Orchtopus.',
    );
    expect(bgCalls()).toHaveLength(0);
  });

  it('a continued start writes the session files with its own mods plan', async () => {
    const requestId = 'request-files-0001';
    await seed(async (store) => {
      const projectId = await addProject(store);
      void crashingService(store, 'adapterStart').start(startInput(projectId, requestId));
      await untilStep(store, requestId, 'takeover-check-1');
    });
    // A deciding mod installed before the restart: the continued start must turn it off.
    const installPath = join(fake.root, 'plugins', 'acme-notes');
    mkdirSync(installPath, { recursive: true });
    mkdirSync(join(fake.root, 'cfg', 'fake'), { recursive: true });
    writeFileSync(
      join(fake.root, 'cfg', 'fake', 'plugins.json'),
      JSON.stringify({
        list: [{ id: 'acme-notes@synced', scope: 'synced', enabled: true, installPath }],
        validate: { [installPath]: deciding },
      }),
    );
    const app = await start();
    const action = app.actions.get(requestId);
    expect(action?.status).toBe('done');
    const sessionId = (action?.result as { sessionId: string }).sessionId;
    const settings = JSON.parse(readFileSync(sessionFiles(paths, sessionId).settings, 'utf8')) as {
      enabledPlugins?: Record<string, boolean>;
    };
    expect(settings.enabledPlugins).toEqual({ 'acme-notes@synced': false });
    expect(app.ctx.sessionView(sessionId)?.modsNotice?.chip).toBe('1 mod off');
  });

  it('gives up after two interrupted starts', async () => {
    const requestId = 'request-giveup-001';
    await seed(async (store) => {
      const projectId = await addProject(store);
      void crashingService(store, 'createWorktree').start(startInput(projectId, requestId));
      await untilStep(store, requestId, 'base');
    });
    await seed(async (store) => {
      const projectId = 'acme-app';
      void crashingService(store, 'createWorktree').start(startInput(projectId, requestId));
      const until = Date.now() + 10_000;
      while ((createActionRunner(store, clock).get(requestId)?.attempts ?? 0) < 2) {
        if (Date.now() > until) throw new Error('second attempt did not begin');
        await sleep(25);
      }
    });

    const app = await start();
    const action = app.actions.get(requestId);
    expect(action?.status).toBe('failed');
    expect(action?.error).toBe('Start was interrupted twice');
    const [session] = app.ctx.snapshot().sessions;
    expect(session?.state).toBe('failed');
    expect(session?.stateReason).toBe('Start was interrupted twice');
    expect(getSessionState(app.store.db, session?.id ?? '')?.starting).toBe(false);
    expect(bgCalls()).toHaveLength(0);
  });

  it('rewrites settings files for live sessions', async () => {
    await seed(async (store) => {
      addSession(store, await addProject(store), 's1', 'c0ffee00-0000-4000-8000-000000000003');
    });
    const files = sessionFiles(paths, 's1');
    mkdirSync(files.dir, { recursive: true });
    writeFileSync(files.settings, '{"stale": true}\n');
    await start();
    const settings = JSON.parse(readFileSync(files.settings, 'utf8')) as {
      statusLine: { command: string };
      hooks: Record<string, unknown>;
    };
    expect(settings.statusLine.command).toContain(paths.launcher.replace(/\\/g, '/'));
    expect(Object.keys(settings.hooks)).toContain('SessionStart');
    expect(readFileSync(files.systemPrompt, 'utf8')).toContain('orch/s1');
    expect(existsSync(paths.launcher)).toBe(true);
  });

  it('a failed guard install still starts the app, and a session start is refused with the reason', async () => {
    const lines: string[] = [];
    const app = await start({
      guardBuildDir: join(temp.dir, 'no-guard-build'),
      log: (line) => lines.push(line),
    });
    expect(app.ctx.snapshot().ready).toBe(true);
    expect(lines.some((line) => line.startsWith('Guard install failed'))).toBe(true);
    const project = await app.projects.add({
      path: repo.root,
      checkCommands: { test: null, lint: null, typecheck: null },
      copyList: [],
      branchPrefix: 'orch/',
    });
    const projectId = project.id;
    // Refused before the session and its worktree exist (fix round 1, F5).
    const error = await app.sessions.start(startInput(projectId, 'request-no-guard-01')).then(
      () => null,
      (e: unknown) => e,
    );
    expect((error as Error).message).toBe(
      'The Orchtopus guard could not be installed when Orchtopus started, so sessions cannot start safely. Restart Orchtopus.',
    );
    expect(readEvents(app.store.db).some((e) => e.type === 'session.created')).toBe(false);
    expect(existsSync(join(repo.root, '.claude', 'worktrees', 'upload-fix'))).toBe(false);
    expect(bgCalls()).toHaveLength(0);
  });

  it('a restart issues the missing hook token of a stored session', async () => {
    await seed(async (store) => {
      addSession(store, await addProject(store), 's1', '11111111-aaaa-bbbb-cccc-000000000001');
    });
    await start({ adapter: realAdapter() });
    const token = readFileSync(hookTokenFile(paths, 's1'), 'utf8');
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    // The file holds the token the app loaded: a fresh load keeps it.
    const tokens = createHookTokens({ paths });
    await tokens.load(['s1']);
    expect(tokens.sessionFor(token)).toBe('s1');
  });

  it('deletes the M1 api-token, and a failed delete logs one line and still starts', async () => {
    writeFileSync(paths.tokenFile, 'old');
    await start();
    expect(existsSync(paths.tokenFile)).toBe(false);
    await running?.close();
    running = null;
    // A folder in place of the file makes the delete fail.
    mkdirSync(join(paths.tokenFile, 'held'), { recursive: true });
    writeFileSync(join(paths.tokenFile, 'held', 'secret-content'), 'never logged');
    const lines: string[] = [];
    const app = await start({ log: (line) => lines.push(line) });
    expect(app.ctx.snapshot().ready).toBe(true);
    const failed = lines.filter((line) => line.startsWith('Could not delete the M1 api-token'));
    expect(failed).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('never logged');
  });

  it('sets ready only at the end', async () => {
    const steps: [string, boolean][] = [];
    const app = await start({
      onStep: (step, view) => steps.push([step, view.snapshot().ready]),
    });
    expect(steps.map(([step]) => step)).toEqual([...STARTUP_STEPS]);
    expect(steps.slice(0, -1).every(([, ready]) => !ready)).toBe(true);
    expect(steps.at(-1)).toEqual(['ready', true]);
    expect(app.ctx.snapshot().ready).toBe(true);
  });

  it('a throw after step spool-again is reported as step poller', async () => {
    const error = await runStartup(
      startupDeps({
        onStep: (step) => {
          if (step === 'spool-again') throw new Error('boom');
        },
      }),
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(StartupError);
    const failure = error as StartupError;
    expect(failure.step).toBe('poller');
    expect((failure.cause as Error).message).toBe('boom');
  });

  it('a failed startup closes the API and the store', async () => {
    let closes = 0;
    await expect(
      runStartup(
        startupDeps({
          openStore: (file) => {
            const opened = openStore(file);
            const close = opened.close.bind(opened);
            opened.close = () => {
              closes += 1;
              close();
            };
            return opened;
          },
          onStep: (step) => {
            if (step === 'spool-again') throw new Error('boom');
          },
        }),
      ),
    ).rejects.toBeInstanceOf(StartupError);
    expect(closes).toBe(1);
    // api.json goes with the API.
    expect(existsSync(paths.apiFile)).toBe(false);
  });

  it('a failed startup stops the poller and closes the terminals', async () => {
    const base = realAdapter();
    let lists = 0;
    registryCloses.count = 0;
    await expect(
      runStartup(
        startupDeps({
          pollIntervalMs: 20,
          adapter: {
            ...base,
            list: () => {
              lists += 1;
              return base.list();
            },
          },
          // The poller is running once step "poller" is reported.
          onStep: (step) => {
            if (step === 'poller') throw new Error('boom');
          },
        }),
      ),
    ).rejects.toBeInstanceOf(StartupError);
    expect(registryCloses.count).toBeGreaterThan(0);
    const after = lists;
    await sleep(200);
    expect(lists).toBe(after);
  });

  it('a throw before the first step is reported as step store', async () => {
    const error = await runStartup(
      startupDeps({
        openStore: () => {
          throw new Error('locked');
        },
      }),
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect((error as StartupError).step).toBe('store');
  });
});
