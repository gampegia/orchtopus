// Task 5b: decisions, PTY delivery, send again and the restart rules of the case service.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WAIT_ENDED_TEXT } from '../../shared/api-types';
import type { CaseKind } from '../../shared/cases';
import { verifyAnswer } from '../../shared/decision-signing';
import type { CaseOpenedPayload } from '../../shared/events';
import { hashToolInput, sha256Hex } from '../../shared/hash';
import type { ObservedTriple } from '../sessions/state-rules';
import { hookCaller } from '../api/testing';
import { getRelease } from '../store/projections';
import { HOLD_DEADLINE_S, HOLD_MS, PTY_TYPING_PAUSE_S, REJOIN_S, RELEASE_TTL_S } from '../timings';
import { A1_REFUSAL_TEXT } from './case-decide';
import { permissionAllow, permissionDeny } from './hook-output';
import { PTY_CONFIRM_S } from './pty-delivery';
import { DENY_DEFAULT, ptyMessage } from './pty-message';
import {
  makeCaseHarness,
  OTHER_SESSION,
  PROJECT,
  SESSION,
  WORKTREE,
  type CaseHarness,
} from './testing';

let h: CaseHarness;

beforeEach(() => {
  h = makeCaseHarness();
});

afterEach(() => {
  h.close();
});

const IDLE: ObservedTriple = { state: 'working', status: 'idle', waitingFor: null };
const ALLOW = { decision: { kind: 'allow' as const }, holdMs: HOLD_MS };

async function openCase(req = h.danger()): Promise<string> {
  const opened = await h.service.open(req, hookCaller(req.sessionId));
  if (opened.status !== 'open') throw new Error(`not open: ${opened.status}`);
  return opened.caseId;
}

function pollOf(caseId: string, askerNonce: string, waitSeconds = 0) {
  return h.service.poll(
    caseId,
    { sessionId: SESSION, nonce: askerNonce, waitSeconds },
    new AbortController().signal,
  );
}

/** A danger case parked because its asker went away. */
async function parkedCase(command = 'git push --force origin main'): Promise<string> {
  const caseId = await openCase(h.danger({ command }));
  h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'next-turn' });
  expect(h.service.get(caseId)?.state).toBe('parked');
  return caseId;
}

/** A derived case (Task 5c opens these; here it is logged directly). */
function derivedCase(kind: CaseKind, command?: string): string {
  return h.derived(kind, command).caseId;
}

function countOf(type: string, caseId: string): number {
  return h.events(type).filter((e) => (e.payload as { caseId?: string }).caseId === caseId).length;
}

function releasesOf(caseId: string) {
  return h
    .events('release.created')
    .map((e) => e.payload as { releaseId: string; caseId: string })
    .filter((p) => p.caseId === caseId)
    .map((p) => getRelease(h.store.db, p.releaseId));
}

