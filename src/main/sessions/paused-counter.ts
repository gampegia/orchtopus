// Counts categorised `PermissionDenied` events per session and opens/closes derived
// `auto-paused` cases when Claude Code's documented pause limits are reached (spec 4.4, EV-I14).
import type { CaseService } from '../cases/types';

/** D: Claude Code auto mode pauses after this many classifier blocks in a row (EV-I14). */
export const PAUSE_IN_A_ROW = 3;

/** D: Claude Code auto mode pauses after this many classifier blocks in total (EV-I14). */
export const PAUSE_TOTAL = 20;

/** A leading `[redacted]` is what `redact` left of a secret, not a category. */
const CATEGORY_PATTERN = /^\[(?!redacted\])([^\]]+)\]/;

/**
 * Extracts the bracketed classifier category from a stored `PermissionDenied.reason`, or null.
 * The one reader of the category: the pause counter and the case signals both use it.
 */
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
  forget(sessionId: string): void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'error';
}

export interface PausedCounterDeps {
  cases: Pick<CaseService, 'openDerived' | 'closeDerived'>;
  now: () => number;
  /** Failure lines; they never carry input text. */
  log?: (message: string) => void;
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
    try {
      deps.cases.closeDerived(sessionId, 'auto-paused', reason);
    } catch (error) {
      deps.log?.(`Pause counter: closing an auto-paused case failed: ${errorText(error)}`);
    }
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
        const failed = (error: unknown): void => {
          // Keep the counts so the next denial opens the case again.
          state.open = false;
          state.inARow = Math.max(state.inARow, limits.inARow);
          state.total = Math.max(state.total, limits.total);
          deps.log?.(`Pause counter: opening an auto-paused case failed: ${errorText(error)}`);
        };
        try {
          Promise.resolve(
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
          ).catch(failed);
        } catch (error) {
          failed(error);
        }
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

    forget(sessionId) {
      const state = sessions.get(sessionId);
      if (!state) return;
      closeOpen(sessionId, state, 'forget');
      sessions.delete(sessionId);
    },

    onRestart() {
      for (const [sessionId, state] of sessions) {
        closeOpen(sessionId, state, 'restart');
      }
      sessions.clear();
    },
  };
}
