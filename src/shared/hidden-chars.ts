// Characters a reader does not see but a shell runs (Review Focus 4): bidi controls,
// zero-width characters, word joiner, byte order mark, soft hyphen, tag characters, every other
// format character (\p{Cf}), the C0 and C1 controls except tab, CR and LF, lone surrogates,
// variation selectors, Hangul fillers, the combining grapheme joiner, line and paragraph
// separators and every space other than the ASCII space. One list for the detector, the blast
// radius and the cards. Pure: the guard bundle inlines it.

/** One hidden character in a command. `quoted`: inside quotes, as the detector read it. */
export interface HiddenChar {
  /** Position in the command text in UTF-16 code units (a JavaScript string index). */
  index: number;
  codePoint: number;
  quoted: boolean;
}

const FORMAT = /^\p{Cf}$/u;

/** Space separators other than the ASCII space (U+00A0, U+2000 to U+200A, U+3000, …). */
const SPACE = /^\p{Zs}$/u;

/** Blank or near-invisible characters outside \p{Cf}, listed one by one. */
const OTHER_HIDDEN: ReadonlySet<number> = new Set([
  0x034f, // combining grapheme joiner
  0x115f, // Hangul choseong filler
  0x1160, // Hangul jungseong filler
  0x3164, // Hangul filler
  0xffa0, // halfwidth Hangul filler
  0x2028, // line separator
  0x2029, // paragraph separator
]);

export function isHiddenChar(codePoint: number): boolean {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return false;
  if (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d) return false;
  if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return true;
  // A lone surrogate: text that is not well formed always counts as hidden.
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return true;
  // Variation selectors (VS1 to VS16, VS17 to VS256).
  if (
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  ) {
    return true;
  }
  if (OTHER_HIDDEN.has(codePoint)) return true;
  const char = String.fromCodePoint(codePoint);
  if (codePoint !== 0x20 && SPACE.test(char)) return true;
  // U+00AD, U+200B to U+200F, U+202A to U+202E, U+2060 to U+2069, U+FEFF and the tag
  // characters U+E0001 to U+E007F are all format characters (\p{Cf}).
  return FORMAT.test(char);
}

/** `⟨U+202E⟩`: upper-case hex, at least four digits. */
function marker(codePoint: number): string {
  return `⟨U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}⟩`;
}

/** The text with every hidden character made visible as a marker, and how many there were. */
export function showHidden(text: string): { text: string; count: number } {
  let count = 0;
  let out = '';
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (isHiddenChar(codePoint)) {
      count++;
      out += marker(codePoint);
    } else {
      out += char;
    }
  }
  return { text: count === 0 ? text : out, count };
}
