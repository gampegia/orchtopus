import { useEffect, useRef, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import {
  isIgnoredFilesError,
  type IgnoredFilesError,
  type RemoveSessionBody,
  type SessionView,
} from '../../shared/api-types';
import { ApiRequestError } from '../api/client';
import { apiClient } from '../state/store';

/** The list's accessible name; with a cut list it says how many of how many are shown. */
function listName(ignored: IgnoredFilesError): string {
  if (ignored.more === 0) return 'Ignored files';
  const shown = ignored.entries.length;
  return `Ignored files, first ${String(shown)} of ${String(shown + ignored.more)}`;
}

/**
 * Confirms removing a session: the worktree folder goes, the branch stays. Esc cancels. When
 * the worktree holds ignored files, the dialog lists them and the remove goes on only with
 * **Remove with these files**, which confirms exactly that list by its digest.
 */
export function ConfirmRemoveDialog({
  session,
  open,
  onOpenChange,
}: {
  session: SessionView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ignored, setIgnored] = useState<IgnoredFilesError | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  // The button was disabled during the request and now carries a new label: give it focus
  // back, so a keyboard user is not left on the dialog itself.
  useEffect(() => {
    if (ignored !== null) confirmRef.current?.focus();
  }, [ignored]);

  const change = (next: boolean): void => {
    if (pending) return;
    if (!next) {
      setError(null);
      setIgnored(null);
    }
    onOpenChange(next);
  };

  const remove = (): void => {
    const body: RemoveSessionBody =
      ignored === null
        ? { confirm: true }
        : { confirm: true, deleteIgnored: { digest: ignored.digest } };
    setPending(true);
    setError(null);
    apiClient()
      .delete(`/v1/sessions/${encodeURIComponent(session.id)}`, body)
      .then(() => {
        setPending(false);
        setIgnored(null);
        onOpenChange(false);
      })
      .catch((reason: unknown) => {
        setPending(false);
        if (reason instanceof ApiRequestError && isIgnoredFilesError(reason.body)) {
          // A second answer means the files changed after the user saw the list.
          if (ignored !== null) setError('The list changed. Check it again before you remove.');
          setIgnored(reason.body);
          return;
        }
        setError(
          reason instanceof ApiRequestError ? reason.message : 'Could not remove the session',
        );
      });
  };

  return (
    <Dialog.Root open={open} onOpenChange={change}>
      <Dialog.Portal>
        <Dialog.Popup className="dialog panel">
          <Dialog.Title className="dialog-title">Remove {session.task}?</Dialog.Title>
          <Dialog.Description render={<div />} className="dialog-text">
            <p>
              Stops the session and deletes its worktree folder{' '}
              <span className="mono path">{session.worktreePath}</span>.
            </p>
            <p>
              The branch <span className="mono">{session.branch}</span> is kept.
            </p>
            <p>
              If a check fails, nothing is stopped or deleted. If the folder cannot be deleted after
              the stop, the session stays stopped and the folder is kept.
            </p>
          </Dialog.Description>
          {ignored !== null && (
            // A status region, so a screen reader reads the note and the list when they appear.
            <div className="dialog-files" role="status">
              <p className="dialog-text">
                Git ignores these files, so no commit holds them. Removing the folder deletes them.
              </p>
              {/* Focusable, so the list scrolls by keyboard; the name carries the count. */}
              <ul className="dialog-file-list mono" aria-label={listName(ignored)} tabIndex={0}>
                {ignored.entries.map((entry) => (
                  <li key={entry}>{entry}</li>
                ))}
              </ul>
              {ignored.more > 0 && (
                <p className="dialog-file-more">and {String(ignored.more)} more</p>
              )}
            </div>
          )}
          {error !== null && (
            <p className="dialog-error" role="alert">
              {error}
            </p>
          )}
          <div className="dialog-actions">
            <Dialog.Close className="btn ghost" disabled={pending}>
              Cancel
            </Dialog.Close>
            <button
              ref={confirmRef}
              type="button"
              className="btn primary"
              disabled={pending}
              onClick={remove}
            >
              {ignored === null ? 'Remove' : 'Remove with these files'}
            </button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
