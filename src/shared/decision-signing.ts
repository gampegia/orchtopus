// Signed decisions, verdicts and hellos (spec 1.3, 2.3, 5.1). Ed25519 through node:crypto; the
// message is the context, a newline and the canonical JSON of the body, so a signature never
// verifies under another context. Node-only: excluded from the web project. Imports only
// node:crypto and pure modules (tooling/pure-modules.test.ts keeps it so).
//
// Under the threat model the signatures guard against mistakes and against Claude faking a
// release, not against a hostile process of the same user.
import { createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { canonicalJson } from './canonical-json';
import { MAX_CLOCK_SKEW_S, SIGNATURE_TTL_S } from './signed-types';
import { isIsoTime, isText } from './wire-values';
import type {
  AnswerBody,
  HelloFields,
  SignedAnswer,
  SignedVerdict,
  VerdictBody,
  VerifyExpect,
  VerifyResult,
} from './signed-types';

export const ANSWER_CONTEXT = 'orchtopus.answer.v1';
export const HELLO_CONTEXT = 'orchtopus.hello.v1';
export const VERDICT_CONTEXT = 'orchtopus.verdict.v1';

/**
 * An Ed25519 signature (64 bytes) in canonical base64: the last character before `==` carries
 * two bits, so only A, Q, g and w are allowed and one signature has one text form.
 */
const SIGNATURE = /^[A-Za-z0-9+/]{85}[AQgw]==$/;
const ANSWER_KEYS = [
  'v',
  'caseId',
  'askerNonce',
  'sessionId',
  'inputHash',
  'cwd',
  'expiresAt',
  'outcome',
  'hookOutput',
];
const VERDICT_KEYS = [
  'v',
  'askerNonce',
  'sessionId',
  'inputHash',
  'cwd',
  'rulesVersion',
  'verdict',
  'expiresAt',
];
/** A verdict asked for a named host also signs `host` (M3 wave 1). */
const VERDICT_KEYS_WITH_HOST = [...VERDICT_KEYS, 'host'];
/** `ClassifyHost`, read through signed-types: this file imports only the pure modules it needs. */
type ClassifyHost = NonNullable<VerdictBody['host']>;
const HOSTS: readonly unknown[] = ['tool-call', 'skill', 'process-run'] satisfies ClassifyHost[];
const OUTCOMES: readonly unknown[] = ['allow', 'deny', 'closed', 'park'];

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasExactKeys(value: Fields, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

const ALLOW_WORDS: readonly unknown[] = ['allow', 'approve'];
const DECISION_KEYS = new Set(['permissionDecision', 'behavior', 'decision']);

/**
 * True when a hook output carries an allow anywhere Claude Code reads one
 * (`permissionDecision`, `decision.behavior`, a legacy `decision: "approve"`). An object nested
 * deeper than the scan reads counts as carrying one, so the check fails closed.
 */
const MAX_SCAN_DEPTH = 8;

function carriesAllow(value: unknown, depth = 0): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (depth > MAX_SCAN_DEPTH) return true;
  for (const [key, inner] of Object.entries(value)) {
    if (DECISION_KEYS.has(key) && ALLOW_WORDS.includes(inner)) return true;
    if (carriesAllow(inner, depth + 1)) return true;
  }
  return false;
}

function hasCanonicalForm(value: unknown): boolean {
  try {
    canonicalJson(value);
    return true;
  } catch {
    return false;
  }
}

/** The common signed fields; every one is a non-empty string, `expiresAt` an ISO time. */
function hasBoundFields(body: Fields): boolean {
  return (
    body['v'] === 1 &&
    isText(body['askerNonce']) &&
    isText(body['sessionId']) &&
    isText(body['inputHash']) &&
    isText(body['cwd']) &&
    isIsoTime(body['expiresAt'])
  );
}

function isAnswerBody(value: unknown): value is AnswerBody {
  return (
    isFields(value) &&
    hasExactKeys(value, ANSWER_KEYS) &&
    hasBoundFields(value) &&
    isText(value['caseId']) &&
    OUTCOMES.includes(value['outcome']) &&
    hasCanonicalForm(value['hookOutput']) &&
    // Only an allow outcome may print an allow.
    (value['outcome'] === 'allow' || !carriesAllow(value['hookOutput']))
  );
}

function isVerdict(value: unknown): boolean {
  if (!isFields(value)) return false;
  switch (value['kind']) {
    case 'pass':
      return hasExactKeys(value, ['kind']);
    case 'hold':
      return hasExactKeys(value, ['kind', 'ruleIds']) && isStringArray(value['ruleIds']);
    case 'hard-block':
      return (
        hasExactKeys(value, ['kind', 'ruleId', 'reason']) &&
        isText(value['ruleId']) &&
        typeof value['reason'] === 'string'
      );
    default:
      return false;
  }
}

function isVerdictBody(value: unknown): value is VerdictBody {
  return (
    isFields(value) &&
    (hasExactKeys(value, VERDICT_KEYS) ||
      (hasExactKeys(value, VERDICT_KEYS_WITH_HOST) && HOSTS.includes(value['host']))) &&
    hasBoundFields(value) &&
    isText(value['rulesVersion']) &&
    isVerdict(value['verdict'])
  );
}

function message(context: string, body: unknown): Buffer {
  return Buffer.from(`${context}\n${canonicalJson(body)}`, 'utf8');
}

function signMessage(key: KeyObject, context: string, body: unknown): string {
  return sign(null, message(context, body), key).toString('base64');
}

/** True only for a well-formed signature by this Ed25519 public key. Never throws. */
function verifyMessage(
  publicKeyPem: string,
  context: string,
  body: unknown,
  sig: unknown,
): boolean {
  if (typeof sig !== 'string' || !SIGNATURE.test(sig)) return false;
  try {
    const key = createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return verify(null, message(context, body), key, Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}

/** The `{ body, sig }` envelope with nothing else in it. */
function signedParts(signed: unknown): { body: unknown; sig: unknown } | null {
  if (!isFields(signed) || !hasExactKeys(signed, ['body', 'sig'])) return null;
  return { body: signed['body'], sig: signed['sig'] };
}

type Bound = Pick<AnswerBody, 'askerNonce' | 'sessionId' | 'inputHash' | 'cwd' | 'expiresAt'>;

/** A signed body lives at most this long after the asker's `now` (signature TTL plus skew). */
const MAX_LIFETIME_MS = (SIGNATURE_TTL_S + MAX_CLOCK_SKEW_S) * 1000;

/**
 * Field checks after the signature and the case id: nonce, session, input hash, cwd, the host
 * of a verdict (`hosts`: signed and expected, each `tool-call` when absent), then time.
 * Time fails closed: an invalid `now` is `expired`; an expiry further away than the signature
 * lifetime plus the clock skew is `malformed` (the app never signs one).
 */
function mismatch(
  body: Bound,
  expect: Omit<VerifyExpect, 'caseId'>,
  hosts?: { signed: ClassifyHost; expected: ClassifyHost },
): VerifyResult<never> | null {
  if (body.askerNonce !== expect.askerNonce) return { ok: false, reason: 'nonce-mismatch' };
  if (body.sessionId !== expect.sessionId) return { ok: false, reason: 'session-mismatch' };
  if (body.inputHash !== expect.inputHash) return { ok: false, reason: 'input-mismatch' };
  if (body.cwd !== expect.cwd) return { ok: false, reason: 'cwd-mismatch' };
  if (hosts !== undefined && hosts.signed !== hosts.expected) {
    return { ok: false, reason: 'host-mismatch' };
  }
  const now = expect.now.getTime();
  const expiresAt = Date.parse(body.expiresAt);
  if (!(now < expiresAt)) return { ok: false, reason: 'expired' };
  if (expiresAt - now > MAX_LIFETIME_MS) return { ok: false, reason: 'malformed' };
  return null;
}

/** A new key pair for this app start; only the public key is ever written. */
export function generateDecisionKeys(): { privateKey: KeyObject; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

/** Throws for a body the verifier would call malformed, so the app never signs one. */
export function signAnswer(key: KeyObject, body: AnswerBody): SignedAnswer {
  if (!isAnswerBody(body)) throw new TypeError('signAnswer: malformed answer body');
  return { body, sig: signMessage(key, ANSWER_CONTEXT, body) };
}

export function verifyAnswer(
  publicKeyPem: string,
  signed: unknown,
  expect: VerifyExpect,
): VerifyResult<AnswerBody> {
  const parts = signedParts(signed);
  if (parts === null || !isAnswerBody(parts.body)) return { ok: false, reason: 'malformed' };
  if (typeof parts.sig !== 'string' || !SIGNATURE.test(parts.sig)) {
    return { ok: false, reason: 'malformed' };
  }
  if (!verifyMessage(publicKeyPem, ANSWER_CONTEXT, parts.body, parts.sig)) {
    return { ok: false, reason: 'bad-signature' };
  }
  if (expect.caseId !== undefined && parts.body.caseId !== expect.caseId) {
    return { ok: false, reason: 'case-mismatch' };
  }
  return mismatch(parts.body, expect) ?? { ok: true, body: parts.body };
}

export function signVerdict(key: KeyObject, body: VerdictBody): SignedVerdict {
  if (!isVerdictBody(body)) throw new TypeError('signVerdict: malformed verdict body');
  return { body, sig: signMessage(key, VERDICT_CONTEXT, body) };
}

/**
 * As `verifyAnswer`; a verdict carries no case id. `expect.host` (default `tool-call`) must equal
 * the signed host (absent: `tool-call`), so a verdict asked for one host never passes another.
 */
export function verifyVerdict(
  publicKeyPem: string,
  signed: unknown,
  expect: Omit<VerifyExpect, 'caseId'> & { host?: ClassifyHost },
): VerifyResult<VerdictBody> {
  const parts = signedParts(signed);
  if (parts === null || !isVerdictBody(parts.body)) return { ok: false, reason: 'malformed' };
  if (typeof parts.sig !== 'string' || !SIGNATURE.test(parts.sig)) {
    return { ok: false, reason: 'malformed' };
  }
  if (!verifyMessage(publicKeyPem, VERDICT_CONTEXT, parts.body, parts.sig)) {
    return { ok: false, reason: 'bad-signature' };
  }
  const hosts = {
    signed: parts.body.host ?? 'tool-call',
    expected: expect.host ?? 'tool-call',
  } as const;
  return mismatch(parts.body, expect, hosts) ?? { ok: true, body: parts.body };
}

function helloBody(fields: HelloFields): HelloFields {
  return { nonce: fields.nonce, port: fields.port, pid: fields.pid };
}

/** Signs the hello answer, so an asker knows the server on the port is this app. */
export function signHello(key: KeyObject, fields: HelloFields): string {
  return signMessage(key, HELLO_CONTEXT, helloBody(fields));
}

export function verifyHello(publicKeyPem: string, sig: string, fields: HelloFields): boolean {
  return verifyMessage(publicKeyPem, HELLO_CONTEXT, helloBody(fields), sig);
}
