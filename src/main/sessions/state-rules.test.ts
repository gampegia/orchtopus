import { describe, expect, it } from 'vitest';
import { deriveState, hasEnded, overlayWord, type StateInput } from './state-rules';
import {
  ACTIVITY_WINDOW_MS,
  POLL_INTERVAL_MS,
  START_GRACE_MS,
  STALE_AFTER_STOP_MS,
} from './timings';

const T0 = Date.UTC(2026, 10, 28, 9, 0, 0);

function obs(state: string | null, status: string | null = null, waitingFor: string | null = null) {
  return { state, status, waitingFor };
}

/** A process that started long ago, no hooks, nothing pending. */
function input(change: Partial<StateInput>): StateInput {
  return {
    now: T0 + 60_000,
    observed: obs('working', 'busy'),
    lastActivityAt: null,
    lastStopAt: null,
    processStartedAt: T0,
    starting: false,
    startFailed: null,
    previous: 'idle',
    ...change,
  };
}

describe('timings (EV-H9)', () => {
  it('match the spike and the own defaults', () => {
    expect(POLL_INTERVAL_MS).toBe(1000);
    expect(ACTIVITY_WINDOW_MS).toBe(3000);
    expect(STALE_AFTER_STOP_MS).toBe(3000);
    expect(START_GRACE_MS).toBe(10000);
  });
});

describe('deriveState: spec table', () => {
  it('running: working / busy', () => {
    expect(deriveState(input({ observed: obs('working', 'busy') })).word).toBe('running');
  });

  it('running: a hook event in the last few seconds on done / idle', () => {
    const now = T0 + 60_000;
    const got = deriveState(
      input({
        now,
        observed: obs('done', 'idle'),
        lastStopAt: now - 5000,
        lastActivityAt: now - 500,
      }),
    );
    expect(got.word).toBe('running');
  });

  it('blocked / waiting keeps the previous word (the cases give needs you, M3 A4)', () => {
    expect(deriveState(input({ observed: obs('blocked', 'waiting') })).word).toBe('idle');
    expect(
      deriveState(input({ observed: obs('blocked', 'waiting'), previous: 'running' })).word,
    ).toBe('running');
  });

  it('blocked / idle keeps the previous word', () => {
    expect(deriveState(input({ observed: obs('blocked', 'idle') })).word).toBe('idle');
  });

  it('idle: done / idle', () => {
    expect(deriveState(input({ observed: obs('done', 'idle') })).word).toBe('idle');
  });

  it('stopped: stopped', () => {
    expect(deriveState(input({ observed: obs('stopped') })).word).toBe('stopped');
  });

  it('failed: failed', () => {
    expect(deriveState(input({ observed: obs('failed') })).word).toBe('failed');
  });
});

