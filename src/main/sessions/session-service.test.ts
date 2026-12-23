// The session service against the fake claude CLI, a temp repository with a remote and a temp
// data folder. Polls are driven by hand (tracker.onPoll with the adapter's list).
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STILL_STARTING_MESSAGE, type StreamMessage } from '../../shared/api-types';
import type { HookEnvelope } from '../../shared/hook-envelope';
import { StartError, type AgentAdapter } from '../adapter/agent-adapter';
import { createBackgroundAdapter } from '../adapter/background-adapter';
import { createTerminalRegistry, type TerminalRegistry } from '../adapter/terminals';
import {
  setupFakeClaude,
  sleep,
  trackedPtySpawn,
  waitFor,
  type FakeClaude,
  type TrackedPtySpawn,
} from '../adapter/testing';
import { HttpError } from '../api/router';
import { createHookRoutes, setEnvelopeListener } from '../api/routes/hooks';
import { createHookTokens, type HookTokens } from '../api/hook-tokens';
import { hookCaller, routeRequest } from '../api/testing';
import { createAppContext, type AppContext } from '../app-context';
import { hookInvocation } from '../base-setup/settings';
import {
  BUILDING_BLOCKS_DIR,
  loadBuildingBlock,
  WORKFLOW_INSTRUCTION,
} from '../base-setup/building-blocks';
import { claudeConfigPaths } from '../claude/claude-home';
import { filterByCwd, type AgentEntry } from '../claude/agents';
import {
  debugLogFile,
  hookTokenFile,
  resolveDataPaths,
  sessionFiles,
  type DataPaths,
} from '../data-folder';
import { runGit } from '../git/git';
import {
  checkNewWorktree,
  checkRemovable,
  copyIntoWorktree,
  createWorktree,
  IGNORED_FILES_MESSAGE,
  ignoredDigest,
  removeWorktree,
  writeRemovalMarker,
} from '../git/worktrees';
import { createProjectService, type ProjectService } from '../projects/project-service';
import { createActionRunner, type ActionRunner } from '../store/actions';
import { openStore, readEvents, type Store } from '../store/event-log';
import { getSession, getSessionState, listActionsOfKind, listSessions } from '../store/projections';
import { makeTempDir, type TempDir } from '../store/testing';
import { skipUnlessLinksAllowed } from '../test-helpers/links';
import { createTempRepo, git, type TempRepo } from '../test-helpers/temp-repo';
import { sha256Hex } from '../../shared/hash';
import { splitStartParams } from './start-params';
import { createStateTracker, type StateTracker } from './state-tracker';
import type { SessionStartChecks } from './start-checks';
import { failClosedChecks } from './testing';
import {
  CANCEL_TOO_LATE,
  createSessionService,
  INTERRUPTED_TWICE,
  START_CANCELLED,
  TAKEOVER_SKEW_MS,
  TAKEOVER_WINDOW_MS,
  takeoverCandidate,
  vscodeFileUrl,
  type SessionService,
  type SessionServiceDeps,
  type StartSessionInput,
} from './session-service';

const BLOCKS = fileURLToPath(new URL(`../../../${BUILDING_BLOCKS_DIR}`, import.meta.url));
const SIZE = { cols: 120, rows: 30 };

let fake: FakeClaude;
let pty: TrackedPtySpawn;
let temp: TempDir;
let paths: DataPaths;
let store: Store;
let repo: TempRepo;
let ctx: AppContext;
let actions: ActionRunner;
let tracker: StateTracker;
let registry: TerminalRegistry;
let projects: ProjectService;
let adapter: AgentAdapter;
let projectId: string;
let published: StreamMessage[];
let hookTokens: HookTokens;
let counter = 0;
let extraRepos: TempRepo[] = [];

const clock = (): string => new Date().toISOString();

