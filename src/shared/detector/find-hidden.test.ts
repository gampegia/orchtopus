import { describe, expect, it } from 'vitest';
import { findHiddenChars } from './find-hidden';

describe('findHiddenChars', () => {
  it('findHiddenChars reports index and code point of each hidden character', () => {
    const text = 'a​b\u{E0041}c‮';
    expect(findHiddenChars(text, 'bash')).toEqual([
      { index: 1, codePoint: 0x200b, quoted: false },
      { index: 3, codePoint: 0xe0041, quoted: false },
      { index: 6, codePoint: 0x202e, quoted: false },
    ]);
    expect(findHiddenChars('git status', 'bash')).toEqual([]);
  });

  it('marks a hidden character inside quotes as quoted and outside as not quoted', () => {
    const z = '​';
    const quotedFlags = (text: string, shell: 'bash' | 'pwsh' | 'cmd'): boolean[] =>
      findHiddenChars(text, shell).map((h) => h.quoted);

    // Bash: single quotes, double quotes, ANSI-C quotes, a backslash escape outside quotes.
    expect(quotedFlags(`echo "a${z}" 'b${z}' $'c${z}' d${z}`, 'bash')).toEqual([
      true,
      true,
      true,
      false,
    ]);
    // A single quote inside double quotes does not open a string.
    expect(quotedFlags(`echo "it's" x${z}`, 'bash')).toEqual([false]);
    // PowerShell: '' and "" escapes, a backtick escape, typographic quotes.
    expect(quotedFlags(`echo 'it''s${z}' "a""b${z}" \`"c${z} ‘d${z}’`, 'pwsh')).toEqual([
      true,
      true,
      false,
      true,
    ]);
    // cmd.exe: only double quotes.
    expect(quotedFlags(`echo "a${z}" 'b${z}'`, 'cmd')).toEqual([true, false]);
  });
});
