import { sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Verdict } from './cases';
import { canonicalJson } from './canonical-json';
import {
  ANSWER_CONTEXT,
  generateDecisionKeys,
  HELLO_CONTEXT,
  signAnswer,
  signHello,
  signVerdict,
  verifyAnswer,
  verifyHello,
  verifyVerdict,
  VERDICT_CONTEXT,
} from './decision-signing';
import { VERIFY_REASONS, type AnswerBody, type VerdictBody } from './signed-types';

const keys = generateDecisionKeys();
const otherKeys = generateDecisionKeys();
const NOW = new Date('2026-12-01T10:00:00.000Z');
const EXPIRES = '2026-12-01T10:01:00.000Z';

function answerBody(overrides: Partial<AnswerBody> = {}): AnswerBody {
  return {
    v: 1,
    caseId: 'case-1',
    askerNonce: 'nonce-1',
    sessionId: 'ses-1',
    inputHash: 'a'.repeat(64),
    cwd: 'C:\\work\\acme-app',
    expiresAt: EXPIRES,
    outcome: 'allow',
    hookOutput: {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    },
    ...overrides,
  };
}

const expectVerdict = {
  askerNonce: 'nonce-1',
  sessionId: 'ses-1',
  inputHash: 'a'.repeat(64),
  cwd: 'C:\\work\\acme-app',
  now: NOW,
};

const expectAnswer = { ...expectVerdict, caseId: 'case-1' };

function verdictBody(overrides: Partial<VerdictBody> = {}): VerdictBody {
  return {
    v: 1,
    askerNonce: 'nonce-1',
    sessionId: 'ses-1',
    inputHash: 'a'.repeat(64),
    cwd: 'C:\\work\\acme-app',
    rulesVersion: '2026.12.1',
    verdict: { kind: 'hold', ruleIds: ['force-push'] },
    expiresAt: EXPIRES,
    ...overrides,
  };
}

/** Signs any body under any context, as the module does, to build hostile inputs. */
function rawSign(key: KeyObject, context: string, body: unknown): string {
  return sign(null, Buffer.from(`${context}\n${canonicalJson(body)}`, 'utf8'), key).toString(
    'base64',
  );
}

