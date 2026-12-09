// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NodeWebSocket from 'ws';
import type {
  AppSnapshot,
  CaseView,
  InboxView,
  NoticeView,
  ProjectView,
  SessionView,
} from '../shared/api-types';
import { initialClientState } from '../shared/client-state';
import type { PreloadApi } from '../shared/preload-api';
import { startTestApi, TEST_ORIGIN, type TestApi } from '../main/api/testing';
import { App } from './App';
import { connectStore, setApiClientForTests, useAppStore } from './state/store';
import { caseFixture } from './test-helpers/case-fixtures';

const PROJECT: ProjectView = {
  id: 'acme-app',
  name: 'acme-app',
  path: 'C:\\work\\acme-app',
  defaultBranch: 'main',
  remotes: [],
  provider: null,
  checkCommands: { test: null, lint: null, typecheck: null },
  copyList: [],
  branchPrefix: 'orch/',
  lastStart: { model: null, effort: null, mode: 'auto' },
};

function sessionView(id: string, overrides: Partial<SessionView> = {}): SessionView {
  return {
    id,
    projectId: PROJECT.id,
    task: id,
    branch: `orch/${id}`,
    worktreePath: `C:\\work\\acme-app\\.claude\\worktrees\\${id}`,
    type: 'feature',
    state: 'needs-you',
    stateReason: null,
    contextPct: null,
    mode: 'auto',
    model: null,
    effort: null,
    terminal: { id: null, status: 'none' },
    createdAt: '2026-12-01T10:00:00.000Z',
    notice: null,
    modsNotice: null,
    ...overrides,
  };
}

function caseView(id: string, overrides: Partial<CaseView> = {}): CaseView {
  return caseFixture('permission', {
    id,
    sessionId: 'upload-fix',
    sessionTask: 'upload-fix',
    projectId: PROJECT.id,
    projectName: PROJECT.name,
    ...overrides,
  });
}

class TestOriginWebSocket extends NodeWebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols, { origin: TEST_ORIGIN });
  }
}

function installDomStubs(): void {
  // jsdom's built-in WebSocket sends Origin: null for about:blank; TestApi accepts TEST_ORIGIN.
  vi.stubGlobal('WebSocket', TestOriginWebSocket);
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }
  if (typeof window.matchMedia !== 'function') {
    window.matchMedia = () => {
      // xterm 6 reads the legacy MediaQueryList listener methods in jsdom.
      const list: Record<string, unknown> = {
        matches: false,
        media: '',
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      };
      return list as unknown as MediaQueryList;
    };
  }
}

function testPreload(api: TestApi): PreloadApi {
  return {
    connection: () => Promise.resolve({ baseUrl: api.url(''), token: api.server.token() }),
    pickFolder: () => Promise.resolve(null),
    onQuitRequested: () => () => undefined,
    answerQuit: () => Promise.resolve(),
    quitSheetShown: () => Promise.resolve(),
    onOpenCase: () => () => undefined,
    takePendingCase: () => Promise.resolve(null),
  };
}

function resetStore(): void {
  useAppStore.setState({
    connection: 'connecting',
    state: initialClientState(),
    snapshotEpoch: 0,
    selectedSessionId: null,
    pendingSessionId: null,
    view: 'sessions',
    selectedCaseId: null,
    shownCases: {},
    dialog: null,
    projectError: null,
  });
}

let api: TestApi | undefined;
let stopStream: (() => void) | undefined;

beforeEach(() => {
  installDomStubs();
  setApiClientForTests(null);
  resetStore();
});

afterEach(async () => {
  stopStream?.();
  stopStream = undefined;
  cleanup();
  setApiClientForTests(null);
  resetStore();
  vi.unstubAllGlobals();
  await api?.stop();
  api = undefined;
});

function attachRealClient(testApi: TestApi): void {
  (window as unknown as { orchtopus: PreloadApi }).orchtopus = testPreload(testApi);
  stopStream = connectStore();
}

