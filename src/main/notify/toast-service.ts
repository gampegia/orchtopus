// Shows, replaces and removes the private toasts (spec 4.5). One toast per case, tagged with the
// case id. A failure never reaches the caller: a toast is a courtesy, the inbox always has the
// case. Every kind of failure is logged once per run, so a broken Windows setup does not flood
// the log. The Notification class is injected, so a unit test runs without Electron.
import type { CaseKind } from '../../shared/cases';
import { isBackgroundWindow } from '../show-window';
import { shouldToast, type NotifyCase } from './rules';
import type { ToastRecordEntry, ToastRecordStore } from './toast-record';
import { buildToast, toastXml, type ToastOptions } from './toast-xml';

/** How long a show-then-close toast stays, so Windows registers the replace before the close. */
export const HYGIENE_CLOSE_MS = 500;
const LOG_ERROR_LIMIT = 120;

/** The part of an Electron `Notification` instance the service uses. */
export interface ToastLike {
  show(): void;
  close(): void;
  on(event: 'failed', listener: (event: unknown, error: string) => void): unknown;
}

/** The part of Electron's `Notification` class the service uses. */
export interface NotificationClass {
  new (options: ToastOptions): ToastLike;
  isSupported(): boolean;
}

export interface ToastServiceDeps {
  Notification: NotificationClass;
  store: ToastRecordStore;
  /** One entry per Orchtopus window; see `isWindowFocused`. */
  windows(): { focused: boolean }[];
  enabled: (kind: CaseKind) => boolean;
  /** The opt-in for `scenario="urgent"` on a dangerous command. Off in M2. */
  urgentForDanger: boolean;
  log(message: string): void;
  /** Read for ORCHTOPUS_BACKGROUND_WINDOW=1 (test runs): then nothing is ever shown. */
  env?: Readonly<Record<string, string | undefined>>;
}

export interface ToastService {
  /** A case opened: toasts when the rules say so. Never throws. */
  onCaseOpened(c: NotifyCase): void;
  /** A case reached a final state (or a parked danger case was decided): removes its toast. */
  onCaseFinal(caseId: string): void;
  /**
   * At start: toasts of recorded cases that are final by now go by show-then-close, because
   * Electron cannot list or remove toasts of an earlier run. Resolves when they are closed.
   */
  hygiene(isFinal: (caseId: string) => boolean): Promise<void>;
  /** Closes every toast of this run (the first step of a registration reset). */
  closeAll(): void;
  /** The registration is gone: no toast shows until the next start. */
  markReset(): void;
}

function describe(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, LOG_ERROR_LIMIT);
}

