// The preload exposes exactly one key, `window.orchtopus` (PreloadApi): the local API connection,
// a folder picker, the quit sheet's messages and the target of a notification click. It passes no Electron or Node object to the page.
import { contextBridge, ipcRenderer } from 'electron';
import {
  IPC_CONNECTION,
  IPC_OPEN_CASE,
  IPC_PICK_FOLDER,
  IPC_QUIT_ANSWER,
  IPC_QUIT_REQUESTED,
  IPC_QUIT_SHOWN,
  IPC_TAKE_PENDING_CASE,
  PRELOAD_KEY,
  type ApiConnection,
  type NotificationTarget,
  type PreloadApi,
} from '../shared/preload-api';

const api: PreloadApi = {
  connection: () => ipcRenderer.invoke(IPC_CONNECTION) as Promise<ApiConnection>,
  pickFolder: () => ipcRenderer.invoke(IPC_PICK_FOLDER) as Promise<string | null>,
  onQuitRequested: (callback) => {
    // The event object (with `sender`) never reaches the page.
    const listener = (): void => {
      callback();
    };
    ipcRenderer.on(IPC_QUIT_REQUESTED, listener);
    return () => {
      ipcRenderer.removeListener(IPC_QUIT_REQUESTED, listener);
    };
  },
  answerQuit: (answer) => ipcRenderer.invoke(IPC_QUIT_ANSWER, answer) as Promise<void>,
  quitSheetShown: () => ipcRenderer.invoke(IPC_QUIT_SHOWN) as Promise<void>,
  onOpenCase: (callback) => {
    const listener = (): void => {
      callback();
    };
    ipcRenderer.on(IPC_OPEN_CASE, listener);
    return () => {
      ipcRenderer.removeListener(IPC_OPEN_CASE, listener);
    };
  },
  takePendingCase: () =>
    ipcRenderer.invoke(IPC_TAKE_PENDING_CASE) as Promise<NotificationTarget | null>,
};

contextBridge.exposeInMainWorld(PRELOAD_KEY, api);
