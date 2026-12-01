// The keymap of the app: one table from action id to key combination, and `resolveKey`, which the
// window and the terminal both use, so an app key means the same everywhere. The focused card's
// keys (Enter, Esc, number keys) are a second table in this module, `CARD_KEYMAP`. A keymap file
// the user can edit is M6; until then the tables are these constants.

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

/**
 * The keys of a focused card, resolved by the card's own key handler (CaseCard.tsx). They are a
 * separate table, so the window and the terminal never treat Enter, Esc or a digit as an app key.
 */
export const CARD_KEYMAP: KeyMap = {
  'card.primary': 'Enter',
  'card.deny': 'Escape',
  ...Object.fromEntries(
    [1, 2, 3, 4, 5, 6, 7, 8, 9].map((digit) => [`card.option.${String(digit)}`, String(digit)]),
  ),
};

/** The 1-based option number of a `card.option.N` action, or null for any other action. */
export function cardOptionNumber(action: string | null): number | null {
  const match = action === null ? null : /^card.option.([1-9])$/.exec(action);
  return match?.[1] === undefined ? null : Number(match[1]);
}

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

function isPlainDigit(combo: Combo): boolean {
  return /^[1-9]$/.test(combo.key) && !combo.ctrl && !combo.shift && !combo.alt && !combo.meta;
}

/** The action id the event stands for, or null when it is not an app key. */
export function resolveKey(map: KeyMap, event: KeyInput): string | null {
  const key = event.key.toLowerCase();
  for (const [action, text] of Object.entries(map)) {
    const combo = parse(text);
    // A digit comes with Shift on some layouts (AZERTY), so Shift does not count for a plain digit.
    const shiftMatches = isPlainDigit(combo) || combo.shift === event.shiftKey;
    if (
      combo.key === key &&
      combo.ctrl === event.ctrlKey &&
      shiftMatches &&
      combo.alt === event.altKey &&
      combo.meta === event.metaKey
    ) {
      return action;
    }
  }
  return null;
}
