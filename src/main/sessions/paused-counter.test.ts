import { describe, expect, it, vi } from 'vitest';
import type { CaseKind } from '../../shared/cases';
import { hookFieldValue } from '../../shared/hook-envelope';
import type { CaseService, DerivedCaseRequest } from '../cases/types';
import {
  PAUSE_IN_A_ROW,
  PAUSE_TOTAL,
  autoBlockCategory,
  createPausedCounter,
} from './paused-counter';

const T0 = Date.UTC(2026, 11, 7, 10, 0, 0);
const SESSION = '11111111-1111-1111-1111-111111111111';
const SESSION_2 = '22222222-2222-2222-2222-222222222222';
const SESSION_3 = '33333333-3333-3333-3333-333333333333';

function makeHarness(openDerived?: (req: DerivedCaseRequest) => Promise<null>) {
  const time = T0;
  const logs: string[] = [];
  const opened: DerivedCaseRequest[] = [];
  const closed: Array<{ sessionId: string; kind: string; reason: string }> = [];
  const cases: Pick<CaseService, 'openDerived' | 'closeDerived'> = {
    openDerived: vi.fn((req: DerivedCaseRequest) => {
      if (openDerived) return openDerived(req);
      opened.push(req);
      return Promise.resolve(null);
    }),
    closeDerived: vi.fn((sessionId: string, kind: CaseKind, reason: string) => {
      closed.push({ sessionId, kind, reason });
    }),
  };
  const counter = createPausedCounter({
    cases,
    now: () => time,
    log: (message) => logs.push(message),
  });
  return {
    counter,
    logs,
    cases,
    opened,
    closed,
  };
}

describe('autoBlockCategory', () => {
  it('parses [Category] and returns null for uncategorized or non-string reasons', () => {
    expect(autoBlockCategory('[Undermining Oversight]')).toBe('Undermining Oversight');
    expect(autoBlockCategory('[File Deletion] extra details')).toBe('File Deletion');
    expect(autoBlockCategory('plain reason')).toBeNull();
    expect(autoBlockCategory('[]')).toBeNull();
    expect(autoBlockCategory('[   ]')).toBeNull();
    expect(autoBlockCategory('')).toBeNull();
    expect(autoBlockCategory(null)).toBeNull();
    expect(autoBlockCategory(undefined)).toBeNull();
    expect(autoBlockCategory(42)).toBeNull();
  });

  it('autoBlockCategory still reads [category] from a redacted reason', () => {
    const token = `npm_${'Ab3'.repeat(12)}`;
    const redacted = hookFieldValue('reason', `[Credential Leakage] sends ${token} to a host`);
    expect(redacted).toBe('[Credential Leakage] sends [redacted] to a host');
    expect(autoBlockCategory(redacted)).toBe('Credential Leakage');
    const capped = hookFieldValue('reason', `[File Deletion] ${'x'.repeat(400)}`);
    expect(autoBlockCategory(capped)).toBe('File Deletion');
  });

  it('a reason that starts with a removed token has no category and opens no case', () => {
    const token = `npm_${'Ab3'.repeat(12)}`;
    const stored = hookFieldValue('reason', `${token} was sent to a host`);
    expect(stored).toBe('[redacted] was sent to a host');
    expect(autoBlockCategory(stored)).toBeNull();
    // A category that only holds the word keeps counting.
    expect(autoBlockCategory('[redacted data leak] x')).toBe('redacted data leak');
    const h = makeHarness();
    for (let i = 0; i < 3; i += 1) h.counter.onAutoBlock(SESSION, autoBlockCategory(stored));
    expect(h.opened).toHaveLength(0);
  });
});

