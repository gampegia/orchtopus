// The release claim with RELEASE_CLAIM_GRACE_ON (off in the app, K9). A file of its own, because
// the mock applies to the whole module graph of this file.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hookCaller } from '../api/testing';
import { HOLD_MS } from '../timings';
import { makeCaseHarness, SESSION, type CaseHarness } from './testing';

vi.mock('../timings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../timings')>()),
  RELEASE_CLAIM_GRACE_ON: true,
  RELEASE_CLAIM_GRACE_S: 10,
}));

let h: CaseHarness;

beforeEach(() => {
  h = makeCaseHarness();
});

afterEach(() => {
  h.close();
});

const caller = hookCaller(SESSION);

async function claimedRelease(): Promise<string> {
  const guard = h.danger({ via: 'guard' });
  const opened = await h.service.open(guard, caller);
  if (opened.status !== 'open') throw new Error('not open');
  await h.service.decide(opened.caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
  await h.service.poll(
    opened.caseId,
    { sessionId: SESSION, nonce: guard.askerNonce, waitSeconds: 0 },
    new AbortController().signal,
  );
  expect(h.events('release.used')).toHaveLength(1);
  return opened.caseId;
}

describe('release claim grace', () => {
  it('with RELEASE_CLAIM_GRACE_ON another id passes within 10 s of the claim', async () => {
    const caseId = await claimedRelease();
    h.advance(9);
    expect(await h.service.open(h.danger(), caller)).toMatchObject({
      status: 'answered',
      caseId,
    });
    expect(h.events('release.used')).toHaveLength(1);
  });

  it('and not after', async () => {
    await claimedRelease();
    h.advance(11);
    expect(await h.service.open(h.danger(), caller)).toMatchObject({
      status: 'open',
      joined: false,
    });
  });
});