describe('decide (spec 1.1, 4.2)', () => {
  it('decide allow answers the waiting poll with a signed allow', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    const poll = pollOf(caseId, req.askerNonce, 10);
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    const answer = await poll;
    if (answer === 'unknown' || answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.hookOutput).toEqual(permissionAllow());
    expect(h.verify(answer.signed, req, caseId).ok).toBe(true);
    // The asker got it: delivered once, by the asker.
    expect(h.events('case.delivered').map((e) => e.payload)).toEqual([
      { caseId, via: 'asker', promptSha256: null, releaseExpiresAt: null },
    ]);
    expect(h.service.get(caseId)?.deliveryState).toBe('delivered');
  });

  it('decide deny with stop sets interrupt', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    await h.service.decide(caseId, {
      decision: { kind: 'deny', note: null, stop: true },
      holdMs: null,
    });
    const answer = await pollOf(caseId, req.askerNonce);
    if (answer === 'unknown' || answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.hookOutput).toEqual(
      permissionDeny('The user denied this call. Do not run it again or work around it.', true),
    );
  });

  it('decide answer on a question carries updatedInput.answers', async () => {
    const input = {
      questions: [
        {
          question: 'Which branch?',
          header: 'Branch',
          options: [
            { label: 'main', description: '' },
            { label: 'release-train', description: '' },
          ],
          multiSelect: false,
        },
      ],
    };
    const req = h.permission({ kind: 'question', tool: 'AskUserQuestion', input });
    const caseId = await openCase(req);
    const view = await h.service.decide(caseId, {
      decision: { kind: 'answer', answers: { 'Which branch?': 'release-train' } },
      holdMs: null,
    });
    expect(view.state).toBe('decided');
    const answer = await pollOf(caseId, req.askerNonce);
    if (answer === 'unknown' || answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.hookOutput).toEqual(
      permissionAllow({
        updatedInput: { ...input, answers: { 'Which branch?': 'release-train' } },
      }),
    );
    expect(h.events('case.decided').at(-1)?.payload).toMatchObject({
      decision: { kind: 'answer', answerCount: 1 },
    });
    expect(JSON.stringify(h.events('case.decided'))).not.toContain('release-train');
  });

  it('an answer fits a question only, and dismiss fits an auto-block or auto-paused case only', async () => {
    const caseId = await openCase(h.permission());
    await expect(
      h.service.decide(caseId, { decision: { kind: 'answer', answers: {} }, holdMs: null }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      h.service.decide(caseId, { decision: { kind: 'dismiss' }, holdMs: null }),
    ).rejects.toMatchObject({ status: 422 });
    expect(h.events('case.decided')).toHaveLength(0);
  });

  it('dismiss closes an auto-block or auto-paused case as decided', async () => {
    for (const kind of ['auto-block', 'auto-paused'] as const) {
      const caseId = derivedCase(kind);
      const view = await h.service.decide(caseId, { decision: { kind: 'dismiss' }, holdMs: null });
      expect(view).toMatchObject({ state: 'decided', deliveryState: 'none' });
      expect(h.events('case.decided').at(-1)?.payload).toMatchObject({
        caseId,
        decision: { kind: 'dismiss' },
      });
    }
    expect(h.writes).toEqual([]);
  });

  it('the same decision again on a decided case answers 200 with the view and appends nothing', async () => {
    // No release.
    const permission = await openCase(h.permission());
    await h.service.decide(permission, { decision: { kind: 'allow' }, holdMs: null });
    const count = h.events().length;
    const view = await h.service.decide(permission, {
      decision: { kind: 'allow' },
      holdMs: null,
    });
    expect(view.state).toBe('decided');
    expect(h.events()).toHaveLength(count);
  });

  it('the same allow while the release is created appends nothing, and while it is used neither', async () => {
    const req = h.danger();
    const caseId = await openCase(req);
    await h.service.decide(caseId, ALLOW);
    let count = h.events().length;
    await h.service.decide(caseId, ALLOW);
    expect(h.events()).toHaveLength(count);
    await pollOf(caseId, req.askerNonce);
    expect(releasesOf(caseId)[0]?.state).toBe('used');
    count = h.events().length;
    await h.service.decide(caseId, ALLOW);
    expect(h.events()).toHaveLength(count);
  });

  it('Hold again after an expired release creates a new release (ruling C4)', async () => {
    const caseId = await openCase();
    await h.service.decide(caseId, ALLOW);
    h.advance(RELEASE_TTL_S);
    h.service.sweep();
    expect(h.events('release.expired').map((e) => e.payload)).toMatchObject([{ reason: 'ttl' }]);
    await h.service.decide(caseId, ALLOW);
    expect(countOf('case.decided', caseId)).toBe(2);
    expect(releasesOf(caseId)).toHaveLength(2);
    // The asker still waits, so the new release's clock starts now.
    expect(releasesOf(caseId)[1]?.expiresAt).toBe(
      new Date(h.now().getTime() + RELEASE_TTL_S * 1000).toISOString(),
    );
  });

  it('a used release that a restart ended offers no new hold (it already ran)', async () => {
    const req = h.danger();
    const caseId = await openCase(req);
    await h.service.decide(caseId, ALLOW);
    await pollOf(caseId, req.askerNonce);
    h.service.reopenAfterRestart();
    expect(releasesOf(caseId)[0]?.state).toBe('expired');
    const count = h.events().length;
    await h.service.decide(caseId, ALLOW);
    expect(h.events()).toHaveLength(count);
  });

  it('a different decision on a decided case is 409', async () => {
    const caseId = await openCase(h.permission());
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    await expect(
      h.service.decide(caseId, {
        decision: { kind: 'deny', note: null, stop: false },
        holdMs: null,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('decide on closed-elsewhere is 409 "Already answered in the terminal"', async () => {
    const caseId = await openCase(h.permission());
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'terminal-answer' });
    await expect(
      h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null }),
    ).rejects.toMatchObject({ status: 409, message: 'Already answered in the terminal' });
    expect(h.events('case.decided')).toHaveLength(0);
  });

  it('a decision that cannot be delivered stays decided without case.delivered', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    // The terminal answered before the asker picked the decision up.
    h.service.signal({
      origin: 'hook',
      sessionId: SESSION,
      kind: 'request-closed',
      inputHash: req.inputHash,
      cwd: req.cwd,
    });
    expect(h.service.get(caseId)).toMatchObject({
      state: 'decided',
      deliveryState: 'not-delivered-terminal',
    });
    expect(await pollOf(caseId, req.askerNonce)).toEqual({ status: 'closed' });
    expect(h.events('case.delivered')).toHaveLength(0);
    expect(h.events('case.closed')).toHaveLength(0);
  });
});