describe('createPausedCounter', () => {
  it('constants match EV-I14', () => {
    expect(PAUSE_IN_A_ROW).toBe(3);
    expect(PAUSE_TOTAL).toBe(20);
  });

  it('three categorised denials in a row open one auto-paused case', () => {
    const h = makeHarness();
    h.counter.onAutoBlock(SESSION, 'Undermining Oversight');
    h.counter.onAutoBlock(SESSION, 'Undermining Oversight');
    expect(h.opened).toHaveLength(0);

    h.counter.onAutoBlock(SESSION, 'File Deletion');
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]).toMatchObject({
      sessionId: SESSION,
      kind: 'auto-paused',
      toolName: null,
      input: { inARow: 3, total: 3 },
      facts: {
        title: 'Auto mode may be paused',
        description: 'Allowing one turns auto mode back on.',
      },
      counted: false,
    });
    expect(h.opened[0]?.derivedId).toBeTruthy();
  });

  it('PostToolUse resets the row count but not the total', () => {
    const h = makeHarness();
    h.counter.onAutoBlock(SESSION, 'Cat');
    h.counter.onAutoBlock(SESSION, 'Cat');
    h.counter.onToolFinished(SESSION);
    h.counter.onAutoBlock(SESSION, 'Cat');
    h.counter.onAutoBlock(SESSION, 'Cat');
    expect(h.opened).toHaveLength(0);

    // One more in a row makes 3 in a row (and 5 total) -> opens.
    h.counter.onAutoBlock(SESSION, 'Cat');
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]?.input).toEqual({ inARow: 3, total: 5 });
  });

  it('20 in total open it', () => {
    const h = makeHarness();
    for (let i = 0; i < 19; i += 1) {
      h.counter.onAutoBlock(SESSION, 'Cat');
      if (i % 2 === 1) h.counter.onToolFinished(SESSION);
    }
    expect(h.opened).toHaveLength(0);

    h.counter.onAutoBlock(SESSION, 'Cat');
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]?.input).toEqual({ inARow: 2, total: 20 });
  });

  it('a denial without a category counts nothing', () => {
    const h = makeHarness();
    h.counter.onAutoBlock(SESSION, 'Cat');
    h.counter.onAutoBlock(SESSION, 'Cat');
    h.counter.onAutoBlock(SESSION, null);
    h.counter.onAutoBlock(SESSION, '');
    expect(h.opened).toHaveLength(0);

    // Still needs a 3rd categorised denial to open.
    h.counter.onAutoBlock(SESSION, 'Cat');
    expect(h.opened).toHaveLength(1);
  });

  it('an allowed permission, a new auto-block or onRestart closes the open case', () => {
    // Allowed permission closes.
    const h1 = makeHarness();
    for (let i = 0; i < 3; i += 1) h1.counter.onAutoBlock(SESSION, 'Cat');
    expect(h1.opened).toHaveLength(1);
    h1.counter.onPermissionAllowed(SESSION);
    expect(h1.closed).toHaveLength(1);
    expect(h1.closed[0]?.kind).toBe('auto-paused');
    // Calling again is a no-op.
    h1.counter.onPermissionAllowed(SESSION);
    expect(h1.closed).toHaveLength(1);

    // A new auto-block closes the previous open auto-paused case first.
    const h2 = makeHarness();
    for (let i = 0; i < 3; i += 1) h2.counter.onAutoBlock(SESSION, 'Cat');
    expect(h2.opened).toHaveLength(1);
    h2.counter.onAutoBlock(SESSION, 'Cat');
    expect(h2.closed).toHaveLength(1);
    expect(h2.closed[0]?.kind).toBe('auto-paused');

    // onRestart closes all open cases across sessions and resets counters (even for un-opened sessions).
    const h3 = makeHarness();
    for (let i = 0; i < 3; i += 1) h3.counter.onAutoBlock(SESSION, 'Cat');
    for (let i = 0; i < 3; i += 1) h3.counter.onAutoBlock(SESSION_2, 'Cat');
    h3.counter.onAutoBlock(SESSION_3, 'Cat');
    h3.counter.onAutoBlock(SESSION_3, 'Cat');
    h3.counter.onRestart();
    expect(h3.closed).toHaveLength(2);
    expect(h3.closed.map((c) => c.sessionId).sort()).toEqual([SESSION, SESSION_2].sort());

    // Counters were reset by onRestart even without a prior openDerived on SESSION_3.
    h3.counter.onAutoBlock(SESSION_3, 'Cat');
    h3.counter.onAutoBlock(SESSION_3, 'Cat');
    expect(h3.opened.filter((c) => c.sessionId === SESSION_3)).toHaveLength(0);
    expect(h3.opened).toHaveLength(2);

    h3.counter.onAutoBlock(SESSION_3, 'Cat');
    expect(h3.opened).toHaveLength(3);
    expect(h3.opened[2]).toMatchObject({
      sessionId: SESSION_3,
      input: { inARow: 3, total: 3 },
    });
  });

  it('opening resets both counters', () => {
    const h = makeHarness();
    for (let i = 0; i < 3; i += 1) h.counter.onAutoBlock(SESSION, 'Cat');
    expect(h.opened).toHaveLength(1);

    // Needs 3 more in a row (not 1) to open a second time.
    h.counter.onAutoBlock(SESSION, 'Cat');
    h.counter.onAutoBlock(SESSION, 'Cat');
    expect(h.opened).toHaveLength(1);

    h.counter.onAutoBlock(SESSION, 'Cat');
    expect(h.opened).toHaveLength(2);
    expect(h.opened[1]?.derivedId).not.toBe(h.opened[0]?.derivedId);
    expect(h.opened[1]?.input).toEqual({ inARow: 3, total: 3 });
  });

  it('no case without any PermissionDenied (degrades to nothing)', () => {
    const h = makeHarness();
    h.counter.onToolFinished(SESSION);
    h.counter.onPermissionAllowed(SESSION);
    h.counter.onRestart();
    expect(h.opened).toHaveLength(0);
    expect(h.closed).toHaveLength(0);
  });

  it('forget closes the open case and drops the counts of the session', () => {
    const h = makeHarness();
    h.counter.onAutoBlock(SESSION, 'Cat');
    h.counter.onAutoBlock(SESSION, 'Cat');
    h.counter.forget(SESSION);
    h.counter.onAutoBlock(SESSION, 'Cat');
    expect(h.opened).toHaveLength(0);
    for (let i = 0; i < 2; i += 1) h.counter.onAutoBlock(SESSION, 'Cat');
    expect(h.opened).toHaveLength(1);

    h.counter.forget(SESSION);
    expect(h.closed).toEqual([{ sessionId: SESSION, kind: 'auto-paused', reason: 'forget' }]);
    expect(() => {
      h.counter.forget(SESSION);
    }).not.toThrow();
  });

  it('a throwing or rejected openDerived is logged and the next denial retries', async () => {
    let mode: 'throw' | 'reject' | 'ok' = 'throw';
    const h = makeHarness(() => {
      if (mode === 'throw') throw new Error('open boom');
      if (mode === 'reject') return Promise.reject(new Error('open rejected'));
      return Promise.resolve(null);
    });
    for (let i = 0; i < 3; i += 1) {
      expect(() => {
        h.counter.onAutoBlock(SESSION, 'Cat');
      }).not.toThrow();
    }
    expect(h.logs).toEqual(['Pause counter: opening an auto-paused case failed: open boom']);

    mode = 'reject';
    h.counter.onAutoBlock(SESSION, 'Cat');
    await Promise.resolve();
    await Promise.resolve();
    expect(h.logs).toHaveLength(2);
    expect(h.logs[1]).toBe('Pause counter: opening an auto-paused case failed: open rejected');

    mode = 'ok';
    h.counter.onAutoBlock(SESSION, 'Cat');
    expect(vi.mocked(h.cases.openDerived)).toHaveBeenCalledTimes(3);
  });
});
