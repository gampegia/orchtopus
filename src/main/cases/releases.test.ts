import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReleaseExpiredPayload } from '../../shared/events';
import { hookCaller } from '../api/testing';
import { getRelease } from '../store/projections';
import { HOLD_MS, RELEASE_TTL_S } from '../timings';
import { createReleases } from './releases';
import {
  makeCaseHarness,
  OTHER_SESSION,
  OTHER_WORKTREE,
  SESSION,
  type CaseHarness,
} from './testing';

let h: CaseHarness;

beforeEach(() => {
  h = makeCaseHarness();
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

function releases(): ReturnType<typeof createReleases> {
  return createReleases({ store: h.store, clock: h.now });
}

describe('releases (spec 1.4, 2.3)', () => {
  it('the first asker that presents a toolUseId claims it (release.used) and binds it to that id; the same id passes again (guard, then check); another id is refused and opens a new case', async () => {
    const guard = h.danger({ via: 'guard' });
    const caseId = await openCase(guard);
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    const answer = await h.service.poll(
      caseId,
      { sessionId: SESSION, nonce: guard.askerNonce, waitSeconds: 0 },
      signal,
    );
    if (answer === 'unknown' || answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.outcome).toBe('allow');
    expect(h.events('release.used').map((e) => e.payload)).toEqual([
      { releaseId: releaseIds()[0], usedBy: guard.toolUseId, via: 'guard' },
    ]);
    // The check line of the same call.
    const check = { ...guard, via: 'helper' as const, askerNonce: randomUUID() };
    const passed = await h.service.open(check, caller);
    expect(passed).toMatchObject({ status: 'answered', caseId });
    expect(h.events('release.used')).toHaveLength(1);
    // Another call with the same input.
    const other = await h.service.open(h.danger(), caller);
    expect(other).toMatchObject({ status: 'open', joined: false });
    expect(h.events('case.opened')).toHaveLength(2);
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
    expect(release?.expiresAt).toBe(new Date(created + RELEASE_TTL_S * 1000).toISOString());
    const query = {
      sessionId: SESSION,
      inputHash: release?.inputHash ?? '',
      cwd: release?.cwd ?? '',
      toolUseId: 'toolu_later',
    };
    h.advance(RELEASE_TTL_S - 1);
    expect(releases().find(query)?.id).toBe(release?.id);
    h.advance(2);
    expect(releases().find(query)).toBeUndefined();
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
    expect(releases().find(query)?.id).toBe(release?.id);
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
        releaseExpiresAt: releases().expiryFrom(deliveredAt),
      },
    });
    h.advance(RELEASE_TTL_S - 1);
    expect(releases().find(query)?.id).toBe(release?.id);
    h.advance(2);
    expect(releases().find(query)).toBeUndefined();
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

  it('a decided danger allow without release.used is expired after reopenAfterRestart, and a new hold creates a new release', async () => {
    const used = h.danger({ via: 'guard' });
    const usedCase = await openCase(used);
    await h.service.decide(usedCase, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    await h.service.poll(
      usedCase,
      { sessionId: SESSION, nonce: used.askerNonce, waitSeconds: 0 },
      signal,
    );
    const caseId = await openCase(h.danger({ command: 'git reset --hard' }));
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    const [usedRelease, unusedRelease] = releaseIds();
    h.service.reopenAfterRestart();
    expect(h.events('release.expired').map((e) => e.payload)).toEqual([
      { releaseId: unusedRelease, reason: 'restart' },
    ]);
    expect(getRelease(h.store.db, usedRelease ?? '')?.state).toBe('used');
    expect(h.service.get(caseId)).toMatchObject({
      state: 'decided',
      release: { state: 'expired' },
    });
    // A short press is no hold.
    await expect(
      h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS - 1 }),
    ).rejects.toMatchObject({ status: 422 });
    const view = await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    expect(h.events('case.decided')).toHaveLength(3);
    expect(releaseIds()).toHaveLength(3);
    expect(view.release).toMatchObject({ state: 'created' });
    // The same allow while the new release is created appends nothing.
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    expect(releaseIds()).toHaveLength(3);
  });
});
