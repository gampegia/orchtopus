// Tracks silence per busy session and opens/closes derived `stalled` cases (spec 4.4, EV-H18,
// EV-H20). Reads `observed.status` only (never `observed.state`, K11) and starts from `now()` at
// app start so sessions never inherit old log timestamps.
import type { HookEnvelope } from '../../shared/hook-envelope';
import { SHELL_TOOLS } from '../../shared/tool-input';
import type { CaseService } from '../cases/types';
import { BASH_DEFAULT_LIMIT_S, STALL_AFTER_S } from '../timings';
import type { ObservedTriple } from './state-rules';

export interface StallFacts {
  idleMinutes: number;
  lastEvent: string;
  openTool: string | null;
}

export interface StallTracker {
  onEnvelope(sessionId: string, envelope: HookEnvelope): void;
  onObserved(sessionId: string, observed: ObservedTriple | 'missing' | 'unknown'): void;
  onBlockingCases(sessionId: string, open: number): void;
  onPowerResume(): void;
  forget(sessionId: string): void;
  tick(): void;
  facts(sessionId: string): StallFacts;
}

export interface StallTrackerDeps {
  cases: Pick<CaseService, 'openDerived' | 'closeDerived'>;
  now: () => number;
  stallAfterMs?: number;
  /** Failure lines; they never carry input text. */
  log?: (message: string) => void;
}

/** The longest limit a Bash call can have (10 min); a larger `tool_timeout_ms` is clamped. */
const BASH_MAX_LIMIT_MS = 600_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'error';
}

interface OpenCall {
  at: number;
  toolName: string | null;
  limitEndsAt: number | null;
}

interface SessionStallState {
  lastEventAt: number | null;
  lastEventName: string;
  openCalls: Map<string, OpenCall>;
  bgRunning: boolean;
  resumedAt: number | null;
  busySince: number | null;
  nonBusyAt: number | null;
  busy: boolean;
  blockingCases: number;
  stalledOpen: boolean;
}

