// Bridges hook envelopes and `agents --json` observations into case signals and derived cases
// (spec 4.1, 4.2, K11). Memory-only fields such as `Stop.last_assistant_message` stay in memory.
import type { HookEnvelope, MemoryOnlyFields } from '../../shared/hook-envelope';
import type { ObservedTriple } from '../sessions/state-rules';
import type { Db } from '../store/db';
import { hasOpenCase, lastLeftOpenAt } from '../store/projections';
import { TERMINAL_ONLY_AFTER_S } from '../timings';
import type { CaseService } from './types';

export interface CaseSignalsDeps {
  cases: Pick<CaseService, 'signal' | 'confirmDelivery' | 'openDerived' | 'closeDerived'>;
  /** The case projections, read with narrow per-session queries. */
  db: Db;
  now?: () => number;
}

export interface CaseSignals {
  onEnvelope(envelope: HookEnvelope, memory: MemoryOnlyFields, sessionId: string): void;
  onObserved(sessionId: string, observed: ObservedTriple | 'missing'): void;
  tick(): void;
}

interface SessionState {
  observed: ObservedTriple | null;
  blockedWaitingSince: number | null;
  lastStop: { id: string; lastAssistantMessage: string | null } | null;
  hadPermissionDeniedInTurn: boolean;
  hadStopFailureInTurn: boolean;
  textQuestionOpenedForStopId: string | null;
  pendingAutoBlock: Promise<unknown> | null;
  turnEpoch: number;
}

/** Case kinds that wait for the user in a session. */
const WAITING_KINDS = ['permission', 'question', 'danger'] as const;

const CATEGORY_PATTERN = /^\[([^\]]+)\]/;

function str(fields: HookEnvelope['fields'], key: string): string | undefined {
  const v = fields[key];
  return typeof v === 'string' ? v : undefined;
}

function isBlockedWaiting(o: ObservedTriple | null): boolean {
  return o !== null && o.state === 'blocked' && o.status === 'waiting';
}

function isBlockedIdle(o: ObservedTriple | null): boolean {
  return o !== null && o.state === 'blocked' && o.status === 'idle';
}

