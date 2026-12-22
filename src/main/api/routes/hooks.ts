// POST /v1/hooks/events: envelopes from the hook helper (spec section 5). A new envelope is
// appended to the log and handed to the envelope listener (the state tracker, Task 11); a known
// id answers 200 and changes nothing, so a helper that retries or also spooled is harmless.
// The caller's hook token names its session (spec 1.2): the envelope is stored under that
// session, and an envelope that matches another session is refused with 403 and an audit event.
import type { HookReceivedPayload } from '../../../shared/events';
import { hashToolInput, sha256Hex } from '../../../shared/hash';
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
import type { PausedCounter } from '../../sessions/paused-counter';
import { autoBlockCategory } from '../../sessions/paused-counter';
import type { StallTracker } from '../../sessions/stall-tracker';
import { getSession } from '../../store/projections';
import { HEARTBEAT_LOG_EVERY_S } from '../../timings';
import type { AuditSink } from '../audit';
import { HttpError, type RouteTable } from '../router';

const ROUTE = 'POST /v1/hooks/events';

/**
 * Sees every new envelope. `memory` holds the memory-only fields read from the raw body (the
 * assistant message, a checked `tool_input`); they never reach the log or the spool.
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
  /** Silence tracking (Task 6): sees every hook envelope, including sampled-out heartbeats. */
  stall?: Pick<StallTracker, 'onEnvelope'>;
  /** Auto-block and tool-finished counting (Task 6). */
  paused?: Pick<PausedCounter, 'onAutoBlock' | 'onToolFinished'>;
}): RouteTable {
  const now = deps.now ?? Date.now;
  /** When the last `MessageDisplay` of a session was logged (sampling, O). */
  const lastHeartbeatLoggedAt = new Map<string, number>();

  /** Runs a feed; a failing one logs its name and never fails the request. */
  function feed(name: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      deps.log?.(`${name} failed: ${error instanceof Error ? error.message : 'error'}`);
    }
  }
  /**
   * A1: `tool_input` is kept only when it hashes to the envelope's `input_hash` under the
   * envelope's `tool_name` (M2 spec 1.2); anything else is dropped with an audit event, so a
   * card never shows a command other than the one the hook reported. On a hook other than
   * `PermissionDenied` the field is dropped without an audit (the helper never sends it there).
   */
  function checkedMemory(
    memory: MemoryOnlyFields,
    envelope: HookEnvelope,
    sessionId: string,
  ): MemoryOnlyFields {
    const toolInput = memory.tool_input;
    if (toolInput === undefined) return memory;
    // The field belongs to PermissionDenied only; the helper never sends it on another hook.
    if (envelope.hook !== 'PermissionDenied') return withoutToolInput(memory);
    let hash: string | null = null;
    try {
      hash = hashToolInput(toolInput.tool, toolInput.input);
    } catch {
      // A shell call without a command text has no hash: it cannot match.
    }
    if (
      hash !== null &&
      hash === envelope.fields['input_hash'] &&
      toolInput.tool === envelope.fields['tool_name']
    ) {
      return memory;
    }
    deps.audit({ route: ROUTE, presented: 'hook', sessionId, reason: 'tool_input hash mismatch' });
    return withoutToolInput(memory);
  }

  function withoutToolInput(memory: MemoryOnlyFields): MemoryOnlyFields {
    const kept: MemoryOnlyFields = { ...memory };
    delete kept.tool_input;
    return kept;
  }

  function feedPaused(envelope: HookEnvelope, sessionId: string): void {
    if (envelope.hook === 'PermissionDenied') {
      // The category of the classifier block; a denial without one counts nothing.
      feed('Pause counter', () =>
        deps.paused?.onAutoBlock(sessionId, autoBlockCategory(envelope.fields['reason'])),
      );
    } else if (envelope.hook === 'PostToolUse') {
      feed('Pause counter', () => deps.paused?.onToolFinished(sessionId));
    }
  }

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
      const memory = checkedMemory(memoryOnlyFields(req.body), envelope, sessionId);
      // The status line is not a hook event: it never resets stall silence or counts denials.
      const isHook = envelope.mode === 'hook';
      if (isHook && envelope.hook === 'MessageDisplay') {
        // The heartbeat: the tracker sees every one, the log keeps one per session per
        // HEARTBEAT_LOG_EVERY_S. A sampled-out one still answers 202 so the helper never spools it.
        const last = lastHeartbeatLoggedAt.get(sessionId);
        if (last !== undefined && now() - last < HEARTBEAT_LOG_EVERY_S * 1000) {
          feed('Stall tracker', () => deps.stall?.onEnvelope(sessionId, envelope));
          return Promise.resolve({ status: 202 });
        }
      }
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
        if (isHook && envelope.hook === 'MessageDisplay') {
          lastHeartbeatLoggedAt.set(sessionId, now());
        }
        // The session is over: its sample timer is not needed any more.
        if (isHook && envelope.hook === 'SessionEnd') lastHeartbeatLoggedAt.delete(sessionId);
        if (isHook) {
          feed('Stall tracker', () => deps.stall?.onEnvelope(sessionId, envelope));
          feedPaused(envelope, sessionId);
        }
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
