import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQuitGate, isRendererUsable, QUIT_ANSWER_TIMEOUT_MS } from './quit-gate';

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

  // The renderer keeps one sheet: a repeated request shows the same sheet (QuitSheetHost test).
  it('asks the renderer again on a second close while the sheet is open', () => {
    const { close, asked, quit } = setup();
    expect(close()).toBe(true);
    expect(close()).toBe(true);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(quit).not.toHaveBeenCalled();
  });

  it('quits within 2000 ms of a second close when the renderer no longer answers', () => {
    const { close, gate, quit } = setup();
    close();
    gate.sheetShown();
    vi.advanceTimersByTime(60_000);
    expect(quit).not.toHaveBeenCalled();
    // The renderer hung after it showed the sheet: it sends no new "shown".
    expect(close()).toBe(true);
    vi.advanceTimersByTime(1999);
    expect(quit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('keeps waiting when the renderer answers the second ask', () => {
    const { close, gate, quit } = setup();
    close();
    gate.sheetShown();
    close();
    gate.sheetShown();
    vi.advanceTimersByTime(60_000);
    expect(quit).not.toHaveBeenCalled();
  });

  it('goes back to idle on reset, so the next close asks again', () => {
    const { close, gate, quit, asked } = setup();
    close();
    gate.sheetShown();
    gate.reset();
    vi.advanceTimersByTime(60_000);
    expect(quit).not.toHaveBeenCalled();
    expect(close()).toBe(true);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('does not reset a gate that is already quitting', () => {
    const { close, gate } = setup();
    close();
    gate.answer('quit');
    gate.reset();
    expect(close()).toBe(false);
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

  it('quits at once when the renderer crashed', () => {
    expect(isRendererUsable({ isDestroyed: () => false, isCrashed: () => true })).toBe(false);
    expect(isRendererUsable({ isDestroyed: () => true, isCrashed: () => false })).toBe(false);
    expect(isRendererUsable({ isDestroyed: () => false, isCrashed: () => false })).toBe(true);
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

// index.ts needs Electron, so a unit test cannot run it: this pins that the window wiring exists.
describe('main window wiring', () => {
  const source = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

  it('lets Windows logoff and shutdown through the gate', () => {
    for (const event of ['query-session-end', 'session-end']) {
      const at = source.indexOf(`window.on('${event}'`);
      expect(at).toBeGreaterThan(-1);
      expect(source.slice(at, at + 120)).toContain('quitGate.allowClose()');
    }
  });

  it('resets the gate when the page reloads or dies', () => {
    expect(source).toContain("'render-process-gone'");
    expect(source).toContain("'did-start-navigation'");
    expect(source).toContain('quitGate.reset()');
  });
});
