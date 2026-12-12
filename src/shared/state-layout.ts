// Where every file of the state folder lives, as segments relative to the state root (spec
// Constraints, R4). The app builds its paths from this (src/main/data-folder.ts); the guard
// bundle, which has no node:path, uses it directly. Pure: imports nothing.

/** Relative segments of every state path, keyed by the `StatePaths` field names. */
export const STATE_LAYOUT = {
  stateDb: ['state.db'],
  apiFile: ['api.json'],
  binDir: ['bin'],
  launcher: ['bin', 'orchtopus-hook.cmd'],
  helper: ['bin', 'hook-helper.js'],
  decisionKeyFile: ['bin', 'decision-key.pub'],
  noHooksDir: ['bin', 'no-hooks'],
  modsDir: ['mods'],
  guardDir: ['mods', 'orchtopus-guard'],
  secretDir: ['secret'],
  backupDir: ['secret', 'backup'],
  debugDir: ['secret', 'debug'],
  logsDir: ['logs'],
  spoolDir: ['spool'],
  spoolFile: ['spool', 'events.jsonl'],
  damagedDir: ['spool', 'damaged'],
  parkedDir: ['spool', 'parked'],
  sessionsDir: ['sessions'],
  electronUserData: ['electron'],
  toastRecordFile: ['toasts.json'],
  modsAheadFile: ['mods-ahead-of-guard.json'],
} as const satisfies Record<string, readonly string[]>;

export type StateLayoutKey = keyof typeof STATE_LAYOUT;

/** Files inside one session's folder (`sessions\<id>\`). */
export const SESSION_FILE_LAYOUT = {
  settings: ['settings.json'],
  systemPrompt: ['system-prompt.md'],
  context: ['context.json'],
  modsAllowed: ['mods-allowed.json'],
  /** The session's fallback C notice (spec 2.4), so it survives an app restart. */
  modsNotice: ['mods-notice.json'],
} as const satisfies Record<string, readonly string[]>;

/** At most 128 characters; no trailing dot (Windows drops it, so `abc.` would be `abc`). */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Windows device names, in any case and with any extension (`nul.txt` is the device too). */
const DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i;

/**
 * Ids become file and folder names; only plain names, so a path never leaves its folder and
 * never names a Windows device. The guard runs `ORCHTOPUS_SESSION` through this check.
 */
export function isSafeId(id: string): boolean {
  return SAFE_ID.test(id) && !id.includes('..') && !id.endsWith('.') && !DEVICE_NAME.test(id);
}

function checkId(kind: string, id: string): string {
  if (!isSafeId(id)) throw new Error(`invalid ${kind} id: ${JSON.stringify(id)}`);
  return id;
}

/** Joins with `\`; a trailing `\` or `/` of the root is dropped first. */
export function stateJoin(root: string, segments: readonly string[]): string {
  return [root.replace(/[\\/]+$/, ''), ...segments].join('\\');
}

export function sessionDirSegments(sessionId: string): string[] {
  return [...STATE_LAYOUT.sessionsDir, checkId('session', sessionId)];
}

/** `secret\hook-<id>`: the session's hook token. */
export function hookTokenSegments(sessionId: string): string[] {
  return [...STATE_LAYOUT.secretDir, `hook-${checkId('session', sessionId)}`];
}

/** `secret\debug\<id>.log`: the session's `--debug-file`. */
export function debugLogSegments(sessionId: string): string[] {
  return [...STATE_LAYOUT.debugDir, `${checkId('session', sessionId)}.log`];
}

/** `secret\backup\state-v<n>.db`: the backup taken before migration `n`. */
export function backupSegments(version: number): string[] {
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new Error(`invalid backup version: ${String(version)}`);
  }
  return [...STATE_LAYOUT.backupDir, `state-v${String(version)}.db`];
}
