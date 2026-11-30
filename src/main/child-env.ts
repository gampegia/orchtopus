// The environment every child process (git, claude) gets: the app's own
// environment without variables that would make a child think it runs inside
// Claude Code or Electron's Node mode, that redirect the API, or that point
// git at another repository.

//
// Only names that identify a parent Claude Code session are dropped. User settings
// such as CLAUDE_CODE_GIT_BASH_PATH or CLAUDE_CODE_USE_BEDROCK pass, since a user
// sets them on purpose.
// Sources: https://code.claude.com/docs/en/env-vars (documented markers), plus
// names observed in a desktop app session, Claude Code 2.1.332, 2026-11-30.
// CLAUDE_CODE_SSE_PORT is set by IDE integrations. TERM_PROGRAM is read, not set,
// by Claude Code; a host terminal value would mislead the child.

/** Exact names (upper case) that never reach a child process. */
export const DROPPED_NAMES: ReadonlySet<string> = new Set([
  // Documented markers Claude Code sets in its children.
  'CLAUDECODE',
  'CLAUDE_EFFORT',
  'CLAUDE_ENV_FILE',
  'CLAUDE_PROJECT_DIR',
  'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_PLUGIN_DATA',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_REMOTE',
  // Observed in a desktop app session, not documented.
  'CLAUDE_PID',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_EXECPATH',
  // IDE integrations.
  'CLAUDE_CODE_SSE_PORT',
  // Host terminal identity.
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  // Electron's Node mode and API redirects.
  'ELECTRON_RUN_AS_NODE',
  'ANTHROPIC_BASE_URL',
  // Variables that point git at another repository.
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
]);

/** Name prefixes (upper case) that never reach a child process; all observed, not documented. */
export const DROPPED_PREFIXES: readonly string[] = [
  'CLAUDE_CODE_HOST_',
  'CLAUDE_CODE_MESSAGING_',
  'CLAUDE_CODE_SDK_',
  'CLAUDE_AGENT_SDK_',
  'CLAUDE_PREVIEW_',
];

function isDropped(key: string): boolean {
  const k = key.toUpperCase();
  return DROPPED_NAMES.has(k) || DROPPED_PREFIXES.some((prefix) => k.startsWith(prefix));
}

export function cleanEnv(
  extra: Readonly<Record<string, string>> = {},
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !isDropped(key)) env[key] = value;
  }
  return { ...env, ...extra };
}

// The main process sets this so libuv never runs a git.exe or where.exe planted in a
// repository folder. Claude Code sessions do not get it: inside them cmd.exe would stop
// finding programs in the current folder, which the user's own commands may rely on.
const MAIN_ONLY_VARS = new Set(['NODEFAULTCURRENTDIRECTORYINEXEPATH']);

/** The environment of every process that runs Claude Code (runClaude, `--bg`, attach PTY). */
export function claudeEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(
    Object.entries(cleanEnv({}, base)).filter(([key]) => !MAIN_ONLY_VARS.has(key.toUpperCase())),
  );
}
