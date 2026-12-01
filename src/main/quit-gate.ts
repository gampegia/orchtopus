// The gate between a window close and the quit sheet (spec 4.3). A close is held while the
// renderer shows the sheet; only the user's answer, a renderer that is gone or a renderer that
// does not answer in time lets the window go. Pure: no Electron import, so a unit test runs it.

/** How long the renderer has to say the sheet is up (or answer) before the window just closes. */
export const QUIT_ANSWER_TIMEOUT_MS = 2000;

export type QuitAnswer = 'quit' | 'stay';

export interface QuitGateDeps {
  /** False once the renderer is destroyed or has crashed. */
  rendererAlive(): boolean;
  /** Tells the renderer to check the needs-you count and show the sheet (or answer at once). */
  askRenderer(): void;
  /** Quits the app. The window close that follows is not held. */
  quit(): void;
}

export interface QuitGate {
  /** The window's `close` handler: calls `preventDefault` when it holds the window open. */
  onClose(event: { preventDefault(): void }): void;
  /** The renderer's answer; ignored unless a sheet is open. */
  answer(answer: QuitAnswer): void;
  /** The renderer is alive and the sheet is on screen: wait for the user, not the clock. */
  sheetShown(): void;
  /** The app is quitting for another reason (`before-quit`): no sheet, every close goes through. */
  allowClose(): void;
  /** The renderer was reloaded or died: the sheet is gone, so the next close asks again. */
  reset(): void;
}

/** True while the window's page can answer: not destroyed and not crashed. */
export function isRendererUsable(contents: {
  isDestroyed(): boolean;
  isCrashed(): boolean;
}): boolean {
  return !contents.isDestroyed() && !contents.isCrashed();
}

type Phase = 'idle' | 'asking' | 'quitting';

export function createQuitGate(deps: QuitGateDeps): QuitGate {
  let phase: Phase = 'idle';
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const quitNow = (): void => {
    clearTimer();
    phase = 'quitting';
    deps.quit();
  };

  return {
    onClose: (event) => {
      // After the answer "quit" (or a gone renderer) every close goes through.
      if (phase === 'quitting') return;
      if (!deps.rendererAlive()) {
        phase = 'quitting';
        return;
      }
      event.preventDefault();
      // A close while the sheet is open asks again and starts the clock again: a live renderer
      // shows the same sheet and says so, a hung one does not, and then the app quits.
      phase = 'asking';
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        if (phase === 'asking') quitNow();
      }, QUIT_ANSWER_TIMEOUT_MS);
      deps.askRenderer();
    },
    answer: (answer) => {
      if (phase !== 'asking') return;
      if (answer === 'quit') {
        quitNow();
        return;
      }
      clearTimer();
      phase = 'idle';
    },
    sheetShown: () => {
      if (phase === 'asking') clearTimer();
    },
    reset: () => {
      if (phase !== 'asking') return;
      clearTimer();
      phase = 'idle';
    },
    allowClose: () => {
      clearTimer();
      phase = 'quitting';
    },
  };
}
