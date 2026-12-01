import { describe, expect, it } from 'vitest';
import type { CaseKind } from '../../shared/cases';
import { isWindowFocused, NOTIFY_DEFAULTS, shouldToast } from './rules';

const ALL_KINDS: CaseKind[] = [
  'permission',
  'question',
  'danger',
  'stalled',
  'auto-block',
  'auto-paused',
];

function input(overrides: Partial<Parameters<typeof shouldToast>[0]> = {}) {
  return {
    kind: 'permission' as CaseKind,
    live: true,
    windows: [{ focused: false }],
    enabled: (kind: CaseKind) => NOTIFY_DEFAULTS[kind],
    supported: true,
    registrationReset: false,
    ...overrides,
  };
}

describe('NOTIFY_DEFAULTS', () => {
  it('is on for permission, question, danger and stalled', () => {
    for (const kind of ['permission', 'question', 'danger', 'stalled'] as const) {
      expect(NOTIFY_DEFAULTS[kind]).toBe(true);
    }
  });

  it('is off for auto-block and auto-paused', () => {
    expect(NOTIFY_DEFAULTS['auto-block']).toBe(false);
    expect(NOTIFY_DEFAULTS['auto-paused']).toBe(false);
  });
});

describe('shouldToast', () => {
  it('sends a toast when no window is focused', () => {
    expect(shouldToast(input({ windows: [] }))).toBe(true);
    expect(shouldToast(input({ windows: [{ focused: false }, { focused: false }] }))).toBe(true);
  });

  it('sends none while any Orchtopus window is focused', () => {
    expect(shouldToast(input({ windows: [{ focused: false }, { focused: true }] }))).toBe(false);
  });

  it('sends every default kind and no other', () => {
    const sent = ALL_KINDS.filter((kind) => shouldToast(input({ kind })));
    expect(sent).toEqual(['permission', 'question', 'danger', 'stalled']);
  });

  it('sends auto-block and auto-paused when enabled', () => {
    const enabled = (): boolean => true;
    expect(shouldToast(input({ kind: 'auto-block', enabled }))).toBe(true);
    expect(shouldToast(input({ kind: 'auto-paused', enabled }))).toBe(true);
  });

  it('sends none for a case that is not live (spool history, imported or rebuilt cases)', () => {
    for (const kind of ALL_KINDS) {
      expect(shouldToast(input({ kind, live: false, enabled: () => true }))).toBe(false);
    }
  });

  it('sends none when notifications are unsupported or the registration was reset', () => {
    expect(shouldToast(input({ supported: false }))).toBe(false);
    expect(shouldToast(input({ registrationReset: true }))).toBe(false);
  });
});

describe('isWindowFocused', () => {
  const window = (overrides: Record<string, boolean> = {}) => ({
    isDestroyed: () => false,
    isFocused: () => true,
    isMinimized: () => false,
    isVisible: () => true,
    ...Object.fromEntries(Object.entries(overrides).map(([key, value]) => [key, () => value])),
  });

  it('counts a focused, visible window', () => {
    expect(isWindowFocused(window())).toBe(true);
  });

  it('counts a minimized, hidden, unfocused or destroyed window as unfocused', () => {
    expect(isWindowFocused(window({ isMinimized: true }))).toBe(false);
    expect(isWindowFocused(window({ isVisible: false }))).toBe(false);
    expect(isWindowFocused(window({ isFocused: false }))).toBe(false);
    expect(isWindowFocused(window({ isDestroyed: true }))).toBe(false);
  });
});
