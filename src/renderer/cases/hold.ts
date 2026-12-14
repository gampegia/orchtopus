// The hold gesture of "Hold to allow once" as a small state machine, with injected timers so a
// test can drive it. The component feeds it pointer events only; no key ever reaches it.

export type HoldState = 'idle' | 'holding' | 'releasing' | 'done';

export interface HoldController {
  /** Starts the hold. Ignored while holding and after done. */
  down(): void;
  /** Ends a hold that is still running. Changes nothing when idle or done. */
  up(): void;
  state(): HoldState;
}

export interface HoldOptions<Handle> {
  holdMs: number;
  /** Called once, when the pointer has been down for `holdMs`. */
  onComplete(): void;
  setTimer(callback: () => void, ms: number): Handle;
  clearTimer(handle: Handle): void;
}

export function createHoldController<Handle>(opts: HoldOptions<Handle>): HoldController {
  let state: HoldState = 'idle';
  let timer: Handle | null = null;

  return {
    down: () => {
      if (state === 'holding' || state === 'done') return;
      state = 'holding';
      timer = opts.setTimer(() => {
        timer = null;
        state = 'done';
        opts.onComplete();
      }, opts.holdMs);
    },
    up: () => {
      if (state !== 'holding') return;
      if (timer !== null) opts.clearTimer(timer);
      timer = null;
      state = 'releasing';
    },
    state: () => state,
  };
}
