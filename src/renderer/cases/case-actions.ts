// What a card can do, as calls to the local API. Pure of React: `CaseCard` receives a
// `CaseActions` and a test passes a fake client.
import { isWaitEndedError } from '../../shared/api-types';
import type { Decision } from '../../shared/cases';
import { ApiRequestError, type ApiClient } from '../api/client';

export type ActionResult =
  | { ok: true }
  | {
      ok: false;
      message: string;
      /** True when the asker's wait was over (A7): only the terminal can answer now. */
      waitEnded: boolean;
    };

export interface CaseActions {
  /** `holdMs` is the time the button was held: set for a dangerous command, else omitted. */
  decide(caseId: string, decision: Decision, holdMs?: number): Promise<ActionResult>;
  /** Sends a decision again whose delivery was dropped by a restart (spec 1.5). */
  sendAgain(caseId: string, holdMs?: number): Promise<ActionResult>;
  openTerminal(sessionId: string): void;
  stopSession(sessionId: string): Promise<ActionResult>;
}

export const ALREADY_ANSWERED = 'Already answered in the terminal';
export const STILL_SENDING = 'Still sending the last answer';

/**
 * `caseRoute`: a 409 on a decision or a redelivery means the terminal was first (spec 4.2),
 * unless its body says the wait ended (A7): that one keeps the server's text. Any other route
 * keeps the server's own message (a stop answers 409 for a session still starting).
 */
function failure(error: unknown, caseRoute: boolean): ActionResult {
  if (error instanceof ApiRequestError) {
    const conflict = caseRoute && error.status === 409;
    const waitEnded = conflict && isWaitEndedError(error.body);
    return {
      ok: false,
      message: conflict && !waitEnded ? ALREADY_ANSWERED : error.message,
      waitEnded,
    };
  }
  return {
    ok: false,
    message: error instanceof Error ? error.message : 'The request failed',
    waitEnded: false,
  };
}

/** A deny note is trimmed; an empty one becomes null. */
function normalise(decision: Decision): Decision {
  if (decision.kind !== 'deny') return decision;
  const note = decision.note?.trim() ?? '';
  return { ...decision, note: note === '' ? null : note };
}

export function createCaseActions(
  api: Pick<ApiClient, 'post'>,
  hooks: { openTerminal(sessionId: string): void },
): CaseActions {
  // One request per route at a time. The same request again gets the pending answer; a
  // different one is refused, so a "Deny" is never reported as sent while an "Allow" is in flight.
  const pending = new Map<string, { body: string; request: Promise<ActionResult> }>();

  const send = (path: string, body: unknown, isCaseRoute: boolean): Promise<ActionResult> => {
    const text = JSON.stringify(body);
    const running = pending.get(path);
    if (running !== undefined) {
      return running.body === text
        ? running.request
        : Promise.resolve({ ok: false, message: STILL_SENDING, waitEnded: false });
    }
    const request = api
      .post<unknown>(path, body)
      .then((): ActionResult => ({ ok: true }))
      .catch((error: unknown) => failure(error, isCaseRoute))
      .finally(() => {
        pending.delete(path);
      });
    pending.set(path, { body: text, request });
    return request;
  };

  const caseRoute = (caseId: string, route: string): string =>
    `/v1/cases/${encodeURIComponent(caseId)}/${route}`;

  return {
    decide: (caseId, decision, holdMs) =>
      send(
        caseRoute(caseId, 'decision'),
        { decision: normalise(decision), holdMs: holdMs ?? null },
        true,
      ),
    sendAgain: (caseId, holdMs) =>
      send(caseRoute(caseId, 'redeliver'), { holdMs: holdMs ?? null }, true),
    openTerminal: (sessionId) => {
      hooks.openTerminal(sessionId);
    },
    stopSession: (sessionId) =>
      send(`/v1/sessions/${encodeURIComponent(sessionId)}/stop`, {}, false),
  };
}
