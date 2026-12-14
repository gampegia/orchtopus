// `audit.refused` events (spec 1.2): a known token used on a route it may not call, or a hook
// envelope for another session. One writer per app (`createAuditWriter`), shared by the server
// and the hooks route: it coalesces, so a client that retries in a loop cannot fill the log, and
// it never throws, so a failed write never turns a refusal into a 500.
import { randomUUID } from 'node:crypto';
import type { AuditEntry } from '../../shared/events';
import type { Store } from '../store/event-log';

export type AuditSink = (entry: AuditEntry) => void;

/** How long the same route, presenter, session and reason are written only once. */
export const AUDIT_COALESCE_MS = 60_000;

/**
 * Passes one entry per route, presenter, session and reason per AUDIT_COALESCE_MS on to `sink`.
 * A sink that throws is caught and logged (the message only); its key is not marked, so the
 * next call tries again.
 */
export function coalesceAudit(
  sink: AuditSink,
  options: { now?: () => number; log?: (message: string) => void } = {},
): AuditSink {
  const now = options.now ?? Date.now;
  const last = new Map<string, number>();
  return (entry) => {
    const key = JSON.stringify([entry.route, entry.presented, entry.sessionId, entry.reason]);
    const time = now();
    const previous = last.get(key);
    if (previous !== undefined && time - previous < AUDIT_COALESCE_MS) return;
    try {
      sink(entry);
    } catch (error) {
      options.log?.(`Audit write failed: ${error instanceof Error ? error.message : 'error'}`);
      return;
    }
    last.set(key, time);
  };
}

/** Appends every entry as an `audit.refused` event. */
export function appendAudit(store: Store, clock: () => string): AuditSink {
  return (entry) => {
    store.append({ id: randomUUID(), type: 'audit.refused', at: clock(), payload: entry });
  };
}

/** The app's one audit writer: coalesced `audit.refused` events that never throw. */
export function createAuditWriter(deps: {
  store: Store;
  clock: () => string;
  now?: () => number;
  log?: (message: string) => void;
}): AuditSink {
  return coalesceAudit(appendAudit(deps.store, deps.clock), {
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  });
}
