// "Open terminal" on a card: show the card's session and put the keyboard in its terminal.
import { useAppStore } from '../state/store';
import type { TerminalHost } from '../terminal/create-xterm';

function terminalOf(sessionId: string): TerminalHost | null {
  const hosts = document.querySelectorAll<TerminalHost>('[data-terminal]');
  return Array.from(hosts).find((host) => host.dataset['terminal'] === sessionId) ?? null;
}

export function openSessionTerminal(sessionId: string): void {
  useAppStore.getState().select(sessionId);
  // The terminal of another session mounts on the next render; the one on screen is there now.
  requestAnimationFrame(() => {
    terminalOf(sessionId)?.orchtopusTerminal?.focus();
  });
}