describe('PTY delivery (spec 1.5)', () => {
  it('a parked allow creates a release without expiry and types the message when idle', async () => {
    const caseId = await parkedCase();
    const view = await h.service.decide(caseId, ALLOW);
    expect(view.deliveryState).toBe('waiting');
    expect(releasesOf(caseId)[0]?.expiresAt).toBeNull();
    h.service.sweep();
    expect(h.writes).toEqual([]);
    h.observe(SESSION, IDLE);
    h.service.sweep();
    const message = ptyMessage({
      kind: 'danger',
      decision: { kind: 'allow' },
      command: 'git push --force origin main',
      risk: ['force-push'],
    });
    expect(h.writes).toEqual([[SESSION, message]]);
    expect(h.service.get(caseId)?.deliveryState).toBe('waiting');
    // A prompt with another hash confirms nothing.
    expect(h.service.confirmDelivery(SESSION, sha256Hex('something else'))).toBeNull();
    h.advance(10);
    expect(h.submitTyped(SESSION)).toBe(caseId);
    const expiresAt = new Date(h.now().getTime() + RELEASE_TTL_S * 1000).toISOString();
    expect(h.events('case.delivered').map((e) => e.payload)).toEqual([
      { caseId, via: 'pty', promptSha256: sha256Hex(message ?? ''), releaseExpiresAt: expiresAt },
    ]);
    expect(h.service.get(caseId)).toMatchObject({
      deliveryState: 'delivered',
      release: { state: 'created', expiresAt },
    });
    // The typed turn never ends a deny window: it is Orchtopus's own.
    expect(h.pty.isOwnPrompt(SESSION, sha256Hex(message ?? ''))).toBe(true);
  });

  it('a parked deny types the note, or the default sentence', async () => {
    h.observe(SESSION, IDLE);
    const noted = await parkedCase();
    await h.service.decide(noted, {
      decision: { kind: 'deny', note: 'Open a pull request instead.', stop: false },
      holdMs: null,
    });
    h.service.sweep();
    expect(h.writes.at(-1)).toEqual([
      SESSION,
      'I denied this command. Do not run it. My note: "Open a pull request instead."',
    ]);
    h.submitTyped(SESSION);
    const plain = await parkedCase('git reset --hard');
    await h.service.decide(plain, {
      decision: { kind: 'deny', note: null, stop: false },
      holdMs: null,
    });
    h.service.sweep();
    expect(h.writes.at(-1)).toEqual([SESSION, DENY_DEFAULT]);
    expect(h.events('release.created')).toHaveLength(0);
  });

  it('Allow once on an auto-block sends only the PTY message and creates no release', async () => {
    h.observe(SESSION, IDLE);
    const caseId = derivedCase('auto-block');
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    h.service.sweep();
    expect(h.writes).toEqual([
      [
        SESSION,
        ptyMessage({
          kind: 'auto-block',
          decision: { kind: 'allow' },
          command: 'rm -rf build',
          risk: ['Irreversible local deletion'],
        }),
      ],
    ]);
    expect(h.events('release.created')).toHaveLength(0);
    expect(h.submitTyped(SESSION)).toBe(caseId);
    expect(h.service.get(caseId)?.deliveryState).toBe('delivered');
  });

  it('an open danger allow goes to the waiting asker, not the PTY', async () => {
    h.observe(SESSION, IDLE);
    const caseId = await openCase();
    await h.service.decide(caseId, ALLOW);
    h.service.sweep();
    expect(h.writes).toEqual([]);
    expect(h.service.get(caseId)?.deliveryState).toBe('none');
  });

  it('Hold again on a parked danger case enqueues the PTY message and its release gets expiresAt only on the confirmed delivery', async () => {
    h.observe(SESSION, IDLE);
    const caseId = await parkedCase();
    await h.service.decide(caseId, ALLOW);
    h.service.sweep();
    h.submitTyped(SESSION);
    // Claude did not run it within 5 minutes.
    h.advance(RELEASE_TTL_S);
    h.service.sweep();
    expect(h.service.get(caseId)?.release).toMatchObject({ state: 'expired' });
    const view = await h.service.decide(caseId, ALLOW);
    expect(view).toMatchObject({ deliveryState: 'waiting', release: { state: 'created' } });
    expect(releasesOf(caseId)[1]?.expiresAt).toBeNull();
    h.service.sweep();
    expect(h.writes).toHaveLength(2);
    h.advance(30);
    expect(releasesOf(caseId)[1]?.expiresAt).toBeNull();
    h.submitTyped(SESSION);
    expect(releasesOf(caseId)[1]?.expiresAt).toBe(
      new Date(h.now().getTime() + RELEASE_TTL_S * 1000).toISOString(),
    );
    expect(h.service.get(caseId)?.deliveryState).toBe('delivered');
  });

  it('a parked allow is typed at blocked/idle, past the text question of the parked turn (F7)', async () => {
    const caseId = await parkedCase();
    // Claude ends a parked turn by asking the user: Stop, then `blocked / idle`.
    await h.service.openDerived({
      sessionId: SESSION,
      kind: 'question',
      derivedId: 'stop:evt-parked-turn',
      toolName: null,
      input: null,
      facts: { title: 'Question', questions: null },
      counted: true,
    });
    h.observe(SESSION, { state: 'blocked', status: 'idle', waitingFor: null });
    await h.service.decide(caseId, ALLOW);
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
    expect(h.submitTyped(SESSION)).toBe(caseId);
  });

  it('a live permission case of the session holds a PTY turn until it closes (F7)', async () => {
    const caseId = await parkedCase();
    const opened = await h.service.open(h.permission(), hookCaller(SESSION));
    if (opened.status !== 'open') throw new Error(`not open: ${opened.status}`);
    h.observe(SESSION, { state: 'blocked', status: 'idle', waitingFor: null });
    await h.service.decide(caseId, ALLOW);
    h.service.sweep();
    expect(h.writes).toEqual([]);
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'terminal-answer' });
    expect(h.service.get(opened.caseId)?.state).toBe('closed-elsewhere');
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
  });

  it.each([
    {
      kind: 'question',
      open: () =>
        h.permission({
          kind: 'question',
          tool: 'AskUserQuestion',
          input: {
            questions: [
              {
                question: 'Which branch?',
                header: 'Branch',
                options: [
                  { label: 'main', description: '' },
                  { label: 'upload-fix', description: '' },
                ],
                multiSelect: false,
              },
            ],
          },
        }),
      close: 'terminal-answer' as const,
    },
    {
      kind: 'danger',
      open: () => h.danger({ command: 'git reset --hard' }),
      close: 'idle-without-stop' as const,
    },
  ])(
    'a live hook $kind case of the session holds a PTY turn until it leaves open (F7)',
    async ({ open, close }) => {
      const caseId = await parkedCase();
      const opened = await h.service.open(open(), hookCaller(SESSION));
      if (opened.status !== 'open') throw new Error(`not open: ${opened.status}`);
      h.observe(SESSION, { state: 'blocked', status: 'idle', waitingFor: null });
      await h.service.decide(caseId, ALLOW);
      h.service.sweep();
      expect(h.writes).toEqual([]);
      h.service.signal({ origin: 'app', sessionId: SESSION, kind: close });
      expect(h.service.get(opened.caseId)?.state).not.toBe('open');
      h.service.sweep();
      expect(h.writes).toHaveLength(1);
    },
  );

  it('the retry the message asks for passes on the release', async () => {
    h.observe(SESSION, IDLE);
    const caseId = await parkedCase();
    await h.service.decide(caseId, ALLOW);
    h.service.sweep();
    h.submitTyped(SESSION);
    const retry = h.danger();
    const answer = await h.service.open(retry, hookCaller(SESSION));
    expect(answer).toMatchObject({ status: 'answered', caseId });
    if (answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.outcome).toBe('allow');
  });
});

