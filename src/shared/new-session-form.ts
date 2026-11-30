// State of the new-session dialog that follows from its fields: the branch is derived from the
// task until the user edits it, the task name is checked live, and the first prompt is capped.
import { deriveBranch, validateTaskName } from './task-name';

/**
 * The longest first prompt, in UTF-16 code units (`string.length`, what zod counts). The
 * `claude --bg` command line must stay under 32,767 code units on Windows; half of that leaves
 * room for paths, the `--agents` JSON and plugin folders.
 */
export const FIRST_PROMPT_MAX = 16_000;
/** The dialog shows the count once the prompt is longer than this. */
export const FIRST_PROMPT_COUNT_FROM = 15_000;

export interface NewSessionFormInput {
  task: string;
  /** True once the user typed into the branch field. */
  branchEdited: boolean;
  /** The branch field's text; used only when edited. */
  branch: string;
  /** The project's branch prefix, for example `orch/`. */
  prefix: string;
  /** The first prompt as typed; empty when there is none. */
  prompt?: string;
}

export interface NewSessionFormState {
  branch: string;
  taskError: string | null;
  /** Used and allowed code units, once the prompt passes `FIRST_PROMPT_COUNT_FROM`. */
  promptCount: { used: number; max: number } | null;
  promptError: string | null;
  canSubmit: boolean;
}

function promptError(length: number): string | null {
  const over = length - FIRST_PROMPT_MAX;
  if (over <= 0) return null;
  const unit = over === 1 ? 'character' : 'characters';
  return `The first prompt is ${over.toLocaleString('en-US')} ${unit} too long. Shorten it to ${FIRST_PROMPT_MAX.toLocaleString('en-US')} characters, or paste it after the session starts.`;
}

export function newSessionFormState(input: NewSessionFormInput): NewSessionFormState {
  const branch = input.branchEdited ? input.branch : deriveBranch(input.prefix, input.task);
  const taskError = validateTaskName(input.task);
  const length = (input.prompt ?? '').length;
  const error = promptError(length);
  return {
    branch,
    taskError,
    promptCount: length > FIRST_PROMPT_COUNT_FROM ? { used: length, max: FIRST_PROMPT_MAX } : null,
    promptError: error,
    canSubmit: taskError === null && branch.trim() !== '' && error === null,
  };
}
