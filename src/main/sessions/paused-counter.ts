// Counts categorised `PermissionDenied` events per session and opens/closes derived
// `auto-paused` cases when Claude Code's documented pause limits are reached (spec 4.4, EV-I14).
import type { CaseService } from '../cases/types';

/** D: Claude Code auto mode pauses after this many classifier blocks in a row (EV-I14). */
export const PAUSE_IN_A_ROW = 3;

/** D: Claude Code auto mode pauses after this many classifier blocks in total (EV-I14). */
export const PAUSE_TOTAL = 20;

const CATEGORY_PATTERN = /^\[([^\]]+)\]/;

/** Extracts the bracketed classifier category from a `PermissionDenied.reason`, or null. */
export function autoBlockCategory(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  const match = CATEGORY_PATTERN.exec(reason);
  if (!match?.[1]) return null;
  const category = match[1].trim();
  return category.length > 0 ? category : null;
}

export interface PausedCounter {
  onAutoBlock(sessionId: string, category: string | null): void;
  onToolFinished(sessionId: string): void;
  onPermissionAllowed(sessionId: string): void;
  onRestart(): void;
}

export interface PausedCounterDeps {
  cases: Pick<CaseService, 'openDerived' | 'closeDerived'>;
  now: () => number;
}

interface SessionPauseState {
  inARow: number;
  total: number;
  open: boolean;
}

export function createPausedCounter(deps: PausedCounterDeps): PausedCounter {
  const sessions = new Map<string, SessionPauseState>();
  let seq = 0;

  function getOrCreate(sessionId: string): SessionPauseState {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { inARow: 0, total: 0, open: false };
      sessions.set(sessionId, state);
    }
    return state;
  }

  function closeOpen(sessionId: string, state: SessionPauseState, reason: string): void {
    if (!state.open) return;
    state.open = false;
    deps.cases.closeDerived(sessionId, 'auto-paused', reason);
  }

  return {
    onAutoBlock(sessionId, category) {
      if (category === null || category.trim().length === 0) return;
      const state = getOrCreate(sessionId);
      closeOpen(sessionId, state, 'new-auto-block');

      state.inARow += 1;
      state.total += 1;

      if (state.inARow >= PAUSE_IN_A_ROW || state.total >= PAUSE_TOTAL) {
        const limits = { inARow: state.inARow, total: state.total };
        state.inARow = 0;
        state.total = 0;
        state.open = true;
        seq += 1;
        void Promise.resolve(
          deps.cases.openDerived({
            sessionId,
            kind: 'auto-paused',
            derivedId: `paused:${String(deps.now())}:${String(seq)}`,
            toolName: null,
            input: limits,
            facts: {
              title: 'Auto mode may be paused',
              description: 'Allowing one turns auto mode back on.',
            },
            counted: false,
          }),
        ).catch(() => {});
      }
    },

    onToolFinished(sessionId) {
      const state = sessions.get(sessionId);
      if (!state) return;
      state.inARow = 0;
    },

    onPermissionAllowed(sessionId) {
      const state = sessions.get(sessionId);
      if (!state) return;
      closeOpen(sessionId, state, 'permission-allowed');
    },

    onRestart() {
      for (const [sessionId, state] of sessions) {
        closeOpen(sessionId, state, 'restart');
      }
      sessions.clear();
    },
  };
}
