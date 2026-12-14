// Keyboard rules for a terminal: it takes focus only when no other control holds it, and F6
// (the Windows key for the next pane) leaves it, because xterm keeps Tab and Shift+Tab for the
// PTY. F6 without modifiers means nothing to Claude Code.

import { DEFAULT_KEYMAP, resolveKey } from '../keymap';

/** The key that moves focus out of a terminal; checked on keydown only. */
export function isTerminalEscapeKey(event: KeyboardEvent): boolean {
  return (
    event.type === 'keydown' &&
    event.key === 'F6' &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.metaKey
  );
}

/**
 * Whether a terminal that just attached may take focus: only when nothing holds focus or focus
 * is already in its own frame (the Reattach button). A row reached by arrow keys keeps it.
 */
export function mayTakeFocus(
  active: Element | null,
  body: Element | null,
  frame: Pick<Node, 'contains'> | null,
): boolean {
  if (active === null || active === body) return true;
  return frame?.contains(active) ?? false;
}

/**
 * xterm's custom key handler: true lets xterm handle the key, false keeps it from the PTY. F6
 * leaves the terminal (and calls `onEscape` when given); an app key such as the inbox key is
 * skipped by xterm and reaches the window handler, which acts on it. Keyup is never filtered.
 */
export function terminalKeyFilter(
  event: KeyboardEvent,
  onEscape: (() => void) | undefined,
): boolean {
  if (event.type !== 'keydown') return true;
  if (onEscape !== undefined && isTerminalEscapeKey(event)) {
    event.preventDefault();
    onEscape();
    return false;
  }
  return resolveKey(DEFAULT_KEYMAP, event) === null;
}
