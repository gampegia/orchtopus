// Wire types of signed answers, verdicts and hellos (spec 1.3, 2.3, 3.1). Types and constants
// only, so the web project and the guard bundle can use them; signing and verifying live in
// decision-signing.ts (node:crypto).
import type { Verdict } from './cases';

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
}

export interface SignedVerdict {
  body: VerdictBody;
  sig: string;
}

/**
 * Why a signed answer or verdict was not accepted. Checked in this order: shape, signature,
 * case, nonce, session, input hash, cwd, expiry; the first failure is the reason.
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
] as const;

export type VerifyReason = (typeof VERIFY_REASONS)[number];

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