describe('verifyAnswer', () => {
  it('verifyAnswer accepts a matching signed answer', () => {
    const signed = signAnswer(keys.privateKey, answerBody());
    expect(signed.sig).toMatch(/^[A-Za-z0-9+/]{86}==$/);
    expect(verifyAnswer(keys.publicKeyPem, signed, expectAnswer)).toEqual({
      ok: true,
      body: answerBody(),
    });
  });

  it('accepts an answer without caseId in expect (a rejoin before the id is known)', () => {
    const signed = signAnswer(keys.privateKey, answerBody());
    expect(verifyAnswer(keys.publicKeyPem, signed, expectVerdict).ok).toBe(true);
  });

  it.each([
    ['case-mismatch', { caseId: 'case-2' }],
    ['nonce-mismatch', { askerNonce: 'nonce-2' }],
    ['session-mismatch', { sessionId: 'ses-2' }],
    ['input-mismatch', { inputHash: 'b'.repeat(64) }],
    ['cwd-mismatch', { cwd: 'C:\\work\\acme-web' }],
    ['expired', { now: new Date('2026-12-01T10:05:00.000Z') }],
  ] as const)('%s', (reason, change) => {
    const signed = signAnswer(keys.privateKey, answerBody());
    expect(verifyAnswer(keys.publicKeyPem, signed, { ...expectAnswer, ...change })).toEqual({
      ok: false,
      reason,
    });
  });

  it('checks the signature before any field', () => {
    const signed = signAnswer(otherKeys.privateKey, answerBody());
    const result = verifyAnswer(keys.publicKeyPem, signed, { ...expectAnswer, caseId: 'x' });
    expect(result).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('expired at now equal to expiresAt, valid one millisecond before', () => {
    const signed = signAnswer(keys.privateKey, answerBody());
    const at = new Date(EXPIRES);
    expect(verifyAnswer(keys.publicKeyPem, signed, { ...expectAnswer, now: at })).toEqual({
      ok: false,
      reason: 'expired',
    });
    const before = new Date(at.getTime() - 1);
    expect(verifyAnswer(keys.publicKeyPem, signed, { ...expectAnswer, now: before }).ok).toBe(true);
  });

  it('bad-signature when hookOutput or outcome changes after signing', () => {
    const signed = signAnswer(keys.privateKey, answerBody({ outcome: 'deny' }));
    const outcome = { ...signed, body: { ...signed.body, outcome: 'allow' } };
    expect(verifyAnswer(keys.publicKeyPem, outcome, expectAnswer)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
    const hookOutput = { ...signed, body: { ...signed.body, hookOutput: { decision: 'allow' } } };
    expect(verifyAnswer(keys.publicKeyPem, hookOutput, expectAnswer)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('bad-signature for another key', () => {
    const signed = signAnswer(otherKeys.privateKey, answerBody());
    expect(verifyAnswer(keys.publicKeyPem, signed, expectAnswer)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('bad-signature for a public key that is not Ed25519 or not a key at all', () => {
    const signed = signAnswer(keys.privateKey, answerBody());
    expect(verifyAnswer('not a key', signed, expectAnswer)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('malformed for a missing sig, v other than 1, an unknown body field or a non-ISO expiresAt', () => {
    const good = signAnswer(keys.privateKey, answerBody());
    const malformed = { ok: false, reason: 'malformed' };
    expect(verifyAnswer(keys.publicKeyPem, { body: good.body }, expectAnswer)).toEqual(malformed);
    expect(verifyAnswer(keys.publicKeyPem, { ...good, sig: '' }, expectAnswer)).toEqual(malformed);
    expect(verifyAnswer(keys.publicKeyPem, null, expectAnswer)).toEqual(malformed);
    expect(verifyAnswer(keys.publicKeyPem, 'x', expectAnswer)).toEqual(malformed);

    const v2 = { ...answerBody(), v: 2 };
    const signedV2 = { body: v2, sig: rawSign(keys.privateKey, ANSWER_CONTEXT, v2) };
    expect(verifyAnswer(keys.publicKeyPem, signedV2, expectAnswer)).toEqual(malformed);

    const extra = { ...answerBody(), extra: true };
    const signedExtra = { body: extra, sig: rawSign(keys.privateKey, ANSWER_CONTEXT, extra) };
    expect(verifyAnswer(keys.publicKeyPem, signedExtra, expectAnswer)).toEqual(malformed);

    const local = answerBody({ expiresAt: '2026-12-01 10:01:00' });
    const signedLocal = { body: local, sig: rawSign(keys.privateKey, ANSWER_CONTEXT, local) };
    expect(verifyAnswer(keys.publicKeyPem, signedLocal, expectAnswer)).toEqual(malformed);

    const outcome = { ...answerBody(), outcome: 'maybe' };
    const signedOutcome = { body: outcome, sig: rawSign(keys.privateKey, ANSWER_CONTEXT, outcome) };
    expect(verifyAnswer(keys.publicKeyPem, signedOutcome, expectAnswer)).toEqual(malformed);

    expect(verifyAnswer(keys.publicKeyPem, { ...good, extra: 1 }, expectAnswer)).toEqual(malformed);
  });

  it('every reason is in VERIFY_REASONS', () => {
    expect(VERIFY_REASONS).toEqual([
      'malformed',
      'bad-signature',
      'expired',
      'case-mismatch',
      'nonce-mismatch',
      'session-mismatch',
      'input-mismatch',
      'cwd-mismatch',
    ]);
  });
});

describe('verifyVerdict', () => {
  it('verdict round trip and each mismatch reason', () => {
    const verdicts: Verdict[] = [
      { kind: 'pass' },
      { kind: 'hold', ruleIds: ['force-push', 'rm-recursive'] },
      { kind: 'hard-block', ruleId: 'pr-create', reason: 'Push your own branch instead.' },
    ];
    for (const verdict of verdicts) {
      const signed = signVerdict(keys.privateKey, verdictBody({ verdict }));
      expect(verifyVerdict(keys.publicKeyPem, signed, expectVerdict)).toEqual({
        ok: true,
        body: verdictBody({ verdict }),
      });
    }
    const signed = signVerdict(keys.privateKey, verdictBody());
    const cases = [
      ['nonce-mismatch', { askerNonce: 'nonce-2' }],
      ['session-mismatch', { sessionId: 'ses-2' }],
      ['input-mismatch', { inputHash: 'b'.repeat(64) }],
      ['cwd-mismatch', { cwd: 'C:\\work\\acme-web' }],
      ['expired', { now: new Date(EXPIRES) }],
    ] as const;
    for (const [reason, change] of cases) {
      expect(verifyVerdict(keys.publicKeyPem, signed, { ...expectVerdict, ...change })).toEqual({
        ok: false,
        reason,
      });
    }
    expect(verifyVerdict(otherKeys.publicKeyPem, signed, expectVerdict)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
    const changed = { ...signed, body: { ...signed.body, verdict: { kind: 'pass' } } };
    expect(verifyVerdict(keys.publicKeyPem, changed, expectVerdict)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('malformed for an unknown verdict kind or an extra verdict field', () => {
    for (const verdict of [{ kind: 'allow' }, { kind: 'pass', extra: 1 }, { kind: 'hold' }]) {
      const body = { ...verdictBody(), verdict };
      const signed = { body, sig: rawSign(keys.privateKey, VERDICT_CONTEXT, body) };
      expect(verifyVerdict(keys.publicKeyPem, signed, expectVerdict)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });
});

describe('hello', () => {
  it('hello round trip; fails when nonce, port or pid differs', () => {
    const hello = { nonce: 'nonce-1', port: 49152, pid: 4242 };
    const sig = signHello(keys.privateKey, hello);
    expect(verifyHello(keys.publicKeyPem, sig, hello)).toBe(true);
    expect(verifyHello(keys.publicKeyPem, sig, { ...hello, nonce: 'nonce-2' })).toBe(false);
    expect(verifyHello(keys.publicKeyPem, sig, { ...hello, port: 49153 })).toBe(false);
    expect(verifyHello(keys.publicKeyPem, sig, { ...hello, pid: 4243 })).toBe(false);
    expect(verifyHello(otherKeys.publicKeyPem, sig, hello)).toBe(false);
    expect(verifyHello(keys.publicKeyPem, 'garbage', hello)).toBe(false);
    expect(verifyHello('not a key', sig, hello)).toBe(false);
  });
});

describe('contexts', () => {
  it('no signature verifies under another context', () => {
    const answer = answerBody();
    const verdict = verdictBody();
    const hello = { nonce: 'nonce-1', port: 49152, pid: 4242 };
    for (const context of [HELLO_CONTEXT, VERDICT_CONTEXT, 'orchtopus.other.v1']) {
      const signed = { body: answer, sig: rawSign(keys.privateKey, context, answer) };
      expect(verifyAnswer(keys.publicKeyPem, signed, expectAnswer).ok).toBe(false);
    }
    for (const context of [HELLO_CONTEXT, ANSWER_CONTEXT]) {
      const signed = { body: verdict, sig: rawSign(keys.privateKey, context, verdict) };
      expect(verifyVerdict(keys.publicKeyPem, signed, expectVerdict).ok).toBe(false);
    }
    for (const context of [ANSWER_CONTEXT, VERDICT_CONTEXT]) {
      expect(verifyHello(keys.publicKeyPem, rawSign(keys.privateKey, context, hello), hello)).toBe(
        false,
      );
    }
    // The same body under its own context verifies, so the failures above come from the context.
    expect(
      verifyHello(keys.publicKeyPem, rawSign(keys.privateKey, HELLO_CONTEXT, hello), hello),
    ).toBe(true);
  });
});

describe('module boundaries', () => {
  it('the file imports only node:crypto, canonical-json and signed-types', () => {
    const source = readFileSync(join(__dirname, 'decision-signing.ts'), 'utf8');
    const specifiers = [...source.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+'([^']+)'/gm)].map(
      (match) => match[1],
    );
    expect(new Set(specifiers)).toEqual(
      new Set(['node:crypto', './canonical-json', './signed-types']),
    );
    expect(source).not.toMatch(/\brequire\(|\bimport\(/);
  });
});
