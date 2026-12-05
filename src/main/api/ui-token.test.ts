import { describe, expect, it } from 'vitest';
import { HOOK_TOKEN_PATTERN } from '../../shared/capabilities';
import { createUiToken } from './ui-token';

describe('createUiToken', () => {
  it('holds 32 random bytes as hex and renew replaces them', () => {
    const ui = createUiToken();
    const first = ui.current();
    expect(first).toMatch(HOOK_TOKEN_PATTERN);
    expect(ui.current()).toBe(first);
    const next = ui.renew();
    expect(next).toMatch(HOOK_TOKEN_PATTERN);
    expect(next).not.toBe(first);
    expect(ui.current()).toBe(next);
  });

  it('two instances never share a token', () => {
    expect(createUiToken().current()).not.toBe(createUiToken().current());
  });
});