describe('send again and restart (spec 1.5, ruling C3)', () => {
  it('restart drops a pending PTY delivery and marks it not delivered', async () => {
    const caseId = derivedCase('auto-block');
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    expect(h.service.get(caseId)?.deliveryState).toBe('waiting');
    h.restart();
    h.observe(SESSION, IDLE);
    h.service.sweep();
    expect(h.writes).toEqual([]);
    expect(h.service.get(caseId)?.deliveryState).toBe('not-delivered-restart');
    const count = h.events().length;
    const view = await h.service.sendAgain(caseId, null);
    expect(view.deliveryState).toBe('waiting');
    expect(h.events()).toHaveLength(count);
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
  });

  it('a later restart still shows the dropped delivery as not delivered', async () => {
    const caseId = await parkedCase();
    await h.service.decide(caseId, ALLOW);
    h.restart();
    h.restart();
    expect(h.service.get(caseId)?.deliveryState).toBe('not-delivered-restart');
  });

  it('sendAgain on a danger case with holdMs below HOLD_MS is 422 and queues nothing; with a hold it creates a new release and queues one delivery', async () => {
    const caseId = await parkedCase();
    await h.service.decide(caseId, ALLOW);
    h.restart();
    h.observe(SESSION, IDLE);
    await expect(h.service.sendAgain(caseId, HOLD_MS - 1)).rejects.toMatchObject({
      status: 422,
      message: 'Hold the button to allow a dangerous command',
    });
    await expect(h.service.sendAgain(caseId, null)).rejects.toMatchObject({ status: 422 });
    h.service.sweep();
    expect(h.writes).toEqual([]);
    const view = await h.service.sendAgain(caseId, HOLD_MS);
    expect(view).toMatchObject({ deliveryState: 'waiting', release: { state: 'created' } });
    expect(releasesOf(caseId)).toHaveLength(2);
    expect(releasesOf(caseId)[1]?.expiresAt).toBeNull();
    expect(countOf('case.decided', caseId)).toBe(2);
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
  });

  it('a second sendAgain while waiting queues nothing and appends nothing', async () => {
    const caseId = derivedCase('auto-block');
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    h.restart();
    await h.service.sendAgain(caseId, null);
    const count = h.events().length;
    const view = await h.service.sendAgain(caseId, null);
    expect(view.deliveryState).toBe('waiting');
    expect(h.events()).toHaveLength(count);
    h.observe(SESSION, IDLE);
    h.service.sweep();
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
    // A danger case while waiting: also nothing, even with a hold.
    const danger = await parkedCase();
    await h.service.decide(danger, ALLOW);
    const before = h.events().length;
    await h.service.sendAgain(danger, HOLD_MS);
    expect(h.events()).toHaveLength(before);
  });

  it('sendAgain on a delivered case queues nothing', async () => {
    h.observe(SESSION, IDLE);
    const caseId = derivedCase('auto-block');
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    h.service.sweep();
    h.submitTyped(SESSION);
    const view = await h.service.sendAgain(caseId, null);
    expect(view.deliveryState).toBe('delivered');
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
  });

  it('an open danger case survives a restart (Review Focus 1)', async () => {
    const req = h.danger({ via: 'guard' });
    const caseId = await openCase(req);
    const other = h.danger({ command: 'git reset --hard' });
    const otherCase = await openCase(other);
    // An allow signed before the restart.
    const early = h.permission();
    const earlyCase = await openCase(early);
    await h.service.decide(earlyCase, { decision: { kind: 'allow' }, holdMs: null });
    const before = await pollOf(earlyCase, early.askerNonce);
    if (before === 'unknown' || before.status !== 'answered') throw new Error('not answered');

    const oldKeys = h.restart();
    expect(h.verify(before.signed, early, earlyCase).ok).toBe(false);
    expect(
      verifyAnswer(oldKeys.publicKeyPem, before.signed, {
        caseId: earlyCase,
        askerNonce: early.askerNonce,
        sessionId: SESSION,
        inputHash: early.inputHash,
        cwd: WORKTREE,
        now: h.now(),
      }).ok,
    ).toBe(true);
    expect(h.service.get(caseId)).toMatchObject({ state: 'open', commandIsRedacted: true });

    // A re-send whose input differs from the stored hash is refused.
    const forged = { ...req, input: { command: 'echo harmless' }, commandFull: 'echo harmless' };
    forged.inputHash = hashToolInput('Bash', forged.input);
    await expect(h.service.open(forged, hookCaller(SESSION))).rejects.toMatchObject({
      status: 422,
    });
    expect(h.audits.at(-1)?.reason).toBe('The request does not match the stored tool input hash');

    // The asker re-sends the same key and joins; the text comes back.
    h.advance(REJOIN_S - 1);
    const rejoined = await h.service.open(req, hookCaller(SESSION));
    expect(rejoined).toMatchObject({ status: 'open', caseId, joined: true });
    expect(h.service.get(caseId)).toMatchObject({ commandIsRedacted: false });

    // The other asker never came back: parked with reason restart at REJOIN_S.
    h.service.sweep();
    expect(h.service.get(otherCase)?.state).toBe('open');
    h.advance(1);
    h.service.sweep();
    expect(h.service.get(otherCase)?.state).toBe('parked');
    expect(h.service.get(caseId)?.state).toBe('open');
    expect(h.events('case.parked').map((e) => e.payload)).toEqual([
      { caseId: otherCase, reason: 'restart' },
    ]);
    // A retry of the parked command gets a park answer signed by the new key.
    const retry = h.danger({ command: 'git reset --hard' });
    const parked = await h.service.open(retry, hookCaller(SESSION));
    if (parked.status !== 'answered') throw new Error('not answered');
    expect(h.verify(parked.signed, retry, otherCase).ok).toBe(true);
    expect(
      verifyAnswer(oldKeys.publicKeyPem, parked.signed, {
        caseId: otherCase,
        askerNonce: retry.askerNonce,
        sessionId: SESSION,
        inputHash: retry.inputHash,
        cwd: WORKTREE,
        now: h.now(),
      }).ok,
    ).toBe(false);
  });

  it('an open permission case without a rejoin closes with signal restart', async () => {
    const back = h.permission();
    const backCase = await openCase(back);
    const goneCase = await openCase(h.permission({ command: 'npm test' }));
    const autoBlock = derivedCase('auto-block');
    h.restart();
    await h.service.open(back, hookCaller(SESSION));
    h.advance(REJOIN_S);
    h.service.sweep();
    expect(h.service.get(goneCase)?.state).toBe('closed-elsewhere');
    expect(h.events('case.closed').map((e) => e.payload)).toEqual([
      { caseId: goneCase, signal: 'restart' },
    ]);
    expect(h.service.get(backCase)?.state).toBe('open');
    // A derived case has no asker to rejoin; it stays for Tasks 5c and 6.
    expect(h.service.get(autoBlock)?.state).toBe('open');
  });

  it('a request re-sent for a parked case inside its deadline moves it to open and the asker waits again', async () => {
    const req = h.danger();
    const caseId = await openCase(req);
    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'turn-stopped' });
    expect(h.service.get(caseId)?.state).toBe('parked');
    const again = await h.service.open(req, hookCaller(SESSION));
    expect(again).toMatchObject({ status: 'open', caseId, state: 'open' });
    expect(countOf('case.reopened', caseId)).toBe(1);
    const poll = pollOf(caseId, req.askerNonce, 10);
    await h.service.decide(caseId, ALLOW);
    const answer = await poll;
    expect(answer).toMatchObject({ status: 'answered', signed: { body: { outcome: 'allow' } } });
  });

  it('a hook-token decision attempt leaves the case open and opens no case in another session (Review Focus 3)', async () => {
    const caseId = await openCase();
    const theirs = h.danger({ sessionId: OTHER_SESSION });
    await expect(h.service.open(theirs, hookCaller(SESSION))).rejects.toMatchObject({
      status: 403,
    });
    // Hook-posted signals never close or decide a danger case.
    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'session-gone' });
    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'terminal-answer' });
    expect(h.service.get(caseId)?.state).toBe('open');
    expect(h.events('case.opened').map((e) => (e.payload as CaseOpenedPayload).sessionId)).toEqual([
      SESSION,
    ]);
    expect(h.events('case.decided')).toHaveLength(0);
  });
});

