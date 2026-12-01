// The order of cases everywhere (spec 4.3) and what the session screen shows of it. Pure.
import type { CaseView } from '../../shared/api-types';
import type { CaseKind } from '../../shared/cases';

/** Danger first; permission and question share a rank; auto-paused last. */
const RANK: Record<CaseKind, number> = {
  danger: 0,
  permission: 1,
  question: 1,
  'auto-block': 2,
  stalled: 3,
  'auto-paused': 4,
};

/** At most this many cases are named in the Then strip. */
export const THEN_LIMIT = 3;

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** By kind, then longest wait first (`openedAt` ascending); ties by id. Returns a new array. */
export function orderCases(cases: readonly CaseView[]): CaseView[] {
  return [...cases].sort(
    (a, b) => RANK[a.kind] - RANK[b.kind] || byText(a.openedAt, b.openedAt) || byText(a.id, b.id),
  );
}

/** A case that still waits for the user: `open`, or `parked` for a danger case. */
export function isLive(item: Pick<CaseView, 'state'>): boolean {
  return item.state === 'open' || item.state === 'parked';
}

/** A live case that is part of the needs-you count. */
export function isNeedsYou(item: Pick<CaseView, 'state' | 'counted'>): boolean {
  return isLive(item) && item.counted;
}

export interface SessionSplit {
  /** The one decision card above the session: its first case, or null. */
  card: CaseView | null;
  /** Up to `THEN_LIMIT` other needs-you cases, in order. */
  then: CaseView[];
  /** How many needs-you cases are left after `then`. */
  more: number;
}

/**
 * What the session screen shows: the selected session's card, then the other cases that need
 * the user. The card is the pinned case when it still waits and belongs to the session (the card
 * stays until it is final, spec 4.3), else the session's first case. A case of another session
 * never takes the card.
 */
export function splitForSession(
  cases: readonly CaseView[],
  selectedSessionId: string | null,
  pinnedCaseId: string | null = null,
): SessionSplit {
  const live = cases.filter(isLive);
  const mine =
    selectedSessionId === null ? [] : live.filter((item) => item.sessionId === selectedSessionId);
  const card = mine.find((item) => item.id === pinnedCaseId) ?? orderCases(mine)[0] ?? null;
  const others = orderCases(live.filter((item) => isNeedsYou(item) && item.id !== card?.id));
  return {
    card,
    then: others.slice(0, THEN_LIMIT),
    more: Math.max(0, others.length - THEN_LIMIT),
  };
}
