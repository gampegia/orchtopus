import { describe, expect, it } from 'vitest';
import { isHiddenChar, showHidden } from './hidden-chars';

describe('isHiddenChar', () => {
  it('is true for U+202E, U+2066 to U+2069, U+200B to U+200D, U+2060, U+FEFF, U+00AD and tag characters', () => {
    const hidden = [
      0x202e, 0x202a, 0x202b, 0x202c, 0x202d, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f,
      0x061c, 0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0x00ad, 0xe0001, 0xe0020, 0xe0041, 0xe007f,
      // Other format characters (\p{Cf}).
      0x2061, 0x2064, 0x180e,
      // C0 and C1 controls other than tab, CR and LF.
      0x00, 0x07, 0x1b, 0x7f, 0x80, 0x85, 0x9f,
    ];
    for (const codePoint of hidden) {
      expect(isHiddenChar(codePoint), codePoint.toString(16)).toBe(true);
    }
  });

  it.each([
    ['lone surrogates', [0xd800, 0xdbff, 0xdc00, 0xdfff]],
    ['Hangul fillers', [0x115f, 0x1160, 0x3164, 0xffa0]],
    ['variation selectors', [0xfe00, 0xfe0f, 0xe0100, 0xe01ef]],
    ['the combining grapheme joiner', [0x034f]],
    ['line and paragraph separators', [0x2028, 0x2029]],
    ['non-ASCII spaces', [0x00a0, 0x1680, 0x2000, 0x200a, 0x202f, 0x205f, 0x3000]],
  ])('is true for %s', (_group, codePoints) => {
    for (const codePoint of codePoints) {
      expect(isHiddenChar(codePoint), codePoint.toString(16)).toBe(true);
    }
  });

  it('false for tab, CR, LF, non-Latin letters and emoji', () => {
    const visible = ['\t', '\r', '\n', ' ', 'a', 'é', 'ß', 'Ж', 'ع', '日', '😀', '✓', '-'];
    for (const char of visible) {
      expect(isHiddenChar(char.codePointAt(0) ?? -1), char).toBe(false);
    }
  });
});

describe('showHidden', () => {
  it('showHidden prints ⟨U+202E⟩ and counts', () => {
    expect(showHidden('rm -rf \u202Etxt.exe')).toEqual({
      text: 'rm -rf ⟨U+202E⟩txt.exe',
      count: 1,
    });
    expect(showHidden('a\u200Bb\u00ADc\u{E0041}')).toEqual({
      text: 'a⟨U+200B⟩b⟨U+00AD⟩c⟨U+E0041⟩',
      count: 3,
    });
    expect(showHidden('\u0007')).toEqual({ text: '⟨U+0007⟩', count: 1 });
  });

  it('text that is not well formed always counts as hidden', () => {
    const text = `rm -rf x${String.fromCharCode(0xd800)}y`;
    expect(text.isWellFormed()).toBe(false);
    expect(showHidden(text)).toEqual({ text: 'rm -rf x⟨U+D800⟩y', count: 1 });
    expect(showHidden('a\u00A0b\u2028c')).toEqual({ text: 'a⟨U+00A0⟩b⟨U+2028⟩c', count: 2 });
  });

  it('plain text returns count 0 and the same string', () => {
    const text = 'git push -u origin upload-fix\n\techo "日本 😀"\r\n';
    expect(showHidden(text)).toEqual({ text, count: 0 });
  });
});
