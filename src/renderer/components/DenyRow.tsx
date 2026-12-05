import { useEffect, useId, useRef } from 'react';

/**
 * The Deny row (spec 4.1): an optional note for Claude, "Deny, keep going" (Enter) and
 * "Deny and stop". Esc closes it. It replaces the card's actions while it is open.
 */
export function DenyRow(props: {
  note: string;
  busy: boolean;
  onNote: (note: string) => void;
  onDeny: (stop: boolean) => void;
  onClose: () => void;
}): React.JSX.Element {
  const input = useRef<HTMLInputElement>(null);
  const noteId = useId();
  useEffect(() => {
    input.current?.focus();
  }, []);

  return (
    <div className="deny-row" role="group" aria-label="Deny">
      <label className="field-label" htmlFor={noteId}>
        Note for Claude (optional)
      </label>
      <input
        ref={input}
        id={noteId}
        type="text"
        className="input"
        value={props.note}
        placeholder="For example: use pnpm instead"
        onChange={(event) => {
          props.onNote(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            if (!props.busy) props.onDeny(false);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            props.onClose();
          }
        }}
      />
      <div className="case-actions">
        <button
          type="button"
          className="btn primary"
          disabled={props.busy}
          aria-keyshortcuts="Enter"
          onClick={() => {
            props.onDeny(false);
          }}
        >
          Deny, keep going <kbd className="kbd">Enter</kbd>
        </button>
        <button
          type="button"
          className="btn"
          disabled={props.busy}
          onClick={() => {
            props.onDeny(true);
          }}
        >
          Deny and stop
        </button>
        <button
          type="button"
          className="btn ghost"
          aria-keyshortcuts="Escape"
          onClick={props.onClose}
        >
          Cancel <kbd className="kbd">Esc</kbd>
        </button>
      </div>
    </div>
  );
}
