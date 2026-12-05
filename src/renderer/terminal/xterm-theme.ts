// The xterm theme and font from the Lagoon tokens. Pure: the caller passes a reader for CSS
// custom properties (getComputedStyle in the app), so a colour-mode change only needs a rebuild.
import type { ITerminalOptions, ITheme } from '@xterm/xterm';

type ReadToken = (name: string) => string;

/**
 * ANSI colours that carry a signal keep its meaning (DESIGN.md section 3). Black and white map
 * to text tokens, which flip with the colour mode, so every slot stays readable on the terminal
 * surface in light and dark (xterm's default white is unreadable on the light surface).
 */
const ANSI_TOKENS = {
  black: '--text-terminal',
  white: '--text-secondary',
  brightWhite: '--text-primary',
  red: '--signal-danger',
  green: '--signal-done',
  yellow: '--signal-permission',
  blue: '--signal-running',
  magenta: '--signal-plan',
  cyan: '--accent-default',
  brightRed: '--signal-danger',
  brightGreen: '--signal-done',
  brightYellow: '--signal-permission',
  brightBlue: '--signal-running',
  brightMagenta: '--signal-plan',
  brightCyan: '--accent-default',
  brightBlack: '--text-muted',
} as const satisfies Partial<Record<keyof ITheme, string>>;

export function buildXtermTheme(read: ReadToken): ITheme {
  const value = (name: string): string | undefined => {
    const text = read(name).trim();
    return text === '' ? undefined : text;
  };
  const background = value('--surface-terminal');
  const foreground = value('--text-terminal');
  const entries: [keyof ITheme, string | undefined][] = [
    ['background', background],
    ['foreground', foreground],
    ['cursor', foreground],
    ['cursorAccent', background],
    ['selectionBackground', value('--border-strong')],
    ...Object.entries(ANSI_TOKENS).map(([key, token]): [keyof ITheme, string | undefined] => [
      key as keyof ITheme,
      value(token),
    ]),
  ];
  const theme: ITheme = Object.fromEntries(entries.filter((entry) => entry[1] !== undefined));
  return theme;
}

export interface XtermFont {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

const FALLBACK_FONT_SIZE = 13;

function pixels(text: string): number | null {
  const n = Number.parseFloat(text);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Mono body 13/20 (DESIGN.md, terminal frame): `--font-mono`, `--type-small`/`--leading-small`. */
export function xtermFont(read: ReadToken): XtermFont {
  const family = read('--font-mono').trim();
  const size = pixels(read('--type-small'));
  const leading = pixels(read('--leading-small'));
  const fontSize = size ?? FALLBACK_FONT_SIZE;
  return {
    fontFamily: family === '' ? 'monospace' : family,
    fontSize,
    lineHeight: size !== null && leading !== null ? leading / size : 1,
  };
}

/** WCAG AA for text; xterm lifts any colour that falls below it against its background. */
const LIGHT_MIN_CONTRAST = 4.5;
/** xterm's own default: no lifting. */
const DEFAULT_MIN_CONTRAST = 1;

/** Relative luminance of a #rrggbb colour, or null when the text is not one. */
function luminance(hex: string | undefined): number | null {
  const match = /^#([0-9a-f]{6})$/i.exec(hex?.trim() ?? '');
  if (match?.[1] === undefined) return null;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = Number.parseInt(match[1]?.slice(i, i + 2) ?? '', 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

/**
 * The xterm options built from the tokens: font, theme and, on a light surface, a minimum
 * contrast ratio of 4.5 so program colours stay readable (spec 4.6). Dark keeps xterm's default of 1.
 */
export function buildTerminalOptions(read: ReadToken): ITerminalOptions {
  const theme = buildXtermTheme(read);
  const surface = luminance(theme.background);
  const light = surface !== null && surface > 0.5;
  return {
    ...xtermFont(read),
    theme,
    minimumContrastRatio: light ? LIGHT_MIN_CONTRAST : DEFAULT_MIN_CONTRAST,
  };
}