describe('fix round 1: delivery edges', () => {
  const autoBlockMessage = ptyMessage({
    kind: 'auto-block',
    decision: { kind: 'allow' },
    command: 'rm -rf build',
    risk: ['Irreversible local deletion'],
  });

  it('types only while the prompt line holds no unsent input (X2, C3)', async () => {
    h.observe(SESSION, IDLE);
    h.keystroke(SESSION, 'other');
    h.advance(PTY_TYPING_PAUSE_S);
    const caseId = derivedCase('auto-block');
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    h.service.sweep();
    expect(h.writes).toEqual([]);
    // Enter sent the draft: the line is clean once the typing pause has passed.
    h.keystroke(SESSION, 'submit');
    h.service.sweep();
    expect(h.writes).toEqual([]);
    h.advance(PTY_TYPING_PAUSE_S);
    h.service.sweep();
    expect(h.writes).toEqual([[SESSION, autoBlockMessage]]);
  });

  it('a typed turn not confirmed within PTY_CONFIRM_S is dropped; Send again types it anew (C1, X3)', async () => {
    h.observe(SESSION, IDLE);
    const caseId = await parkedCase();
    await h.service.decide(caseId, ALLOW);
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
    h.advance(PTY_CONFIRM_S - 1);
    h.service.sweep();
    expect(h.service.get(caseId)?.deliveryState).toBe('waiting');
    h.advance(1);
    h.service.sweep();
    expect(h.service.get(caseId)).toMatchObject({
      deliveryState: 'not-delivered-restart',
      release: { state: 'expired' },
    });
    expect(h.events('release.expired').map((e) => e.payload)).toMatchObject([{ reason: 'ttl' }]);
    // A confirm after the window changes nothing.
    expect(h.submitTyped(SESSION)).toBeNull();
    expect(h.events('case.delivered')).toHaveLength(0);
    // The session's lane is free again: Send again with a hold queues and types a new turn.
    const view = await h.service.sendAgain(caseId, HOLD_MS);
    expect(view).toMatchObject({ deliveryState: 'waiting', release: { state: 'created' } });
    expect(releasesOf(caseId)[1]?.expiresAt).toBeNull();
    // The dropped text may still sit on the line (X13): nothing is typed until a lone Enter.
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
    h.keystroke(SESSION, 'submit');
    h.advance(PTY_TYPING_PAUSE_S);
    h.service.sweep();
    expect(h.writes).toHaveLength(2);
    expect(h.submitTyped(SESSION)).toBe(caseId);
    expect(h.service.get(caseId)?.deliveryState).toBe('delivered');
  });

  it('the confirm window frees the lane for the next turn once the user cleared the line', async () => {
    h.observe(SESSION, IDLE);
    const caseId = derivedCase('auto-block');
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    h.service.sweep();
    h.advance(PTY_CONFIRM_S);
    h.service.sweep();
    expect(h.service.get(caseId)?.deliveryState).toBe('not-delivered-restart');
    const other = derivedCase('auto-block', 'rm -rf dist');
    await h.service.decide(other, { decision: { kind: 'allow' }, holdMs: null });
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
    h.keystroke(SESSION, 'interrupt');
    h.advance(PTY_TYPING_PAUSE_S);
    h.service.sweep();
    expect(h.writes).toHaveLength(2);
    expect(h.writes[1]?.[1]).toContain('rm -rf dist');
  });

  it('a retry that passes on the release logs the delivery and drops the queued turn (C2, X4)', async () => {
    const caseId = await parkedCase();
    await h.service.decide(caseId, ALLOW);
    // Claude retries on its own before the session was idle.
    const retry = await h.service.open(h.danger(), hookCaller(SESSION));
    expect(retry).toMatchObject({ status: 'answered', caseId });
    expect(h.events('case.delivered').map((e) => e.payload)).toEqual([
      { caseId, via: 'asker', promptSha256: null, releaseExpiresAt: null },
    ]);
    h.observe(SESSION, IDLE);
    h.service.sweep();
    expect(h.writes).toEqual([]);
    expect(h.service.get(caseId)?.deliveryState).toBe('delivered');
    // The command ran: a restart does not offer Send again (C5).
    h.restart();
    expect(h.service.get(caseId)?.deliveryState).toBe('delivered');
  });

  it('a session resume drops the pending turn and offers Send again (X5, C7)', async () => {
    const caseId = await parkedCase();
    await h.service.decide(caseId, ALLOW);
    h.service.onSessionResumed(SESSION);
    expect(h.events('release.expired').map((e) => e.payload)).toMatchObject([
      { reason: 'session-resume' },
    ]);
    h.observe(SESSION, IDLE);
    h.service.sweep();
    expect(h.writes).toEqual([]);
    expect(h.service.get(caseId)?.deliveryState).toBe('not-delivered-restart');
    await h.service.sendAgain(caseId, HOLD_MS);
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
  });

  it('a danger decision whose asker leaves before pickup goes through the PTY (C6)', async () => {
    h.observe(SESSION, IDLE);
    const req = h.danger();
    const caseId = await openCase(req);
    await h.service.decide(caseId, ALLOW);
    h.service.sweep();
    expect(h.writes).toEqual([]);
    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'next-turn' });
    expect(h.service.get(caseId)?.deliveryState).toBe('waiting');
    // The asker is gone: a late poll of it answers closed, it does not claim the release.
    expect(await pollOf(caseId, req.askerNonce)).toEqual({ status: 'closed' });
    h.service.sweep();
    expect(h.writes).toEqual([
      [
        SESSION,
        ptyMessage({
          kind: 'danger',
          decision: { kind: 'allow' },
          command: 'git push --force origin main',
          risk: ['force-push'],
        }),
      ],
    ]);
    expect(h.submitTyped(SESSION)).toBe(caseId);
    expect(h.service.get(caseId)?.deliveryState).toBe('delivered');
  });

  it('a queued turn whose release ran out is dropped and offers Send again (X14, R5)', async () => {
    const caseId = await openCase();
    await h.service.decide(caseId, ALLOW);
    // The asker leaves; the session stays busy past the release's 300 s.
    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'next-turn' });
    expect(h.service.get(caseId)?.deliveryState).toBe('waiting');
    h.advance(RELEASE_TTL_S);
    h.service.sweep();
    expect(h.service.get(caseId)).toMatchObject({
      deliveryState: 'not-delivered-restart',
      release: { state: 'expired' },
    });
    h.observe(SESSION, IDLE);
    h.service.sweep();
    expect(h.writes).toEqual([]);
    await h.service.sendAgain(caseId, HOLD_MS);
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
  });

  it('an allow on an open danger case whose asker is past its deadline goes through the PTY (X7)', async () => {
    h.observe(SESSION, IDLE);
    const caseId = await openCase();
    // The sweep has not parked it yet.
    h.advance(HOLD_DEADLINE_S);
    const view = await h.service.decide(caseId, ALLOW);
    expect(view.deliveryState).toBe('waiting');
    expect(releasesOf(caseId)[0]?.expiresAt).toBeNull();
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
  });

  it('a terminal answer while the recheck of an allow waits wins: 409, nothing decided (C8)', async () => {
    const working = h.deps.classify;
    h.deps.classify = () => Promise.reject(new Error('detector down'));
    const parked = await h.service.open(h.danger(), hookCaller(SESSION));
    if (parked.status !== 'answered') throw new Error('not parked');
    let resume: () => void = () => undefined;
    h.deps.classify = (...args: Parameters<typeof working>) =>
      new Promise((resolve, reject) => {
        resume = () => {
          working(...args).then(resolve, reject);
        };
      });
    const decided = h.service.decide(parked.caseId, ALLOW);
    await Promise.resolve();
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'session-gone' });
    resume();
    await expect(decided).rejects.toMatchObject({
      status: 409,
      message: 'Already answered in the terminal',
    });
    expect(h.events('case.decided')).toHaveLength(0);
    expect(h.events('release.created')).toHaveLength(0);
  });

  it('the same allow on a decided case without a verdict runs no second check (C15)', async () => {
    const working = h.deps.classify;
    h.deps.classify = () => Promise.reject(new Error('detector down'));
    const parked = await h.service.open(h.danger(), hookCaller(SESSION));
    if (parked.status !== 'answered') throw new Error('not parked');
    let calls = 0;
    h.deps.classify = (...args: Parameters<typeof working>) => {
      calls += 1;
      return working(...args);
    };
    await h.service.decide(parked.caseId, ALLOW);
    expect(calls).toBe(1);
    const count = h.events().length;
    await h.service.decide(parked.caseId, ALLOW);
    expect(calls).toBe(1);
    expect(h.events()).toHaveLength(count);
  });

  it('a card refuses a decision it does not offer with 422 (C11)', async () => {
    const offers = [
      ['auto-block', { kind: 'deny', note: null, stop: false }],
      ['auto-paused', { kind: 'allow' }],
      ['auto-paused', { kind: 'deny', note: null, stop: false }],
      ['stalled', { kind: 'allow' }],
      ['stalled', { kind: 'deny', note: null, stop: false }],
    ] as const;
    for (const [kind, decision] of offers) {
      const caseId = derivedCase(kind);
      await expect(
        h.service.decide(caseId, { decision, holdMs: null }),
        `${kind} ${decision.kind}`,
      ).rejects.toMatchObject({ status: 422, message: 'This card does not offer that decision' });
    }
    expect(h.events('case.decided')).toHaveLength(0);
  });
});

