import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../shared/hash';
import type { ObservedTriple } from '../sessions/state-rules';
import type { Keystroke } from '../api/routes/terminals';
import { PTY_TYPING_PAUSE_S, SIGNATURE_TTL_S } from '../timings';
import { POLL_INTERVAL_MS } from '../sessions/timings';
import { createPtyDelivery, OBSERVATION_MAX_AGE_MS, PTY_CONFIRM_S } from './pty-delivery';

const SESSION = 'upload-fix';
const OTHER = 'report-export';
const IDLE: ObservedTriple = { state: 'working', status: 'idle', waitingFor: null };

let ms: number;
let observed: Map<string, ObservedTriple | 'missing' | 'unknown'>;
let keystrokes: Map<string, Keystroke>;
let write: ReturnType<
  typeof vi.fn<(sessionId: string, text: string, stillMay: () => boolean) => Promise<void>>
>;
let livePrompts: Set<string>;
/** When the agents entry of each session was polled; a missing one is fresh (`ms`). */
let observedAt: Map<string, number>;

function make() {
  return createPtyDelivery({
    now: () => ms,
    observed: (id) => observed.get(id) ?? 'unknown',
    lastKeystroke: (id) => keystrokes.get(id) ?? null,
    observedAt: (id) => observedAt.get(id) ?? ms,
    livePrompt: (id) => livePrompts.has(id),
    write,
  });
}

/** What was typed, without the `stillMay` callback. */
function typed(): [string, string][] {
  return write.mock.calls.map(([sessionId, text]) => [sessionId, text]);
}