export function createCaseSignals(deps: CaseSignalsDeps): CaseSignals {
  const now = deps.now ?? Date.now;
  const sessions = new Map<string, SessionState>();
  /** Sessions last seen missing, so `session-gone` goes out once per disappearance. */
  const gone = new Set<string>();

  const stateOf = (sessionId: string): SessionState => {
    let s = sessions.get(sessionId);
    if (!s) {
      s = {
        observed: null,
        blockedWaitingSince: null,
        lastStop: null,
        hadPermissionDeniedInTurn: false,
        hadStopFailureInTurn: false,
        textQuestionOpenedForStopId: null,
        pendingAutoBlock: null,
        turnEpoch: 0,
      };
      sessions.set(sessionId, s);
    }
    return s;
  };

  const hasOpenWaitingCase = (sessionId: string): boolean =>
    hasOpenCase(deps.db, sessionId, WAITING_KINDS);

  const checkDerivedFromObserved = (sessionId: string, s: SessionState): void => {
    if (isBlockedWaiting(s.observed) && s.blockedWaitingSince !== null) {
      // The wait counts from when the session's last hook case left open (C4): a cached
      // blocked/waiting entry replayed after the user decided must not open a card.
      const left = lastLeftOpenAt(deps.db, sessionId, WAITING_KINDS);
      const since = Math.max(s.blockedWaitingSince, left === null ? 0 : Date.parse(left));
      const elapsed = now() - since;
      if (elapsed >= TERMINAL_ONLY_AFTER_S * 1000 && !hasOpenWaitingCase(sessionId)) {
        // Keyed by the restarted wait start: a later card in the same hold gets its own key.
        const observedAt = new Date(since).toISOString();
        void deps.cases
          .openDerived({
            sessionId,
            kind: 'permission',
            derivedId: `terminal:${observedAt}`,
            toolName: null,
            input: null,
            facts: { title: 'Waiting in the terminal', terminalOnly: true },
            counted: true,
            terminalOnly: true,
          })
          .catch(() => undefined);
      }
    }

    if (
      isBlockedIdle(s.observed) &&
      s.lastStop !== null &&
      !s.hadStopFailureInTurn &&
      !s.hadPermissionDeniedInTurn &&
      s.textQuestionOpenedForStopId !== s.lastStop.id &&
      !hasOpenWaitingCase(sessionId)
    ) {
      s.textQuestionOpenedForStopId = s.lastStop.id;
      const lastAssistantMessage = s.lastStop.lastAssistantMessage;
      s.lastStop.lastAssistantMessage = null;
      void deps.cases
        .openDerived({
          sessionId,
          kind: 'question',
          derivedId: `stop:${s.lastStop.id}`,
          toolName: null,
          input: null,
          facts: { title: 'Question', questions: null },
          counted: true,
          lastAssistantMessage,
        })
        .catch(() => undefined);
    }
  };

  const enqueuePending = (s: SessionState, sessionId: string, fn: () => unknown): void => {
    const prev = s.pendingAutoBlock ?? Promise.resolve();
    const next = prev
      .then(() => {
        if (sessions.get(sessionId) !== s) return undefined;
        return fn();
      })
      .catch(() => undefined)
      .finally(() => {
        if (s.pendingAutoBlock === next) s.pendingAutoBlock = null;
      });
    s.pendingAutoBlock = next;
  };

  return {
    onEnvelope: (envelope, memory, sessionId) => {
      const s = stateOf(sessionId);
      switch (envelope.hook) {
        case 'UserPromptSubmit': {
          const sha = str(envelope.fields, 'prompt_sha256');
          const confirmed = sha === undefined ? null : deps.cases.confirmDelivery(sessionId, sha);
          s.turnEpoch += 1;
          s.hadPermissionDeniedInTurn = false;
          s.hadStopFailureInTurn = false;
          s.lastStop = null;
          s.textQuestionOpenedForStopId = null;
          const finishTurn = (): void => {
            if (sessions.get(sessionId) !== s) return;
            if (confirmed === null) {
              deps.cases.signal({ origin: 'hook', sessionId, kind: 'next-turn' });
            } else {
              // Our own turn starts a new turn too (C7): a text question or terminal-only card
              // of the turn before is over. Hook cases keep waiting for their own signals.
              deps.cases.closeDerived(sessionId, 'question', 'next-turn');
              deps.cases.closeDerived(sessionId, 'permission', 'next-turn');
            }
          };
          if (s.pendingAutoBlock === null) finishTurn();
          else enqueuePending(s, sessionId, finishTurn);
          return;
        }
        case 'PostToolUse': {
          const toolUseId = str(envelope.fields, 'tool_use_id');
          const inputHash = str(envelope.fields, 'input_hash');
          const cwd = envelope.cwd ?? undefined;
          deps.cases.signal({
            origin: 'hook',
            sessionId,
            kind: 'tool-finished',
            ...(toolUseId === undefined ? {} : { toolUseId }),
            ...(inputHash === undefined ? {} : { inputHash }),
            ...(cwd === undefined ? {} : { cwd }),
          });
          return;
        }
        case 'PermissionDenied': {
          s.hadPermissionDeniedInTurn = true;
          const turn = s.turnEpoch;
          const reason = str(envelope.fields, 'reason');
          const category = reason ? (CATEGORY_PATTERN.exec(reason)?.[1] ?? null) : null;
          const toolName = str(envelope.fields, 'tool_name') ?? null;
          const derivedId = str(envelope.fields, 'tool_use_id') ?? `denied:${envelope.id}`;
          // A1: the checked tool call (hooks route); null when the hook gave none or it was
          // too large, and the card then has no command.
          const input = memory.tool_input?.input ?? null;
          // Both hooks are async, so their helpers race: the Stop of this turn may arrive first.
          // Its turn-stopped then found no block to join, so the block counts from the start.
          const turnStopped = s.lastStop !== null || s.hadStopFailureInTurn;
          enqueuePending(s, sessionId, () => {
            if (s.turnEpoch !== turn) return undefined;
            // The Stop came first and `blocked / idle` opened a text question for it: this
            // turn ended on the block, which its auto-block card shows, not on a question.
            if (s.lastStop !== null && s.textQuestionOpenedForStopId === s.lastStop.id) {
              deps.cases.closeDerived(sessionId, 'question', 'turn-stopped');
            }
            return deps.cases.openDerived({
              sessionId,
              kind: 'auto-block',
              derivedId,
              toolName,
              input,
              ...(envelope.cwd ? { cwd: envelope.cwd } : {}),
              facts: { title: 'Blocked by auto mode', category },
              counted: turnStopped,
            });
          });
          return;
        }
        case 'StopFailure': {
          s.hadStopFailureInTurn = true;
          const turn = s.turnEpoch;
          const emitStop = (): void => {
            if (sessions.get(sessionId) !== s || s.turnEpoch !== turn) return;
            deps.cases.signal({ origin: 'hook', sessionId, kind: 'turn-stopped' });
          };
          if (s.pendingAutoBlock === null) emitStop();
          else enqueuePending(s, sessionId, emitStop);
          return;
        }
        case 'Stop': {
          s.lastStop = {
            id: envelope.id,
            lastAssistantMessage: memory.last_assistant_message ?? null,
          };
          const turn = s.turnEpoch;
          const emitStop = (): void => {
            if (sessions.get(sessionId) !== s || s.turnEpoch !== turn) return;
            deps.cases.signal({ origin: 'hook', sessionId, kind: 'turn-stopped' });
          };
          if (s.pendingAutoBlock === null) emitStop();
          else enqueuePending(s, sessionId, emitStop);
          return;
        }
        default:
          return;
      }
    },
    onObserved: (sessionId, observed) => {
      if (observed === 'missing') {
        // The state of a gone session is dropped (S9); only its id stays, so a repeated
        // `missing` signals nothing. A first observation counts too: the session may have
        // ended while the app was down (C1).
        sessions.delete(sessionId);
        if (!gone.has(sessionId)) {
          gone.add(sessionId);
          deps.cases.signal({ origin: 'app', sessionId, kind: 'session-gone' });
        }
        return;
      }
      gone.delete(sessionId);
      const s = stateOf(sessionId);
      const prev = s.observed;
      s.observed = observed;

      if (isBlockedWaiting(prev) && !isBlockedWaiting(observed)) {
        s.blockedWaitingSince = null;
        deps.cases.signal({ origin: 'app', sessionId, kind: 'terminal-answer' });
      } else if (isBlockedWaiting(observed) && s.blockedWaitingSince === null) {
        s.blockedWaitingSince = now();
      }

      // Only a change to idle counts (C3): the tracker replays its cached entry on every
      // envelope, so an idle seen before a danger case opened must not park it. A Stop parks
      // the case itself (turn-stopped), so no Stop check is needed here.
      const becameIdle = prev !== null && prev.status !== 'idle' && observed.status === 'idle';
      if (becameIdle && observed.state !== 'blocked') {
        if (hasOpenCase(deps.db, sessionId, ['danger'])) {
          deps.cases.signal({ origin: 'app', sessionId, kind: 'idle-without-stop' });
        }
      }

      checkDerivedFromObserved(sessionId, s);
    },
    tick: () => {
      for (const [sessionId, s] of sessions) {
        checkDerivedFromObserved(sessionId, s);
      }
    },
  };
}
