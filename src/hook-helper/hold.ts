// Open a case and wait for its signed answer (spec 1.3, 2.2, 5.1).
//
// Deadline = helper start + HOLD_DEADLINE_S; each poll asks min(POLL_S, remaining) seconds and
// allows the wait plus 5 s. Before a case is open, an unreachable app ends the hold at once
// ("app down": the caller parks). After that, a network error, a 404, a 5xx, a failed hello or
// an answer that does not verify never ends the hold: sleep 1 s, hello again, re-send the same
// open request (same asker nonce, same case key) and keep polling to the deadline. Only a
// verified signed answer, "closed" or a refusal (409, 4xx) ends it early.
import type { AnswerPollResponse, OpenCaseRequest, OpenCaseResponse } from '../shared/api-types';
import type { AnswerBody } from '../shared/signed-types';
import { POLL_S } from '../main/timings';
import { checkAnswer, connect, sendHook, type Connection, type Endpoint } from './connection';
import { child, parseObject } from './input';
import type { HelperIo } from './io';

export const CASES_PATH = '/v1/cases';
/** One open request or hello; longer means the app is too busy to count as there. */
export const REQUEST_TIMEOUT_MS = 5_000;
/** A poll may take its wait plus this long. */
export const POLL_GRACE_MS = 5_000;
export const RETRY_SLEEP_MS = 1_000;

export type HoldResult =
  | { kind: 'answer'; body: AnswerBody }
  | { kind: 'closed' }
  | { kind: 'unreachable' }
  | { kind: 'deadline' }
  | { kind: 'refused'; status: number };

export type LookupResult =
  | { kind: 'answer'; body: AnswerBody }
  | { kind: 'none' }
  | { kind: 'unreachable' }
  | { kind: 'failed'; why: string };

type Parsed<T> = T | null;

function parseOpenResponse(text: string): Parsed<OpenCaseResponse> {
  const value = parseObject(text);
  const status = child(value, 'status');
  const caseId = child(value, 'caseId');
  if (status === 'none') return { status: 'none' };
  if (typeof caseId !== 'string' || caseId === '') return null;
  if (status === 'open') {
    return { status: 'open', caseId, state: 'open', joined: child(value, 'joined') === true };
  }
  if (status === 'answered') {
    return { status: 'answered', caseId, signed: child(value, 'signed') as never };
  }
  return null;
}

function parsePollResponse(text: string): Parsed<AnswerPollResponse> {
  const value = parseObject(text);
  const status = child(value, 'status');
  if (status === 'pending') return { status: 'pending' };
  if (status === 'closed') return { status: 'closed' };
  if (status === 'answered') return { status: 'answered', signed: child(value, 'signed') as never };
  return null;
}

/** The answer body when the signature and every bound field verify, else null. */
export function verifiedBody(
  io: HelperIo,
  endpoint: Endpoint,
  request: OpenCaseRequest,
  caseId: string,
  signed: unknown,
): AnswerBody | null {
  const result = checkAnswer(io, endpoint.paths, signed, {
    caseId,
    askerNonce: request.askerNonce,
    sessionId: request.sessionId,
    inputHash: request.inputHash,
    cwd: request.cwd,
    now: io.now(),
  });
  return result.ok ? result.body : null;
}

function isRetryable(status: number): boolean {
  return status === 401 || status === 404 || status >= 500;
}

/** Waits up to `ms`, but never past the deadline. */
async function pause(io: HelperIo, deadlineMs: number, ms: number): Promise<void> {
  const left = deadlineMs - io.now().getTime();
  await io.sleep(Math.max(0, Math.min(ms, left)));
}

