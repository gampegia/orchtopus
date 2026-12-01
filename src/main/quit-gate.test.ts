import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQuitGate, QUIT_ANSWER_TIMEOUT_MS } from './quit-gate';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function setup(alive = true) {
  const state = { alive };
  const asked = vi.fn();
  const quit = vi.fn();
  const gate = createQuitGate({ rendererAlive: () => state.alive, askRenderer: asked, quit });
  /** A close event: returns whether the gate held the window open. */
  const close = (): boolean => {
    const preventDefault = vi.fn();
    gate.onClose({ preventDefault });
    return preventDefault.mock.calls.length > 0;
  };
  return { gate, asked, quit, close, state };
}

describe('quit gate', () => {
  it('holds the window and asks the renderer on a close', () => {
    const { close, asked, quit } = setup();
    expect(close()).toBe(true);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
  });

  it('quits when the renderer answers quit', () => {
    const { close, gate, quit } = setup();
    close();
    gate.answer('quit');
    expect(quit).toHaveBeenCalledTimes(1);
    // The window then closes for real: the next close is not held.
    expect(close()).toBe(false);
  });

  it('keeps the window when the renderer answers stay, and asks again on the next close', () => {
    const { close, gate, quit, asked } = setup();
    close();
    gate.answer('stay');
    vi.advanceTimersByTime(QUIT_ANSWER_TIMEOUT_MS * 2);
    expect(quit).not.toHaveBeenCalled();
    expect(close()).toBe(true);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('quits when no answer comes within 2000 ms, so a hung renderer never traps the user', () => {
    const { close, quit } = setup();
    close();
    vi.advanceTimersByTime(1999);
    expect(quit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(QUIT_ANSWER_TIMEOUT_MS).toBe(2000);
  });

  it('waits for the user once the renderer says the sheet is on screen', () => {
    const { close, gate, quit } = setup();
    close();
    gate.sheetShown();
    vi.advanceTimersByTime(60_000);
    expect(quit).not.toHaveBeenCalled();
    gate.answer('stay');
    expect(close()).toBe(true);
  });

  it('starts no second sheet on a second close while the sheet is open', () => {
    const { close, asked, quit } = setup();
    expect(close()).toBe(true);
    expect(close()).toBe(true);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
  });

  it('lets the window close at once when the renderer is gone', () => {
    const { close, asked, state } = setup();
    state.alive = false;
    expect(close()).toBe(false);
    expect(asked).not.toHaveBeenCalled();
  });

  it('lets every close through once the app is quitting for another reason', () => {
    const { close, gate, asked } = setup();
    gate.allowClose();
    expect(close()).toBe(false);
    expect(asked).not.toHaveBeenCalled();
  });

  it('ignores an answer when no sheet is open', () => {
    const { gate, quit } = setup();
    gate.answer('quit');
    expect(quit).not.toHaveBeenCalled();
  });

  it('does not quit a second time when a late timer would fire after an answer', () => {
    const { close, gate, quit } = setup();
    close();
    gate.answer('quit');
    vi.advanceTimersByTime(10_000);
    expect(quit).toHaveBeenCalledTimes(1);
  });
});
