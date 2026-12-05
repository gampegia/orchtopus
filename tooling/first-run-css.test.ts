import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTheme, tokenValue } from '../src/shared/tokens';

const root = join(import.meta.dirname, '..');
const css = readFileSync(join(root, 'src', 'renderer', 'components.css'), 'utf8');

describe('first-run CSS', () => {
  it('colours the done signal inside the setup checklist with --signal-done', () => {
    expect(css).toMatch(
      /\.check-item \[data-signal='done'\]\s*\{[^}]*color:\s*var\(--signal-done\)/,
    );
  });

  it('has no second rule that colours the ok status', () => {
    expect(css).not.toMatch(/data-status='ok'\]\s*\.check-(icon|word)/);
    expect(css).not.toMatch(/^\[data-signal='done'\]/m);
  });

  it('hides the collapsed Advanced panel', () => {
    expect(css).toMatch(/\.advanced-panel\[hidden\]\s*\{[^}]*display:\s*none/);
  });

  it('centres inline field labels on the control height', () => {
    expect(css).toMatch(
      /\.field\.inline \.field-label\s*\{[^}]*line-height:\s*var\(--size-control\)/,
    );
  });

  it('turns the Advanced chevron transition off under reduced motion', () => {
    const block = /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\n\}\n/.exec(css)?.[0];
    expect(block).toMatch(/\.advanced-trigger \.icon-small\s*\{[^}]*transition:\s*none/);
  });
});

/** Whether the surface.terminal token of a theme is #rrggbb (what the xterm contrast check reads). */
function surfaceIsHex(theme: ReturnType<typeof parseTheme>, mode: 'light' | 'dark'): boolean {
  return /^#[0-9a-f]{6}$/i.test(tokenValue(theme, mode, 'surface.terminal').trim());
}

describe('terminal surface token format', () => {
  const themes = readdirSync(join(root, 'themes'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  it.each(themes)('theme %s has #rrggbb surface.terminal in light and dark', (name) => {
    const theme = parseTheme(
      JSON.parse(readFileSync(join(root, 'themes', name, 'tokens.json'), 'utf8')),
    );
    expect(surfaceIsHex(theme, 'light')).toBe(true);
    expect(surfaceIsHex(theme, 'dark')).toBe(true);
  });

  it('fails for an rgb() value (planted violation)', () => {
    const lagoon = parseTheme(
      JSON.parse(readFileSync(join(root, 'themes', 'lagoon', 'tokens.json'), 'utf8')),
    );
    const planted = {
      ...lagoon,
      light: { ...lagoon.light, 'surface.terminal': 'rgb(248, 247, 242)' },
    };
    expect(surfaceIsHex(planted, 'light')).toBe(false);
  });
});
