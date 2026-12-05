import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReleaseExpiredPayload } from '../../shared/events';
import { hashToolInput } from '../../shared/hash';
import type { ParkRecord } from '../../shared/park-record';
import { hookCaller } from '../api/testing';
import { getRelease } from '../store/projections';
import { HOLD_MS, RELEASE_TTL_S } from '../timings';
import { createCaseService } from './case-service';
import { createReleases, type Releases } from './releases';
import {
  makeCaseHarness,
  nonce,
  OTHER_SESSION,
  OTHER_WORKTREE,
  SESSION,
  WORKTREE,
  type CaseHarness,
} from './testing';

let h: CaseHarness;
/** A releases module started with the harness, so its run includes every release of a test. */
let rel: Releases;

beforeEach(() => {
  h = makeCaseHarness();
  rel = createReleases({ store: h.store, clock: h.now });
});

afterEach(() => {
  h.close();
});

const caller = hookCaller(SESSION);
const signal = new AbortController().signal;

async function openCase(req = h.danger()): Promise<string> {
  const opened = await h.service.open(req, hookCaller(req.sessionId));
  if (opened.status !== 'open') throw new Error(`not open: ${opened.status}`);
  return opened.caseId;
}

function releaseIds(): string[] {
  return h.events('release.created').map((e) => (e.payload as { releaseId: string }).releaseId);
}

async function pollOnce(caseId: string, askerNonce: string) {
  return h.service.poll(caseId, { sessionId: SESSION, nonce: askerNonce, waitSeconds: 0 }, signal);
}

