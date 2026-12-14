// findRelease with the claim grace switched on (RELEASE_CLAIM_GRACE_ON is off in the app, K9).
// A file of its own, because the mock applies to the whole module graph of this file.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStore, type Store } from './event-log';
import { findRelease } from './projections';
import { makeTempDir, type TempDir } from './testing';

vi.mock('../timings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../timings')>()),
  RELEASE_CLAIM_GRACE_ON: true,
  RELEASE_CLAIM_GRACE_S: 10,
}));

let temp: TempDir;
let store: Store;

beforeEach(() => {
  temp = makeTempDir();
  store = openStore(temp.file('state.db'));
});

afterEach(() => {
  store.close();
  temp.remove();
});

describe('findRelease with the claim grace on', () => {
  it('another toolUseId passes within RELEASE_CLAIM_GRACE_S of used_at and not after', () => {
    store.append({
      id: 'e1',
      type: 'release.created',
      at: '2026-11-27T09:00:00.000Z',
      payload: {
        releaseId: 'r1',
        caseId: 'c1',
        sessionId: 's1',
        inputHash: 'hash-1',
        cwd: 'C:\\repos\\acme-app',
        expiresAt: null,
      },
    });
    store.append({
      id: 'e2',
      type: 'release.used',
      at: '2026-11-27T09:00:05.000Z',
      payload: { releaseId: 'r1', usedBy: 'tu-guard', via: 'guard' },
    });
    const query = {
      sessionId: 's1',
      inputHash: 'hash-1',
      cwd: 'C:\\repos\\acme-app',
      toolUseId: 'tu-check',
    };
    expect(findRelease(store.db, { ...query, now: '2026-11-27T09:00:14.000Z' })?.id).toBe('r1');
    expect(findRelease(store.db, { ...query, now: '2026-11-27T09:00:15.000Z' })).toBeUndefined();
    expect(findRelease(store.db, { ...query, now: '2026-11-27T09:01:00.000Z' })).toBeUndefined();
  });
});
