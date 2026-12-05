import type { BrowserWindowConstructorOptions } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import {
  focusMainWindow,
  isBackgroundWindow,
  offscreenPosition,
  showMainWindow,
  withBackgroundWindowOptions,
} from './show-window';

const BACKGROUND = { ORCHTOPUS_BACKGROUND_WINDOW: '1' };
const NOT_BACKGROUND: [string, Record<string, string>][] = [
  ['unset', {}],
  ['0', { ORCHTOPUS_BACKGROUND_WINDOW: '0' }],
  ['true', { ORCHTOPUS_BACKGROUND_WINDOW: 'true' }],
  ['empty', { ORCHTOPUS_BACKGROUND_WINDOW: '' }],
];

const DISPLAYS = [
  { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
  { bounds: { x: -1280, y: -200, width: 1280, height: 1024 } },
  { bounds: { x: 1920, y: 100, width: 2560, height: 1440 } },
];

function fakeWindow(minimized = false) {
  return {
    show: vi.fn(),
    showInactive: vi.fn(),
    focus: vi.fn(),
    restore: vi.fn(),
    isMinimized: vi.fn(() => minimized),
    isDestroyed: vi.fn(() => false),
  };
}

function baseOptions(): BrowserWindowConstructorOptions {
  return { width: 1440, height: 900, show: false, webPreferences: { sandbox: true } };
}

describe('isBackgroundWindow', () => {
  it('is true only when ORCHTOPUS_BACKGROUND_WINDOW is 1', () => {
    expect(isBackgroundWindow(BACKGROUND)).toBe(true);
    for (const [, env] of NOT_BACKGROUND) expect(isBackgroundWindow(env)).toBe(false);
  });
});

describe('showMainWindow', () => {
  it('shows the window without focus when ORCHTOPUS_BACKGROUND_WINDOW is 1', () => {
    const window = fakeWindow();
    showMainWindow(window, BACKGROUND);
    expect(window.showInactive).toHaveBeenCalledTimes(1);
    expect(window.show).not.toHaveBeenCalled();
  });

  it.each(NOT_BACKGROUND)('shows the window normally when the variable is %s', (_label, env) => {
    const window = fakeWindow();
    showMainWindow(window, env);
    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.showInactive).not.toHaveBeenCalled();
  });
});

describe('focusMainWindow', () => {
  it('restores, shows and focuses the window in normal mode', () => {
    const window = fakeWindow(true);
    focusMainWindow(window, {});
    expect(window.restore).toHaveBeenCalledTimes(1);
    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.focus).toHaveBeenCalledTimes(1);
  });

  it('does not restore a window that is not minimized', () => {
    const window = fakeWindow(false);
    focusMainWindow(window, {});
    expect(window.restore).not.toHaveBeenCalled();
    expect(window.focus).toHaveBeenCalledTimes(1);
  });

  it('only shows the window inactive in background mode: no restore, no focus', () => {
    const window = fakeWindow(true);
    focusMainWindow(window, BACKGROUND);
    expect(window.showInactive).toHaveBeenCalledTimes(1);
    expect(window.restore).not.toHaveBeenCalled();
    expect(window.show).not.toHaveBeenCalled();
    expect(window.focus).not.toHaveBeenCalled();
  });

  it('does nothing for a missing or destroyed window', () => {
    expect(() => {
      focusMainWindow(null, {});
    }).not.toThrow();
    const window = { ...fakeWindow(), isDestroyed: vi.fn(() => true) };
    focusMainWindow(window, {});
    expect(window.show).not.toHaveBeenCalled();
    expect(window.focus).not.toHaveBeenCalled();
  });
});

describe('offscreenPosition', () => {
  it('places the window to the right of every display, at the top of the highest one', () => {
    const { x, y } = offscreenPosition(DISPLAYS);
    expect(x).toBeGreaterThan(1920 + 2560);
    expect(y).toBe(-200);
  });

  it('works without displays', () => {
    expect(offscreenPosition([])).toEqual({ x: 2000, y: 0 });
  });
});

describe('withBackgroundWindowOptions', () => {
  it('returns the options unchanged outside background mode', () => {
    for (const [, env] of NOT_BACKGROUND) {
      const options = baseOptions();
      expect(withBackgroundWindowOptions(options, env, DISPLAYS)).toBe(options);
    }
  });

  it('moves the window off all displays, out of the taskbar, and keeps rendering', () => {
    const options = baseOptions();
    const result = withBackgroundWindowOptions(options, BACKGROUND, DISPLAYS);
    const { x, y } = offscreenPosition(DISPLAYS);
    expect(result).toMatchObject({
      width: 1440,
      height: 900,
      show: false,
      x,
      y,
      skipTaskbar: true,
      webPreferences: { sandbox: true, backgroundThrottling: false },
    });
    // The input is not changed.
    expect(options).toEqual(baseOptions());
  });
});
