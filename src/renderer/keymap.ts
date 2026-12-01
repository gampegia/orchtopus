// The keymap of the app: one table from action id to key combination, and `resolveKey`, which the
// window and the terminal both use, so an app key means the same everywhere. The card's own keys
// (Enter, Esc, number keys) belong to the focused card and are not in this table. A keymap file
// the user can edit is M6; until then the table is this constant.

/** The part of a keyboard event the keymap reads. */
export interface KeyInput {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/** Action id to combination, for example `Ctrl+Shift+N`. */
export type KeyMap = Readonly<Record<string, string>>;

export const DEFAULT_KEYMAP: KeyMap = {
  'inbox.toggle': 'Ctrl+Shift+N',
};

/** The keys of a focused card (cases/card-model.ts and CaseCard.tsx handle them). */
export const CARD_KEYS = {
  primary: 'Enter',
  deny: 'Escape',
  option: '1-9',
} as const;

interface Combo {
  key: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

function parse(combo: string): Combo {
  const parts = combo.split('+').map((part) => part.trim().toLowerCase());
  const key = parts.at(-1) ?? '';
  const mods = new Set(parts.slice(0, -1));
  return {
    key,
    ctrl: mods.has('ctrl'),
    shift: mods.has('shift'),
    alt: mods.has('alt'),
    meta: mods.has('meta'),
  };
}

/** The action id the event stands for, or null when it is not an app key. */
export function resolveKey(map: KeyMap, event: KeyInput): string | null {
  const key = event.key.toLowerCase();
  for (const [action, text] of Object.entries(map)) {
    const combo = parse(text);
    if (
      combo.key === key &&
      combo.ctrl === event.ctrlKey &&
      combo.shift === event.shiftKey &&
      combo.alt === event.altKey &&
      combo.meta === event.metaKey
    ) {
      return action;
    }
  }
  return null;
}
