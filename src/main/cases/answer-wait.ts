// Long polls waiting for a change of one case (spec 2.2): a poll waits until the case changes,
// its time is up or the client goes away.

export interface AnswerWait {
  /** Resolves on the next change of the case, after `ms`, or when `abort` fires. */
  wait(caseId: string, ms: number, abort: AbortSignal): Promise<void>;
  /** Wakes every poll waiting on the case. */
  wake(caseId: string): void;
}

export function createAnswerWait(): AnswerWait {
  const waiters = new Map<string, Set<() => void>>();
  return {
    wait: (caseId, ms, abort) =>
      new Promise((resolve) => {
        let set = waiters.get(caseId);
        if (!set) {
          set = new Set();
          waiters.set(caseId, set);
        }
        const own = set;
        const done = (): void => {
          clearTimeout(timer);
          abort.removeEventListener('abort', done);
          own.delete(done);
          if (own.size === 0 && waiters.get(caseId) === own) waiters.delete(caseId);
          resolve();
        };
        const timer = setTimeout(done, ms);
        abort.addEventListener('abort', done, { once: true });
        own.add(done);
      }),
    wake: (caseId) => {
      for (const wake of waiters.get(caseId) ?? []) wake();
    },
  };
}
