import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EventPayloads, EventType } from '../../shared/events';
import { openStore, readEvents, type Store } from './event-log';
import {
  applyEvent,
  getSession,
  getSessionState,
  listProjects,
  listSessions,
  rebuildProjections,
} from './projections';
import { makeTempDir, stepClock, type TempDir } from './testing';

let temp: TempDir;
let store: Store;
let clock: () => string;
let counter = 0;

beforeEach(() => {
  temp = makeTempDir();
  store = openStore(temp.file('state.db'));
  clock = stepClock();
  counter = 0;
});

afterEach(() => {
  store.close();
  temp.remove();
});

function emit<T extends EventType>(
  type: T,
  payload: EventPayloads[T],
  ids: { projectId?: string; sessionId?: string } = {},
): string {
  counter += 1;
  const at = clock();
  store.append({ id: `ev-${String(counter)}`, type, at, ...ids, payload });
  return at;
}

const created: EventPayloads['session.created'] = {
  task: 'upload-fix',
  branch: 'orch/upload-fix',
  worktreePath: 'C:\\repos\\acme-app\\.claude\\worktrees\\upload-fix',
  mode: 'auto',
  model: 'opus',
  effort: 'medium',
};

function snapshot(): Record<string, unknown[]> {
  const tables = ['projects', 'sessions', 'session_state', 'actions'];
  return Object.fromEntries(
    tables.map((t) => [t, store.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]),
  );
}