export async function holdCase(
  io: HelperIo,
  endpoint: Endpoint,
  request: OpenCaseRequest,
  deadlineMs: number,
): Promise<HoldResult> {
  const body = JSON.stringify(request);
  let connection: Connection | null = await connect(io, endpoint, REQUEST_TIMEOUT_MS);
  if (connection === null) return { kind: 'unreachable' };
  /** True once the app answered the open request at all (503 included). */
  let reached = false;
  let caseId: string | null = null;

  for (;;) {
    const remaining = deadlineMs - io.now().getTime();
    if (remaining <= 0) return { kind: 'deadline' };
    let failed = false;

    if (connection === null) {
      connection = await connect(io, endpoint, Math.min(REQUEST_TIMEOUT_MS, remaining));
      failed = connection === null;
    } else if (caseId === null) {
      try {
        const timeout = Math.min(REQUEST_TIMEOUT_MS, remaining);
        const response = await sendHook(io, connection, 'POST', CASES_PATH, body, timeout);
        reached = true;
        if (response.status === 200) {
          const open = parseOpenResponse(response.body);
          if (open?.status === 'open') caseId = open.caseId;
          else if (open?.status === 'answered') {
            const verified = verifiedBody(io, endpoint, request, open.caseId, open.signed);
            if (verified !== null) return { kind: 'answer', body: verified };
            failed = true;
          } else failed = true;
        } else if (isRetryable(response.status)) failed = true;
        else return { kind: 'refused', status: response.status };
      } catch {
        if (!reached) return { kind: 'unreachable' };
        failed = true;
      }
    } else {
      const waitSeconds = Math.min(POLL_S, Math.floor(remaining / 1000));
      if (waitSeconds < 1) {
        await pause(io, deadlineMs, remaining);
        continue;
      }
      const path =
        `${CASES_PATH}/${encodeURIComponent(caseId)}/answer` +
        `?nonce=${encodeURIComponent(request.askerNonce)}&waitSeconds=${String(waitSeconds)}`;
      try {
        const timeout = waitSeconds * 1000 + POLL_GRACE_MS;
        const pollStart = io.now().getTime();
        const response = await sendHook(io, connection, 'GET', path, null, timeout);
        if (response.status === 200) {
          const poll = parsePollResponse(response.body);
          if (poll?.status === 'closed') return { kind: 'closed' };
          if (poll?.status === 'pending') {
            // An app that answers "pending" at once must not make the helper spin.
            const spent = io.now().getTime() - pollStart;
            if (spent < RETRY_SLEEP_MS) await pause(io, deadlineMs, RETRY_SLEEP_MS - spent);
          }
          if (poll?.status === 'answered') {
            const verified = verifiedBody(io, endpoint, request, caseId, poll.signed);
            if (verified !== null) return { kind: 'answer', body: verified };
            failed = true;
          } else if (poll === null) failed = true;
        } else if (isRetryable(response.status)) failed = true;
        else return { kind: 'refused', status: response.status };
      } catch {
        failed = true;
      }
    }

    if (failed) {
      // Hello again and re-send the open request: the app may have restarted with a new key.
      await pause(io, deadlineMs, RETRY_SLEEP_MS);
      connection = null;
      caseId = null;
    }
  }
}

/**
 * One `lookupOnly` request (check order steps 2 and 3) within `budgetMs` overall, each request
 * at most `requestTimeoutMs`. Never opens a case and never polls.
 */
export async function lookupCase(
  io: HelperIo,
  endpoint: Endpoint,
  request: OpenCaseRequest,
  budgetMs: number,
  requestTimeoutMs: number,
): Promise<LookupResult> {
  const endMs = io.now().getTime() + budgetMs;
  const left = (): number => Math.min(requestTimeoutMs, Math.max(0, endMs - io.now().getTime()));
  const connection = await connect(io, endpoint, left());
  if (connection === null) return { kind: 'unreachable' };
  const timeout = left();
  if (timeout <= 0) return { kind: 'failed', why: 'out of time' };
  try {
    const body = JSON.stringify(request);
    const response = await sendHook(io, connection, 'POST', CASES_PATH, body, timeout);
    if (response.status !== 200)
      return { kind: 'failed', why: `status ${String(response.status)}` };
    const open = parseOpenResponse(response.body);
    if (open?.status === 'none') return { kind: 'none' };
    if (open?.status !== 'answered') return { kind: 'failed', why: 'unexpected answer' };
    const verified = verifiedBody(io, endpoint, request, open.caseId, open.signed);
    return verified === null
      ? { kind: 'failed', why: 'answer did not verify' }
      : { kind: 'answer', body: verified };
  } catch {
    return { kind: 'failed', why: 'request failed' };
  }
}
