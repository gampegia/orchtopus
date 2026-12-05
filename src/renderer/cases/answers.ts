// The answers of a question card. Claude Code's `AskUserQuestion` takes `answers` keyed by the
// question text, with the option label as the value; a multi-select value joins the labels with
// ", " (K7 fixture, `tool_input.answers`).
import type { Question } from '../../shared/api-types';

/** What the user chose for one question: option labels and the free "Other" text. */
export interface QuestionPick {
  selected: string[];
  other: string;
}

export function emptyPicks(questions: readonly Question[]): QuestionPick[] {
  return questions.map(() => ({ selected: [], other: '' }));
}

/** The answer text of one question, or null while it has none. Other text replaces the pick. */
export function answerFor(question: Question, pick: QuestionPick | undefined): string | null {
  const other = pick?.other.trim() ?? '';
  if (other !== '') return other;
  const selected = question.options
    .map((option) => option.label)
    .filter((label) => pick?.selected.includes(label) === true);
  return selected.length === 0 ? null : selected.join(', ');
}

export function allAnswered(
  questions: readonly Question[],
  picks: readonly (QuestionPick | undefined)[],
): boolean {
  return questions.every((question, index) => answerFor(question, picks[index]) !== null);
}

/** A single-select pick replaces the choice; a multi-select pick toggles it. */
export function togglePick(question: Question, pick: QuestionPick, label: string): QuestionPick {
  if (!question.multiSelect) return { ...pick, selected: [label] };
  const selected = pick.selected.includes(label)
    ? pick.selected.filter((entry) => entry !== label)
    : [...pick.selected, label];
  return { ...pick, selected };
}

/** The `answers` of the decision; a question without an answer is left out. */
export function buildAnswers(
  questions: readonly Question[],
  picks: readonly (QuestionPick | undefined)[],
): Record<string, string> {
  const answers: Record<string, string> = {};
  questions.forEach((question, index) => {
    const answer = answerFor(question, picks[index]);
    if (answer !== null) answers[question.question] = answer;
  });
  return answers;
}
