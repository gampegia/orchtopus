import { Dialog } from '@base-ui/react/dialog';
import { useEffect, useRef, useState } from 'react';
import type { PreloadApi } from '../../shared/preload-api';
import { needsYouDisplay } from '../cases/needs-you';
import { useNeedsYou } from '../cases/use-needs-you';
import { useAppStore } from '../state/store';

const SECOND_SENTENCE =
  'Sessions keep running. If Orchtopus stays closed, permission prompts move to the terminal when their wait ends, and dangerous commands stay parked.';

/** The sheet's text for a count; null means the app cannot tell yet. */
function sheetText(count: number | null): string {
  if (count === null) return `Orchtopus cannot tell yet how many cases wait. ${SECOND_SENTENCE}`;
  // The count can fall to 0 while the sheet is open.
  const first =
    count === 0 ? 'No case waits.' : count === 1 ? '1 case waits.' : `${String(count)} cases wait.`;
  return `${first} ${SECOND_SENTENCE}`;
}

/**
 * Asked when the user closes the window while cases wait. The safe choice is the primary one and
 * has the focus: **Stay** answers to Enter and Esc, **Quit anyway** is secondary.
 */
export function QuitSheet(props: {
  count: number | null;
  onStay: () => void;
  onQuit: () => void;
}): React.JSX.Element {
  const stay = useRef<HTMLButtonElement>(null);
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) props.onStay();
      }}
    >
      <Dialog.Portal>
        <Dialog.Popup
          className="dialog panel"
          initialFocus={stay}
          onKeyDown={(event) => {
            // Enter anywhere except on Quit anyway means Stay; Esc is the dialog's own close.
            if (event.key !== 'Enter' || !(event.target instanceof HTMLElement)) return;
            if (event.target.closest('[data-quit]') !== null) return;
            event.preventDefault();
            props.onStay();
          }}
        >
          <Dialog.Title className="dialog-title">Quit Orchtopus?</Dialog.Title>
          <Dialog.Description render={<div />} className="dialog-text">
            <p>{sheetText(props.count)}</p>
          </Dialog.Description>
          <div className="dialog-actions">
            <button type="button" className="btn" data-quit="" onClick={props.onQuit}>
              Quit anyway
            </button>
            <button
              ref={stay}
              type="button"
              className="btn primary"
              aria-keyshortcuts="Enter Escape"
              onClick={props.onStay}
            >
              Stay{' '}
              <kbd className="kbd" aria-hidden="true">
                Enter
              </kbd>
            </button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export type QuitPreload = Pick<PreloadApi, 'onQuitRequested' | 'answerQuit' | 'quitSheetShown'>;

/**
 * Listens for the window close. No case waiting (known 0) answers `quit` at once; any other
 * count, an unknown one included, shows the sheet and tells main it is on screen.
 */
export function QuitSheetHost(props: { preload?: QuitPreload }): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  // Live: the text follows the count while the sheet is open.
  const needsYou = useNeedsYou();
  const { preload } = props;

  useEffect(() => {
    const api = preload ?? window.orchtopus;
    return api.onQuitRequested(() => {
      const { state, connection } = useAppStore.getState();
      const display = needsYouDisplay({
        needsYou: state.needsYou,
        ready: state.ready,
        connection,
      });
      if (display.count === 0) {
        void api.answerQuit('quit');
        return;
      }
      // A repeated request (main asks again) keeps the one sheet.
      setOpen(true);
      void api.quitSheetShown();
    });
  }, [preload]);

  if (!open) return null;
  const api = preload ?? window.orchtopus;
  return (
    <QuitSheet
      count={needsYou.count}
      onStay={() => {
        setOpen(false);
        void api.answerQuit('stay');
      }}
      onQuit={() => {
        setOpen(false);
        void api.answerQuit('quit');
      }}
    />
  );
}
