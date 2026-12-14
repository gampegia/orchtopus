// Feeds the two session trackers from the case stream (spec 4.4): the stall tracker needs the
// number of open permission, question and danger cases of a session (a held call is not silence),
// the pause counter needs to know that a permission was allowed (that turns auto mode back on).
// The hooks route cannot see either, so they come from `CaseService.onChange`.
import type { CaseView } from '../../shared/api-types';
import type { CaseKind, Decision } from '../../shared/cases';
import type { CaseService } from '../cases/types';
import type { PausedCounter } from './paused-counter';
import type { StallTracker } from './stall-tracker';

/** Kinds that hold a session: auto-block, auto-paused and stalled never suppress a stall. */
const BLOCKING: ReadonlySet<CaseKind> = new Set<CaseKind>(['permission', 'question', 'danger']);

/** Kinds whose allow decision counts as "an allowed permission". */
const PERMISSION_LIKE: ReadonlySet<CaseKind> = new Set<CaseKind>(['permission', 'danger']);

const ALLOW_DECISIONS: ReadonlySet<Decision['kind']> = new Set<Decision['kind']>([
  'allow',
  'allow-always',
]);

/** How many allowed case ids are remembered to report each case once. */
const REMEMBER_ALLOWED = 1000;

type FeedView = Pick<CaseView, 'id' | 'sessionId' | 'kind' | 'state'>;

export interface CaseFeedsDeps {
  /** The feeds read only the view, not the change meta (M3 wave 1). */
  cases: Pick<CaseService, 'inbox'> & { onChange(fn: (c: CaseView) => void): () => void };
  /** The stored decision kind of a case, or null (the view does not carry it). */
  decisionOf: (caseId: string) => Decision['kind'] | null;
  stall: Pick<StallTracker, 'onBlockingCases'>;
  paused: Pick<PausedCounter, 'onPermissionAllowed'>;
}

/** Connects the feeds and returns the function that disconnects them. */
export function connectCaseFeeds(deps: CaseFeedsDeps): () => void {
  const open = new Map<string, Set<string>>();
  const allowedSeen = new Set<string>();

  function track(v: FeedView): void {
    if (!BLOCKING.has(v.kind)) return;
    let ids = open.get(v.sessionId);
    const had = ids?.has(v.id) ?? false;
    const now = v.state === 'open';
    if (had === now) return;
    if (!ids) {
      ids = new Set();
      open.set(v.sessionId, ids);
    }
    if (now) ids.add(v.id);
    else ids.delete(v.id);
    const count = ids.size;
    if (count === 0) open.delete(v.sessionId);
    deps.stall.onBlockingCases(v.sessionId, count);
  }

  function reportAllowed(v: FeedView): void {
    if (v.state !== 'decided' || !PERMISSION_LIKE.has(v.kind) || allowedSeen.has(v.id)) return;
    const decision = deps.decisionOf(v.id);
    if (decision === null || !ALLOW_DECISIONS.has(decision)) return;
    allowedSeen.add(v.id);
    if (allowedSeen.size > REMEMBER_ALLOWED) {
      const oldest = allowedSeen.values().next().value;
      if (oldest !== undefined) allowedSeen.delete(oldest);
    }
    deps.paused.onPermissionAllowed(v.sessionId);
  }

  for (const v of deps.cases.inbox().needsYou) track(v);
  return deps.cases.onChange((v) => {
    track(v);
    reportAllowed(v);
  });
}
