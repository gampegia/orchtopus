// What a card can do, as calls to the local API. Pure of React: `CaseCard` receives a
// `CaseActions` and a test passes a fake client.
import type { Decision } from '../../shared/cases';
import { ApiRequestError, type ApiClient } from '../api/client';

export type ActionResult = { ok: true } | { ok: false; message: string };

export interface CaseActions {
  /** `holdMs` is the time the button was held: set for a dangerous command, else omitted. */
  decide(caseId: string, decision: Decision, holdMs?: number): Promise<ActionResult>;
  /** Sends a decision again whose delivery was dropped by a restart (spec 1.5). */
  sendAgain(caseId: string, holdMs?: number): Promise<ActionResult>;
  openTerminal(sessionId: string): void;
  stopSession(sessionId: string): Promise<ActionResult>;
}

export const ALREADY_ANSWERED = 'Already answered in the terminal';

function failure(error: unknown): ActionResult {
  if (error instanceof ApiRequestError) {
    return { ok: false, message: error.status === 409 ? ALREADY_ANSWERED : error.message };
  }
  return { ok: false, message: error instanceof Error ? error.message : 'The request failed' };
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
  // One request per route at a time: a second call while one is pending gets the same answer.
  const pending = new Map<string, Promise<ActionResult>>();

  const send = (path: string, body: unknown): Promise<ActionResult> => {
    const running = pending.get(path);
    if (running !== undefined) return running;
    const request = api
      .post<unknown>(path, body)
      .then((): ActionResult => ({ ok: true }))
      .catch((error: unknown) => failure(error))
      .finally(() => {
        pending.delete(path);
      });
    pending.set(path, request);
    return request;
  };

  const caseRoute = (caseId: string, route: string): string =>
    `/v1/cases/${encodeURIComponent(caseId)}/${route}`;

  return {
    decide: (caseId, decision, holdMs) =>
      send(caseRoute(caseId, 'decision'), {
        decision: normalise(decision),
        holdMs: holdMs ?? null,
      }),
    sendAgain: (caseId, holdMs) => send(caseRoute(caseId, 'redeliver'), { holdMs: holdMs ?? null }),
    openTerminal: (sessionId) => {
      hooks.openTerminal(sessionId);
    },
    stopSession: (sessionId) => send(`/v1/sessions/${encodeURIComponent(sessionId)}/stop`, {}),
  };
}
