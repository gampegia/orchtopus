// The only surface the preload gives the renderer: how to reach the local API, a folder
// picker (a native dialog the renderer cannot open itself), the quit sheet's messages and the
// target of a notification click.
// Everything else goes through the API.

export interface ApiConnection {
  /** `http://127.0.0.1:<port>` */
  baseUrl: string;
  token: string;
}

/** Where a notification click goes: one case's card, or the inbox. */
export type NotificationTarget = { kind: 'open-case'; caseId: string } | { kind: 'inbox' };

export interface PreloadApi {
  connection(): Promise<ApiConnection>;
  /** Shows a folder dialog; null when cancelled. */
  pickFolder(): Promise<string | null>;
  /**
   * Called when the user closes the window: the renderer checks the needs-you count and either
   * shows the quit sheet or answers `quit` at once. Returns a function that stops listening.
   */
  onQuitRequested(callback: () => void): () => void;
  /** The user's answer to the quit sheet: close the window, or keep it. */
  answerQuit(answer: 'quit' | 'stay'): Promise<void>;
  /** The quit sheet is on screen: main waits for the user instead of the 2 s clock. */
  quitSheetShown(): Promise<void>;
  /**
   * Called when a notification click leaves a target waiting; the callback takes it with
   * `takePendingCase`. Returns a function that stops listening.
   */
  onOpenCase(callback: () => void): () => void;
  /**
   * The target of the last notification click that nobody took yet, then forgets it. One slot:
   * a click before the renderer listens waits here, a newer click replaces an older one.
   */
  takePendingCase(): Promise<NotificationTarget | null>;
}

/** The key on `window` the preload exposes `PreloadApi` under. */
export const PRELOAD_KEY = 'orchtopus';

export const IPC_CONNECTION = 'orchtopus:connection';
export const IPC_PICK_FOLDER = 'orchtopus:pick-folder';
export const IPC_QUIT_REQUESTED = 'orchtopus:quit-requested';
export const IPC_QUIT_ANSWER = 'orchtopus:quit-answer';
export const IPC_QUIT_SHOWN = 'orchtopus:quit-shown';
export const IPC_OPEN_CASE = 'orchtopus:open-case';
export const IPC_TAKE_PENDING_CASE = 'orchtopus:take-pending-case';
