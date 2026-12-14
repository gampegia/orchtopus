// The case service (spec section 1, 2.2): every thing that needs the user is one case. Cases are
// a projection of the event log; this service checks each change against the one transition
// table, logs it, then tells the asker. The full command text and tool input of a case live
// only in app memory (case-memory.ts, spec 3.5); events carry SHA-256 and redacted text.
//
// This file composes the service from its modules: case-core (shared state, settle, delivery
// marks, park and close), case-open, case-decide, case-lifecycle (signals, sweep, restart) and
// case-derived (derived cases, inbox).
import { createCaseCore } from './case-core';
import { createCaseDecide } from './case-decide';
import { createCaseDerived } from './case-derived';
import { createCaseLifecycle } from './case-lifecycle';
import { createCaseOpen } from './case-open';
import type { CaseService, CaseServiceDeps } from './types';

export {
  CHECK_FAILED_AUDIT,
  CHECK_FAILED_JOINED_AUDIT,
  CHECK_FAILED_MESSAGE,
  CHECK_FAILED_NO_CASE_AUDIT,
  CHECK_FAILED_RETRY_AUDIT,
  CLASSIFY_TIMEOUT_MS,
  HOLD_MESSAGE,
  RAN_WITHOUT_HOLD_TEXT,
  RULE_UNVERIFIED,
  withClassifyTimeout,
} from './case-service-helpers';

export function createCaseService(deps: CaseServiceDeps): CaseService {
  const core = createCaseCore(deps);
  const opening = createCaseOpen(core);
  // The lifecycle first: a decision asks its deadline and rejoin queries (M3 wave 1, A7).
  const lifecycle = createCaseLifecycle(core);
  const deciding = createCaseDecide(core, lifecycle.queries);
  const derived = createCaseDerived(core);
  return {
    open: opening.open,
    poll: deciding.poll,
    decide: deciding.decide,
    sendAgain: deciding.sendAgain,
    signal: lifecycle.signal,
    confirmDelivery: deciding.confirmDelivery,
    openDerived: derived.openDerived,
    closeDerived: derived.closeDerived,
    importParked: opening.importParked,
    reopenAfterRestart: lifecycle.reopenAfterRestart,
    onSessionResumed: lifecycle.onSessionResumed,
    sweep: lifecycle.sweep,
    count: core.count,
    inbox: derived.inbox,
    get: core.get,
    onChange: (fn) => {
      core.listeners.add(fn);
      return () => {
        core.listeners.delete(fn);
      };
    },
    closeForRemoval: core.closeForRemoval,
    closeOrphans: core.closeOrphans,
    sessionCases: core.sessionCases,
    startHold: core.startHold,
    cancelHold: core.cancelHold,
    claimHold: core.claimHold,
    callOf: core.callOf,
  };
}
