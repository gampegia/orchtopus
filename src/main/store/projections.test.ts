import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canTransition, type CaseKind, type CaseState } from '../../shared/cases';
import type { CaseFacts, EventPayloads, EventType } from '../../shared/events';
import { openStore, readEvents, type Store } from './event-log';
import {
  applyEvent,
  findCaseByKey,
  findRelease,
  getCase,
  getRelease,
  getSession,
  getSessionState,
  lastPromptAt,
  listCases,
  listProjects,
  listRules,
  listSessions,
  dueReleaseIds,
  rebuildProjections,
  releaseUsedBy,
  type SessionStateWithNotice,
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
  const tables = ['projects', 'sessions', 'session_state', 'actions', 'cases', 'releases', 'rules'];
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
    const tally = randomDecisionEvents(40, 0x5eed);
    expect(counter).toBe(71);
    expect(listCases(store.db).length).toBeGreaterThan(0);
    expect(tally.legal).toBeGreaterThan(0);
    expect(tally.ignored).toBeGreaterThan(0);

    const before = snapshot();
    rebuildProjections(store.db);
    expect(snapshot()).toEqual(before);
  });
});

const facts: CaseFacts = {
  title: 'Run npm test',
  description: null,
  ruleIds: [],
  category: null,
  outsideWorktree: false,
  hiddenCharCount: 0,
  questions: null,
  suggestedRule: null,
  shellFlags: null,
  waitUntil: null,
};

function opened(
  caseId: string,
  change: Partial<EventPayloads['case.opened']> = {},
): EventPayloads['case.opened'] {
  return {
    caseId,
    sessionId: 's1',
    projectId: 'p1',
    kind: 'danger',
    key: JSON.stringify(['s1', 'danger', `tu-${caseId}`]),
    toolName: 'Bash',
    toolUseId: `tu-${caseId}`,
    inputHash: 'hash-1',
    cwd: 'C:\\repos\\acme-app',
    redactedText: 'npm test',
    facts,
    counted: true,
    state: 'open',
    origin: 'hook',
    ...change,
  };
}

function released(
  releaseId: string,
  change: Partial<EventPayloads['release.created']> = {},
): EventPayloads['release.created'] {
  return {
    releaseId,
    caseId: 'c1',
    sessionId: 's1',
    inputHash: 'hash-1',
    cwd: 'C:\\repos\\acme-app',
    expiresAt: null,
    ...change,
  };
}

/** A small deterministic PRNG (mulberry32), so the random log is the same on every run. */
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Appends `count` random case, release and rule events over a few ids. Returns how many state
 * changes of an existing case were legal (applied) and illegal (ignored), checked against the
 * transition table and the row after each event.
 */
function randomDecisionEvents(count: number, seed: number): { legal: number; ignored: number } {
  const random = prng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const caseIds = ['c1', 'c2', 'c3'];
  const releaseIds = ['r1', 'r2'];
  const ruleIds = ['rule-1', 'rule-2'];
  const kinds = ['danger', 'permission', 'question'] as const;
  const targets: Partial<Record<number, CaseState>> = {
    2: 'open',
    3: 'decided',
    5: 'closed-elsewhere',
    6: 'parked',
  };
  const tally = { legal: 0, ignored: 0 };
  for (let i = 0; i < count; i += 1) {
    const caseId = pick(caseIds);
    const releaseId = pick(releaseIds);
    const choice = Math.floor(random() * 13);
    const before = getCase(store.db, caseId);
    const to = targets[choice];
    emitRandom(choice, i, caseId, releaseId, pick, kinds, ruleIds);
    if (to === undefined || before === undefined) continue;
    const after = getCase(store.db, caseId);
    if (canTransition(before.state, to, before.kind)) {
      tally.legal += 1;
      expect(after?.state).toBe(to);
    } else {
      tally.ignored += 1;
      expect(after).toEqual(before);
    }
  }
  return tally;
}

