// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleAppKey } from './app-keys';
import { useAppStore } from './state/store';

function press(init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'N',
    ctrlKey: true,
    shiftKey: true,
    cancelable: true,
    ...init,
  });
  handleAppKey(event);
  return event;
}

beforeEach(() => {
  useAppStore.setState({ view: 'sessions', dialog: null });
});

afterEach(() => {
  document.body.replaceChildren();
});

describe('handleAppKey', () => {
  it('toggles the inbox on Ctrl+Shift+N', () => {
    const event = press();
    expect(useAppStore.getState().view).toBe('inbox');
    expect(event.defaultPrevented).toBe(true);
    press();
    expect(useAppStore.getState().view).toBe('sessions');
  });

  it('does nothing for other keys and for a held key', () => {
    press({ key: 'M' });
    press({ repeat: true });
    expect(useAppStore.getState().view).toBe('sessions');
  });

  it('does nothing while a dialog is on screen, the quit sheet included', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    press();
    expect(useAppStore.getState().view).toBe('sessions');
  });

  it('does nothing while the shell asks for a dialog', () => {
    useAppStore.setState({ dialog: { kind: 'add-project' } });
    press();
    expect(useAppStore.getState().view).toBe('sessions');
  });

  it('does nothing when something else already handled the key', () => {
    const event = new KeyboardEvent('keydown', {
      key: 'N',
      ctrlKey: true,
      shiftKey: true,
      cancelable: true,
    });
    event.preventDefault();
    handleAppKey(event);
    expect(useAppStore.getState().view).toBe('sessions');
  });
});
