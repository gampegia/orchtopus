// IPC handlers behind the preload: connection details for the local API, a folder picker, the
// quit sheet's answers and the pending notification target.
// Each handler refuses a sender whose frame is not on an allowed origin (the app origin, or the
// dev server origin when unpackaged), so no other page can read the token.
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import {
  IPC_CONNECTION,
  IPC_PICK_FOLDER,
  IPC_QUIT_ANSWER,
  IPC_QUIT_SHOWN,
  IPC_TAKE_PENDING_CASE,
  type ApiConnection,
  type NotificationTarget,
} from '../shared/preload-api';
import { originOf } from './navigation';
import type { QuitGate } from './quit-gate';

export function isTrustedSender(
  url: string | undefined,
  allowedOrigins: readonly string[],
): boolean {
  if (url === undefined) return false;
  const origin = originOf(url);
  return origin !== null && allowedOrigins.includes(origin);
}

export interface IpcDeps {
  ipcMain: Pick<IpcMain, 'handle' | 'removeHandler'>;
  /** Shows the folder dialog for the sender's window; null when cancelled. */
  pickFolder: (event: IpcMainInvokeEvent) => Promise<string | null>;
  allowedOrigins: readonly string[];
  connection: () => ApiConnection;
  /** The window-close gate that the quit sheet answers. */
  quitGate: Pick<QuitGate, 'answer' | 'sheetShown'>;
  /** The target of the last notification click that the renderer has not taken; empties it. */
  takePendingCase: () => NotificationTarget | null;
  log: (message: string) => void;
}

function checkSender(event: IpcMainInvokeEvent, deps: IpcDeps, channel: string): void {
  // senderFrame is null when the frame navigated away or was destroyed. Subframes never qualify.
  const frame = event.senderFrame;
  if (frame === null || frame.parent !== null || !isTrustedSender(frame.url, deps.allowedOrigins)) {
    deps.log(`Refused IPC ${channel} from an untrusted sender`);
    throw new Error('untrusted sender');
  }
}

/** Registers the handlers; returns a function that removes them. */
export function registerIpc(deps: IpcDeps): () => void {
  deps.ipcMain.handle(IPC_CONNECTION, (event) => {
    checkSender(event, deps, IPC_CONNECTION);
    return deps.connection();
  });
  deps.ipcMain.handle(IPC_PICK_FOLDER, (event) => {
    checkSender(event, deps, IPC_PICK_FOLDER);
    return deps.pickFolder(event);
  });
  deps.ipcMain.handle(IPC_QUIT_ANSWER, (event, answer: unknown) => {
    checkSender(event, deps, IPC_QUIT_ANSWER);
    if (answer !== 'quit' && answer !== 'stay') throw new Error('invalid answer');
    deps.quitGate.answer(answer);
  });
  deps.ipcMain.handle(IPC_QUIT_SHOWN, (event) => {
    checkSender(event, deps, IPC_QUIT_SHOWN);
    deps.quitGate.sheetShown();
  });
  deps.ipcMain.handle(IPC_TAKE_PENDING_CASE, (event) => {
    checkSender(event, deps, IPC_TAKE_PENDING_CASE);
    return deps.takePendingCase();
  });
  return () => {
    deps.ipcMain.removeHandler(IPC_CONNECTION);
    deps.ipcMain.removeHandler(IPC_PICK_FOLDER);
    deps.ipcMain.removeHandler(IPC_QUIT_ANSWER);
    deps.ipcMain.removeHandler(IPC_QUIT_SHOWN);
    deps.ipcMain.removeHandler(IPC_TAKE_PENDING_CASE);
  };
}
