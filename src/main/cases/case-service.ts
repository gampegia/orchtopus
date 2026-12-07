// The case service (spec section 1, 2.2): every thing that needs the user is one case. Cases are
// a projection of the event log; this service checks each change against the one transition
// table, logs it, then tells the asker. The full command text and tool input of a case live
// only in app memory (case-memory.ts, spec 3.5); events carry SHA-256 and redacted text.
//
// Task 5a builds open, join, the check order, releases, import of parked records, views and the
// minimum of decide and poll. Task 5b adds the decisions, close signals, restart rules and the
// PTY delivery. Task 5c (derived cases, rule store, inbox) completes the methods that still
// throw "not implemented".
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
  const deciding = createCaseDecide(core);
  const lifecycle = createCaseLifecycle(core);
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
  };
}
