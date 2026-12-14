import { describe, expect, it } from 'vitest';
import type {
  AppSnapshot,
  CaseView,
  NoticeView,
  ProjectView,
  SessionView,
  StreamMessage,
} from './api-types';
import {
  applyStreamMessage,
  FINAL_CASES_KEPT,
  initialClientState,
  keepCases,
  keepNotices,
  NOTICES_KEPT,
} from './client-state';

function session(id: string, task = id): SessionView {
  return {
    id,
    projectId: 'acme-app',
    task,
    branch: `orch/${task}`,
    worktreePath: `C:\\demo\\acme-app\\.claude\\worktrees\\${task}`,
    type: 'feature',
    state: 'running',
    stateReason: null,
    contextPct: null,
    mode: 'auto',
    model: null,
    effort: null,
    terminal: { id: null, status: 'none' },
    createdAt: '2026-11-27T09:00:00.000Z',
    notice: null,
    modsNotice: null,
  };
}

function caseView(id: string, overrides: Partial<CaseView> = {}): CaseView {
  return {
    id,
    sessionId: 's1',
    sessionTask: 'upload-fix',
    projectId: 'acme-app',
    projectName: 'acme-app',
    kind: 'danger',
    state: 'open',
    toolName: 'Bash',
    title: 'Dangerous command waiting',
    description: null,
    command: 'git push --force origin upload-fix',
    commandIsRedacted: false,
    cwd: 'C:\\demo\\acme-app\\.claude\\worktrees\\upload-fix',
    ruleIds: ['force-push'],
    category: null,
    outsideWorktree: false,
    hiddenCharCount: 0,
    identicalCount: 1,
    retryCount: 0,
    openedAt: '2026-12-01T10:00:00.000Z',
    waitUntil: '2026-12-01T10:09:30.000Z',
    answerInTerminal: false,
    terminalOnly: false,
    counted: true,
    release: null,
    deliveryState: 'none',
    blastRadius: null,
    questions: null,
    lastAssistantMessage: null,
    suggestedRule: null,
    alwaysAllowRefusal: null,
    stall: null,
    pauseLimits: null,
    closedText: null,
    closedAt: null,
    shellFlags: { sandboxOff: false, background: false },
    ...overrides,
  };
}

function notice(id: string): NoticeView {
  return { id, kind: 'integrity', at: '2026-12-01T10:00:00.000Z', text: 'A guard file changed.' };
}

function project(id: string): ProjectView {
  return {
    id,
    name: id,
    path: `C:\\demo\\${id}`,
    defaultBranch: 'main',
    remotes: [],
    provider: null,
    checkCommands: { test: null, lint: null, typecheck: null },
    copyList: [],
    branchPrefix: 'orch/',
    lastStart: { model: null, effort: null, mode: 'auto' },
  };
}

function snapshot(overrides: Partial<AppSnapshot> = {}): AppSnapshot {
  return { ...initialClientState(), ...overrides };
}

