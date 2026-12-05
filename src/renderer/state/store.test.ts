import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaseView, ProjectView, SessionView } from '../../shared/api-types';
import { initialClientState, type ClientState } from '../../shared/client-state';
import { caseFixture } from '../test-helpers/case-fixtures';
import type { NotificationTarget } from '../../shared/preload-api';
import { connectNotificationTargets, keepSelection, nextConnection, useAppStore } from './store';

function session(id: string, projectId: string): SessionView {
  return { id, projectId } as SessionView;
}

function project(id: string): ProjectView {
  return { id } as ProjectView;
}

function state(projects: string[], sessions: [string, string][]): ClientState {
  return {
    ...initialClientState(),
    projects: projects.map(project),
    sessions: sessions.map(([id, projectId]) => session(id, projectId)),
  };
}

describe('nextConnection', () => {
  it('stays connecting while the first connection is not open yet', () => {
    expect(nextConnection('connecting', 'connecting')).toBe('connecting');
    expect(nextConnection('connecting', 'closed')).toBe('connecting');
  });

  it('is connected once the stream opens', () => {
    expect(nextConnection('connecting', 'open')).toBe('connected');
    expect(nextConnection('lost', 'open')).toBe('connected');
  });

  // Plan requirement: a drop after a working connection shows "API connection lost".
  it('is lost after a working connection drops, and stays lost while it reconnects', () => {
    expect(nextConnection('connected', 'closed')).toBe('lost');
    expect(nextConnection('lost', 'connecting')).toBe('lost');
    expect(nextConnection('lost', 'closed')).toBe('lost');
  });
});

describe('keepSelection', () => {
  const twoProjects = state(
    ['acme-app', 'acme-web'],
    [
      ['report-export', 'acme-web'],
      ['upload-fix', 'acme-app'],
    ],
  );

  it('keeps the selection while the session exists', () => {
    expect(keepSelection(twoProjects, 'report-export')).toBe('report-export');
  });

  it('falls back to the first row in list order when the session is gone', () => {
    expect(keepSelection(twoProjects, 'image-resize')).toBe('upload-fix');
    expect(keepSelection(twoProjects, null)).toBe('upload-fix');
  });

  it('selects nothing when there are no sessions', () => {
    expect(keepSelection(state(['acme-app'], []), 'upload-fix')).toBeNull();
  });
});

describe('openCase', () => {
  const sessions = [
    { id: 'session-1', projectId: 'p' },
    { id: 'session-2', projectId: 'p' },
  ] as SessionView[];

  function load(cases: CaseView[]): void {
    useAppStore.setState({
      view: 'inbox',
      selectedSessionId: 'session-1',
      selectedCaseId: null,
      shownCases: {},
      state: { ...initialClientState(), projects: [{ id: 'p' } as ProjectView], sessions, cases },
    });
  }

  beforeEach(() => {
    load([]);
  });

  it('selects the session of a case that waits and makes that case the card', () => {
    load([
      caseFixture('permission', { id: 'a', sessionId: 'session-1' }),
      caseFixture('stalled', { id: 'b', sessionId: 'session-2' }),
    ]);
    useAppStore.getState().openCase('b');
    const store = useAppStore.getState();
    expect(store.view).toBe('sessions');
    expect(store.selectedSessionId).toBe('session-2');
    expect(store.selectedCaseId).toBe('b');
    expect(store.shownCases['session-2']).toBe('b');
  });

  it('opens the inbox with a final case selected', () => {
    load([caseFixture('permission', { id: 'a', sessionId: 'session-1', state: 'decided' })]);
    useAppStore.getState().openCase('a');
    const store = useAppStore.getState();
    expect(store.view).toBe('inbox');
    expect(store.selectedCaseId).toBe('a');
  });

  it('opens the inbox with the first row for a case it does not know', () => {
    load([caseFixture('permission', { id: 'a', sessionId: 'session-1' })]);
    useAppStore.getState().openCase('unknown');
    const store = useAppStore.getState();
    expect(store.view).toBe('inbox');
    expect(store.selectedCaseId).toBe('a');
  });

  it('opens the inbox for a case whose session is gone', () => {
    load([caseFixture('permission', { id: 'a', sessionId: 'session-9' })]);
    useAppStore.getState().openCase('a');
    expect(useAppStore.getState().view).toBe('inbox');
  });
});

describe('showInbox', () => {
  it('stores the first row once, and keeps a selection that is still known', () => {
    useAppStore.setState({
      view: 'sessions',
      selectedCaseId: null,
      state: {
        ...initialClientState(),
        cases: [
          caseFixture('permission', { id: 'perm' }),
          caseFixture('danger', { id: 'danger', openedAt: '2026-12-01T10:05:00.000Z' }),
        ],
      },
    });
    useAppStore.getState().showInbox();
    expect(useAppStore.getState().selectedCaseId).toBe('danger');
    useAppStore.getState().selectCase('perm');
    useAppStore.getState().showSessions();
    useAppStore.getState().showInbox();
    expect(useAppStore.getState().selectedCaseId).toBe('perm');
  });
});

describe('connectNotificationTargets', () => {
  function fakePreload(initial: NotificationTarget | null) {
    let waiting = initial;
    let poke: (() => void) | null = null;
    return {
      preload: {
        onOpenCase: vi.fn((callback: () => void) => {
          poke = callback;
          return () => {
            poke = null;
          };
        }),
        takePendingCase: vi.fn(() => {
          const target = waiting;
          waiting = null;
          return Promise.resolve(target);
        }),
      },
      click: (target: NotificationTarget) => {
        waiting = target;
        poke?.();
      },
    };
  }
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    useAppStore.setState({
      view: 'inbox',
      selectedSessionId: null,
      selectedCaseId: null,
      shownCases: {},
      state: {
        ...initialClientState(),
        ready: true,
        sessions: [session('session-1', 'acme-app')],
        cases: [caseFixture('permission', { id: 'a', sessionId: 'session-1' })],
      },
    });
  });

  it('takes a click that came before the page listened, and shows its card', async () => {
    const { preload } = fakePreload({ kind: 'open-case', caseId: 'a' });
    const stop = connectNotificationTargets(preload);
    await settle();
    expect(useAppStore.getState().view).toBe('sessions');
    expect(useAppStore.getState().shownCases['session-1']).toBe('a');
    stop();
  });

  it('opens the inbox for an inbox target, on a later click', async () => {
    const { preload, click } = fakePreload(null);
    const stop = connectNotificationTargets(preload);
    await settle();
    useAppStore.setState({ view: 'sessions' });
    click({ kind: 'inbox' });
    await settle();
    expect(useAppStore.getState().view).toBe('inbox');
    stop();
  });

  it('holds a target until the first snapshot has arrived', async () => {
    useAppStore.setState({ view: 'sessions', state: { ...initialClientState(), ready: false } });
    const { preload } = fakePreload({ kind: 'open-case', caseId: 'a' });
    const stop = connectNotificationTargets(preload);
    await settle();
    expect(useAppStore.getState().view).toBe('sessions');
    useAppStore.setState({
      state: {
        ...initialClientState(),
        ready: true,
        sessions: [session('session-1', 'acme-app')],
        cases: [caseFixture('permission', { id: 'a', sessionId: 'session-1' })],
      },
    });
    expect(useAppStore.getState().shownCases['session-1']).toBe('a');
    stop();
  });

  it('stops listening', () => {
    const { preload, click } = fakePreload(null);
    const stop = connectNotificationTargets(preload);
    stop();
    click({ kind: 'inbox' });
    expect(preload.takePendingCase).toHaveBeenCalledTimes(1);
  });
});
