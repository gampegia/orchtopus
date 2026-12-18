// Wire types of signed answers, verdicts and hellos (spec 1.3, 2.3, 3.1). Types and constants
// only, so the web project and the guard bundle can use them; signing and verifying live in
// decision-signing.ts (node:crypto).
import type { ClassifyHost, Verdict } from './cases';

/** The verdict hosts, passed on from cases.ts for decision-signing.ts, which imports only pure modules. */
export { CLASSIFY_HOSTS } from './cases';

/** `closed` and `park` never let a held call pass; askers treat them as "no decision". */
export type AnswerOutcome = 'allow' | 'deny' | 'closed' | 'park';

/** The signed body of an answer to an asker. `hookOutput` is what the helper prints. */
export interface AnswerBody {
  v: 1;
  caseId: string;
  askerNonce: string;
  sessionId: string;
  inputHash: string;
  cwd: string;
  /** ISO time (`toISOString()` form); the answer is void from this instant on. */
  expiresAt: string;
  outcome: AnswerOutcome;
  hookOutput: unknown;
}

export interface SignedAnswer {
  body: AnswerBody;
  /** Ed25519 signature, base64. */
  sig: string;
}

/** The signed detector verdict the guard gets from `POST /v1/danger/classify`. */
export interface VerdictBody {
  v: 1;
  askerNonce: string;
  sessionId: string;
  inputHash: string;
  cwd: string;
  rulesVersion: string;
  verdict: Verdict;
  expiresAt: string;
  /**
   * The host the verdict was asked for (M3 wave 1); absent means `tool-call`. A verdict signed
   * for one host is never accepted for another (`host-mismatch`).
   */
  host?: ClassifyHost;
}

export interface SignedVerdict {
  body: VerdictBody;
  sig: string;
}

/**
 * Why a signed answer or verdict was not accepted. The list is not the check order. Checked in
 * this order, the first failure is the reason:
 * 1. `malformed`: the shape (exact keys, types, ISO times, canonical base64 signature; a deny,
 *    closed or park answer whose hook output allows);
 * 2. `bad-signature`;
 * 3. `case-mismatch` (answers only, when the asker knows the case id), `nonce-mismatch`,
 *    `session-mismatch`, `input-mismatch`, `cwd-mismatch`, `host-mismatch` (verdicts only;
 *    an absent host on either side is `tool-call`);
 * 4. `expired` (also for an invalid `now`), then `malformed` again for an expiry further away
 *    than the signature lifetime plus `MAX_CLOCK_SKEW_S`.
 */
export const VERIFY_REASONS = [
  'malformed',
  'bad-signature',
  'expired',
  'case-mismatch',
  'nonce-mismatch',
  'session-mismatch',
  'input-mismatch',
  'cwd-mismatch',
  'host-mismatch',
] as const;

export type VerifyReason = (typeof VERIFY_REASONS)[number];

/**
 * O: a signed answer or verdict is void this long after signing (spec 1.3): one poll round trip
 * plus clock drift. `src/main/timings.ts` re-exports it with the other M2 timings.
 */
export const SIGNATURE_TTL_S = 60;

/** O: clock skew between app and asker that a signed expiry may add to the signature TTL. */
export const MAX_CLOCK_SKEW_S = 5;

/** What the asker expects a signed body to say. `caseId` is checked only when given. */
export interface VerifyExpect {
  caseId?: string;
  askerNonce: string;
  sessionId: string;
  inputHash: string;
  cwd: string;
  now: Date;
}

export type VerifyResult<Body> = { ok: true; body: Body } | { ok: false; reason: VerifyReason };

/** The fields a hello signature covers (spec 5.1). */
export interface HelloFields {
  nonce: string;
  port: number;
  pid: number;
}
