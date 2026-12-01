// The preload exposes exactly one key, `window.orchtopus` (PreloadApi): the local API connection,
// a folder picker and the quit sheet's messages. It passes no Electron or Node object to the page.
import { contextBridge, ipcRenderer } from 'electron';
import {
  IPC_CONNECTION,
  IPC_PICK_FOLDER,
  IPC_QUIT_ANSWER,
  IPC_QUIT_REQUESTED,
  IPC_QUIT_SHOWN,
  PRELOAD_KEY,
  type ApiConnection,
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
};

contextBridge.exposeInMainWorld(PRELOAD_KEY, api);
