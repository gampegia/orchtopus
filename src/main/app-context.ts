// What the main process shares between its parts: data paths, the store, the app status and
// the views the API serves. Later tasks (terminals, tracker, startup) update status, ready and
// terminal state through it; `publish` forwards to the event stream once the API is up.
import type { SessionCases } from './cases/types';
import type { DataPaths } from './data-folder';
import { createModsNoticeStore } from './sessions/mods-notice-store';
import type { Store } from './store/event-log';
import {
  getSession,
  getSessionState,
  listProjects,
  listSessions,
  type ProjectRow,
  type SessionRow,
  type SessionStateRow,
} from './store/projections';
import type {
  AppSnapshot,
  AppStatus,
  CaseView,
  InboxView,
  NeedsYouCount,
  ProjectView,
  SessionView,
  StreamMessage,
  TerminalStatus,
} from '../shared/api-types';
import { initialClientState, keepCases, keepNotices } from '../shared/client-state';

export interface TerminalState {
  id: string | null;
  status: TerminalStatus;
}

export interface AppContext {
  paths: DataPaths;
  store: Store;
  // Function properties, so they can be passed on without binding.
  snapshot: () => AppSnapshot;
  sessionView: (sessionId: string) => SessionView | undefined;
  /** Sets `ready` and publishes a status message. */
  setReady: (ready: boolean) => void;
  /** Merges into the app status and publishes a status message. */
  setStatus: (change: Partial<AppStatus>) => void;
  /** Records a session's terminal state (kept in memory) and publishes the session. */
  setTerminal: (sessionId: string, terminal: TerminalState) => void;
  /**
   * Records a session's fallback C notice (kept in `sessions\<id>\mods-notice.json`, so it
   * survives an app restart, spec 2.4) and publishes the session.
   */
  setModsNotice: (sessionId: string, notice: SessionView['modsNotice']) => void;
  /** Where the snapshot reads cases, the needs-you count and the notices (the case service). */
  attachCases: (source: CaseSource) => void;
  /** Resolves once the mods notices set so far are written. */
  flush: () => Promise<void>;
  /** Sends a message to every event stream; does nothing before the API is attached. */
  publish: (message: StreamMessage) => void;
  attachPublisher: (publish: (message: StreamMessage) => void) => void;
}

const NO_TERMINAL: TerminalState = { id: null, status: 'none' };

/** The case service, as far as the snapshot needs it. */
export interface CaseSource {
  inbox: () => InboxView;
  count: () => NeedsYouCount;
  /** M3 wave 1 (A4): the cases of one session; without it a session counts none. */
  sessionCases?(sessionId: string): SessionCases;
  /** M3 wave 1 (A4): case changes; without it there is no subscription. */
  onChange?(fn: (c: CaseView) => void): () => void;
}

/** The cases of one session from a source: `{ counted: 0, stalled: false }` without one. */
export function sessionCasesOf(source: CaseSource | null, sessionId: string): SessionCases {
  return source?.sessionCases?.(sessionId) ?? { counted: 0, stalled: false };
}

/**
 * The case part of the snapshot, in one place: the stream builds the same lists with
 * `keepCases` and `keepNotices`, so a client on the stream equals `GET /v1/state`.
 */
export function caseSnapshotFields(
  source: CaseSource | null,
): Pick<AppSnapshot, 'cases' | 'needsYou' | 'notices'> {
  // Until the case service is attached no case is known.
  if (source === null) return { cases: [], needsYou: { known: false, count: 0 }, notices: [] };
  const inbox = source.inbox();
  const byId = new Map([...inbox.needsYou, ...inbox.fyi, ...inbox.recent].map((c) => [c.id, c]));
  return {
    cases: keepCases([...byId.values()]),
    needsYou: inbox.count,
    notices: keepNotices(inbox.notices),
  };
}

/**
 * A project row as a view: the stored project.json fields without `schemaVersion`, with id,
 * name and path from the row.
 */