export function createToastService(deps: ToastServiceDeps): ToastService {
  const instances = new Map<string, ToastLike>();
  const record = new Map<string, ToastRecordEntry>();
  // Entries removed before the file was read must not come back from it.
  const dropped = new Set<string>();
  const logged = new Set<string>();
  let reset = false;

  const logOnce = (key: string, message: string): void => {
    if (logged.has(key)) return;
    logged.add(key);
    deps.log(message);
  };

  const loaded: Promise<void> = deps.store
    .load()
    .then((entries) => {
      for (const entry of entries) {
        if (!record.has(entry.caseId) && !dropped.has(entry.caseId)) {
          record.set(entry.caseId, entry);
        }
      }
    })
    .catch((error: unknown) => {
      logOnce('record-load', `Toast record not read: ${describe(error)}`);
    });

  // Saves are chained, and the first one waits for the file's own entries, so a save never
  // overwrites what an earlier run recorded.
  let writing: Promise<void> = Promise.resolve();
  const persist = (): void => {
    writing = writing
      .then(() => loaded)
      .then(() => deps.store.save([...record.values()]))
      .catch((error: unknown) => {
        logOnce('record-save', `Toast record not saved: ${describe(error)}`);
      });
  };

  const dropEntry = (caseId: string): void => {
    record.delete(caseId);
    dropped.add(caseId);
  };

  // A test run (e2e, smoke) never puts a toast on the user's screen.
  const background = isBackgroundWindow(deps.env ?? process.env);

  const supported = (): boolean => {
    if (background) return false;
    try {
      return deps.Notification.isSupported();
    } catch {
      return false;
    }
  };

  /** Creates and shows one toast; null when it could not be shown. */
  const show = (options: ToastOptions): ToastLike | null => {
    const outcome = { failed: false };
    try {
      const toast = new deps.Notification(options);
      toast.on('failed', (_event, error) => {
        outcome.failed = true;
        logOnce('failed', `A toast failed: ${describe(error)}`);
        // A failure after show() returned: the toast never reached Windows, so nothing is there
        // to close and nothing for the next start's hygiene to remove.
        if (instances.get(options.id) === toast) {
          instances.delete(options.id);
          dropEntry(options.id);
          persist();
        }
      });
      toast.show();
      return outcome.failed ? null : toast;
    } catch (error: unknown) {
      logOnce('construct', `A toast could not be shown: ${describe(error)}`);
      return null;
    }
  };

  /** Shows the toast of a recorded case again and closes it: Windows replaces it by tag. */
  const flashClose = async (entry: ToastRecordEntry): Promise<void> => {
    if (reset || !supported()) return;
    const flash = show({
      toastXml: toastXml(entry.kind, entry.caseId, false),
      id: entry.caseId,
      groupId: entry.groupId,
    });
    if (flash === null) return;
    await new Promise<void>((resolve) => setTimeout(resolve, HYGIENE_CLOSE_MS));
    try {
      flash.close();
    } catch (error: unknown) {
      logOnce('close', `A toast could not be closed: ${describe(error)}`);
    }
    dropEntry(entry.caseId);
    persist();
  };

  return {
    onCaseOpened: (c) => {
      try {
        const wanted = shouldToast({
          kind: c.kind,
          live: c.live,
          windows: deps.windows(),
          enabled: deps.enabled,
          supported: true,
          registrationReset: reset,
        });
        if (!wanted) return;
        if (background) {
          logOnce('background', 'Background window mode: no toasts.');
          return;
        }
        if (!supported()) {
          logOnce('unsupported', 'Windows notifications are not supported here; no toasts.');
          return;
        }
        const options = buildToast(c, { urgentForDanger: deps.urgentForDanger });
        if (options === null) {
          logOnce('bad-id', 'A case id is not safe for a toast; no toast for it.');
          return;
        }
        const toast = show(options);
        if (toast === null) return;
        instances.set(c.id, toast);
        record.set(c.id, { caseId: c.id, kind: c.kind, groupId: options.groupId });
        dropped.delete(c.id);
        persist();
      } catch (error: unknown) {
        logOnce('open', `A toast could not be prepared: ${describe(error)}`);
      }
    },

    onCaseFinal: (caseId) => {
      try {
        const instance = instances.get(caseId);
        if (instance !== undefined) {
          instances.delete(caseId);
          dropEntry(caseId);
          // Saved before the close, which may throw: the entry is gone either way.
          persist();
          instance.close();
          return;
        }
        // Shown by an earlier run: only the record knows it.
        void loaded
          .then(async () => {
            const entry = record.get(caseId);
            if (entry !== undefined) await flashClose(entry);
          })
          .catch((error: unknown) => {
            logOnce('close', `A toast could not be closed: ${describe(error)}`);
          });
      } catch (error: unknown) {
        logOnce('close', `A toast could not be closed: ${describe(error)}`);
      }
    },

    hygiene: async (isFinal) => {
      await loaded;
      if (reset || !supported()) return;
      const targets = [...record.values()].filter((entry) => {
        if (instances.has(entry.caseId)) return false;
        try {
          return isFinal(entry.caseId);
        } catch {
          return false;
        }
      });
      await Promise.all(targets.map((entry) => flashClose(entry)));
    },

    closeAll: () => {
      for (const [caseId, instance] of instances) {
        try {
          instance.close();
        } catch (error: unknown) {
          logOnce('close', `A toast could not be closed: ${describe(error)}`);
        }
        dropEntry(caseId);
      }
      instances.clear();
      persist();
    },

    markReset: () => {
      reset = true;
    },
  };
}
