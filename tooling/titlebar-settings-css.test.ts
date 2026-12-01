import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('title bar Settings button CSS', () => {
  it('beats the padding of .btn.small with a more specific selector', () => {
    const css = readFileSync(
      join(import.meta.dirname, '..', 'src', 'renderer', 'cards.css'),
      'utf8',
    );
    expect(css).toMatch(/\.titlebar-end \.btn\.titlebar-settings\s*\{[^}]*padding:\s*0/);
  });
});
