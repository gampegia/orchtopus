// The environment every child process (git, claude) gets: the app's own environment
// without variables that tie a child to a parent Claude Code session or carry that
// session's tokens or identity, that switch Electron into Node mode, that redirect
// the API, or that point git at another repository. User configuration and
// user-set credentials (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN,
// CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CODE_GIT_BASH_PATH, ...) pass, since a user sets
// them on purpose. TERM_PROGRAM is read, not set, by Claude Code; a host terminal
// value would mislead the child.
// Sources: https://code.claude.com/docs/en/env-vars (documented markers), names
// observed in a desktop app session (Claude Code 2.1.332, 2026-11-30), and the
// installed CLI 2.1.332 (security review, 2026-11-30).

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
  // Mode switches that skip or restrict hooks (CLAUDE_CODE_SIMPLE is what --bare
  // sets; bare mode ignores --settings hooks). Orchtopus hooks must always run,
  // the same reason the session settings pin disableAllHooks: false.
  'CLAUDE_CODE_SIMPLE',
  'CLAUDE_CODE_SAFE_MODE',
  'CLAUDE_CODE_PERSONAL_HOOKS_OFF',
  'CLAUDE_CODE_RESTRICTED',
  'CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG',
  // Identity of the parent session's account and host.
  'CLAUDE_CODE_ACCOUNT_UUID',
  'CLAUDE_CODE_ORGANIZATION_UUID',
  'CLAUDE_CODE_USER_EMAIL',
  'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_CODE_BRIDGE_OWNER_ACCOUNT_UUID',
  'CLAUDE_CODE_BRIDGE_OWNER_ORG_UUID',
  'CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS',
  // Proxy credential of the parent session.
  'AGENT_PROXY_AUTH_TOKEN',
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

/** Name prefixes (upper case) of parent session state that never reach a child process. */
export const DROPPED_PREFIXES: readonly string[] = [
  'CLAUDE_CODE_HOST_',
  'CLAUDE_CODE_MESSAGING_',
  'CLAUDE_CODE_SDK_',
  'CLAUDE_CODE_SESSION_',
  'CLAUDE_CODE_SESSIONS_',
  'CLAUDE_CODE_REMOTE_',
  'CLAUDE_CODE_CCR_',
  'CLAUDE_CODE_CHILD_',
  'CLAUDE_CODE_RESUME_',
  'CLAUDE_CODE_RELAUNCH_',
  'CLAUDE_CODE_USER_DELEGATED_',
  'CLAUDE_AGENT_SDK_',
  'CLAUDE_PREVIEW_',
  'CLAUDE_BG_',
  'CLAUDE_BRIDGE_',
  'CCR_',
];

// CLAUDE_* names with these endings carry a parent session's secrets or channels.
const DROPPED_CLAUDE_SUFFIXES: readonly string[] = [
  '_TOKEN',
  '_AUTH',
  '_CREDENTIAL',
  '_FILE_DESCRIPTOR',
  '_SOCKET',
  '_PORT',
  '_SESSION_ID',
];

// User-set credentials that match a suffix above but must pass. CLAUDE_CODE_SKIP_*
// names are user gateway settings (for example CLAUDE_CODE_SKIP_BEDROCK_AUTH) and are
// never dropped by the suffix rule.
const KEPT_NAMES: ReadonlySet<string> = new Set(['CLAUDE_CODE_OAUTH_TOKEN']);

function isDropped(key: string): boolean {
  const k = key.toUpperCase();
  if (KEPT_NAMES.has(k)) return false;
  return (
    DROPPED_NAMES.has(k) ||
    DROPPED_PREFIXES.some((prefix) => k.startsWith(prefix)) ||
    (k.startsWith('CLAUDE_') &&
      !k.startsWith('CLAUDE_CODE_SKIP_') &&
      DROPPED_CLAUDE_SUFFIXES.some((suffix) => k.endsWith(suffix)))
  );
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

// Every GIT_* name that reaches an own git call. GIT_SSH, GIT_SSH_COMMAND and GIT_SSH_VARIANT
// are the user's transport choice; GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM only pick which
// user config files git reads (and keep the test isolation). GIT_CONFIG_COUNT, GIT_CONFIG_KEY_<n>,
// GIT_CONFIG_VALUE_<n>, GIT_CONFIG_PARAMETERS and GIT_EXEC_PATH can inject config or code and
// stay dropped (spec 5.3, ruling C1). Sessions keep the user's GIT_* (claudeEnv).
const GIT_KEPT_NAMES: ReadonlySet<string> = new Set([
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_SSH_VARIANT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
]);

// LC_ALL=C keeps git's messages in English, which the error regexes (BUSY and others) rely on.
// GCM_INTERACTIVE=never turns an expired HTTPS login into a failure instead of a dialog.
const GIT_POSTURE: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GCM_INTERACTIVE: 'never',
  LC_ALL: 'C',
  SSH_ASKPASS_REQUIRE: 'never',
};

const GIT_REMOVED_VARS: ReadonlySet<string> = new Set(['GIT_ASKPASS', 'SSH_ASKPASS']);

/**
 * The environment of every own git child: cleanEnv, then only the allowed GIT_* names, no askpass
 * helpers, the posture, and `extra` last. Windows names are case-insensitive, so names are
 * matched upper-cased and no second spelling of a name survives.
 */
export function gitEnv(
  extra: Readonly<Record<string, string>> = {},
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const extraNames = new Set(Object.keys(extra).map((k) => k.toUpperCase()));
  const posture = Object.entries(GIT_POSTURE).filter(([k]) => !extraNames.has(k.toUpperCase()));
  const overridden = new Set([...posture.map(([k]) => k.toUpperCase()), ...extraNames]);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(cleanEnv({}, base))) {
    const k = key.toUpperCase();
    if (GIT_REMOVED_VARS.has(k) || overridden.has(k)) continue;
    if (k.startsWith('GIT_') && !GIT_KEPT_NAMES.has(k)) continue;
    env[key] = value;
  }
  return { ...env, ...Object.fromEntries(posture), ...extra };
}