export function createStallTracker(deps: StallTrackerDeps): StallTracker {
  const stallAfterMs = deps.stallAfterMs ?? STALL_AFTER_S * 1000;
  const bashDefaultLimitMs = BASH_DEFAULT_LIMIT_S * 1000;
  const appStartAt = deps.now();
  const sessions = new Map<string, SessionStallState>();
  const emittedKeys = new Map<string, number>();

  function getOrCreate(sessionId: string): SessionStallState {
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        lastEventAt: null,
        lastEventName: 'none',
        openCalls: new Map(),
        bgRunning: false,
        resumedAt: null,
        busySince: null,
        nonBusyAt: null,
        busy: false,
        blockingCases: 0,
        stalledOpen: false,
      };
      sessions.set(sessionId, state);
    }
    return state;
  }

  function closeStalled(sessionId: string, state: SessionStallState, reason: string): void {
    if (!state.stalledOpen) return;
    state.stalledOpen = false;
    try {
      deps.cases.closeDerived(sessionId, 'stalled', reason);
    } catch (error) {
      deps.log?.(`Stall tracker: closing a stalled case failed: ${errorText(error)}`);
    }
  }

  function latestOpenTool(state: SessionStallState): string | null {
    let last: string | null = null;
    for (const call of state.openCalls.values()) {
      last = call.toolName;
    }
    return last;
  }

  function clockStart(state: SessionStallState): number {
    return Math.max(
      state.lastEventAt ?? appStartAt,
      state.resumedAt ?? -Infinity,
      state.busySince ?? -Infinity,
    );
  }

  function buildFacts(state: SessionStallState, now: number): StallFacts {
    const since = clockStart(state);
    return {
      idleMinutes: Math.max(0, Math.floor((now - since) / 60_000)),
      lastEvent: state.lastEventName,
      openTool: latestOpenTool(state),
    };
  }

  function checkSession(sessionId: string, state: SessionStallState, now: number): void {
    if (!state.busy || state.bgRunning || state.blockingCases > 0 || state.stalledOpen) return;
    const since = clockStart(state);
    let base = since;
    for (const call of state.openCalls.values()) {
      if (call.limitEndsAt !== null && call.limitEndsAt > base) base = call.limitEndsAt;
    }
    if (now < base + stallAfterMs) return;

    const currentFacts = buildFacts(state, now);
    const baseId = `stall:${new Date(since).toISOString()}`;
    const key = `${sessionId}\0${baseId}`;
    const count = (emittedKeys.get(key) ?? 0) + 1;
    emittedKeys.set(key, count);
    const derivedId = count === 1 ? baseId : `${baseId}:${String(count)}`;
    state.stalledOpen = true;
    const failed = (error: unknown): void => {
      // Reset so a later tick can retry.
      state.stalledOpen = false;
      deps.log?.(`Stall tracker: opening a stalled case failed: ${errorText(error)}`);
    };
    try {
      Promise.resolve(
        deps.cases.openDerived({
          sessionId,
          kind: 'stalled',
          derivedId,
          toolName: currentFacts.openTool,
          input: currentFacts,
          facts: {
            title: 'Session stalled',
            description: currentFacts.openTool
              ? `No hook event for ${String(currentFacts.idleMinutes)} min while ${currentFacts.openTool} is running.`
              : `No hook event for ${String(currentFacts.idleMinutes)} min.`,
          },
          counted: true,
        }),
      ).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  return {
    onEnvelope(sessionId, envelope) {
      const state = getOrCreate(sessionId);
      const now = deps.now();
      state.lastEventAt = now;
      state.lastEventName = envelope.hook;
      closeStalled(sessionId, state, `hook:${envelope.hook}`);

      // A new tool call means work after a Stop; its own window covers it.
      if (envelope.hook === 'PreToolUse') state.bgRunning = false;

      const toolUseId = envelope.fields['tool_use_id'];
      if (envelope.hook === 'PreToolUse' && typeof toolUseId === 'string') {
        const toolName =
          typeof envelope.fields['tool_name'] === 'string' ? envelope.fields['tool_name'] : null;
        let limitEndsAt: number | null = null;
        if (toolName !== null && SHELL_TOOLS.includes(toolName)) {
          const rawTimeout = envelope.fields['tool_timeout_ms'];
          const limitMs =
            typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
              ? Math.min(rawTimeout, BASH_MAX_LIMIT_MS)
              : bashDefaultLimitMs;
          limitEndsAt = now + limitMs;
        }
        state.openCalls.set(toolUseId, { at: now, toolName, limitEndsAt });
      } else if (
        (envelope.hook === 'PostToolUse' ||
          envelope.hook === 'PostToolUseFailure' ||
          envelope.hook === 'PermissionDenied') &&
        typeof toolUseId === 'string'
      ) {
        state.openCalls.delete(toolUseId);
      } else if (envelope.hook === 'Stop' || envelope.hook === 'SessionEnd') {
        state.openCalls.clear();
      } else if (envelope.hook === 'UserPromptSubmit') {
        state.bgRunning = false;
      }

      if (typeof envelope.fields['background_running'] === 'number') {
        state.bgRunning = envelope.fields['background_running'] > 0;
      }
    },

    onObserved(sessionId, observed) {
      if (observed === 'unknown') return;
      if (observed === 'missing' || observed.status !== 'busy') {
        const state = sessions.get(sessionId);
        if (!state) return;
        const reason =
          observed === 'missing' ? 'session-missing' : `status:${observed.status ?? 'null'}`;
        closeStalled(sessionId, state, reason);
        if (state.busy || state.nonBusyAt === null) {
          state.nonBusyAt = deps.now();
        }
        if (state.busy) {
          state.busy = false;
          state.openCalls.clear();
        }
        if (observed === 'missing') {
          state.bgRunning = false;
        }
        return;
      }
      const state = getOrCreate(sessionId);
      if (!state.busy) {
        if (
          state.lastEventAt === null ||
          (state.nonBusyAt !== null && state.lastEventAt <= state.nonBusyAt)
        ) {
          state.busySince = deps.now();
        }
        state.busy = true;
      }
    },

    onBlockingCases(sessionId, open) {
      if (open <= 0 && !sessions.has(sessionId)) return;
      const state = getOrCreate(sessionId);
      state.blockingCases = open;
      if (open > 0) {
        closeStalled(sessionId, state, 'blocking-case');
      }
    },

    onPowerResume() {
      const now = deps.now();
      for (const state of sessions.values()) {
        state.resumedAt = now;
      }
    },

    forget(sessionId) {
      const state = sessions.get(sessionId);
      if (!state) return;
      closeStalled(sessionId, state, 'forget');
      sessions.delete(sessionId);
      const prefix = `${sessionId}\0`;
      for (const key of [...emittedKeys.keys()]) {
        if (key.startsWith(prefix)) emittedKeys.delete(key);
      }
    },

    tick() {
      const now = deps.now();
      for (const [sessionId, state] of sessions) {
        try {
          checkSession(sessionId, state, now);
        } catch (error) {
          // One session's failure never stops the others or reaches the timer.
          deps.log?.(`Stall tracker: checking a session failed: ${errorText(error)}`);
        }
      }
    },

    facts(sessionId) {
      const state = sessions.get(sessionId);
      if (!state) {
        return { idleMinutes: 0, lastEvent: 'none', openTool: null };
      }
      return buildFacts(state, deps.now());
    },
  };
}