describe('releases (spec 1.4, 2.3)', () => {
  it('pins the timings: a release lives 300 s, a hold lasts 1000 ms', () => {
    expect(RELEASE_TTL_S).toBe(300);
    expect(HOLD_MS).toBe(1000);
  });

  it('the first asker that presents a toolUseId claims it (release.used) and binds it to that id; the same id passes again (guard, then check); another id is refused and opens a new case', async () => {
    const guard = h.danger({ via: 'guard' });
    const caseId = await openCase(guard);
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: 1000 });
    const answer = await pollOnce(caseId, guard.askerNonce);
    if (answer === 'unknown' || answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.outcome).toBe('allow');
    expect(h.events('release.used').map((e) => e.payload)).toEqual([
      { releaseId: releaseIds()[0], usedBy: guard.toolUseId, via: 'guard' },
    ]);
    // The check line of the same call.
    const check = { ...guard, via: 'helper' as const, askerNonce: nonce() };
    const passed = await h.service.open(check, caller);
    expect(passed).toMatchObject({ status: 'answered', caseId });
    expect(h.events('release.used')).toHaveLength(1);
    // Another call with the same input.
    const other = await h.service.open(h.danger(), caller);
    expect(other).toMatchObject({ status: 'open', joined: false });
    expect(h.events('case.opened')).toHaveLength(2);
  });

  it('a used release passes the same call only within 300 s of its use (X2)', async () => {
    const guard = h.danger({ via: 'guard' });
    const caseId = await openCase(guard);
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    await pollOnce(caseId, guard.askerNonce);
    h.advance(299);
    const check = { ...guard, via: 'helper' as const, askerNonce: nonce() };
    expect(await h.service.open(check, caller)).toMatchObject({ status: 'answered', caseId });
    h.advance(1);
    const late = { ...check, askerNonce: nonce() };
    expect(await h.service.open(late, caller)).toMatchObject({ status: 'open', caseId });
  });

  it('a restart and a resume also expire a used release (X2)', async () => {
    for (const end of ['restart', 'resume'] as const) {
      const guard = h.danger({ via: 'guard', command: `git push --force origin ${end}` });
      const caseId = await openCase(guard);
      await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
      await pollOnce(caseId, guard.askerNonce);
      if (end === 'restart') h.service.reopenAfterRestart();
      else h.service.onSessionResumed(SESSION);
      const releaseId = releaseIds().at(-1) ?? '';
      expect(getRelease(h.store.db, releaseId)?.state, end).toBe('expired');
      const check = { ...guard, via: 'helper' as const, askerNonce: nonce() };
      expect(await h.service.open(check, caller), end).toMatchObject({ status: 'open' });
    }
  });

  it('releases of the last app run never pass, whatever the startup wiring did (X3)', async () => {
    const caseId = await openCase();
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    h.advance(1);
    // A new app run on the same log, without reopenAfterRestart.
    const next = createCaseService(h.deps);
    const retry = h.danger();
    expect(await next.open(retry, caller)).toMatchObject({ status: 'open', joined: false });
    expect(h.events('release.used')).toHaveLength(0);
  });

  it('each case answers with its own release, in both orders (C4)', async () => {
    for (const order of ['a-first', 'b-first'] as const) {
      const command = `git push --force origin ${order}`;
      const a = h.danger({ command });
      const b = h.danger({ command });
      const caseA = await openCase(a);
      const caseB = await openCase(b);
      const first = order === 'a-first' ? caseA : caseB;
      const second = order === 'a-first' ? caseB : caseA;
      await h.service.decide(first, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
      await h.service.decide(second, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
      for (const [caseId, req] of [
        [caseA, a],
        [caseB, b],
      ] as const) {
        const answer = await pollOnce(caseId, req.askerNonce);
        expect(answer, `${order} ${caseId === caseA ? 'A' : 'B'}`).toMatchObject({
          status: 'answered',
          signed: { body: { outcome: 'allow', caseId } },
        });
      }
    }
  });

  it('a danger asker without a toolUseId never uses a release', async () => {
    const caseId = await openCase();
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    const answer = await h.service.open(h.danger({ toolUseId: null }), caller);
    expect(answer.status).toBe('open');
    expect(h.events('release.used')).toHaveLength(0);
  });

  it('a release created while the asker waits expires 300 s after creation', async () => {
    const caseId = await openCase();
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    const created = h.now().getTime();
    const release = getRelease(h.store.db, releaseIds()[0] ?? '');
    expect(release?.expiresAt).toBe(new Date(created + 300_000).toISOString());
    const query = {
      sessionId: SESSION,
      inputHash: release?.inputHash ?? '',
      cwd: release?.cwd ?? '',
      toolUseId: 'toolu_later',
    };
    h.advance(299);
    expect(rel.find(query)?.id).toBe(release?.id);
    h.advance(2);
    expect(rel.find(query)).toBeUndefined();
    const retry = await h.service.open(h.danger(), caller);
    expect(retry).toMatchObject({ status: 'open', joined: false });
  });

  it("a parked case's release has no expiry until the PTY delivery is confirmed, then 300 s", async () => {
    const caseId = await openCase();
    h.store.append({
      id: randomUUID(),
      type: 'case.parked',
      at: h.now().toISOString(),
      payload: { caseId, reason: 'deadline' },
    });
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    const release = getRelease(h.store.db, releaseIds()[0] ?? '');
    expect(release?.expiresAt).toBeNull();
    const query = {
      sessionId: SESSION,
      inputHash: release?.inputHash ?? '',
      cwd: release?.cwd ?? '',
      toolUseId: null,
    };
    h.advance(3600);
    expect(rel.find(query)?.id).toBe(release?.id);
    // Task 5b confirms the delivery by the typed prompt's hash and logs case.delivered.
    const deliveredAt = h.now();
    h.store.append({
      id: randomUUID(),
      type: 'case.delivered',
      at: deliveredAt.toISOString(),
      payload: {
        caseId,
        via: 'pty',
        promptSha256: 'a'.repeat(64),
        releaseExpiresAt: rel.expiryFrom(deliveredAt),
      },
    });
    h.advance(RELEASE_TTL_S - 1);
    expect(rel.find(query)?.id).toBe(release?.id);
    h.advance(2);
    expect(rel.find(query)).toBeUndefined();
  });

  it('onSessionResumed expires the session releases with reason session-resume', async () => {
    const mine = await openCase();
    const theirs = await openCase(h.danger({ sessionId: OTHER_SESSION, cwd: OTHER_WORKTREE }));
    await h.service.decide(mine, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    await h.service.decide(theirs, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    const [mineRelease, theirRelease] = releaseIds();
    h.service.onSessionResumed(SESSION);
    expect(h.events('release.expired').map((e) => e.payload)).toEqual([
      { releaseId: mineRelease ?? '', reason: 'session-resume' } satisfies ReleaseExpiredPayload,
    ]);
    expect(getRelease(h.store.db, theirRelease ?? '')?.state).toBe('created');
    expect(h.service.get(mine)?.release).toMatchObject({ state: 'expired' });
  });

  it('a decided danger allow is expired after reopenAfterRestart, and a new hold creates a new release', async () => {
    const used = h.danger({ via: 'guard' });
    const usedCase = await openCase(used);
    await h.service.decide(usedCase, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    await pollOnce(usedCase, used.askerNonce);
    const caseId = await openCase(h.danger({ command: 'git reset --hard' }));
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    const [usedRelease, unusedRelease] = releaseIds();
    h.service.reopenAfterRestart();
    const expired = h.events('release.expired').map((e) => e.payload);
    expect(expired).toHaveLength(2);
    expect(expired).toEqual(
      expect.arrayContaining([
        { releaseId: usedRelease, reason: 'restart' },
        { releaseId: unusedRelease, reason: 'restart' },
      ]),
    );
    expect(h.service.get(caseId)).toMatchObject({
      state: 'decided',
      release: { state: 'expired' },
    });
    // A short press is no hold.
    await expect(
      h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: 999 }),
    ).rejects.toMatchObject({
      status: 422,
      message: 'Hold the button to allow a dangerous command',
    });
    const view = await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: 1000 });
    expect(h.events('case.decided')).toHaveLength(3);
    expect(releaseIds()).toHaveLength(3);
    expect(view.release).toMatchObject({ state: 'created' });
    // The same allow while the new release is created appends nothing.
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    expect(releaseIds()).toHaveLength(3);
  });

  it('a new hold also works on a release past its expiry that no sweep has marked yet (S1)', async () => {
    const caseId = await openCase();
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    h.advance(RELEASE_TTL_S);
    expect(h.service.get(caseId)?.release).toMatchObject({ state: 'expired' });
    expect(getRelease(h.store.db, releaseIds()[0] ?? '')?.state).toBe('created');
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    expect(releaseIds()).toHaveLength(2);
    expect(h.service.get(caseId)?.release).toMatchObject({ state: 'created' });
  });

  it('a planted park record whose text does not match its hash never passes on its release (X1)', async () => {
    const record: ParkRecord = {
      v: 1,
      id: `park-${nonce()}`,
      at: h.now().toISOString(),
      sessionId: SESSION,
      cwd: WORKTREE,
      tool: 'Bash',
      toolUseId: `toolu_${nonce()}`,
      inputHash: hashToolInput('Bash', { command: 'git push --force' }),
      commandRedacted: 'npm test',
      ruleIds: [],
      source: 'helper',
      reason: 'deadline',
    };
    h.service.importParked([record]);
    await h.service.decide(`parked-${record.id}`, {
      decision: { kind: 'allow' },
      holdMs: HOLD_MS,
    });
    const retry = h.danger({ input: { command: 'git push --force' }, commandFull: null });
    const answer = await h.service.open(retry, caller);
    expect(answer).toMatchObject({ status: 'open', joined: false });
    expect(h.events('release.used')).toHaveLength(0);
    expect(h.audits.map((a) => a.reason)).toEqual([
      'The parked record text does not match the call; its release is not used',
    ]);
    expect(h.events('audit.refused')).toHaveLength(1);
  });
});