/** Lets the write promise settle. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  ms = Date.UTC(2026, 11, 1, 9, 0, 0);
  observed = new Map([[SESSION, IDLE]]);
  keystrokes = new Map();
  write = vi.fn(() => Promise.resolve());
  livePrompts = new Set();
  observedAt = new Map();
});

describe('createPtyDelivery (spec 1.5)', () => {
  it('does not type while status is busy', () => {
    const pty = make();
    observed.set(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    pty.enqueue('case-1', SESSION, 'hello');
    pty.tick();
    expect(write).not.toHaveBeenCalled();
    observed.set(SESSION, 'unknown');
    pty.tick();
    observed.set(SESSION, 'missing');
    pty.tick();
    expect(write).not.toHaveBeenCalled();
    expect(pty.isPending('case-1')).toBe(true);
  });

  it('does not type while blocked/waiting', () => {
    const pty = make();
    pty.enqueue('case-1', SESSION, 'hello');
    for (const triple of [
      { state: 'blocked', status: 'waiting', waitingFor: 'permission' },
      { state: 'blocked', status: 'waiting', waitingFor: 'input needed' },
      { state: 'working', status: 'idle', waitingFor: 'permission' },
      { state: 'blocked', status: 'idle', waitingFor: 'dialog open' },
    ]) {
      observed.set(SESSION, triple);
      pty.tick();
    }
    expect(write).not.toHaveBeenCalled();
  });

  it('types at blocked/idle: a turn that ended asking the user, as a parked turn does (F7)', () => {
    const pty = make();
    observed.set(SESSION, { state: 'blocked', status: 'idle', waitingFor: null });
    pty.enqueue('case-1', SESSION, 'hello');
    pty.tick();
    expect(typed()).toEqual([[SESSION, 'hello\r']]);
  });

  it('does not type while the session has a live prompt case, in any state (F7)', () => {
    const pty = make();
    livePrompts.add(SESSION);
    pty.enqueue('case-1', SESSION, 'hello');
    for (const triple of [IDLE, { state: 'blocked', status: 'idle', waitingFor: null }]) {
      observed.set(SESSION, triple);
      pty.tick();
    }
    expect(write).not.toHaveBeenCalled();
    livePrompts.delete(SESSION);
    pty.tick();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('does not type on an agents entry older than three poll intervals', () => {
    const pty = make();
    pty.enqueue('case-1', SESSION, 'hello');
    observedAt.set(SESSION, ms);
    ms += OBSERVATION_MAX_AGE_MS + 1;
    pty.tick();
    expect(write).not.toHaveBeenCalled();
    observedAt.set(SESSION, ms - OBSERVATION_MAX_AGE_MS);
    pty.tick();
    expect(write).toHaveBeenCalledTimes(1);
    expect(OBSERVATION_MAX_AGE_MS).toBe(3 * POLL_INTERVAL_MS);
  });

  it('hands write a stillMay check that sees what changed after the tick', () => {
    const pty = make();
    pty.enqueue('case-1', SESSION, 'hello');
    pty.tick();
    const stillMay = write.mock.calls[0]?.[2];
    if (stillMay === undefined) throw new Error('no stillMay');
    expect(stillMay()).toBe(true);
    livePrompts.add(SESSION);
    expect(stillMay()).toBe(false);
    livePrompts.delete(SESSION);
    observed.set(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    expect(stillMay()).toBe(false);
    observed.set(SESSION, IDLE);
    ms += OBSERVATION_MAX_AGE_MS + 1;
    observedAt.set(SESSION, ms - OBSERVATION_MAX_AGE_MS - 1);
    expect(stillMay()).toBe(false);
  });

  it('stillMay is false for a turn dropped while its write still attaches', () => {
    write.mockImplementationOnce(() => new Promise<void>(() => undefined));
    const pty = make();
    pty.enqueue('case-1', SESSION, 'hello');
    pty.tick();
    const stillMay = write.mock.calls[0]?.[2];
    if (stillMay === undefined) throw new Error('no stillMay');
    expect(stillMay()).toBe(true);
    ms += PTY_CONFIRM_S * 1000;
    observedAt.set(SESSION, ms);
    expect(pty.tick()).toEqual(['case-1']);
    // The user cleared the line since, so the session alone would allow typing again.
    keystrokes.set(SESSION, { at: ms, kind: 'submit' });
    ms += PTY_TYPING_PAUSE_S * 1000;
    observedAt.set(SESSION, ms);
    expect(stillMay()).toBe(false);
  });

  it('does not type within 5 s of a keystroke', () => {
    const pty = make();
    pty.enqueue('case-1', SESSION, 'hello');
    keystrokes.set(SESSION, { at: ms - (PTY_TYPING_PAUSE_S * 1000 - 1), kind: 'submit' });
    pty.tick();
    expect(write).not.toHaveBeenCalled();
    ms += 1;
    pty.tick();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('types once when idle, no dialog and 5 s quiet', async () => {
    const pty = make();
    pty.enqueue('case-1', SESSION, 'hello');
    pty.enqueue('case-1', SESSION, 'hello again');
    pty.tick();
    pty.tick();
    await flush();
    pty.tick();
    expect(typed()).toEqual([[SESSION, 'hello\r']]);
    expect(pty.isPending('case-1')).toBe(true);
  });

  it('types one turn per session until it is confirmed', async () => {
    const pty = make();
    observed.set(OTHER, IDLE);
    pty.enqueue('case-1', SESSION, 'first');
    pty.enqueue('case-2', SESSION, 'second');
    pty.enqueue('case-3', OTHER, 'third');
    pty.tick();
    await flush();
    pty.tick();
    expect(typed()).toEqual([
      [SESSION, 'first\r'],
      [OTHER, 'third\r'],
    ]);
    expect(pty.onPromptSubmitted(SESSION, sha256Hex('first'))).toBe('case-1');
    pty.tick();
    expect(typed().at(-1)).toEqual([SESSION, 'second\r']);
  });

  it('a failed write is tried again on a later tick', async () => {
    write.mockImplementationOnce(() => Promise.reject(new Error('terminal gone')));
    const pty = make();
    pty.enqueue('case-1', SESSION, 'hello');
    pty.tick();
    await flush();
    pty.tick();
    await flush();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('delivery is confirmed only by a UserPromptSubmit with the typed text hash', async () => {
    const pty = make();
    pty.enqueue('case-1', SESSION, 'hello');
    // Not typed yet: the same text from the user is not a confirmation.
    expect(pty.onPromptSubmitted(SESSION, sha256Hex('hello'))).toBeNull();
    pty.tick();
    await flush();
    expect(pty.onPromptSubmitted(SESSION, sha256Hex('other'))).toBeNull();
    expect(pty.onPromptSubmitted(OTHER, sha256Hex('hello'))).toBeNull();
    expect(pty.isPending('case-1')).toBe(true);
    expect(pty.onPromptSubmitted(SESSION, sha256Hex('hello'))).toBe('case-1');
    expect(pty.isPending('case-1')).toBe(false);
    expect(pty.onPromptSubmitted(SESSION, sha256Hex('hello'))).toBeNull();
  });

  it('isOwnPrompt is true for that hash only', async () => {
    const pty = make();
    pty.enqueue('case-1', SESSION, 'hello');
    expect(pty.isOwnPrompt(SESSION, sha256Hex('hello'))).toBe(false);
    pty.tick();
    await flush();
    expect(pty.isOwnPrompt(SESSION, sha256Hex('hello'))).toBe(true);
    expect(pty.isOwnPrompt(SESSION, sha256Hex('hello!'))).toBe(false);
    expect(pty.isOwnPrompt(OTHER, sha256Hex('hello'))).toBe(false);
    // It stays true after the confirmation: that turn was never the user's.
    pty.onPromptSubmitted(SESSION, sha256Hex('hello'));
    expect(pty.isOwnPrompt(SESSION, sha256Hex('hello'))).toBe(true);
  });

  it('a dropped delivery is never typed and frees its key', () => {
    const pty = make();
    observed.set(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    pty.enqueue('case-1', SESSION, 'hello');
    pty.drop('case-1');
    expect(pty.isPending('case-1')).toBe(false);
    observed.set(SESSION, IDLE);
    pty.tick();
    expect(write).not.toHaveBeenCalled();
    pty.enqueue('case-1', SESSION, 'hello again');
    pty.tick();
    expect(typed()).toEqual([[SESSION, 'hello again\r']]);
  });

  it('never types over unsent input: a keystroke after the last submit that was not Enter or Ctrl+C', () => {
    const pty = make();
    pty.enqueue('case-1', SESSION, 'hello');
    // A prompt of the user's before the keystroke does not clean the line.
    pty.onPromptSubmitted(SESSION, sha256Hex('earlier'));
    ms += 1;
    keystrokes.set(SESSION, { at: ms, kind: 'other' });
    ms += 60_000;
    pty.tick();
    expect(write).not.toHaveBeenCalled();
    // The user's prompt arrived after the keystroke: clean.
    pty.onPromptSubmitted(SESSION, sha256Hex('npm test'));
    pty.tick();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("our own typed turn arriving after the user's keystroke does not clean the line (X12)", async () => {
    const pty = make();
    pty.enqueue('case-1', SESSION, 'first');
    pty.tick();
    await flush();
    // The user starts a draft before the first turn's UserPromptSubmit arrives.
    keystrokes.set(SESSION, { at: ms, kind: 'other' });
    ms += 1_000;
    expect(pty.onPromptSubmitted(SESSION, sha256Hex('first'))).toBe('case-1');
    pty.enqueue('case-2', SESSION, 'second');
    ms += PTY_TYPING_PAUSE_S * 1000;
    pty.tick();
    expect(write).toHaveBeenCalledTimes(1);
    // A lone Enter sends the draft: clean again.
    keystrokes.set(SESSION, { at: ms, kind: 'submit' });
    ms += PTY_TYPING_PAUSE_S * 1000;
    pty.tick();
    expect(typed().at(-1)).toEqual([SESSION, 'second\r']);
  });

  it('a last keystroke of Enter or Ctrl+C leaves the line clean', () => {
    for (const kind of ['submit', 'interrupt'] as const) {
      write.mockClear();
      const pty = make();
      keystrokes.set(SESSION, { at: ms - 60_000, kind });
      pty.enqueue('case-1', SESSION, 'hello');
      pty.tick();
      expect(write, kind).toHaveBeenCalledTimes(1);
    }
  });

  it('a typed turn not confirmed within the confirm window is dropped and frees the lane', async () => {
    expect(PTY_CONFIRM_S).toBe(SIGNATURE_TTL_S);
    const pty = make();
    pty.enqueue('case-1', SESSION, 'first');
    pty.enqueue('case-2', SESSION, 'second');
    expect(pty.tick()).toEqual([]);
    await flush();
    ms += PTY_CONFIRM_S * 1000 - 1;
    expect(pty.tick()).toEqual([]);
    expect(pty.stage('case-1')).toBe('typed');
    ms += 1;
    expect(pty.tick()).toEqual(['case-1']);
    expect(pty.isPending('case-1')).toBe(false);
    // A late confirmation confirms nothing, but the turn stays Orchtopus's own.
    expect(pty.onPromptSubmitted(SESSION, sha256Hex('first'))).toBeNull();
    expect(pty.isOwnPrompt(SESSION, sha256Hex('first'))).toBe(true);
    // The lane is free, but the dropped text may still sit on the line (X13): nothing is typed
    // until the user clears it with a lone Enter or Ctrl+C after the drop.
    expect(write).toHaveBeenCalledTimes(1);
    keystrokes.set(SESSION, { at: ms - 1, kind: 'interrupt' });
    ms += PTY_TYPING_PAUSE_S * 1000;
    pty.tick();
    expect(write).toHaveBeenCalledTimes(1);
    keystrokes.set(SESSION, { at: ms, kind: 'interrupt' });
    ms += PTY_TYPING_PAUSE_S * 1000;
    pty.tick();
    expect(typed().at(-1)).toEqual([SESSION, 'second\r']);
  });

  it('a write that throws at once is tried again on a later tick', () => {
    write.mockImplementationOnce(() => {
      throw new Error('no terminal');
    });
    const pty = make();
    pty.enqueue('case-1', SESSION, 'hello');
    expect(() => pty.tick()).not.toThrow();
    expect(pty.stage('case-1')).toBe('queued');
    pty.tick();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('drop with queuedOnly leaves a turn that is already typed', async () => {
    const pty = make();
    pty.enqueue('case-1', SESSION, 'hello');
    pty.enqueue('case-2', OTHER, 'other');
    expect(pty.drop('case-2', { queuedOnly: true })).toBe(true);
    pty.tick();
    await flush();
    expect(pty.drop('case-1', { queuedOnly: true })).toBe(false);
    expect(pty.stage('case-1')).toBe('typed');
    expect(pty.drop('case-1')).toBe(true);
    expect(pty.stage('case-1')).toBeNull();
  });
});
