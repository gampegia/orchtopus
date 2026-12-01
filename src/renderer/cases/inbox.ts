// The inbox lists as the screen shows them (spec 4.3). Pure. The live state is the source: the
// stream keeps `cases` and `notices` current. The one `GET /v1/inbox` made when the view opens
// only fills in what the state does not hold yet, and the state wins for a case in both.
import type { CaseView, InboxView, NoticeView } from '../../shared/api-types';
import { FINAL_CASES_KEPT } from '../../shared/client-state';
import { isLive, isNeedsYou, orderCases } from './order';

export interface InboxData {
  /** Cases that wait and count toward the needs-you count, in order. */
  needsYou: CaseView[];
  /** Cases that wait but do not count (auto mode may be paused, a block before its turn ends). */
  fyi: CaseView[];
  /** At most `FINAL_CASES_KEPT` final cases, newest first. */
  recent: CaseView[];
  /** Red `integrity.changed` entries, newest first. */
  notices: NoticeView[];
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function mergeById<T extends { id: string }>(fetched: readonly T[], live: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const item of fetched) byId.set(item.id, item);
  for (const item of live) byId.set(item.id, item);
  return [...byId.values()];
}

export function buildInbox(
  cases: readonly CaseView[],
  notices: readonly NoticeView[],
  fetched: InboxView | null,
): InboxData {
  const all = mergeById(
    fetched === null ? [] : [...fetched.needsYou, ...fetched.fyi, ...fetched.recent],
    cases,
  );
  const live = all.filter(isLive);
  return {
    needsYou: orderCases(live.filter(isNeedsYou)),
    fyi: orderCases(live.filter((item) => !isNeedsYou(item))),
    recent: all
      .filter((item) => !isLive(item))
      .sort((a, b) => byText(b.closedAt ?? '', a.closedAt ?? '') || byText(a.id, b.id))
      .slice(0, FINAL_CASES_KEPT),
    notices: mergeById(fetched?.notices ?? [], notices).sort(
      (a, b) => byText(b.at, a.at) || byText(a.id, b.id),
    ),
  };
}

/** Every case row in screen order: the arrow keys walk this list. */
export function inboxRows(data: InboxData): CaseView[] {
  return [...data.needsYou, ...data.fyi, ...data.recent];
}

const MINUTE_MS = 60_000;

/** How long a case has waited: "just now", "4 min", "2 h". */
export function ageText(openedAt: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(openedAt)) / MINUTE_MS);
  if (!Number.isFinite(minutes) || minutes < 1) return 'just now';
  if (minutes < 60) return `${String(minutes)} min`;
  return `${String(Math.floor(minutes / 60))} h`;
}

/** How a final case ended, in words: its own text, else "Answered" or "Closed elsewhere". */
export function closedLabel(view: Pick<CaseView, 'state' | 'closedText'>): string {
  return view.closedText ?? (view.state === 'closed-elsewhere' ? 'Closed elsewhere' : 'Answered');
}
