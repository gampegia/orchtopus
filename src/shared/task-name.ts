// Task and branch name rules. The task name becomes the worktree folder
// under `.claude/worktrees/` and, with a prefix, the branch name.

export const DEFAULT_BRANCH_PREFIX = 'orch/';

export const TASK_NAME_MAX_LENGTH = 48;

const TASK_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Windows device names, also before a dot (`con.txt`): a folder with such a name cannot be
// deleted by ordinary means. Matched on the lower-cased name.
const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/;
const LOWER_CASE_HINT =
  'Use lower-case letters, digits and single dashes between them, for example upload-fix.';

/** Returns an error text for an invalid task name, or null when it is valid. */
export function validateTaskName(name: string): string | null {
  if (name.length === 0) return 'Enter a task name.';
  if (name.length > TASK_NAME_MAX_LENGTH) {
    return `Use at most ${String(TASK_NAME_MAX_LENGTH)} characters.`;
  }
  if (RESERVED_WINDOWS_NAME.test(name.toLowerCase())) {
    // An upper-case spelling gets the case hint first; its lower-case form is refused next.
    if (name !== name.toLowerCase()) return LOWER_CASE_HINT;
    const device = name.split('.')[0] ?? name;
    return `${device} is a reserved Windows name. Pick another task name.`;
  }
  if (!TASK_NAME_PATTERN.test(name)) return LOWER_CASE_HINT;
  return null;
}

export function deriveBranch(prefix: string, task: string): string {
  return `${prefix}${task}`;
}
