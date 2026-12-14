// What the user sees when the app cannot start: one dialog that says which step failed in plain
// words and offers the log folder. The text is redacted; the dialog pieces come in as
// dependencies so a test needs no Electron.
import { redact } from '../shared/redact';
import { StartupError, type StartupStep } from './startup';

/**
 * Plain words for each step, finishing "Orchtopus stopped while ...". A step another lane adds
 * fails the type check until it has words.
 */
export const STEP_WORDS: Record<StartupStep, string> = {
  'secret-folder': 'protecting its secret folder',
  store: 'opening its database',
  'decision-keys': 'making its signing keys',
  'hook-files': 'installing the hook files',
  guard: 'installing the Orchtopus guard',
  'hook-tokens': 'loading the session hook tokens',
  'session-files': 'refreshing the session files',
  spool: 'reading the saved hook events',
  api: 'starting the local API',
  'spool-again': 'reading the hook events that arrived meanwhile',
  'claude-version': 'checking the Claude Code version',
  poll: 'reading the list of running sessions',
  tick: 'updating the session states',
  resume: 'continuing the work a crash left open',
  poller: 'starting the session watcher',
  ready: 'opening the window',
};

const FALLBACK_WORDS = 'starting';

export interface StartupFailure {
  step: StartupStep | null;
  words: string;
  detail: string;
}

/** `secrets`: exact values to remove as well (the app's own tokens), read when called. */
export function describeStartupFailure(
  error: unknown,
  secrets?: () => readonly string[],
): StartupFailure {
  const reason = error instanceof StartupError ? error.cause : error;
  const text = reason instanceof Error ? reason.message : String(reason);
  if (error instanceof StartupError) {
    return {
      step: error.step,
      words: STEP_WORDS[error.step],
      detail: redact(text, secrets?.() ?? []),
    };
  }
  return { step: null, words: FALLBACK_WORDS, detail: redact(text, secrets?.() ?? []) };
}

export interface StartupFailureDeps {
  showMessageBox(options: {
    type: 'error';
    title: string;
    message: string;
    detail: string;
    buttons: string[];
    defaultId: number;
    cancelId: number;
    noLink: true;
  }): Promise<{ response: number }>;
  openPath(path: string): Promise<string>;
  exit(code: number): void;
  logFolder: string;
}

const OPEN_LOG_FOLDER = 0;
const QUIT = 1;

export async function showStartupFailure(
  failure: StartupFailure,
  deps: StartupFailureDeps,
): Promise<void> {
  const { response } = await deps.showMessageBox({
    type: 'error',
    title: 'Orchtopus could not start',
    message: `Orchtopus stopped while ${failure.words}.`,
    detail: `${failure.detail}\n\nThe log is in ${deps.logFolder}`,
    buttons: ['Open log folder', 'Quit'],
    defaultId: QUIT,
    cancelId: QUIT,
    noLink: true,
  });
  if (response === OPEN_LOG_FOLDER) {
    try {
      await deps.openPath(deps.logFolder);
    } catch {
      // The app quits either way.
    }
  }
  deps.exit(1);
}
