// POST /v1/hooks/events: envelopes from the hook helper (spec section 5). A new envelope is
// appended to the log and handed to the envelope listener (the state tracker, Task 11); a known
// id answers 200 and changes nothing, so a helper that retries or also spooled is harmless.
// The caller's hook token names its session (spec 1.2): the envelope is stored under that
// session, and an envelope that matches another session is refused with 403 and an audit event.
import type { HookReceivedPayload } from '../../../shared/events';
import { sha256Hex } from '../../../shared/hash';
import {
  isClaudeSessionId,
  isClearEnvelope,
  isTooFarAhead,
  memoryOnlyFields,
  parseEnvelope,
  type HookEnvelope,
  type MemoryOnlyFields,
} from '../../../shared/hook-envelope';
import { envelopeToEvent, matchSessionRow } from '../../hooks/envelope-event';
import type { Store } from '../../store/event-log';
import { getSession } from '../../store/projections';
import type { AuditSink } from '../audit';
import { HttpError, type RouteTable } from '../router';

const ROUTE = 'POST /v1/hooks/events';

/**
 * Sees every new envelope. `memory` holds the memory-only fields read from the raw body (the
 * assistant message); they never reach the log or the spool.
 */
export type EnvelopeListener = (
  envelope: HookEnvelope,
  memory: MemoryOnlyFields,
  /** The session of the hook token that posted it (spec 1.2); never re-match it yourself. */
  sessionId: string,
) => void;

let listener: EnvelopeListener | null = null;

/** Sets the function that sees every new envelope; null removes it. */
export function setEnvelopeListener(fn: EnvelopeListener | null): void {
  listener = fn;
}

export function createHookRoutes(deps: {
  store: Store;
  /** The app's one audit writer (createAuditWriter), the same the server uses. */
  audit: AuditSink;
  log?: (message: string) => void;
  now?: () => number;
  signals?: {
    onEnvelope(envelope: HookEnvelope, memory: MemoryOnlyFields, sessionId: string): void;
  };
}): RouteTable {
  const now = deps.now ?? Date.now;
  return {
    [ROUTE]: (req) => {
      // The route is `hook` only, so the server has set the token's session.
      const sessionId = req.caller.sessionId;
      if (sessionId === null) throw new HttpError(403, 'A hook token is needed');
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
      const matched = matchSessionRow(deps.store.db, envelope);
      if (matched !== null && matched.id !== sessionId) {
        deps.audit({
          route: ROUTE,
          presented: 'hook',
          sessionId,
          reason: 'envelope of another session',
        });
        throw new HttpError(403, 'The envelope belongs to another session');
      }
      // The token's session wins over the match (which is that session or none).
      const own = getSession(deps.store.db, sessionId);
      const memory = memoryOnlyFields(req.body);
      let event = envelopeToEvent(deps.store.db, envelope);
      if (memory.last_assistant_message !== undefined && event.type === 'hook.received') {
        const msg = memory.last_assistant_message;
        const payload = event.payload as HookReceivedPayload;
        const data =
          typeof payload.data === 'object' && payload.data !== null
            ? (payload.data as Record<string, unknown>)
            : {};
        event = {
          ...event,
          payload: {
            ...payload,
            data: {
              ...data,
              assistantMessageSha256: sha256Hex(msg),
              assistantMessageLength: msg.length,
            },
          },
        };
      }
      const { duplicate } = deps.store.append(
        own ? { ...event, sessionId: own.id, projectId: own.projectId } : event,
      );
      if (!duplicate) {
        try {
          deps.signals?.onEnvelope(envelope, memory, sessionId);
        } catch (error) {
          deps.log?.(`Signal listener failed: ${error instanceof Error ? error.message : 'error'}`);
        }
        try {
          listener?.(envelope, memory, sessionId);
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
