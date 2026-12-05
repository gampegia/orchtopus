import { describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { isTerminalEscapeKey, mayTakeFocus, terminalKeyFilter } from './terminal-focus';

const key = (overrides: Partial<KeyboardEvent>): KeyboardEvent =>
  ({
    type: 'keydown',
    key: 'F6',
    altKey: false,
    ctrlKey: false,
    shiftKey: false,
    metaKey: false,
    ...overrides,
  }) as KeyboardEvent;

describe('isTerminalEscapeKey', () => {
  it('is F6 on keydown', () => {
    expect(isTerminalEscapeKey(key({}))).toBe(true);
  });

  it('ignores keyup, so the terminal gets no stray F6', () => {
    expect(isTerminalEscapeKey(key({ type: 'keyup' }))).toBe(false);
  });

  it('ignores F6 with a modifier and other keys', () => {
    expect(isTerminalEscapeKey(key({ shiftKey: true }))).toBe(false);
    expect(isTerminalEscapeKey(key({ ctrlKey: true }))).toBe(false);
    expect(isTerminalEscapeKey(key({ key: 'Tab' }))).toBe(false);
    expect(isTerminalEscapeKey(key({ key: 'ArrowLeft', altKey: true }))).toBe(false);
  });
});

describe('mayTakeFocus', () => {
  const body = { id: 'body' } as unknown as Element;
  const inside = { id: 'inside' } as unknown as Element;
  const row = { id: 'row' } as unknown as Element;
  const frame = { contains: (node: Node | null) => node === (inside as unknown as Node) };

  it('takes focus when nothing has it', () => {
    expect(mayTakeFocus(null, body, frame)).toBe(true);
    expect(mayTakeFocus(body, body, frame)).toBe(true);
  });

  it('takes focus back from inside its own frame (Reattach)', () => {
    expect(mayTakeFocus(inside, body, frame)).toBe(true);
  });

  it('leaves focus on a session row or any other control', () => {
    expect(mayTakeFocus(row, body, frame)).toBe(false);
  });

  it('leaves focus alone without a frame', () => {
    expect(mayTakeFocus(row, body, null)).toBe(false);
  });
});

describe('terminalKeyFilter', () => {
  it('keeps an app key from the terminal, so the window handler gets it alone', () => {
    const onEscape = vi.fn();
    const event = key({ key: 'N', ctrlKey: true, shiftKey: true });
    expect(terminalKeyFilter(event, onEscape)).toBe(false);
    expect(onEscape).not.toHaveBeenCalled();
  });

  it('passes Enter, Esc, Ctrl+N and plain letters on to the terminal', () => {
    for (const event of [
      key({ key: 'Enter' }),
      key({ key: 'Escape' }),
      key({ key: 'n', ctrlKey: true }),
      key({ key: 'N', shiftKey: true }),
      key({ key: 'a' }),
    ]) {
      expect(terminalKeyFilter(event, vi.fn())).toBe(true);
    }
  });

  it('ignores keyup, also for the app key', () => {
    expect(
      terminalKeyFilter(key({ type: 'keyup', key: 'N', ctrlKey: true, shiftKey: true }), vi.fn()),
    ).toBe(true);
  });

  it('still leaves the terminal on F6 and calls onEscape', () => {
    const onEscape = vi.fn();
    const preventDefault = vi.fn();
    expect(terminalKeyFilter(key({ key: 'F6', preventDefault }), onEscape)).toBe(false);
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });

  it('sends F6 on when no onEscape is given', () => {
    expect(terminalKeyFilter(key({ key: 'F6' }), undefined)).toBe(true);
  });
});
