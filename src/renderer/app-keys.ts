// The app keys that work anywhere in the window, the terminal included (the terminal passes them
// on, see terminalKeyFilter). Plain functions, so a test can call them without rendering the app.
import { DEFAULT_KEYMAP, resolveKey } from './keymap';
import { useAppStore } from './state/store';

/** Ctrl+Shift+N toggles the inbox; nothing happens under a dialog or for a key already handled. */
export function handleAppKey(event: KeyboardEvent): void {
  if (event.repeat || event.defaultPrevented) return;
  if (resolveKey(DEFAULT_KEYMAP, event) !== 'inbox.toggle') return;
  const store = useAppStore.getState();
  // Any dialog (the add-project dialog, a remove confirmation, the quit sheet) owns the keys.
  if (store.dialog !== null || document.querySelector('[role="dialog"]') !== null) return;
  event.preventDefault();
  if (store.view === 'inbox') store.showSessions();
  else store.showInbox();
}
