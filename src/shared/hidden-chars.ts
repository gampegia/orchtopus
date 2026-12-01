// Characters a reader does not see but a shell runs (Review Focus 4): bidi controls,
// zero-width characters, word joiner, byte order mark, soft hyphen, tag characters, every other
// format character (\p{Cf}) and the C0 and C1 controls except tab, CR and LF. One list for the
// detector, the blast radius and the cards. Pure: the guard bundle inlines it.

/** One hidden character in a command. `quoted`: inside quotes, as the detector read it. */
export interface HiddenChar {
  index: number;
  codePoint: number;
  quoted: boolean;
}

const FORMAT = /^\p{Cf}$/u;

export function isHiddenChar(codePoint: number): boolean {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return false;
  if (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d) return false;
  if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return true;
  // U+00AD, U+200B to U+200F, U+202A to U+202E, U+2060 to U+2069, U+FEFF and the tag
  // characters U+E0001 to U+E007F are all format characters (\p{Cf}).
  return FORMAT.test(String.fromCodePoint(codePoint));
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
