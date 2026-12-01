// `audit.refused` events (spec 1.2): a known token used on a route it may not call, or a hook
// envelope for another session. Coalesced, so a client that retries in a loop cannot fill the log.
import { randomUUID } from 'node:crypto';
import type { AuditEntry } from '../../shared/events';
import type { Store } from '../store/event-log';

export type AuditSink = (entry: AuditEntry) => void;

/** How long the same route, presenter and reason are written only once. */
export const AUDIT_COALESCE_MS = 60_000;

/** Passes one entry per route, presenter and reason per AUDIT_COALESCE_MS on to `sink`. */
export function coalesceAudit(sink: AuditSink, now: () => number = Date.now): AuditSink {
  const last = new Map<string, number>();
  return (entry) => {
    const key = JSON.stringify([entry.route, entry.presented, entry.reason]);
    const time = now();
    const previous = last.get(key);
    if (previous !== undefined && time - previous < AUDIT_COALESCE_MS) return;
    last.set(key, time);
    sink(entry);
  };
}

/** Appends every entry as an `audit.refused` event. */
export function appendAudit(store: Store, clock: () => string): AuditSink {
  return (entry) => {
    store.append({ id: randomUUID(), type: 'audit.refused', at: clock(), payload: entry });
  };
}
