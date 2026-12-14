import { Lock } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ActionResult } from '../cases/case-actions';
import { createHoldController, type HoldState } from '../cases/hold';

export const HOLD_HINT = 'Not available by hotkey or remote';

export interface HoldButtonProps {
  /** The idle label, for example "Hold to allow once". */
  label: string;
  holdMs: number;
  /** Shown instead of the label once the hold was used ("Allowed once · sent to upload-fix"). */
  doneText: string | null;
  disabled?: boolean;
  /**
   * Called once when the hold completes. A returned promise that resolves `ok: false`, or
   * rejects, snaps the button back so the user can hold again.
   */
  onComplete: () => Promise<ActionResult> | undefined;
}

/**
 * The only way to allow a dangerous command (DESIGN.md sections 6 and 10). It reacts to pointer
 * events and nothing else: Enter, Space and a keyboard click do nothing. The fill is CSS, driven
 * by `data-hold`; there are no inline styles.
 */
export function HoldButton(props: HoldButtonProps): React.JSX.Element {
  const { holdMs, disabled = false } = props;
  const hintId = useId();
  const [phase, setPhase] = useState<HoldState>('idle');
  // A failed action builds a new controller, so the next hold starts clean.
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(props.onComplete);
  const firedFor = useRef(-1);
  useEffect(() => {
    latest.current = props.onComplete;
  });

  const build = useCallback(
    () =>
      createHoldController({
        holdMs,
        setTimer: (callback, ms) => setTimeout(callback, ms),
        clearTimer: (handle) => {
          clearTimeout(handle);
        },
        onComplete: () => {
          setPhase('done');
        },
      }),
    [holdMs],
  );
  const [controller, setController] = useState(build);

  const reset = useCallback(() => {
    setController(build());
    setAttempt((count) => count + 1);
    setPhase('idle');
  }, [build]);

  // The hold completed: tell the owner once per attempt. A failed action snaps the button back.
  useEffect(() => {
    if (phase !== 'done' || firedFor.current === attempt) return;
    firedFor.current = attempt;
    latest.current()?.then(
      (outcome) => {
        if (!outcome.ok) reset();
      },
      () => {
        reset();
      },
    );
  }, [phase, attempt, reset]);

  useEffect(
    () => () => {
      controller.up();
    },
    [controller],
  );

  // The owner disabled the button mid-hold (another action started): drop the hold.
  const [wasDisabled, setWasDisabled] = useState(disabled);
  if (disabled !== wasDisabled) {
    setWasDisabled(disabled);
    if (disabled && phase === 'holding') setPhase('releasing');
  }
  useEffect(() => {
    if (disabled) controller.up();
  }, [disabled, controller]);

  const release = (): void => {
    controller.up();
    setPhase(controller.state());
  };

  const shown: HoldState = props.doneText === null ? phase : 'done';
  // Chromium sends pointer events to a disabled button, so the handler checks as well.
  const locked = disabled || shown === 'done';
  const seconds = holdMs / 1000;

  return (
    <span className="hold-group">
      <button
        type="button"
        className="btn hold"
        data-hold={shown}
        disabled={locked}
        aria-describedby={hintId}
        onPointerDown={(event) => {
          if (event.button > 0 || locked) return;
          controller.down();
          setPhase(controller.state());
        }}
        onPointerUp={release}
        onPointerLeave={release}
        onPointerCancel={release}
        onBlur={release}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') event.preventDefault();
        }}
        onKeyUp={(event) => {
          if (event.key === 'Enter' || event.key === ' ') event.preventDefault();
        }}
        onClick={(event) => {
          event.preventDefault();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
        }}
      >
        <span className="hold-fill" aria-hidden="true" />
        <span className="hold-label">{props.doneText ?? props.label}</span>
        {props.doneText === null ? (
          <span className="hold-sec">{`${String(seconds)} s`}</span>
        ) : null}
      </button>
      <span className="hint" id={hintId}>
        <Lock className="icon-small" strokeWidth={1.5} aria-hidden="true" />
        {HOLD_HINT}
      </span>
    </span>
  );
}