describe('projections', () => {
  it('project.added then project.removed leaves no project', () => {
    emit(
      'project.added',
      { name: 'acme-app', path: 'C:\\repos\\acme-app', config: { v: 1 } },
      { projectId: 'p1' },
    );
    expect(listProjects(store.db)).toEqual([
      {
        id: 'p1',
        name: 'acme-app',
        path: 'C:\\repos\\acme-app',
        config: { v: 1 },
        addedAt: '2026-11-27T09:00:00.000Z',
      },
    ]);
    emit('project.removed', {}, { projectId: 'p1' });
    expect(listProjects(store.db)).toEqual([]);
  });

  it('project.updated changes only the given fields', () => {
    emit(
      'project.added',
      { name: 'acme-app', path: 'C:\\repos\\acme-app', config: { v: 1 } },
      { projectId: 'p1' },
    );
    emit('project.updated', { name: 'acme-web' }, { projectId: 'p1' });
    expect(listProjects(store.db)[0]).toMatchObject({
      name: 'acme-web',
      path: 'C:\\repos\\acme-app',
      config: { v: 1 },
    });
  });

  it('session.created, session.started, session.state fill sessions and session_state', () => {
    emit(
      'project.added',
      { name: 'acme-app', path: 'C:\\repos\\acme-app', config: {} },
      { projectId: 'p1' },
    );
    const createdAt = emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
    expect(getSessionState(store.db, 's1')).toMatchObject({ starting: true, word: null });

    const startedAt = emit(
      'session.started',
      { claudeSessionId: 'c-123', shortId: 'ab12' },
      { sessionId: 's1' },
    );
    emit('session.state', { word: 'running', reason: 'working / busy' }, { sessionId: 's1' });

    expect(listSessions(store.db)).toHaveLength(1);
    expect(getSession(store.db, 's1')).toEqual({
      id: 's1',
      projectId: 'p1',
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      worktreePath: created.worktreePath,
      type: 'feature',
      claudeSessionId: 'c-123',
      shortId: 'ab12',
      mode: 'auto',
      model: 'opus',
      effort: 'medium',
      createdAt,
    });
    expect(getSessionState(store.db, 's1')).toMatchObject({
      sessionId: 's1',
      word: 'running',
      reason: 'working / busy',
      processStartedAt: startedAt,
      starting: false,
      startFailed: null,
      contextPct: null,
    });
    expect(getSession(store.db, 'missing')).toBeUndefined();
    expect(getSessionState(store.db, 'missing')).toBeUndefined();
  });

  it('records hooks, the status line and observations', () => {
    emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
    const hookAt = emit('hook.received', { hookEventName: 'PreToolUse' }, { sessionId: 's1' });
    const stopAt = emit('hook.received', { hookEventName: 'Stop' }, { sessionId: 's1' });
    emit(
      'statusline.received',
      { contextPct: 42, rateLimits: { fiveHour: 10 } },
      { sessionId: 's1' },
    );
    emit('session.observed', { observed: { state: 'done', status: 'idle' } }, { sessionId: 's1' });

    const state = getSessionState(store.db, 's1');
    expect(hookAt < stopAt).toBe(true);
    expect(state).toMatchObject({
      lastStopAt: stopAt,
      contextPct: 42,
      rateLimits: { fiveHour: 10 },
      observed: { state: 'done', status: 'idle' },
    });
    expect(state?.lastActivityAt).not.toBeNull();
  });

  it('session.started with a new process resets context_pct to null', () => {
    emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
    emit('session.started', { claudeSessionId: 'c-123', shortId: 'ab12' }, { sessionId: 's1' });
    emit(
      'statusline.received',
      { contextPct: 77, rateLimits: { fiveHour: 5 } },
      { sessionId: 's1' },
    );
    expect(getSessionState(store.db, 's1')?.contextPct).toBe(77);

    emit(
      'session.started',
      { claudeSessionId: 'c-123', shortId: 'ab12', processStartedAt: '2026-11-28T08:00:00.000Z' },
      { sessionId: 's1' },
    );
    const state = getSessionState(store.db, 's1');
    expect(state?.contextPct).toBeNull();
    expect(state?.rateLimits).toBeNull();
    expect(state?.processStartedAt).toBe('2026-11-28T08:00:00.000Z');
  });

  it('a SessionStart hook from startup or resume makes the context unknown until a status line', () => {
    emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
    emit('statusline.received', { contextPct: 40, rateLimits: { a: 1 } }, { sessionId: 's1' });
    emit(
      'hook.received',
      { hookEventName: 'SessionStart', data: { fields: { source: 'compact' } } },
      { sessionId: 's1' },
    );
    expect(getSessionState(store.db, 's1')?.contextPct).toBe(40);

    emit(
      'hook.received',
      { hookEventName: 'SessionStart', data: { fields: { source: 'resume' } } },
      { sessionId: 's1' },
    );
    expect(getSessionState(store.db, 's1')?.contextPct).toBeNull();
    expect(getSessionState(store.db, 's1')?.rateLimits).toBeNull();

    emit('statusline.received', { contextPct: 3 }, { sessionId: 's1' });
    expect(getSessionState(store.db, 's1')?.contextPct).toBe(3);
  });

  it('session.state with starting sets and clears the starting flag', () => {
    emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
    emit(
      'session.state',
      { word: 'failed', reason: 'boom', startFailed: 'boom' },
      { sessionId: 's1' },
    );
    expect(getSessionState(store.db, 's1')?.starting).toBe(false);
    emit(
      'session.state',
      { word: 'running', reason: 'Starting', startFailed: null, starting: true },
      { sessionId: 's1' },
    );
    const state = getSessionState(store.db, 's1');
    expect(state?.starting).toBe(true);
    expect(state?.startFailed).toBeNull();
  });

  it('an older spooled status line or hook does not rewind the session state', () => {
    emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
    const liveStop = emit('hook.received', { hookEventName: 'Stop' }, { sessionId: 's1' });
    const liveAt = emit(
      'statusline.received',
      { contextPct: 64, rateLimits: { fiveHour: 30 } },
      { sessionId: 's1' },
    );
    // Spooled envelopes from before the live ones, imported afterwards.
    const old = '2000-01-01T00:00:00.000Z';
    store.append({
      id: 'spool-1',
      type: 'statusline.received',
      at: old,
      sessionId: 's1',
      payload: { contextPct: 12, rateLimits: { fiveHour: 1 } },
    });
    store.append({
      id: 'spool-2',
      type: 'hook.received',
      at: old,
      sessionId: 's1',
      payload: { hookEventName: 'Stop' },
    });

    expect(getSessionState(store.db, 's1')).toMatchObject({
      contextPct: 64,
      rateLimits: { fiveHour: 30 },
      lastStopAt: liveStop,
      lastActivityAt: liveAt,
    });
  });

  it('a live status line that lands after a later live hook still updates context_pct', () => {
    emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
    // The status line and the Stop hook run as parallel helpers: the hook (later at) lands first.
    store.append({
      id: 'live-hook',
      type: 'hook.received',
      at: '2026-11-28T09:00:02.000Z',
      sessionId: 's1',
      payload: { hookEventName: 'Stop' },
    });
    store.append({
      id: 'live-status',
      type: 'statusline.received',
      at: '2026-11-28T09:00:01.000Z',
      sessionId: 's1',
      payload: { contextPct: 55, rateLimits: { fiveHour: 20 } },
    });
    expect(getSessionState(store.db, 's1')).toMatchObject({
      contextPct: 55,
      rateLimits: { fiveHour: 20 },
      lastActivityAt: '2026-11-28T09:00:02.000Z',
    });
  });

  it('an older status line does not overwrite a newer one', () => {
    emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
    store.append({
      id: 'status-new',
      type: 'statusline.received',
      at: '2026-11-28T09:00:05.000Z',
      sessionId: 's1',
      payload: { contextPct: 70 },
    });
    store.append({
      id: 'status-old',
      type: 'statusline.received',
      at: '2026-11-28T09:00:04.000Z',
      sessionId: 's1',
      payload: { contextPct: 60 },
    });
    expect(getSessionState(store.db, 's1')?.contextPct).toBe(70);
  });

  it('a spooled status line from before the current process does not set context_pct', () => {
    emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
    emit(
      'session.started',
      { claudeSessionId: 'c-123', shortId: 'ab12', processStartedAt: '2026-11-28T08:00:00.000Z' },
      { sessionId: 's1' },
    );
    store.append({
      id: 'spool-1',
      type: 'statusline.received',
      at: '2026-11-28T07:59:00.000Z',
      sessionId: 's1',
      payload: { contextPct: 90 },
    });
    expect(getSessionState(store.db, 's1')?.contextPct).toBeNull();
  });

  describe('session id after /clear', () => {
    const OLD = 'c0ffee00-0000-4000-8000-000000000001';
    const NEW = 'c0ffee00-0000-4000-8000-000000000002';
    const NEWER = 'c0ffee00-0000-4000-8000-000000000003';
    const STALE = 'c0ffee00-0000-4000-8000-000000000004';

    /** The hook.received event a SessionStart envelope becomes (envelopeToEvent). */
    function sessionStart(
      claudeSessionId: string,
      source: string,
      extra: { spooled?: true } = {},
    ): EventPayloads['hook.received'] {
      return {
        hookEventName: 'SessionStart',
        data: { claudeSessionId, fields: { source }, ...extra },
      };
    }

    function appendAt(id: string, at: string, payload: EventPayloads['hook.received']): void {
      store.append({ id, type: 'hook.received', at, sessionId: 's1', payload });
    }

    function claudeId(sessionId = 's1'): string | null | undefined {
      return getSession(store.db, sessionId)?.claudeSessionId;
    }

    beforeEach(() => {
      emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
      emit('session.started', { claudeSessionId: OLD, shortId: 'ab12' }, { sessionId: 's1' });
    });

    it('a SessionStart clear envelope with a new id updates the stored id', () => {
      emit('hook.received', sessionStart(NEWER, 'startup'), { sessionId: 's1' });
      expect(claudeId()).toBe(OLD);
      emit('hook.received', sessionStart(NEW, 'clear'), { sessionId: 's1' });
      expect(claudeId()).toBe(NEW);
      expect(getSession(store.db, 's1')?.shortId).toBe('ab12');
    });

    it('an older clear envelope does not overwrite a newer id', () => {
      // session.started set OLD at 09:00:01; this clear is older.
      appendAt('late-1', '2026-11-27T09:00:00.500Z', sessionStart(STALE, 'clear'));
      expect(claudeId()).toBe(OLD);
      // The clear at 09:00:02 sets NEW.
      emit('hook.received', sessionStart(NEW, 'clear'), { sessionId: 's1' });
      // Between the start and the newer clear: still older than the last id change.
      appendAt('late-2', '2026-11-27T09:00:01.500Z', sessionStart(STALE, 'clear'));
      expect(claudeId()).toBe(NEW);
    });

    it('a clear envelope with a malformed id changes nothing', () => {
      const bad = [
        '--settings=x',
        'a b',
        'f'.repeat(128),
        `${NEW}x`,
        `x${NEW}`,
        `${NEW}
--x`,
      ];
      for (const id of bad) {
        emit('hook.received', sessionStart(id, 'clear'), { sessionId: 's1' });
        expect(claudeId()).toBe(OLD);
      }
    });

    it('a clear sent between the spawn and the logged start still applies', () => {
      // A resume spawned at 09:00:10 and logged at 09:00:12; its /clear at 09:00:11 lands after.
      store.append({
        id: 'resumed',
        type: 'session.started',
        at: '2026-11-27T09:00:12.000Z',
        sessionId: 's1',
        payload: {
          claudeSessionId: OLD,
          shortId: 'ab12',
          processStartedAt: '2026-11-27T09:00:10.000Z',
        },
      });
      appendAt('clear-early', '2026-11-27T09:00:11.000Z', sessionStart(NEW, 'clear'));
      expect(claudeId()).toBe(NEW);
    });

    it('a clear envelope for a stopped or failed session changes nothing', () => {
      for (const word of ['stopped', 'failed'] as const) {
        emit('session.state', { word }, { sessionId: 's1' });
        emit('hook.received', sessionStart(NEW, 'clear'), { sessionId: 's1' });
        expect(claudeId()).toBe(OLD);
      }
      emit('session.state', { word: 'running' }, { sessionId: 's1' });
      emit('hook.received', sessionStart(NEW, 'clear'), { sessionId: 's1' });
      expect(claudeId()).toBe(NEW);
    });

    it('an agents list observation does not put the old id back after a clear', () => {
      emit('hook.received', sessionStart(NEW, 'clear'), { sessionId: 's1' });
      emit(
        'session.observed',
        { observed: { state: 'done', status: 'idle' }, claudeSessionId: OLD, shortId: 'ab34' },
        { sessionId: 's1' },
      );
      expect(claudeId()).toBe(NEW);
      expect(getSession(store.db, 's1')?.shortId).toBe('ab34');
    });

    it('an agents list observation still fills a missing id', () => {
      emit(
        'session.created',
        { ...created, task: 'docs-site' },
        { projectId: 'p1', sessionId: 's2' },
      );
      emit('session.started', { claudeSessionId: null, shortId: null }, { sessionId: 's2' });
      emit(
        'session.observed',
        { observed: { state: 'working', status: 'busy' }, claudeSessionId: NEW, shortId: 'cd34' },
        { sessionId: 's2' },
      );
      expect(claudeId('s2')).toBe(NEW);
      expect(getSession(store.db, 's2')?.shortId).toBe('cd34');
    });

    it('a spooled clear envelope does not change the id', () => {
      emit('hook.received', sessionStart(NEW, 'clear', { spooled: true }), { sessionId: 's1' });
      expect(claudeId()).toBe(OLD);
    });

    it('applying an older clear envelope again does not undo a newer one', () => {
      emit('hook.received', sessionStart(NEW, 'clear'), { sessionId: 's1' });
      const first = readEvents(store.db).at(-1);
      if (first === undefined) throw new Error('no event');
      emit('hook.received', sessionStart(NEWER, 'clear'), { sessionId: 's1' });
      expect(store.append({ ...first }).duplicate).toBe(true);
      applyEvent(store.db, first);
      expect(claudeId()).toBe(NEWER);
    });
  });

  it('session.removed drops the session and its state', () => {
    emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
    emit('session.removed', {}, { sessionId: 's1' });
    expect(listSessions(store.db)).toEqual([]);
    expect(getSessionState(store.db, 's1')).toBeUndefined();
  });

  it('rebuildProjections gives the same rows as incremental apply', () => {
    emit(
      'project.added',
      { name: 'acme-app', path: 'C:\\repos\\acme-app', config: {} },
      { projectId: 'p1' },
    );
    emit(
      'project.added',
      { name: 'acme-web', path: 'C:\\repos\\acme-web', config: {} },
      { projectId: 'p2' },
    );
    const words = ['running', 'idle', 'needs-you', 'stopped', 'failed'] as const;
    for (let i = 0; i < 4; i += 1) {
      const sessionId = `s${String(i)}`;
      emit(
        'session.created',
        { ...created, task: `report-export-${String(i)}` },
        { projectId: i % 2 ? 'p2' : 'p1', sessionId },
      );
      emit(
        'session.started',
        { claudeSessionId: `c-${String(i)}`, shortId: `x${String(i)}` },
        { sessionId },
      );
      emit('hook.received', { hookEventName: 'UserPromptSubmit' }, { sessionId });
      emit('statusline.received', { contextPct: 10 * i, rateLimits: null }, { sessionId });
      emit(
        'session.state',
        { word: words[i % words.length] ?? 'idle', reason: null },
        { sessionId },
      );
    }
    emit('session.removed', {}, { sessionId: 's3' });
    emit('project.updated', { config: { v: 2 } }, { projectId: 'p2' });
    emit('action.started', { actionId: 'a1', kind: 'session.start', params: { task: 'i18n-de' } });
    emit('action.step', { actionId: 'a1', name: 'worktree', result: { path: 'x' } });
    emit('action.finished', { actionId: 'a1', result: { ok: true } });
    emit('action.started', { actionId: 'a2', kind: 'session.stop', params: {} });
    emit('action.failed', { actionId: 'a2', error: 'not found' });
    emit('session.observed', { observed: null }, { sessionId: 's0' });
    emit(
      'hook.received',
      {
        hookEventName: 'SessionStart',
        data: {
          claudeSessionId: 'c0ffee00-0000-4000-8000-0000000000b0',
          fields: { source: 'clear' },
        },
      },
      { sessionId: 's0' },
    );
    expect(counter).toBe(31);

    const before = snapshot();
    rebuildProjections(store.db);
    expect(snapshot()).toEqual(before);
  });
});