function emitRandom(
  choice: number,
  i: number,
  caseId: string,
  releaseId: string,
  pick: <T>(items: readonly T[]) => T,
  kinds: readonly CaseKind[],
  ruleIds: readonly string[],
): void {
  switch (choice) {
    case 0:
      emit('case.opened', opened(caseId, { kind: pick(kinds), state: pick(['open', 'parked']) }));
      break;
    case 1:
      emit('case.joined', {
        caseId,
        reason: pick(['asker', 'identical', 'retry-parked', 'retry-denied', 'turn-stop']),
        via: 'helper',
      });
      break;
    case 2:
      emit('case.reopened', { caseId, via: 'guard' });
      break;
    case 3:
      emit('case.decided', { caseId, decision: { kind: pick(['allow', 'deny']) }, holdMs: null });
      break;
    case 4:
      emit('case.delivered', {
        caseId,
        via: 'pty',
        promptSha256: 'p-hash',
        releaseExpiresAt: '2026-11-27T10:00:00.000Z',
      });
      break;
    case 5:
      emit('case.closed', { caseId, signal: 'next-turn' });
      break;
    case 6:
      emit('case.parked', { caseId, reason: 'deadline' });
      break;
    case 7:
      emit('release.created', released(releaseId, { caseId }));
      break;
    case 8:
      emit('release.used', { releaseId, usedBy: `tu-${String(i)}`, via: 'guard' });
      break;
    case 9:
      emit('release.expired', { releaseId, reason: 'ttl' });
      break;
    case 10:
      emit('rule.added', {
        ruleId: pick(ruleIds),
        projectId: 'p1',
        ruleText: `Bash(npm run ${String(i)})`,
        version: i,
      });
      break;
    case 11:
      emit('rule.removed', { ruleId: pick(ruleIds) });
      break;
    default:
      emit('case.opened', opened(caseId));
      break;
  }
}

