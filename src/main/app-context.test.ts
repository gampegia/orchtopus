import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CaseView, InboxView, NoticeView, StreamMessage } from '../shared/api-types';
import type { SessionCases } from './cases/types';
import { applyStreamMessage } from '../shared/client-state';
import { createAppContext, sessionCasesOf, type AppContext, type CaseSource } from './app-context';
import { resolveDataPaths, sessionFiles } from './data-folder';
import { openStore, type Store } from './store/event-log';
import { getSessionState } from './store/projections';
import { makeTempDir, stepClock, type TempDir } from './store/testing';

let temp: TempDir;
let store: Store;
let ctx: AppContext;
const clock = stepClock();

beforeEach(() => {
  temp = makeTempDir();
  store = openStore(temp.file('state.db'));
  ctx = createAppContext({
    paths: resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir }),
    store,
  });
});

afterEach(() => {
  store.close();
  temp.remove();
});

function addSession(): void {
  store.append({
    id: 'e1',
    type: 'project.added',
    at: clock(),
    projectId: 'acme-app',
    payload: {
      name: 'acme-app',
      path: 'C:\\demo\\acme-app',
      config: { schemaVersion: 1, id: 'acme-app', defaultBranch: 'main', copyList: [] },
    },
  });
  store.append({
    id: 'e2',
    type: 'session.created',
    at: clock(),
    projectId: 'acme-app',
    sessionId: 's1',
    payload: {
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      worktreePath: 'C:\\demo\\acme-app\\.claude\\worktrees\\upload-fix',
      mode: 'auto',
      model: null,
      effort: null,
    },
  });
}

describe('app context', () => {
  it('starts not ready with an empty snapshot', () => {
    const snapshot = ctx.snapshot();
    expect(snapshot.ready).toBe(false);
    expect(snapshot.projects).toEqual([]);
    expect(snapshot.sessions).toEqual([]);
  });

  it('builds project and session views from the projections', () => {
    addSession();
    const snapshot = ctx.snapshot();
    expect(snapshot.projects).toEqual([
      {
        id: 'acme-app',
        name: 'acme-app',
        path: 'C:\\demo\\acme-app',
        defaultBranch: 'main',
        copyList: [],
      },
    ]);
    expect(snapshot.sessions).toHaveLength(1);
    expect(snapshot.sessions[0]).toMatchObject({
      id: 's1',
      task: 'upload-fix',
      state: 'idle',
      mode: 'auto',
      terminal: { id: null, status: 'none' },
    });
  });

  it('shows a start failure as the state reason', () => {
    addSession();
    store.append({
      id: 'e3',
      type: 'session.state',
      at: clock(),
      sessionId: 's1',
      payload: { word: 'failed', startFailed: 'Folder is not trusted' },
    });
    expect(ctx.sessionView('s1')).toMatchObject({
      state: 'failed',
      stateReason: 'Folder is not trusted',
    });
  });

  it('publishes status, ready and terminal changes once a publisher is attached', () => {
    addSession();
    const sent: StreamMessage[] = [];
    ctx.setReady(true);
    ctx.attachPublisher((message) => sent.push(message));
    ctx.setStatus({ agentsReachable: true });
    ctx.setTerminal('s1', { id: 'term-1', status: 'attached' });
    expect(sent.map((m) => m.kind)).toEqual(['status', 'session']);
    expect(sent[0]).toMatchObject({ ready: true, status: { agentsReachable: true } });
    expect(ctx.snapshot().sessions[0]?.terminal).toEqual({ id: 'term-1', status: 'attached' });
  });

  it('at ready the stream gets the needs-you count, so it equals the snapshot (Task 21)', () => {
    let ready = false;
    const inbox = (): InboxView => ({
      ready,
      count: { known: ready, count: ready ? 2 : 0 },
      needsYou: [],
      fyi: [],
      recent: [],
      notices: [],
    });
    ctx.attachCases({ inbox, count: () => inbox().count });
    let state = ctx.snapshot();
    ctx.attachPublisher((message) => {
      state = applyStreamMessage(state, message);
    });
    ready = true;
    ctx.setReady(true);
    expect(state.needsYou).toEqual({ known: true, count: 2 });
    expect(state).toEqual(ctx.snapshot());
  });

  it('the snapshot holds the notices newest first, the order the stream keeps', () => {
    const notice = (id: string, at: string): NoticeView => ({
      id,
      kind: 'integrity',
      at,
      text: id,
    });
    const older = notice('n1', '2026-12-01T10:00:00.000Z');
    const newer = notice('n2', '2026-12-01T11:00:00.000Z');
    const list: NoticeView[] = [older];
    const inbox = (): InboxView => ({
      ready: true,
      count: { known: true, count: 0 },
      needsYou: [],
      fyi: [],
      recent: [],
      notices: [...list],
    });
    ctx.attachCases({ inbox, count: () => inbox().count });
    let state = ctx.snapshot();
    list.unshift(newer);
    state = applyStreamMessage(state, { v: 1, kind: 'notice', notice: newer });
    expect(state.notices.map((n) => n.id)).toEqual(['n2', 'n1']);
    expect(ctx.snapshot().notices).toEqual(state.notices);
  });

  it('a mods notice is written next to the session files and read back after a restart', async () => {
    addSession();
    const paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
    const notice = {
      chip: '1 mod off',
      text: 'acme-notes@synced is off.',
      severity: 'info' as const,
    };
    ctx.setModsNotice('s1', notice);
    await ctx.flush();
    expect(JSON.parse(readFileSync(sessionFiles(paths, 's1').modsNotice, 'utf8'))).toEqual({
      v: 1,
      notice,
    });
    const restarted = createAppContext({ paths, store });
    expect(restarted.sessionView('s1')?.modsNotice).toEqual(notice);
    restarted.setModsNotice('s1', null);
    await restarted.flush();
    expect(createAppContext({ paths, store }).sessionView('s1')?.modsNotice).toBeNull();
  });
  it('a late mods notice of a removed session writes nothing (no orphan folder)', async () => {
    const paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
    ctx.setModsNotice('gone', {
      chip: '1 mod off',
      text: 'acme-notes@synced is off.',
      severity: 'info',
    });
    await ctx.flush();
    expect(existsSync(sessionFiles(paths, 'gone').dir)).toBe(false);
  });
});

