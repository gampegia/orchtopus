// UI state of the renderer: the app state from the event stream, the connection, the selected
// session and which dialog is asked for. The event stream is the only writer of `state`.
import { create } from 'zustand';
import type { CaseView, SessionView, StreamMessage } from '../../shared/api-types';
import {
  applyStreamMessage,
  initialClientState,
  type ClientState,
} from '../../shared/client-state';
import type { NotificationTarget, PreloadApi } from '../../shared/preload-api';
import type { ConnectionState } from '../../shared/state-words';
import { createApiClient, type ApiClient, type ConnectionStatus } from '../api/client';
import { buildInbox, inboxRows } from '../cases/inbox';
import { isLive } from '../cases/order';

/** A dialog the shell asks for; the dialogs themselves render from this (Task 15). */
export type DialogRequest =
  | { kind: 'add-project' }
  | { kind: 'new-session'; projectId: string }
  | { kind: 'setup-check'; projectId: string }
  | { kind: 'settings' };

/** The main column: the selected session, or the inbox (a detail view with a way back). */
export type MainView = 'sessions' | 'inbox';

export interface AppStore {
  connection: ConnectionState;
  state: ClientState;
  /** Incremented whenever a `snapshot` message replaces `state`, so view-local caches reset. */
  snapshotEpoch: number;
  selectedSessionId: string | null;
  /** The id of a session just started, selected before its `session` message arrives. */
  pendingSessionId: string | null;
  view: MainView;
  /**
   * The row selected in the inbox. It is the inbox's own: the session card comes from
   * `shownCases`. The stream never changes it.
   */
  selectedCaseId: string | null;
  /** The card each session screen shows now, so a new case never replaces it (spec 4.3). */
  shownCases: Readonly<Record<string, string>>;
  rememberShown: (sessionId: string, caseId: string) => void;
  dialog: DialogRequest | null;
  /** A failed project action, shown under that project. */
  projectError: { projectId: string; message: string } | null;
  /** Selects a session and shows it. */
  select: (id: string | null) => void;
  /** Selects a session that was just started and may not be in the state yet. */
  selectPending: (id: string) => void;
  selectCase: (id: string | null) => void;
  showInbox: () => void;
  showSessions: () => void;
  /**
   * Opens a case from a notification or the Then strip: a case that waits shows as the card of
   * its session; anything else (a final case, a session that is gone) shows in the inbox.
   */
  openCase: (caseId: string) => void;
  openDialog: (request: DialogRequest) => void;
  closeDialog: () => void;
  setProjectError: (error: { projectId: string; message: string } | null) => void;
  apply: (message: StreamMessage) => void;
  setConnection: (status: ConnectionStatus) => void;
}

/** Sessions in list order: grouped by project in project order. */
export function sessionsInListOrder(state: ClientState): SessionView[] {
  return state.projects.flatMap((project) =>
    state.sessions.filter((session) => session.projectId === project.id),
  );
}

/** The inbox row selected when none is: the first row, or null for an empty inbox. */
function firstCaseId(state: ClientState): string | null {
  return inboxRows(buildInbox(state.cases, state.notices, null))[0]?.id ?? null;
}

/**
 * The selection after a state change: kept while the session exists, else the first row. A
 * `pending` id (a session just started whose `session` message has not arrived yet) is kept
 * too, so a message that comes first never moves the selection to the first row.
 */
export function keepSelection(
  state: ClientState,
  selected: string | null,
  pending: string | null,
): string | null {
  const ordered = sessionsInListOrder(state);
  if (selected !== null && ordered.some((session) => session.id === selected)) return selected;
  if (selected !== null && selected === pending) return selected;
  return ordered[0]?.id ?? null;
}

/** The connection word after a stream status: a drop after a working connection is "lost". */
export function nextConnection(
  current: ConnectionState,
  status: ConnectionStatus,
): ConnectionState {
  if (status === 'open') return 'connected';
  // Before the first working connection a drop is still "connecting".
  return current === 'connected' || current === 'lost' ? 'lost' : 'connecting';
}

