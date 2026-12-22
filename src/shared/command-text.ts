// A1: whether a case kept its command text. The decision refusal, the card and the PTY turn ask
// the same question, so a block the card cannot allow is one the server refuses and one no turn
// is typed for.

/** True when the text names something: not null, not empty, not only whitespace. */
export function hasCommandText(text: string | null): text is string {
  return text !== null && text.trim() !== '';
}