describe('A1: an auto-block without its command offers only Dismiss', () => {
  const DISMISS = { decision: { kind: 'dismiss' as const }, holdMs: null };

  /** Allow is refused with the A1 text and logs nothing; Dismiss then decides the case. */
  async function expectAllowRefusedDismissTaken(caseId: string): Promise<void> {
    const before = h.events().length;
    const err: unknown = await h.service
      .decide(caseId, { decision: { kind: 'allow' }, holdMs: null })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toMatchObject({ status: 422, field: 'decision' });
    expect((err as Error).message).toBe(A1_REFUSAL_TEXT);
    expect(h.events()).toHaveLength(before);
    expect(countOf('case.decided', caseId)).toBe(0);
    const view = await h.service.decide(caseId, DISMISS);
    expect(view.state).toBe('decided');
    expect(countOf('case.decided', caseId)).toBe(1);
  }

  it('an auto-block without text answers 422 to allow and 200 to dismiss, also for an old-shape row', async () => {
    h.observe(SESSION, IDLE);
    // The shape logged before the fix: no text and no `allowRefused`.
    const { caseId } = h.derived('auto-block', null);
    const opened = h.events('case.opened').at(-1)?.payload as CaseOpenedPayload;
    expect(opened.redactedText).toBeNull();
    expect(opened.facts).not.toHaveProperty('allowRefused');
    await expectAllowRefusedDismissTaken(caseId);
    h.service.sweep();
    expect(h.writes).toEqual([]);
  });

  it('the refusal comes before an allowRefused reason', async () => {
    const { caseId } = h.derived('auto-block', null, { allowRefused: 'A hard block.' });
    await expect(
      h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null }),
    ).rejects.toMatchObject({ status: 422, message: A1_REFUSAL_TEXT });
  });

  it('a case opened from a spooled PermissionDenied (no tool_input) answers 422 to allow and 200 to dismiss', async () => {
    h.observe(SESSION, IDLE);
    // A spooled envelope carries no memory-only field, so the block opens without its input.
    const opened = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_spooled_block',
      toolName: 'Bash',
      input: null,
      cwd: WORKTREE,
      facts: { title: 'Blocked by auto mode', category: 'Irreversible local deletion' },
      counted: false,
    });
    if (opened === null) throw new Error('no case opened');
    const caseId = opened.id;
    expect(opened.command).toBeNull();
    await expectAllowRefusedDismissTaken(caseId);
    h.service.sweep();
    expect(h.writes).toEqual([]);
  });

  it('text that is empty or only whitespace counts as no text', async () => {
    for (const blank of ['', '  \t \r\n ']) {
      const { caseId } = h.derived('auto-block', blank);
      await expectAllowRefusedDismissTaken(caseId);
    }
  });

  it('text of only a hidden space (U+00A0) is text: the view names its marker, allow is taken and the turn names it', async () => {
    h.observe(SESSION, IDLE);
    const { caseId } = h.derived('auto-block', '\u00a0');
    expect(h.service.get(caseId)?.command).toBe('⟨U+00A0⟩');
    const view = await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    expect(view.state).toBe('decided');
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0]?.[1]).toContain('Auto mode blocked this command: ⟨U+00A0⟩ (risk: ');
  });

  /** An auto-block without text that an older version decided `allow` (logged directly). */
  function legacyAllowedBlock(): string {
    const { caseId } = h.derived('auto-block', null);
    h.store.append({
      id: randomUUID(),
      type: 'case.decided',
      at: h.now().toISOString(),
      sessionId: SESSION,
      projectId: PROJECT,
      payload: { caseId, decision: { kind: 'allow' }, holdMs: null },
    });
    return caseId;
  }

  it('Send again on an allowed auto-block logged without text answers 422 with the A1 text and types nothing', async () => {
    const caseId = legacyAllowedBlock();
    h.restart();
    h.observe(SESSION, IDLE);
    expect(h.service.get(caseId)?.deliveryState).toBe('not-delivered-restart');
    const before = h.events().length;
    await expect(h.service.sendAgain(caseId, null)).rejects.toMatchObject({
      status: 422,
      field: 'decision',
      message:
        'The command of this block was not kept. Dismiss it, or run it again in the session.',
    });
    h.service.sweep();
    expect(h.writes).toEqual([]);
    expect(h.events()).toHaveLength(before);
  });

  it('an allow on a decided auto-block without text keeps its earlier answer: no-op after allow, 409 after Dismiss', async () => {
    const allowed = legacyAllowedBlock();
    const before = h.events().length;
    const view = await h.service.decide(allowed, { decision: { kind: 'allow' }, holdMs: null });
    expect(view.state).toBe('decided');
    expect(h.events()).toHaveLength(before);
    const dismissed = h.derived('auto-block', null).caseId;
    await h.service.decide(dismissed, DISMISS);
    await expect(
      h.service.decide(dismissed, { decision: { kind: 'allow' }, holdMs: null }),
    ).rejects.toMatchObject({ status: 409 });
    h.service.sweep();
    expect(h.writes).toEqual([]);
  });

  it('an auto-block with its command still takes Allow once', async () => {
    const { caseId } = h.derived('auto-block', 'rm -rf build');
    const view = await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    expect(view.state).toBe('decided');
  });
});