export const useAppStore = create<AppStore>()((set) => ({
  connection: 'connecting',
  state: initialClientState(),
  snapshotEpoch: 0,
  selectedSessionId: null,
  pendingSessionId: null,
  view: 'sessions',
  selectedCaseId: null,
  shownCases: {},
  rememberShown: (sessionId, caseId) => {
    set((current) =>
      current.shownCases[sessionId] === caseId
        ? current
        : { shownCases: { ...current.shownCases, [sessionId]: caseId } },
    );
  },
  dialog: null,
  projectError: null,
  select: (id) => {
    set({ selectedSessionId: id, pendingSessionId: null, view: 'sessions' });
  },
  selectPending: (id) => {
    set((current) => ({
      selectedSessionId: id,
      // Only an id the state does not know yet needs holding.
      pendingSessionId: current.state.sessions.some((item) => item.id === id) ? null : id,
      view: 'sessions',
    }));
  },
  selectCase: (id) => {
    set({ selectedCaseId: id });
  },
  showInbox: () => {
    set((current) => {
      const known = current.state.cases.some((item) => item.id === current.selectedCaseId);
      return {
        view: 'inbox',
        // Pick a row once, on open: later cases never move it.
        selectedCaseId: known ? current.selectedCaseId : firstCaseId(current.state),
      };
    });
  },
  showSessions: () => {
    set({ view: 'sessions' });
  },
  openCase: (caseId) => {
    set((current) => {
      const target: CaseView | undefined = current.state.cases.find((item) => item.id === caseId);
      const sessionKnown =
        target !== undefined && current.state.sessions.some((s) => s.id === target.sessionId);
      if (target !== undefined && sessionKnown && isLive(target)) {
        return {
          view: 'sessions',
          selectedSessionId: target.sessionId,
          pendingSessionId: null,
          selectedCaseId: caseId,
          // The one place that says which card a session shows (spec 4.3).
          shownCases: { ...current.shownCases, [target.sessionId]: caseId },
        };
      }
      return {
        view: 'inbox',
        selectedCaseId: target === undefined ? firstCaseId(current.state) : caseId,
      };
    });
  },
  openDialog: (request) => {
    set({ dialog: request });
  },
  closeDialog: () => {
    set({ dialog: null });
  },
  setProjectError: (error) => {
    set({ projectError: error });
  },
  apply: (message) => {
    set((current) => {
      const state = applyStreamMessage(current.state, message);
      const selectedSessionId = keepSelection(
        state,
        current.selectedSessionId,
        current.pendingSessionId,
      );
      // Once the session is in the state the id is a normal selection.
      const arrived =
        current.pendingSessionId !== null &&
        state.sessions.some((item) => item.id === current.pendingSessionId);
      return {
        state,
        snapshotEpoch:
          message.kind === 'snapshot' ? current.snapshotEpoch + 1 : current.snapshotEpoch,
        selectedSessionId,
        pendingSessionId: arrived ? null : current.pendingSessionId,
      };
    });
  },
  setConnection: (status) => {
    set((current) => ({ connection: nextConnection(current.connection, status) }));
  },
}));

export function selectedSession(store: AppStore): SessionView | null {
  return store.state.sessions.find((session) => session.id === store.selectedSessionId) ?? null;
}

let client: ApiClient | null = null;

/** The API client, created on first use from the preload bridge. */
export function apiClient(): ApiClient {
  client ??= createApiClient(window.orchtopus);
  return client;
}

/** Tests only: replaces the API client (a fake), or clears it so the next use creates one. */
export function setApiClientForTests(next: ApiClient | null): void {
  client = next;
}

/**
 * Opens what a notification click asked for. Main keeps one target and says when one waits; this
 * takes it at start (a click that came before the page listened) and on every message. A case id
 * can only be placed once the snapshot has arrived, so a target that comes sooner waits for it.
 */
export function connectNotificationTargets(
  preload: Pick<PreloadApi, 'onOpenCase' | 'takePendingCase'>,
): () => void {
  let stopped = false;
  let waiting: NotificationTarget | null = null;
  let stopWaiting: (() => void) | null = null;

  const open = (target: NotificationTarget): void => {
    const store = useAppStore.getState();
    if (target.kind === 'open-case') store.openCase(target.caseId);
    else store.showInbox();
  };
  const place = (target: NotificationTarget): void => {
    if (useAppStore.getState().state.ready) {
      open(target);
      return;
    }
    // The newest click wins, as in main's slot.
    waiting = target;
    stopWaiting ??= useAppStore.subscribe((current) => {
      if (!current.state.ready || waiting === null) return;
      const target = waiting;
      waiting = null;
      stopWaiting?.();
      stopWaiting = null;
      open(target);
    });
  };
  const take = (): void => {
    preload
      .takePendingCase()
      .then((target) => {
        if (!stopped && target !== null) place(target);
      })
      .catch(() => undefined);
  };

  const stopListening = preload.onOpenCase(take);
  take();
  return () => {
    stopped = true;
    waiting = null;
    stopWaiting?.();
    stopWaiting = null;
    stopListening();
  };
}

/** Subscribes the store to the event stream; returns a function that stops it. */
export function connectStore(): () => void {
  const { apply, setConnection } = useAppStore.getState();
  return apiClient().subscribe(apply, setConnection);
}
