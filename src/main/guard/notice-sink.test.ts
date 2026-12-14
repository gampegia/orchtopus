import { afterEach, describe, expect, it } from 'vitest';
import type { StreamMessage } from '../../shared/api-types';
import { openStore, readEvents } from '../store/event-log';
import { makeTempDir, type TempDir } from '../store/testing';
import { createIntegrityNoticeSink } from './notice-sink';

let temp: TempDir | null = null;

afterEach(() => {
  temp?.remove();
  temp = null;
});

describe('createIntegrityNoticeSink', () => {
  it('appends guard.restored without publishing a notice, and appends + publishes integrity.changed', () => {
    temp = makeTempDir();
    const store = openStore(temp.file('state.db'));
    const published: StreamMessage[] = [];
    const fixed = new Date('2026-12-01T10:00:00.000Z');
    const sink = createIntegrityNoticeSink({
      store,
      publish: (m) => published.push(m),
      clock: () => fixed,
    });

    sink('guard.restored', { files: ['bin\\hook-helper.js'] });
    expect(published).toEqual([]);

    sink('integrity.changed', {
      kind: 'file-changed',
      path: 'bin\\hook-helper.js',
      expectedSha256: 'a'.repeat(64),
      actualSha256: 'b'.repeat(64),
      reverted: true,
    });

    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      v: 1,
      kind: 'notice',
      notice: {
        kind: 'integrity',
        at: '2026-12-01T10:00:00.000Z',
        text: 'Orchtopus file changed and was restored: bin\\hook-helper.js',
      },
    });
    expect(readEvents(store.db).map((e) => e.type)).toEqual([
      'guard.restored',
      'integrity.changed',
    ]);

    const throwingSink = createIntegrityNoticeSink({
      store,
      publish: () => {
        throw new Error('stream closed');
      },
      clock: () => fixed,
    });
    expect(() => {
      throwingSink('integrity.changed', {
        kind: 'file-changed',
        path: 'bin\\hook-helper.js',
        expectedSha256: 'a'.repeat(64),
        actualSha256: 'c'.repeat(64),
        reverted: true,
      });
    }).not.toThrow();
    expect(readEvents(store.db).map((e) => e.type)).toEqual([
      'guard.restored',
      'integrity.changed',
      'integrity.changed',
    ]);
    store.close();
  });
});