/** Trusts a folder in the fake's .claude.json (the repository root covers its worktrees). */
function trust(dir: string): void {
  writeFileSync(
    join(fake.root, 'cfg', '.claude.json'),
    JSON.stringify({ projects: { [dir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }),
  );
}

beforeEach(async () => {
  fake = setupFakeClaude();
  pty = trackedPtySpawn();
  temp = makeTempDir();
  paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
  store = openStore(paths.stateDb);
  hookTokens = createHookTokens({ paths });
  repo = await createTempRepo({ withRemote: true });
  trust(repo.root);
  ctx = createAppContext({ paths, store });
  published = [];
  ctx.attachPublisher((m) => published.push(m));
  actions = createActionRunner(store, clock);
  tracker = createStateTracker({
    store,
    publish: ctx.publish,
    now: Date.now,
    setStatus: ctx.setStatus,
    sessionView: ctx.sessionView,
  });
  adapter = createBackgroundAdapter({ cmd: fake.cmd, now: Date.now, sleep, spawnPty: pty.spawn });
  registry = createTerminalRegistry(adapter, { onStatus: ctx.setTerminal });
  projects = createProjectService({
    paths,
    store,
    actions,
    clock,
    cliStatus: () => ({ found: true, version: '2.1.332', supported: true }),
    claudePaths: claudeConfigPaths({ CLAUDE_CONFIG_DIR: join(fake.root, 'cfg') }, fake.root),
    env: {},
  });
  const project = await projects.add({
    path: repo.root,
    checkCommands: { test: null, lint: null, typecheck: null },
    copyList: ['.env', 'missing.txt'],
    branchPrefix: 'orch/',
  });
  projectId = project.id;
});

afterEach(async () => {
  registry.closeAll();
  await pty.allExited();
  await fake.cleanup();
  store.close();
  await repo.cleanup();
  await Promise.all(extraRepos.map((r) => r.cleanup()));
  extraRepos = [];
  temp.remove();
});

function deps(overrides: Partial<SessionServiceDeps> = {}): SessionServiceDeps {
  return {
    paths,
    store,
    actions,
    adapter,
    terminals: registry,
    tracker,
    rememberStart: (id, last) => projects.rememberStart(id, last),
    clock,
    now: Date.now,
    instruction: () => loadBuildingBlock(BLOCKS, WORKFLOW_INSTRUCTION),
    launcher: () => hookInvocation(paths),
    cliStatus: () => ({ found: true, version: '2.1.332', supported: true }),
    claudePaths: claudeConfigPaths({ CLAUDE_CONFIG_DIR: join(fake.root, 'cfg') }, fake.root),
    publish: ctx.publish,
    sessionView: ctx.sessionView,
    shell: { openPath: () => Promise.resolve(''), openExternal: () => Promise.resolve() },
    whereCode: () => Promise.resolve(false),
    hookTokens,
    checks: failClosedChecks(),
    ...overrides,
  };
}

function service(overrides: Partial<SessionServiceDeps> = {}): SessionService {
  return createSessionService(deps(overrides));
}

function input(change: Partial<StartSessionInput> = {}): StartSessionInput {
  counter += 1;
  const task = change.task ?? 'upload-fix';
  return {
    projectId,
    task,
    branch: `orch/${task}`,
    base: 'remote',
    prompt: null,
    model: null,
    effort: null,
    mode: 'auto',
    requestId: `request-${String(counter).padStart(4, '0')}`,
    ...change,
  };
}

async function poll(): Promise<void> {
  tracker.onPoll({ ok: true, entries: await adapter.list() });
}

function bgCalls(): string[][] {
  return fake.argv().filter((argv) => argv.includes('--bg'));
}

function worktree(task = 'upload-fix'): string {
  return join(repo.root, '.claude', 'worktrees', task);
}

const EDITED_ENV = 'API_URL=http://localhost:8080\n';
const ENV_DIGEST = ignoredDigest(['.env']);

/** Edits the `.env` the start copied, so a remove finds one ignored file the user changed. */
function editCopiedEnv(task = 'upload-fix'): void {
  writeFileSync(join(worktree(task), '.env'), EDITED_ENV);
}

async function rejection(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
  throw new Error('expected a rejection');
}

describe('session service', { timeout: 60_000 }, () => {
  it('a session start lists the notice in its hints while the setting is on', async () => {
    const cfg = join(fake.root, 'cfg');
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ disableAllHooks: true }));
    const claudePaths = claudeConfigPaths({ CLAUDE_CONFIG_DIR: cfg }, fake.root);
    const req = input();
    await service({ claudePaths }).start(req);
    const hints = (actions.get(req.requestId)?.result as { hints: string[] }).hints;
    expect(hints).toContain(
      `Your Claude Code settings turn hooks off (${claudePaths.userSettings}). Orchtopus sessions run hooks anyway, because the PR block and the session state need them.`,
    );
  });

  it('a session start has no hooks notice without the setting', async () => {
    const req = input();
    await service().start(req);
    const hints = (actions.get(req.requestId)?.result as { hints: string[] }).hints;
    expect(hints.some((h) => h.includes('turn hooks off'))).toBe(false);
  });

  it('a settings.local.json only in the main folder gives no hooks notice', async () => {
    // Claude Code reads the settings of the session's worktree, not of the main folder.
    mkdirSync(join(repo.root, '.claude'), { recursive: true });
    writeFileSync(
      join(repo.root, '.claude', 'settings.local.json'),
      JSON.stringify({ disableAllHooks: true }),
    );
    const req = input();
    await service().start(req);
    expect(existsSync(join(worktree(), '.claude', 'settings.local.json'))).toBe(false);
    const hints = (actions.get(req.requestId)?.result as { hints: string[] }).hints;
    expect(hints.some((h) => h.includes('turn hooks off'))).toBe(false);
  });

  it('start answers 409 for a data folder the hook command line cannot carry, before session.created', async () => {
    const odd = { ...paths, launcher: join(paths.binDir, 'a&b', 'orchtopus-hook.cmd') };
    const req = input();
    const error = await rejection(service({ paths: odd }).start(req));
    expect(error.status).toBe(409);
    expect(error.message).toMatch(/Move the data folder to a path without/);
    expect(readEvents(store.db).some((e) => e.type === 'session.created')).toBe(false);
    expect(actions.get(req.requestId)).toBeUndefined();
    expect(actions.pending()).toHaveLength(0);
  });

  it('start creates the worktree, files and a running session', async () => {
    const view = await service().start(input());
    expect(view.state).toBe('running');
    expect(existsSync(join(worktree(), 'README.md'))).toBe(true);
    // The copy list: .env is copied, the missing file is only a hint.
    expect(readFileSync(join(worktree(), '.env'), 'utf8')).toContain('API_URL');
    const files = sessionFiles(paths, view.id);
    expect(existsSync(files.settings)).toBe(true);
    expect(readFileSync(files.systemPrompt, 'utf8')).toContain('orch/upload-fix');
    expect(git(worktree(), ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('orch/upload-fix');

    const row = getSession(store.db, view.id);
    expect(row?.claudeSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(row?.shortId).toBe(row?.claudeSessionId?.slice(0, 8));
    const state = getSessionState(store.db, view.id);
    expect(state?.starting).toBe(false);
    expect(state?.processStartedAt).not.toBeNull();

    // No prompt yet: blocked / idle before the first prompt is idle.
    await poll();
    expect(ctx.sessionView(view.id)?.state).toBe('idle');
    expect(bgCalls()).toHaveLength(1);
    expect(listSessions(store.db)).toHaveLength(1);
    // The project remembers the last start values.
    const project = ctx.snapshot().projects.find((p) => p.id === projectId);
    expect(project?.lastStart).toEqual({ model: null, effort: null, mode: 'auto' });
    expect(published.some((m) => m.kind === 'session' && m.session.id === view.id)).toBe(true);
  });

  it('the second mods pass of a start reuses the first scan; a resume scans afresh (F1)', async () => {
    const base = failClosedChecks();
    const passes: Parameters<SessionStartChecks['prepareMods']>[0][] = [];
    const scan = { byCwd: new Map(), loginText: '{}' };
    const checks: SessionStartChecks = {
      ...base,
      prepareMods: (session) => {
        passes.push(session);
        return Promise.resolve({ allowedMods: [], disabledPluginIds: [], notice: null, scan });
      },
    };
    const s = service({ checks });
    const view = await s.start(input());
    expect(passes.map((p) => p.cwds)).toEqual([[repo.root], [repo.root, worktree()]]);
    expect(passes[0]?.earlier).toBeUndefined();
    expect(passes[1]?.earlier).toBe(scan);
    await s.stop(view.id);
    await poll();
    await s.open(view.id, SIZE, { resume: true });
    expect(passes[2]?.cwds).toEqual([worktree()]);
    expect(passes[2]?.earlier).toBeUndefined();
  });

  it('start logs action.started before git worktree add runs', async () => {
    const seen: string[] = [];
    const req = input();
    await service({
      git: {
        createWorktree: async (args) => {
          const types = readEvents(store.db).map((e) => `${e.type}:${JSON.stringify(e.payload)}`);
          if (types.some((t) => t.startsWith('action.started') && t.includes(req.requestId))) {
            seen.push('action.started');
          }
          if (readEvents(store.db).some((e) => e.type === 'session.created')) {
            seen.push('session.created');
          }
          seen.push('worktree add');
          return createWorktree(args);
        },
      },
    }).start(req);
    expect(seen).toEqual(['action.started', 'session.created', 'worktree add']);
  });

  it('start with the same requestId twice starts one session', async () => {
    const s = service();
    const req = input();
    const [a, b] = await Promise.all([s.start(req), s.start(req)]);
    expect(a.id).toBe(b.id);
    const again = await s.start(req);
    expect(again.id).toBe(a.id);
    expect(bgCalls()).toHaveLength(1);
    expect(listSessions(store.db)).toHaveLength(1);
  });

  it('start reports fetchFailed and starts from local after confirmation', async () => {
    git(repo.root, ['remote', 'set-url', 'origin', join(repo.root, '..', 'gone.git')]);
    const s = service();
    const error = await rejection(s.start(input({ base: 'remote' })));
    expect(error.status).toBe(409);
    expect(error.field).toBe('base');
    expect(error.message).toMatch(/Fetching main from origin failed/);
    expect(existsSync(worktree())).toBe(false);
    expect(listSessions(store.db)).toHaveLength(0);

    const view = await s.start(input({ base: 'local' }));
    expect(view.state).toBe('running');
    expect(existsSync(worktree())).toBe(true);
  });

  it('start refuses a tracked .claude/worktrees file', async () => {
    await mkdir(join(repo.root, '.claude', 'worktrees'), { recursive: true });
    writeFileSync(join(repo.root, '.claude', 'worktrees', 'notes.txt'), 'tracked\n');
    git(repo.root, ['add', '-f', '.claude/worktrees/notes.txt']);
    git(repo.root, ['commit', '--quiet', '-m', 'track a worktree file']);
    const error = await rejection(service().start(input()));
    expect(error.status).toBe(409);
    expect(error.message).toMatch(/tracked/);
    expect(listSessions(store.db)).toHaveLength(0);
    expect(bgCalls()).toHaveLength(0);
  });

  it('rejects an invalid or taken task name with 422 on the task field', async () => {
    const s = service();
    const bad = await rejection(s.start(input({ task: 'Upload Fix', branch: 'orch/x' })));
    expect(bad).toMatchObject({ status: 422, field: 'task' });
    await s.start(input());
    const taken = await rejection(s.start(input()));
    expect(taken).toMatchObject({ status: 422, field: 'task' });
    const branch = await rejection(
      s.start(input({ task: 'report-export', branch: 'orch/upload-fix' })),
    );
    expect(branch).toMatchObject({ status: 422, field: 'branch' });
  });

  it('start logs promptSha256 and promptLength, never the text', async () => {
    const prompt = 'acme-first-prompt-42';
    const req = input({ prompt });
    await service().start(req);
    for (const event of readEvents(store.db)) {
      expect(JSON.stringify(event.payload)).not.toContain(prompt);
    }
    const started = readEvents(store.db).find(
      (e) =>
        e.type === 'action.started' &&
        (e.payload as { actionId?: string }).actionId === req.requestId,
    );
    expect((started?.payload as { params: unknown }).params).toMatchObject({
      promptSha256: sha256Hex(prompt),
      promptLength: prompt.length,
    });
    expect(actions.get(req.requestId)?.params).not.toHaveProperty('prompt');
  });

  it('the prompt reaches adapter.start from memory', async () => {
    const prompts: (string | null)[] = [];
    const spying: AgentAdapter = {
      ...adapter,
      start: (startInput) => {
        prompts.push(startInput.prompt);
        return adapter.start(startInput);
      },
    };
    const view = await service({ adapter: spying }).start(input({ prompt: 'acme-first-prompt' }));
    expect(prompts).toEqual(['acme-first-prompt']);
    expect(getSessionState(store.db, view.id)?.notice).toBeNull();
    expect(view.notice).toBeNull();
  });

  it('a start resumed after a crash before claude-bg starts without the prompt and sets the notice "The first prompt was not sent. Send it again in the terminal."', async () => {
    const req = input({ prompt: 'acme-first-prompt' });
    // The first run "crashed" right after its action was logged: the text was only in memory.
    actions.begin('session.start', splitStartParams(req).stored, req.requestId);
    const prompts: (string | null)[] = [];
    const spying: AgentAdapter = {
      ...adapter,
      start: (startInput) => {
        prompts.push(startInput.prompt);
        return adapter.start(startInput);
      },
    };
    await service({ adapter: spying }).resumePending();
    expect(prompts).toEqual([null]);
    expect(bgCalls().flat().join(' ')).not.toContain('acme-first-prompt');
    const sessionId = listSessions(store.db)[0]?.id ?? '';
    const notice = 'The first prompt was not sent. Send it again in the terminal.';
    expect(getSessionState(store.db, sessionId)?.notice).toBe(notice);
    expect(ctx.sessionView(sessionId)?.notice).toBe(notice);
    expect(actions.get(req.requestId)?.status).toBe('done');
  });

  it('a retry with the same requestId after a crash sends the logged prompt again, without the notice', async () => {
    const req = input({ prompt: 'acme-first-prompt' });
    actions.begin('session.start', splitStartParams(req).stored, req.requestId);
    const prompts: (string | null)[] = [];
    const spying: AgentAdapter = {
      ...adapter,
      start: (startInput) => {
        prompts.push(startInput.prompt);
        return adapter.start(startInput);
      },
    };
    const view = await service({ adapter: spying }).start(req);
    expect(prompts).toEqual(['acme-first-prompt']);
    expect(view.notice).toBeNull();
  });

  it('a retry whose prompt differs from the logged hash starts without it', async () => {
    const req = input({ prompt: 'acme-first-prompt' });
    actions.begin('session.start', splitStartParams(req).stored, req.requestId);
    const prompts: (string | null)[] = [];
    const spying: AgentAdapter = {
      ...adapter,
      start: (startInput) => {
        prompts.push(startInput.prompt);
        return adapter.start(startInput);
      },
    };
    const view = await service({ adapter: spying }).start({ ...req, prompt: 'something else' });
    expect(prompts).toEqual([null]);
    expect(view.notice).toBe('The first prompt was not sent. Send it again in the terminal.');
  });

  it('a start whose validate step fails keeps no prompt in memory', async () => {
    const req = input({ prompt: 'acme-first-prompt' });
    let failValidate = true;
    const flaky: ActionRunner = {
      ...actions,
      step: (actionId, name, run) => {
        if (name === 'validate' && failValidate) {
          failValidate = false;
          return Promise.reject(new Error('disk full'));
        }
        return actions.step(actionId, name, run);
      },
    };
    const prompts: (string | null)[] = [];
    const spying: AgentAdapter = {
      ...adapter,
      start: (startInput) => {
        prompts.push(startInput.prompt);
        return adapter.start(startInput);
      },
    };
    const s = service({ actions: flaky, adapter: spying });
    await expect(s.start(req)).rejects.toThrow('disk full');
    // The same service continues the logged action; a retry without the text must not find it.
    const view = await s.start({ ...req, prompt: null });
    expect(prompts).toEqual([null]);
    expect(view.notice).toBe('The first prompt was not sent. Send it again in the terminal.');
  });

  it('a start without a prompt stores promptLength 0', async () => {
    const req = input({ prompt: null });
    const view = await service().start(req);
    expect(actions.get(req.requestId)?.params).toMatchObject({
      promptSha256: null,
      promptLength: 0,
    });
    expect(view.notice).toBeNull();
  });

  it('interrupted after claude-bg adopts the session found by cwd', async () => {
    const req = input();
    // The first run "crashes": claude --bg ran, but its result never reached the log.
    const crashing: AgentAdapter = {
      ...adapter,
      start: async (startInput) => {
        await adapter.start(startInput);
        return new Promise<never>(() => undefined);
      },
    };
    void service({ adapter: crashing }).start(req);
    await waitFor(async () => filterByCwd(await adapter.list(), worktree()).length > 0, 20_000);
    expect(bgCalls()).toHaveLength(1);

    const view = await service().start(req);
    expect(bgCalls()).toHaveLength(1);
    const [entry] = filterByCwd(await adapter.list(), worktree());
    expect(getSession(store.db, view.id)?.claudeSessionId).toBe(entry?.sessionId);
    expect(actions.get(req.requestId)?.status).toBe('done');
  });

  it('open resumes a stopped session without flags, then attaches', async () => {
    const s = service();
    const view = await s.start(input());
    const row = getSession(store.db, view.id);
    await s.stop(view.id);
    await poll();
    expect(ctx.sessionView(view.id)?.state).toBe('stopped');

    const { terminalId } = await s.open(view.id, SIZE, { resume: true });
    expect(bgCalls().at(-1)).toEqual(['--bg', '--resume', row?.claudeSessionId]);
    expect(registry.get(terminalId)).toBeDefined();
    await poll();
    expect(ctx.sessionView(view.id)?.state).not.toBe('stopped');
    expect(ctx.sessionView(view.id)?.terminal.id).toBe(terminalId);
    // A second open returns the live terminal; nothing is resumed again.
    expect((await s.open(view.id, SIZE)).terminalId).toBe(terminalId);
    expect(bgCalls().filter((argv) => argv.includes('--resume'))).toHaveLength(1);
  });

  // Task 20c: the resume gate (fix round 1, F6). Since Task 18 only the Resume action resumes,
  // so the gate runs there and its reason wins over the generic Resume text.
  it('open refuses to resume on a Claude Code below the floor', async () => {
    let version = '2.1.332';
    const s = service({ cliStatus: () => ({ found: true, version, supported: true }) });
    const view = await s.start(input());
    await s.stop(view.id);
    await poll();
    version = '2.1.331';
    await expect(s.open(view.id, SIZE, { resume: true })).rejects.toThrow(
      'Claude Code 2.1.331 is older than 2.1.332, the minimum for Orchtopus sessions. Update it with: claude update',
    );
    expect(bgCalls().filter((argv) => argv.includes('--resume'))).toHaveLength(0);
  });

  // Task 20c: the resume gate (fix round 1, F6). Since Task 18 only the Resume action resumes,
  // so the gate runs there and its reason wins over the generic Resume text.
  it('open refuses to resume a session whose files could not be rewritten', async () => {
    const s = service();
    const view = await s.start(input());
    await s.stop(view.id);
    await poll();
    const files = sessionFiles(paths, view.id);
    rmSync(files.modsAllowed);
    mkdirSync(files.modsAllowed);
    await s.rewriteSessionFiles();
    await expect(s.open(view.id, SIZE, { resume: true })).rejects.toThrow(
      'The settings of this session could not be rewritten when Orchtopus started, so it cannot resume safely. Restart Orchtopus; if this happens again, start a new session.',
    );
    expect(bgCalls().filter((argv) => argv.includes('--resume'))).toHaveLength(0);

    // Task 20c: a later successful rewrite in the same app run clears the refusal.
    rmSync(files.modsAllowed, { recursive: true });
    await s.rewriteSessionFiles();
    await s.open(view.id, SIZE, { resume: true });
    expect(bgCalls().filter((argv) => argv.includes('--resume'))).toHaveLength(1);
  });

  it('open after a clear resumes with the new id', async () => {
    const s = service();
    const view = await s.start(input());
    const cleared = 'c0ffee00-0000-4000-8000-00000000c1ea';
    // The SessionStart envelope of /clear, through the hooks route. One second after the start,
    // so the time guard cannot tie with the session.started of the same millisecond.
    const envelope: HookEnvelope = {
      v: 1,
      id: 'env-clear-1',
      at: new Date(Date.now() + 1000).toISOString(),
      mode: 'hook',
      hook: 'SessionStart',
      sessionId: cleared,
      cwd: worktree(),
      fields: { source: 'clear' },
    };
    setEnvelopeListener(tracker.onEnvelope);
    try {
      const route = createHookRoutes({ store, audit: () => undefined })['POST /v1/hooks/events'];
      const req = routeRequest({ body: envelope, caller: hookCaller(view.id) });
      expect((await route?.(req))?.status).toBe(202);
    } finally {
      setEnvelopeListener(null);
    }
    await s.stop(view.id);
    await poll();
    expect(ctx.sessionView(view.id)?.state).toBe('stopped');
    // The fake knows only the first conversation; give it the one /clear started.
    const shortId = getSession(store.db, view.id)?.shortId;
    if (shortId == null) throw new Error('no short id');
    const file = join(fake.root, 'cfg', 'fake', 'sessions', `${shortId}.json`);
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...record, sessionId: cleared }));

    await s.open(view.id, SIZE, { resume: true });
    expect(bgCalls().at(-1)).toEqual(['--bg', '--resume', cleared]);
  });

  it('open resumes a failed session (reboot case) the same way', async () => {
    const s = service();
    const view = await s.start(input());
    const row = getSession(store.db, view.id);
    const [entry] = filterByCwd(await adapter.list(), worktree());
    if (entry?.pid == null || row?.shortId == null) throw new Error('no fake session');
    process.kill(entry.pid);
    await waitFor(async () => {
      const e = filterByCwd(await adapter.list(), worktree())[0];
      return e !== undefined && e.status === null;
    });
    const file = join(fake.root, 'cfg', 'fake', 'sessions', `${row.shortId}.json`);
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...record, state: 'failed' }));
    await poll();
    expect(ctx.sessionView(view.id)?.state).toBe('failed');

    const { terminalId } = await s.open(view.id, SIZE, { resume: true });
    expect(bgCalls().at(-1)).toEqual(['--bg', '--resume', row.claudeSessionId]);
    expect(registry.get(terminalId)).toBeDefined();
  });

  it('open drops a leftover attach terminal before it resumes', async () => {
    const s = service();
    const view = await s.start(input());
    const first = await s.open(view.id, SIZE);
    await s.stop(view.id);
    await poll();
    expect(ctx.sessionView(view.id)?.state).toBe('stopped');
    // The PTY of a process that is gone may not have reported its exit yet.
    const closeSession = vi.spyOn(registry, 'closeSession');
    const { terminalId } = await s.open(view.id, SIZE, { resume: true });
    expect(closeSession).toHaveBeenCalledWith(view.id);
    expect(terminalId).not.toBe(first.terminalId);
    expect(registry.get(terminalId)).toBeDefined();
  });

  it('open waits for a start that is still running, then attaches', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gated: AgentAdapter = {
      ...adapter,
      start: async (startInput) => {
        await gate;
        return adapter.start(startInput);
      },
    };
    const s = service({ adapter: gated });
    const started = s.start(input());
    await waitFor(() => Promise.resolve(listSessions(store.db).length === 1));
    const [row] = listSessions(store.db);
    if (row === undefined) throw new Error('no session row');
    // The renderer opens a session as soon as it is selected, while its start still runs.
    const opened = s.open(row.id, SIZE);
    release();
    const view = await started;
    const { terminalId } = await opened;
    expect(view.id).toBe(row.id);
    expect(registry.get(terminalId)).toBeDefined();
  });

  it('open on a stopped session without resume answers 409 and starts nothing', async () => {
    const s = service();
    const view = await s.start(input());
    await s.stop(view.id);
    await poll();
    expect(ctx.sessionView(view.id)?.state).toBe('stopped');
    const resumeSpy = vi.spyOn(adapter, 'resume');
    const error = await rejection(s.open(view.id, SIZE));
    expect(error.status).toBe(409);
    expect(error.message).toBe('This session is stopped. Press Resume to start it again.');
    expect(resumeSpy).not.toHaveBeenCalled();
    expect(listActionsOfKind(store.db, 'session.open')).toHaveLength(0);
    expect(bgCalls().filter((argv) => argv.includes('--resume'))).toHaveLength(0);
  });

  it('open on a failed session without resume answers 409 and starts nothing', async () => {
    const s = service();
    const view = await s.start(input());
    const row = getSession(store.db, view.id);
    const [entry] = filterByCwd(await adapter.list(), worktree());
    if (entry?.pid == null || row?.shortId == null) throw new Error('no fake session');
    process.kill(entry.pid);
    await waitFor(async () => {
      const e = filterByCwd(await adapter.list(), worktree())[0];
      return e !== undefined && e.status === null;
    });
    const file = join(fake.root, 'cfg', 'fake', 'sessions', `${row.shortId}.json`);
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...record, state: 'failed' }));
    await poll();
    expect(ctx.sessionView(view.id)?.state).toBe('failed');
    const resumeSpy = vi.spyOn(adapter, 'resume');
    const error = await rejection(s.open(view.id, SIZE, { resume: false }));
    expect(error.status).toBe(409);
    expect(error.message).toBe('This session is stopped. Press Resume to start it again.');
    expect(resumeSpy).not.toHaveBeenCalled();
    expect(listActionsOfKind(store.db, 'session.open')).toHaveLength(0);
  });

  it('open with resume: true resumes first, then attaches', async () => {
    const s = service();
    const view = await s.start(input());
    await s.stop(view.id);
    await poll();
    const resumeSpy = vi.spyOn(adapter, 'resume');
    const attachSpy = vi.spyOn(registry, 'openForSession');
    const { terminalId } = await s.open(view.id, SIZE, { resume: true });
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    expect(attachSpy).toHaveBeenCalledTimes(1);
    expect(resumeSpy.mock.invocationCallOrder[0]).toBeLessThan(
      attachSpy.mock.invocationCallOrder[0] ?? 0,
    );
    expect(registry.get(terminalId)).toBeDefined();
  });

  it('write asks stillMay right before it types and types nothing when it says no', async () => {
    const s = service();
    const view = await s.start(input());
    const { terminalId } = await s.open(view.id, SIZE);
    const handle = registry.get(terminalId);
    if (!handle) throw new Error('no terminal');
    const typed = vi.spyOn(handle, 'write');
    const stillMay = vi.fn(() => false);
    // Type check only: a caller cannot leave the recheck out.
    // @ts-expect-error stillMay is required
    const withoutRecheck = (): Promise<void> => s.write(view.id, 'hello\r');
    expect(typeof withoutRecheck).toBe('function');
    await expect(s.write(view.id, 'hello\r', stillMay)).rejects.toThrow();
    expect(stillMay).toHaveBeenCalledTimes(1);
    expect(typed).not.toHaveBeenCalled();
    stillMay.mockReturnValue(true);
    await s.write(view.id, 'hello\r', stillMay);
    expect(typed).toHaveBeenCalledWith('hello\r');
    expect(stillMay.mock.invocationCallOrder.at(-1) ?? 0).toBeLessThan(
      typed.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('open on a running session works without resume', async () => {
    const s = service();
    const view = await s.start(input());
    const resumeSpy = vi.spyOn(adapter, 'resume');
    const { terminalId } = await s.open(view.id, SIZE);
    expect(registry.get(terminalId)).toBeDefined();
    expect(resumeSpy).not.toHaveBeenCalled();
  });

  /** A junction at `<folder>/.claude` (the test is skipped first when links are not allowed). */
  function linkDotClaude(folder: string): void {
    const target = join(temp.dir, 'elsewhere');
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(folder, '.claude'), 'junction');
  }

  it('start refuses a repository whose .claude is a link before anything is logged', async (t) => {
    skipUnlessLinksAllowed(t, temp.dir);
    linkDotClaude(repo.root);
    const req = input();
    try {
      const error = await rejection(service().start(req));
      expect(error.status).toBe(409);
      expect(error.message).toContain('.claude in the repository is a link');
      expect(actions.get(req.requestId)).toBeUndefined();
      expect(readEvents(store.db).some((e) => e.type === 'session.created')).toBe(false);
    } finally {
      rmSync(join(repo.root, '.claude'), { recursive: true, force: true });
    }
  });

  it("start fails with the reason when the worktree's .claude is a link", async (t) => {
    skipUnlessLinksAllowed(t, temp.dir);
    try {
      const view = await service({
        git: {
          createWorktree: async (args) => {
            const created = await createWorktree(args);
            linkDotClaude(worktree());
            return created;
          },
        },
      }).start(input());
      expect(view.state).toBe('failed');
      expect(view.stateReason).toContain('.claude in the worktree is a link');
      expect(bgCalls()).toHaveLength(0);
    } finally {
      rmSync(join(worktree(), '.claude'), { recursive: true, force: true });
    }
  });

  it('open with resume refuses a worktree whose .claude is a link and logs nothing', async (t) => {
    skipUnlessLinksAllowed(t, temp.dir);
    const s = service();
    const view = await s.start(input());
    await s.stop(view.id);
    await poll();
    expect(ctx.sessionView(view.id)?.state).toBe('stopped');
    linkDotClaude(worktree());
    const resumeSpy = vi.spyOn(adapter, 'resume');
    try {
      const error = await rejection(s.open(view.id, SIZE, { resume: true }));
      expect(error.status).toBe(409);
      expect(error.message).toContain('.claude in the worktree is a link');
      expect(resumeSpy).not.toHaveBeenCalled();
      // Refused before anything is logged: the session stays stopped, no open action exists.
      expect(ctx.sessionView(view.id)?.state).toBe('stopped');
      expect(listActionsOfKind(store.db, 'session.open')).toHaveLength(0);
    } finally {
      rmSync(join(worktree(), '.claude'), { recursive: true, force: true });
    }
  });

  it('a session that never started answers open with 409', async () => {
    trust(join(repo.root, '..', 'elsewhere'));
    const s = service();
    const view = await s.start(input());
    expect(view.state).toBe('failed');
    const error = await rejection(s.open(view.id, SIZE));
    expect(error.status).toBe(409);
    expect(error.message).toBe('This session never started; remove it and start again');
  });

  it('a failed start keeps its red state and reason after the next polls', async () => {
    trust(join(repo.root, '..', 'elsewhere'));
    const view = await service().start(input());
    expect(view.state).toBe('failed');
    expect(view.stateReason).toMatch(/Workspace not trusted/);
    expect(existsSync(worktree())).toBe(true);
    for (let i = 0; i < 3; i++) await poll();
    const after = ctx.sessionView(view.id);
    expect(after?.state).toBe('failed');
    expect(after?.stateReason).toMatch(/Workspace not trusted/);
  });

  it('start issues a hook token before the files step', async () => {
    const seen: { settingsExisted: boolean }[] = [];
    const s = service({
      hookTokens: {
        ...hookTokens,
        issue: (id) => {
          seen.push({ settingsExisted: existsSync(sessionFiles(paths, id).settings) });
          return hookTokens.issue(id);
        },
      },
    });
    const view = await s.start(input());
    expect(seen).toEqual([{ settingsExisted: false }]);
    const token = readFileSync(hookTokenFile(paths, view.id), 'utf8');
    expect(hookTokens.sessionFor(token)).toBe(view.id);
    // The token never reaches the event log.
    expect(JSON.stringify(readEvents(store.db))).not.toContain(token);
  });

  it('remove deletes the token and the session debug log', async () => {
    const s = service();
    const view = await s.start(input());
    const token = readFileSync(hookTokenFile(paths, view.id), 'utf8');
    const debugLog = debugLogFile(paths, view.id);
    mkdirSync(join(debugLog, '..'), { recursive: true });
    writeFileSync(debugLog, 'debug output');
    await s.remove(view.id, true);
    expect(existsSync(hookTokenFile(paths, view.id))).toBe(false);
    expect(existsSync(debugLog)).toBe(false);
    expect(hookTokens.sessionFor(token)).toBeNull();
  });

  it('a crash right after session.removed leaves no hook token and no debug log', async () => {
    const view = await service().start(input());
    const debugLog = debugLogFile(paths, view.id);
    mkdirSync(join(debugLog, '..'), { recursive: true });
    writeFileSync(debugLog, 'debug output');
    // The process dies as soon as session.removed is in the log.
    const crashing = new Proxy(store, {
      get(target, key, receiver) {
        if (key !== 'append') return Reflect.get(target, key, receiver) as unknown;
        return (event: Parameters<Store['append']>[0]) => {
          const result = target.append(event);
          if (event.type === 'session.removed') throw new Error('crash');
          return result;
        };
      },
    });
    await expect(service({ store: crashing }).remove(view.id, true)).rejects.toThrow();
    expect(getSession(store.db, view.id)).toBeUndefined();
    expect(existsSync(hookTokenFile(paths, view.id))).toBe(false);
    expect(existsSync(debugLog)).toBe(false);
  });

  it('dropSession settles nothing when the session.removed append throws', async () => {
    const view = await service().start(input());
    const probeId = 'remove-probe-0001';
    let called = false;
    let settled = false;
    const failing = new Proxy(store, {
      get(target, key, receiver) {
        if (key !== 'append') return Reflect.get(target, key, receiver) as unknown;
        return (event: Parameters<Store['append']>[0]) => {
          if (event.type === 'session.removed') throw new Error('append failed');
          return target.append(event);
        };
      },
    });
    const s = service({
      store: failing,
      beforeRemove: () => {
        called = true;
        failing.append({
          id: probeId,
          type: 'audit.refused',
          at: clock(),
          payload: {
            route: 'DELETE /v1/sessions/:id',
            presented: 'ui',
            sessionId: null,
            reason: 'probe',
          },
        });
        return {
          settle: () => {
            settled = true;
          },
        };
      },
    });
    await expect(s.remove(view.id, true)).rejects.toThrow('append failed');
    expect(called).toBe(true);
    expect(settled).toBe(false);
    expect(store.has(probeId)).toBe(false);
    expect(getSession(store.db, view.id)).toBeDefined();
  });

  it('beforeRemove runs inside the transaction, settle after it', async () => {
    const view = await service().start(input());
    const order: string[] = [];
    let inTransaction: boolean | null = null;
    const watched = new Proxy(store, {
      get(target, key, receiver) {
        if (key === 'append') {
          return (event: Parameters<Store['append']>[0]) => {
            const result = target.append(event);
            if (event.type === 'session.removed') order.push('append');
            return result;
          };
        }
        if (key === 'transaction') {
          return <T>(fn: () => T): T => {
            const result = target.transaction(fn);
            order.push('commit');
            return result;
          };
        }
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    await service({
      store: watched,
      beforeRemove: () => {
        order.push('before');
        inTransaction = store.db.inTransaction;
        return {
          settle: () => {
            order.push('settle');
          },
        };
      },
    }).remove(view.id, true);
    expect(order).toEqual(['before', 'append', 'commit', 'settle']);
    expect(inTransaction).toBe(true);
    expect(getSession(store.db, view.id)).toBeUndefined();
  });

  it('a settle that throws logs a static text, never the error message', async () => {
    const view = await service().start(input());
    const lines: string[] = [];
    await service({
      log: (text) => lines.push(text),
      beforeRemove: () => ({
        settle: () => {
          throw new Error('git push --force origin main');
        },
      }),
    }).remove(view.id, true);
    expect(getSession(store.db, view.id)).toBeUndefined();
    expect(lines).toContain(`Could not settle the removal of ${view.id}`);
    expect(lines.join('\n')).not.toContain('git push');
  });

  it('rewriteSessionFiles leaves the hook tokens to the startup (Task 20c)', async () => {
    const view = await service().start(input());
    rmSync(hookTokenFile(paths, view.id));
    // A restart: the startup loads the tokens (or rewrites them all) before the files.
    await service({ hookTokens: createHookTokens({ paths }) }).rewriteSessionFiles();
    expect(existsSync(hookTokenFile(paths, view.id))).toBe(false);
  });

  it('a pending start on the same branch refuses another task with that branch (422, field branch)', async () => {
    actions.begin(
      'session.start',
      { projectId, task: 'image-resize', branch: 'orch/shared' },
      'req-pending-1',
    );
    const error = await rejection(
      service().start(input({ task: 'upload-fix', branch: 'orch/shared' })),
    );
    expect(error.status).toBe(422);
    expect(error.field).toBe('branch');
    expect(error.message).toContain('orch/shared');
    expect(listSessions(store.db)).toHaveLength(0);
  });

  it('a pending start in the same project with a different branch does not block', async () => {
    actions.begin(
      'session.start',
      { projectId, task: 'image-resize', branch: 'orch/image-resize' },
      'req-pending-3',
    );
    const view = await service().start(input({ task: 'upload-fix', branch: 'orch/upload-fix' }));
    expect(view.state).toBe('running');
  });

  it('a start answers 409 while a remove of its project is pending', async () => {
    actions.begin('project.remove', { projectId }, 'req-remove-1');
    const req = input();
    const error = await rejection(service().start(req));
    expect(error.status).toBe(409);
    expect(error.message).toBe('This project is being removed.');
    expect(actions.get(req.requestId)).toBeUndefined();
    expect(readEvents(store.db).some((e) => e.type === 'session.created')).toBe(false);
  });

  it('a pending start in another project does not block', async () => {
    actions.begin(
      'session.start',
      { projectId: 'acme-web', task: 'image-resize', branch: 'orch/shared' },
      'req-pending-2',
    );
    const view = await service().start(input({ task: 'upload-fix', branch: 'orch/shared' }));
    expect(view.state).toBe('running');
  });

  it('a start whose project was removed between validate and begin answers 404', async () => {
    const req = input();
    const error = await rejection(
      service({
        git: {
          checkNewWorktree: async () => {
            await projects.remove(projectId);
            return null;
          },
        },
      }).start(req),
    );
    expect(error.status).toBe(404);
    expect(actions.get(req.requestId)).toBeUndefined();
    expect(listSessions(store.db)).toHaveLength(0);
  });

  it('stop on a stopped session ends as already-stopped and calls no CLI', async () => {
    const s = service();
    const view = await s.start(input());
    expect(await s.stop(view.id)).toBe('stopped');
    await poll();
    expect(ctx.sessionView(view.id)?.state).toBe('stopped');
    const stopSpy = vi.spyOn(adapter, 'stop');
    expect(await s.stop(view.id)).toBe('already-stopped');
    expect(stopSpy).not.toHaveBeenCalled();
    expect(listActionsOfKind(store.db, 'session.stop').at(-1)?.result).toBe('already-stopped');
  });

  it('remove stops a timed-out --bg found by worktree path', async () => {
    // claude --bg created the session, but its answer came too late: no ids were recorded.
    const timedOut: AgentAdapter = {
      ...adapter,
      start: async (startInput) => {
        await adapter.start(startInput);
        throw new StartError('Claude Code did not answer in time.');
      },
    };
    const stopSpy = vi.spyOn(timedOut, 'stop');
    const s = service({ adapter: timedOut });
    const view = await s.start(input());
    expect(view.state).toBe('failed');
    expect(getSession(store.db, view.id)?.claudeSessionId).toBeNull();
    const [entry] = filterByCwd(await adapter.list(), worktree());
    if (entry === undefined) throw new Error('the fake holds no session for the worktree');

    await s.remove(view.id, true);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy.mock.calls[0]?.[0].shortId).toBe(entry.id);
    expect(existsSync(worktree())).toBe(false);
    expect(getSession(store.db, view.id)).toBeUndefined();
  });

  it('remove refuses a dirty worktree and keeps everything', async () => {
    const s = service();
    const view = await s.start(input());
    writeFileSync(join(worktree(), 'draft.txt'), 'work in progress\n');
    const error = await rejection(s.remove(view.id, true));
    expect(error.status).toBe(409);
    expect(error.message).toBe(
      'The worktree has uncommitted changes or untracked files. Commit or remove them first.',
    );
    expect(existsSync(join(worktree(), 'draft.txt'))).toBe(true);
    expect(getSession(store.db, view.id)).toBeDefined();
    expect(fake.argv().some((argv) => argv[0] === 'stop')).toBe(false);
  });

  it('remove stops, closes the terminal and removes a clean worktree, branch kept', async () => {
    let terminalAtRemove: unknown = 'not called';
    let terminalId = '';
    const s = service({
      git: {
        removeWorktree: (root, path, options) => {
          terminalAtRemove = registry.get(terminalId);
          return removeWorktree(root, path, options);
        },
      },
    });
    const view = await s.start(input());
    terminalId = (await s.open(view.id, SIZE)).terminalId;
    await s.remove(view.id, true);
    expect(terminalAtRemove).toBeUndefined();
    expect(fake.argv().some((argv) => argv[0] === 'stop')).toBe(true);
    expect(existsSync(worktree())).toBe(false);
    expect(git(repo.root, ['branch', '--list', 'orch/upload-fix'])).toContain('orch/upload-fix');
    expect(getSession(store.db, view.id)).toBeUndefined();
    expect(published.some((m) => m.kind === 'session-removed' && m.sessionId === view.id)).toBe(
      true,
    );
  });

  it('a refused remove leaves the session running', async () => {
    const s = service();
    const view = await s.start(input());
    writeFileSync(join(worktree(), 'draft.txt'), 'work in progress\n');
    const error = await rejection(s.remove(view.id, true));
    expect(error).toMatchObject({
      status: 409,
      message:
        'The worktree has uncommitted changes or untracked files. Commit or remove them first.',
    });
    expect(ctx.sessionView(view.id)?.state).toBe('running');
    expect(fake.argv().some((argv) => argv[0] === 'stop')).toBe(false);
    expect(actions.pending()).toHaveLength(0);
  });

  it('a stuck folder is removed through the service', async () => {
    const other = await createTempRepo({ dirName: 'acme app Ä' });
    extraRepos.push(other);
    trust(other.root);
    const project = await projects.add({
      path: other.root,
      checkCommands: { test: null, lint: null, typecheck: null },
      copyList: [],
      branchPrefix: 'orch/',
    });
    const path = join(other.root, '.claude', 'worktrees', 'upload-fix');
    let calls = 0;
    const s = service({
      git: {
        removeWorktree: async (root, folder) => {
          calls += 1;
          if (calls > 1) return removeWorktree(root, folder);
          // Git unregistered the worktree and deleted its .git file, but Windows kept files.
          await writeRemovalMarker(root, folder);
          rmSync(join(root, '.git', 'worktrees', 'upload-fix'), { recursive: true, force: true });
          rmSync(join(folder, '.git'));
          return { refused: 'git worktree remove failed: in use' };
        },
      },
    });
    const view = await s.start(input({ projectId: project.id, base: 'local' }));
    expect(existsSync(join(path, 'README.md'))).toBe(true);
    expect((await rejection(s.remove(view.id, true))).status).toBe(409);
    expect(existsSync(join(path, 'README.md'))).toBe(true);
    expect(git(other.root, ['worktree', 'list', '--porcelain'])).not.toContain('upload-fix');
    await s.remove(view.id, true);
    expect(existsSync(path)).toBe(false);
    expect(getSession(store.db, view.id)).toBeUndefined();
  });

  it('refuses with the list before stopping', async () => {
    const s = service();
    const view = await s.start(input());
    editCopiedEnv();
    expect(await rejection(s.remove(view.id, true))).toMatchObject({
      status: 409,
      // Neutral wording: other API clients have no dialog button to name.
      message:
        'The worktree holds files Git ignores, and removing it deletes them. Confirm the list to remove it with these files.',
      details: { kind: 'ignored-files', entries: ['.env'], more: 0, digest: ENV_DIGEST },
    });
    expect(ctx.sessionView(view.id)?.state).toBe('running');
    expect(fake.argv().some((argv) => argv[0] === 'stop')).toBe(false);
    expect(actions.pending()).toHaveLength(0);
    expect(readFileSync(join(worktree(), '.env'), 'utf8')).toBe(EDITED_ENV);
  });

  it('removes with a matching digest', async () => {
    const s = service();
    const view = await s.start(input());
    editCopiedEnv();
    await s.remove(view.id, true, { digest: ENV_DIGEST });
    expect(existsSync(worktree())).toBe(false);
    expect(getSession(store.db, view.id)).toBeUndefined();
    const [record] = listActionsOfKind(store.db, 'session.remove');
    expect(record?.params).toEqual({
      sessionId: view.id,
      confirm: true,
      deleteIgnored: { digest: ENV_DIGEST },
    });
  });

  it('answers a fresh 409 when the digest differs', async () => {
    const s = service();
    const view = await s.start(input());
    editCopiedEnv();
    const exclude = join(repo.root, '.git', 'info', 'exclude');
    writeFileSync(exclude, `${readFileSync(exclude, 'utf8')}*.log\n`);
    writeFileSync(join(worktree(), 'build.log'), 'log\n');
    expect(await rejection(s.remove(view.id, true, { digest: ENV_DIGEST }))).toMatchObject({
      status: 409,
      details: {
        kind: 'ignored-files',
        entries: ['.env', 'build.log'],
        more: 0,
        digest: ignoredDigest(['.env', 'build.log']),
      },
    });
    expect(existsSync(join(worktree(), 'build.log'))).toBe(true);
    expect(ctx.sessionView(view.id)?.state).toBe('running');
    expect(fake.argv().some((argv) => argv[0] === 'stop')).toBe(false);
  });

  it('a refusal after the stop carries the list', async () => {
    // The list changes between the check and git: the check saw nothing, the remove sees .env.
    const s = service({ git: { checkRemovable: () => Promise.resolve({ kind: 'ok' }) } });
    const view = await s.start(input());
    editCopiedEnv();
    expect(await rejection(s.remove(view.id, true))).toMatchObject({
      status: 409,
      message: IGNORED_FILES_MESSAGE,
      details: { kind: 'ignored-files', entries: ['.env'], more: 0, digest: ENV_DIGEST },
    });
    expect(fake.argv().some((argv) => argv[0] === 'stop')).toBe(true);
    expect(readFileSync(join(worktree(), '.env'), 'utf8')).toBe(EDITED_ENV);
    expect(getSession(store.db, view.id)).toBeDefined();
  });

  it('a resumed remove with a stale digest fails and keeps the files', async () => {
    const s = service();
    const view = await s.start(input());
    editCopiedEnv();
    const stale = actions.begin('session.remove', {
      sessionId: view.id,
      confirm: true,
      deleteIgnored: { digest: ignoredDigest(['other.log']) },
    });
    await service().resumePending();
    expect(actions.get(stale.id)?.status).toBe('failed');
    expect(readFileSync(join(worktree(), '.env'), 'utf8')).toBe(EDITED_ENV);
    expect(getSession(store.db, view.id)).toBeDefined();
  });

  it('a resumed remove keeps deleteIgnored', async () => {
    const s = service();
    const view = await s.start(input());
    editCopiedEnv();
    // A resumed remove without a confirmed list keeps the ignored files.
    const plain = actions.begin('session.remove', { sessionId: view.id, confirm: true });
    await service().resumePending();
    expect(actions.get(plain.id)?.status).toBe('failed');
    expect(readFileSync(join(worktree(), '.env'), 'utf8')).toBe(EDITED_ENV);
    // A crash between actions.begin and removeWorktree after the user confirmed the list.
    const confirmed = actions.begin('session.remove', {
      sessionId: view.id,
      confirm: true,
      deleteIgnored: { digest: ENV_DIGEST },
    });
    await service().resumePending();
    expect(actions.get(confirmed.id)?.status).toBe('done');
    expect(existsSync(worktree())).toBe(false);
    expect(getSession(store.db, view.id)).toBeUndefined();
  });

  it('a session whose project row is gone can be removed', async () => {
    const s = service();
    const view = await s.start(input());
    store.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    await s.remove(view.id, true);
    expect(getSession(store.db, view.id)).toBeUndefined();
    // Without a project nothing reaches the folder delete.
    expect(existsSync(join(worktree(), 'README.md'))).toBe(true);
  });

  it('remove of a failed start with a locked entry ends removed', async () => {
    const other = await createTempRepo({ dirName: 'acme app Ä' });
    extraRepos.push(other);
    trust(other.root);
    const project = await projects.add({
      path: other.root,
      checkCommands: { test: null, lint: null, typecheck: null },
      copyList: [],
      branchPrefix: 'orch/',
    });
    const path = join(other.root, '.claude', 'worktrees', 'report-export');
    const addTimeouts: (number | undefined)[] = [];
    // The add runs, then is killed while initializing: our timeout fired before git unlocked.
    const killedAdd: typeof runGit = async (args, opts) => {
      const res = await runGit(args, opts);
      if (args[1] !== 'add') return res;
      addTimeouts.push(opts.timeoutMs);
      const admin = join(other.root, '.git', 'worktrees', 'report-export');
      writeFileSync(join(admin, 'locked'), 'initializing');
      writeFileSync(join(admin, 'HEAD'), `${git(other.root, ['rev-parse', 'main'])}\n`);
      rmSync(join(path, 'README.md'));
      return { code: -1, stdout: '', stderr: 'git timed out after 120 s' };
    };
    let checked: unknown;
    const s = service({
      git: {
        createWorktree: (i) => createWorktree(i, { runGit: killedAdd }),
        checkRemovable: async (root, folder, i) => {
          const result = await checkRemovable(root, folder, i);
          checked = { started: i.started, kind: result.kind };
          return result;
        },
      },
    });
    const view = await s.start(
      input({ projectId: project.id, task: 'report-export', base: 'local' }),
    );
    expect(view.state).toBe('failed');
    expect(addTimeouts).toEqual([120_000]);
    expect(git(other.root, ['worktree', 'list', '--porcelain'])).toContain('locked initializing');
    // A Claude session id seen by a poll is not a start: only `session.started` is.
    store.append({
      id: `session:${view.id}:observed:test`,
      type: 'session.observed',
      at: clock(),
      projectId: project.id,
      sessionId: view.id,
      payload: { observed: null, claudeSessionId: 'claude-demo', shortId: 'demo' },
    });
    await s.remove(view.id, true);
    expect(checked).toEqual({ started: false, kind: 'never-started' });
    expect(existsSync(path)).toBe(false);
    expect(git(other.root, ['worktree', 'list', '--porcelain'])).not.toContain('report-export');
    expect(git(other.root, ['branch', '--list', 'orch/report-export'])).toContain(
      'orch/report-export',
    );
    expect(getSession(store.db, view.id)).toBeUndefined();
  });

  it('a failed start whose worktree was made counts as started: a user lock is refused', async () => {
    trust(join(repo.root, '..', 'elsewhere'));
    const s = service();
    const view = await s.start(input({ task: 'report-export' }));
    expect(view.state).toBe('failed');
    const path = worktree('report-export');
    git(repo.root, ['worktree', 'lock', '--reason', 'keep', path]);
    expect(await rejection(s.remove(view.id, true))).toMatchObject({
      status: 409,
      message: `The worktree is locked (keep). Unlock it with git worktree unlock "${path}", then try again.`,
    });
    expect(existsSync(join(path, 'README.md'))).toBe(true);
    expect(getSession(store.db, view.id)).toBeDefined();
  });

  it('remove passes started for a session that started', async () => {
    let checked: boolean | undefined;
    let removedWith: boolean | undefined;
    const s = service({
      git: {
        checkRemovable: (root, folder, i) => {
          checked = i.started;
          return checkRemovable(root, folder, i);
        },
        removeWorktree: (root, folder, options) => {
          removedWith = options?.started;
          return removeWorktree(root, folder, options);
        },
      },
    });
    const view = await s.start(input());
    await s.remove(view.id, true);
    expect(checked).toBe(true);
    expect(removedWith).toBe(true);
  });

  it('a retried remove finishes when only the empty worktree folder was left', async () => {
    let calls = 0;
    const s = service({
      git: {
        removeWorktree: (root, path) => {
          calls += 1;
          if (calls > 1) return removeWorktree(root, path);
          // Git removed the worktree, but a process still held the empty folder.
          git(root, ['worktree', 'remove', path]);
          mkdirSync(path);
          return Promise.resolve({ refused: 'git worktree remove failed: in use' });
        },
      },
    });
    const view = await s.start(input());
    expect((await rejection(s.remove(view.id, true))).status).toBe(409);
    expect(getSession(store.db, view.id)).toBeDefined();
    // Changes in the main folder do not belong to the removed worktree.
    writeFileSync(join(repo.root, 'notes.txt'), 'draft');
    await s.remove(view.id, true);
    expect(existsSync(worktree())).toBe(false);
    expect(getSession(store.db, view.id)).toBeUndefined();
  });

  it('a retry of a start interrupted twice fails without a third attempt', async () => {
    const req = input();
    actions.begin('session.start', { ...req }, req.requestId);
    actions.begin('session.start', { ...req }, req.requestId);
    const error = await rejection(service().start(req));
    expect(error).toMatchObject({ status: 409, message: INTERRUPTED_TWICE });
    expect(actions.get(req.requestId)).toMatchObject({ status: 'failed', attempts: 2 });
    expect(bgCalls()).toHaveLength(0);
    expect(existsSync(worktree())).toBe(false);
  });

  it('a request id used by another action kind answers 409', async () => {
    const req = input();
    actions.begin('project.add', { path: repo.root }, req.requestId);
    actions.finish(req.requestId, { projectId });
    const error = await rejection(service().start(req));
    expect(error.status).toBe(409);
    expect(listSessions(store.db)).toHaveLength(0);
    expect(bgCalls()).toHaveLength(0);
  });

  it('checks the task name before anything else', async () => {
    const error = await rejection(
      service().start(
        input({ projectId: 'no-such-project', task: '..\\escape', branch: 'orch/x' }),
      ),
    );
    expect(error).toMatchObject({ status: 422, field: 'task' });
  });

  it('open logs its action before it closes a leftover terminal', async () => {
    const s = service();
    const view = await s.start(input());
    await s.stop(view.id);
    await poll();
    let begunAtClose = false;
    vi.spyOn(registry, 'closeSession').mockImplementation(() => {
      begunAtClose = readEvents(store.db).some(
        (e) =>
          e.type === 'action.started' && (e.payload as { kind?: string }).kind === 'session.open',
      );
      return Promise.resolve();
    });
    await s.open(view.id, SIZE, { resume: true });
    expect(begunAtClose).toBe(true);
  });

  it('stop and remove answer 409 while the start is still pending', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gated: AgentAdapter = {
      ...adapter,
      start: async (startInput) => {
        await gate;
        return adapter.start(startInput);
      },
    };
    const s = service({ adapter: gated });
    const started = s.start(input());
    await waitFor(() => Promise.resolve(listSessions(store.db).length === 1));
    const [row] = listSessions(store.db);
    if (row === undefined) throw new Error('no session row');
    expect(await rejection(s.stop(row.id))).toMatchObject({
      status: 409,
      message: STILL_STARTING_MESSAGE,
    });
    expect(await rejection(s.remove(row.id, true))).toMatchObject({
      status: 409,
      message: STILL_STARTING_MESSAGE,
    });
    release();
    await started;
    expect(existsSync(worktree())).toBe(true);
  });

  it('a resumed remove never removes a worktree with changes', async () => {
    const s = service();
    const view = await s.start(input());
    // A crash right after the remove was logged; the user then edited the worktree.
    const record = actions.begin('session.remove', { sessionId: view.id, confirm: true });
    writeFileSync(join(worktree(), 'draft.txt'), 'work in progress\n');
    await service().resumePending();
    expect(existsSync(join(worktree(), 'draft.txt'))).toBe(true);
    expect(getSession(store.db, view.id)).toBeDefined();
    expect(actions.get(record.id)?.status).toBe('failed');
  });

  it('builds the VS Code link with each path segment encoded', () => {
    expect(vscodeFileUrl('C:\\acme-app\\.claude\\worktrees\\a#b?c d')).toBe(
      'vscode://file/C:/acme-app/.claude/worktrees/a%23b%3Fc%20d',
    );
  });

  it('reveal opens the worktree in Explorer and in VS Code only when code is found', async () => {
    const opened: string[] = [];
    const s = service({
      shell: {
        openPath: (p) => {
          opened.push(`path:${p}`);
          return Promise.resolve('');
        },
        openExternal: (url) => {
          opened.push(`url:${url}`);
          return Promise.resolve();
        },
      },
      whereCode: () => Promise.resolve(true),
    });
    const view = await s.start(input());
    await s.reveal(view.id, 'explorer');
    await s.reveal(view.id, 'vscode');
    expect(opened[0]).toBe(`path:${worktree()}`);
    expect(opened[1]).toBe(`url:${vscodeFileUrl(worktree())}`);
    const without = service({ whereCode: () => Promise.resolve(false) });
    expect(await without.vscodeAvailable()).toBe(false);
    expect((await rejection(without.reveal(view.id, 'vscode'))).status).toBe(409);
  });
});

/** A promise a test opens by hand; `reached` turns true once code waits on it. */
function gate(): { wait: () => Promise<void>; release: () => void; reached: () => boolean } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  let reached = false;
  return {
    wait: () => {
      reached = true;
      return opened;
    },
    release: () => {
      open();
    },
    reached: () => reached,
  };
}