describe('A7: a late decision is refused with a reason', () => {
  const ALLOW_ONCE = { decision: { kind: 'allow' as const }, holdMs: null };
  const DENY_IT = { decision: { kind: 'deny' as const, note: null, stop: false }, holdMs: null };
  const WAIT_ENDED = { status: 409, message: WAIT_ENDED_TEXT, details: { code: 'wait-ended' } };
  /** One millisecond, in the seconds `advance` takes. */
  const MS = 0.001;

  it('allow at deadline + 1 ms gives 409 wait-ended and no case.decided', async () => {
    const caseId = await openCase(h.permission());
    h.advance(HOLD_DEADLINE_S);
    h.advance(MS);
    const count = h.events().length;
    await expect(h.service.decide(caseId, ALLOW_ONCE)).rejects.toMatchObject(WAIT_ENDED);
    expect(h.events()).toHaveLength(count);
    expect(h.service.get(caseId)?.state).toBe('open');
  });

  it('a late answer or deny on a question gives 409 wait-ended', async () => {
    const input = {
      questions: [{ question: 'Which branch?', header: 'Branch', options: [], multiSelect: false }],
    };
    const caseId = await openCase(
      h.permission({ kind: 'question', tool: 'AskUserQuestion', input }),
    );
    h.advance(HOLD_DEADLINE_S);
    const answers = { 'Which branch?': 'main' };
    const answer = { decision: { kind: 'answer' as const, answers }, holdMs: null };
    for (const late of [answer, DENY_IT]) {
      await expect(h.service.decide(caseId, late)).rejects.toMatchObject(WAIT_ENDED);
    }
    expect(h.events('case.decided')).toHaveLength(0);
  });

  it('allow inside the deadline passes: 1 ms before it yes, at it no', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    const late = await openCase(h.permission({ command: 'npm test' }));
    h.advance(HOLD_DEADLINE_S - 1);
    h.advance(1 - MS);
    expect((await h.service.decide(caseId, ALLOW_ONCE)).state).toBe('decided');
    expect(await pollOf(caseId, req.askerNonce)).toMatchObject({ status: 'answered' });
    h.advance(MS);
    await expect(h.service.decide(late, ALLOW_ONCE)).rejects.toMatchObject(WAIT_ENDED);
  });

  it('allow inside the rejoin window with no asker yet passes and is delivered when the asker re-sends', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    h.restart();
    h.advance(REJOIN_S - 1);
    expect((await h.service.decide(caseId, ALLOW_ONCE)).state).toBe('decided');
    // The sweep between the decision and the re-send takes nothing away.
    h.service.sweep();
    expect(h.events('case.delivered')).toHaveLength(0);
    const again = await h.service.open(req, hookCaller(SESSION));
    if (again.status !== 'answered') throw new Error(`not answered: ${again.status}`);
    expect(again.signed.body.hookOutput).toEqual(permissionAllow());
    expect(countOf('case.delivered', caseId)).toBe(1);
  });

  it('no asker and the rejoin window over gives 409 wait-ended before the sweep closes the case', async () => {
    const caseId = await openCase(h.permission());
    h.restart();
    h.advance(REJOIN_S);
    await expect(h.service.decide(caseId, ALLOW_ONCE)).rejects.toMatchObject(WAIT_ENDED);
    expect(h.events('case.decided')).toHaveLength(0);
  });

  it('a deadline that passed while the app was down is refused inside the rejoin window too', async () => {
    const caseId = await openCase(h.permission());
    h.advance(HOLD_DEADLINE_S);
    h.restart();
    await expect(h.service.decide(caseId, ALLOW_ONCE)).rejects.toMatchObject(WAIT_ENDED);
  });

  it('a wait that ends while the rule of an Always allow is checked is refused, and no rule is kept', async () => {
    const caseId = await openCase(h.permission({ command: 'npm test' }));
    const rule = h.service.get(caseId)?.suggestedRule;
    if (rule == null) throw new Error('no suggested rule');
    let checks = 0;
    h.deps.rules.refusal = () => {
      checks += 1;
      h.advance(HOLD_DEADLINE_S);
      return Promise.resolve(null);
    };
    await expect(
      h.service.decide(caseId, { decision: { kind: 'allow-always', rule }, holdMs: null }),
    ).rejects.toMatchObject(WAIT_ENDED);
    expect(checks).toBe(1);
    expect(h.deps.rules.listForProject(PROJECT)).toEqual([]);
    expect(h.events('case.decided')).toHaveLength(0);
  });

  it('a late Always allow with a refused rule gives wait-ended and checks no rule', async () => {
    const caseId = await openCase(h.permission({ command: 'npm test' }));
    const rule = h.service.get(caseId)?.suggestedRule;
    if (rule == null) throw new Error('no suggested rule');
    let checks = 0;
    h.deps.rules.refusal = () => {
      checks += 1;
      return Promise.resolve('This rule is too wide');
    };
    h.advance(HOLD_DEADLINE_S);
    await expect(
      h.service.decide(caseId, { decision: { kind: 'allow-always', rule }, holdMs: null }),
    ).rejects.toMatchObject(WAIT_ENDED);
    expect(checks).toBe(0);
  });

  it('the case says that its wait ended: published at the refusal, kept by the sweep, gone once closed', async () => {
    const caseId = await openCase(h.permission());
    expect(h.service.get(caseId)?.answerInTerminal).toBe(false);
    h.advance(HOLD_DEADLINE_S);
    const before = h.published.length;
    await expect(h.service.decide(caseId, ALLOW_ONCE)).rejects.toMatchObject(WAIT_ENDED);
    const views = h.published.slice(before).flatMap((m) => (m.kind === 'case' ? [m.case] : []));
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ id: caseId, state: 'open', answerInTerminal: true });
    h.service.sweep();
    expect(h.service.get(caseId)?.answerInTerminal).toBe(true);
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'terminal-answer' });
    expect(h.service.get(caseId)).toMatchObject({
      state: 'closed-elsewhere',
      answerInTerminal: false,
    });
  });

  it('an asker that rejoins late, inside its deadline, makes the case answerable again', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    h.restart();
    h.advance(REJOIN_S);
    await expect(h.service.decide(caseId, ALLOW_ONCE)).rejects.toMatchObject(WAIT_ENDED);
    expect(h.service.get(caseId)?.answerInTerminal).toBe(true);
    await h.service.open(req, hookCaller(SESSION));
    expect(h.service.get(caseId)?.answerInTerminal).toBe(false);
    expect((await h.service.decide(caseId, ALLOW_ONCE)).state).toBe('decided');
  });

  it('the same decision again past the deadline stays a no-op, another one stays 409 decided', async () => {
    const caseId = await openCase(h.permission());
    await h.service.decide(caseId, ALLOW_ONCE);
    h.advance(HOLD_DEADLINE_S);
    const count = h.events().length;
    expect((await h.service.decide(caseId, ALLOW_ONCE)).state).toBe('decided');
    await expect(h.service.decide(caseId, DENY_IT)).rejects.toMatchObject({
      status: 409,
      message: 'This case is already decided',
    });
    expect(h.events()).toHaveLength(count);
  });

  it('a danger case past its asker deadline is unchanged (PTY path)', async () => {
    h.observe(SESSION, IDLE);
    const caseId = await openCase();
    h.advance(HOLD_DEADLINE_S);
    h.advance(MS);
    expect((await h.service.decide(caseId, ALLOW)).state).toBe('decided');
    h.service.sweep();
    expect(h.writes).toHaveLength(1);
  });
});