export function toProjectView(row: ProjectRow): ProjectView {
  const config =
    typeof row.config === 'object' && row.config !== null
      ? (row.config as Record<string, unknown>)
      : {};
  const fields = { ...config };
  delete fields['schemaVersion'];
  return { ...(fields as unknown as ProjectView), id: row.id, name: row.name, path: row.path };
}

/**
 * A session row and its state as a view. A session without a state word yet shows idle;
 * the reason falls back to the start failure text.
 */
export function toSessionView(
  row: SessionRow,
  state: SessionStateRow | undefined,
  terminal: TerminalState = NO_TERMINAL,
  modsNotice: SessionView['modsNotice'] = null,
): SessionView {
  return {
    id: row.id,
    projectId: row.projectId,
    task: row.task,
    branch: row.branch,
    worktreePath: row.worktreePath,
    type: row.type,
    state: state?.word ?? 'idle',
    stateReason: state?.reason ?? state?.startFailed ?? null,
    contextPct: state?.contextPct ?? null,
    mode: row.mode === 'auto' ? 'auto' : 'manual',
    model: row.model,
    effort: row.effort,
    terminal: { ...terminal },
    createdAt: row.createdAt,
    notice: state?.notice ?? null,
    modsNotice: modsNotice === null ? null : { ...modsNotice },
  };
}

export function createAppContext(deps: {
  paths: DataPaths;
  store: Store;
  log?: (message: string) => void;
}): AppContext {
  const { paths, store } = deps;
  const initial = initialClientState();
  let ready = initial.ready;
  let status: AppStatus = initial.status;
  const terminals = new Map<string, TerminalState>();
  const modsNotices = createModsNoticeStore({
    paths,
    exists: (sessionId) => getSession(store.db, sessionId) !== undefined,
    ...(deps.log ? { log: deps.log } : {}),
  });
  let cases: CaseSource | null = null;
  let publisher: ((message: StreamMessage) => void) | null = null;

  const publish = (message: StreamMessage): void => {
    publisher?.(message);
  };
  const sessionView = (sessionId: string): SessionView | undefined => {
    const row = getSession(store.db, sessionId);
    if (!row) return undefined;
    return toSessionView(
      row,
      getSessionState(store.db, sessionId),
      terminals.get(sessionId),
      modsNotices.get(sessionId),
    );
  };
  const publishStatus = (): void => {
    publish({ v: 1, kind: 'status', status, ready });
  };

  return {
    paths,
    store,
    snapshot: () => {
      return {
        ready,
        status: { ...status, cli: { ...status.cli } },
        projects: listProjects(store.db).map(toProjectView),
        sessions: listSessions(store.db).map((row) =>
          toSessionView(
            row,
            getSessionState(store.db, row.id),
            terminals.get(row.id),
            modsNotices.get(row.id),
          ),
        ),
        ...caseSnapshotFields(cases),
      };
    },
    sessionView,
    setReady: (value) => {
      ready = value;
      publishStatus();
      // The count turns known at ready: a stream client must not stay at `known: false`.
      if (cases !== null) publish({ v: 1, kind: 'count', count: cases.count() });
    },
    setStatus: (change) => {
      status = { ...status, ...change };
      publishStatus();
    },
    setTerminal: (sessionId, terminal) => {
      terminals.set(sessionId, { ...terminal });
      const view = sessionView(sessionId);
      if (view) publish({ v: 1, kind: 'session', session: view });
    },
    setModsNotice: (sessionId, notice) => {
      modsNotices.set(sessionId, notice);
      const view = sessionView(sessionId);
      if (view) publish({ v: 1, kind: 'session', session: view });
    },
    attachCases: (source) => {
      cases = source;
    },
    flush: () => modsNotices.flush(),
    publish,
    attachPublisher: (next) => {
      publisher = next;
    },
  };
}
