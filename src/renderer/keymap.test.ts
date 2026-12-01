import { describe, expect, it } from 'vitest';
import { CARD_KEYMAP, DEFAULT_KEYMAP, resolveKey, type KeyInput } from './keymap';

function key(init: Partial<KeyInput> & { key: string }): KeyInput {
  return { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...init };
}

describe('resolveKey', () => {
  it('resolves Ctrl+Shift+N to inbox.toggle', () => {
    expect(resolveKey(DEFAULT_KEYMAP, key({ key: 'N', ctrlKey: true, shiftKey: true }))).toBe(
      'inbox.toggle',
    );
    // The key value is lower case when the key is read without Shift handling.
    expect(resolveKey(DEFAULT_KEYMAP, key({ key: 'n', ctrlKey: true, shiftKey: true }))).toBe(
      'inbox.toggle',
    );
  });

  it('gives null for other keys', () => {
    for (const input of [
      key({ key: 'n' }),
      key({ key: 'n', ctrlKey: true }),
      key({ key: 'N', shiftKey: true }),
      key({ key: 'M', ctrlKey: true, shiftKey: true }),
      key({ key: 'N', ctrlKey: true, shiftKey: true, altKey: true }),
      key({ key: 'Enter' }),
      key({ key: 'Escape' }),
    ]) {
      expect(resolveKey(DEFAULT_KEYMAP, input)).toBeNull();
    }
  });
});

describe('card keys', () => {
  it('resolve Enter, Escape and the number keys in the card key table', () => {
    expect(resolveKey(CARD_KEYMAP, key({ key: 'Enter' }))).toBe('card.primary');
    expect(resolveKey(CARD_KEYMAP, key({ key: 'Escape' }))).toBe('card.deny');
    expect(resolveKey(CARD_KEYMAP, key({ key: '1' }))).toBe('card.option.1');
    expect(resolveKey(CARD_KEYMAP, key({ key: '9' }))).toBe('card.option.9');
  });

  // On an AZERTY keyboard the top-row digits are typed with Shift.
  it('resolve a digit with Shift, but not with Ctrl, Alt or Meta', () => {
    expect(resolveKey(CARD_KEYMAP, key({ key: '1', shiftKey: true }))).toBe('card.option.1');
    expect(resolveKey(CARD_KEYMAP, key({ key: '7', shiftKey: true }))).toBe('card.option.7');
    expect(resolveKey(CARD_KEYMAP, key({ key: '1', shiftKey: true, ctrlKey: true }))).toBeNull();
    expect(resolveKey(CARD_KEYMAP, key({ key: 'Enter', shiftKey: true }))).toBeNull();
  });

  it('ignore other keys, 0 and keys with a modifier', () => {
    for (const input of [
      key({ key: '0' }),
      key({ key: 'a' }),
      key({ key: 'Enter', ctrlKey: true }),
      key({ key: 'Escape', altKey: true }),
      key({ key: '1', metaKey: true }),
    ]) {
      expect(resolveKey(CARD_KEYMAP, input)).toBeNull();
    }
  });

  it('are not app keys: the window and the terminal never resolve them', () => {
    for (const name of ['Enter', 'Escape', '1']) {
      expect(resolveKey(DEFAULT_KEYMAP, key({ key: name }))).toBeNull();
    }
    expect(resolveKey(CARD_KEYMAP, key({ key: 'N', ctrlKey: true, shiftKey: true }))).toBeNull();
  });
});
