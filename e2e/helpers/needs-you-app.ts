// The app under test for the needs-you flows and the secret sweep (plan Task 21): a built app
// with the fake CLI, one demo project, and helpers to start sessions, read what the fake saw
// (`hookout`, `ran`), read the event log and drive the cards. It owns its temp folders; a test
// closes and relaunches the app on the same folders to cover a restart.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, type ElectronApplication, type Page } from '@playwright/test';
import type { AppSnapshot, CaseView, SessionView } from '../../src/shared/api-types';
import type { PreloadApi } from '../../src/shared/preload-api';
import { hookOutFile, ranFile } from '../../tooling/fake-claude/store.mjs';
import { createDemoRepo, type DemoRepo } from '../fixtures/demo-repo';
import { cleanupFakeClaude, closeApp, launchApp, makeTempDir, removeTempDir } from '../launch';

/**
 * Ends the hook helpers still waiting on a case of this app (an asker polls until its deadline,
 * 570 s, when nobody answers); they hold the session's folder and would block its removal.
 */
function endHookHelpers(stateDir: string): void {
  const marker = join(stateDir, 'bin', 'hook-helper.js').replace(/'/g, "''");
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${marker}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
}

const FAKE_CLAUDE = resolve(__dirname, '..', '..', 'tooling', 'fake-claude', 'cli.mjs');

/** A fake scenario: a name from tooling/fake-claude/scenarios, or the scenario itself. */
export type FakeScenario = string | { steps: readonly object[] };

export interface FakeAgent {
  id: string;
  sessionId: string;
  pid: number;
  name: string;
  state: string;
}

export interface EventRow {
  seq: number;
  type: string;
  sessionId: string | null;
  payload: Record<string, unknown>;
}

export interface NeedsYouApp {
  readonly repo: DemoRepo;
  readonly dataDir: string;
  readonly stateDir: string;
  readonly claudeHome: string;
  app(): ElectronApplication;
  page(): Page;
  /** Launches the app on the folders; waits until the renderer is connected. */
  launch(scenarios?: Record<string, FakeScenario>): Promise<void>;
  /** Quits the app process (not through the window gate). */
  close(): Promise<void>;
  api<T>(method: string, path: string, body?: unknown): Promise<T>;
  startSession(
    task: string,
    options?: { prompt?: string; mode?: 'auto' | 'manual' },
  ): Promise<void>;
  sessionByTask(task: string): Promise<SessionView>;
  cases(task?: string): Promise<CaseView[]>;
  fakeAgent(name: string): FakeAgent;
  /** The parsed lines a session's hooks printed (what the fake got from the hook helper). */
  hookOut(name: string): Record<string, unknown>[];
  /** The commands the fake really ran for a session. */
  ranCommands(name: string): string[];
  /** The tool inputs the fake really ran, as the fake got them after any `updatedInput`. */
  ranInputs(name: string): Record<string, unknown>[];
  events(types?: readonly string[]): EventRow[];
  /** Lets a fake session pass a gate of its scenario (`terminal-yes` is the terminal's answer). */
  releaseGate(name: string, gate: string): void;
  /** Ends the fake workers and removes the repo and every temp folder. */
  dispose(): Promise<void>;
}

export interface NeedsYouOptions {
  /** A separate state folder (the sweep scans both folders). */
  separateState?: boolean;
}

export async function createNeedsYouApp(options: NeedsYouOptions = {}): Promise<NeedsYouApp> {
  const dataDir = makeTempDir('orchtopus-e2e-data-');
  const stateDir = options.separateState === true ? makeTempDir('orchtopus-e2e-state-') : dataDir;
  const claudeHome = makeTempDir('orchtopus-e2e-claude-');
  const repo = await createDemoRepo();
  // The fake CLI reads workspace trust from the Claude home, like the real one. The key is the
  // real path: the app works with the expanded form of an 8.3 short temp path (CI runners have
  // such a TEMP), and a trust entry under the short form would not cover the worktree.
  writeFileSync(
    join(claudeHome, '.claude.json'),
    JSON.stringify({
      projects: {
        [realpathSync.native(repo.root).replace(/\\/g, '/')]: { hasTrustDialogAccepted: true },
      },
    }),
  );

  let current: ElectronApplication | undefined;
  let currentPage: Page | undefined;
  let projectAdded = false;

  const page = (): Page => {
    if (currentPage === undefined) throw new Error('app not started');
    return currentPage;
  };
  const api = <T>(method: string, path: string, body?: unknown): Promise<T> =>
    page().evaluate(
      async ({ method, path, body }) => {
        const bridge = (window as unknown as { orchtopus: PreloadApi }).orchtopus;
        const { baseUrl, token } = await bridge.connection();
        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`${method} ${path}: ${String(res.status)} ${text}`);
        return (text === '' ? undefined : JSON.parse(text)) as T;
      },
      { method, path, body },
    );

  const fakeEnv = (): NodeJS.ProcessEnv => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeHome });
  const fakeHome = (): string => join(claudeHome, 'fake');

  const fakeAgent = (name: string): FakeAgent => {
    const out = execFileSync(process.execPath, [FAKE_CLAUDE, 'agents', '--json', '--all'], {
      env: fakeEnv(),
      encoding: 'utf8',
      windowsHide: true,
    });
    const agent = (JSON.parse(out) as FakeAgent[]).find((a) => a.name === name);
    if (agent === undefined) throw new Error(`No fake session ${name}`);
    return agent;
  };
  const jsonLines = (file: string): Record<string, unknown>[] =>
    existsSync(file)
      ? readFileSync(file, 'utf8')
          .split('\n')
          .filter((line) => line.trim() !== '')
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];

  const launch = async (scenarios: Record<string, FakeScenario> = {}): Promise<void> => {
    const launched = await launchApp({
      dataDir,
      claudeHome,
      ...(options.separateState === true ? { stateDir } : {}),
      env: { ORCH_FAKE_SCENARIOS: JSON.stringify(scenarios) },
    });
    current = launched.app;
    currentPage = launched.page;
    await expect(launched.page.getByRole('contentinfo')).toContainText('API connected', {
      timeout: 20_000,
    });
    // The start finishes in the background: routes answer 503 until the app is ready.
    await expect
      .poll(async () => (await api<AppSnapshot>('GET', '/v1/state')).ready, { timeout: 30_000 })
      .toBe(true);
    if (!projectAdded) {
      await api('POST', '/v1/projects', {
        path: repo.root,
        checkCommands: { test: null, lint: null, typecheck: null },
        copyList: [],
        branchPrefix: 'orch/',
        requestId: 'needs-you-add-project',
      });
      projectAdded = true;
    }
  };

  return {
    repo,
    dataDir,
    stateDir,
    claudeHome,
    app: () => {
      if (current === undefined) throw new Error('app not started');
      return current;
    },
    page,
    launch,
    close: async () => {
      const app = current;
      current = undefined;
      currentPage = undefined;
      if (app !== undefined) await closeApp(app);
    },
    api,
    startSession: async (task, opts = {}) => {
      await api('POST', '/v1/sessions', {
        projectId: 'acme-app',
        task,
        branch: `orch/${task}`,
        base: 'local',
        prompt: opts.prompt ?? 'Fix the upload of large files.',
        model: null,
        effort: null,
        mode: opts.mode ?? 'manual',
        requestId: `needs-you-${task}-${Math.random().toString(36).slice(2, 8)}`,
      });
    },
    sessionByTask: async (task) => {
      const state = await api<AppSnapshot>('GET', '/v1/state');
      const session = state.sessions.find((s) => s.task === task);
      if (session === undefined) throw new Error(`No session ${task}`);
      return session;
    },
    cases: async (task) => {
      const state = await api<AppSnapshot>('GET', '/v1/state');
      return state.cases.filter((c) => task === undefined || c.sessionTask === task);
    },
    fakeAgent,
    hookOut: (name) => jsonLines(hookOutFile(fakeHome(), fakeAgent(name).id)),
    ranInputs: (name) =>
      jsonLines(ranFile(fakeHome(), fakeAgent(name).id)).map(
        (line) => line['tool_input'] as Record<string, unknown>,
      ),
    ranCommands: (name) =>
      jsonLines(ranFile(fakeHome(), fakeAgent(name).id)).map((line) => {
        const input = line['tool_input'] as { command?: string } | undefined;
        return input?.command ?? JSON.stringify(input);
      }),
    releaseGate: (name, gate) => {
      execFileSync(process.execPath, [FAKE_CLAUDE, '--fake-release', name, gate], {
        env: fakeEnv(),
        windowsHide: true,
      });
    },
    events: (types) => {
      const db = new Database(join(stateDir, 'state.db'), { readonly: true, fileMustExist: true });
      try {
        const rows = db
          .prepare('SELECT seq, type, session_id AS sessionId, payload FROM events ORDER BY seq')
          .all() as { seq: number; type: string; sessionId: string | null; payload: string }[];
        return rows
          .filter((row) => types === undefined || types.includes(row.type))
          .map((row) => ({ ...row, payload: JSON.parse(row.payload) as Record<string, unknown> }));
      } finally {
        db.close();
      }
    },
    dispose: async () => {
      try {
        if (current !== undefined) await closeApp(current);
      } finally {
        try {
          cleanupFakeClaude(claudeHome);
          endHookHelpers(stateDir);
        } finally {
          await repo.cleanup();
          removeTempDir(claudeHome);
          removeTempDir(dataDir);
          if (stateDir !== dataDir) removeTempDir(stateDir);
        }
      }
    },
  };
}