describe('case, release and rule projections', () => {
  it('case.opened then case.decided gives state decided with decision and decided_at', () => {
    const openedAt = emit('case.opened', opened('c1'));
    expect(getCase(store.db, 'c1')).toMatchObject({
      id: 'c1',
      state: 'open',
      kind: 'danger',
      text: 'npm test',
      facts,
      counted: true,
      identicalCount: 1,
      retryCount: 0,
      decision: null,
      openedAt,
    });
    const decidedAt = emit('case.decided', {
      caseId: 'c1',
      decision: { kind: 'deny', stop: false, noteSha256: 'n-hash' },
      holdMs: null,
    });
    expect(getCase(store.db, 'c1')).toMatchObject({
      state: 'decided',
      decision: { kind: 'deny', stop: false, noteSha256: 'n-hash' },
      decidedAt,
      updatedAt: decidedAt,
    });
    expect(findCaseByKey(store.db, opened('c1').key)?.id).toBe('c1');
  });

  it('an illegal transition event is ignored', () => {
    emit('case.opened', opened('c1'));
    const closedAt = emit('case.closed', { caseId: 'c1', signal: 'session-gone' });
    emit('case.decided', { caseId: 'c1', decision: { kind: 'allow' }, holdMs: 1000 });
    expect(getCase(store.db, 'c1')).toMatchObject({
      state: 'closed-elsewhere',
      closeSignal: 'session-gone',
      decision: null,
      decidedAt: null,
      updatedAt: closedAt,
    });
    // Parking is for danger cases only.
    emit('case.opened', opened('c2', { kind: 'permission', key: 'k-2' }));
    emit('case.parked', { caseId: 'c2', reason: 'deadline' });
    expect(getCase(store.db, 'c2')).toMatchObject({ state: 'open', parkReason: null });
    // An event for an unknown case changes nothing and does not throw.
    emit('case.decided', { caseId: 'missing', decision: { kind: 'allow' }, holdMs: null });
    expect(getCase(store.db, 'missing')).toBeUndefined();
  });

  it('case.joined adds to identical_count or retry_count by reason, and turn-stop sets counted to 1', () => {
    emit('case.opened', opened('c1', { counted: false }));
    emit('case.joined', { caseId: 'c1', reason: 'identical', via: 'helper' });
    emit('case.joined', { caseId: 'c1', reason: 'identical', via: 'guard' });
    emit('case.joined', { caseId: 'c1', reason: 'retry-parked', via: 'helper' });
    emit('case.joined', { caseId: 'c1', reason: 'retry-denied', via: 'helper' });
    emit('case.joined', { caseId: 'c1', reason: 'asker', via: 'helper' });
    expect(getCase(store.db, 'c1')).toMatchObject({
      identicalCount: 3,
      retryCount: 2,
      counted: false,
    });
    emit('case.joined', { caseId: 'c1', reason: 'turn-stop', via: 'app' });
    expect(getCase(store.db, 'c1')?.counted).toBe(true);
  });

  it('case.reopened moves parked to open', () => {
    emit('case.opened', opened('c1', { state: 'parked' }));
    expect(getCase(store.db, 'c1')?.state).toBe('parked');
    emit('case.reopened', { caseId: 'c1', via: 'helper' });
    expect(getCase(store.db, 'c1')?.state).toBe('open');
    emit('case.parked', { caseId: 'c1', reason: 'asker-gone' });
    expect(getCase(store.db, 'c1')).toMatchObject({ state: 'parked', parkReason: 'asker-gone' });
    expect(listCases(store.db, { states: ['parked'], kinds: ['danger'] })).toHaveLength(1);
    expect(listCases(store.db, { sessionId: 's2' })).toHaveLength(0);
    // Reopened, the case is no longer parked for any reason (a decision now reaches the asker).
    emit('case.reopened', { caseId: 'c1', via: 'helper' });
    expect(getCase(store.db, 'c1')).toMatchObject({ state: 'open', parkReason: null });
  });

  it('releaseUsedBy and dueReleaseIds read the releases (Task 5b)', () => {
    emit('case.opened', opened('c1'));
    emit('release.created', released('r1', { expiresAt: '2026-11-27T09:30:00.000Z' }));
    emit('release.created', released('r2'));
    emit('release.created', released('r3', { expiresAt: '2026-11-27T09:40:00.000Z' }));
    expect(dueReleaseIds(store.db, '2026-11-27T09:29:59.999Z')).toEqual([]);
    expect(dueReleaseIds(store.db, '2026-11-27T09:30:00.000Z')).toEqual(['r1']);
    expect(releaseUsedBy(store.db, 's1', 'tu-7')).toBe(false);
    emit('release.used', { releaseId: 'r3', usedBy: 'tu-7', via: 'guard' });
    expect(releaseUsedBy(store.db, 's1', 'tu-7')).toBe(true);
    expect(releaseUsedBy(store.db, 's2', 'tu-7')).toBe(false);
    // A used release is never due, and stays "used by" after it ends.
    expect(dueReleaseIds(store.db, '2026-11-27T10:00:00.000Z')).toEqual(['r1']);
    emit('release.expired', { releaseId: 'r3', reason: 'restart' });
    expect(releaseUsedBy(store.db, 's1', 'tu-7')).toBe(true);
  });

  it('release.created, release.used and release.expired move the release state; case.delivered with releaseExpiresAt sets expires_at', () => {
    emit('case.opened', opened('c1', { state: 'parked' }));
    emit('case.decided', { caseId: 'c1', decision: { kind: 'allow' }, holdMs: 1200 });
    const createdAt = emit('release.created', released('r1'));
    expect(getRelease(store.db, 'r1')).toMatchObject({
      state: 'created',
      caseId: 'c1',
      createdAt,
      expiresAt: null,
      usedBy: null,
    });
    const deliveredAt = emit('case.delivered', {
      caseId: 'c1',
      via: 'pty',
      promptSha256: 'p-hash',
      releaseExpiresAt: '2026-11-27T09:10:00.000Z',
    });
    expect(getCase(store.db, 'c1')?.deliveredAt).toBe(deliveredAt);
    expect(getRelease(store.db, 'r1')?.expiresAt).toBe('2026-11-27T09:10:00.000Z');
    const usedAt = emit('release.used', { releaseId: 'r1', usedBy: 'tu-9', via: 'guard' });
    expect(getRelease(store.db, 'r1')).toMatchObject({ state: 'used', usedBy: 'tu-9', usedAt });
    // A second use and a late expiry change nothing.
    emit('release.used', { releaseId: 'r1', usedBy: 'tu-10', via: 'helper' });
    emit('release.expired', { releaseId: 'r1', reason: 'ttl' });
    expect(getRelease(store.db, 'r1')).toMatchObject({ state: 'used', usedBy: 'tu-9' });

    emit('release.created', released('r2'));
    emit('release.expired', { releaseId: 'r2', reason: 'restart' });
    expect(getRelease(store.db, 'r2')?.state).toBe('expired');

    // A delivery starts only a clock that has not started: a release with one keeps it (X6).
    emit('release.created', released('r-clock', { expiresAt: '2026-11-27T09:05:00.000Z' }));
    emit('case.delivered', {
      caseId: 'c1',
      via: 'pty',
      promptSha256: 'p-hash-2',
      releaseExpiresAt: '2026-11-27T09:20:00.000Z',
    });
    expect(getRelease(store.db, 'r-clock')?.expiresAt).toBe('2026-11-27T09:05:00.000Z');

    // A restart, a resume or a gone session also ends a used release; the TTL does not.
    for (const reason of ['restart', 'session-resume', 'session-gone'] as const) {
      const id = `r-${reason}`;
      emit('release.created', released(id));
      emit('release.used', { releaseId: id, usedBy: 'tu-1', via: 'guard' });
      emit('release.expired', { releaseId: id, reason });
      expect(getRelease(store.db, id)?.state, reason).toBe('expired');
    }
  });

  it('findRelease returns an unused release and one used by the same toolUseId, never one used by another id', () => {
    emit('case.opened', opened('c1'));
    emit('release.created', released('r1', { expiresAt: '2026-11-27T09:30:00.000Z' }));
    const query = {
      sessionId: 's1',
      inputHash: 'hash-1',
      cwd: 'C:\\repos\\acme-app',
      toolUseId: 'tu-1',
      now: '2026-11-27T09:20:00.000Z',
    };
    expect(findRelease(store.db, query)?.id).toBe('r1');
    // Another session, input or folder finds nothing.
    expect(findRelease(store.db, { ...query, sessionId: 's2' })).toBeUndefined();
    expect(findRelease(store.db, { ...query, inputHash: 'hash-2' })).toBeUndefined();
    expect(findRelease(store.db, { ...query, cwd: 'C:\\repos\\acme-web' })).toBeUndefined();
    // Past its expiry it is not found.
    expect(findRelease(store.db, { ...query, now: '2026-11-27T09:31:00.000Z' })).toBeUndefined();

    const usedAt = emit('release.used', { releaseId: 'r1', usedBy: 'tu-1', via: 'guard' });
    const afterUse = { ...query, now: usedAt };
    expect(findRelease(store.db, afterUse)?.id).toBe('r1');
    expect(findRelease(store.db, { ...afterUse, toolUseId: 'tu-2' })).toBeUndefined();
    expect(findRelease(store.db, { ...afterUse, toolUseId: null })).toBeUndefined();
    // The same call passes again only within RELEASE_TTL_S (300 s) of its use.
    const lastPass = new Date(Date.parse(usedAt) + 299_000).toISOString();
    const tooLate = new Date(Date.parse(usedAt) + 300_000).toISOString();
    expect(findRelease(store.db, { ...afterUse, now: lastPass })?.id).toBe('r1');
    expect(findRelease(store.db, { ...afterUse, now: tooLate })).toBeUndefined();
    // Filters: another case, or a release from before this app run, is not found.
    expect(findRelease(store.db, { ...afterUse, caseId: 'c2' })).toBeUndefined();
    expect(findRelease(store.db, { ...afterUse, caseId: 'c1' })?.id).toBe('r1');
    expect(findRelease(store.db, { ...afterUse, createdFrom: tooLate })).toBeUndefined();

    // A release without an expiry yet (delivery not confirmed) counts as unexpired.
    emit('release.created', released('r2'));
    expect(findRelease(store.db, { ...query, toolUseId: 'tu-2' })?.id).toBe('r2');
    emit('release.expired', { releaseId: 'r2', reason: 'session-resume' });
    expect(findRelease(store.db, { ...query, toolUseId: 'tu-2' })).toBeUndefined();
  });

  it('rule.added then rule.removed marks the rule removed', () => {
    const addedAt = emit('rule.added', {
      ruleId: 'rule-1',
      projectId: 'p1',
      ruleText: 'Bash(npm test)',
      version: 1,
    });
    emit('rule.added', { ruleId: 'rule-2', projectId: 'p2', ruleText: 'Bash(ls)', version: 1 });
    expect(listRules(store.db, 'p1')).toEqual([
      {
        id: 'rule-1',
        projectId: 'p1',
        ruleText: 'Bash(npm test)',
        version: 1,
        addedAt,
        removed: false,
      },
    ]);
    emit('rule.removed', { ruleId: 'rule-1' });
    expect(listRules(store.db, 'p1')).toMatchObject([{ id: 'rule-1', removed: true }]);
  });

  it('a UserPromptSubmit hook clears session_state.notice', () => {
    emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
    const notice = 'The first prompt was not sent. Send it again in the terminal.';
    const state: SessionStateWithNotice = { word: 'running', reason: 'Starting', notice };
    emit('session.state', state, { sessionId: 's1' });
    expect(getSessionState(store.db, 's1')).toMatchObject({ word: 'running', notice });
    emit('hook.received', { hookEventName: 'PreToolUse' }, { sessionId: 's1' });
    expect(getSessionState(store.db, 's1')?.notice).toBe(notice);
    expect(lastPromptAt(store.db, 's1')).toBeNull();
    const promptAt = emit(
      'hook.received',
      { hookEventName: 'UserPromptSubmit' },
      { sessionId: 's1' },
    );
    expect(getSessionState(store.db, 's1')?.notice).toBeNull();
    expect(lastPromptAt(store.db, 's1')).toBe(promptAt);
  });

  it('lastPromptAt keeps the latest UserPromptSubmit, also after a rebuild', () => {
    emit('session.created', created, { projectId: 'p1', sessionId: 's1' });
    emit('hook.received', { hookEventName: 'UserPromptSubmit' }, { sessionId: 's1' });
    const later = emit('hook.received', { hookEventName: 'UserPromptSubmit' }, { sessionId: 's1' });
    // A spooled prompt imported late does not rewind it.
    store.append({
      id: 'late',
      type: 'hook.received',
      at: '2026-11-27T08:00:00.000Z',
      sessionId: 's1',
      payload: { hookEventName: 'UserPromptSubmit' },
    });
    expect(lastPromptAt(store.db, 's1')).toBe(later);
    rebuildProjections(store.db);
    expect(lastPromptAt(store.db, 's1')).toBe(later);
    expect(lastPromptAt(store.db, 'unknown')).toBeNull();
  });

  it('case.joined with an unknown reason throws nothing and changes nothing', () => {
    emit('case.opened', opened('c1'));
    const before = getCase(store.db, 'c1');
    const joined = { caseId: 'c1', reason: 'from-the-future', via: 'helper' };
    expect(() =>
      emit('case.joined', joined as unknown as EventPayloads['case.joined']),
    ).not.toThrow();
    expect(getCase(store.db, 'c1')).toEqual(before);
  });

  it('case.delivered on a case that is not decided changes nothing', () => {
    emit('case.opened', opened('c1', { state: 'parked' }));
    emit('release.created', released('r1'));
    const before = getCase(store.db, 'c1');
    emit('case.delivered', {
      caseId: 'c1',
      via: 'pty',
      promptSha256: 'p-hash',
      releaseExpiresAt: '2026-11-27T09:10:00.000Z',
    });
    expect(getCase(store.db, 'c1')).toEqual(before);
    expect(getRelease(store.db, 'r1')?.expiresAt).toBeNull();
  });

  it('case.delivered sets expires_at on a created release only, never on a used one', () => {
    emit('case.opened', opened('c1'));
    emit('case.decided', { caseId: 'c1', decision: { kind: 'allow' }, holdMs: 1000 });
    emit('release.created', released('r-used'));
    emit('release.used', { releaseId: 'r-used', usedBy: 'tu-1', via: 'guard' });
    emit('release.created', released('r-new'));
    emit('case.delivered', {
      caseId: 'c1',
      via: 'pty',
      promptSha256: 'p-hash',
      releaseExpiresAt: '2026-11-27T09:10:00.000Z',
    });
    expect(getRelease(store.db, 'r-used')?.expiresAt).toBeNull();
    expect(getRelease(store.db, 'r-new')?.expiresAt).toBe('2026-11-27T09:10:00.000Z');
  });
});