describe('deriveState: rules in order', () => {
  it('start failure wins', () => {
    const got = deriveState(
      input({ startFailed: 'Claude Code could not start', starting: true, observed: 'missing' }),
    );
    expect(got).toEqual({ word: 'failed', reason: 'Claude Code could not start' });
  });

  it('a pending start is running with reason Starting, over missing and unknown', () => {
    expect(deriveState(input({ starting: true, observed: 'missing' }))).toEqual({
      word: 'running',
      reason: 'Starting',
    });
    expect(deriveState(input({ starting: true, observed: 'unknown' }))).toEqual({
      word: 'running',
      reason: 'Starting',
    });
  });

  it('unknown keeps the previous word', () => {
    expect(deriveState(input({ observed: 'unknown', previous: 'needs-you' })).word).toBe(
      'needs-you',
    );
  });

  it('keeps a word never written as null instead of making one up', () => {
    expect(deriveState(input({ observed: 'unknown', previous: null }))).toEqual({
      word: null,
      reason: null,
    });
    expect(deriveState(input({ observed: obs('mystery', 'busy'), previous: null })).word).toBe(
      null,
    );
  });

  it('missing from agents is stopped', () => {
    expect(deriveState(input({ observed: 'missing', previous: 'running' }))).toEqual({
      word: 'stopped',
      reason: null,
    });
  });

  it('failed is failed', () => {
    expect(deriveState(input({ observed: obs('failed', 'idle') }))).toEqual({
      word: 'failed',
      reason: 'Claude Code reports the session failed',
    });
  });

  it('done without status after claude stop is stopped', () => {
    expect(deriveState(input({ observed: obs('done', null) })).word).toBe('stopped');
  });

  it('blocked keeps the previous word and its reason, never needs you by itself', () => {
    expect(
      deriveState(
        input({
          observed: obs('blocked', 'waiting', 'permission'),
          previous: 'running',
          previousReason: null,
        }),
      ),
    ).toEqual({ word: 'running', reason: null });
    expect(deriveState(input({ observed: obs('blocked', 'idle'), previous: null }))).toEqual({
      word: null,
      reason: null,
    });
  });

  it('blocked/idle before the first prompt of a process is idle', () => {
    const got = deriveState(
      input({
        observed: obs('blocked', 'idle'),
        promptSinceProcessStart: false,
        previous: 'running',
      }),
    );
    expect(got).toEqual({ word: 'idle', reason: null });
  });

  it('blocked/idle right after a first UserPromptSubmit never gives needs-you (A10)', () => {
    // The flicker of F9: the prompt hook turned `promptSinceProcessStart` true before the next
    // poll still says blocked / idle. The derived word stays what it was, and with no case open
    // the overlay keeps it.
    const derived = deriveState(
      input({
        observed: obs('blocked', 'idle'),
        promptSinceProcessStart: true,
        previous: 'idle',
      }),
    );
    expect(derived.word).toBe('idle');
    expect(overlayWord('idle', { counted: 0, stalled: false }, true)).toBe('idle');
  });

  it('working with no status is running', () => {
    expect(deriveState(input({ observed: obs('working', null) })).word).toBe('running');
  });

  it('working/idle right after start is running', () => {
    const got = deriveState(
      input({ now: T0 + 2000, processStartedAt: T0, observed: obs('working', 'idle') }),
    );
    expect(got.word).toBe('running');
  });

  it('working/idle 3 s after Stop with no event is idle', () => {
    const stop = T0 + 20_000;
    const base = { observed: obs('working', 'idle'), lastStopAt: stop, lastActivityAt: stop };
    expect(deriveState(input({ ...base, now: stop + 1000 })).word).toBe('running');
    expect(deriveState(input({ ...base, now: stop + STALE_AFTER_STOP_MS })).word).toBe('idle');
  });

  it('working/idle with a Stop inside the start grace is idle once stale', () => {
    const got = deriveState(
      input({
        now: T0 + 5000,
        processStartedAt: T0,
        observed: obs('working', 'idle'),
        lastStopAt: T0 + 1000,
        lastActivityAt: T0 + 1000,
      }),
    );
    expect(got.word).toBe('idle');
  });

  it('working/idle after a hook past the last Stop is running only within the activity window (F6, K11)', () => {
    // Esc or Deny and stop ends the turn with no Stop: `status` idle is the end of the turn.
    const stop = T0 + 20_000;
    const base = {
      observed: obs('working', 'idle'),
      lastStopAt: stop,
      lastActivityAt: stop + 2000,
      lastHookAt: stop + 2000,
    };
    expect(deriveState(input({ ...base, now: stop + 2000 + ACTIVITY_WINDOW_MS - 1 })).word).toBe(
      'running',
    );
    expect(deriveState(input({ ...base, now: stop + 2000 + ACTIVITY_WINDOW_MS })).word).toBe(
      'idle',
    );
    expect(deriveState(input({ ...base, now: stop + 30_000 })).word).toBe('idle');
  });

  it('working/idle after Esc: a later Notification or status line does not keep it running (F6)', () => {
    // The idle notice (Notification) about 60 s later moves lastActivityAt, not lastHookAt.
    const stop = T0 + 20_000;
    const hook = stop + 2000;
    const got = deriveState(
      input({
        now: hook + 60_500,
        observed: obs('working', 'idle'),
        lastStopAt: stop,
        lastActivityAt: hook + 60_000,
        lastHookAt: hook,
      }),
    );
    expect(got.word).toBe('idle');
  });

  it('working/idle after an interrupted first turn (no Stop since start) is idle once quiet (F6)', () => {
    const prompt = T0 + START_GRACE_MS + 5000;
    const base = {
      observed: obs('working', 'idle'),
      lastActivityAt: prompt,
      lastHookAt: prompt,
    };
    expect(deriveState(input({ ...base, now: prompt + 1000 })).word).toBe('running');
    expect(deriveState(input({ ...base, now: prompt + ACTIVITY_WINDOW_MS })).word).toBe('idle');
  });

  it('working/idle with a hook inside the start grace stays running until the grace ends', () => {
    const base = {
      observed: obs('working', 'idle'),
      lastActivityAt: T0 + 2000,
      lastHookAt: T0 + 2000,
    };
    expect(deriveState(input({ ...base, now: T0 + 8000 })).word).toBe('running');
    expect(deriveState(input({ ...base, now: T0 + START_GRACE_MS })).word).toBe('idle');
  });

  it('working/idle: a hook from before the process start does not end the start rule', () => {
    const got = deriveState(
      input({
        now: T0 + 60_000,
        processStartedAt: T0,
        observed: obs('working', 'idle'),
        lastActivityAt: T0 - 5000,
        lastHookAt: T0 - 5000,
      }),
    );
    expect(got.word).toBe('running');
  });

  it('working/idle: a status line after Stop delays idle but does not keep it running', () => {
    const stop = T0 + 20_000;
    const base = {
      observed: obs('working', 'idle'),
      lastStopAt: stop,
      lastActivityAt: stop + 500,
      lastHookAt: stop - 100,
    };
    expect(deriveState(input({ ...base, now: stop + 3000 })).word).toBe('running');
    expect(deriveState(input({ ...base, now: stop + 3500 })).word).toBe('idle');
  });

  it('working/idle without any Stop after the grace is running', () => {
    expect(deriveState(input({ observed: obs('working', 'idle') })).word).toBe('running');
  });

  it('done/idle: a hook after the last Stop within the window is running, later idle', () => {
    const stop = T0 + 20_000;
    const base = {
      observed: obs('done', 'idle'),
      lastStopAt: stop,
      lastActivityAt: stop + 1000,
      lastHookAt: stop + 1000,
    };
    expect(deriveState(input({ ...base, now: stop + 2000 })).word).toBe('running');
    expect(deriveState(input({ ...base, now: stop + 1000 + ACTIVITY_WINDOW_MS })).word).toBe(
      'idle',
    );
  });

  it('done/idle: only a status line after the Stop is idle', () => {
    const stop = T0 + 20_000;
    const got = deriveState(
      input({
        now: stop + 1000,
        observed: obs('done', 'idle'),
        lastStopAt: stop,
        lastActivityAt: stop + 500,
        lastHookAt: stop - 2000,
      }),
    );
    expect(got.word).toBe('idle');
  });

  it('done/idle: the Stop itself is not activity', () => {
    const stop = T0 + 20_000;
    const got = deriveState(
      input({
        now: stop + 100,
        observed: obs('done', 'idle'),
        lastStopAt: stop,
        lastActivityAt: stop,
      }),
    );
    expect(got.word).toBe('idle');
  });

  it('anything else keeps the previous word', () => {
    expect(deriveState(input({ observed: obs('mystery', 'busy'), previous: 'needs-you' }))).toEqual(
      { word: 'needs-you', reason: null },
    );
    expect(deriveState(input({ observed: obs(null, null), previous: 'idle' })).word).toBe('idle');
  });
});

