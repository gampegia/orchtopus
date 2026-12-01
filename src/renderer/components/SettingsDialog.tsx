// The settings dialog. M2 has no settings screen, so it holds one section: notification
// registration. The switches for what notifies come with the settings screen (backlog).
import { useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { ApiRequestError } from '../api/client';
import { apiClient } from '../state/store';

type Outcome = { kind: 'done' } | { kind: 'failed'; message: string };

const DONE_TEXT = 'Notification registration removed. Restart Orchtopus to register it again.';
const FALLBACK_REASON = 'the request did not go through';

/** The reason in an answer that reports `ok: false`, or null when the answer says ok. */
function refusalOf(answer: unknown): string | null {
  if (typeof answer !== 'object' || answer === null) return null;
  const { ok, reason } = answer as { ok?: unknown; reason?: unknown };
  if (ok !== false) return null;
  return typeof reason === 'string' && reason !== '' ? reason : FALLBACK_REASON;
}

export function SettingsDialog({ onClose }: { onClose: () => void }): React.JSX.Element {
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const reset = (): void => {
    // The button stays focusable while the request runs (aria-disabled), so this guard is what
    // stops a second press.
    if (pending) return;
    setPending(true);
    setOutcome(null);
    apiClient()
      .post<unknown>('/v1/notifications/reset')
      .then((answer) => {
        setPending(false);
        const refusal = refusalOf(answer);
        setOutcome(refusal === null ? { kind: 'done' } : { kind: 'failed', message: refusal });
      })
      .catch((reason: unknown) => {
        setPending(false);
        setOutcome({
          kind: 'failed',
          message: reason instanceof ApiRequestError ? reason.message : FALLBACK_REASON,
        });
      });
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Popup className="dialog panel">
          <Dialog.Title className="dialog-title">Settings</Dialog.Title>
          <section className="settings-section" aria-labelledby="settings-notifications">
            <h3 id="settings-notifications" className="settings-heading">
              Notifications
            </h3>
            <Dialog.Description className="dialog-text">
              Windows keeps a shortcut and a registry entry so a click on a toast reaches Orchtopus.
              If clicks stop working, remove them. The next start writes them again.
            </Dialog.Description>
            <div className="settings-row">
              <button type="button" className="btn" aria-disabled={pending} onClick={reset}>
                Reset notification registration
              </button>
            </div>
            {outcome?.kind === 'done' && (
              <p className="dialog-text" role="status">
                {DONE_TEXT}
              </p>
            )}
            {outcome?.kind === 'failed' && (
              <p className="dialog-error" role="alert">
                Could not reset: {outcome.message}
              </p>
            )}
          </section>
          <div className="dialog-actions">
            <Dialog.Close className="btn primary">Close</Dialog.Close>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