/** The checks with the first prepareMods call (the one before the session row) held. */
function checksHeldBeforeRow(held: ReturnType<typeof gate>) {
  const checks = failClosedChecks();
  let calls = 0;
  return {
    ...checks,
    prepareMods: async (session: Parameters<typeof checks.prepareMods>[0]) => {
      calls += 1;
      if (calls === 1) await held.wait();
      return checks.prepareMods(session);
    },
  };
}

/**
 * Checks that call `run` once, right after a start wrote its session files: the last moment a
 * cancel still counts. The allow rules are read again in that tick, before the last checkpoint.
 */
function checksAfterFiles(run: (sessionId: string) => void): SessionStartChecks {
  const checks = failClosedChecks();
  let ran = false;
  return {
    ...checks,
    allowRules: (id) => {
      const [row] = listSessions(store.db);
      if (!ran && row !== undefined && existsSync(sessionFiles(paths, row.id).settings)) {
        ran = true;
        run(row.id);
      }
      return checks.allowRules(id);
    },
  };
}

describe('cancel a start', { timeout: 60_000 }, () => {
  it('says the cancel texts the user sees, word for word', () => {
    expect(START_CANCELLED).toBe('Start cancelled.');
    expect(CANCEL_TOO_LATE).toBe(
      'Too late to cancel: the session is already starting. Remove it once it shows.',
    );
  });

  it('a cancel before the session row fails the start and leaves nothing behind', async () => {
    const held = gate();
    const s = service({ checks: checksHeldBeforeRow(held) });
    const req = input();
    const started = rejection(s.start(req));
    await waitFor(() => held.reached());
    s.cancelStart(req.requestId);
    held.release();
    expect(await started).toMatchObject({ status: 409, message: START_CANCELLED });
    expect(actions.get(req.requestId)).toMatchObject({ status: 'failed', error: START_CANCELLED });
    expect(listSessions(store.db)).toHaveLength(0);
    expect(existsSync(worktree())).toBe(false);
    expect(bgCalls()).toHaveLength(0);
    // The cancel is logged before the start acts on it.
    const types = readEvents(store.db).map((e) =>
      e.type === 'action.step' ? `step:${(e.payload as { name: string }).name}` : e.type,
    );
    expect(types.indexOf('step:cancel')).toBeGreaterThan(-1);
    expect(types.indexOf('step:cancel')).toBeLessThan(types.indexOf('action.failed'));
    expect(types).not.toContain('session.created');
  });

  it('a cancel after the worktree and files exist removes all of it and the unused branch', async () => {
    const req = input();
    let id = '';
    let had: boolean[] = [];
    const s = service({
      checks: checksAfterFiles((sessionId) => {
        id = sessionId;
        const debugLog = debugLogFile(paths, id);
        mkdirSync(join(debugLog, '..'), { recursive: true });
        writeFileSync(debugLog, 'debug output');
        had = [worktree(), hookTokenFile(paths, id), debugLog].map((path) => existsSync(path));
        s.cancelStart(req.requestId);
      }),
    });
    expect(await rejection(s.start(req))).toMatchObject({ status: 409, message: START_CANCELLED });
    expect(had).toEqual([true, true, true]);
    expect(getSession(store.db, id)).toBeUndefined();
    expect(existsSync(worktree())).toBe(false);
    expect(existsSync(hookTokenFile(paths, id))).toBe(false);
    expect(existsSync(debugLogFile(paths, id))).toBe(false);
    expect(existsSync(sessionFiles(paths, id).dir)).toBe(false);
    // The branch this start made has no commit: it goes too.
    expect(git(repo.root, ['branch', '--list', 'orch/upload-fix'])).toBe('');
    expect(readEvents(store.db).some((e) => e.type === 'session.removed')).toBe(true);
    expect(published.some((m) => m.kind === 'session-removed' && m.sessionId === id)).toBe(true);
    expect(actions.get(req.requestId)).toMatchObject({ status: 'failed', error: START_CANCELLED });
    expect(bgCalls()).toHaveLength(0);
  });

  it('a cancel keeps a branch the start adopted instead of making it', async () => {
    const held = gate();
    const s = service({
      git: {
        createWorktree: async (args) => {
          await held.wait();
          return createWorktree(args);
        },
      },
    });
    const req = input();
    const started = rejection(s.start(req));
    await waitFor(() => held.reached());
    // Someone makes the branch after the start checked it; the worktree add adopts it.
    git(repo.root, ['branch', 'orch/upload-fix', 'main']);
    s.cancelStart(req.requestId);
    held.release();
    expect(await started).toMatchObject({ status: 409, message: 'Start cancelled.' });
    expect(existsSync(worktree())).toBe(false);
    expect(git(repo.root, ['branch', '--list', 'orch/upload-fix'])).toContain('orch/upload-fix');
  });

  it('a cancel keeps the branch once it holds a commit', async () => {
    const req = input();
    const s = service({
      checks: checksAfterFiles(() => {
        writeFileSync(join(worktree(), 'notes.txt'), 'work\n');
        git(worktree(), ['add', 'notes.txt']);
        git(worktree(), ['commit', '-m', 'work']);
        s.cancelStart(req.requestId);
      }),
    });
    expect(await rejection(s.start(req))).toMatchObject({ status: 409, message: START_CANCELLED });
    expect(existsSync(worktree())).toBe(false);
    expect(listSessions(store.db)).toHaveLength(0);
    expect(git(repo.root, ['branch', '--list', 'orch/upload-fix'])).toContain('orch/upload-fix');
  });

  it('a cancel once claude-bg began answers 409 too late and the start completes', async () => {
    const held = gate();
    const gated: AgentAdapter = {
      ...adapter,
      start: async (startInput) => {
        await held.wait();
        return adapter.start(startInput);
      },
    };
    const s = service({ adapter: gated });
    const req = input();
    const started = s.start(req);
    await waitFor(() => held.reached());
    expect(() => {
      s.cancelStart(req.requestId);
    }).toThrow(expect.objectContaining({ status: 409, message: CANCEL_TOO_LATE }) as Error);
    held.release();
    const view = await started;
    expect(view.state).toBe('running');
    expect(existsSync(worktree())).toBe(true);
    expect(
      readEvents(store.db).some(
        (e) => e.type === 'action.step' && (e.payload as { name: string }).name === 'cancel',
      ),
    ).toBe(false);
  });

  it('a cancelled start is not started again after a crash', async () => {
    const held = gate();
    const s = service({
      git: {
        copyIntoWorktree: async (...args) => {
          // The app "crashes" here: this attempt never goes on.
          await held.wait();
          return copyIntoWorktree(...args);
        },
      },
    });
    const req = input();
    void s.start(req).catch(() => undefined);
    await waitFor(() => held.reached());
    const [row] = listSessions(store.db);
    if (row === undefined) throw new Error('no session row');
    s.cancelStart(req.requestId);
    // The next app run continues the pending start: it honours the logged cancel.
    await service().resumePending();
    expect(bgCalls()).toHaveLength(0);
    expect(getSession(store.db, row.id)).toBeUndefined();
    expect(existsSync(worktree())).toBe(false);
    expect(actions.get(req.requestId)).toMatchObject({ status: 'failed', error: START_CANCELLED });
  });

  it('a cancel whose cleanup is refused leaves a failed start with the reason', async () => {
    const req = input();
    const s = service({
      checks: checksAfterFiles(() => {
        // An untracked file: removeWorktree never deletes it, so the cleanup stops.
        writeFileSync(join(worktree(), 'draft.txt'), 'work in progress\n');
        s.cancelStart(req.requestId);
      }),
    });
    const reason =
      'Start cancelled. The worktree has uncommitted changes or untracked files. Commit or remove them first.';
    const view = await s.start(req);
    expect(view.state).toBe('failed');
    expect(view.stateReason).toBe(reason);
    expect(actions.get(req.requestId)).toMatchObject({ status: 'failed', error: reason });
    expect(existsSync(join(worktree(), 'draft.txt'))).toBe(true);
    expect(getSession(store.db, view.id)).toBeDefined();
    expect(bgCalls()).toHaveLength(0);
  });

  it('a logged cancel is honoured even after two cut-off attempts', async () => {
    const held = gate();
    const s = service({
      git: {
        copyIntoWorktree: async (...args) => {
          await held.wait();
          return copyIntoWorktree(...args);
        },
      },
    });
    const req = input();
    void s.start(req).catch(() => undefined);
    await waitFor(() => held.reached());
    s.cancelStart(req.requestId);
    // The first run "crashes" here, a second one is cut off too.
    actions.begin('session.start', actions.get(req.requestId)?.params, req.requestId);
    expect(actions.get(req.requestId)?.attempts).toBe(2);
    await service().resumePending();
    expect(actions.get(req.requestId)).toMatchObject({ status: 'failed', error: START_CANCELLED });
    expect(listSessions(store.db)).toHaveLength(0);
    expect(existsSync(worktree())).toBe(false);
    expect(bgCalls()).toHaveLength(0);
  });

  it('a cancel while the start is still being checked stops it before anything is logged', async () => {
    const held = gate();
    const s = service({
      git: {
        checkNewWorktree: async (...args) => {
          await held.wait();
          return checkNewWorktree(...args);
        },
      },
    });
    const req = input();
    const started = rejection(s.start(req));
    await waitFor(() => held.reached());
    s.cancelStart(req.requestId);
    held.release();
    expect(await started).toMatchObject({ status: 409, message: START_CANCELLED });
    expect(actions.get(req.requestId)).toBeUndefined();
    expect(listSessions(store.db)).toHaveLength(0);
  });

  it('answers 404 for an unknown start and 409 for a finished one', async () => {
    const s = service();
    expect(() => {
      s.cancelStart('request-unknown');
    }).toThrow(expect.objectContaining({ status: 404 }) as Error);
    const req = input();
    await s.start(req);
    expect(() => {
      s.cancelStart(req.requestId);
    }).toThrow(expect.objectContaining({ status: 409, message: CANCEL_TOO_LATE }) as Error);
    actions.begin('project.add', { path: repo.root }, 'request-other-kind');
    expect(() => {
      s.cancelStart('request-other-kind');
    }).toThrow(expect.objectContaining({ status: 404 }) as Error);
  });
});

