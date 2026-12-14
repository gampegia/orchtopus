// Background window mode for test runs (e2e, smoke): the app renders normally for Playwright but
// never shows up on the user's screen, never takes focus and stays out of the taskbar.
import type { BrowserWindow, BrowserWindowConstructorOptions, Rectangle } from 'electron';

/** Set to '1' to keep the main window off screen and unfocused (used by e2e runs). */
export const BACKGROUND_WINDOW_ENV = 'ORCHTOPUS_BACKGROUND_WINDOW';

type Env = Readonly<Record<string, string | undefined>>;

/** Distance in pixels between the right edge of the rightmost display and the window. */
const OFFSCREEN_GAP = 2000;

export function isBackgroundWindow(env: Env): boolean {
  return env[BACKGROUND_WINDOW_ENV] === '1';
}

/** A window position right of every display, so no part of the window is on any screen. */
export function offscreenPosition(displays: readonly { bounds: Rectangle }[]): {
  x: number;
  y: number;
} {
  const right = Math.max(0, ...displays.map(({ bounds }) => bounds.x + bounds.width));
  const top = Math.min(0, ...displays.map(({ bounds }) => bounds.y));
  return { x: right + OFFSCREEN_GAP, y: top };
}

/**
 * In background mode: the window opens off all displays and out of the taskbar, and its page
 * keeps full speed although no one sees it. Otherwise the options are returned unchanged.
 */
export function withBackgroundWindowOptions(
  options: BrowserWindowConstructorOptions,
  env: Env,
  displays: readonly { bounds: Rectangle }[],
): BrowserWindowConstructorOptions {
  if (!isBackgroundWindow(env)) return options;
  return {
    ...options,
    ...offscreenPosition(displays),
    skipTaskbar: true,
    webPreferences: { ...options.webPreferences, backgroundThrottling: false },
  };
}

export function showMainWindow(
  window: Pick<BrowserWindow, 'show' | 'showInactive'>,
  env: Env,
): void {
  if (isBackgroundWindow(env)) {
    window.showInactive();
  } else {
    window.show();
  }
}

/** Brings the window to the front; in background mode it only makes sure the window is shown. */
export function focusMainWindow(
  window: Pick<
    BrowserWindow,
    'show' | 'showInactive' | 'focus' | 'restore' | 'isMinimized' | 'isDestroyed'
  > | null,
  env: Env,
): void {
  if (window === null || window.isDestroyed()) return;
  if (isBackgroundWindow(env)) {
    window.showInactive();
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}