describe('renderer on the case stream', () => {
  it('a case message shows a card', async () => {
    const initial: AppSnapshot = {
      ...initialClientState(),
      ready: true,
      projects: [PROJECT],
      sessions: [sessionView('upload-fix', { state: 'running' })],
      cases: [],
      needsYou: { known: true, count: 0 },
    };
    api = await startTestApi({ snapshot: () => initial });
    attachRealClient(api);
    render(<App />);

    await screen.findByRole('option', { name: /upload-fix/ });
    expect(useAppStore.getState().connection).toBe('connected');
    expect(screen.queryByRole('article')).toBeNull();

    const permissionCase = caseView('case-1');
    api.server.publish({ v: 1, kind: 'case', case: permissionCase });
    api.server.publish({ v: 1, kind: 'count', count: { known: true, count: 1 } });

    const card = await screen.findByRole('article', { name: 'Permission: Run a shell command' });
    expect(card.textContent).toContain('npm install --save-dev vitest');
    expect(card.textContent).toContain('Adds vitest as a dev dependency.');
    expect(screen.getAllByText('1 session needs you').length).toBeGreaterThan(0);
  });

  it('a snapshot with ready false shows "not known yet", never 0', async () => {
    const notReady: AppSnapshot = {
      ...initialClientState(),
      ready: false,
      needsYou: { known: true, count: 0 },
    };
    api = await startTestApi({ ready: false, snapshot: () => notReady });
    attachRealClient(api);
    render(<App />);

    await waitFor(() => {
      expect(useAppStore.getState().connection).toBe('connected');
      expect(useAppStore.getState().state.ready).toBe(false);
    });

    const notes = screen.getAllByText('Needs you: not known yet');
    expect(notes.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/0 needs you/i)).toBeNull();
    expect(screen.queryByText(/0 sessions? need/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Inbox, needs you: not known yet' })).toBeTruthy();
    expect(document.querySelector('.inbox-badge')).toBeNull();
  });

  it('after a reconnect the client state equals the snapshot', async () => {
    const firstCase = caseView('case-1');
    const secondCase = caseView('case-2', {
      kind: 'danger',
      title: 'Dangerous command',
      command: 'git push --force origin upload-fix',
      openedAt: '2026-12-01T10:02:00.000Z',
    });
    const thirdCase = caseView('case-3', {
      command: 'npm test',
      description: 'Run the test suite.',
      openedAt: '2026-12-01T10:03:00.000Z',
    });
    const notice: NoticeView = {
      id: 'notice-1',
      kind: 'integrity',
      at: '2026-12-01T10:04:00.000Z',
      text: 'Guard restored',
    };

    const preReconnectRecent = caseView('stale-recent', {
      state: 'decided',
      counted: false,
      command: 'echo old',
      closedText: 'Allowed earlier',
      closedAt: '2026-12-01T10:01:00.000Z',
    });
    const postReconnectRecent = caseView('inbox-only-recent', {
      state: 'decided',
      counted: false,
      command: 'git status',
      closedText: 'Allowed after reconnect',
      closedAt: '2026-12-01T10:03:30.000Z',
    });

    let currentSnapshot: AppSnapshot = {
      ...initialClientState(),
      ready: true,
      projects: [PROJECT],
      sessions: [sessionView('upload-fix')],
      cases: [firstCase],
      needsYou: { known: true, count: 1 },
      notices: [],
    };
    let currentInbox: InboxView = {
      ready: true,
      count: { known: true, count: 1 },
      needsYou: [firstCase],
      fyi: [],
      recent: [preReconnectRecent],
      notices: [],
    };

    let inboxGets = 0;
    let holdInbox = false;
    let releaseInbox: () => void = () => undefined;
    const inboxGate = new Promise<void>((resolve) => {
      releaseInbox = resolve;
    });
    api = await startTestApi({
      snapshot: () => currentSnapshot,
      routes: {
        'GET /v1/inbox': async () => {
          inboxGets += 1;
          if (holdInbox) await inboxGate;
          return { status: 200, body: currentInbox };
        },
      },
    });
    attachRealClient(api);
    render(<App />);

    await waitFor(() => {
      expect(useAppStore.getState().connection).toBe('connected');
      expect(useAppStore.getState().state).toEqual(currentSnapshot);
    });

    // Stream an update while connected and open the Inbox.
    api.server.publish({ v: 1, kind: 'case', case: secondCase });
    api.server.publish({ v: 1, kind: 'count', count: { known: true, count: 2 } });
    fireEvent.click(screen.getByRole('button', { name: /Inbox/ }));
    await screen.findByRole('heading', { name: 'Needs you · 2' });
    await waitFor(() => {
      expect(inboxGets).toBe(1);
    });
    expect(document.querySelector('[data-case-id="stale-recent"]')).toBeTruthy();

    // Server state changes while a token renewal forces a stream drop and reconnect.
    // Hold the post-reconnect /v1/inbox response so we observe immediate snapshotEpoch invalidation.
    currentSnapshot = {
      ...initialClientState(),
      ready: true,
      projects: [PROJECT],
      sessions: [sessionView('upload-fix')],
      cases: [thirdCase],
      needsYou: { known: true, count: 1 },
      notices: [notice],
    };
    currentInbox = {
      ready: true,
      count: { known: true, count: 1 },
      needsYou: [thirdCase],
      fyi: [],
      recent: [postReconnectRecent],
      notices: [notice],
    };
    holdInbox = true;

    const renew = await api.request('/v1/token/renew', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(renew.status).toBe(200);

    await waitFor(
      () => {
        expect(useAppStore.getState().connection).toBe('connected');
        expect(useAppStore.getState().state).toEqual(currentSnapshot);
        expect(document.querySelector('[data-case-id="stale-recent"]')).toBeNull();
        expect(inboxGets).toBeGreaterThan(1);
      },
      { timeout: 5_000 },
    );

    const serverSnapshot = (await (await api.request('/v1/state')).json()) as AppSnapshot;
    expect(useAppStore.getState().state).toEqual(serverSnapshot);

    // Before the new /v1/inbox settles, the new snapshotEpoch already dropped the stale inbox data.
    expect(document.querySelector('[data-case-id="case-1"]')).toBeNull();
    expect(document.querySelector('[data-case-id="case-2"]')).toBeNull();
    expect(document.querySelector('[data-case-id="case-3"]')).toBeTruthy();
    expect(document.querySelector('[data-case-id="inbox-only-recent"]')).toBeNull();
    expect(screen.getByText('Guard restored')).toBeTruthy();

    holdInbox = false;
    releaseInbox();

    const inboxOnlyRow = await waitFor(() => {
      const row = document.querySelector<HTMLElement>('[data-case-id="inbox-only-recent"]');
      if (row === null) throw new Error('expected inbox-only-recent row');
      return row;
    });
    expect(inboxOnlyRow.textContent).toContain('Allowed after reconnect');
    fireEvent.click(inboxOnlyRow);
    expect(await screen.findByText('git status')).toBeTruthy();
    await screen.findByRole('heading', { name: 'Needs you · 1' });
  });
});
