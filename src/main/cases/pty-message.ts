// The turns Orchtopus types into a session as the user's own (spec 1.5): after a park, the
// release message or the deny note; for an auto mode block, the message that names the command
// and the risk (spec 4.1). Always one line: a line break would submit early, and a control
// character could press a key in the terminal, so both are made visible first.
import type { Decision } from '../../shared/cases';
import { hasCommandText } from '../../shared/command-text';
import { showHidden } from '../../shared/hidden-chars';
import { capText } from '../../shared/wire-values';

/** The deny turn when the user wrote no note. */
export const DENY_DEFAULT = 'I denied this command. Do not run it.';
/** O: a typed turn stays short enough to read in the terminal; the command is capped before. */
export const MESSAGE_MAX = 2000;
const COMMAND_MAX = 1500;
const RISK_MAX = 300;
const NOTE_MAX = 1500;

export interface PtyMessageInput {
  kind: 'danger' | 'auto-block';
  decision: Decision;
  /** The redacted command text the card shows (never the full text: it may hold a secret). */
  command: string | null;
  /** Risk words: the rule ids of a danger case, the category of an auto mode block. */
  risk: readonly string[];
}

/** One line: hidden characters as markers, every run of line breaks and tabs one space. */
export function oneLine(text: string): string {
  return showHidden(text)
    .text.replace(/[ ]*[\r\n\t]+[ ]*/g, ' ')
    .trim();
}

/** Rule ids read as words (`force-push` → `force push`); a category stays as it is. */
function riskWords(risk: readonly string[], ruleIds: boolean): string {
  const words = risk
    .map((r) => oneLine(ruleIds ? r.replaceAll('-', ' ') : r))
    .filter((r) => r !== '');
  return words.length === 0 ? '' : ` (risk: ${words.join(', ')})`;
}

/** The turn to type for a decision, or null when the decision has none. */
export function ptyMessage(m: PtyMessageInput): string | null {
  if (m.decision.kind === 'deny') {
    // The note is quoted after fixed text, never first on the line: a leading `!` or `/`
    // would make Claude Code run it as a shell or slash command.
    const note = m.decision.note === null ? '' : oneLine(m.decision.note);
    if (note === '') return DENY_DEFAULT;
    return `${DENY_DEFAULT} My note: "${capText(note, NOTE_MAX)}"`;
  }
  if (m.decision.kind !== 'allow') return null;
  // A1: the decision refuses this allow first; a turn without the command never goes out.
  if (m.kind === 'auto-block' && !hasCommandText(m.command)) {
    throw new Error('auto-block allow without a command');
  }
  // The command is cut, not the sentence around it: the turn always says what to do. A danger
  // release is bound to its input hash, so a danger turn without text still names no other call.
  const shown = m.command === null ? '' : capText(oneLine(m.command), COMMAND_MAX);
  const commandPart = shown === '' ? '' : `: ${shown}`;
  const risk = capText(riskWords(m.risk, m.kind === 'danger'), RISK_MAX);
  const text =
    m.kind === 'danger'
      ? `I allowed this command once${commandPart}${risk}. Run it again now, unchanged.`
      : `Auto mode blocked this command${commandPart}${risk}. I allow it once. ` +
        'Run it again now, unchanged.';
  return capText(text, MESSAGE_MAX);
}
