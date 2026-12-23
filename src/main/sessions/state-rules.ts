// The state word of a session (spec section 6), derived from the last `claude agents --json`
// entry, the hook and status line times and the app's own start actions. Pure: the tracker
// collects the input, this file decides.
import type { SessionStateWord } from '../../shared/api-types';
import type { StateWord } from '../../shared/events';
import type { SessionCases } from '../cases/types';
import { ACTIVITY_WINDOW_MS, START_GRACE_MS, STALE_AFTER_STOP_MS } from './timings';

export interface ObservedTriple {
  state: string | null;
  status: string | null;
  waitingFor: string | null;
}

export interface StateInput {
  now: number;
  /** The agents entry; 'missing' when a good poll had none, 'unknown' before or after a failed poll. */
  observed: ObservedTriple | 'missing' | 'unknown';
  /** Last hook or status line event, Stop included. */
  lastActivityAt: number | null;
  lastStopAt: number | null;
  processStartedAt: number | null;
  /** A `session.start` or `session.open` action for this session is pending. */
  starting: boolean;
  startFailed: string | null;
  /** The stored word; null when none was written yet. */
  previous: StateWord | null;
  /** Reason that goes with `previous`; kept when the word is kept. */
  previousReason?: string | null;
  /**
   * Last non-Stop hook that means work (`UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
   * `SessionStart`). Falls back to `lastActivityAt` when not given.
   */
  lastHookAt?: number | null;
  /** False when no `UserPromptSubmit` came since the process started; unknown counts as true. */
  promptSinceProcessStart?: boolean;
}

export interface DerivedState {
  /** Null only when the rules keep a word that was never written: nothing to write. */
  word: StateWord | null;
  reason: string | null;
}

const FAILED_REASON = 'Claude Code reports the session failed';

function after(a: number | null, b: number | null): boolean {
  return a !== null && (b === null || a > b);
}

/** Rule 8: `working` / `idle`. */
function workingIdle(input: StateInput, lastHookAt: number | null): StateWord {
  const { now, lastStopAt, processStartedAt, lastActivityAt } = input;
  const stopSinceStart =
    lastStopAt !== null && (processStartedAt === null || lastStopAt >= processStartedAt);
  const hookSinceStart =
    lastHookAt !== null && (processStartedAt === null || lastHookAt >= processStartedAt);
  if (lastHookAt !== null && hookSinceStart && after(lastHookAt, lastStopAt)) {
    // A turn of this process began after the last Stop. Esc or "Deny and stop" ends it with no
    // Stop (K11), and `status` idle then means it is over (spike Q3: read `status`, not
    // `state`). Running only while a work hook is recent, as for `done` / `idle`; other
    // activity (the idle `Notification`, the status line) does not count. Inside the start
    // grace the first turn may not have reached `busy` yet.
    const inGrace = processStartedAt !== null && now - processStartedAt < START_GRACE_MS;
    if (!stopSinceStart && inGrace) return 'running';
    return now - lastHookAt >= ACTIVITY_WINDOW_MS ? 'idle' : 'running';
  }
  if (!stopSinceStart) {
    // Right after a start the agents list says idle before the first turn has begun.
    return 'running';
  }
  const quietSince = Math.max(lastStopAt, lastActivityAt ?? lastStopAt);
  return now - quietSince >= STALE_AFTER_STOP_MS ? 'idle' : 'running';
}

/** Rule 9: `done` / `idle`. */
function doneIdle(input: StateInput, lastHookAt: number | null): StateWord {
  if (lastHookAt !== null && after(lastHookAt, input.lastStopAt)) {
    if (input.now - lastHookAt < ACTIVITY_WINDOW_MS) return 'running';
  }
  return 'idle';
}

/**
 * The word a session shows (M2 spec 4.3, 4.4; M3 A4): any counted open or parked case gives
 * `needs-you`, else an open stalled case gives `stalled`, else the derived word. Before ready
 * (`known` false) the cases are not known yet and the derived word shows.
 */
export function overlayWord(
  derived: SessionStateWord,
  cases: SessionCases,
  known: boolean,
): SessionStateWord {
  if (!known) return derived;
  if (cases.counted > 0) return 'needs-you';
  if (cases.stalled) return 'stalled';
  return derived;
}

/**
 * True for a session whose process is over: `stopped`, `failed`, or `done` without a status. `done`
 * with a status is a live session whose turn ended.
 */
export function hasEnded(entry: Pick<ObservedTriple, 'state' | 'status'>): boolean {
  const { state, status } = entry;
  return state === 'stopped' || state === 'failed' || (state === 'done' && status === null);
}

/** Applies the rules of the plan in order; the first match wins. */
export function deriveState(input: StateInput): DerivedState {
  const keep: DerivedState = { word: input.previous, reason: input.previousReason ?? null };
  if (input.startFailed !== null) return { word: 'failed', reason: input.startFailed };
  if (input.starting) return { word: 'running', reason: 'Starting' };
  const observed = input.observed;
  if (observed === 'unknown') return keep;
  if (observed === 'missing') return { word: 'stopped', reason: null };

  const { state, status } = observed;
  const lastHookAt = input.lastHookAt === undefined ? input.lastActivityAt : input.lastHookAt;
  if (state === 'failed') return { word: 'failed', reason: FAILED_REASON };
  if (hasEnded(observed)) return { word: 'stopped', reason: null };
  if (state === 'blocked') {
    // A session started without a prompt waits as blocked / idle: nothing to answer yet.
    if (status === 'idle' && input.promptSinceProcessStart === false) {
      return { word: 'idle', reason: null };
    }
    // `blocked` alone is not `needs-you` (M3 A4): the open cases give that word through
    // `overlayWord`, so the flicker of A10 at a first prompt cannot occur.
    return keep;
  }
  if (state === 'working' && (status === 'busy' || status === null)) {
    return { word: 'running', reason: null };
  }
  if (state === 'working' && status === 'idle') {
    return { word: workingIdle(input, lastHookAt), reason: null };
  }
  if (state === 'done' && status === 'idle') {
    return { word: doneIdle(input, lastHookAt), reason: null };
  }
  return keep;
}