describe('session cases (M3 wave 1)', () => {
  const inbox = (): InboxView => ({
    ready: true,
    count: { known: true, count: 0 },
    needsYou: [],
    fyi: [],
    recent: [],
    notices: [],
  });

  it('a case source without sessionCases counts nothing for a session', () => {
    expect(sessionCasesOf(null, 's1')).toEqual({ counted: 0, stalled: false });
    expect(sessionCasesOf({ inbox, count: () => inbox().count }, 's1')).toEqual({
      counted: 0,
      stalled: false,
    });
  });

  it('a case source with sessionCases answers for the session', () => {
    const asked: string[] = [];
    const source: CaseSource = {
      inbox,
      count: () => inbox().count,
      sessionCases: (sessionId) => {
        asked.push(sessionId);
        return { counted: 2, stalled: true };
      },
    };
    expect(sessionCasesOf(source, 's1')).toEqual({ counted: 2, stalled: true });
    expect(asked).toEqual(['s1']);
  });
});

describe('session words follow the open cases (M3 A4)', () => {
  type Listener = (c: CaseView) => void;

  /** A fake case source: per-session cases, a known flag and the onChange listeners. */
  function fakeSource(initial: Record<string, SessionCases> = {}) {
    const bySession = new Map(Object.entries(initial));
    const listeners = new Set<Listener>();
    let known = true;
    const inbox = (): InboxView => ({
      ready: known,
      count: { known, count: 0 },
      needsYou: [],
      fyi: [],
      recent: [],
      notices: [],
    });
    const source: CaseSource = {
      inbox,
      count: () => inbox().count,
      sessionCases: (sessionId) => bySession.get(sessionId) ?? { counted: 0, stalled: false },
      onChange: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    return {
      source,
      listeners,
      set: (sessionId: string, cases: SessionCases) => bySession.set(sessionId, cases),
      setKnown: (value: boolean) => {
        known = value;
      },
      change: (sessionId: string) => {
        for (const fn of listeners) fn({ id: `c-${sessionId}`, sessionId } as CaseView);
      },
    };
  }

  function addSecondSession(): void {
    store.append({
      id: 'e9',
      type: 'session.created',
      at: clock(),
      projectId: 'acme-app',
      sessionId: 's2',
      payload: {
        task: 'report-export',
        branch: 'orch/report-export',
        worktreePath: 'C:\\demo\\acme-app\\.claude\\worktrees\\report-export',
        mode: 'manual',
        model: null,
        effort: null,
      },
    });
  }

  function setWord(sessionId: string, word: 'running' | 'idle'): void {
    store.append({
      id: `w-${sessionId}-${word}`,
      type: 'session.state',
      at: clock(),
      sessionId,
      payload: { word },
    });
  }

  it('a danger case open while agents says busy/working gives needs-you', () => {
    addSession();
    setWord('s1', 'running');
    const fake = fakeSource({ s1: { counted: 1, stalled: false } });
    ctx.attachCases(fake.source);
    expect(ctx.sessionView('s1')?.state).toBe('needs-you');
    expect(ctx.snapshot().sessions[0]?.state).toBe('needs-you');
    // The logged word is unchanged: the overlay lives in the view.
    expect(getSessionState(store.db, 's1')?.word).toBe('running');
  });

  it('an open stalled case gives stalled; an auto-paused case alone keeps the word', () => {
    addSession();
    setWord('s1', 'running');
    const fake = fakeSource({ s1: { counted: 0, stalled: true } });
    ctx.attachCases(fake.source);
    expect(ctx.sessionView('s1')?.state).toBe('stalled');
    // An auto-paused case is not counted and is not stalled.
    fake.set('s1', { counted: 0, stalled: false });
    expect(ctx.sessionView('s1')?.state).toBe('running');
  });

  it('before ready the derived word shows', () => {
    addSession();
    setWord('s1', 'running');
    const fake = fakeSource({ s1: { counted: 1, stalled: true } });
    fake.setKnown(false);
    ctx.attachCases(fake.source);
    expect(ctx.sessionView('s1')?.state).toBe('running');
    expect(ctx.snapshot().sessions[0]?.state).toBe('running');
    fake.setKnown(true);
    expect(ctx.sessionView('s1')?.state).toBe('needs-you');
  });

  it('a case change republishes only that session view', () => {
    addSession();
    addSecondSession();
    setWord('s1', 'running');
    setWord('s2', 'idle');
    const fake = fakeSource();
    ctx.attachCases(fake.source);
    const sent: StreamMessage[] = [];
    ctx.attachPublisher((message) => sent.push(message));

    fake.set('s2', { counted: 1, stalled: false });
    fake.change('s2');
    expect(sent).toEqual([{ v: 1, kind: 'session', session: ctx.sessionView('s2') }]);
    expect(sent[0]).toMatchObject({ session: { id: 's2', state: 'needs-you' } });
    // A case of a session that is gone publishes nothing.
    fake.change('gone');
    expect(sent).toHaveLength(1);
  });

  it('at ready the stream gets every session view again, so it equals the snapshot', () => {
    addSession();
    setWord('s1', 'running');
    const fake = fakeSource({ s1: { counted: 1, stalled: false } });
    fake.setKnown(false);
    ctx.attachCases(fake.source);
    let state = ctx.snapshot();
    expect(state.sessions[0]?.state).toBe('running');
    ctx.attachPublisher((message) => {
      state = applyStreamMessage(state, message);
    });
    fake.setKnown(true);
    ctx.setReady(true);
    expect(state.sessions[0]?.state).toBe('needs-you');
    expect(state).toEqual(ctx.snapshot());
  });

  it('a second attach drops the first subscription', () => {
    const first = fakeSource();
    const second = fakeSource();
    ctx.attachCases(first.source);
    ctx.attachCases(second.source);
    expect(first.listeners.size).toBe(0);
    expect(second.listeners.size).toBe(1);
  });
});
