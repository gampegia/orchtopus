// Open a case and wait for its signed answer (spec 1.3, 2.2, 5.1).
//
// Deadline = helper start + HOLD_DEADLINE_S; each poll asks min(POLL_S, remaining) seconds and
// allows the wait plus 5 s, never past the deadline plus 5 s. Every open request and every poll
// comes after a fresh hello (the app may have restarted with a new key or port).
//
// Before a case is open, an unreachable app (failed hello, network error) or a 401 ends the hold
// at once ("app down": the caller parks). After that, a network error, a 401, a 404, a 5xx, a
// failed hello or an answer that does not verify never ends the hold: sleep 1 s, hello again,
// re-send the same open request (same asker nonce, same case key) and keep polling to the
// deadline. Only a verified signed answer, "closed" or a refusal (409, other 4xx) ends it early.
import type { AnswerPollResponse, OpenCaseRequest, OpenCaseResponse } from '../shared/api-types';
import type { AnswerBody } from '../shared/signed-types';
import { POLL_S } from '../main/timings';
import { checkAnswer, connect, sendHook, type Connection, type Endpoint } from './connection';
import { child, parseObject } from './input';
import { isRefusal, type HelperIo } from './io';
import type { HttpResponse } from './transport';

export const CASES_PATH = '/v1/cases';
/** One open request or hello; longer means the app is too busy to count as there (plan Task 10). */
export const REQUEST_TIMEOUT_MS = 5_000;
/** A poll may take its wait plus this long: "HTTP timeout = wait + 5 s" (plan Task 10). */
export const POLL_GRACE_MS = 5_000;
/** The pause before hello and re-send after a failure: "sleep(1000)" (plan Task 10). */
export const RETRY_SLEEP_MS = 1_000;
/** A verified hello younger than this covers the next request too (lead ruling, round 2). */
export const HELLO_REUSE_MS = 1_000;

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
  | { kind: 'failed'; why: string; refused?: boolean };

function parseOpenResponse(text: string): OpenCaseResponse | null {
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

function parsePollResponse(text: string): AnswerPollResponse | null {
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

/** What one step of the hold loop found. `next` means "go on", `retry` "sleep, hello, re-send". */
type Step = HoldResult | { kind: 'next' } | { kind: 'retry' };

export async function holdCase(
  io: HelperIo,
  endpoint: Endpoint,
  request: OpenCaseRequest,
  deadlineMs: number,
): Promise<HoldResult> {
  const body = JSON.stringify(request);
  const state: {
    /** True once the app answered the open request at all (503 included). */
    reached: boolean;
    /** True once a case was open; from then on a 401 is retried (a rewritten token file). */
    opened: boolean;
    caseId: string | null;
  } = { reached: false, opened: false, caseId: null };

  const remainingMs = (): number => deadlineMs - io.now().getTime();

  async function openStep(timeoutMs: number, connection: Connection): Promise<Step> {
    let response: HttpResponse;
    try {
      response = await sendHook(io, connection, 'POST', CASES_PATH, body, timeoutMs);
    } catch {
      return state.reached ? { kind: 'retry' } : { kind: 'unreachable' };
    }
    state.reached = true;
    // A token the app does not take before any case is open: not usable for this session.
    if (response.status === 401 && !state.opened) return { kind: 'unreachable' };
    if (response.status !== 200) {
      return isRetryable(response.status)
        ? { kind: 'retry' }
        : { kind: 'refused', status: response.status };
    }
    const open = parseOpenResponse(response.body);
    if (open?.status === 'open') {
      state.caseId = open.caseId;
      state.opened = true;
      return { kind: 'next' };
    }
    if (open?.status === 'answered') {
      const verified = verifiedBody(io, endpoint, request, open.caseId, open.signed);
      return verified === null ? { kind: 'retry' } : { kind: 'answer', body: verified };
    }
    return { kind: 'retry' };
  }

  async function pollStep(id: string, connection: Connection): Promise<Step> {
    const remaining = remainingMs();
    const waitSeconds = Math.min(POLL_S, Math.floor(remaining / 1000));
    if (waitSeconds < 1) {
      await pause(io, deadlineMs, remaining);
      return { kind: 'next' };
    }
    const path =
      `${CASES_PATH}/${encodeURIComponent(id)}/answer` +
      `?nonce=${encodeURIComponent(request.askerNonce)}&waitSeconds=${String(waitSeconds)}`;
    // Never past the deadline plus the grace.
    const timeout = Math.min(waitSeconds * 1000, remaining) + POLL_GRACE_MS;
    const pollStart = io.now().getTime();
    let response: HttpResponse;
    try {
      response = await sendHook(io, connection, 'GET', path, null, timeout);
    } catch {
      return { kind: 'retry' };
    }
    if (response.status !== 200) {
      return isRetryable(response.status)
        ? { kind: 'retry' }
        : { kind: 'refused', status: response.status };
    }
    const poll = parsePollResponse(response.body);
    if (poll === null) return { kind: 'retry' };
    if (poll.status === 'closed') return { kind: 'closed' };
    if (poll.status === 'answered') {
      const verified = verifiedBody(io, endpoint, request, id, poll.signed);
      return verified === null ? { kind: 'retry' } : { kind: 'answer', body: verified };
    }
    // An app that answers "pending" at once must not make the helper spin.
    const spent = io.now().getTime() - pollStart;
    if (spent < RETRY_SLEEP_MS) await pause(io, deadlineMs, RETRY_SLEEP_MS - spent);
    return { kind: 'next' };
  }

  /** The last verified hello and when it passed; cleared after every failed request. */
  let hello: { connection: Connection; at: number } | null = null;

  for (;;) {
    if (remainingMs() <= 0) return { kind: 'deadline' };
    // Hello before every request, unless one passed under HELLO_REUSE_MS ago: no token goes to
    // a server that is not this app's.
    const now = io.now().getTime();
    let connection: Connection | null;
    if (hello !== null && now - hello.at < HELLO_REUSE_MS) connection = hello.connection;
    else {
      connection = await connect(io, endpoint, Math.min(REQUEST_TIMEOUT_MS, remainingMs()));
      hello = connection === null ? null : { connection, at: io.now().getTime() };
    }
    let step: Step;
    if (connection === null) step = state.reached ? { kind: 'retry' } : { kind: 'unreachable' };
    else if (state.caseId === null) {
      step = await openStep(Math.min(REQUEST_TIMEOUT_MS, Math.max(1, remainingMs())), connection);
    } else step = await pollStep(state.caseId, connection);

    if (step.kind === 'next') continue;
    if (step.kind !== 'retry') return step;
    // Sleep, then a fresh hello and the open request again with the same key and nonce.
    await pause(io, deadlineMs, RETRY_SLEEP_MS);
    hello = null;
    state.caseId = null;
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
    if (response.status !== 200) {
      return {
        kind: 'failed',
        why: `status ${String(response.status)}`,
        refused: isRefusal(response.status),
      };
    }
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
