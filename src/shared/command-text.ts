// A1: whether a case kept its command text. The decision refusal, the card and the PTY turn ask
// the same question, so a block the card cannot allow is one the server refuses and one no turn
// is typed for.

/**
 * True when the text names something: not null and more than ASCII spaces, tabs, CR and LF, the
 * blanks a PTY turn drops. Not `trim()`: every other space is a hidden character that
 * `showHidden` turns into a marker, and the card gets the marked text while the server checks
 * the raw one. Both must give the same answer.
 */
export function hasCommandText(text: string | null): text is string {
  return text !== null && /[^ \t\r\n]/.test(text);
}
