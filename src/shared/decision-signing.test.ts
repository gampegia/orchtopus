import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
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
import { SIGNATURE_TTL_S, VERIFY_REASONS, type AnswerBody, type VerdictBody } from './signed-types';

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
    const denyOutput = {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    };
    const signed = signAnswer(
      keys.privateKey,
      answerBody({ outcome: 'deny', hookOutput: denyOutput }),
    );
    const outcome = { ...signed, body: { ...signed.body, outcome: 'allow' } };
    expect(verifyAnswer(keys.publicKeyPem, outcome, expectAnswer)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
    const hookOutput = { ...signed, body: { ...signed.body, hookOutput: { reason: 'other' } } };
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
    const pems = [
      'not a key',
      generateKeyPairSync('ed448').publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      generateKeyPairSync('rsa', { modulusLength: 2048 })
        .publicKey.export({ type: 'spki', format: 'pem' })
        .toString(),
    ];
    for (const pem of pems) {
      expect(verifyAnswer(pem, signed, expectAnswer)).toEqual({
        ok: false,
        reason: 'bad-signature',
      });
      expect(verifyHello(pem, signed.sig, { nonce: 'n', port: 1, pid: 1 })).toBe(false);
    }
  });

  it('expired for an invalid now', () => {
    const signed = signAnswer(keys.privateKey, answerBody());
    const invalid = { ...expectAnswer, now: new Date(Number.NaN) };
    expect(verifyAnswer(keys.publicKeyPem, signed, invalid)).toEqual({
      ok: false,
      reason: 'expired',
    });
    const verdict = signVerdict(keys.privateKey, verdictBody());
    expect(
      verifyVerdict(keys.publicKeyPem, verdict, { ...expectVerdict, now: invalid.now }),
    ).toEqual({ ok: false, reason: 'expired' });
  });

  it('malformed when expiresAt is later than the signature lifetime plus 5 s after now', () => {
    const limit = NOW.getTime() + (SIGNATURE_TTL_S + 5) * 1000;
    const atLimit = signAnswer(
      keys.privateKey,
      answerBody({ expiresAt: new Date(limit).toISOString() }),
    );
    expect(verifyAnswer(keys.publicKeyPem, atLimit, expectAnswer).ok).toBe(true);
    const later = new Date(limit + 1).toISOString();
    const signed = signAnswer(keys.privateKey, answerBody({ expiresAt: later }));
    expect(verifyAnswer(keys.publicKeyPem, signed, expectAnswer)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    const verdict = signVerdict(keys.privateKey, verdictBody({ expiresAt: later }));
    expect(verifyVerdict(keys.publicKeyPem, verdict, expectVerdict)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('malformed for a deny, closed or park outcome whose hookOutput allows', () => {
    const allows = [
      { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } },
      {
        hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
      },
      { decision: 'approve' },
    ];
    for (const outcome of ['deny', 'closed', 'park'] as const) {
      for (const hookOutput of allows) {
        const body = answerBody({ outcome, hookOutput });
        const signed = { body, sig: rawSign(keys.privateKey, ANSWER_CONTEXT, body) };
        expect(verifyAnswer(keys.publicKeyPem, signed, expectAnswer)).toEqual({
          ok: false,
          reason: 'malformed',
        });
        expect(() => signAnswer(keys.privateKey, body)).toThrow(TypeError);
      }
    }
    const deny = answerBody({
      outcome: 'deny',
      hookOutput: {
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      },
    });
    expect(
      verifyAnswer(keys.publicKeyPem, signAnswer(keys.privateKey, deny), expectAnswer).ok,
    ).toBe(true);
  });

  it('malformed for a deny whose hookOutput nests deeper than the allow scan reads', () => {
    let deep: unknown = { reason: 'deny' };
    for (let i = 0; i < 12; i++) deep = { inner: deep };
    const body = answerBody({ outcome: 'deny', hookOutput: deep });
    const signed = { body, sig: rawSign(keys.privateKey, ANSWER_CONTEXT, body) };
    expect(verifyAnswer(keys.publicKeyPem, signed, expectAnswer)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(() => signAnswer(keys.privateKey, body)).toThrow(TypeError);
    const allow = answerBody({ outcome: 'allow', hookOutput: deep });
    expect(
      verifyAnswer(keys.publicKeyPem, signAnswer(keys.privateKey, allow), expectAnswer).ok,
    ).toBe(true);
  });

  it('malformed for a signature whose last base64 character is not canonical', () => {
    const signed = signAnswer(keys.privateKey, answerBody());
    const last = signed.sig.charAt(85);
    const index = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(last);
    const twin = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.charAt(
      index + 1,
    );
    const changed = { ...signed, sig: `${signed.sig.slice(0, 85)}${twin}==` };
    expect(Buffer.from(changed.sig, 'base64')).toEqual(Buffer.from(signed.sig, 'base64'));
    expect(verifyAnswer(keys.publicKeyPem, changed, expectAnswer)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('signAnswer and signVerdict throw on a malformed body', () => {
    expect(() => signAnswer(keys.privateKey, answerBody({ expiresAt: 'x' }))).toThrow(TypeError);
    const verdict = { ...verdictBody(), verdict: { kind: 'allow' } } as unknown as VerdictBody;
    expect(() => signVerdict(keys.privateKey, verdict)).toThrow(TypeError);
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
      'host-mismatch',
    ]);
  });
});

describe('verifyVerdict host (M3 wave 1)', () => {
  it('a verdict signed for process-run fails verifyVerdict expecting tool-call with host-mismatch', () => {
    const signed = signVerdict(keys.privateKey, verdictBody({ host: 'process-run' }));
    const mismatch = { ok: false, reason: 'host-mismatch' };
    expect(verifyVerdict(keys.publicKeyPem, signed, expectVerdict)).toEqual(mismatch);
    expect(
      verifyVerdict(keys.publicKeyPem, signed, { ...expectVerdict, host: 'tool-call' }),
    ).toEqual(mismatch);
    expect(verifyVerdict(keys.publicKeyPem, signed, { ...expectVerdict, host: 'skill' })).toEqual(
      mismatch,
    );
    expect(
      verifyVerdict(keys.publicKeyPem, signed, { ...expectVerdict, host: 'process-run' }),
    ).toEqual({ ok: true, body: verdictBody({ host: 'process-run' }) });
  });

  it('a verdict signed for each host verifies when that host is expected', () => {
    for (const host of ['tool-call', 'skill', 'process-run'] as const) {
      const signed = signVerdict(keys.privateKey, verdictBody({ host }));
      expect(verifyVerdict(keys.publicKeyPem, signed, { ...expectVerdict, host })).toEqual({
        ok: true,
        body: verdictBody({ host }),
      });
    }
  });

  it('a verdict signed without host verifies as tool-call and fails expecting process-run', () => {
    const signed = signVerdict(keys.privateKey, verdictBody());
    expect(verifyVerdict(keys.publicKeyPem, signed, expectVerdict).ok).toBe(true);
    expect(
      verifyVerdict(keys.publicKeyPem, signed, { ...expectVerdict, host: 'tool-call' }).ok,
    ).toBe(true);
    expect(
      verifyVerdict(keys.publicKeyPem, signed, { ...expectVerdict, host: 'process-run' }),
    ).toEqual({ ok: false, reason: 'host-mismatch' });
  });

  it('a verdict whose host is not a known host is malformed', () => {
    const body = { ...verdictBody(), host: 'other' };
    const signed = { body, sig: rawSign(keys.privateKey, VERDICT_CONTEXT, body) };
    expect(verifyVerdict(keys.publicKeyPem, signed, expectVerdict)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(() => signVerdict(keys.privateKey, body as unknown as VerdictBody)).toThrow(TypeError);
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

// The import boundary of decision-signing.ts is checked in tooling/pure-modules.test.ts.
