import { describe, expect, it } from 'vitest';
import { DEFAULT_KEYMAP, resolveKey, type KeyInput } from './keymap';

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