describe('the takeover check of a resumed start', { timeout: 60_000 }, () => {
  const stepNames = (requestId: string): string[] =>
    actions.get(requestId)?.steps.map((step) => step.name) ?? [];

  const inWorktree = async (): Promise<AgentEntry[]> =>
    filterByCwd(await adapter.list(), worktree());

  /** The app "crashes" right after `claude --bg` ran: the session exists, its step is not logged. */
  async function crashAfterLaunch(req: StartSessionInput): Promise<AgentEntry> {
    let launched = false;
    const crashing: AgentAdapter = {
      ...adapter,
      start: async (startInput) => {
        await adapter.start(startInput);
        launched = true;
        return new Promise<never>(() => undefined);
      },
    };
    void service({ adapter: crashing }).start(req);
    await waitFor(() => launched, 30_000);
    expect(stepNames(req.requestId)).toContain('cancel-closed');
    expect(stepNames(req.requestId)).not.toContain('claude-bg');
    const [entry, ...others] = await inWorktree();
    if (entry === undefined || others.length > 0) throw new Error('expected one session');
    return entry;
  }

  /** An earlier task with the same folder, stopped and removed: only its agents entry is left. */
  async function earlierStoppedSession(): Promise<void> {
    const s = service();
    const view = await s.start(input({ branch: 'orch/earlier' }));
    await s.stop(view.id);
    await poll();
    await s.remove(view.id, true);
    expect(existsSync(worktree())).toBe(false);
  }

  it('takeover: a stopped entry in the folder, attempt 1: a fresh --bg runs, nothing adopted', async () => {
    await earlierStoppedSession();
    const [old] = await inWorktree();
    // How the list shows a session after `claude stop`: done, without a status.
    expect(old).toMatchObject({ state: 'done', status: null });
    const req = input();
    const view = await service().start(req);
    expect(view.state).toBe('running');
    expect(bgCalls()).toHaveLength(2);
    expect(getSession(store.db, view.id)?.claudeSessionId).not.toBe(old?.sessionId);
    // The first attempt does not look for a session at all.
    expect(stepNames(req.requestId).filter((name) => name.startsWith('takeover-check'))).toEqual(
      [],
    );
  });

  it('takeover: a crash after CANCEL_CLOSED_STEP with a live entry started after it: attempt 2 adopts it, no second --bg', async () => {
    const req = input();
    const entry = await crashAfterLaunch(req);
    const view = await service().start(req);
    expect(view.state).not.toBe('failed');
    expect(getSession(store.db, view.id)?.claudeSessionId).toBe(entry.sessionId);
    expect(actions.get(req.requestId)).toMatchObject({ status: 'done', attempts: 2 });
    expect(bgCalls()).toHaveLength(1);
  });

  it('takeover: the same with the entry stopped: attempt 2 starts a new one', async () => {
    const req = input();
    const entry = await crashAfterLaunch(req);
    if (entry.sessionId === null) throw new Error('no session id');
    await adapter.stop({ sessionId: entry.sessionId, shortId: entry.id, cwd: worktree() });
    // Without a status: a live session whose turn ended is also listed as done.
    expect((await inWorktree())[0]).toMatchObject({ state: 'done', status: null });
    const view = await service().start(req);
    expect(view.state).toBe('running');
    expect(getSession(store.db, view.id)?.claudeSessionId).not.toBe(entry.sessionId);
    expect(bgCalls()).toHaveLength(2);
  });

  /** The adapter with the start time of one entry moved to `ms` after the cancel window closed. */
  function listedAt(req: StartSessionInput, entry: AgentEntry, ms: number): AgentAdapter {
    const closed = actions.get(req.requestId)?.steps.find((step) => step.name === 'cancel-closed');
    const startedAt = Date.parse(closed?.at ?? '') + ms;
    return {
      ...adapter,
      list: async () =>
        (await adapter.list()).map((e) => (e.id === entry.id ? { ...e, startedAt } : e)),
    };
  }

  it('takeover: a live entry from before the step is not adopted by attempt 2', async () => {
    const req = input();
    const entry = await crashAfterLaunch(req);
    const view = await service({ adapter: listedAt(req, entry, -6_000) }).start(req);
    expect(getSession(store.db, view.id)?.claudeSessionId).not.toBe(entry.sessionId);
    expect(bgCalls()).toHaveLength(2);
  });

  it('takeover: the window counts from the logged step, not from the resume', async () => {
    const req = input();
    const entry = await crashAfterLaunch(req);
    // The resume is more than a second after the step, so from now on -4 s would be too early.
    await sleep(1_500);
    const view = await service({ adapter: listedAt(req, entry, -4_000) }).start(req);
    expect(getSession(store.db, view.id)?.claudeSessionId).toBe(entry.sessionId);
    expect(bgCalls()).toHaveLength(1);
  });

  it('takeover: the own session is adopted once its first turn ended (done / idle)', async () => {
    const req = input({ prompt: 'acme-first-prompt' });
    await crashAfterLaunch(req);
    const entry = await waitFor(async () => {
      const [e] = await inWorktree();
      return e?.state === 'done' && e.status === 'idle' ? e : undefined;
    }, 30_000);
    // The next app run: the prompt text is gone, only its hash is logged.
    await service().resumePending();
    const [row] = listSessions(store.db);
    expect(row?.claudeSessionId).toBe(entry.sessionId);
    expect(bgCalls()).toHaveLength(1);
    // The first session got the prompt, so nothing says it was not sent.
    expect(getSessionState(store.db, row?.id ?? '')?.notice).toBeNull();
  });

  it('takeover: a foreign session started in the worktree after the step is left alone', async () => {
    const req = input();
    const own = await crashAfterLaunch(req);
    const [row] = listSessions(store.db);
    const files = sessionFiles(paths, row?.id ?? '');
    const foreign = await adapter.start({
      cwd: worktree(),
      settingsFile: files.settings,
      systemPromptFile: files.systemPrompt,
      name: 'my-notes',
      mode: 'auto',
      model: null,
      effort: null,
      prompt: null,
      agentsJson: null,
      pluginDirs: [],
      launchFlags: [],
    });
    const view = await service().start(req);
    expect(getSession(store.db, view.id)?.claudeSessionId).toBe(own.sessionId);
    expect(getSession(store.db, view.id)?.claudeSessionId).not.toBe(foreign.sessionId);
    expect(bgCalls()).toHaveLength(2);
  });

  it('takeover: a crash after claude-bg was logged uses the logged session, without a list', async () => {
    const req = input();
    let recording = false;
    const crashing: ActionRunner = {
      ...actions,
      step: (actionId, name, run) => {
        if (name !== 'record') return actions.step(actionId, name, run);
        recording = true;
        return new Promise<never>(() => undefined);
      },
    };
    void service({ actions: crashing }).start(req);
    await waitFor(() => recording, 30_000);
    expect(stepNames(req.requestId)).toContain('claude-bg');
    const [entry] = await inWorktree();
    const failing: AgentAdapter = { ...adapter, list: () => Promise.reject(new Error('no list')) };
    const view = await service({ adapter: failing }).start(req);
    expect(view.state).not.toBe('failed');
    expect(getSession(store.db, view.id)?.claudeSessionId).toBe(entry?.sessionId);
    expect(bgCalls()).toHaveLength(1);
  });

  it('takeover: cancel answered 204, crash, resume: no session row, no worktree, no branch', async () => {
    await earlierStoppedSession();
    const before = bgCalls().length;
    const req = input();
    let cancelled = false;
    const s = service({
      // The cancel lands at the last moment it counts; the app "crashes" in the cleanup.
      checks: checksAfterFiles(() => {
        s.cancelStart(req.requestId);
        cancelled = true;
      }),
      git: { removeWorktree: () => new Promise<never>(() => undefined) },
    });
    void s.start(req).catch(() => undefined);
    await waitFor(() => cancelled, 30_000);
    expect(actions.get(req.requestId)?.status).toBe('pending');
    await service().resumePending();
    expect(actions.get(req.requestId)).toMatchObject({ status: 'failed', error: START_CANCELLED });
    expect(listSessions(store.db)).toHaveLength(0);
    expect(existsSync(worktree())).toBe(false);
    expect(git(repo.root, ['branch', '--list', 'orch/upload-fix'])).toBe('');
    expect(bgCalls()).toHaveLength(before);
  });

  it('takeover: a session the check finds after a crash is adopted, and a cancel during the check is too late', async () => {
    const req = input();
    const entry = await crashAfterLaunch(req);
    const held = gate();
    const listing: AgentAdapter = {
      ...adapter,
      list: async () => {
        await held.wait();
        return adapter.list();
      },
    };
    const s = service({ adapter: listing });
    const resumed = s.start(req);
    await waitFor(() => held.reached());
    expect(() => {
      s.cancelStart(req.requestId);
    }).toThrow(expect.objectContaining({ status: 409, message: CANCEL_TOO_LATE }) as Error);
    held.release();
    const view = await resumed;
    expect(view.state).not.toBe('failed');
    expect(existsSync(worktree())).toBe(true);
    expect(getSession(store.db, view.id)?.claudeSessionId).toBe(entry.sessionId);
    expect(actions.get(req.requestId)?.status).toBe('done');
    expect(bgCalls()).toHaveLength(1);
  });

  it('takeover: an agents list that fails on attempt 2 fails the start instead of launching twice', async () => {
    const req = input();
    await crashAfterLaunch(req);
    const failing: AgentAdapter = { ...adapter, list: () => Promise.reject(new Error('no list')) };
    const view = await service({ adapter: failing }).start(req);
    expect(view.state).toBe('failed');
    expect(view.stateReason).toBe('Claude Code is not reachable. Try again.');
    expect(bgCalls()).toHaveLength(1);
  });

  const SINCE = Date.parse('2026-12-14T10:00:00.000Z');
  const CWD = 'C:\\work\\acme-app';
  const agent = (change: Partial<AgentEntry>): AgentEntry => ({
    id: 'c0ffee00',
    sessionId: 'c0ffee00-0000-4000-8000-000000000001',
    cwd: CWD,
    kind: 'background',
    state: 'working',
    status: null,
    waitingFor: null,
    name: 'upload-fix',
    startedAt: SINCE,
    pid: null,
    ...change,
  });

  /** The candidate of a start named upload-fix, looked for an hour after the step. */
  const candidate = (entries: AgentEntry[], checkedAt = SINCE + 3_600_000) =>
    takeoverCandidate(entries, CWD, SINCE, 'upload-fix', checkedAt);

  it('takeover: an entry started 6 s before the step is not adopted, 4 s before is', () => {
    expect(TAKEOVER_SKEW_MS).toBe(5_000);
    const at = (startedAt: number | null) => candidate([agent({ startedAt })])?.startedAt;
    expect(at(SINCE - 6_000)).toBeUndefined();
    expect(at(SINCE - 5_001)).toBeUndefined();
    expect(at(SINCE - 5_000)).toBe(SINCE - 5_000);
    expect(at(SINCE - 4_000)).toBe(SINCE - 4_000);
  });

  it('takeover: an entry started past the upper bound is not adopted', () => {
    expect(TAKEOVER_WINDOW_MS).toBe(65_000);
    const at = (startedAt: number) => candidate([agent({ startedAt })])?.startedAt;
    expect(at(SINCE + 65_000)).toBe(SINCE + 65_000);
    expect(at(SINCE + 65_001)).toBeUndefined();
    expect(at(SINCE + 7_200_000)).toBeUndefined();
  });

  it('takeover: a missing, malformed or future start time is not adopted', () => {
    expect(candidate([agent({ startedAt: null })])).toBeUndefined();
    expect(candidate([agent({ startedAt: Number.NaN })])).toBeUndefined();
    // Listed in seconds instead of milliseconds.
    expect(candidate([agent({ startedAt: SINCE / 1_000 })])).toBeUndefined();
    // Inside the window, but later than the check itself (beyond the clock skew).
    const checkedAt = SINCE + 10_000;
    expect(candidate([agent({ startedAt: SINCE + 15_001 })], checkedAt)).toBeUndefined();
    expect(candidate([agent({ startedAt: SINCE + 9_000 })], checkedAt)).toBeDefined();
    // A step time that cannot be read adopts nothing.
    expect(
      takeoverCandidate([agent({})], CWD, Number.NaN, 'upload-fix', checkedAt),
    ).toBeUndefined();
  });

  it('takeover: ended entries are skipped, done with a status is alive', () => {
    for (const state of ['stopped', 'done', 'failed']) {
      const ended = agent({ id: 'ended', state, startedAt: SINCE - 1_000 });
      expect(candidate([ended])).toBeUndefined();
      expect(candidate([ended, agent({ id: 'live' })])?.id).toBe('live');
    }
    expect(candidate([agent({ state: 'done', status: 'idle' })])).toBeDefined();
    expect(candidate([agent({ state: 'stopped', status: 'idle' })])).toBeUndefined();
    expect(candidate([agent({ state: 'failed', status: 'idle' })])).toBeUndefined();
  });

  it('takeover: only the exact worktree folder counts, never a subfolder', () => {
    for (const cwd of [
      `${CWD}\\packages\\docs`,
      `${CWD}\\..\\acme-web`,
      `${CWD}-2`,
      'C:\\work',
      'C:\\work\\acme-web',
    ]) {
      expect(candidate([agent({ cwd })]), cwd).toBeUndefined();
    }
    // The same folder in another spelling.
    for (const cwd of ['c:/WORK/acme-app', `${CWD}\\`]) {
      expect(candidate([agent({ cwd })]), cwd).toBeDefined();
    }
  });

  it('takeover: an entry with another name or none is not adopted', () => {
    expect(candidate([agent({ name: 'my-notes' })])).toBeUndefined();
    expect(candidate([agent({ name: null })])).toBeUndefined();
  });

  it('takeover: of two matches the oldest wins, whatever the list order', () => {
    const own = agent({ id: 'own', startedAt: SINCE + 1_000 });
    const later = agent({ id: 'later', startedAt: SINCE + 20_000 });
    expect(candidate([own, later])?.id).toBe('own');
    expect(candidate([later, own])?.id).toBe('own');
  });
});