describe('applyStreamMessage', () => {
  it('session message replaces the session by id', () => {
    const state = snapshot({ sessions: [session('s1'), session('s2')] });
    const changed = { ...session('s1'), state: 'needs-you' as const };
    const next = applyStreamMessage(state, { v: 1, kind: 'session', session: changed });
    expect(next.sessions).toEqual([changed, session('s2')]);
    expect(state.sessions[0]?.state).toBe('running');
  });

  it('session message appends an unknown session', () => {
    const state = snapshot({ sessions: [session('s1')] });
    const next = applyStreamMessage(state, { v: 1, kind: 'session', session: session('s2') });
    expect(next.sessions.map((s) => s.id)).toEqual(['s1', 's2']);
  });

  it('session-removed drops it', () => {
    const state = snapshot({ sessions: [session('s1'), session('s2')] });
    const next = applyStreamMessage(state, { v: 1, kind: 'session-removed', sessionId: 's1' });
    expect(next.sessions.map((s) => s.id)).toEqual(['s2']);
  });

  it('project and project-removed replace and drop by id', () => {
    const state = snapshot({ projects: [project('acme-app')] });
    const renamed = { ...project('acme-app'), name: 'acme-web' };
    const replaced = applyStreamMessage(state, { v: 1, kind: 'project', project: renamed });
    expect(replaced.projects).toEqual([renamed]);
    const dropped = applyStreamMessage(replaced, {
      v: 1,
      kind: 'project-removed',
      projectId: 'acme-app',
    });
    expect(dropped.projects).toEqual([]);
  });

  it('status message sets status and ready', () => {
    const state = snapshot();
    const status = { ...state.status, agentsReachable: true };
    const next = applyStreamMessage(state, { v: 1, kind: 'status', status, ready: true });
    expect(next.status).toEqual(status);
    expect(next.ready).toBe(true);
  });

  it('snapshot replaces everything', () => {
    const state = snapshot({ sessions: [session('s1')], projects: [project('acme-app')] });
    const fresh = snapshot({ ready: true, sessions: [session('s9')] });
    const next = applyStreamMessage(state, { v: 1, kind: 'snapshot', snapshot: fresh });
    expect(next).toEqual(fresh);
  });

  it('initialClientState has no cases, no notices and needsYou known false', () => {
    const state = initialClientState();
    expect(state.cases).toEqual([]);
    expect(state.notices).toEqual([]);
    expect(state.needsYou).toEqual({ known: false, count: 0 });
  });

  it('a case message replaces the case with the same id', () => {
    const state = snapshot({ cases: [caseView('c1'), caseView('c2')] });
    const decided = caseView('c1', {
      state: 'decided',
      counted: false,
      closedAt: '2026-12-01T10:01:00.000Z',
    });
    const next = applyStreamMessage(state, { v: 1, kind: 'case', case: decided });
    // Open cases first (oldest first), then final cases newest first.
    expect(next.cases).toEqual([caseView('c2'), decided]);
    expect(state.cases[0]?.state).toBe('open');
    const added = applyStreamMessage(next, { v: 1, kind: 'case', case: caseView('c3') });
    expect(added.cases.map((c) => c.id)).toEqual(['c2', 'c3', 'c1']);
  });

  it('a count message replaces the count', () => {
    const state = snapshot();
    const next = applyStreamMessage(state, {
      v: 1,
      kind: 'count',
      count: { known: true, count: 3 },
    });
    expect(next.needsYou).toEqual({ known: true, count: 3 });
    expect(state.needsYou).toEqual({ known: false, count: 0 });
  });

  it('a notice message adds a notice', () => {
    const state = snapshot({ notices: [notice('n1')] });
    const next = applyStreamMessage(state, { v: 1, kind: 'notice', notice: notice('n2') });
    expect(next.notices).toEqual([notice('n1'), notice('n2')]);
    const again = applyStreamMessage(next, { v: 1, kind: 'notice', notice: notice('n2') });
    expect(again.notices).toEqual([notice('n1'), notice('n2')]);
  });

  it('a snapshot replaces cases, notices and count', () => {
    const state = snapshot({
      cases: [caseView('c1')],
      notices: [notice('n1')],
      needsYou: { known: true, count: 1 },
    });
    const fresh = snapshot({
      ready: true,
      cases: [caseView('c9')],
      needsYou: { known: true, count: 0 },
    });
    const next = applyStreamMessage(state, { v: 1, kind: 'snapshot', snapshot: fresh });
    expect(next.cases).toEqual([caseView('c9')]);
    expect(next.notices).toEqual([]);
    expect(next.needsYou).toEqual({ known: true, count: 0 });
  });

  it('a fixed message sequence equals the final snapshot', () => {
    const final = snapshot({
      ready: true,
      sessions: [session('s1')],
      projects: [project('acme-app')],
      cases: [
        caseView('c2', { kind: 'permission', toolName: 'Edit', shellFlags: null }),
        caseView('c1', {
          state: 'decided',
          counted: false,
          release: { state: 'created', expiresAt: null },
          closedAt: '2026-12-01T10:02:00.000Z',
        }),
      ],
      needsYou: { known: true, count: 1 },
      notices: [notice('n1')],
    });
    const messages: StreamMessage[] = [
      { v: 1, kind: 'status', status: final.status, ready: true },
      { v: 1, kind: 'project', project: project('acme-app') },
      { v: 1, kind: 'session', session: session('s1') },
      { v: 1, kind: 'case', case: caseView('c1') },
      { v: 1, kind: 'count', count: { known: true, count: 1 } },
      {
        v: 1,
        kind: 'case',
        case: caseView('c2', { kind: 'permission', toolName: 'Edit', shellFlags: null }),
      },
      { v: 1, kind: 'count', count: { known: true, count: 2 } },
      { v: 1, kind: 'notice', notice: notice('n1') },
      { v: 1, kind: 'case', case: final.cases[1] as CaseView },
      { v: 1, kind: 'count', count: { known: true, count: 1 } },
    ];
    const state = messages.reduce(applyStreamMessage, initialClientState());
    expect(state).toEqual(final);
  });

  it('keeps the 50 newest final cases, like the snapshot built from the same cases', () => {
    const finals = Array.from({ length: 60 }, (_, i) =>
      caseView(`f${String(i).padStart(2, '0')}`, {
        state: i % 2 === 0 ? 'decided' : 'closed-elsewhere',
        counted: false,
        // Two cases share each close time, so ties are broken by id.
        closedAt: new Date(Date.UTC(2026, 11, 1, 10, 0, Math.floor(i / 2))).toISOString(),
      }),
    );
    const open = caseView('o1', { openedAt: '2026-12-01T11:00:00.000Z' });
    const shuffled = [...finals.slice(30), open, ...finals.slice(0, 30).reverse()];
    const state = shuffled.reduce(
      (current, item) => applyStreamMessage(current, { v: 1, kind: 'case', case: item }),
      initialClientState(),
    );
    expect(state.cases).toHaveLength(1 + FINAL_CASES_KEPT);
    expect(FINAL_CASES_KEPT).toBe(50);
    expect(state.cases[0]).toEqual(open);
    const kept = state.cases.slice(1).map((c) => c.id);
    expect(kept[0]).toBe('f58');
    expect(kept[1]).toBe('f59');
    expect(kept).not.toContain('f09');
    expect(kept).toContain('f10');
    expect(state.cases).toEqual(keepCases([open, ...finals]));
  });

  it('keepCases orders open cases oldest first and final cases newest first', () => {
    const a = caseView('a', { openedAt: '2026-12-01T10:05:00.000Z' });
    const b = caseView('b', { openedAt: '2026-12-01T10:01:00.000Z', state: 'parked' });
    const c = caseView('c', { state: 'decided', closedAt: '2026-12-01T10:03:00.000Z' });
    const d = caseView('d', { state: 'decided', closedAt: '2026-12-01T10:04:00.000Z' });
    expect(keepCases([c, a, d, b]).map((x) => x.id)).toEqual(['b', 'a', 'd', 'c']);
  });

  it('notices are kept newest first by time, ties by id, at most NOTICES_KEPT', () => {
    const notice = (id: string, at: string): NoticeView => ({
      id,
      kind: 'integrity',
      at,
      text: id,
    });
    let state = initialClientState();
    state = applyStreamMessage(state, {
      v: 1,
      kind: 'notice',
      notice: notice('b', '2026-12-01T10:00:00.000Z'),
    });
    state = applyStreamMessage(state, {
      v: 1,
      kind: 'notice',
      notice: notice('c', '2026-12-01T11:00:00.000Z'),
    });
    state = applyStreamMessage(state, {
      v: 1,
      kind: 'notice',
      notice: notice('a', '2026-12-01T10:00:00.000Z'),
    });
    expect(state.notices.map((n) => n.id)).toEqual(['c', 'a', 'b']);
    const many = Array.from({ length: NOTICES_KEPT + 5 }, (_, i) =>
      notice(
        `n${String(i).padStart(3, '0')}`,
        `2026-12-01T10:${String(i % 60).padStart(2, '0')}:00.000Z`,
      ),
    );
    expect(keepNotices(many)).toHaveLength(NOTICES_KEPT);
  });
});
