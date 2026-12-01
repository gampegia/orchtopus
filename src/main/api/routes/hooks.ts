// POST /v1/hooks/events: envelopes from the hook helper (spec section 5). A new envelope is
// appended to the log and handed to the envelope listener (the state tracker, Task 11); a known
// id answers 200 and changes nothing, so a helper that retries or also spooled is harmless.
import {
  isClaudeSessionId,
  isClearEnvelope,
  isTooFarAhead,
  memoryOnlyFields,
  parseEnvelope,
  type HookEnvelope,
  type MemoryOnlyFields,
} from '../../../shared/hook-envelope';
import { envelopeToEvent } from '../../hooks/envelope-event';
import type { Store } from '../../store/event-log';
import { HttpError, type RouteTable } from '../router';

/**
 * Sees every new envelope. `memory` holds the memory-only fields read from the raw body (the
 * assistant message); they never reach the log or the spool.
 */
export type EnvelopeListener = (envelope: HookEnvelope, memory: MemoryOnlyFields) => void;

let listener: EnvelopeListener | null = null;

/** Sets the function that sees every new envelope; null removes it. */
export function setEnvelopeListener(fn: EnvelopeListener | null): void {
  listener = fn;
}

export function createHookRoutes(deps: {
  store: Store;
  log?: (message: string) => void;
  now?: () => number;
}): RouteTable {
  const now = deps.now ?? Date.now;
  return {
    'POST /v1/hooks/events': (req) => {
      const envelope = parseEnvelope(req.body);
      if (envelope === null) throw new HttpError(422, 'Not a valid hook envelope');
      if (isTooFarAhead(envelope, now())) {
        throw new HttpError(422, 'The envelope time is in the future');
      }
      if (isClearEnvelope(envelope) && !isClaudeSessionId(envelope.sessionId ?? '')) {
        // Visible when a CLI update changes the id format; the id itself stays out of the log.
        deps.log?.(
          `A /clear envelope has a session id that is not a UUID (${String(envelope.sessionId?.length ?? 0)} characters); the id is kept.`,
        );
      }
      const { duplicate } = deps.store.append(envelopeToEvent(deps.store.db, envelope));
      if (!duplicate) {
        try {
          listener?.(envelope, memoryOnlyFields(req.body));
        } catch (error) {
          // The event is stored; a failing listener must not make the helper spool it again.
          deps.log?.(
            `Envelope listener failed: ${error instanceof Error ? error.message : 'error'}`,
          );
        }
      }
      return Promise.resolve({ status: duplicate ? 200 : 202 });
    },
  };
}
