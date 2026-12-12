// The renderer's copy of the app state, kept current by the event stream. Pure functions only.
import type { AppSnapshot, CaseView, NoticeView, StreamMessage } from './api-types';

export type ClientState = AppSnapshot;

export function initialClientState(): ClientState {
  return {
    ready: false,
    status: {
      cli: { found: false, version: null, supported: false },
      agentsReachable: false,
      spoolDamaged: 0,
      vscodeAvailable: false,
    },
    projects: [],
    sessions: [],
    cases: [],
    needsYou: { known: false, count: 0 },
    notices: [],
  };
}

/** Replaces the item with the same id, or appends it; keeps the order of the others. */
function upsert<T extends { id: string }>(items: readonly T[], item: T): T[] {
  const index = items.findIndex((existing) => existing.id === item.id);
  if (index === -1) return [...items, item];
  return items.map((existing, i) => (i === index ? item : existing));
}

/** How many final cases the snapshot and the client keep. */
export const FINAL_CASES_KEPT = 50;

function isFinal(item: CaseView): boolean {
  return item.state === 'decided' || item.state === 'closed-elsewhere';
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The case list as the snapshot holds it and the client keeps it: open and parked cases oldest
 * first, then the `FINAL_CASES_KEPT` newest final cases, newest first (by `closedAt`; ties by
 * id). The app builds the snapshot with it, so the stream and the snapshot agree.
 */
export function keepCases(cases: readonly CaseView[]): CaseView[] {
  const live = cases
    .filter((item) => !isFinal(item))
    .sort((a, b) => byText(a.openedAt, b.openedAt) || byText(a.id, b.id));
  const final = cases
    .filter(isFinal)
    .sort((a, b) => byText(b.closedAt ?? '', a.closedAt ?? '') || byText(a.id, b.id))
    .slice(0, FINAL_CASES_KEPT);
  return [...live, ...final];
}

/** How many notices the snapshot and the client keep (the inbox reads the same number). */
export const NOTICES_KEPT = 50;

/**
 * The notice list as the snapshot holds it and the client keeps it: newest first (by `at`; ties
 * by id), as the inbox shows them, at most `NOTICES_KEPT`. The app builds the snapshot with it,
 * so the stream and the snapshot agree.
 */
export function keepNotices(notices: readonly NoticeView[]): NoticeView[] {
  return [...notices]
    .sort((a, b) => byText(b.at, a.at) || byText(a.id, b.id))
    .slice(0, NOTICES_KEPT);
}

/** Returns the state after one stream message. The input state is never changed. */
export function applyStreamMessage(state: ClientState, message: StreamMessage): ClientState {
  switch (message.kind) {
    case 'snapshot':
      return message.snapshot;
    case 'project':
      return { ...state, projects: upsert(state.projects, message.project) };
    case 'project-removed':
      return { ...state, projects: state.projects.filter((p) => p.id !== message.projectId) };
    case 'session':
      return { ...state, sessions: upsert(state.sessions, message.session) };
    case 'session-removed':
      return { ...state, sessions: state.sessions.filter((s) => s.id !== message.sessionId) };
    case 'status':
      return { ...state, status: message.status, ready: message.ready };
    case 'case':
      return { ...state, cases: keepCases(upsert(state.cases, message.case)) };
    case 'count':
      return { ...state, needsYou: message.count };
    case 'notice':
      return { ...state, notices: keepNotices(upsert(state.notices, message.notice)) };
  }
}