describe('overlayWord: the word follows the open cases (M3 A4)', () => {
  const none = { counted: 0, stalled: false };

  it('a danger case open while agents says busy/working gives needs-you', () => {
    const derived = deriveState(input({ observed: obs('working', 'busy') })).word;
    expect(derived).toBe('running');
    expect(overlayWord('running', { counted: 1, stalled: false }, true)).toBe('needs-you');
  });

  it('an open stalled case gives stalled', () => {
    expect(overlayWord('running', { counted: 0, stalled: true }, true)).toBe('stalled');
    // A counted case wins over a stalled one.
    expect(overlayWord('running', { counted: 1, stalled: true }, true)).toBe('needs-you');
  });

  it('with no counted and no stalled case every derived word shows', () => {
    // That an auto-paused case counts as none is `sessionCases`' rule (Task 1.3), not this one.
    for (const word of ['running', 'idle', 'stopped', 'failed', 'needs-you'] as const) {
      expect(overlayWord(word, none, true)).toBe(word);
    }
    // One counted case is enough; zero is not.
    expect(overlayWord('idle', { counted: 1, stalled: false }, true)).toBe('needs-you');
  });

  it('before ready the derived word shows', () => {
    expect(overlayWord('running', { counted: 2, stalled: true }, false)).toBe('running');
    expect(overlayWord('idle', { counted: 0, stalled: true }, false)).toBe('idle');
  });
});

describe('hasEnded', () => {
  it('stopped, failed and done without a status have ended; done with a status is alive', () => {
    expect(hasEnded(obs('stopped'))).toBe(true);
    expect(hasEnded(obs('failed'))).toBe(true);
    expect(hasEnded(obs('done'))).toBe(true);
    expect(hasEnded(obs('done', 'idle'))).toBe(false);
    expect(hasEnded(obs('working', 'busy'))).toBe(false);
    expect(hasEnded(obs('blocked', 'idle'))).toBe(false);
  });
});
